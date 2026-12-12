import { recordAiMetric } from './metrics';
import { checkInputBudget } from './contextBudget';
import type { ModelConfig } from '../../domain/schema';
import {
  isDeepSeek,
  isRetiredDeepSeek,
  normalizeModelConfig,
  retiredModelMessage,
} from './providers';
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };
export type ModelSnapshot = ModelConfig & { key: string };
export class ModelError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
    this.name = 'ModelError';
  }
}
export class ModelOutputError extends ModelError {
  constructor(
    public kind: 'empty' | 'length' | 'json',
    message: string,
  ) {
    super(message);
    this.name = 'ModelOutputError';
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function endpoint(base: string): string {
  const clean = base.replace(/\/+$/, '');
  return clean.endsWith('/chat/completions') ? clean : `${clean}/chat/completions`;
}
export async function chat(
  snapshot: ModelSnapshot,
  messages: ChatMessage[],
  options: {
    signal?: AbortSignal;
    json?: boolean;
    maxTokens?: number;
    timeoutMs?: number;
    onTitle?: (title: string) => void;
  } = {},
): Promise<string> {
  const inputChars = checkInputBudget(messages);
  options.signal?.throwIfAborted();
  if (isRetiredDeepSeek(snapshot)) throw new ModelError(retiredModelMessage);
  let service: URL;
  try {
    service = new URL(snapshot.url);
  } catch {
    throw new ModelError('接口地址不是有效的网址');
  }
  if (
    service.username ||
    service.password ||
    service.search ||
    service.hash ||
    !['https:', 'http:'].includes(service.protocol) ||
    (service.protocol === 'http:' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(service.hostname))
  )
    throw new ModelError('请输入有效的 HTTPS 接口地址（本机服务可使用 HTTP）');
  const started = performance.now();
  let outcome: 'success' | 'failed' | 'cancelled' = 'failed';
  let usage: Record<string, unknown> | undefined;
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  let timeout = false;
  const handle = setTimeout(() => {
    timeout = true;
    controller.abort();
  }, options.timeoutMs ?? 90000);
  try {
    controller.signal.throwIfAborted();
    const body: Record<string, unknown> = {
      model: normalizeModelConfig(snapshot).model,
      messages,
      stream: false,
      max_tokens: options.maxTokens ?? 4096,
    };
    if (options.json) body.response_format = { type: 'json_object' };
    // DeepSeek defaults to thinking; disable it to keep interactive requests small.
    if (isDeepSeek(snapshot.url)) {
      body.thinking = { type: 'disabled' };
      // https://api-docs.deepseek.com/zh-cn/guides/conversation_title/
      if (options.onTitle && body.model === 'deepseek-flash') body.title = { enabled: true };
    }
    const requestBody = JSON.stringify(body);
    const send = () =>
      fetch(endpoint(snapshot.url), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(snapshot.key ? { Authorization: `Bearer ${snapshot.key}` } : {}),
        },
        body: requestBody,
        signal: controller.signal,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
      });
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      // A dropped connection often succeeds on a second try. Timeouts and cancellations never repeat.
      if (timeout || controller.signal.aborted) throw error;
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(retryTimer);
          reject(controller.signal.reason);
        };
        const retryTimer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, 600);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });
      if (timeout || controller.signal.aborted) throw error;
      response = await send();
    }
    if (!response.ok) {
      const explanation: Record<number, string> = {
        400: '请求参数或模型名称不受支持，请检查配置',
        401: 'API Key 无效或已失效',
        402: '模型账户余额不足',
        403: '模型服务拒绝访问，请检查权限',
        404: '接口地址或模型名称不存在',
        429: '请求过于频繁，请稍后重试',
        500: '模型服务暂时出错',
        503: '模型服务繁忙，请稍后重试',
      };
      // Never echo provider bodies: upstream errors can include credentials and private prompts.
      throw new ModelError(
        `${explanation[response.status] ?? '模型请求失败'}（HTTP ${response.status}）`,
        response.status,
      );
    }
    const result = await response.json().catch(() => {
      throw new ModelError('接口响应不是有效的 JSON，请检查接口地址或稍后重试');
    });
    controller.signal.throwIfAborted();
    usage = result?.usage;
    const choice = result?.choices?.[0];
    if (choice?.message?.refusal || choice?.finish_reason === 'content_filter')
      throw new ModelError('模型因内容审核未完整生成回复，请调整问题');
    if (choice?.finish_reason === 'insufficient_system_resource')
      throw new ModelError('模型服务资源不足，未完整生成回复，请稍后重试');
    if (choice?.finish_reason === 'length')
      throw new ModelOutputError('length', '模型输出被截断，未保存。请重试或简化要求');
    if (choice?.finish_reason && choice.finish_reason !== 'stop')
      throw new ModelError('模型未完整生成回复，请稍后重试');
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim())
      throw new ModelOutputError('empty', '模型返回空内容，请重试');
    const title = choice?.message?.title;
    if (
      body.title &&
      typeof title === 'string' &&
      title.trim() &&
      (!snapshot.key || !title.includes(snapshot.key))
    )
      options.onTitle?.(Array.from(title.trim().replace(/\s+/g, ' ')).slice(0, 28).join(''));
    outcome = 'success';
    return content.trim();
  } catch (error) {
    if (options.signal?.aborted && options.signal.reason?.name === 'AbortError')
      throw new DOMException('请求已取消', 'AbortError');
    options.signal?.throwIfAborted();
    if (timeout) throw new ModelError('请求超时，未自动重试；上游可能已产生用量，请稍后重试');
    if (controller.signal.aborted) throw new DOMException('请求已取消', 'AbortError');
    if (error instanceof ModelError) throw error;
    if (typeof navigator !== 'undefined' && navigator.onLine === false)
      throw new ModelError('设备已断网，恢复网络后重试');
    throw new ModelError(
      `连接 ${service.host} 失败。请检查网络或代理能否访问该地址；跨域被拦截时也会如此`,
    );
  } finally {
    if (options.signal?.aborted) outcome = 'cancelled';
    recordAiMetric({
      stage: 'model',
      durationMs: performance.now() - started,
      outcome,
      inputChars,
      promptTokens: tokenCount(usage?.prompt_tokens),
      completionTokens: tokenCount(usage?.completion_tokens),
      cachedTokens: tokenCount(usage?.prompt_cache_hit_tokens),
      uncachedTokens: tokenCount(usage?.prompt_cache_miss_tokens),
    });
    clearTimeout(handle);
    options.signal?.removeEventListener('abort', abort);
  }
}
export function parseJson(text: string): unknown {
  const clean = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(clean);
  } catch {
    throw new ModelOutputError('json', '模型返回的 JSON 无法解析，未保存');
  }
}
export async function testConnection(
  snapshot: ModelSnapshot,
  signal?: AbortSignal,
): Promise<string> {
  return chat(snapshot, [{ role: 'user', content: '只回复：连接成功' }], {
    signal,
    maxTokens: 24,
    timeoutMs: 30000,
  });
}
