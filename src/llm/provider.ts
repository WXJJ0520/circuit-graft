// 仅封装单轮文本调用。模型由调用方指定，初始化、doctor 和 api-probe 都不会发起付费请求。
import { createHash } from 'node:crypto';
import { recordRun } from './audit.js';

const dashscopeEndpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const vendors = {
  openai: ['OPENAI_API_KEY', 'https://api.openai.com/v1/chat/completions'],
  deepseek: ['DEEPSEEK_API_KEY', 'https://api.deepseek.com/chat/completions'],
  qwen: ['DASHSCOPE_API_KEY', dashscopeEndpoint],
  glm: ['ZHIPU_API_KEY', 'https://open.bigmodel.cn/api/paas/v4/chat/completions'],
  kimi: ['MOONSHOT_API_KEY', 'https://api.moonshot.cn/v1/chat/completions'],
  anthropic: ['ANTHROPIC_API_KEY', 'https://api.anthropic.com/v1/messages'],
  gemini: ['GEMINI_API_KEY', 'https://generativelanguage.googleapis.com/v1beta/models/'],
} as const;
// DeepSeek、智谱 GLM、月之暗面 Kimi 在未配置厂商直连密钥时，允许通过阿里云百炼官方兼容端点调用。
const bailianHosted = new Set<keyof typeof vendors>(['deepseek', 'glm', 'kimi']);

export type Vendor = keyof typeof vendors;
export interface Provider {
  generate(prompt: string, options?: { caseId?: string }): Promise<string>;
}

interface TextResponse {
  choices?: Array<{ message?: { content?: string } }>;
  content?: Array<{ type: string; text?: string }>;
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
}

/** 三种协议分别提取正文，过滤思考片段；无文本时不能将 HTTP 200 记成成功。 */
function extract(vendor: Vendor, data: TextResponse): string {
  let text: string | undefined;
  if (vendor === 'gemini') {
    text = data.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text).join('');
  } else if (vendor === 'anthropic') {
    text = data.content?.filter(p => p.type === 'text').map(p => p.text).join('');
  } else {
    text = data.choices?.[0]?.message?.content;
  }
  if (typeof text !== 'string' || !text.trim()) throw new Error('模型没有返回有效正文');
  return text;
}

/** 只向固定厂商地址发送对应的凭据。禁止跟随跳转，失败时不自动重试计费请求。 */
export function createProvider(vendor: Vendor, model: string): Provider {
  if (!Object.hasOwn(vendors, vendor) || !/^[\w.:/-]{1,160}$/.test(model)) {
    throw new Error('厂商或模型标识无效');
  }
  const [keyName, endpoint] = vendors[vendor];
  return {
    async generate(prompt, options = {}) {
      // 严格绑定凭据与官方域名：直连密钥仅发往原厂域名，百炼密钥仅发往 dashscope.aliyuncs.com。
      const directKey = process.env[keyName]?.trim();
      const bailianKey = bailianHosted.has(vendor) ? process.env.DASHSCOPE_API_KEY?.trim() : undefined;
      const key = directKey || bailianKey;
      if (!key) throw new Error('未配置环境变量 ' + keyName);
      const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
      const messages = [{ role: 'user', content: prompt }];
      let url: string = directKey ? endpoint : dashscopeEndpoint;
      let body: object = { model, messages };
      if (vendor === 'anthropic') {
        headers['x-api-key'] = key;
        headers['anthropic-version'] = '2023-06-01';
        body = { model, messages, max_tokens: 2048 };
      } else if (vendor === 'gemini') {
        headers['x-goog-api-key'] = key;
        url += encodeURIComponent(model) + ':generateContent';
        body = { contents: [{ role: 'user', parts: [{ text: prompt }] }] };
      } else {
        headers.Authorization = 'Bearer ' + key;
      }

      const start = Date.now();
      let status: number | null = null;
      let outputSha256: string | undefined;
      try {
        // 深度思考模型（如 glm-5.4）在电路语义推断上可能耗时 120~130 秒，超时放宽至 180 秒。
        const response = await fetch(url, {
          method: 'POST', headers, body: JSON.stringify(body),
          redirect: 'error', signal: AbortSignal.timeout(180000),
        });
        status = response.status;
        if (!response.ok) throw new Error(vendor + ' 请求失败，HTTP ' + status);
        const text = extract(vendor, await response.json() as TextResponse);
        // 摘要由实际响应生成，不接受调用方伪造或传入摘要。
        outputSha256 = createHash('sha256').update(text, 'utf8').digest('hex');
        return text;
      } finally {
        await recordRun({ vendor, model, startedAt: new Date(start).toISOString(),
          durationMs: Date.now() - start, status, success: !!outputSha256,
          ...(options.caseId && { caseId: options.caseId }), ...(outputSha256 && { outputSha256 }) });
      }
    },
  };
}
