// 实测证据采用逐行 JSON。白名单只保留统计字段，绝不写入密钥、提示词、回答或异常原文。
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Vendor } from './provider.js';

export interface RunRecord {
  vendor: Vendor;
  model: string;
  startedAt: string;
  durationMs: number;
  status: number | null;
  success: boolean;
}

/** 仅写本地忽略目录，使用 UTF-8 和 LF 方便按行复核。日志失败须让调用方知晓。 */
export async function recordRun(record: RunRecord): Promise<void> {
  const dir = '.circuit-graft';
  await mkdir(dir, { recursive: true });
  const { vendor, model, startedAt, durationMs, status, success } = record;
  const line = JSON.stringify({ vendor, model, startedAt, durationMs, status, success });
  await appendFile(join(dir, 'runs.jsonl'), line + '\n', { encoding: 'utf8', mode: 0o600 });
}
