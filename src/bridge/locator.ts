// 定位专业版桌面客户端。安装目录可能不在当前终端继承的 PATH 中。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { execute } from './runner.js';

export interface Client {
  bin: string;
  version: string;
}

/** 只解析帮助首行的产品版本，忽略构建哈希，避免按字符串比较 128 和 70。 */
export function parseVersion(help: string): string {
  const match = /^(?:J?LCEDA|EasyEDA)\s+Pro\s+v?((\d+)\.(\d+)\.(\d+))\b/i.exec(help.trimStart());
  if (!match) throw new Error('无法识别专业版 --help 版本头');
  const major = Number(match[2]), minor = Number(match[3]), patch = Number(match[4]);
  if (major < 4 || (major === 4 && (minor < 1 || (minor === 1 && patch < 70)))) {
    throw new Error('需要专业版 4.1.70 或更高版本，检测到 ' + match[1]);
  }
  return match[1]!;
}

/** 查询卸载项，兼容刚安装、非系统盘以及未重启的终端。没有匹配项时 reg 返回 1。 */
function* registryDirs(): Generator<string> {
  for (const key of ['HKCU\\Software', 'HKLM\\Software', 'HKLM\\Software\\WOW6432Node']) {
    try {
      const output = execFileSync('reg.exe', ['query', key + '\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        '/s', '/v', 'InstallLocation', '/d', '/f', '*eda-pro*'],
      { windowsHide: true, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const line of output.split('\n')) {
        const folder = /InstallLocation\s+REG_SZ\s+(.+)/i.exec(line)?.[1]?.trim();
        if (folder) yield folder;
      }
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error;
    }
  }
}

/** 覆盖路径为明确选择，错误时不悄悄切换到另一套客户端。 */
function* candidates(): Generator<string> {
  if (process.env.LCEDA_PRO_BIN) {
    yield resolve(process.env.LCEDA_PRO_BIN);
    return;
  }
  const names = ['lceda-pro', 'easyeda-pro'];
  const windows = process.platform === 'win32';
  for (const folder of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) yield join(folder, windows ? name + '.exe' : name);
  }
  if (windows) {
    for (const dir of registryDirs()) for (const name of names) yield join(dir, name + '.exe');
    for (const name of names) {
      for (const root of [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
        process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
        if (root) yield join(root, name, name + '.exe');
      }
    }
  } else {
    for (const name of names) {
      yield join('/opt', name, name);
      yield join(homedir(), '.local/bin', name);
      for (const folder of ['/Applications', join(homedir(), 'Applications')]) {
        for (const label of [name, name === 'lceda-pro' ? 'JLCEDA Pro' : 'EasyEDA Pro']) {
          yield join(folder, label + '.app', 'Contents/MacOS', name);
        }
      }
    }
  }
}

/** 逐个试用已安装的二进制，PATH 中的旧版不应遮住合格版本。 */
export async function locateClient(): Promise<Client> {
  const errors: string[] = [];
  for (const bin of candidates()) {
    if (!existsSync(bin)) continue;
    try {
      return { bin, version: parseVersion(await execute(bin, ['--help'])) };
    } catch (error) {
      errors.push(bin + ' ' + String(error));
    }
  }
  throw new Error(errors.join('\n') || '未找到嘉立创EDA专业版，请检查 LCEDA_PRO_BIN');
}
