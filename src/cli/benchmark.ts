// 只在显式运行基准时读取凭据。只发送公开夹具的 U3 电气摘要和两条示例网名。
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { locateClient } from '../bridge/locator.js';
import { EdaRunner } from '../bridge/runner.js';
import { uartPair } from '../adapter/planner.js';
import { logDirectory,type RunRecord } from '../llm/audit.js';
import type { Vendor } from '../llm/provider.js';
import { enhance } from '../miner/enhance.js';
import { extractGraph } from '../miner/extractor.js';
import { partition } from '../miner/partitioner.js';
import type { SubsystemCapsule } from '../miner/types.js';

// 各厂商依次为：厂商标识、环境变量前缀、直连默认模型、可选的阿里云百炼托管默认模型。
type ProviderSpec = readonly [Vendor, string, string, string?];
const providers: readonly ProviderSpec[] = [
  ['openai', 'OPENAI', 'gpt-5.4-mini'],
  ['anthropic', 'ANTHROPIC', 'claude-sonnet-4-6'],
  ['gemini', 'GEMINI', 'gemini-3.1-flash-lite'],
  ['deepseek', 'DEEPSEEK', 'deepseek-chat', 'deepseek-v4.1-flash'],
  ['qwen', 'DASHSCOPE', 'qwen-plus'],
  ['glm', 'ZHIPU', 'glm-5', 'glm-5.4'],
  ['kimi', 'MOONSHOT', 'kimi-k2.5', 'kimi-k2.5'],
];

/** 只取模型名与密钥，忽略 .env 中的路径和其他开关。已有进程配置优先。 */
export async function configured(file:URL|string) {
  let env:Record<string,string|undefined>={};
  try {env=parseEnv(await readFile(file,'utf8'));}
  catch (error) {if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;}
  // 进程环境变量优先加载百炼密钥，供 qwen 及未配置直连密钥的百炼托管厂商安全复用。
  if (process.env.DASHSCOPE_API_KEY===undefined && env.DASHSCOPE_API_KEY) {
    process.env.DASHSCOPE_API_KEY=env.DASHSCOPE_API_KEY;
  }
  const hasBailian=!!process.env.DASHSCOPE_API_KEY?.trim();
  const active=[];
  for (const [vendor,prefix,directFallback,bailianFallback] of providers) {
    const directKey=prefix+'_API_KEY',modelName=prefix+'_MODEL';
    if (process.env[directKey]===undefined && env[directKey]) process.env[directKey]=env[directKey];
    const useDirect=!!process.env[directKey]?.trim();
    const useBailian=!useDirect && !!bailianFallback && hasBailian;
    if (!useDirect && !useBailian) {
      console.error(vendor+' 未配置 '+directKey+'，已跳过');
      continue;
    }
    const key=useDirect?directKey:'DASHSCOPE_API_KEY';
    const fallback=useDirect?directFallback:bailianFallback!;
    // 支持在同一厂商的 *_MODEL 中以英文逗号分隔配置多个待测型号，按顺序展开校验。
    const rawModels=process.env[modelName] ?? env[modelName] ?? fallback;
    const models=rawModels.split(',').map(s=>s.trim()).filter(Boolean);
    if (!models.length) throw Error(modelName+' 不能为空');
    for (const model of models) {
      if (!/^[\w.:/-]{1,160}$/.test(model)) throw Error(modelName+' 格式错误');
      active.push({vendor,model,key});
    }
  }
  return active;
}

/** 按 --only 指定的 vendor:model 白名单过滤待测列表，用于增量补充而不重测已完成模型。 */
export function filterActive<T extends { vendor:Vendor; model:string }>(active:T[], only?:string|undefined):T[] {
  if (only===undefined) return active;
  const wanted=only.split(',').map(s=>s.trim()).filter(Boolean);
  if (!wanted.length) throw Error('--only 至少需要一个 vendor:model 条目');
  const selected:T[]=[];
  for (const token of wanted) {
    const idx=token.indexOf(':');
    if (idx<=0 || idx===token.length-1) throw Error('--only 条目格式应为 vendor:model：'+token);
    const vendor=token.slice(0,idx),model=token.slice(idx+1);
    const hit=active.find(item=>item.vendor===vendor && item.model===model);
    if (!hit) throw Error('--only 指定的模型未在当前环境中配置：'+token);
    if (!selected.includes(hit)) selected.push(hit);
  }
  return selected;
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
  const {positionals,values}=parseArgs({args,options:{only:{type:'string'}}});
  if (positionals.length) throw Error('benchmark-models 只支持可选参数 --only vendor:model,...');
  const active=filterActive(await configured(new URL('../../.env',import.meta.url)),values.only);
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
