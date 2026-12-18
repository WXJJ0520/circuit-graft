// 须显式开启真机测试。只使用自己的会话、夹具和临时文件，绝不访问用户工程。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import type { SubsystemCapsule } from '../src/miner/types.js';
import { cp, rename, mkdtemp, rm, writeFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { locateClient } from '../src/bridge/locator.js';
import { EdaRunner } from '../src/bridge/runner.js';
import { sandboxRoot, WorkspaceSandbox } from '../src/bridge/sandbox.js';

it.runIf(process.env.CIRCUIT_GRAFT_LIVE === '1')('真机自检、长脚本、会话与格式校验', async () => {
  const client = await locateClient();
  const runner = new EdaRunner(client.bin);
  expect(await runner.mode()).toBe('half_offline');
  expect(await runner.doctor()).toMatchObject({ connected: true, versionMatch: true });
  const id = await runner.open();
  try {
    expect((await runner.list()).some(s => s.sessionId === id)).toBe(true);
    const code = '/*' + 'x'.repeat(40000) + '*/\nreturn "中文自检";';
    expect(await runner.invoke(id, code)).toBe('中文自检');
  } finally {
    await runner.close(id);
  }
  // 合法空 BLOB 与缺失 DOCHEAD 的反例，检验外层成功是否掩盖了格式错误。
  const tmp = await mkdtemp(join(await sandboxRoot(), 'live-'));
  try {
    const file = join(tmp, 'sample.esch2');
    await writeFile(file, '{"type":"DOCHEAD"}||{"docType":"BLOB","uuid":"BLOB","client":"1122334455667788"}|\n', 'utf8');
    await runner.validate(file);
    await writeFile(file, '{}|\n', 'utf8');
    await expect(runner.validate(file)).rejects.toThrow('格式校验失败');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120000);

/** 同时哈希排序后的相对路径和文件内容，新增、删除、重命名或换行转换都会改变结果。 */
async function directoryHash(root: string) {
  const hash = createHash('sha256');
  const entries = await readdir(root,{recursive:true,withFileTypes:true});
  for (const e of entries.sort((a,b)=>join(a.parentPath,a.name).localeCompare(join(b.parentPath,b.name)))) {
    const path = join(e.parentPath,e.name);
    hash.update(path.slice(root.length),'utf8').update('\0');
    if (e.isFile()) hash.update(createHash('sha256').update(await readFile(path)).digest());
  }
  return hash.digest('hex');
}

it.runIf(process.env.CIRCUIT_GRAFT_LIVE === '1')('真机 mine 复合源板，核对三组器件和源目录哈希', async () => {
  const source = join('fixtures','donor-hub.eprj3');
  const before = await directoryHash(source);
  try {
    // 先验证两种实际文档；正式 mine 另起隔离会话，完全通过公开 CLI 入口执行。
    const runner = new EdaRunner((await locateClient()).bin);
    const work = await WorkspaceSandbox.forInspection(source);
    try {
      await runner.validate(join(work.directory,'sch/Main/P1.esch2'));
      await runner.validate(join(work.directory,'pcb/PCB1.epcb2'));
    } finally {
      await work.dispose();
    }
    const {stdout} = await promisify(execFile)(process.execPath,['dist/cli/index.js','mine',source],
      {encoding:'utf8',windowsHide:true,timeout:210000});
    const result = JSON.parse(stdout) as {capsules:SubsystemCapsule[]; warnings:string[]};
    expect(result.warnings).toEqual([]);
    expect(result.capsules.map(c=>c.anchor.model)).toEqual(['CH340G','LM75A','AMS1117-ADJ']);
    const [usb,sensor,power] = result.capsules;
    expect(usb!.members.map(m=>m.designator)).toEqual(['C1','C2','C3','C4','D1','D2','Y1']);
    expect(usb!.members.find(m=>m.designator==='Y1')?.role).toBe('crystal_osc');
    expect(usb!.members.filter(m=>m.role==='protection')).toHaveLength(2);
    expect(usb!.signalPorts.map(p=>p.net).sort()).toEqual(['RX','TX','USB_DM','USB_DP']);
    expect(sensor!.members.map(m=>m.designator)).toEqual(['C5','LED1','R1','R2','R3']);
    expect(sensor!.members.filter(m=>m.role==='bus_pullup')).toHaveLength(2);
    expect(sensor!.members.find(m=>m.designator==='R3')?.role).toBe('current_limit_resistor');
    expect(sensor!.members.find(m=>m.designator==='LED1')?.role).toBe('indicator_led');
    expect(power!.anchor.parameters['Max Input Voltage']).toBe('15V');
    expect(power!.members.map(m=>m.designator)).toEqual(['C6','C7','R4','R5']);
    expect(power!.members.filter(m=>m.role==='feedback_divider')).toHaveLength(2);
    expect(power!.internalNets.map(n=>n.name)).toEqual(['FB']);
    const poses = result.capsules.flatMap(c=>c.layoutSnapshot);
    expect(poses).toHaveLength(19);
    expect(poses.every(p=>p.pcb && p.pcb.width>0 && p.pcb.height>0 && p.schematic)).toBe(true);
    expect(poses.find(p=>p.designator==='C1')?.pcb).toMatchObject({dx:200,dy:80,dTheta:90,layer:1});
  } finally {
    expect(await directoryHash(source)).toBe(before);
  }
},240000);

it.runIf(process.env.CIRCUIT_GRAFT_LIVE === '1')('真机 edit 写入临时副本，恢复中文索引并核对落盘', async () => {
  const dir = await mkdtemp(join(await sandboxRoot(),'write-test-'));
  const source = join(dir,'中文测试.eprj3');
  const index = join(source,'源板.eprj3');
  try {
    await cp('fixtures/donor-hub.eprj3',source,{recursive:true});
    await rename(join(source,'donor-hub.eprj3'),index);
    const runner = new EdaRunner((await locateClient()).bin);
    const open = `
      const pcb = (await eda.dmt_Pcb.getAllPcbsInfo())[0];
      const tab = await eda.dmt_EditorControl.openDocument(pcb.uuid);
      if (!await eda.dmt_EditorControl.waitForDocumentReady(tab)) throw Error('PCB 未就绪');
      await eda.dmt_EditorControl.activateDocument(tab);
      const part = (await eda.pcb_PrimitiveComponent.getAll()).find(c=>c.getState_Designator()==='U1');
    `;
    await runner.edit(index,open + `
      await eda.pcb_PrimitiveComponent.modify(part.getState_PrimitiveId(),{x:1020});
      if (!await eda.pcb_Document.save()) throw Error('保存失败');
      return true;
    `);
    expect(await readdir(source)).toContain('源板.eprj3');
    expect(await runner.inspect(source,open+'return part.getState_X();')).toBe(1020);
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
},150000);
