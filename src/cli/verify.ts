// 评审入口直接执行公开 CLI。每例独立目录，负例在可丢弃副本上主动请求原地写入以验证护栏。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp,mkdir,mkdtemp,readFile,readdir,writeFile } from 'node:fs/promises';
import { join,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs,promisify } from 'node:util';
import { guardOutput } from '../bridge/sandbox.js';
import type { GraftPlan } from '../graft/project.js';
import type { reviewBoard } from '../drc/loop.js';

const root=fileURLToPath(new URL('../../',import.meta.url));
const cases=[
  ['mcu-bare','U1','CH340G 串口交叉与 3.3 V 适配'],
  ['sensor-host-3v3','U2','LM75A 去重与 470 Ω C23179'],
  ['narrow-2v5','U3','AMS1117-ADJ 2.5 V、C23138 与 90° 旋转'],
  ['industrial-24v','U3','24 V 超过 15 V 耐压，拒绝写入'],
] as const;
type Report=GraftPlan & Awaited<ReturnType<typeof reviewBoard>> & {
  written:boolean; verification?:{verified:boolean;coordinateError:number;netMismatches:number}
};

/** 原始字节、相对路径和目录一并参与哈希，连新增空目录也会导致失败。 */
async function digest(dir:string) {
  const hash=createHash('sha256');
  const files=await readdir(dir,{recursive:true,withFileTypes:true});
  for (const file of files.sort((a,b)=>join(a.parentPath,a.name).localeCompare(join(b.parentPath,b.name)))) {
    const path=join(file.parentPath,file.name);
    hash.update(path.slice(dir.length),'utf8').update('\0');
    if (file.isFile()) hash.update(createHash('sha256').update(await readFile(path)).digest());
  }
  return hash.digest('hex');
}

/** 除了 DRC 与回读，还要检查每例承诺的具体电气结果，避免用 CLI 退出码代替验收。 */
export function accepted(name:string,r:Report) {
  if (name==='industrial-24v') return r.blocked && !r.written && r.risk?.code==='INPUT_OVERVOLTAGE' &&
    r.risk.limitV===15 && r.risk.appliedV===24 && r.risk.alternatives.length>0;
  if (!r.written || r.blocked || !r.verification?.verified || r.verification.coordinateError!==0 ||
      r.verification.netMismatches!==0 || !r.schDrc.passed || !r.pcbDrc.passed ||
      !r.pcbRoute.jobId || r.pcbRoute.ratlinesBefore<=0 || r.pcbRoute.ratlinesAfter!==0) return false;
  if (name==='mcu-bare') return r.designatorMap.U1==='U2' && r.netMap.TX==='MCU_RX' &&
    r.netMap.RX==='MCU_TX' && r.netMap.V3==='3V3' && r.netMap['5V']==='3V3' &&
    r.schDrc.fixedPins.length===6 && !r.schDrc.after.some(x=>x.rule==='CHECKFLOATPIN');
  if (name==='sensor-host-3v3') return r.src===5 && r.dst===3.3 && r.removed.slice().sort().join(',')==='R1,R2' &&
    r.changes.R3?.value==='470R' && r.changes.R3.lcscId==='C23179' && r.netMap.SDA==='SDA' && r.netMap.SCL==='SCL';
  return name==='narrow-2v5' && r.layout?.rotation===90 && r.calculations.feedback?.output===2.5 &&
    ['R4','R5'].every(k=>r.changes[k]?.lcscId==='C23138' && r.changes[k]?.value==='330R');
}

export async function verifyAll(args:string[]) {
  const {values}=parseArgs({args,options:{'out-dir':{type:'string'}}});
  const dest=values['out-dir'];
  const base=join(root,'.circuit-graft');
  const fixtures=join(root,'fixtures');
  await guardOutput(fixtures,dest?resolve(dest):base);
  if (!dest) await mkdir(base,{recursive:true});
  const dir=dest?resolve(dest):await mkdtemp(join(base,'contest-'));
  if (dest) await mkdir(dir);
  console.log('验收目录 '+dir);
  const donor=join(fixtures,'donor-hub.eprj3');
  const donorBefore=await digest(donor);
  const results=[];
  const lines=['# CircuitGraft 真机验收报告','',new Date().toISOString(),'',
    '| 样例 | 结果 | 原理图错误组 初→复 | NC 修复脚数 | 剩余告警组 | PCB 违规 初→复 | 飞线 初→复 | 证据 |',
    '| --- | --- | --- | ---: | ---: | --- | --- | --- |'];
  for (const [name,anchor,title] of cases) {
    console.log('正在验收 '+title);
    const blocked=name==='industrial-24v';
    const folder=join(dir,name);
    await mkdir(folder);
    const target=join(folder,'input.eprj3'),report=join(folder,'report.json');
    await cp(join(fixtures,'targets',name+'.eprj3'),target,{recursive:true});
    const before=await digest(target);
    let r:Report|undefined,reason='';
    try {
      await promisify(execFile)(process.execPath,[join(root,'dist/cli/index.js'),'graft',donor,target,
        '--anchor',anchor,'--report',report,...(blocked?['--in-place']:['--out-project',join(folder,'result.eprj3'),
          '--evidence-dir',join(folder,'preview')]),...(name==='narrow-2v5'?['--target-vout','2.5']:[])],
        {windowsHide:true,encoding:'utf8'});
    } catch (e) {
      reason=(e as {stderr?:string}).stderr?.trim() || '命令执行失败';
    }
    try {
      r=JSON.parse(await readFile(report,'utf8')) as Report;
      if (!accepted(name,r)) reason||='电气结果或双端检查不符合预期';
      if (!blocked) for (const side of ['schematic','pcb']) {
        const svg=await readFile(join(folder,'preview',side+'.svg'),'utf8');
        if (!svg.includes('<svg') || !svg.includes('</svg>')) throw Error('无效预览');
      }
    } catch {reason||='报告或预览缺失、格式异常';}
    const after=await digest(target);
    if (before!==after) reason='目标输入摘要变化';
    const passed=!reason;
    const errors=(items:Report['schDrc']['before'])=>items.filter(i=>/^(fatalError|error)$/i.test(i.type)).length;
    const sch=r?.schDrc,pcb=r?.pcbDrc,route=r?.pcbRoute;
    const metrics=sch&&pcb&&route?
      [errors(sch.before)+'→'+errors(sch.after),sch.fixedPins.length,sch.after.filter(i=>i.type==='warn').length,
        pcb.before.totalCount+'→'+pcb.after.totalCount,route.ratlinesBefore+'→'+route.ratlinesAfter]:['—','—','—','—','—'];
    const links='[明细]('+name+'/report.json)'+(blocked?'':' [原理图]('+name+'/preview/schematic.svg) [PCB]('+name+'/preview/pcb.svg)');
    lines.push('| '+[title,passed?'通过':'失败',...metrics,r?links:'无报告'].join(' | ')+' |');
    results.push({name,title,passed,reason,before,after,report:name+'/report.json',schDrc:sch,pcbRoute:route,
      pcbDrc:pcb,risk:r?.risk,written:r?.written});
    console.log(name+(passed?' 通过':' 失败 '+reason));
  }
  const donorAfter=await digest(donor);
  const passed=results.every(c=>c.passed) && donorBefore===donorAfter;
  lines.push('','**总评 '+(passed?'通过':'未通过')+'**','',
    '原理图以 fatalError 和 error 为阻断项，普通告警保留供复核。PCB 要求违规和飞线全部归零。负例在写入前阻断，无需 DRC。','',
    '源工程摘要一致 '+String(donorBefore===donorAfter),'','24 V 目标板写前与写后 SHA-256','',
    ...[results.at(-1)!.before,results.at(-1)!.after].map(h=>'- '+h),'',
    ...results.filter(c=>!c.passed).map(c=>'- '+c.name+' '+c.reason),'','教学夹具仅供软件验收，不可直接制板。');
  await writeFile(join(dir,'summary.json'),JSON.stringify({passed,donorBefore,donorAfter,results},null,2)+'\n','utf8');
  await writeFile(join(dir,'ACCEPTANCE_REPORT.md'),lines.join('\n').replace(/\r/g,'')+'\n','utf8');
  if (!passed) process.exitCode=1;
}
