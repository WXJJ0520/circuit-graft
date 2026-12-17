// 工程只能在英文副本中交给 EDA。编辑器关闭以后，先净化、校验，再整体替换。
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const stream = /\.(esch2|epcb2|epan2)$/i;
export const binary = /\.(png|jpe?g|webp|pdf|zip|woff2|step|stp|wrl|obj|stl|glb|gltf|ttf|otf|woff|ico|bmp)$/i;

/** 严格解码，防止非法字节被静默替换成乱码。只修复换行和 BOM，不猜测丢失的分隔符。 */
function clean(name: string, data: Buffer): Buffer {
  // 空文档是编辑器创建的占位文件，没有任何记录需要追加分隔符。
  if (!data.length || binary.test(name)) return data;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/\r\n?/g, '\n');
  if (text.includes('\0')) throw new Error('疑似未知二进制文件，停止同步 ' + name);
  if (/\.(json|eprj3)$/i.test(name)) JSON.parse(text);
  if (!stream.test(name)) return Buffer.from(text, 'utf8');
  // 4.1.128 保存时可能省略最后一条完整 JSON 记录的结束符。仅对能完整解析的末条补齐。
  if (!text.endsWith('\n') && !text.endsWith('|')) {
    const last = text.slice(text.lastIndexOf('\n') + 1);
    const at = last.indexOf('||');
    if (at > 0 && JSON.parse(last.slice(0, at)).type && JSON.parse(last.slice(at + 2)) !== undefined) {
      if (text.split('\n').slice(0,-1).some(line => !line.endsWith('|'))) throw new Error('缺少分隔符 ' + name);
      return Buffer.from(text + '|\n', 'utf8');
    }
  }
  const lines = text.endsWith('\n') ? text.slice(0, -1) : text;
  if (lines.split('\n').some(line => !line.endsWith('|'))) {
    throw new Error('工程记录缺少行尾分隔符 | ' + name);
  }
  return Buffer.from(lines + '\n', 'utf8');
}

/** 遍历时不跟随链接，防止沙箱间接读写工程目录以外的文件。摘要保留原始字节差异。 */
async function snapshot(root: string, dest?: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  async function visit(relative: string): Promise<void> {
    const file = join(root, relative);
    const info = await lstat(file);
    if (info.isDirectory()) {
      entries.set(relative, 'dir');
      if (dest) await mkdir(join(dest, relative), { recursive: true });
      for (const name of await readdir(file)) await visit(join(relative, name));
    } else if (info.isFile()) {
      const bytes = await readFile(file);
      entries.set(relative, createHash('sha256').update(bytes).digest('hex'));
      if (dest) await writeFile(join(dest, relative), clean(relative || basename(root), bytes), { flag: 'wx' });
    } else {
      throw new Error('工程中存在链接或特殊文件 ' + file);
    }
  }
  await visit('');
  return entries;
}

/** 输出和审计目录都不能指向源工程。解析真实父目录，防止目录联接把输出带回源工程。 */
export async function guardOutput(source: string, directory: string) {
  const from = await realpath(source);
  const root = (await lstat(from)).isDirectory() ? from : dirname(from);
  let parent = resolve(directory);
  while (true) {
    try {
      parent = await realpath(parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
  const path = relative(root,parent);
  if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) throw new Error('禁止向源工程写入文件');
}

/** 沙箱根目录需可写且物理路径同样为短英文路径，避免中文用户名或目录联接绕过检查。 */
export async function sandboxRoot(source?: string): Promise<string> {
  const root = resolve(process.env.CIRCUIT_GRAFT_WORKDIR ||
    join(process.env.LOCALAPPDATA || tmpdir(), 'circuit-graft-work'));
  const check = (dir: string) => {
    if (dir.length > 120 || !/^[a-zA-Z0-9_./:\\-]+$/.test(dir)) {
      throw new Error('请将 CIRCUIT_GRAFT_WORKDIR 设为短英文路径（无空格）');
    }
  };
  check(root);
  if (source) await guardOutput(source,root);
  await mkdir(root, { recursive: true });
  check(await realpath(root));
  return root;
}

/** 每次操作独享副本，避免并发会话相互覆盖。原工程名包含中文也不会传给 CLI。 */
export class WorkspaceSandbox {
  private constructor(
    private readonly source: string,
    readonly directory: string,
    private readonly original: Map<string, string>,
  ) {}

  get project(): string {
    return join(this.directory, 'board.eprj3');
  }

  /** 真实工程的入口是目录内的 JSON 索引。只拷贝索引和设计子目录，避免带入同层无关文件。 */
  static async forInspection(input: string): Promise<WorkspaceSandbox> {
    const path = resolve(input);
    const stat = await lstat(path);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error('拒绝链接或特殊文件');
    const source = stat.isFile() ? dirname(path) : path;
    const files = await readdir(source);
    const indexes = stat.isFile() ? [basename(path)] : files.filter(f => /\.eprj3$/i.test(f));
    const index = indexes[0];
    if (!index || indexes.length !== 1 || !/\.eprj3$/i.test(index)) throw new Error('请指定唯一的 .eprj3 工程索引');
    const root = await sandboxRoot(source);
    const directory = await mkdtemp(join(root, 'read-'));
    const work = new WorkspaceSandbox(source, directory, new Map());
    try {
      await snapshot(join(source, index), work.project);
      for (const name of files) {
        if (/^(sch|pcb|panel|lib|libraries|assets|models|fonts)$/i.test(name)) {
          await snapshot(join(source, name), join(directory, name));
        }
      }
      return work;
    } catch (error) {
      await work.dispose();
      throw error;
    }
  }

  /** 拷入时先做字节检查，遇到异常直接回收本次临时目录，绝不改写原件。 */
  static async create(source: string): Promise<WorkspaceSandbox> {
    const path = resolve(source);
    if (!/\.eprj3$/i.test(path) || !(await lstat(path)).isDirectory()) {
      throw new Error('需要真实的 .eprj3 工程目录');
    }
    const root = await sandboxRoot(path);
    const dir = await mkdtemp(join(root, 'cg-'));
    try {
      const original = await snapshot(path, join(dir, 'board.eprj3'));
      return new WorkspaceSandbox(path, dir, original);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** 校验只读的净化副本。中文内部文件名仅在校验时使用英文别名，工程内引用保持原样。 */
  async syncBack(validate: (file: string) => Promise<void>): Promise<void> {
    if (!this.original.size) throw new Error('只读沙箱禁止回写');
    const ready = await mkdtemp(join(this.directory, 'ready-'));
    const updated = await snapshot(this.project, ready);
    for (const key of this.original.keys()) {
      if (!updated.has(key)) throw new Error('副本缺少原文件，拒绝覆盖 ' + key);
    }
    let index = 0;
    for (const [name, kind] of updated) {
      if (kind === 'dir' || !stream.test(name)) continue;
      if ((await lstat(join(ready, name))).size === 0) continue;
      const alias = join(this.directory, 'check-' + (++index) + '.' + name.split('.').pop());
      await writeFile(alias, await readFile(join(ready, name)), { flag: 'wx' });
      await validate(alias);
    }

    // 先在目标盘写完全部文件，规避跨盘 rename 失败和逐文件覆盖留下的半成品。
    const stage = await mkdtemp(join(dirname(this.source), '.cg-'));
    const backup = join(stage, 'original');
    let keepBackup = false;
    try {
      const next = join(stage, 'next');
      await cp(ready, next, { recursive: true });
      const current = await snapshot(this.source);
      if (current.size !== this.original.size ||
          [...current].some(([name, hash]) => this.original.get(name) !== hash)) {
        throw new Error('原工程已被其他程序修改，拒绝覆盖');
      }
      await rename(this.source, backup);
      try {
        await rename(next, this.source);
      } catch (error) {
        // 回滚也可能因文件占用失败，这时必须留下备份供人工恢复。
        keepBackup = true;
        try {
          await rename(backup, this.source);
          keepBackup = false;
        } catch (rollback) {
          throw new AggregateError([error, rollback], '原工程备份保留在 ' + backup);
        }
        throw error;
      }
    } finally {
      if (!keepBackup) await rm(stage, { recursive: true, force: true });
    }
  }

  /** 仅回收本次工作目录，不清理公共根目录或其他会话。 */
  async dispose(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}
