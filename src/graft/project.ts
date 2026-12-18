// 只在英文副本里解析设计流。索引和文件内容组成指纹，防止规划后目标工程被其他程序修改。
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { EdaRunner } from '../bridge/runner.js';
import { extractGraph } from '../miner/extractor.js';
import type { ProjectGraph, SubsystemCapsule } from '../miner/types.js';
import { nominal, partition, supply } from '../miner/partitioner.js';
import { planElectrical, type ElectricalPlan, type Options } from '../adapter/planner.js';
import { box, bounds, pack, type Context, type Rect } from './layout.js';

// EDA 记录的载荷类型由图元决定。保留未知字段，写入时仅替换已核对的字段。
export interface Row {
  header:{type:string;id?:string;ticket:number};
  data:Record<string,any>;
  line:string;
}
export interface Stream { path:string; rows:Row[]; start:number }
export interface Design { sch:Stream; pcb:Stream; hash:string }
export interface GraftPlan extends ElectricalPlan {
  context:Context | null;
  occupied:string[];
  rails:{net:string;nominalV:number|null}[];
  signals:string[];
  layout:ReturnType<typeof pack>|null;
  targetSha256:string;
}

/** 一次移植只允许唯一的图页和 PCB；不尝试猜测多板工程中的目的图页。 */
export async function readDesign(dir:string):Promise<Design> {
  const hash=createHash('sha256').update(await readFile(join(dir,'board.eprj3')));
  const files=await readdir(dir,{recursive:true});
  async function load(ext:string,doc:string):Promise<Stream> {
    const paths=files.filter(f=>f.endsWith(ext));
    if (paths.length!==1) throw Error('需要唯一的 '+ext+' 文档');
    const path=paths[0]!;
    const text=await readFile(join(dir,path),'utf8');
    hash.update(path,'utf8').update(text,'utf8');
    const rows:Row[]=text.trimEnd().split('\n').map(line=>{
      const split=line.indexOf('||');
      if (split<1 || !line.endsWith('|')) throw Error('无法解析文档流 '+path);
      const header=JSON.parse(line.slice(0,split));
      // 布线器优化会写入只有记录头的撤销行（|||）。原文保留，但不能再当成有效铜线。
      if (header.id && header.type && line.length===split+3) {
        return {header:{...header,type:'DELETED'},data:{},line};
      }
      const data=JSON.parse(line.slice(split+2,-1));
      if (!header.type || !data || typeof data!=='object') throw Error('不支持的记录 '+path);
      return {header,data,line};
    });
    const start=rows.findIndex(r=>r.header.type==='DOCHEAD'&&r.data.docType===doc);
    if (start<0 || rows.slice(start+1).some(r=>r.header.type==='DOCHEAD')) throw Error('主文档必须为最后一个独立文档段');
    return {path,rows,start};
  }
  const sch=await load('.esch2','SCH_PAGE'),pcb=await load('.epcb2','PCB');
  return {sch,pcb,hash:hash.digest('hex')};
}

/** 原生折线名为 POLY。只展开直线段，拒绝把内凹、多余边或开槽当成矩形。 */
export function boardOutline(edges:Row[]):Rect {
  const segments:number[][]=[];
  const arcs:Row['data'][]=[];
  for (const {header,data:d} of edges) {
    if (header.type==='ARC') arcs.push(d);
    else if (header.type==='LINE') segments.push([d.startX,d.startY,d.endX,d.endY]);
    else if (edges.length===1 && ['POLY','POLYLINE'].includes(header.type)) {
      const path=d.path ?? d.points;
      if (!Array.isArray(path)) throw Error('缺少折线路径');
      const points=path.flatMap(p=>p==='L'?[]:p && typeof p==='object'&&!Array.isArray(p)?[p.x,p.y]:[p]).flat();
      if (points.length===8 && (d.closed===true || header.type==='POLY')) points.push(...points.slice(0,2));
      if (points.length!==10 || points[0]!==points[8] || points[1]!==points[9]) throw Error('矩形折线未闭合');
      for (let i=0;i<8;i+=2) segments.push(points.slice(i,i+4));
    } else throw Error('未知板框图元');
  }
  if (segments.length!==4 || (arcs.length && arcs.length!==4)) throw Error('需要四边矩形板框');
  const ends=new Map<string,number>();
  const outline=bounds(segments.map(([x,y,u,v])=>{
    if (![x,y,u,v].every(Number.isFinite) || (x===u)===(y===v)) throw Error('非正交板边');
    for (const key of [x+','+y,u+','+v]) ends.set(key,(ends.get(key)??0)+1);
    return {left:Math.min(x!,u!),right:Math.max(x!,u!),bottom:Math.min(y!,v!),top:Math.max(y!,v!)};
  }));
  // 每个圆角必须连接对应外边上的两个切点。内缩最大半径，避开圆弧切除区。
  let inset=0;
  const corners=new Set<string>();
  for (const a of arcs) {
    const {startX:x,startY:y,endX:u,endY:v,angle}=a;
    const r=Math.abs(x-u);
    const vertical=(n:number)=>n===outline.left||n===outline.right;
    const horizontal=(n:number)=>n===outline.top||n===outline.bottom;
    const first=vertical(x)&&horizontal(v);
    const key=first?x+','+v:u+','+y;
    if (!r || ![x,y,u,v].every(Number.isFinite) || r!==Math.abs(y-v) || Math.abs(angle)!==90 ||
        !(first || vertical(u)&&horizontal(y)) || corners.has(key) ||
        !ends.delete(x+','+y) || !ends.delete(u+','+v)) throw Error('圆角与板边不匹配');
    corners.add(key);
    inset=Math.max(inset,r);
  }
  const {left,right,bottom,top}=outline;
  if (arcs.length?ends.size!==0:ends.size!==4 || [...ends.values()].some(n=>n!==2) ||
    [left,right].some(x=>[bottom,top].some(y=>!ends.has(x+','+y)))) throw Error('板框不闭合');
  if (new Set(segments.map(([x,y,u])=>x===u?'x'+x:'y'+y)).size!==4 ||
      Math.min(right-left,top-bottom)<=2*inset) throw Error('板边重复或无可用空间');
  return {left:left+inset,right:right-inset,top:top-inset,bottom:bottom+inset};
}

function scan(design:Design,target:ProjectGraph):Context {
  const outline=boardOutline(design.pcb.rows.slice(design.pcb.start).filter(r=>r.data.layerId===11));
  const shapes:Rect[]=[];
  for (const {data:d} of design.sch.rows.slice(design.sch.start)) {
    for (const [x,y] of [[d.x,d.y],[d.startX,d.startY],[d.endX,d.endY],[d.dotX1,d.dotY1],[d.dotX2,d.dotY2]]) {
      if (Number.isFinite(x)&&Number.isFinite(y)) shapes.push({left:x,bottom:y,right:x,top:y});
    }
  }
  const obstacles=target.components.flatMap(c=>c.pcb?[box(c.pcb)]:[]);
  const pcbCount=design.pcb.rows.slice(design.pcb.start).filter(r=>r.header.type==='COMPONENT').length;
  if (obstacles.length!==pcbCount) throw Error('存在未关联的 PCB 障碍物，停止自动放置');
  return {outline,obstacles,schematic:bounds(shapes)};
}

export interface Job {plan:GraftPlan; donor:Design; target:ProjectGraph; capsule:SubsystemCapsule}

/** 两端通过 inspect 读取同一份沙箱中的原始数据与画布。越限时连写沙箱都不创建。 */
export async function planGraft(runner:EdaRunner,source:string,dest:string,anchor:string,options:Options):Promise<Job> {
  let donor!:Design,host!:Design;
  const graph=await extractGraph(source,runner,async dir=>{donor=await readDesign(dir);});
  const matches=partition(graph,anchor);
  if (matches.length!==1) throw Error('请选择唯一锚点');
  const capsule=matches[0]!;
  const target=await extractGraph(dest,runner,async dir=>{host=await readDesign(dir);});
  const electrical=await planElectrical(capsule,target,runner,options);
  // 越限优先返回结构化风险，即使目标没有可识别的板框也不能掩盖电气风险。
  const context=electrical.blocked?null:scan(host,target);
  const layout=context?pack(capsule,electrical.removed,context):null;
  const occupied=target.components.map(c=>c.designator);
  const rails=target.nets.filter(n=>supply.test(n.name)).map(n=>({net:n.name,nominalV:nominal(n.name)}));
  const signals=target.nets.map(n=>n.name).filter(n=>!supply.test(n)&&nominal(n)!==0);
  if (!electrical.blocked && (target.warnings.length || graph.warnings.length)) {
    throw Error('请先处理双端拓扑告警 '+[...target.warnings,...graph.warnings].join('，'));
  }
  return {plan:{...electrical,context,occupied,rails,signals,layout,targetSha256:host.hash},donor,target,capsule};
}
