// 独立验证电气边界，包含浮动基准与接地基准的方向相反这一易错点。
import { expect, it, vi } from 'vitest';
import { feedback, ledResistor, ohms } from '../src/adapter/electrical.js';
import { resolveParts } from '../src/adapter/lcsc.js';
import { EdaRunner } from '../src/bridge/runner.js';

it('从源电流反算 LED 限流值并选取 E24',()=>{
  const calc=ledResistor(5,3.3,ohms('1k'));
  expect(calc.current).toBeCloseTo(0.0031);
  expect(calc.ideal).toBeCloseTo(451.613);
  expect(calc.selected).toBe(470);
  expect(ohms('4k7')).toBe(4700);
  expect(()=>ledResistor(5,1.8,1000)).toThrow();
});

it('浮动基准的 OUT-ADJ 为上电阻，实际输出与目标吻合',()=>{
  const result=feedback('AMS1117-ADJ',3.3,2.5,240,390);
  expect(result).toMatchObject({mode:'floating_adj',sourceCheck:3.28125,ref:1.25,high:330,low:330,output:2.5});
  expect(()=>feedback('LM317',3.3,2.5,390,240)).toThrow();
});

it('接地基准按上比下计算，不能把分压对颠倒',()=>{
  const result=feedback('Buck',3.3,2.5,25000,8000,0.8);
  expect(result.mode).toBe('grounded_fb');
  expect(result.high).toBeGreaterThan(result.low);
  expect(Math.abs(0.8*(1+result.high/result.low)/2.5-1)).toBeLessThanOrEqual(.015);
});

it('真机查询不匹配封装时仅返回已核实的基础库料号',async()=>{
  const runner=new EdaRunner('mock');
  vi.spyOn(runner,'open').mockResolvedValue('local');
  vi.spyOn(runner,'close').mockResolvedValue();
  vi.spyOn(runner,'invoke').mockResolvedValue([[{pack:'0805',value:'470Ω',id:'C000'}],[]]);
  const matches=await resolveParts(runner,['470R','330R']);
  expect(matches.get('470R')).toEqual({lcscId:'C23179',lcscSource:'basic_library_fallback'});
  expect(matches.get('330R')?.lcscId).toBe('C23138');
});
