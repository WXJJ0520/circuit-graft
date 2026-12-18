// 写操作只作用于尚未发布的工程副本。复检另开会话，不能把缓存中的成功当成落盘成功。
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EdaRunner } from '../bridge/runner.js';
import type { Job, Stream } from '../graft/project.js';

interface PinRef { designator:string; name:string; primitiveId:string }
interface Finding { type:string; rule:string; primitives:PinRef[] }
interface Detailed { state:string; totalCount:number; failedItems:number; violations:unknown[] }
interface Snapshot { sch:Finding[]; pcb:Detailed; rats:string[]; schematic?:string; board?:string }
interface Repair extends Snapshot { fixedPins:PinRef[]; nets:string[]; jobId?:string }

/** 两次检查使用相同激活顺序。未成功取得完整 DRC 或飞线分页就中止，不能推断为零。 */
const inspect=String.raw`
const ed=eda.dmt_EditorControl, doc=eda.pcb_Document;
const project=await eda.dmt_Project.getCurrentProjectInfo();
const page=(await eda.dmt_Schematic.getAllSchematicPagesInfo())[0];
const sheet=(await eda.dmt_Schematic.getAllSchematicsInfo()).find(s=>s.uuid===page.parentSchematicUuid);
async function activate(item){
  const tab=await ed.openDocument(item.uuid);
  if (!await ed.waitForDocumentReady(tab,30000)) throw Error('文档未就绪');
  await ed.activateDocument(tab);
}
async function ratlines(){
  const names=[],seen=new Set();
  let cursor;
  for (;;) {
    const batch=await doc.getRatlines({limit:200,...(cursor?{cursor}:{})});
    names.push(...batch.items.map(i=>i.net));
    if (!batch.hasMore) return names;
    if (!batch.nextCursor || seen.has(batch.nextCursor)) throw Error('飞线分页中断');
    cursor=batch.nextCursor;
    seen.add(cursor);
  }
}
await activate(page);
const state=await eda.sch_Document.waitForAllDocsConsistent({timeoutMs:15000});
if (!state.ok) throw Error('原理图一致性超时 '+JSON.stringify(state.details));
const sch=await eda.sch_Drc.check(true,false,true);
if (!Array.isArray(sch)) throw Error('原理图 DRC 未返回明细');
let schematic,board,jobId;
const fixedPins=[];
if (repair) {
  // 以新位号、引脚号和当前器件 ID 三重定位。pinId 必须是完整的「器件 ID-引脚 ID」。
  const ids=new Map((await eda.sch_PrimitiveComponent.getAll()).map(c=>[c.getState_Designator(),c.getState_PrimitiveId()]));
  for (const issue of sch.filter(x=>x.rule==='CHECKFLOATPIN')) for (const pin of issue.primitives) {
    if (!repair.empty.some(([ref,num])=>ref===pin.designator && num===String(pin.name))) continue;
    const primitiveId=ids.get(pin.designator);
    if (!primitiveId || !pin.primitiveId.startsWith(primitiveId+'-')) throw Error('空脚归属不明');
    const nc=await eda.sch_SourcePin.setNoConnect({projectId:project.uuid,schematicName:sheet.name,
      pageName:page.name,primitiveId,pinId:pin.primitiveId,noConnect:true});
    if (!nc.ok || !nc.value.noConnect) throw Error('空脚标注失败 '+pin.primitiveId);
    fixedPins.push(pin);
  }
} else if (evidence) {
  schematic=await (await eda.sch_ManufactureData.getSvgFile('schematic')).text();
}
await activate((await eda.dmt_Pcb.getAllPcbsInfo())[0]);
const rats=await ratlines();
const pcb=await eda.pcb_Drc.checkDetailed();
if (!Array.isArray(pcb.violations) || !Number.isInteger(pcb.totalCount) || pcb.failedItems!==0 ||
    pcb.totalCount!==pcb.violations.length) throw Error('PCB DRC 检查未完整执行');
const nets=[...new Set(rats.filter(n=>n && repair?.routes.includes(n)))];
if (nets.length) {
  // 极限时长内只轮询同一作业，不重放。只提交本次映射且当前存在飞线的网络，保留原铜线和过孔。
  const job=await doc.startAutoRouting({existingPrimitiveMode:'keep',RoutingNets:nets,optimization:2,layers:[1,2]});
  jobId=job.jobId;
  const until=Date.now()+90000;
  for (;;) {
    await new Promise(r=>setTimeout(r,350));
    const status=await doc.getAutoJobStatus(jobId);
    if (status.state==='completed') break;
    if (status.error || ['failed','cancelled','canceled'].includes(status.state)) throw Error('布线失败 '+JSON.stringify(status));
    if (Date.now()>until) {
      await doc.cancelAutoJob(jobId);
      throw Error('局部布线超时');
    }
  }
  if (!await doc.save()) throw Error('PCB 保存失败');
}
if (evidence) {
  // 4.1.128 的 PCB 制造数据接口不提供直接 SVG；使用复检时重新导出的毫米坐标绘制铜层。
  const data=JSON.parse(await (await eda.pcb_ManufactureData.getAutoRouteJsonFile('routing')).text());
  const [x,X,y,Y]=data.boardOutline.bbox;
  const points=path=>path.map(p=>p.map(Number).join(',')).join(' ');
  const paths=['<rect width="100%" height="100%" fill="#101c26"/>',
    '<g transform="translate(0 '+(y+Y)+') scale(1 -1)">',
    '<polygon points="'+points(data.boardOutline.path)+'" fill="#153e40" stroke="#b9cbc2" stroke-width=".1"/>'];
  for (const t of data.tracks) paths.push('<polyline points="'+points(t.path)+'" stroke="'+(t.layer===1?'#ff835e':'#53afff')+'" stroke-width="'+Number(t.width)+'" stroke-linecap="round" fill="none"/>');
  for (const v of data.vias) paths.push('<circle cx="'+Number(v.location[0])+'" cy="'+Number(v.location[1])+'" r="'+Number(v.size[0])/2+'" fill="#efc25b" stroke="#182230" stroke-width=".08"/>');
  for (const c of Object.values(data.components)) {
    const [cx,cy]=c.location;
    paths.push('<g transform="translate('+Number(cx)+' '+Number(cy)+') rotate('+Number(c.rotation)+') scale('+(c.layer===2?-1:1)+' 1)">');
    for (const pad of Object.values(data.footprints[c.footprint].pads)) {
      if (pad.path?.length) paths.push('<polygon points="'+points(pad.path)+'" fill="#ffdc93"/>');
    }
    paths.push('</g>');
  }
  board='<svg xmlns="http://www.w3.org/2000/svg" viewBox="'+[x-1,y-1,X-x+2,Y-y+2].join(' ')+'">'+paths.join('')+'</g></svg>';
}
return {sch,pcb,rats,fixedPins,nets,jobId,schematic,board};
`;

/** 保留原线路的逐图元几何与网名。即使客户端报告 KEEP 成功，也要核对磁盘上的记录。 */
export function checkCopper(original:Stream,actual:Stream) {
  const saved=new Map(actual.rows.slice(actual.start).map(r=>[r.header.id,r]));
  for (const row of original.rows.slice(original.start)) {
    if (!['LINE','POLY','ARC','VIA','POUR','FILL'].includes(row.header.type)) continue;
    const found=saved.get(row.header.id);
    if (found?.header.type!==row.header.type || !found ||
      Object.keys(row.data).some(k=>JSON.stringify(row.data[k])!==JSON.stringify(found.data[k]))) {
      throw Error('原有铜线或板框变化 '+row.header.id);
    }
  }
}

/** 仅从原胶囊的空网引脚构造白名单，拒绝用 NC 掩盖移植时丢失的连接。 */
export async function repairBoard(runner:EdaRunner,dir:string,job:Job) {
  const {plan,capsule}=job;
  const empty=[capsule.anchor,...capsule.members].flatMap(c=>{
    const ref=plan.designatorMap[c.designator];
    return ref?c.pins.filter(p=>p.net==='').map(p=>[ref,p.number]):[];
  });
  const repair={empty,routes:Object.values(plan.netMap)};
  return runner.edit<Repair>(dir,'const evidence=false,repair='+JSON.stringify(repair)+';\n'+inspect);
}

/** 初检保留全部违规明细，复检按严重级别判定。未布通、规则失败或原有问题仍在时保守阻止发布。 */
export async function reviewBoard(runner:EdaRunner,dir:string,before:Repair,evidenceDir?:string) {
  const after=await runner.inspect<Snapshot>(dir,'const repair=null,evidence='+!!evidenceDir+';\n'+inspect);
  const floating=after.sch.filter(d=>d.rule==='CHECKFLOATPIN').flatMap(d=>d.primitives);
  const schDrc={before:before.sch,fixedPins:before.fixedPins,after:after.sch,
    passed:!after.sch.some(d=>/^(fatalError|error)$/i.test(d.type)) &&
      !before.fixedPins.some(p=>floating.some(f=>p.primitiveId===f.primitiveId))};
  const pcbRoute={ratlinesBefore:before.rats.length,ratlinesAfter:after.rats.length,nets:before.nets,jobId:before.jobId};
  const pcbDrc={before:before.pcb,after:after.pcb,passed:after.pcb.state==='passed' && after.pcb.totalCount===0 && !after.rats.length};
  if (evidenceDir) {
    await mkdir(evidenceDir);
    for (const [name,svg] of [['schematic',after.schematic],['pcb',after.board]] as const) {
      if (!svg?.includes('<svg') || !svg.includes('</svg>') || svg.includes('NaN')) throw Error('预览导出失败 '+name);
      await writeFile(join(evidenceDir,name+'.svg'),svg.replace(/^\uFEFF/,'').replace(/\r\n?/g,'\n')+'\n',{encoding:'utf8',flag:'wx'});
    }
  }
  return {schDrc,pcbRoute,pcbDrc};
}
