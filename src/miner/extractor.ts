// 仅通过只读会话提取。盘上记录用于交叉核对，电气归属优先采用编辑器实际导出的网表。
import { readFile, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { EdaRunner } from '../bridge/runner.js';
import type { Component, Net, ProjectGraph } from './types.js';

/** 仅在打开之前读取副本，避免与编辑器的双向保存争用。跳过库文档中的模板位号。 */
async function readSheets(dir: string) {
  const index = JSON.parse(await readFile(join(dir, 'board.eprj3'), 'utf8'));
  const refs = new Map<string, string>();
  const sheets = join(dir, 'sch');
  for (const file of await readdir(sheets, { recursive: true })) {
    if (!file.endsWith('.esch2')) continue;
    const lines = (await readFile(join(sheets, file), 'utf8')).split('\n');
    let page = '';
    for (const line of lines) {
      if (!line) continue;
      const sep = line.indexOf('||');
      if (sep < 0) throw new Error('文档流缺少记录头 ' + file);
      const header = JSON.parse(line.slice(0, sep));
      if (header.type !== 'DOCHEAD' && header.type !== 'ATTR') continue;
      const data = JSON.parse(line.slice(sep + 2, -1));
      if (header.type === 'DOCHEAD') page = data.docType === 'SCH_PAGE' ? data.uuid : '';
      else if (page && data?.key === 'Designator') refs.set(page + '/' + data.parentId, data.value);
    }
  }
  return { refs, index };
}

/** 脚本只含固定代码，不拼接工程数据或用户输入。只调用本机 doc api 已公开的方法。 */
const collect = String.raw`
const components = [], placements = [], warnings = [];
const project = await eda.dmt_Project.getCurrentProjectInfo();
const sheets = await eda.dmt_Schematic.getAllSchematicsInfo();
const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
const editor = eda.dmt_EditorControl;

// 激活目标标签页后再读图元，防止把上一页的引脚误配给当前器件。
async function activate(doc) {
  const tab = await editor.openDocument(doc.uuid);
  if (!tab || !await editor.waitForDocumentReady(tab, 30000)) throw Error('文档未就绪 ' + doc.name);
  await editor.activateDocument(tab);
}
const pose = c => ({ x:c.getState_X(), y:c.getState_Y(), rotation:c.getState_Rotation() || 0 });
for (const page of pages) {
  await activate(page);
  const sheet = sheets.find(s => s.uuid === page.parentSchematicUuid);
  // 4.1.128 只读重开时偶尔停在 initialized 且 pendingTasks=0。此时仍须用真实网表核对。
  const state = await eda.sch_Document.waitForAllDocsConsistent({ timeoutMs:5000 });
  if (!state.ok && (!state.details?.length || state.details.some(d =>
      d.pendingTasks !== 0 || d.state !== 'initialized'))) throw Error('原理图拓扑尚未就绪 ' + page.name);
  const wires = await eda.sch_PrimitiveWire.getAll();
  const wireEnds = new Map();
  // 网表没有记录时仅回退到明确同名的线段端点，不能凭图形交叉推断电气相连。
  for (const w of wires) {
    const net = w.getState_Net();
    if (!net) continue;
    const lines = w.getState_Line();
    for (const line of Array.isArray(lines[0]) ? lines : [lines]) {
      for (let i=0; i+1<line.length; i+=2) {
        const key = line[i] + ',' + line[i+1];
        wireEnds.set(key, !wireEnds.has(key) || wireEnds.get(key) === net ? net : '');
      }
    }
  }
  let table = {};
  try {
    const file = await eda.sch_ManufactureData.getNetlistFile('topology','JLCEDA');
    table = JSON.parse(await file.text()).components;
    if (!table) throw Error('无器件表');
  } catch (error) {
    if (!state.ok) throw Error('无法确认画布一致性和网表 ' + page.name);
    table = {};
    warnings.push(page.name + ' 网表导出异常，仅使用明确的线端点和焊盘网络');
  }
  const byRef = new Map(Object.values(table).map(c => [c.props?.Designator,c]));
  const api = eda.sch_PrimitiveComponent;
  for (const c of await api.getAll()) {
    const ref = c.getState_Designator();
    if (!ref || ref.includes('?')) continue;
    const id = c.getState_PrimitiveId();
    const row = table[c.getState_UniqueId()] || byRef.get(ref);
    if (!row && !state.ok) throw Error('未就绪图页缺少网表器件 ' + ref);
    const props = row?.props || {};
    const parameters = c.getState_OtherProperty() || {};
    const raw = await api.getAllPinsByPrimitiveId(id);
    const geom = await eda.sch_SourcePin.getGeometry({projectId:project.uuid,
      schematicName:sheet.name,pageName:page.name,primitiveId:id});
    // 某些本地工程的 Source 层会返回空数组，优先使用实际画布引脚并保留几何回退。
    const pins = raw.map(pin => ({number:String(pin.getState_PinNumber()),name:pin.getState_PinName() || '',
      x:pin.getState_X(),y:pin.getState_Y()}));
    for (const g of geom.ok ? geom.value : []) {
      if (!pins.some(pin => pin.number === g.pinNumber)) {
        pins.push({ number:g.pinNumber, name:g.pinName, x:g.x, y:g.y });
      }
    }
    if (!pins.length) continue;
    for (const pin of pins) {
      const item = row?.pinInfoMap?.[pin.number];
      const end = wireEnds.get(pin.x+','+pin.y);
      if (item?.net && end && item.net !== end) warnings.push(ref+'.'+pin.number+' 导线与网表不一致');
      if (strict && (!item || (!item.net && end))) throw Error('网表缺失引脚或网络 '+ref+'.'+pin.number);
      pin.net = item?.net || end || '';
    }
    const foot = c.getState_Footprint();
    const supplier = c.getState_SupplierId() || props['Supplier Part'] || props['LCSC Part'] || '';
    components.push({id, pageId:page.uuid, sheetId:sheet.uuid, board:sheet.parentBoardName || '',
      page:sheet.name + '/' + page.name, designator:ref, name:c.getState_Name() || props.DeviceName || ref,
      model:c.getState_ManufacturerId() || props['Manufacturer Part'] || props.DeviceName || '',
      value:parameters.Value || props.Value || '',parameters,footprint:foot?.name || props.FootprintName || '',
      lcscId:/^C[0-9]+$/i.test(supplier) ? supplier.toUpperCase() : null,
      pins, schematic:pose(c), pcb:null});
  }
}
for (const board of pcbs) {
  await activate(board);
  for (const c of await eda.pcb_PrimitiveComponent.getAll()) {
    const ref = c.getState_Designator();
    if (!ref) continue;
    const id = c.getState_PrimitiveId();
    const box = await eda.pcb_Primitive.getPrimitivesBBox([id]);
    const pads = await eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId(id);
    placements.push({board:board.parentBoardName || '',ref,pcb:{...pose(c),layer:c.getState_Layer(),
      width:box.maxX-box.minX,height:box.maxY-box.minY},
      pads:Object.fromEntries(pads.map(p => [p.getState_PadNumber(), p.getState_Net()]))});
  }
}
return { components, placements, warnings };
`;

interface Snapshot {
  components: (Component & { id: string; sheetId: string; pageId: string })[];
  placements: { board: string; ref: string; pcb: NonNullable<Component['pcb']>; pads: Record<string,string> }[];
  warnings: string[];
}

/** 以实际封装位号为先。只有缺少独立焊盘且存在同组单元时才折叠 U1A/U1B。 */
export function mergeUnits(parts: Component[], physical: Set<string>, warnings: string[]): Component[] {
  const merged = new Map<string,Component>();
  for (const c of parts) {
    const ref = c.designator;
    const prefix = c.board + '/';
    const base = ref.replace(/^(.*\d)[A-Z]$/i,'$1');
    if (base !== ref && !physical.has(prefix+ref) && (physical.has(prefix+base)
      || parts.some(p=>p !== c && p.board === c.board && p.designator !== ref &&
        p.designator.replace(/^(.*\d)[A-Z]$/i,'$1') === base))) c.designator = base;
    const key = prefix + c.designator;
    const main = merged.get(key);
    if (!main) {
      merged.set(key,c);
      continue;
    }
    if (main.footprint && c.footprint && main.footprint !== c.footprint) {
      warnings.push(key + ' 物理封装冲突，保留首个器件，需人工复核');
      continue;
    }
    warnings.push(key + ' 合并分体单元 ' + ref + '，保留主单元位姿');
    for (const pin of c.pins) {
      const same = main.pins.find(p=>p.number === pin.number);
      if (!same) main.pins.push(pin);
      else if (!same.net) same.net = pin.net;
      else if (pin.net && same.net !== pin.net) warnings.push(key+'.'+pin.number+' 同号引脚网络冲突');
    }
  }
  return [...merged.values()];
}

/** 位号在板内关联，不能仅按返回顺序关联 PCB。冲突时保留网表连接并发出可复核的提示。 */
export async function extractGraph(source: string, runner: EdaRunner, readCopy?: (directory:string)=>Promise<void>, strict=false): Promise<ProjectGraph> {
  let disk: Awaited<ReturnType<typeof readSheets>> | undefined;
  const result = await runner.inspect<Snapshot>(source, 'const strict = '+strict+';\n'+collect, async dir => { disk = await readSheets(dir); await readCopy?.(dir); });
  if (!disk || !result.components.length) throw new Error('工程中没有可提取的带位号器件');
  const { refs, index } = disk;
  const { placements, warnings } = result;
  const components: Component[] = [];
  const nets = new Map<string, Net>();
  const placed = new Map(placements.map(p => [p.board + '/' + p.ref, p]));
  const units: Component[] = [];
  for (const { id, sheetId, pageId, ...c } of result.components) {
    const boardId = index.profile?.schematics?.[sheetId]?.board;
    c.board ||= index.profile?.boards?.[boardId]?.title || (index.pcb_count === 1 ? placements[0]?.board : '') || sheetId;
    const key = c.board + '/' + c.designator;
    const ref = refs.get(pageId + '/' + id);
    if (ref && ref !== c.designator) warnings.push(key + ' 源文件与画布位号不一致');
    units.push(c);
  }
  for (const c of mergeUnits(units,new Set(placed.keys()),warnings)) {
    const key = c.board + '/' + c.designator;
    const placement = placed.get(key);
    if (placement) c.pcb = placement.pcb;
    else warnings.push(key + ' 无匹配 PCB 位姿');
    components.push(c);
    for (const pin of c.pins) {
      const padNet = placement?.pads[pin.number];
      if (pin.net && padNet && pin.net !== padNet) warnings.push(key + '.' + pin.number + ' 两端网络不一致');
      if (strict && (pin.net || '') !== (padNet || '')) throw Error(key+'.'+pin.number+' 原理图与焊盘网络不一致');
      pin.net ||= padNet || '';
      if (!pin.net) continue;
      const netKey = JSON.stringify([c.board, pin.net]);
      const net: Net = nets.get(netKey) ?? { board: c.board, name: pin.net, ends: [] };
      net.ends.push({ designator: c.designator, pin: pin.number });
      nets.set(netKey, net);
    }
  }
  return { project: basename(source, '.eprj3'), components, nets: [...nets.values()], warnings };
}
