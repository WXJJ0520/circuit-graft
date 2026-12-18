// 只使用可复算的电气公式。电阻一律以欧姆计，电压单位为 V，计划保留源板验算值。
const series = [10,11,12,13,15,16,18,20,22,24,27,30,33,36,39,43,47,51,56,62,68,75,82,91];
const e24 = Array.from({length:9},(_,i)=>series.map(n=>Number((n*10**(i-2)).toPrecision(8)))).flat();

/** 同时识别 4k7、1kΩ、240R 和 R47，禁止把无法识别的参数降级为零。 */
export function ohms(value: string): number {
  const text = value.trim().replace(/(?:Ω|ohms?)$/i,'').trim();
  const m = /^(\d+(?:\.\d+)?|)([RrkKM]?)(\d*)$/.exec(text);
  if (!m || (!m[1] && !m[3]) || (m[1]?.includes('.') && m[3])) throw Error('阻值无效 '+value);
  const n = Number((m[1] || '0') + (m[3] ? '.'+m[3] : '')) * (m[2]==='M'?1e6:/k/i.test(m[2]!)?1e3:1);
  if (n<=0 || !Number.isFinite(n)) throw Error('需要正阻值');
  return n;
}

/** 按红色 LED 的默认正向压降推回原工作点，再以最接近的 E24 档位近似。 */
export function ledResistor(src:number, dst:number, resistance:number, vf=1.9) {
  if (!(src>vf && dst>vf && resistance>0)) throw Error('电源或阻值不足以维持 LED 正向电流');
  const current = (src-vf)/resistance;
  const ideal = (dst-vf)/current;
  const selected = e24.reduce((a,b)=>Math.abs(b-ideal)<Math.abs(a-ideal)?b:a);
  return {src,dst,vf,originalOhms:resistance,current,ideal,selected,actualCurrent:(dst-vf)/selected};
}

/** 先根据源板验算两种拓扑，已知浮动参考芯片锁定 1.25V。未知型号只接受唯一可解释的基准。 */
export function feedback(model:string, sourceV:number, targetV:number, high:number, low:number, explicitRef?:number) {
  const floating = /AMS1117|LM317/i.test(model);
  const refs = explicitRef ? [explicitRef] : floating ? [1.25] : [0.6,0.8,1,1.2,1.23,1.25,2.5];
  const modes = ['floating_adj','grounded_fb'] as const;
  const candidates = modes.flatMap(mode=>refs.map(ref=>{
    const voltage = (h:number,l:number)=>ref*(1+(mode==='floating_adj'?l/h:h/l));
    return {mode,ref,voltage,sourceCheck:voltage(high,low)};
  })).filter(c=>(!floating || c.mode==='floating_adj') && Math.abs(c.sourceCheck/sourceV-1)<=0.015)
    .sort((a,b)=>Math.abs(a.sourceCheck-sourceV)-Math.abs(b.sourceCheck-sourceV));
  const best = candidates[0];
  if (!best || (candidates[1] && Math.abs(candidates[1].sourceCheck-sourceV)===Math.abs(best.sourceCheck-sourceV))) {
    throw Error('源分压与参考电压无法唯一校准，请核实上下电阻、基准及源输出');
  }
  if (!Number.isFinite(targetV) || targetV<=best.ref) throw Error('输出电压须高于参考电压');
  const total=high+low;
  // 在源总阻值附近优先最小化输出相对误差，再最小化量级变化，等距时选较大总阻值。
  const choices = [];
  for (const h of e24) for (const l of e24) {
    if (h+l<total/2 || h+l>total*2) continue;
    const output=best.voltage(h,l);
    const error=Math.abs(output/targetV-1);
    if (error<=0.015) choices.push({high:h,low:l,output,error});
  }
  const pair = choices.sort((a,b)=>a.error-b.error ||
    Math.abs(a.high+a.low-total)-Math.abs(b.high+b.low-total) || b.high-a.high)[0];
  if (!pair) throw Error('没有满足 1.5% 误差约束的 E24 电阻对');
  return {mode:best.mode,ref:best.ref,sourceV,sourceCheck:best.sourceCheck,oldHigh:high,oldLow:low,targetV,...pair};
}
