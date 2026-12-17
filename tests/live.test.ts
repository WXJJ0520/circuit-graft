// 须显式开启真机测试。只使用自己的空会话和临时文件，绝不访问用户工程。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { locateClient } from '../src/bridge/locator.js';
import { EdaRunner } from '../src/bridge/runner.js';
import { sandboxRoot } from '../src/bridge/sandbox.js';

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
