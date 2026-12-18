// 所有请求均在进程内拦截，临时工作目录与真实实测记录隔离。
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProvider } from '../src/llm/provider.js';

import { configured,filterActive,measure } from '../src/cli/benchmark.js';
import type { SubsystemCapsule } from '../src/miner/types.js';

const cwd = process.cwd();
let temp: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'cg-llm-'));
  process.chdir(temp);
  vi.stubEnv('CIRCUIT_GRAFT_LOGDIR', join(temp, '.circuit-graft'));
});

afterEach(async () => {
  process.chdir(cwd);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(temp, { recursive: true, force: true });
});

const cases = [
  ['openai', 'OPENAI_API_KEY', 'api.openai.com'],
  ['deepseek', 'DEEPSEEK_API_KEY', 'api.deepseek.com'],
  ['qwen', 'DASHSCOPE_API_KEY', 'dashscope.aliyuncs.com'],
  ['glm', 'ZHIPU_API_KEY', 'open.bigmodel.cn'],
  ['kimi', 'MOONSHOT_API_KEY', 'api.moonshot.cn'],
  ['anthropic', 'ANTHROPIC_API_KEY', 'api.anthropic.com'],
  ['gemini', 'GEMINI_API_KEY', 'generativelanguage.googleapis.com'],
] as const;

it.each(cases)('%s 协议适配与日志脱敏', async (vendor, env, host) => {
  vi.stubEnv(env, 'mock-only');
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    expect(new URL(url).hostname).toBe(host);
    const headers = new Headers(options.headers);
    const body = JSON.parse(String(options.body));
    if (vendor === 'gemini') {
      expect(headers.get('x-goog-api-key')).toBe('mock-only');
      expect(body.contents[0].parts[0].text).toBe('测试输入');
      return Response.json({ candidates: [{ content: { parts: [{ text: '测试输出' }] } }] });
    }
    expect(body.messages[0].content).toBe('测试输入');
    if (vendor === 'anthropic') {
      expect(headers.get('x-api-key')).toBe('mock-only');
      return Response.json({ content: [{ type: 'text', text: '测试输出' }] });
    }
    expect(headers.get('Authorization')).toBe('Bearer mock-only');
    return Response.json({ choices: [{ message: { content: '测试输出' } }] });
  });
  expect(await createProvider(vendor, 'demo').generate('测试输入', { caseId: 'case-2' })).toBe('测试输出');
  const line = await readFile('.circuit-graft/runs.jsonl', 'utf8');
  expect(line).not.toMatch(/测试输入|测试输出|mock-only|\r/);
  expect(JSON.parse(line)).toMatchObject({ vendor, model: 'demo', caseId: 'case-2',
    outputSha256: createHash('sha256').update('测试输出', 'utf8').digest('hex'), status: 200, success: true });
});

it('请求失败也记录状态，错误正文不进入审计文件', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'mock-only');
  vi.stubGlobal('fetch', async () => new Response('内部错误详情', { status: 429 }));
  await expect(createProvider('openai', 'demo').generate('测试')).rejects.toThrow('429');
  const line = await readFile('.circuit-graft/runs.jsonl', 'utf8');
  expect(line).not.toContain('内部错误详情');
  expect(JSON.parse(line)).toMatchObject({ status: 429, success: false });
});

// 用同一个源胶囊检查模型回答的常见书写差异，不访问外部 API。
const capsule={metadata:{caseId:'fixture'},anchor:{designator:'U3',parameters:{'Max Input Voltage':'15V'},pins:[]},
  members:[],powerPorts:[{kind:'supply',net:'VIN_5V'}]} as unknown as SubsystemCapsule;

it.each([
  ['15V',true],['15 V',true],['15.0V',true],['15伏',true],['115V',false],['3.15V',false],['15.1V',false],
] as const)('U3 耐压提示 %s 的判定结果为 %s',async (rating,passed)=>{
  vi.stubEnv('OPENAI_API_KEY','mock-only');
  const content=JSON.stringify({summary:'可调稳压',supplyRanges:[],voltageWarnings:['最大输入耐压'+rating]});
  const fetchMock=vi.fn(async (_url:string,_options:RequestInit)=>Response.json({choices:[{message:{content}}]}));
  vi.stubGlobal('fetch',fetchMock);
  const result=await measure(capsule,'openai','test-model','U3');
  expect(result.passed).toBe(passed);
  const prompt=JSON.parse(String(fetchMock.mock.calls[0]![1].body)).messages[0].content;
  expect(prompt).toContain('rails 数组中原样选取');
  expect(prompt).toContain('voltageWarnings 中逐一写明');
  expect(prompt).toContain('"rails":["VIN_5V"]');
  expect(prompt).toContain('"rating":"15V"');
});

it('实测只加载白名单配置，进程优先，不使用本地 UART 回退冒充模型通过',async()=>{
  for (const [,env] of cases) vi.stubEnv(env,undefined);
  vi.stubEnv('OPENAI_MODEL','test-model');
  await writeFile('.env','OPENAI_API_KEY=mock-only\nOPENAI_MODEL=ignored\nCIRCUIT_GRAFT_LOGDIR=ignored\n','utf8');
  expect(await configured('.env')).toEqual([{vendor:'openai',key:'OPENAI_API_KEY',model:'test-model'}]);
  expect(process.env.CIRCUIT_GRAFT_LOGDIR).toBe(join(temp,'.circuit-graft'));
  const responses=[{summary:'可调电源',supplyRanges:[],voltageWarnings:['输入耐压 15V']},
    {rx:'MCU_UART1_TX',tx:'MCU_UART1_RX'},{rx:'MCU_UART1_RX',tx:'MCU_UART1_TX'}];
  vi.stubGlobal('fetch',async()=>Response.json({choices:[{message:{content:JSON.stringify(responses.shift())}}]}));
  const first=await measure(capsule,'openai','test-model','U3');
  expect(first.passed).toBe(true);
  expect(first.record.outputSha256).toMatch(/^[a-f0-9]{64}$/);
  expect((await measure(capsule,'openai','test-model','UART')).passed).toBe(false);
  expect((await measure(capsule,'openai','test-model','UART')).passed).toBe(true);
});

it('仅配置百炼密钥时自动激活四家托管模型且凭据严格绑定百炼域名',async()=>{
  for (const [,env] of cases) vi.stubEnv(env,undefined);
  await writeFile('.env','DASHSCOPE_API_KEY=mock-bailian\n','utf8');
  expect(await configured('.env')).toEqual([
    {vendor:'deepseek',key:'DASHSCOPE_API_KEY',model:'deepseek-v4.1-flash'},
    {vendor:'qwen',key:'DASHSCOPE_API_KEY',model:'qwen-plus'},
    {vendor:'glm',key:'DASHSCOPE_API_KEY',model:'glm-5.4'},
    {vendor:'kimi',key:'DASHSCOPE_API_KEY',model:'kimi-k2.5'},
  ]);
  // 验证百炼回退调用 deepseek 时，DASHSCOPE_API_KEY 只发往 dashscope.aliyuncs.com。
  vi.stubGlobal('fetch',async(url:string,options:RequestInit)=>{
    expect(new URL(url).hostname).toBe('dashscope.aliyuncs.com');
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer mock-bailian');
    return Response.json({choices:[{message:{content:'百炼托管输出'}}]});
  });
  expect(await createProvider('deepseek','deepseek-v4.1-flash').generate('测试')).toBe('百炼托管输出');
});

it('支持单厂商逗号分隔多型号配置及 --only 增量白名单过滤',async()=>{
  for (const [,env] of cases) vi.stubEnv(env,undefined);
  await writeFile('.env',
    'OPENAI_API_KEY=mock-oai\nOPENAI_MODEL=gpt-5.4-mini, gpt-6.2-sol, gpt-6.3-astra\n'
    +'DASHSCOPE_API_KEY=mock-qwen\nDASHSCOPE_MODEL=qwen-plus,qwen4-max\n','utf8');
  const active=await configured('.env');
  expect(active.filter(i=>i.vendor==='openai').map(i=>i.model)).toEqual(['gpt-5.4-mini','gpt-6.2-sol','gpt-6.3-astra']);
  expect(active.filter(i=>i.vendor==='qwen').map(i=>i.model)).toEqual(['qwen-plus','qwen4-max']);
  // 仅挑选新增的高级型号，避免重复调用已测试过的模型。
  const picked=filterActive(active,'openai:gpt-6.2-sol,qwen:qwen4-max');
  expect(picked).toEqual([
    {vendor:'openai',key:'OPENAI_API_KEY',model:'gpt-6.2-sol'},
    {vendor:'qwen',key:'DASHSCOPE_API_KEY',model:'qwen4-max'},
  ]);
  expect(()=>filterActive(active,'openai:not-configured')).toThrow('未在当前环境中配置');
  expect(()=>filterActive(active,'invalid-format')).toThrow('格式应为 vendor:model');
});
