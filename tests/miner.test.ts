// 用小型板验证共享电源、共享信号和竞争归属，不依赖桌面客户端及真实密钥。
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { enhance, parseSemantics } from '../src/miner/enhance.js';
import { mergeUnits } from '../src/miner/extractor.js';
import { nominal, supply, partition } from '../src/miner/partitioner.js';
import type { Component, Net, ProjectGraph } from '../src/miner/types.js';

import { selectRail } from '../src/adapter/planner.js';
import { boardOutline, type Row } from '../src/graft/project.js';
import { pack } from '../src/graft/layout.js';

it('多轨负载、总线上拉、稳压器和显式点名分别选择供电',()=>{
  const rails=['VIN_24V','3V3','+5V'];
  expect(selectRail(rails,5,false,true,[],[])).toBe('3V3');
  expect(selectRail(rails,3.3,false,false,['SDA'],fixture().components)).toBe('+5V');
  expect(selectRail(rails,5,true,false,[],[])).toBe('VIN_24V');
  expect(selectRail(rails,5,false,true,[],[],'VIN_24V')).toBe('VIN_24V');
  expect(()=>selectRail(rails,5,false,true,[],[],'VCC')).toThrow();
});

it('异地画布按上边缘对齐，并支持闭合折线与四个圆角',()=>{
  const row=(type:string,data:Row['data'])=>({header:{type,ticket:1},data,line:''});
  const outline=boardOutline([row('POLY',{path:[0,0,'L',500,0,500,500,0,500,0,0]})]);
  const cap=partition(fixture(),'U1')[0]!;
  const layout=pack(cap,[],{outline,obstacles:[],schematic:{...outline,top:17000}});
  expect(layout.placements[0]!.schematic.y).toBe(17000);
  const points=[[10,0],[490,0],[500,10],[500,490],[490,500],[10,500],[0,490],[0,10]];
  const rounded=points.map(([startX,startY],i)=>{
    const [endX,endY]=points[(i+1)%8]!;
    return row(i%2?'ARC':'LINE',{startX,startY,endX,endY,angle:90});
  });
  expect(boardOutline(rounded)).toEqual({left:10,right:490,bottom:10,top:490});
  expect(()=>boardOutline(rounded.slice(1))).toThrow();
  expect(()=>boardOutline([row('POLYLINE',{path:[0,0,10,0,10,10,0,10]})])).toThrow();
});

/** 仅构造测试输入，不在这里决定网络边界或元件角色。 */
function fixture(): ProjectGraph {
  const components: Component[] = [];
  const nets = new Map<string,Net>();
  function add(designator: string, model: string, x: number, angle: number, names: string[]) {
    const pins = names.map((net,i) => {
      const number = String(i+1);
      const row: Net = nets.get(net) ?? { board:'A', name:net, ends:[] };
      row.ends.push({designator,pin:number});
      nets.set(net,row);
      return {number,net,name:net === 'V_ADJ' && designator === 'U2' ? 'ADJ' : net,x,y:0};
    });
    components.push({board:'A',page:'main',designator,name:model,model,value:model,parameters:{},
      lcscId:null,footprint:'test',pins,schematic:{x,y:0,rotation:0},
      pcb:{x,y:10,rotation:angle,layer:1,width:20,height:40}});
  }
  add('U1','LM75A',0,350,['SDA','SCL','ALERT','+5V','GND']);
  add('R1','4k7',10,10,['SDA','+5V']);
  add('R2','4k7',30,0,['SCL','+5V']);
  add('D1','LED',20,0,['ALERT','STATUS']);
  add('R3','1k',40,0,['STATUS','+5V']);
  add('U2','AMS1117-ADJ',800,0,['+5V','V_ADJ','+3V3']);
  add('R4','240R',810,0,['V_ADJ','+3V3']);
  add('R5','390R',820,0,['V_ADJ','AGND']);
  add('C1','100nF',780,0,['+5V','GND']);
  add('U10','I2C EEPROM',1500,0,['SDA','SCL','GND','+5V']);
  return {project:'test',components,nets:[...nets.values()],warnings:[]};
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('共享供电和总线只保留端口，不扩散到其他锚点，单选与全板结果一致', () => {
  const graph = fixture();
  const found = partition(graph);
  expect(found.map(c=>c.anchor.designator)).toEqual(['U1','U2','U10']);
  expect(partition(graph,'u1')).toEqual([found[0]]);
  expect(partition(graph,'1117')).toEqual([found[1]]);
  expect(() => partition(graph,'missing')).toThrow('没有匹配');
  expect(found[0]!.signalPorts.find(p=>p.net==='SDA')?.external).toEqual(['U10.1']);
  expect(found[0]!.internalNets.map(n=>n.name)).toEqual(['ALERT','STATUS']);
  expect(found[2]!.members).toEqual([]);
  expect(found[1]!.powerPorts.find(p=>p.net==='+3V3')?.nominalV).toBe(3.3);
});

it('识别上拉、状态灯及电流限制电阻、反馈电阻对和最近的去耦电容', () => {
  const found = partition(fixture());
  const roles = (i: number) => Object.fromEntries(found[i]!.members.map(m=>[m.designator,m.role]));
  expect(roles(0)).toEqual({R1:'bus_pullup',R2:'bus_pullup',D1:'indicator_led',R3:'current_limit_resistor'});
  expect(roles(1)).toEqual({R4:'feedback_divider',R5:'feedback_divider',C1:'decoupling_cap'});
});

it('计算最短相对角和偏移量，没有 PCB 时保留空值', () => {
  const graph = fixture();
  graph.components.find(c=>c.designator==='R2')!.pcb = null;
  const layout = partition(graph,'U1')[0]!.layoutSnapshot;
  expect(layout.find(p=>p.designator==='R1')?.pcb).toEqual({dx:10,dy:0,dTheta:20,width:20,height:40,layer:1});
  expect(layout.find(p=>p.designator==='R2')?.pcb).toBeNull();
});

it('模型只能返回严格的摘要结构，拒绝未知供电轨、反向区间和额外指令', () => {
  const data = {summary:'温度采集',supplyRanges:[{net:'+5V',minV:4.5,maxV:5.5}],voltageWarnings:[]};
  expect(parseSemantics(JSON.stringify(data),['+5V'])).toEqual(data);
  expect(()=>parseSemantics(JSON.stringify(data),['24V'])).toThrow();
  expect(()=>parseSemantics(JSON.stringify({...data,script:'unexpected'}),['+5V'])).toThrow();
  data.supplyRanges[0]!.minV=6;
  expect(()=>parseSemantics(JSON.stringify(data),['+5V'])).toThrow();
});

it('无密钥时不联网，返回完整确定性胶囊', async () => {
  vi.stubEnv('OPENAI_API_KEY',undefined);
  const fetch = vi.fn();
  vi.stubGlobal('fetch',fetch);
  vi.spyOn(console,'error').mockImplementation(()=>undefined);
  const capsule = partition(fixture(),'U1')[0]!;
  expect(await enhance(capsule,'openai','mock')).toEqual(capsule);
  expect(fetch).not.toHaveBeenCalled();
});

it('模拟增强请求保留 caseId 与摘要，模型输出非法时退回原胶囊', async () => {
  const dir = await mkdtemp(join(tmpdir(),'cg-meaning-'));
  try {
    vi.stubEnv('CIRCUIT_GRAFT_LOGDIR',dir);
    vi.stubEnv('OPENAI_API_KEY','mock-only');
    vi.spyOn(console,'error').mockImplementation(()=>undefined);
    const capsule = partition(fixture(),'U1')[0]!;
    const text = JSON.stringify({summary:'温度采集',supplyRanges:[],voltageWarnings:[]});
    vi.stubGlobal('fetch',vi.fn()
      .mockResolvedValueOnce(Response.json({choices:[{message:{content:text}}]}))
      .mockResolvedValueOnce(Response.json({choices:[{message:{content:'{}'}}]})));
    expect((await enhance(capsule,'openai','mock')).semantics?.summary).toBe('温度采集');
    expect(await enhance(capsule,'openai','mock')).toEqual(capsule);
    const log = await readFile(join(dir,'runs.jsonl'),'utf8');
    expect(log).not.toContain('温度采集');
    for (const line of log.trim().split('\n')) {
      expect(JSON.parse(line)).toMatchObject({caseId:capsule.metadata.caseId,outputSha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
    }
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

it('带前缀或小数的供电轨能识别为电源且电压准确', () => {
  for (const [name,v] of Object.entries({VCC_5V:5,VDD_3V3:3.3,'VDD_3.3V':3.3,VIN_24V:24,PWR_12V:12,SYS_2V5:2.5,'+1V8':1.8})) {
    expect(supply.test(name)).toBe(true);
    expect(nominal(name)).toBe(v);
  }
});

it('允许一层模型围栏，拒绝围栏外指令', () => {
  const data = {summary:'稳压器',supplyRanges:[],voltageWarnings:[]};
  const block = '```json\n'+JSON.stringify(data)+'\n```';
  expect(parseSemantics(block,[])).toEqual(data);
  expect(()=>parseSemantics('说明'+block,[])).toThrow();
});

it('分体运放合并引脚与共用电源，保持第一个单元位置', () => {
  const a = fixture().components[0]!;
  const b = {...a,designator:'U1B',pins:[a.pins[0]!,{...a.pins[1]!,number:'8'}]};
  a.designator='U1A';
  const warnings:string[]=[];
  const units = mergeUnits([a,b],new Set(['A/U1']),warnings);
  expect(units.map(c=>c.designator)).toEqual(['U1']);
  expect(units[0]!.pins).toHaveLength(6);
  expect(warnings[0]).toContain('合并');
});
