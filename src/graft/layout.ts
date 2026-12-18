// 仅做正交刚体变换。PCB 使用 mil，原理图使用 0.01 英寸，两套空间禁止混算。
import type { Component, Pose, SubsystemCapsule } from '../miner/types.js';

export interface Rect {left:number; bottom:number; right:number; top:number}
export interface Context {
  outline:Rect;
  obstacles:Rect[];
  schematic:Rect;
}
export interface Placement {ref:string; schematic:Pose; pcb:Pose & {layer:number;width:number;height:number}}

/** 元件使用已经考虑原旋转角的画布包围盒，只有再转奇数个直角才互换宽高。 */
export function box(p:Pose & {width:number;height:number}):Rect {
  return {left:p.x-p.width/2,right:p.x+p.width/2,bottom:p.y-p.height/2,top:p.y+p.height/2};
}

export function bounds(items:Rect[]):Rect {
  if (!items.length) throw Error('缺少可用几何信息');
  return {left:Math.min(...items.map(i=>i.left)),right:Math.max(...items.map(i=>i.right)),
    bottom:Math.min(...items.map(i=>i.bottom)),top:Math.max(...items.map(i=>i.top))};
}

/** 精确交换坐标，避免三角函数产生 90° 余弦残差。 */
function rotate(x:number,y:number,degrees:number) {
  switch (degrees) {
    case 90: return {x:-y,y:x};
    case 180:return {x:-x,y:-y};
    case 270:return {x:y,y:-x};
    default:return {x,y};
  }
}

const gap=20;
function separated(a:Rect,b:Rect) {
  return a.right+gap<=b.left || a.left>=b.right+gap || a.top+gap<=b.bottom || a.bottom>=b.top+gap;
}

/** 将刚体整体矩形的左下角贴到板边或障碍物的右侧、上侧，枚举每个候选空区的极点。 */
function place(rect:Rect,{outline:o,obstacles}:Context) {
  const xs=[o.left,...obstacles.map(b=>b.right)].sort((a,b)=>a-b);
  const ys=[o.bottom,...obstacles.map(b=>b.top)].sort((a,b)=>a-b);
  for (const startY of ys) for (const startX of xs) {
    const left=startX+gap,bottom=startY+gap;
    const right=left+rect.right-rect.left, top=bottom+rect.top-rect.bottom;
    if (right+gap>o.right || top+gap>o.top) continue;
    if (obstacles.every(b=>separated({left,bottom,right,top},b))) {
      return {x:left-rect.left,y:bottom-rect.bottom};
    }
  }
}

/** 原理图整体放到既有图元右侧。保留所有引脚和标签的平移关系，不旋转原理图。 */
export function pack(cap:SubsystemCapsule,removed:string[],context:Context) {
  const parts:Component[]=[cap.anchor,...cap.members].filter(c=>!removed.includes(c.designator));
  const origin=cap.anchor.pcb;
  if (!origin || parts.some(c=>!c.pcb || c.page!==cap.anchor.page)) throw Error('需要同页且有完整 PCB 位姿的胶囊');
  const minX=Math.min(...parts.flatMap(c=>[c.schematic.x,...c.pins.map(p=>p.x)]));
  // 文字基线常偏离电气网格。偏移量取整到 10 个原理图单位，避免引入 NETOBJECTONGRID。
  const dx=Math.ceil((context.schematic.right+200-minX)/10)*10;
  // 以器件和引脚的最高点对齐目标图面；所有线端、标签由写入器跟随同一个偏移量。
  const maxY=Math.max(...parts.flatMap(c=>[c.schematic.y,...c.pins.map(p=>p.y)]));
  const dy=Math.round((context.schematic.top-maxY)/10)*10;
  for (const rotation of [0,90,180,270]) {
    const relative=parts.map(c=>{
      const local=cap.layoutSnapshot.find(s=>s.designator===c.designator)?.pcb;
      if (!local) throw Error('缺少 PCB 相对快照 '+c.designator);
      const pos=rotate(local.dx,local.dy,rotation);
      return {...pos,layer:local.layer,rotation:(origin.rotation+local.dTheta+rotation+360)%360,
        width:rotation%180?local.height:local.width,height:rotation%180?local.width:local.height};
    });
    const rect=bounds(relative.map(box));
    const anchor=place(rect,context);
    if (!anchor) continue;
    const placements:Placement[]=parts.map((c,i)=>{
      const p=relative[i]!;
      return {ref:c.designator,schematic:{...c.schematic,x:c.schematic.x+dx,y:c.schematic.y+dy},
        pcb:{...p,x:p.x+anchor.x,y:p.y+anchor.y}};
    });
    return {rotation,anchor,gap,width:rect.right-rect.left,height:rect.top-rect.bottom,placements};
  }
  throw Error('四个正交方向均无法在板框内安全放置');
}
