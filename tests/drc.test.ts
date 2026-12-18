// 原有铜线的标识、端点、网络及线宽均不可在自动布线中被悄悄替换。
import { expect,it } from 'vitest';
import { checkCopper,reviewBoard } from '../src/drc/loop.js';
import { EdaRunner } from '../src/bridge/runner.js';

it('新增走线可通过，删除或改动原有铜线立即阻断',()=>{
  const trace={header:{type:'LINE',id:'old',ticket:1},data:{netName:'GND',width:8},line:''};
  const host={path:'pcb',start:0,rows:[trace]};
  checkCopper(host,{...host,rows:[trace,{...trace,header:{...trace.header,id:'new'}}]});
  expect(()=>checkCopper(host,{...host,rows:[]})).toThrow('铜线');
  expect(()=>checkCopper(host,{...host,rows:[{...trace,data:{width:6}}]})).toThrow('铜线');
});

it('复检仍有空脚、严重错误或飞线时不能发布',async()=>{
  const pin={primitiveId:'a-b',designator:'U2',name:'9'};
  const snapshot={sch:[{type:'warn',rule:'CHECKFLOATPIN',primitives:[pin]}],
    pcb:{state:'passed',totalCount:0,failedItems:0,violations:[]},rats:['GND']};
  const runner=new EdaRunner('mock');
  runner.inspect=async<T>()=>snapshot as T;
  const before={...snapshot,fixedPins:[pin],nets:['GND']};
  const report=await reviewBoard(runner,'test',before);
  expect(report.schDrc.passed).toBe(false);
  expect(report.pcbDrc.passed).toBe(false);
  snapshot.sch=[{type:'fatalError',rule:'short',primitives:[]}];
  expect((await reviewBoard(runner,'test',before)).schDrc.passed).toBe(false);
});
