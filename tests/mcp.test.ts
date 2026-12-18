// 用真实字节流模拟客户端，握手、双帧、越界和参数校验均通过同一个服务入口。
import { resolve } from 'node:path';
import { PassThrough,Readable } from 'node:stream';
import { expect,it,vi } from 'vitest';
import { serve } from '../src/mcp/server.js';

const init={id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'中文评审',version:'1'}}};
const ready={method:'notifications/initialized'};
const request=(args:object,name='mine')=>({id:3,method:'tools/call',params:{name:'circuit_graft_'+name,arguments:args}});
const encode=(r:object)=>JSON.stringify({jsonrpc:'2.0',...r});
async function client(messages:object[],framed=false) {
  const run=vi.fn(async (_args:string[])=>'中文自检通过');
  const sink=new PassThrough();
  let received='';
  sink.setEncoding('utf8').on('data',chunk=>{received+=chunk;});
  const input=Buffer.from(messages.map(encode).map(body=>framed?
    'Content-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body:body+'\n').join(''),'utf8');
  const split=input.indexOf('中文')+1;
  await serve(Readable.from([input.subarray(0,split),input.subarray(split)]),sink,run);
  const responses=framed?received.split(/Content-Length: (\d+)\r\n\r\n/).slice(1):received.trim().split('\n');
  const rows=responses.filter((s,i)=>{
    if (!framed) return true;
    if (i%2) return true;
    expect(Number(s)).toBe(Buffer.byteLength(responses[i+1]!));
    return false;
  }).map(s=>JSON.parse(s));
  return {rows,run};
}

it.each([false,true])('MCP 握手、列举、中文拆包与工具调用，长度帧 %s',async framed=>{
  const {rows,run}=await client([init,ready,{id:2,method:'tools/list'},request({},'doctor')],framed);
  expect(rows).toHaveLength(3);
  expect(rows[0].result.protocolVersion).toBe('2025-11-25');
  expect(rows[1].result.tools.map((t:{name:string})=>t.name)).toEqual(
    ['circuit_graft_doctor','circuit_graft_mine','circuit_graft_plan','circuit_graft_graft']);
  expect(rows[2].result.content[0].text).toBe('中文自检通过');
  expect(run).toHaveBeenCalledWith(['doctor']);
});

it('MCP 拒绝越界、原地覆盖、类型错误及未握手调用',async()=>{
  const {rows,run}=await client([request({}),init,ready,request({source:'../private.eprj3'}),
    request({source:'fixtures/donor-hub.eprj3',inPlace:true}),request({source:7}),request({},'unknown')]);
  expect(rows[0].error.code).toBe(-32002);
  expect(rows[2].result.isError).toBe(true);
  expect(rows.slice(3).map(r=>r.error.code)).toEqual([-32602,-32602,-32602]);
  expect(run).not.toHaveBeenCalled();
});

it('MCP 仅转发允许的图纸路径与结构化选项',async()=>{
  const source='fixtures/donor-hub.eprj3',target='fixtures/targets/narrow-2v5.eprj3';
  const {run}=await client([init,ready,request({source}),request({source,target,anchor:'U3',targetVout:2.5},'plan'),
    request({source,target,anchor:'U3',outProject:'out.eprj3'},'graft')]);
  expect(run.mock.calls.map(([args])=>args[0])).toEqual(['mine','plan','graft']);
  expect(run.mock.calls[1]![0].slice(-2)).toEqual(['--target-vout','2.5']);
  expect(run.mock.calls[2]![0]).toContain('--out-project');
});

it('MCP 的工具声明与服务端均接受当前目录前缀和末尾分隔符',async()=>{
  const source='./fixtures/donor-hub.eprj3/',target='.\\fixtures\\targets\\narrow-2v5.eprj3\\';
  const {rows,run}=await client([init,ready,{id:2,method:'tools/list'},request({source}),
    request({source,target,anchor:'U3',outProject:'.\\out.eprj3//'},'graft')]);
  const schema=rows[1].result.tools[3].inputSchema.properties;
  expect(source).toMatch(new RegExp(schema.source.pattern));
  expect(target).toMatch(new RegExp(schema.target.pattern));
  expect(run.mock.calls[0]![0]).toEqual(['mine',resolve('fixtures/donor-hub.eprj3')]);
  expect(run.mock.calls[1]![0]).toEqual(['graft',resolve('fixtures/donor-hub.eprj3'),
    resolve('fixtures/targets/narrow-2v5.eprj3'),'--out-project',resolve('out.eprj3'),'--anchor','U3']);
});

it('MCP 拒绝带目录装饰的上跳、绝对路径、盘符、UNC 和伪后缀',async()=>{
  const paths=['./../private.eprj3/','fixtures/../fixtures/donor-hub.eprj3/',
    '/private.eprj3/','C:\\private.eprj3\\','.\\D:private.eprj3','\\\\host\\share\\private.eprj3/'];
  const {rows,run}=await client([init,ready,...paths.map(source=>request({source})),request({source:'./file.eprj3.txt/'})]);
  expect(rows.slice(1,-1).every(r=>r.result.isError)).toBe(true);
  expect(rows.at(-1).error.code).toBe(-32602);
  expect(run).not.toHaveBeenCalled();
});
