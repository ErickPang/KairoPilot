import type { LLMUsage } from '../llm/types';

// ---------------------------------------------------------------------------
// 错误分类
// ---------------------------------------------------------------------------
export type ErrorCategory =
  | 'rate_limit'       // 429 / rate limit → 可重试
  | 'server_error'     // 5xx → 可重试
  | 'timeout'          // 网络超时 → 可重试
  | 'connection'       // DNS/TCP 连接失败 → 可重试
  | 'content_filter'   // 内容策略拦截 → 不可重试
  | 'auth_failure'     // 401/403 → 不可重试
  | 'bad_request'      // 400 → 不可重试
  | 'context_overflow' // 上下文过长 → 不可重试
  | 'unknown';         // 未知错误 → 保守不可重试

export interface RetryConfig {
  /** Total wall-clock budget for this request series, including backoff. */
  maxElapsedMs: number;
  firstResponseTimeoutMs: number;
  idleTimeoutMs: number;
  /** 最大重试次数 */
  maxRetries: number;
  /** 初始退避延迟（毫秒） */
  initialDelayMs: number;
  /** 退避倍增因子 */
  backoffMultiplier: number;
  /** 最大延迟上限（毫秒） */
  maxDelayMs: number;
  /** 可重试的错误类别 */
  retryableCategories: ErrorCategory[];
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxElapsedMs: 120000,
  firstResponseTimeoutMs: 60000,
  idleTimeoutMs: 30000,
  maxRetries: 3,
  initialDelayMs: 1000,
  backoffMultiplier: 2,
  maxDelayMs: 30000,
  retryableCategories: ['rate_limit', 'server_error', 'timeout', 'connection']
};

// ---------------------------------------------------------------------------
// 错误检测
// ---------------------------------------------------------------------------
export function categorizeError(error: unknown): ErrorCategory {
  if (!(error instanceof Error)) return 'unknown';

  const message = error.message || '';
  const statusCode = extractStatusCode(error);

  // HTTP status code based
  if (statusCode === 429) return 'rate_limit';
  if (statusCode === 408) return 'timeout';
  if (statusCode === 413) return 'context_overflow';
  if (statusCode === 401 || statusCode === 403) return 'auth_failure';
  if (statusCode && statusCode >= 500 && statusCode < 600) return 'server_error';

  // Message based heuristics
  const lower = message.toLowerCase();
  if (/rate.?limit|too many requests|quota exceeded|throttl/i.test(lower)) return 'rate_limit';
  if (/timeout|timed out|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(lower)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|ENETUNREACH|getaddrinfo/i.test(lower)) return 'connection';
  if (/content.?filter|safety|content policy|moderation/i.test(lower)) return 'content_filter';
  if (/unauthorized|invalid.*api.?key|authentication|forbidden/i.test(lower)) return 'auth_failure';
  if (/context.?length|token.?limit|maximum context length|reduce the length/i.test(lower)) return 'context_overflow';
  if (statusCode === 400) return 'bad_request';
  if (/stream_options|include_usage|unsupported|unrecognized|unknown parameter|invalid value/i.test(lower)) return 'bad_request';

  return 'unknown';
}

function extractStatusCode(error: unknown): number | null {
  if (!(error instanceof Error)) return null;

  // Anthropic/OpenAI-style error with status field
  const obj = error as unknown as Record<string, unknown>;
  if (typeof obj.status === 'number') return obj.status;
  if (typeof obj.statusCode === 'number') return obj.statusCode;

  // Try to parse from message "status 429" pattern
  const match = (error.message || '').match(/\bstatus\s*(\d{3})\b/i);
  if (match) return parseInt(match[1], 10);

  return null;
}

// ---------------------------------------------------------------------------
// 退避延迟计算
// ---------------------------------------------------------------------------
export function computeBackoffDelay(attempt: number, config: RetryConfig): number {
  const delay = config.initialDelayMs * Math.pow(config.backoffMultiplier, attempt);
  // 加 ±20% 随机抖动，避免惊群
  const jitter = delay * (0.8 + Math.random() * 0.4);
  return Math.min(jitter, config.maxDelayMs);
}

export function providerRetryDelay(error: Error, now = Date.now()): number | undefined {
  const value = error as Error & { retryAfter?: unknown; headers?: { get?: (name: string) => string | null; [name: string]: unknown } };
  const raw = value.retryAfter ?? (typeof value.headers?.get === 'function' ? value.headers.get('retry-after') : value.headers?.['retry-after']);
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function isRetryable(category: ErrorCategory, config: RetryConfig): boolean {
  return config.retryableCategories.includes(category);
}

// ---------------------------------------------------------------------------
// 流式调用重试包装器
// ---------------------------------------------------------------------------
export interface StreamCallParams {
  streamFn: (attempt: number, signal: AbortSignal, onActivity: () => void) => Promise<{
    content: string;
    toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
    model: string;
    usage?: LLMUsage;
  }>;
  onRetry?: (attempt: number, error: Error, delayMs: number) => void;
  config?: Partial<RetryConfig>;
  signal?: AbortSignal;
}

export class ModelRequestTimeoutError extends Error {
  constructor(readonly phase: 'total' | 'first_response' | 'idle') {
    const descriptions = { total: '模型请求达到总时间上限', first_response: '等待模型首次响应超时', idle: '模型输出长时间没有进展' };
    super(`MODEL_REQUEST_TIMEOUT (${phase}): ${descriptions[phase]}。已停止请求，保留已接收的内容，请检查模型服务后重试。`);
    this.name = 'ModelRequestTimeoutError';
  }
}

export async function executeWithRetry(params: StreamCallParams): Promise<{
  content: string;
  toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  model: string;
  usage?: LLMUsage;
}> {
  const {
    streamFn,
    onRetry,
    config: userConfig,
    signal
  } = params;

  const config: RetryConfig = { ...DEFAULT_RETRY_CONFIG, ...userConfig };
  if (!Number.isSafeInteger(config.maxRetries) || config.maxRetries < 0 || config.maxRetries > 10 ||
      ![config.maxElapsedMs, config.firstResponseTimeoutMs, config.idleTimeoutMs, config.initialDelayMs, config.maxDelayMs, config.backoffMultiplier].every(value => Number.isFinite(value) && value > 0)) {
    throw new Error('Invalid model retry budget.');
  }
  const startedAt = Date.now();
  const controller = new AbortController();
  const abort = () => controller.abort(new Error('Execution interrupted.'));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const deadline = setTimeout(() => controller.abort(new ModelRequestTimeoutError('total')), config.maxElapsedMs);
  let phaseTimer: ReturnType<typeof setTimeout> | undefined;
  const clearPhaseTimer = () => { if (phaseTimer) clearTimeout(phaseTimer); phaseTimer = undefined; };
  const armPhase = (phase: 'first_response' | 'idle') => {
    clearPhaseTimer();
    if (!controller.signal.aborted) phaseTimer = setTimeout(() => controller.abort(new ModelRequestTimeoutError(phase)), phase === 'first_response' ? config.firstResponseTimeoutMs : config.idleTimeoutMs);
  };
  // Race also settles an adapter that ignores AbortSignal; the adapter still receives cancellation.
  const abortable = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (controller.signal.aborted) throw controller.signal.reason;
    let stop: () => void = () => {};
    const interrupted = new Promise<never>((_resolve, reject) => {
      stop = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', stop, { once: true });
    });
    try { return await Promise.race([operation(), interrupted]); }
    finally { controller.signal.removeEventListener('abort', stop); }
  };
  let lastError: Error | undefined;
  try {
    for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
      try {
        armPhase('first_response');
        return await abortable(() => streamFn(attempt, controller.signal, () => armPhase('idle')));
      } catch (error) {
        clearPhaseTimer();
        if (controller.signal.aborted) throw controller.signal.reason;
        lastError = error instanceof Error ? error : new Error(String(error));
        const category = categorizeError(lastError);

        if (attempt >= config.maxRetries || !isRetryable(category, config)) {
          throw lastError;
        }

        const delayMs = providerRetryDelay(lastError) ?? computeBackoffDelay(attempt, config);
        // Never violate Retry-After by silently clamping it to an earlier retry.
        if (delayMs > config.maxDelayMs || Date.now() - startedAt + delayMs >= config.maxElapsedMs) throw lastError;
        onRetry?.(attempt + 1, lastError, delayMs);

        await abortable(() => new Promise<void>((resolve, reject) => {
          const interrupt = () => { clearTimeout(timer); reject(controller.signal.reason); };
          const timer = setTimeout(() => { controller.signal.removeEventListener('abort', interrupt); resolve(); }, delayMs);
          controller.signal.addEventListener('abort', interrupt, { once: true });
        }));
      }
    }

    throw lastError ?? new Error('Retry exhausted with no error captured');
  } finally {
    clearTimeout(deadline);
    clearPhaseTimer();
    signal?.removeEventListener('abort', abort);
  }
}
