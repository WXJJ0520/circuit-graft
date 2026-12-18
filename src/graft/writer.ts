// 在关闭的副本中按原生记录迁移；绝不同时修改编辑器正在持有的目录。
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkspaceSandbox } from '../bridge/sandbox.js';
import type { EdaRunner } from '../bridge/runner.js';
import type { Component, Pose, ProjectGraph } from '../miner/types.js';
import { checkCopper, repairBoard, reviewBoard } from '../drc/loop.js';
import { extractGraph } from '../miner/extractor.js';
import { readDesign, type Job, type Design, type Stream, type Row } from './project.js';

const json=JSON.stringify;
const uid=(key:string)=>createHash('sha256').update(key,'utf8').digest('hex').slice(0,16);

/** 通过 Designator 属性反查本端图元，不假定原理图与 PCB 使用相同图元编号。 */
function componentRows(rows:Row[],ref:string) {
  const id=rows.find(r=>r.header.type==='ATTR' && r.data.key==='Designator' && r.data.value===ref)?.data.parentId;
  const part=rows.find(r=>r.header.type==='COMPONENT' && r.header.id===id);
  if (!part || !id) throw Error('无法定位图元 '+ref);
  const attrs=rows.filter(r=>r.header.type==='ATTR' && r.data.parentId===id);
  return {id:String(id),part,attrs};
}

/** 原库段原样复用。只带入所选器件的器件、符号与封装定义，碰到同 UUID 异内容则停止。 */
function library(stream:Stream) {
  const groups=new Map<string,string[]>();
  let group:string[]=[];
  for (const row of stream.rows.slice(0,stream.start)) {
    if (row.header.type==='DOCHEAD') {
      group=[];
      groups.set(row.data.uuid,group);
    }
    group.push(row.line);
  }
  return groups;
}

/** 保留原图元行；把组件、属性、焊盘映射和导线整组追加，避免半组悬空引用。 */
async function inject(job:Job, target:Stream, dir:string, pcb:boolean, counter:{ticket:number}) {
  const {plan,donor,capsule}=job;
  const source=pcb?donor.pcb:donor.sch;
  const rows=source.rows.slice(source.start);
  const original=target.rows.slice(target.start);
  const existing=library(target), available=library(source);
  const additions:string[]=[], libraries:string[]=[];
  const knownNets=new Set(original.filter(r=>r.header.type==='NET').map(r=>r.header.id));
  const ids=new Set(original.map(r=>r.header.id));
  function emit(type:string,id:string,data:object) {
    if (ids.has(id)) throw Error('图元 ID 冲突 '+id);
    ids.add(id);
    additions.push(json({type,id,ticket:++counter.ticket})+'||'+json(data)+'|');
  }
  for (const pos of plan.layout!.placements) {
    const ref=plan.designatorMap[pos.ref]!;
    const c=[capsule.anchor,...capsule.members].find(c=>c.designator===pos.ref)!;
    const {id,part,attrs}=componentRows(rows,pos.ref);
    const next=uid(plan.targetSha256+'#'+ref);
    const change=plan.changes[pos.ref];
    const props:Record<string,string>={Designator:ref,'Unique ID':next};
    if (change) {
      props.Value=change.value;
      if (change.value!==change.original) {
        props.Name=change.value;
        props['Manufacturer Part']=change.value;
      }
      if (change.lcscId) {
        props['Supplier Part']=change.lcscId;
        props.Supplier='LCSC';
      }
    }
    for (const key of ['Device','Symbol','Footprint']) {
      const uuid=attrs.find(r=>r.data.key===key)?.data.value;
      if (!uuid) continue;
      const group=available.get(uuid);
      if (!group) throw Error('缺少内嵌库 '+key+' '+ref);
      if (existing.has(uuid)) {
        if (existing.get(uuid)!.join('\n')!==group.join('\n')) throw Error('库 UUID 冲突 '+uuid);
      } else {
        existing.set(uuid,group);
        libraries.push(...group);
      }
    }
    const pose=pcb?pos.pcb:pos.schematic;
    const dx=pose.x-part.data.x,dy=pose.y-part.data.y;
    const data={...part.data,x:pose.x,y:pose.y};
    if (pcb) Object.assign(data,{angle:pose.rotation,layerId:pos.pcb.layer,attrs:{...part.data.attrs,'Unique ID':next}});
    else Object.assign(data,{rotation:pose.rotation});
    emit('COMPONENT',next,data);
    // 补充供应商字段时沿用同类型属性的样式，新增属性只存数据，不显示到画布上。
    const keys=new Set(attrs.map(r=>r.data.key));
    const template=attrs.find(r=>r.data.key==='Value') ?? attrs[0]!;
    const list=attrs.map(r=>r.data);
    for (const key of Object.keys(props)) {
      if (!keys.has(key) && !(pcb && key==='Unique ID')) list.push({...template.data,key,x:null,y:null,valueVisible:false});
    }
    for (const attr of list) {
      const field:Row['data']={...attr,parentId:next,value:props[attr.key]??attr.value};
      if (typeof attr.x==='number' && typeof attr.y==='number') {
        if (pcb) {
          const x=attr.x-part.data.x,y=attr.y-part.data.y;
          const angle=plan.layout!.rotation;
          field.x=pose.x+[x,-y,-x,y][angle/90]!;
          field.y=pose.y+[y,x,-y,-x][angle/90]!;
          field.angle=((attr.angle??0)+angle)%360;
        } else {
          field.x=attr.x+dx;
          field.y=attr.y+dy;
        }
      }
      const attrId=pcb?next+(attr.key==='Designator'?'ee1':uid(attr.key).slice(0,6)):uid(next+attr.key);
      emit('ATTR',attrId,field);
    }
    if (pcb) {
      for (const pad of rows.filter(r=>r.header.type==='PAD_NET')) {
        const tuple=JSON.parse(pad.header.id!);
        if (tuple[1]!==id) continue;
        tuple[1]=next;
        const padNet=pad.data.padNet?plan.netMap[pad.data.padNet]:'';
        if (padNet===undefined) throw Error('未映射焊盘 '+ref);
        emit('PAD_NET',json(tuple),{...pad.data,padNet});
        const netId=json(['NET',padNet]);
        if (padNet && !knownNets.has(netId)) {
          knownNets.add(netId);
          emit('NET',netId,{netType:null,specialColor:null,retLine:true,differentialName:null,
            isPositiveNet:false,equalLengthGroupName:null});
        }
      }
    } else {
      // 只复制引脚直接相连的线段并赋予最终网络标签，避免带入胶囊外的分支。
      const connected=new Set<string>();
      for (const pin of c.pins.filter(p=>p.net)) {
        const line=rows.find(r=>r.header.type==='LINE' && ((r.data.startX===pin.x && r.data.startY===pin.y)
          || (r.data.endX===pin.x && r.data.endY===pin.y)));
        if (!line) throw Error('引脚缺少明确线端点 '+ref+'.'+pin.number);
        if (connected.has(line.header.id!)) continue;
        connected.add(line.header.id!);
        const old=line.data.lineGroup;
        const wire=rows.find(r=>r.header.type==='WIRE' && r.header.id===old);
        const tag=rows.find(r=>r.header.type==='ATTR' && r.data.parentId===old && r.data.key==='NET');
        if (!wire || !tag) throw Error('需要带网名的原理图导线 '+ref);
        const group=uid(next+'wire'+pin.number);
        emit('WIRE',group,wire.data);
        emit('LINE',uid(group),{...line.data,lineGroup:group,startX:line.data.startX+dx,startY:line.data.startY+dy,
          endX:line.data.endX+dx,endY:line.data.endY+dy});
        emit('ATTR',uid(group+'net'),{...tag.data,parentId:group,value:plan.netMap[pin.net],
          x:tag.data.x===null?null:tag.data.x+dx,y:tag.data.y===null?null:tag.data.y+dy});
      }
    }
  }
  const lines=[...target.rows.slice(0,target.start).map(r=>r.line),...libraries,...original.map(r=>r.line),...additions];
  await writeFile(join(dir,target.path),lines.join('\n')+'\n','utf8');
}

/** 坐标、角度和引脚逐项核对；未改动的目标器件也必须通过相同的回归检查。 */
function verifyGraph(job:Job,graph:ProjectGraph,pcb:Stream) {
  const {plan,capsule,target}=job;
  const count=target.components.length+plan.layout!.placements.length;
  if (graph.components.length!==count || graph.warnings.length) throw Error('回读器件数量或拓扑告警异常 '+graph.warnings.join('；'));
  function check(c:Component,ref:string,sch:Pose,board:Component['pcb'],original:boolean) {
    const actual=graph.components.find(p=>p.designator===ref);
    if (!actual) throw Error('回读缺少 '+ref);
    for (const [p,q] of [[sch,actual.schematic],[board,actual.pcb]] as const) {
      if ((!p || !q) ? p!==q : p.x!==q.x || p.y!==q.y || (p.rotation-q.rotation)%360!==0) {
        throw Error('回读位姿不符 '+ref+' '+json([p,q]));
      }
    }
    // 编辑器旋转封装后用浮点三角函数重算包围盒，30 mil 可能回读成 30.000000000000004。
    // 仅允许尺寸的机器舍入误差。上面的坐标、角度比较不使用任何容差。
    const mismatch=(a:number,b:number)=>!Number.isFinite(a+b) ||
      Math.abs(a-b)>8*Number.EPSILON*Math.max(1,Math.abs(a),Math.abs(b));
    if (board && actual.pcb && (mismatch(board.width,actual.pcb.width) || mismatch(board.height,actual.pcb.height))) {
      throw Error('回读包围盒不符 '+ref);
    }
    if (actual.pcb?.layer!==board?.layer || actual.pins.length!==c.pins.length) throw Error('层或引脚数不符 '+ref);
    for (const pin of c.pins) {
      const expected=original||!pin.net?pin.net:plan.netMap[pin.net];
      if (actual.pins.find(p=>p.number===pin.number)?.net!==expected) throw Error('回读网络不符 '+ref+'.'+pin.number);
    }
    const change=original?undefined:plan.changes[c.designator];
    if (change) {
      const attrs=componentRows(pcb.rows.slice(pcb.start),ref).attrs;
      const value=(key:string)=>attrs.find(r=>r.data.key===key)?.data.value;
      if (actual.value!==change.value || actual.lcscId!==change.lcscId ||
        value('Value')!==change.value || value('Supplier Part')!==change.lcscId) {
        throw Error('双端参数或料号不符 '+ref+' '+json([actual.value,actual.lcscId,change]));
      }
    }
  }
  for (const c of target.components) check(c,c.designator,c.schematic,c.pcb,true);
  for (const p of plan.layout!.placements) {
    const c=[capsule.anchor,...capsule.members].find(c=>c.designator===p.ref)!;
    check(c,plan.designatorMap[p.ref]!,p.schematic,p.pcb,false);
  }
  return {components:count,verified:true,coordinateError:0,netMismatches:0};
}

/** 将检查明细传回 CLI，同时以异常中断同步，避免不合格的工程替换目标板。 */
export class DrcFailure extends Error {
  constructor(readonly report:Awaited<ReturnType<typeof reviewBoard>>) { super('双端复检未通过，工程未发布'); }
}

/** 阻断发生在创建写沙箱之前。格式校验、真机重开与比对均在提交目录前完成。 */
export async function writeGraft(runner:EdaRunner,job:Job,target:string,output?:string,skipDrc=false,evidenceDir?:string) {
  if (job.plan.blocked || !job.plan.layout) throw Error('安全护栏已阻断写入');
  const work=await WorkspaceSandbox.create(target);
  try {
    const host=await readDesign(work.directory);
    if (host.hash!==job.plan.targetSha256) throw Error('目标工程已变化，请重新规划');
    const index=JSON.parse(await readFile(work.project,'utf8'));
    const counter={ticket:Math.max(index.ticket??0,index.g_ticket??0,...[...host.sch.rows,...host.pcb.rows].map(r=>r.header.ticket??0))};
    await inject(job,host.sch,work.directory,false,counter);
    await inject(job,host.pcb,work.directory,true,counter);
    index.ticket=index.g_ticket=counter.ticket;
    await writeFile(work.project,json(index,null,2)+'\n','utf8');
    const initial=skipDrc?undefined:await repairBoard(runner,work.directory,job);
    let drc:Awaited<ReturnType<typeof reviewBoard>>|undefined;
    let verification!:ReturnType<typeof verifyGraph>;
    await work.syncBack(file=>runner.validate(file),async ready=>{
      let disk!:Design;
      const graph=await extractGraph(ready,runner,async dir=>{disk=await readDesign(dir);},true);
      checkCopper(host.pcb,disk.pcb);
      verification=verifyGraph(job,graph,disk.pcb);
      if (initial) {
        drc=await reviewBoard(runner,ready,initial,evidenceDir);
        if (!drc.schDrc.passed || !drc.pcbDrc.passed) throw new DrcFailure(drc);
      }
    },output);
    return {verification,...drc};
  } finally {
    await work.dispose();
  }
}
