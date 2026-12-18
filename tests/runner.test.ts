// 仅替换进程边界，实际读盘检查 --code-file 内容、清理和会话所有权。
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { parseVersion } from '../src/bridge/locator.js';
import { EdaRunner, execute } from '../src/bridge/runner.js';

const { call } = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('node:child_process', () => ({
  execFile: (_bin: string, args: string[], options: object, done: Function) => {
    try {
      done(null, { stdout: JSON.stringify(call(args, options)) });
    } catch (error) {
      done(error);
    }
  },
}));

it('按数值比较专业版版本并支持国内外客户端', () => {
  expect(parseVersion('\nJLCEDA Pro 4.1.128.eafc08c8')).toBe('4.1.128');
  expect(parseVersion('EasyEDA Pro v4.1.70')).toBe('4.1.70');
  expect(() => parseVersion('JLCEDA Pro 4.1.69')).toThrow('4.1.70');
  expect(() => parseVersion('标准版 5.0.0')).toThrow('无法识别');
});

it('模拟真机自检并检查 UTF-8 和无 shell 参数', async () => {
  const runner = new EdaRunner('mock');
  call.mockReturnValueOnce({ ok: true, value: { mode: 'HALF_OFFLINE' } })
    .mockReturnValueOnce({ ok: true, value: { connected: true, versionMatch: true } });
  expect(await runner.mode()).toBe('half_offline');
  expect((await runner.doctor()).connected).toBe(true);
  expect(call).toHaveBeenCalledWith(['doctor'], expect.objectContaining({ encoding: 'utf8', shell: false }));
});

it('超过 32KB 仍只传文件，调用结束回收脚本并保护用户窗口', async () => {
  const runner = new EdaRunner('mock');
  const code = '// 中文' + 'x'.repeat(40000) + '\r\nreturn 42;';
  let file = '';
  call.mockImplementation(([cmd, ...args]: string[]) => {
    if (cmd === 'open') return { ok: true, value: { sessionId: 'own' } };
    if (cmd === 'invoke') {
      expect(args).not.toContain('--code');
      expect(args.join(' ').length).toBeLessThan(512);
      file = args[args.indexOf('--code-file') + 1]!;
      expect(file).toMatch(/\.js$/);
      expect(readFileSync(file, 'utf8')).toBe(code.replace('\r\n', '\n'));
      return { ok: true, value: 42 };
    }
    return { ok: true, value: { status: 'closed' } };
  });
  const id = await runner.open();
  expect(await runner.invoke(id, code)).toBe(42);
  expect(existsSync(file)).toBe(false);
  await expect(runner.close('user')).rejects.toThrow('拒绝关闭');
  await runner.close(id);
  await expect(execute('mock', ['invoke', '--code', 'test'])).rejects.toThrow('--code-file');
});

it('超时不自动重放，外层和内层错误均不可忽略', async () => {
  const runner = new EdaRunner('mock');
  call.mockReset().mockImplementationOnce(() => { throw Object.assign(new Error(), { killed: true }); });
  await expect(runner.doctor()).rejects.toThrow('超时');
  expect(call).toHaveBeenCalledOnce();
  call.mockReturnValueOnce({ ok: false, error: { message: '桥接异常' } });
  await expect(runner.doctor()).rejects.toThrow('桥接异常');
  call.mockReturnValueOnce({ ok: true, value: { ok: false, problems: [{ message: '缺少文档头' }] } });
  await expect(runner.validate('test.esch2')).rejects.toThrow('缺少文档头');
});

it('完整流程只打开英文副本，关闭后校验，再同步到中文工程', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cg-flow-'));
  const project = join(root, '中文工程.eprj3');
  let copy = '';
  const order: string[] = [];
  try {
    mkdirSync(project);
    writeFileSync(join(project,'原索引.eprj3'),'{}\n','utf8');
    writeFileSync(join(project, 'a.esch2'), '原图|\r\n', 'utf8');
    call.mockImplementation(([cmd, ...args]: string[]) => {
      order.push(cmd!);
      if (cmd === 'open') {
        copy = args[args.indexOf('--path') + 1]!;
        expect(copy).toMatch(/^[\x21-\x7e]+\/board\.eprj3$/);
        expect(readFileSync(join(dirname(copy), 'a.esch2'), 'utf8')).toBe('原图|\n');
        return { ok: true, value: { sessionId: 'test' } };
      }
      if (cmd === 'invoke') {
        const code = readFileSync(args[args.indexOf('--code-file') + 1]!, 'utf8');
        if (code === 'return 42;') writeFileSync(join(dirname(copy), 'a.esch2'), '改图|\r\n', 'utf8');
        return { ok: true, value: 42 };
      }
      if (cmd === 'session') return { ok: true, value: { status: 'closed' } };
      expect(readFileSync(args[args.indexOf('--file') + 1]!, 'utf8')).toBe('改图|\n');
      expect(readFileSync(join(project, 'a.esch2'), 'utf8')).toBe('原图|\r\n');
      return { ok: true, value: { ok: true } };
    });
    expect(await new EdaRunner('mock').edit(project, 'return 42;')).toBe(42);
    expect(order).toEqual(['open', 'invoke', 'invoke', 'invoke', 'session', 'format']);
    expect(readFileSync(join(project, 'a.esch2'), 'utf8')).toBe('改图|\n');
    expect(existsSync(copy)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('只读会话异常时关闭窗口并丢弃副本，源索引与原理图原样保留', async () => {
  const source = mkdtempSync(join(tmpdir(),'cg-read-'));
  const index = join(source,'测试.eprj3');
  let copy = '';
  try {
    writeFileSync(index,'{}\r\n','utf8');
    mkdirSync(join(source,'sch'));
    writeFileSync(join(source,'sch','a.esch2'),'原始|\r\n','utf8');
    const runner = new EdaRunner('mock');
    const close = vi.spyOn(runner,'close');
    call.mockImplementation(([cmd, ...args]: string[]) => {
      if (cmd === 'open') {
        copy = args[args.indexOf('--path')+1]!;
        expect(copy).not.toContain('测试');
        return {ok:true,value:{sessionId:'read'}};
      }
      if (cmd === 'invoke') {
        const code = readFileSync(args[args.indexOf('--code-file')+1]!,'utf8');
        if (code.includes('waitForReady')) return {ok:true,value:true};
        writeFileSync(copy,'{"changed":true}\n','utf8');
        return {ok:false,error:{message:'提取异常'}};
      }
      return {ok:true,value:{status:'closed'}};
    });
    await expect(runner.inspect(index,'throw Error();')).rejects.toThrow('提取异常');
    expect(close).toHaveBeenCalledWith('read');
    expect(existsSync(copy)).toBe(false);
    expect(readFileSync(index,'utf8')).toBe('{}\r\n');
    expect(readFileSync(join(source,'sch','a.esch2'),'utf8')).toBe('原始|\r\n');
  } finally {
    rmSync(source,{recursive:true,force:true});
  }
});
