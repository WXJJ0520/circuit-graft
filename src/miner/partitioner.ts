// Component ↔ Net 多源分割。先对全板分配归属，再筛选锚点，确保单选和全板发现结果一致。
import type { Component, Net, Port, Pose, ProjectGraph, Role, SubsystemCapsule } from './types.js';

const ground = /^(?:[ADPS]?GND\d*|VSS|0V|EARTH)$/i;
const railVoltage = /^(?:(?:[AD]?V(?:CC|DD|IN|OUT|BUS|BAT|REF)|PWR|SYS)_)?\+?(\d+(?:\.\d+)?)V(\d*)$/i;
export const supply = /^(?:(?:(?:PWR|SYS|[AD]?V(?:CC|DD|IN|OUT|BUS|BAT|REF))_)?\+?\d+(?:\.\d+)?V\d*|[AD]?V(?:CC|DD|IN|OUT|BUS|BAT|REF)\w*|V[+-])$/i;
const bus = /(?:^|[_./-])(?:SDA|SCL|TXD?|RXD?|MISO|MOSI|SCK|CAN[HL]|USB[_-]?D[PM+-])\d*$/i;
const signals = (c: Component) => [...new Set(c.pins.map(p => p.net).filter(Boolean))];
const power = (net: string) => ground.test(net) || supply.test(net);
const resistor = (c: Component) => /^R\d/i.test(c.designator);
const capacitor = (c: Component) => /^C\d/i.test(c.designator);
const led = (c: Component) => /^LED/i.test(c.designator) || /^D\d/i.test(c.designator) && /LED/i.test(c.model + c.value);
const protection = (c: Component) => /ESD|TVS|保护/i.test(c.value + c.model + c.name);
const passive = (c: Component) => /^(?:R|C|D|L|FB|F|Y|X|LED|TVS|XTAL)\d/i.test(c.designator) || protection(c);

/** 不把连接器、测试点或普通二极管当成扩散起点。 */
function isAnchor(c: Component): boolean {
  return !protection(c) && (/^(?:U|IC|REG)\d/i.test(c.designator)
    || /CH340|AMS1117|\b(?:LDO|BUCK)\b|传感器/i.test(c.model + ' ' + c.name));
}

/** 同深度争用时优先参考 PCB 距离，无 PCB 时才比较同页坐标。 */
function distance(a: Component, b: Component): number {
  if (a.pcb && b.pcb) return Math.hypot(a.pcb.x-b.pcb.x, a.pcb.y-b.pcb.y);
  if (a.page !== b.page) return Infinity;
  return Math.hypot(a.schematic.x-b.schematic.x, a.schematic.y-b.schematic.y) * 10;
}

/** 供电边界只允许局部旁路元件；总线只吸收上拉或保护器件，绝不沿公共网络穿越到另一个模块。 */
function boundaryLeaf(anchor: Component, c: Component, net: string): boolean {
  const names = signals(c);
  if (supply.test(net)) return capacitor(c) && names.some(n => ground.test(n))
    && names.every(power) && distance(anchor,c) <= 1200;
  if (bus.test(net)) return protection(c) || (resistor(c) && names.some(n => supply.test(n)));
  return false;
}

/** 图分配使用受限最短路径，公共网络的叶节点不入队。只从功能 IC 沿局部信号走最多四跳。 */
function assign(parts: Component[], nets: Map<string,Net>, anchors: Component[]) {
  const byRef = new Map(parts.map(c => [c.designator, c]));
  const owner = new Map<Component, { anchor: Component; depth: number; distance: number }>();
  for (const anchor of anchors) {
    const seen = new Set([anchor]);
    const queue = [{ current: anchor, depth: 0 }];
    for (const { current, depth } of queue) {
      if (depth >= 4) continue;
      for (const name of signals(current)) {
        const net = nets.get(name);
        if (!net || ground.test(name)) continue;
        const boundary = power(name) || bus.test(name);
        if (boundary && current !== anchor) continue;
        for (const end of net.ends) {
          const next = byRef.get(end.designator);
          if (!next || seen.has(next) || !passive(next) || isAnchor(next)) continue;
          if (boundary && !boundaryLeaf(anchor, next, name)) continue;
          seen.add(next);
          const d = distance(anchor, next);
          const previous = owner.get(next);
          if (!previous || depth + 1 < previous.depth || (depth + 1 === previous.depth && d < previous.distance)) {
            owner.set(next, { anchor, depth: depth + 1, distance: d });
          }
          if (!boundary && !protection(next)) queue.push({ current: next, depth: depth + 1 });
        }
      }
    }
  }
  return owner;
}

/** 依据相邻元件及引脚功能识别角色。分压网络必须同时有反馈脚和至少两只支路电阻。 */
function classify(c: Component, anchor: Component, group: Component[]): Exclude<Role,'anchor_ic'> {
  const names = signals(c);
  if (led(c)) return 'indicator_led';
  if (protection(c)) return 'protection';
  if (/^(?:Y|X|XTAL)\d/i.test(c.designator) || /MHz|晶振/i.test(c.value)) return 'crystal_osc';
  if (capacitor(c) && names.some(n => ground.test(n)) &&
      !names.some(n => /^(?:XI|XO|OSC|XTAL)/i.test(n))) return 'decoupling_cap';
  if (resistor(c)) {
    if (names.some(n => bus.test(n)) && names.some(n => supply.test(n))) return 'bus_pullup';
    const local = names.filter(n => !power(n) && !bus.test(n));
    if (local.some(n => anchor.pins.some(p => p.net === n && /^(FB|ADJ|FEEDBACK)\b/i.test(p.name))
        && group.some(other => other !== c && resistor(other) && signals(other).includes(n)))) return 'feedback_divider';
    if (group.some(other => led(other) && signals(other).some(n => local.includes(n)))) return 'current_limit_resistor';
  }
  return 'passive_other';
}

/** 以最短有符号角差描述旋转，保留原坐标系中的平移量。 */
function relative(c: Pose, origin: Pose) {
  return { dx:c.x-origin.x, dy:c.y-origin.y, dTheta:((c.rotation-origin.rotation)%360+540)%360-180 };
}

/** 只解析网名明示的标称电压。VCC、VBUS 等不带数值的名字不等于特定电压。 */
export function nominal(net: string): number | null {
  if (ground.test(net)) return 0;
  const m = railVoltage.exec(net);
  return m ? Number(m[1] + (m[2] ? '.' + m[2] : '')) : null;
}

/** 内部网络的所有引脚必须位于本胶囊，单端、公共网络和跨模块连接保留到端口契约。 */
function capsule(project: string, anchor: Component, group: Component[], nets: Map<string,Net>): SubsystemCapsule {
  const all = [anchor,...group];
  const refs = new Set(all.map(c => c.designator));
  const internalNets: Net[] = [], powerPorts: Port[] = [], signalPorts: Port[] = [];
  for (const name of new Set(all.flatMap(signals))) {
    const net = nets.get(name)!;
    const pins: string[] = [], external: string[] = [];
    for (const end of net.ends) {
      (refs.has(end.designator) ? pins : external).push(end.designator + '.' + end.pin);
    }
    if (!external.length && pins.length > 1 && !power(name) && !bus.test(name)) {
      internalNets.push(net);
      continue;
    }
    (power(name) ? powerPorts : signalPorts).push({
      net:name, pins, external, nominalV:nominal(name),
      kind:ground.test(name) ? 'ground' : supply.test(name) ? 'supply' : 'signal',
    });
  }
  return {
    metadata: { schemaVersion:1, project, board:anchor.board, caseId:[project,anchor.board,anchor.designator].join(':') },
    anchor:{ ...anchor, role:'anchor_ic' },
    members:group.map(c => ({ ...c, role:classify(c,anchor,group) })),
    internalNets, powerPorts, signalPorts,
    layoutSnapshot:all.map(c => ({
      designator:c.designator,
      schematic:c.page === anchor.page ? relative(c.schematic,anchor.schematic) : null,
      pcb:c.pcb && anchor.pcb ? { ...relative(c.pcb,anchor.pcb),
        layer:c.pcb.layer, width:c.pcb.width, height:c.pcb.height } : null,
    })),
  };
}

/** 每块板单独建立邻接表。精确位号优先于型号关键词，避免 U1 同时命中 U10。 */
export function partition(graph: ProjectGraph, keyword?: string): SubsystemCapsule[] {
  const result: SubsystemCapsule[] = [];
  for (const board of new Set(graph.components.map(c => c.board))) {
    const parts = graph.components.filter(c => c.board === board)
      .sort((a,b) => a.designator.localeCompare(b.designator,'en',{numeric:true}));
    const nets = new Map(graph.nets.filter(n => n.board === board).map(n => [n.name,n]));
    const anchors = parts.filter(isAnchor);
    const owner = assign(parts,nets,anchors);
    for (const anchor of anchors) {
      result.push(capsule(graph.project,anchor,parts.filter(c => owner.get(c)?.anchor === anchor),nets));
    }
  }
  if (!keyword) return result;
  const key = keyword.toLowerCase();
  const exact = result.filter(c => c.anchor.designator.toLowerCase() === key);
  const matches = exact.length ? exact : result.filter(({anchor:a}) =>
    [a.model,a.name,a.value].some(s => s.toLowerCase().includes(key)));
  if (!matches.length) throw new Error('没有匹配的锚点 ' + keyword);
  return matches;
}
