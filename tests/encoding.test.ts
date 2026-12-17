// Git 不会自动移除 UTF-8 BOM，编辑器配置也无法阻止外部程序写入 CRLF。
// 直接读取工作树字节，不让 Git 暂存时的换行转换掩盖实际问题。
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { binary } from '../src/bridge/sandbox.js';
import { expect, it } from 'vitest';

it.runIf(existsSync('.git'))('仓库文本全部使用 UTF-8 无 BOM 和 LF', async () => {
  const names = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8', windowsHide: true }).split('\0').filter(Boolean);
  for (const name of names) {
    if (binary.test(name)) continue;
    const bytes = await readFile(name);
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    expect(text, name).not.toMatch(/^\uFEFF|\r/);
    if (bytes.length && /\.(esch2|epcb2|epan2)$/i.test(name)) {
      expect(text, name).toMatch(/^(?:[^\n]*\|\n)+$/);
    }
  }
});
