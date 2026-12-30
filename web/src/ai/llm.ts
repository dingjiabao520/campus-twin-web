/**
 * 大模型「措辞层」客户端。
 *
 * 只认一个配置：VITE_AI_PROXY_URL（指向自己的后端 /api/ai/chat）。
 * 前端不读、不存、不传任何 API Key —— Key 只在服务端环境变量里，
 * 因此生产构建的 bundle 里不可能出现凭据。
 *
 * 未配置代理时直接返回 null，问答面板保持本地确定性回答，不报错、不转圈。
 */

const rawEnv: unknown = import.meta.env.VITE_AI_PROXY_URL;
const PROXY_URL = typeof rawEnv === 'string' ? rawEnv.trim() : '';

export function llmReady(): boolean {
  return PROXY_URL.length > 0;
}

/**
 * 语义底板结构化查询翻译（LLM → QuerySpec）。
 *
 * 与润色不同，这里是「受约束翻译」：提示词只允许输出白名单字段，
 * 返回值由调用方做 schema / 枚举校验；任何不合规输出都会被丢弃并回退到本地确定性解析。
 */
export async function translateSemanticQuery(
  question: string,
  schemaAndEnum: string,
  timeoutMs = 6000
): Promise<unknown | null> {
  if (!PROXY_URL) return null;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: question,
        facts: schemaAndEnum,
        mode: 'semantic_query',
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!data || typeof data !== 'object') return null;
    const text = (data as { text?: unknown }).text;
    if (typeof text !== 'string') return null;
    const cleaned = text
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
      .trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const match = cleaned.match(/\{[\s\S]*\}/);
      return match ? JSON.parse(match[0]) : null;
    }
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

export interface PolishRequest {
  question: string;
  /** 本地已算好的事实，模型只能在此基础上措辞，不得补充新数据 */
  facts: string;
}

/**
 * 让后端代理请求一次非流式补全；超时 / 非 2xx / 网络错误一律返回 null，
 * 调用方继续使用本地回答，面板不会因为模型慢而卡住。
 */
export async function polishAnswer(
  { question, facts }: PolishRequest,
  timeoutMs = 6000
): Promise<string | null> {
  if (!PROXY_URL) return null;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(PROXY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: question, facts }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    if (!data || typeof data !== 'object') return null;
    const text = (data as { text?: unknown }).text;
    if (typeof text !== 'string') return null;
    const trimmed = text.trim();
    return trimmed ? trimmed.slice(0, 600) : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}
