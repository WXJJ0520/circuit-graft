// 胶囊只描述源板事实。角度单位为度，原理图坐标单位为 0.01 英寸，PCB 单位为 mil。
export interface Pose {
  x: number;
  y: number;
  rotation: number;
}

export interface BoardPose extends Pose {
  layer: number;
  width: number;
  height: number;
}

export interface Pin {
  number: string;
  name: string;
  net: string;
  x: number;
  y: number;
}

/** 保留原始参数字符串及单位，避免把器件标称值误当成已查证的极限值。 */
export interface Component {
  board: string;
  page: string;
  designator: string;
  name: string;
  model: string;
  value: string;
  parameters: Record<string, string>;
  footprint: string;
  lcscId: string | null;
  pins: Pin[];
  schematic: Pose;
  pcb: BoardPose | null;
}

export interface Net {
  board: string;
  name: string;
  ends: { designator: string; pin: string }[];
}

/** 相同网络名仅在同一块板内连通，端点保留引脚编号。 */
export interface ProjectGraph {
  project: string;
  components: Component[];
  nets: Net[];
  warnings: string[];
}

export type Role = 'anchor_ic' | 'feedback_divider' | 'current_limit_resistor' | 'bus_pullup'
  | 'decoupling_cap' | 'crystal_osc' | 'protection' | 'indicator_led' | 'passive_other';

export interface Port {
  net: string;
  pins: string[];
  external: string[];
  kind: 'ground' | 'supply' | 'signal';
  nominalV: number | null;
}

export interface RelativePose {
  dx: number;
  dy: number;
  dTheta: number;
}

export interface Semantics {
  summary: string;
  supplyRanges: { net: string; minV: number; maxV: number }[];
  voltageWarnings: string[];
}

/** 相对布局以主器件为原点。跨图页或没有对应 PCB 的几何用 null 表示，不能伪造零距离。 */
export interface SubsystemCapsule {
  metadata: { schemaVersion: 1; project: string; board: string; caseId: string };
  anchor: Component & { role: 'anchor_ic' };
  members: (Component & { role: Exclude<Role, 'anchor_ic'> })[];
  internalNets: Net[];
  powerPorts: Port[];
  signalPorts: Port[];
  layoutSnapshot: {
    designator: string;
    schematic: RelativePose | null;
    pcb: (RelativePose & Pick<BoardPose, 'layer' | 'width' | 'height'>) | null;
  }[];
  semantics?: Semantics;
}
