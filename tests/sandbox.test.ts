// 用真实临时目录模拟中文工程，验证双向拷贝和拒绝覆盖期间原件字节不变。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { guardOutput, sandboxRoot, WorkspaceSandbox } from '../src/bridge/sandbox.js';

let root: string;
let source: string;
let work: WorkspaceSandbox | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cg-test-'));
  source = join(root, '中文 目录', '传感器.eprj3');
  await mkdir(source, { recursive: true });
  await writeFile(join(source,'传感器.eprj3'),'{}\n','utf8');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await work?.dispose();
  work = undefined;
  await rm(root, { recursive: true, force: true });
});

it.each(['esch2', 'epcb2', 'epan2'])('双向净化 %s 并保留中文内容和内部文件名', async ext => {
  const name = '原图.' + ext;
  await writeFile(join(source, name), '\uFEFF首行|\r\n次行|', 'utf8');
  await writeFile(join(source, 'info.json'), '\uFEFF{}\r\n', 'utf8');
  const picture = Buffer.from([0xff, 13, 10, 0]);
  await writeFile(join(source, 'logo.png'), picture);
  work = await WorkspaceSandbox.create(source);
  expect(work.project).toMatch(/^[\x21-\x7e]+$/);
  expect(await readFile(join(work.directory, name), 'utf8')).toBe('首行|\n次行|\n');
  await writeFile(join(work.directory, name), '\uFEFF修改|\r\n', 'utf8');
  const validate = vi.fn(async (file: string) => {
    expect(file).toMatch(/^[\x21-\x7e]+$/);
    expect(await readFile(file, 'utf8')).toBe('修改|\n');
  });
  await work.syncBack(validate);
  expect(validate).toHaveBeenCalledOnce();
  expect(await readFile(join(source, name), 'utf8')).toBe('修改|\n');
  expect(await readFile(join(source, 'info.json'), 'utf8')).toBe('{}\n');
  expect(await readFile(join(source, 'logo.png'))).toEqual(picture);
});

it('拒绝非法 UTF-8、缺分隔符及中文沙箱根路径', async () => {
  const page = join(source, 'a.esch2');
  await writeFile(page, Buffer.from([0xff, 0x7c]));
  await expect(WorkspaceSandbox.create(source)).rejects.toThrow();
  await writeFile(page, '不完整\n', 'utf8');
  await expect(WorkspaceSandbox.create(source)).rejects.toThrow('分隔符');
  vi.stubEnv('CIRCUIT_GRAFT_WORKDIR', join(root, '中文'));
  await expect(sandboxRoot()).rejects.toThrow('短英文路径');
});

it('格式校验失败时原件完全不动', async () => {
  const path = join(source, 'page.esch2');
  await writeFile(path, '原图|\r\n', 'utf8');
  work = await WorkspaceSandbox.create(source);
  await expect(work.syncBack(async () => { throw new Error('格式错误'); })).rejects.toThrow('格式错误');
  expect(await readFile(path, 'utf8')).toBe('原图|\r\n');
});

it('拒绝覆盖用户在会话期间的修改', async () => {
  work = await WorkspaceSandbox.create(source);
  const path = join(source, 'local.elib2');
  await writeFile(path, '本机新增\n', 'utf8');
  await expect(work.syncBack(async () => undefined)).rejects.toThrow('拒绝覆盖');
  expect(await readFile(path, 'utf8')).toBe('本机新增\n');
});

it('空文档与三维模型逐字节保留，空流不送格式校验器', async () => {
  const data = Buffer.from([0xff, 13, 10, 0]);
  await writeFile(join(source, 'case.step'), data);
  await writeFile(join(source, 'empty.esch2'), '', 'utf8');
  work = await WorkspaceSandbox.create(source);
  const validate = vi.fn();
  await work.syncBack(validate);
  expect(validate).not.toHaveBeenCalled();
  expect(await readFile(join(source, 'case.step'))).toEqual(data);
  expect(await readFile(join(source, 'empty.esch2'), 'utf8')).toBe('');
});

it('输出目录和工作沙箱均不得指向源工程内部，拒绝时不创建子目录', async () => {
  await expect(guardOutput(source,join(source,'new','logs'))).rejects.toThrow('禁止向源工程');
  const index = join(source,'传感器.eprj3');
  await writeFile(index,'{}\n','utf8');
  await expect(guardOutput(index,source)).rejects.toThrow('禁止向源工程');
});
