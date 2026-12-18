// 只在显式运行基准时读取凭据。只发送公开夹具的 U3 电气摘要和两条示例网名。
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { locateClient } from '../bridge/locator.js';
import { EdaRunner } from '../bridge/runner.js';
import { uartPair } from '../adapter/planner.js';
import { logDirectory,type RunRecord } from '../llm/audit.js';
import type { Vendor } from '../llm/provider.js';
import { enhance } from '../miner/enhance.js';
import { extractGraph } from '../miner/extractor.js';
import { partition } from '../miner/partitioner.js';
import type { SubsystemCapsule } from '../miner/types.js';

const providers=[
  ['openai','OPENAI','gpt-5.4-mini'],['anthropic','ANTHROPIC','claude-sonnet-4-6'],
  ['gemini','GEMINI','gemini-3.5-flash-lite'],['deepseek','DEEPSEEK','deepseek-flash'],
  ['qwen','DASHSCOPE','qwen-plus'],
] as const;

/** 只取模型名与密钥，忽略 .env 中的路径和其他开关。已有进程配置优先。 */
export async function configured(file:URL|string) {
  let env:Record<string,string|undefined>={};
  try {env=parseEnv(await readFile(file,'utf8'));}
  catch (error) {if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;}
  const active=[];
  for (const [vendor,prefix,fallback] of providers) {
    const key=prefix+'_API_KEY',modelName=prefix+'_MODEL';
    const model=process.env[modelName] ?? env[modelName] ?? fallback;
    if (process.env[key]===undefined && env[key]) process.env[key]=env[key];
    if (!process.env[key]?.trim()) {
      console.error(vendor+' 未配置 '+key+'，已跳过');
      continue;
    }
    if (!/^[\w.:/-]{1,160}$/.test(model)) throw Error(modelName+' 格式错误');
    active.push({vendor,model,key});
  }
  return active;
}

/** 以独立 caseId 关联当次审计，HTTP 成功且业务答案正确才算通过。 */
export async function measure(capsule:SubsystemCapsule,vendor:Vendor,model:string,task:'U3'|'UART') {
  const caseId='benchmark-'+task+'-'+randomUUID();
  let valid=false;
  if (task==='U3') {
    const result=await enhance({...capsule,metadata:{...capsule.metadata,caseId}},vendor,model);
    // 接受等值的小数与中文单位，避免把 115V 或 3.15V 的末尾误当成 15V。
    valid=!!result.semantics?.voltageWarnings.some(s=>/(?:^|[^\d.])15(?:\.0+)?\s*(?:V|伏)/i.test(s));
  } else {
    const names=['MCU_UART1_TX','MCU_UART1_RX'];
    try {
      const pair=await uartPair(names,{vendor,model},caseId,true);
      valid=pair.rx===names[1] && pair.tx===names[0];
    } catch {valid=false;}
  }
  const log=await readFile(join(logDirectory(),'runs.jsonl'),'utf8');
  const entry=log.split('\n').find(line=>line.includes(caseId));
  if (!entry) throw Error('实测审计缺失');
  const record=JSON.parse(entry) as RunRecord;
  return {passed:valid && record.success && !!record.outputSha256,record};
}

export async function benchmark(args:string[]) {
  if (args.length) throw Error('benchmark-models 只从环境变量读取配置');
  const active=await configured(new URL('../../.env',import.meta.url));
  if (!active.length) return;
  const runner=new EdaRunner((await locateClient()).bin,180000);
  if (await runner.mode()!=='half_offline') throw Error('请使用半离线模式');
  const donor=fileURLToPath(new URL('../../fixtures/donor-hub.eprj3',import.meta.url));
  const [capsule]=partition(await extractGraph(donor,runner),'U3');
  if (capsule?.anchor.model!=='AMS1117-ADJ') throw Error('U3 公开夹具不匹配');
  for (const {vendor,model,key} of active) for (const task of ['U3','UART'] as const) {
    try {
      const {passed,record}=await measure(capsule,vendor,model,task);
      const proof=record.outputSha256?.slice(0,12) ?? '无响应摘要';
      const status=(passed?'通过':'失败')+' / '+record.durationMs+' ms';
      console.log('| '+[vendor,key,model+' · '+record.startedAt.slice(0,10),task,status,proof].join(' | ')+' |');
      if (!passed) process.exitCode=1;
    } catch {
      console.error(vendor+' '+task+' 基准或审计失败，未计入通过');
      process.exitCode=1;
    }
  }
}
