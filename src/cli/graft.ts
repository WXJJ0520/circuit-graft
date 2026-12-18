// 规划与写入共享同一份计划。输出工程必须显式选择，不能默认覆盖用户目标板。
import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { locateClient } from '../bridge/locator.js';
import { guardOutput } from '../bridge/sandbox.js';
import { EdaRunner } from '../bridge/runner.js';
import { planGraft } from '../graft/project.js';
import { writeGraft, DrcFailure } from '../graft/writer.js';
import type { Vendor } from '../llm/provider.js';
import { createProvider } from '../llm/provider.js';
import type { Options } from '../adapter/planner.js';

/** 拒绝覆盖已有报告，防止在成功提交工程之后才发现报告路径冲突。 */
async function unused(path:string) {
  await realpath(dirname(path));
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return;
    throw error;
  }
  throw Error('输出已存在 '+path);
}

export async function graftCommand(write:boolean,args:string[]) {
  const {positionals,values:v}=parseArgs({args,allowPositionals:true,options:{
    'skip-drc':{type:'boolean'},'evidence-dir':{type:'string'},
    'target-rail':{type:'string'},anchor:{type:'string'},'target-vout':{type:'string'},out:{type:'string'},report:{type:'string'},
    'out-project':{type:'string'},'in-place':{type:'boolean'},vendor:{type:'string'},model:{type:'string'},
  }});
  const [source,target]=positionals;
  const evidence=v['evidence-dir'];
  if ((!write && (v['skip-drc'] || evidence)) || (v['skip-drc'] && evidence)) throw Error('导出证据需要执行 graft 双端检查');
  const project=v['out-project'], report=write?v.report:v.out;
  if (!source || !target || positionals.length!==2 || !v.anchor?.trim() || !!v.vendor!==!!v.model ||
      (write ? (!!project===!!v['in-place'] || v.out!==undefined) : (project||v['in-place']||v.report)) ||
      Object.values(v).some(s=>typeof s==='string'&&!s.trim())) {
    throw Error('需要源板、目标板、--anchor；graft 必须二选一 --out-project 或 --in-place');
  }
  if (new Set([project,report,evidence].filter(Boolean).map(p=>resolve(p!).toLowerCase())).size!==
      [project,report,evidence].filter(Boolean).length) throw Error('工程、报告与证据必须使用不同的路径');
  if (project && !/\.eprj3$/i.test(project)) {
    throw Error('请使用独立的 .eprj3 输出目录');
  }
  const options:Options={};
  if (v['target-rail']) options.targetRail=v['target-rail'];
  if (v['target-vout']) {
    options.targetVout=Number(v['target-vout']);
    if (!(options.targetVout>0 && Number.isFinite(options.targetVout))) throw Error('输出电压必须为正数');
  }
  if (v.vendor && v.model) {
    options.vendor=v.vendor as Vendor;
    options.model=v.model;
    createProvider(options.vendor,options.model);
  }
  for (const file of [report,project,evidence]) if (file) {
    await guardOutput(source,dirname(file));
    await guardOutput(target,dirname(file));
    await unused(file);
  }
  if (options.vendor) {
    const dir=process.env.CIRCUIT_GRAFT_LOGDIR || fileURLToPath(new URL('../../.circuit-graft/',import.meta.url));
    await guardOutput(source,dir);
    await guardOutput(target,dir);
  }
  if (v['in-place']) {
    const root=async (path:string)=>(await lstat(path)).isDirectory()?path:dirname(path);
    await guardOutput(source,await root(target));
    await guardOutput(target,await root(source));
  }
  const client=await locateClient();
  const runner=new EdaRunner(client.bin,180000);
  if (await runner.mode()!=='half_offline') throw Error('请使用半离线模式');
  const job=await planGraft(runner,source,target,v.anchor,options);
  let completed,failed;
  try {
    if (write && !job.plan.blocked) completed=await writeGraft(runner,job,target,project,v['skip-drc'],evidence);
  } catch (error) {
    if (!(error instanceof DrcFailure)) throw error;
    failed=error.report;
    process.exitCode=1;
  }
  const result=JSON.stringify({...job.plan,...completed,...failed,written:!!completed},null,2)+'\n';
  if (report) await writeFile(report,result,{encoding:'utf8',flag:'wx'});
  else process.stdout.write(result,'utf8');
}
