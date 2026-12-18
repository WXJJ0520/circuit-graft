// 单进程串行服务。子命令输出用独立管道捕获，MCP 标准输出只承载 JSON-RPC 帧。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';

const project={type:'string',pattern:/\.eprj3[\\/]*$/.source,minLength:7,maxLength:1024,description:'根目录下的相对工程路径'};
const anchor={type:'string',minLength:1,maxLength:128,description:'锚点位号或唯一型号关键词'};
const common={source:project,target:project,anchor,
  targetRail:{type:'string',minLength:1,maxLength:128,description:'目标输入电源网名'},
  targetVout:{type:'number',exclusiveMinimum:0,description:'目标输出电压，单位 V'}};
type Field={type:string;description:string;pattern?:string;minLength?:number;maxLength?:number;exclusiveMinimum?:number};
function tool(name:string,description:string,properties:Record<string,Field>,required:string[]) {
  return {name:'circuit_graft_'+name,description,inputSchema:{type:'object',additionalProperties:false,properties,required}};
}
const tools=[
  tool('doctor','检查客户端、桥接、半离线模式和英文沙箱',{},[]),
  tool('mine','只读挖掘源板子系统',{source:project,anchor},['source']),
  tool('plan','只读计算电气适配、风险及布局',common,['source','target','anchor']),
  tool('graft','向新目录移植并执行双端 DRC，禁止原地覆盖',
    {...common,outProject:{...project,description:'尚不存在的 .eprj3 目录'}},['source','target','anchor','outProject']),
];
type Dict=Record<string,unknown>;
const object=(v:unknown):v is Dict=>!!v && typeof v==='object' && !Array.isArray(v);
class RpcError extends Error {
  constructor(readonly code:number,message:string){super(message);}
}
const invalid=(message:string):never=>{throw new RpcError(-32602,message);};

// 宿主可能按目录补斜杠。仅去掉开头的当前目录和末尾分隔符，保留所有 .. 供越界检查。
const pathKeys=['source','target','outProject'];
function projectPath(value:string) {
  return value.replace(/^\.[\\/]/,'').replace(/[\\/]+$/,'').replaceAll('\\','/');
}

/** 只允许受信根下的工程，解析真实父目录防止路径联接跳出根，输出必须由 CLI 独占新建。 */
async function safePath(root:string,value:string,output:boolean) {
  if (/[:\x00-\x1f]/.test(value) || isAbsolute(value) || value.split(/[\\/]/).some(p=>!p || p==='..' || /[ .]$/.test(p))) {
    throw Error('只允许根目录内的相对路径');
  }
  const path=resolve(root,value);
  const physical=await realpath(output?dirname(path):path);
  const rel=relative(root,physical);
  if (rel==='..' || rel.startsWith('..'+sep) || isAbsolute(rel)) throw Error('路径越界');
  return path;
}

/** 实际校验与 tools/list 共用字段表。所有标志均由服务构造，不转发任意 CLI 选项。 */
async function call(params:Dict,run:(args:string[])=>Promise<string>) {
  const entry=tools.find(t=>t.name===params.name);
  if (!entry) throw new RpcError(-32602,'未知工具');
  const args=params.arguments===undefined?{}:params.arguments;
  if (!object(args)) throw new RpcError(-32602,'参数必须是对象');
  const {properties,required}=entry.inputSchema;
  if (required.some(k=>!Object.hasOwn(args,k))) invalid('缺少必填参数');
  // 参数校验和 safePath 共用同一份规范化路径，避免先校验再变更路径含义。
  for (const key of pathKeys) {
    const value=args[key];
    if (typeof value==='string') args[key]=projectPath(value);
  }
  for (const [k,v] of Object.entries(args)) {
    const spec=properties[k];
    if (!Object.hasOwn(properties,k) || !spec || typeof v!==spec.type ||
        (typeof v==='number' && !(Number.isFinite(v) && v>0)) ||
        (typeof v==='string' && (v.length<(spec.minLength??1) || v.length>spec.maxLength! ||
          !v.trim() || v.startsWith('-') || (spec.pattern && !new RegExp(spec.pattern).test(v))))) invalid('参数无效 '+k);
  }
  const command=entry.name.slice('circuit_graft_'.length);
  const argv=[command];
  try {
    const root=await realpath(process.env.CIRCUIT_GRAFT_MCP_ROOT || process.cwd());
    for (const key of pathKeys) if (args[key]) {
      if (key==='outProject') argv.push('--out-project');
      argv.push(await safePath(root,String(args[key]),key==='outProject'));
    }
    for (const [key,flag] of Object.entries({anchor:'--anchor',targetRail:'--target-rail',targetVout:'--target-vout'})) {
      if (args[key]!==undefined) argv.push(flag,String(args[key]));
    }
    const text=await run(argv);
    return {content:[{type:'text',text}]};
  } catch (e) {
    return {isError:true,content:[{type:'text',text:e instanceof Error?e.message:'工具执行失败'}]};
  }
}

async function runCli(args:string[]) {
  const cli=fileURLToPath(new URL('../cli/index.js',import.meta.url));
  try {
    const result=await promisify(execFile)(process.execPath,[cli,...args],{encoding:'utf8',windowsHide:true,maxBuffer:64*1024*1024});
    if (result.stderr) process.stderr.write(result.stderr,'utf8');
    return result.stdout;
  } catch (e) {
    const result=e as {stderr?:string;stdout?:string};
    throw Error(result.stdout || result.stderr || 'CLI 执行失败');
  }
}

/** 默认逐行 JSON。兼容旧客户端按 UTF-8 字节计长的帧，分包时等正文到齐再解码。 */
export async function serve(input:Readable=process.stdin,output:Writable=process.stdout,run=runCli) {
  const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
  let phase=0,buffer=Buffer.alloc(0);
  const limit=1024*1024;
  function send(message:Dict,framed:boolean) {
    const text=JSON.stringify({jsonrpc:'2.0',...message});
    output.write(framed?'Content-Length: '+Buffer.byteLength(text,'utf8')+'\r\n\r\n'+text:text+'\n','utf8');
  }
  async function dispatch(bytes:Buffer,framed:boolean) {
    let id:unknown=null;
    try {
      let req:unknown;
      try {req=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}
      catch {throw new RpcError(-32700,'无法解析 JSON');}
      if (!object(req) || req.jsonrpc!=='2.0' || typeof req.method!=='string' ||
        ('id' in req && typeof req.id!=='string' && !Number.isSafeInteger(req.id))) throw new RpcError(-32600,'无效请求');
      if (!('id' in req)) {
        if (req.method==='notifications/initialized' && phase===1) phase=2;
        return;
      }
      id=req.id;
      const params=req.params===undefined?{}:req.params;
      if (!object(params)) throw new RpcError(-32602,'参数必须是对象');
      let result:unknown;
      if (req.method==='initialize') {
        if (phase || typeof params.protocolVersion!=='string' || !object(params.capabilities) ||
          !object(params.clientInfo) || typeof params.clientInfo.name!=='string' ||
          typeof params.clientInfo.version!=='string') throw new RpcError(-32602,'初始化参数或顺序错误');
        phase=1;
        result={protocolVersion:versions.includes(params.protocolVersion)?params.protocolVersion:versions[0],
          capabilities:{tools:{listChanged:false}},serverInfo:{name:'circuit-graft',version:'0.1.0'}};
      } else if (req.method==='ping') result={};
      else if (phase!==2) throw new RpcError(-32002,'请先完成初始化');
      else if (req.method==='tools/list') result={tools};
      else if (req.method==='tools/call') result=await call(params,run);
      else throw new RpcError(-32601,'未知方法');
      send({id,result},framed);
    } catch (e) {
      const error=e instanceof RpcError?e:new RpcError(-32603,'内部错误');
      send({id,error:{code:error.code,message:error.message}},framed);
    }
  }
  for await (const chunk of input) {
    buffer=Buffer.concat([buffer,chunk]);
    for (;;) {
      const newline=buffer.indexOf(10);
      if (newline<0) break;
      const first=buffer.toString('ascii',0,newline).trim();
      if (/^content-length:/i.test(first)) {
        const end=buffer.indexOf('\r\n\r\n');
        if (end<0) break;
        const length=Number(/^content-length:\s*(\d+)$/i.exec(first)?.[1]);
        if (!Number.isSafeInteger(length) || length<1 || length>limit || end>8192) throw Error('MCP 帧头无效');
        if (buffer.length<end+4+length) break;
        await dispatch(buffer.subarray(end+4,end+4+length),true);
        buffer=buffer.subarray(end+4+length);
      } else {
        if (newline>limit) throw Error('MCP 帧过长');
        if (first) await dispatch(buffer.subarray(0,newline),false);
        buffer=buffer.subarray(newline+1);
      }
    }
    if (buffer.length>limit+8196) throw Error('MCP 缓冲区超限');
  }
  if (buffer.length) throw Error('MCP 帧未完整接收');
}
