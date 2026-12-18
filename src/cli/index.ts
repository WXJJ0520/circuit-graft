#!/usr/bin/env node
// 在加载依赖新版本 Node 的子命令之前给出可操作的提示。
if (Number(process.versions.node.split('.')[0]) < 20) {
  console.error('CircuitGraft 需要 Node.js 20+，请执行 nvm use 20.19.0 后重试。');
  process.exit(1);
}

// 自检和文档探测独立运行，按需加载挖掘和移植模块。
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { locateClient } from '../bridge/locator.js';
import { EdaRunner } from '../bridge/runner.js';
import { sandboxRoot } from '../bridge/sandbox.js';

/** 已连接、桥接版本一致、模式正确、中文可无损写回，四项缺一不可。 */
async function doctor(runner: EdaRunner): Promise<void> {
  const mode = await runner.mode();
  const status = await runner.doctor();
  console.log('运行模式：' + mode + (mode === 'half_offline' ? '（半离线）' : '（需要半离线）'));
  console.log('桥接连接：' + (status.connected ? '已连接' : '未连接，请启动专业版客户端'));
  console.log('桥接版本：' + (status.bridgeVersion ?? '未知') + (status.versionMatch ? '（匹配）' : '（未匹配）'));
  const root = await sandboxRoot();
  const tmp = await mkdtemp(join(root, 'doctor-'));
  try {
    const file = join(tmp, 'check.txt');
    await writeFile(file, '中文|\n', 'utf8');
    if (await readFile(file, 'utf8') !== '中文|\n') throw new Error('沙箱读写不一致');
    console.log('英文沙箱：' + root + '（UTF-8 / LF 读写通过）');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  if (mode !== 'half_offline' || status.connected !== true || status.versionMatch !== true) {
    throw new Error('请检查运行模式、客户端进程与桥接版本');
  }
  console.log('真机自检通过');
}

/** API 探测依据当前客户端的文档签名，不将方法收录等同于业务运行成功。 */
async function main(): Promise<void> {
  const command = process.argv[2];
  if (command === 'benchmark-models') return (await import('./benchmark.js')).benchmark(process.argv.slice(3));
  if (command === 'verify-all') return (await import('./verify.js')).verifyAll(process.argv.slice(3));
  if (command === 'mcp') return (await import('../mcp/server.js')).serve();
  if (command === 'plan' || command === 'graft') {
    return (await import('./graft.js')).graftCommand(command==='graft',process.argv.slice(3));
  }
  if (command === 'mine') return (await import('./mine.js')).mine(process.argv.slice(3));
  if (command !== 'doctor' && command !== 'api-probe') throw new Error('用法：circuit-graft doctor | api-probe | mine | plan | graft | mcp | verify-all | benchmark-models');
  const client = await locateClient();
  console.log('客户端：' + client.bin);
  console.log('专业版版本：' + client.version);
  const runner = new EdaRunner(client.bin);
  if (command === 'doctor') return doctor(runner);
  for (const name of ['DMT_Project', 'SCH_PrimitiveComponent', 'PCB_Document', 'SYS_FileSystem']) {
    console.log(name + '：已收录 ' + await runner.probe(name) + ' 个方法');
  }
}

main().catch(error => {
  console.error('执行失败：' + (error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
