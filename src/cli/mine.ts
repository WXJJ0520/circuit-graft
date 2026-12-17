// 解析只读挖掘命令，stdout 仅输出 JSON。诊断走 stderr，便于下游工具直接消费结果。
import { writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { guardOutput } from '../bridge/sandbox.js';
import { locateClient } from '../bridge/locator.js';
import { EdaRunner } from '../bridge/runner.js';
import { enhance } from '../miner/enhance.js';
import { extractGraph } from '../miner/extractor.js';
import { partition } from '../miner/partitioner.js';
import type { Vendor } from '../llm/provider.js';

/** 先完整分割，再选择目标并按需增强，未指定厂商时不请求任何云模型。 */
export async function mine(args: string[]): Promise<void> {
  const { positionals, values } = parseArgs({args,allowPositionals:true,options:{
    anchor:{type:'string'},out:{type:'string'},vendor:{type:'string'},model:{type:'string'},
  }});
  const source = positionals[0];
  const { anchor,out,vendor,model } = values;
  if (positionals.length !== 1 || !source || !!vendor !== !!model ||
      Object.values(values).some(v => !v.trim())) {
    throw new Error('用法：circuit-graft mine <工程> [--anchor 位号或关键词] [--out 文件.json] [--vendor 厂商 --model 模型]');
  }
  if (out) await guardOutput(source,dirname(out));
  if (vendor) await guardOutput(source,process.env.CIRCUIT_GRAFT_LOGDIR || fileURLToPath(new URL('../../.circuit-graft/',import.meta.url)));
  const client = await locateClient();
  const runner = new EdaRunner(client.bin,180000);
  if (await runner.mode() !== 'half_offline') throw new Error('挖掘要求专业版半离线模式');
  const graph = await extractGraph(source,runner);
  const capsules = [];
  for (const capsule of partition(graph,anchor)) {
    capsules.push(vendor && model ? await enhance(capsule,vendor as Vendor,model) : capsule);
  }
  const result = JSON.stringify({project:graph.project,warnings:graph.warnings,capsules},null,2) + '\n';
  if (out) await writeFile(out,result,{encoding:'utf8',flag:'wx'});
  else process.stdout.write(result,'utf8');
}
