// 实测证据采用逐行 JSON。白名单只保留统计字段，绝不写入密钥、提示词、回答或异常原文。
import { appendFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import type { Vendor } from './provider.js';

export interface RunRecord {
  caseId?: string;
  outputSha256?: string;
  vendor: Vendor;
  model: string;
  startedAt: string;
  durationMs: number;
  status: number | null;
  success: boolean;
}

/** 记录和基准核对使用同一个目录，避免在不同启动路径下串读历史结果。 */
export function logDirectory() {
  return process.env.CIRCUIT_GRAFT_LOGDIR || fileURLToPath(new URL('../../.circuit-graft/', import.meta.url));
}

/** 仅写本地忽略目录，使用 UTF-8 和 LF 方便按行复核。日志失败须让调用方知晓。 */
export async function recordRun(record: RunRecord): Promise<void> {
  // 保持从不同工作目录启动时仍写入同一个项目的日志。
  const dir = logDirectory();
  await mkdir(dir, { recursive: true });
  const { caseId, outputSha256, vendor, model, startedAt, durationMs, status, success } = record;
  const line = JSON.stringify({ caseId, outputSha256, vendor, model, startedAt, durationMs, status, success });
  await appendFile(join(dir, 'runs.jsonl'), line + '\n', { encoding: 'utf8', mode: 0o600 });
}
