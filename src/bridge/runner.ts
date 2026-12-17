// 用 Node 直接启动客户端，避开 PowerShell 丢失 stdout 和 shell 参数转义。
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sandboxRoot, WorkspaceSandbox } from './sandbox.js';

const exec = promisify(execFile);
const cliPath = (path: string) => path.replaceAll('\\', '/');

/** 超时只终止本次 CLI 进程。编辑器内脚本可能仍在执行，不能自动重试写操作。 */
export async function execute(bin: string, args: string[], timeout = 30000): Promise<string> {
  if (args[0] === 'invoke' && (!args.includes('--code-file') || args.includes('--code'))) {
    throw new Error('invoke 只允许 --code-file');
  }
  try {
    const { stdout } = await exec(bin, args, {
      encoding: 'utf8', windowsHide: true, shell: false, timeout, maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const failure = error as Error & { killed?: boolean; stdout?: string; stderr?: string };
    if (failure.killed) throw new Error('CLI 超时，操作结果未知，禁止自动重放');
    throw new Error((failure.stdout || failure.stderr || failure.message).trim().slice(0, 1000));
  }
}

/** 只管理本实例创建的无界面会话，避免误关用户正在编辑的窗口。 */
export class EdaRunner {
  private readonly owned = new Set<string>();

  constructor(private readonly bin: string, private readonly timeout = 60000) {}

  /** 命令退出成功不等于业务成功，必须检查 JSON 信封。 */
  private async request<T>(args: string[], timeout = 30000): Promise<T> {
    const raw = await execute(this.bin, args, timeout);
    const response = JSON.parse(raw) as { ok: boolean; value: T; error?: { message?: string } };
    if (response?.ok !== true) throw new Error(response?.error?.message || 'CLI 返回失败 ' + args[0]);
    return response.value;
  }

  /** CLI 在不同版本可能返回大写模式，统一转为小写再判断。 */
  async mode(): Promise<string> {
    const result = await this.request<{ mode: string }>(['mode', 'query']);
    return result.mode.toLowerCase();
  }

  /** 保留连接状态和版本匹配状态，不能把离线探测成功当成桥接已连接。 */
  doctor() {
    return this.request<{ connected: boolean; versionMatch: boolean | null; bridgeVersion: string | null }>(['doctor']);
  }

  /** 只读查询本机文档，返回公开的方法数量，不执行电路操作。 */
  async probe(name: string): Promise<number> {
    const result = await this.request<{ methods: unknown[] }>(['doc', 'api', '--class-name', name]);
    if (!Array.isArray(result.methods) || !result.methods.length) throw new Error(name + ' 未发现方法');
    return result.methods.length;
  }

  /** 无参数时打开空白测试会话，工程路径只取自已完成映射的沙箱。 */
  async open(work?: WorkspaceSandbox): Promise<string> {
    const args = ['open', '--headless', 'true'];
    if (work) args.push('--path', cliPath(work.project));
    const { sessionId } = await this.request<{ sessionId: string }>(args, this.timeout);
    if (!sessionId) throw new Error('未收到会话编号');
    this.owned.add(sessionId);
    return sessionId;
  }

  /** 列表也包含用户窗口和历史会话，不据此推断所有权。 */
  list() {
    return this.request<Array<{ sessionId: string; status: string }>>(['session', 'list']);
  }

  /** 仅在确认关闭后才释放所有权，失败时可再次关闭。 */
  async close(id: string): Promise<void> {
    if (!this.owned.has(id)) throw new Error('拒绝关闭非本实例创建的会话');
    const result = await this.request<{ status: string }>(['session', 'close', '--session', id, '--destroy']);
    if (result.status !== 'closed') throw new Error('会话未关闭');
    this.owned.delete(id);
  }

  /** 无论脚本长短都写 UTF-8 临时文件，不把源码塞进 Windows 的 32KB 命令行。 */
  async invoke<T>(id: string, source: string): Promise<T> {
    if (!this.owned.has(id)) throw new Error('会话不属于本实例');
    const dir = await mkdtemp(join(await sandboxRoot(), 'js-'));
    try {
      const file = join(dir, 'run.js');
      await writeFile(file, source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), 'utf8');
      return await this.request<T>(['invoke', '--session', id, '--code-file', cliPath(file),
        '--timeout', String(this.timeout)], this.timeout + 5000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** 真机上外层 ok 只表示校验器运行成功，内层 ok 才代表数据合格。 */
  async validate(file: string): Promise<void> {
    const result = await this.request<{ ok: boolean; problems?: Array<{ message: string }> }>(
      ['format', 'validate', '--file', cliPath(file)]);
    if (result.ok !== true) throw new Error('工程格式校验失败 ' + (result.problems?.[0]?.message ?? file));
  }

  /** 只读提取仅在独立副本中运行；即使编辑器自动保存或脚本异常，也没有回写路径。 */
  async inspect<T>(source: string, script: string, readCopy?: (dir: string) => Promise<void>): Promise<T> {
    const work = await WorkspaceSandbox.forInspection(source);
    try {
      await readCopy?.(work.directory);
      const id = await this.open(work);
      try {
        // 刚打开时 notLoaded 会立即返回 false。只轮询只读就绪状态，不重放提取脚本。
        await this.invoke(id, `
          const deadline = Date.now() + 30000;
          do {
            if (await eda.dmt_Project.waitForReady(undefined, 3000)
                && await eda.dmt_Project.getCurrentProjectInfo()) return true;
            await new Promise(resolve => setTimeout(resolve, 200));
          } while (Date.now() < deadline);
          throw new Error("工程加载超时");
        `);
        return await this.invoke<T>(id, script);
      } finally {
        await this.close(id);
      }
    } finally {
      await work.dispose();
    }
  }

  /** 有写入时必须等待编辑器落盘，关闭会话后才能读盘。失败时不把半成品同步回去。 */
  async edit<T>(source: string, script: string): Promise<T> {
    const work = await WorkspaceSandbox.create(source);
    let closed = false;
    try {
      const id = await this.open(work);
      let result: T;
      try {
        await this.invoke(id, 'if (!await eda.dmt_Project.waitForReady(undefined, 30000)) throw new Error("工程未就绪");');
        result = await this.invoke<T>(id, script);
        if (result && typeof result === 'object' && 'ok' in result && result.ok === false) {
          throw new Error('脚本报告操作失败，已取消同步');
        }
        await this.invoke(id, [
          'const project = await eda.dmt_Project.getCurrentProjectInfo();',
          'if (!project?.uuid) throw new Error("无法确认当前工程");',
          'const state = await eda.sch_SourceDocument.waitForPersistReady({projectId: project.uuid});',
          'if (state?.ok !== true || state.value?.notApplicable) throw new Error("无法确认本地落盘");',
          'return true;',
        ].join('\n'));
      } finally {
        await this.close(id);
        closed = true;
      }
      await work.syncBack(file => this.validate(file));
      return result;
    } catch (error) {
      // 打开超时或关闭失败时，编辑器可能仍持有副本；保留目录，避免删掉使用中的文件。
      if (!closed) throw new Error(String(error) + '，请核查保留的沙箱 ' + work.directory);
      throw error;
    } finally {
      if (closed) await work.dispose();
    }
  }
}
