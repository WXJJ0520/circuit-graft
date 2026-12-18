// 规划器只读操作。先确定电源并检查耐压，再做阻值、料号与连线决策，绝不在这里写工程。
import type { Component, ProjectGraph, SubsystemCapsule } from '../miner/types.js';
import { nominal, supply } from '../miner/partitioner.js';
import { parseModelJson } from '../miner/enhance.js';
import { createProvider, type Vendor } from '../llm/provider.js';
import type { EdaRunner } from '../bridge/runner.js';
import { feedback, ledResistor, ohms } from './electrical.js';
import { resolveParts, type PartMatch } from './lcsc.js';

export interface Options { targetRail?:string; targetVout?:number; vendor?:Vendor; model?:string }
type Change = {value:string; original:string} & Partial<PartMatch>;
const label = (c:Component)=>[c.model,c.name,c.value].join(' ');
const ground = (name:string)=>nominal(name)===0;
const matchNet = (name:string,pattern:RegExp)=>pattern.test(name.toUpperCase());

/** 输入端耐压优先读取实际元件参数；字典只为已知系列提供保守的规划阈值。 */
function limit(c:Component) {
  const raw = c.parameters['Max Input Voltage'] || c.parameters['最大输入电压'];
  if (raw) {
    const value = Number(/^\s*(\d+(?:\.\d+)?)\s*V?\s*$/i.exec(raw)?.[1]);
    if (!(value>0)) throw Error('无法解析最大输入电压 '+raw);
    return value;
  }
  if (/AMS1117/i.test(label(c))) return 15;
  if (/CH340|LM75/i.test(label(c))) return 5.5;
  return undefined;
}

/** 模型只建议目标网络名，最终必须存在于目标板且方向一致，不能把 TX 接回 TX。 */
export async function uartPair(names:string[], options:Options, caseId:string, requireModel=false) {
  const find = (direction:string)=>names.find(n=>new RegExp('^MCU_'+direction+'D?$','i').test(n));
  let rx=find('RX'), tx=find('TX');
  if ((!tx || !rx) && options.vendor && options.model) {
    try {
      const provider=createProvider(options.vendor,options.model);
      const answer=parseModelJson(await provider.generate('只输出 {"rx":"目标接收网名","tx":"目标发送网名"}，候选数据为 '+JSON.stringify(names),{caseId}));
      if (answer && typeof answer==='object' && Object.keys(answer).length===2 && 'rx' in answer && 'tx' in answer
        && typeof answer.rx==='string' && typeof answer.tx==='string'
        && names.includes(answer.rx) && names.includes(answer.tx) && answer.rx!==answer.tx
        && /RX|RECEIVE/i.test(answer.rx) && !/TX|TRANSMIT/i.test(answer.rx)
        && /TX|TRANSMIT/i.test(answer.tx) && !/RX|RECEIVE/i.test(answer.tx)) {
        rx ??= answer.rx;
        tx ??= answer.tx;
      }
    } catch {
      console.error('异名网络建议不可用，将按确定性规则检查');
    }
  }
  // 基准要求模型亲自给出可核验的答案，不能用本地兜底结果为失败的调用计分。
  if (requireModel && (!rx || !tx)) throw Error('模型配对未通过校验');
  rx ??= names.find(n=>/(^|_)RXD?$/i.test(n));
  tx ??= names.find(n=>/(^|_)TXD?$/i.test(n));
  if (!rx || !tx || rx===tx) throw Error('目标 UART 方向不明确，拒绝猜测对接');
  return {rx,tx};
}

/** 先看实际总线上拉与模块类型。同优先级有多个候选时要求点名，禁止按网表顺序猜电源。 */
export function selectRail(rails:string[],src:number,regulator:boolean,uart:boolean,signals:string[],
  components:Component[],explicit?:string):string {
  if (explicit!==undefined) {
    if (!rails.includes(explicit)) throw Error('目标供电轨不存在或电压未知 '+explicit);
    return explicit;
  }
  const vin=rails.filter(n=>/^VIN/i.test(n));
  const logic=rails.filter(n=>!vin.includes(n));
  const pulled=new Set(components.filter(c=>/^R\d/i.test(c.designator) &&
    c.pins.some(p=>signals.some(s=>/^(SDA|SCL)$/i.test(s) && new RegExp('(^|_)'+s+'$','i').test(p.net))))
    .flatMap(c=>c.pins.map(p=>p.net)).filter(n=>rails.includes(n)));
  const same=logic.filter(n=>nominal(n)===src), low=logic.filter(n=>nominal(n)===3.3);
  const choices=regulator?[vin,same,rails]:[[...pulled],...(uart?[low,same]:[same,low]),vin,rails];
  const group=choices.find(g=>g.length);
  if (group?.length!==1) throw Error('无法唯一确定目标供电轨，请用 --target-rail 指定');
  return group[0]!;
}

/** 根据真实引脚与供电网选择输入输出，不依赖位号或电阻出现顺序。 */
export async function planElectrical(cap:SubsystemCapsule,target:ProjectGraph,runner:EdaRunner,options:Options={}) {
  const a=cap.anchor;
  const names=target.nets.map(n=>n.name);
  const voltages=names.filter(n=>supply.test(n) && nominal(n)!>0);
  const input=a.pins.find(p=>/^(?:VCC|VDD|VIN|IN|V\+)$/i.test(p.name));
  const output=a.pins.find(p=>/^(?:OUT|VOUT)$/i.test(p.name));
  const src=input && nominal(input.net);
  if (!input || !src) throw Error('无法确定源供电引脚与电压');
  const uart=/CH340/i.test(label(a));
  const regulator=!!output || cap.members.some(c=>c.role==='feedback_divider');
  const rail=selectRail(voltages,src,regulator,uart,cap.signalPorts.map(p=>p.net),target.components,options.targetRail);
  const dst=nominal(rail)!;
  const max=limit(a);
  const risk = max && dst>max ? {
    code:'INPUT_OVERVOLTAGE',designator:a.designator,model:a.model,pin:input.number,pinName:input.name,
    rail,appliedV:dst,limitV:max,excessV:dst-max,
    alternatives:[{model:'LM2596-ADJ',maxInputV:40},{model:'TPS5430',maxInputV:36}]
      .filter(v=>v.maxInputV>dst),
    note:'替代方案需重新设计外围、核算浪涌及散热，不可直接换脚位。',
  } : null;
  const designatorMap:Record<string,string>=Object.create(null);
  const netMap:Record<string,string>=Object.create(null);
  const changes:Record<string,Change>=Object.create(null);
  const removed:string[]=[];
  const calculations:{led?:ReturnType<typeof ledResistor>; feedback?:ReturnType<typeof feedback>}={};
  const plan={anchor:a.designator,target:target.project,blocked:!!risk,risk,rail,src,dst,
    designatorMap,netMap,removed,changes,calculations};
  if (risk) return plan;
  const gnd=names.find(n=>/^GND$/i.test(n)) ?? names.find(ground);
  if (!gnd) throw Error('目标板缺少地网络');
  netMap[input.net]=rail;
  for (const p of cap.powerPorts) if (p.kind==='ground') netMap[p.net]=gnd;
  if (uart) {
    const {rx,tx}=await uartPair(names,options,cap.metadata.caseId);
    for (const p of a.pins) {
      if (/^TXD?$/i.test(p.name)) netMap[p.net]=rx;
      if (/^RXD?$/i.test(p.name)) netMap[p.net]=tx;
      if (dst===3.3 && /^V3$/i.test(p.name)) netMap[p.net]=rail;
    }
  }
  for (const port of cap.signalPorts) {
    if (!matchNet(port.net,/^(SDA|SCL)$/)) continue;
    const matches=names.filter(n=>new RegExp('(^|_)'+port.net+'$','i').test(n));
    if (matches.length!==1) throw Error('目标总线未找到或存在歧义 '+port.net);
    netMap[port.net]=matches[0]!;
  }
  // 仅剔除同一条总线、同电压供电的目标上拉。不同供电的上拉不能直接并联。
  for (const c of cap.members.filter(c=>c.role==='bus_pullup')) {
    const signal=c.pins.find(p=>/(^|_)(SDA|SCL)$/i.test(p.net));
    if (!signal) continue;
    const pullups=target.components.filter(r=>/^R\d/i.test(r.designator) &&
      r.pins.some(p=>p.net===netMap[signal.net]) && r.pins.some(p=>supply.test(p.net)));
    if (pullups.some(r=>r.pins.some(p=>supply.test(p.net)&&p.net!==rail))) throw Error('总线上拉电源冲突');
    if (pullups.length) removed.push(c.designator);
  }

  const parts=[a,...cap.members].filter(c=>!removed.includes(c.designator));
  const used=new Set(target.components.map(c=>c.designator.toUpperCase()));
  for (const c of parts) {
    const prefix=c.designator.replace(/\d+$/,'');
    let ref=c.designator, i=1;
    while (used.has(ref.toUpperCase())) ref=prefix+(i++);
    designatorMap[c.designator]=ref;
    used.add(ref.toUpperCase());
  }
  // 重算仅更新计划。实际器件值、料号以及两端连接由写入器统一使用这份映射。
  function change(c:Component,n:number) {
    changes[c.designator]={original:c.value,value:n+'R'};
  }
  for (const r of parts.filter(c=>c.role==='current_limit_resistor' && src!==dst)) {
    const led=parts.find(c=>c.role==='indicator_led' && c.pins.some(p=>!supply.test(p.net) && !ground(p.net)
      && r.pins.some(pin=>pin.net===p.net)));
    if (!led) throw Error('无法找到串联 LED');
    const vf=parseFloat(led.parameters['Forward Voltage'] ?? '1.9');
    calculations.led=ledResistor(src,dst,ohms(r.value),vf);
    change(r,calculations.led.selected);
  }
  const resistors=parts.filter(c=>c.role==='feedback_divider');
  if (resistors.length || options.targetVout!==undefined) {
    const fb=a.pins.find(p=>/^(FB|ADJ|FEEDBACK)$/i.test(p.name));
    const high=resistors.find(c=>c.pins.some(p=>p.net===output?.net));
    const low=resistors.find(c=>c.pins.some(p=>ground(p.net)));
    const oldV=output && nominal(output.net);
    if (!fb || !output || !oldV || !high || !low || high===low || resistors.length!==2 ||
        !resistors.every(r=>r.pins.some(p=>p.net===fb.net))) throw Error('无法可靠确定反馈分压拓扑');
    const destinations=voltages.filter(n=>n!==rail);
    const vout=options.targetVout ?? (destinations.length===1?nominal(destinations[0]!) : oldV);
    if (!vout || vout>=dst || !Number.isFinite(vout)) throw Error('目标降压输出无效');
    const ref=a.parameters['Reference Voltage'];
    calculations.feedback=feedback(label(a),oldV,vout,ohms(high.value),ohms(low.value),ref?parseFloat(ref):undefined);
    netMap[output.net]=destinations.find(n=>nominal(n)===vout) ?? (Number.isInteger(vout)?vout+'V':String(vout).replace('.','V'));
    change(high,calculations.feedback.high);
    change(low,calculations.feedback.low);
  }

  const occupied=new Set([...names,...Object.values(netMap)]);
  for (const n of cap.internalNets) {
    if (netMap[n.name]) continue;
    let name='CG_'+designatorMap[a.designator]+'_'+n.name;
    while (occupied.has(name)) name+='_1';
    netMap[n.name]=name;
    occupied.add(name);
  }
  for (const c of parts) for (const p of c.pins) if (p.net && !netMap[p.net]) {
    if (supply.test(p.net) && !names.includes(p.net)) throw Error('未匹配电源 '+p.net);
    netMap[p.net]=p.net;
  }

  const requests = new Map<string,string>();
  for (const c of parts) {
    if (changes[c.designator] && !/^(?:R|C)?0603$/i.test(c.footprint)) throw Error('重算器件封装不受支持 '+c.footprint);
    if (!/^(?:R|C)?0603$/i.test(c.footprint) || (c.lcscId && !changes[c.designator])) continue;
    const key=changes[c.designator]?.value ?? (/^R\d/i.test(c.designator)?ohms(c.value)+'R':c.value);
    if (/^\d+(?:\.\d+)?(?:R|[pnu]F)$/.test(key)) requests.set(c.designator,key);
  }
  const matches=await resolveParts(runner,[...requests.values()]);
  for (const [ref,key] of requests) {
    const match=matches.get(key);
    if (!match && changes[ref]) throw Error('未找到精确匹配的 0603 料号 '+key);
    const current=parts.find(c=>c.designator===ref)!.value;
    if (match) changes[ref]={...(changes[ref] ?? {original:current,value:current}),...match};
  }
  return plan;
}

export type ElectricalPlan = Awaited<ReturnType<typeof planElectrical>>;
