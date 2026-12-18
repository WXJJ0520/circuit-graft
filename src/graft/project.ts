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
      const header=JSON.parse(line.slice(0,split)),data=JSON.parse(line.slice(split+2,-1));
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

/** 只接受真实第 11 层四条闭合正交板框线。对有开槽、弧边或缺边的板框拒绝用外接矩形代替。 */
function scan(design:Design,target:ProjectGraph):Context {
  const edges=design.pcb.rows.slice(design.pcb.start).filter(r=>r.data.layerId===11);
  if (edges.length!==4 || edges.some(r=>r.header.type!=='LINE')) throw Error('只支持四边矩形板框');
  const segments=edges.map(({data:d})=>[d.startX,d.startY,d.endX,d.endY] as number[]);
  const corners=new Map<string,number>(), sides=new Set<string>();
  const outline=bounds(segments.map(([x,y,u,v])=>{
    if (![x,y,u,v].every(Number.isFinite) || (x===u)===(y===v)) throw Error('非正交板边');
    const ends=[x+','+y,u+','+v];
    for (const point of ends) corners.set(point,(corners.get(point)??0)+1);
    sides.add(ends.sort().join(':'));
    return {left:Math.min(x!,u!),right:Math.max(x!,u!),bottom:Math.min(y!,v!),top:Math.max(y!,v!)};
  }));
  if (sides.size!==4 || corners.size!==4 || [...corners.values()].some(v=>v!==2)) throw Error('板框不闭合');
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
