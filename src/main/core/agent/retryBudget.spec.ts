import { afterEach, describe, expect, it, vi } from 'vitest';
import { categorizeError, executeWithRetry, providerRetryDelay } from './retryPolicy';
import { normalizeOpenAICompatibleError } from '../llm/utils';
afterEach(() => vi.useRealTimers());
describe('one observable retry budget', () => {
  it('preserves only the HTTP status and retry hint through provider normalization', () => {
    const error = normalizeOpenAICompatibleError('deepseek', 'stream', Object.assign(new Error('busy'), { status: 429, headers: new Headers({ 'retry-after': '2', authorization: 'private' }) }));
    expect(categorizeError(error)).toBe('rate_limit'); expect(providerRetryDelay(error)).toBe(2000);
    expect(error).not.toHaveProperty('headers'); expect(JSON.stringify(error)).not.toContain('private');
  });
  it('honours provider delay and retries exactly once after that wait', async () => {
    vi.useFakeTimers();
    const streamFn = vi.fn().mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429, retryAfter: '2' })).mockResolvedValue({ content: 'done', toolCalls: [], model: 'm' });
    const retry = vi.fn(); const pending = executeWithRetry({ streamFn, onRetry: retry });
    await vi.advanceTimersByTimeAsync(1999); expect(streamFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); await expect(pending).resolves.toMatchObject({ content: 'done' });
    expect(streamFn).toHaveBeenCalledTimes(2); expect(retry).toHaveBeenCalledWith(1, expect.any(Error), 2000);
  });
  it('never retries earlier than an over-budget provider delay', async () => {
    const streamFn = vi.fn().mockRejectedValue(Object.assign(new Error('busy'), { status: 429, retryAfter: '90' }));
    await expect(executeWithRetry({ streamFn })).rejects.toThrow('busy'); expect(streamFn).toHaveBeenCalledTimes(1);
    await expect(executeWithRetry({ streamFn, config: { maxElapsedMs: 1 } })).rejects.toThrow('busy'); expect(streamFn).toHaveBeenCalledTimes(2);
  });
  it('recognizes context overflow before generic HTTP 400 and rejects malformed budgets', async () => {
    expect(categorizeError(Object.assign(new Error('maximum context length exceeded'), { status: 400 }))).toBe('context_overflow');
    expect(providerRetryDelay(Object.assign(new Error(), { retryAfter: '-1' }))).toBeUndefined();
    const streamFn = vi.fn(); await expect(executeWithRetry({ streamFn, config: { maxRetries: Infinity } })).rejects.toThrow('budget'); expect(streamFn).not.toHaveBeenCalled();
  });
});

describe('enforced model request deadlines', () => {
  it('aborts and rejects a hung adapter at the total deadline without starting another attempt', async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | undefined;
    const streamFn = vi.fn(async (_attempt: number, signal: AbortSignal) => { requestSignal = signal; return await new Promise<never>(() => {}); });
    const outcome = executeWithRetry({ streamFn, config: { maxElapsedMs: 20 } }).catch(error => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await outcome).toMatchObject({ phase: 'total' });
    expect(requestSignal?.aborted).toBe(true);
    expect(streamFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['first_response', 'idle'] as const)('reports %s timeout and keeps it distinct from user cancellation', async phase => {
    vi.useFakeTimers();
    const outcome = executeWithRetry({ config: { firstResponseTimeoutMs: 10, idleTimeoutMs: 15 }, streamFn: async (_attempt, _signal, activity) => {
      if (phase === 'idle') activity();
      return await new Promise<never>(() => {});
    } }).catch(error => error);
    await vi.advanceTimersByTimeAsync(phase === 'idle' ? 15 : 10);
    expect(await outcome).toMatchObject({ phase });
    expect(categorizeError(await outcome)).toBe('timeout');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resets the idle clock on real progress without extending the total budget', async () => {
    vi.useFakeTimers();
    let activity = () => {};
    const outcome = executeWithRetry({ config: { maxElapsedMs: 40, firstResponseTimeoutMs: 15, idleTimeoutMs: 15 }, streamFn: async (_attempt, _signal, progress) => {
      activity = progress;
      return await new Promise<never>(() => {});
    } }).catch(error => error);
    for (let index = 0; index < 3; index++) { await vi.advanceTimersByTimeAsync(10); activity(); }
    await vi.advanceTimersByTimeAsync(10);
    expect(await outcome).toMatchObject({ phase: 'total' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('settles external cancellation immediately even if the adapter ignores it', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const outcome = executeWithRetry({ signal: controller.signal, streamFn: async () => await new Promise<never>(() => {}) }).catch(error => error);
    controller.abort();
    expect((await outcome).message).toContain('Execution interrupted');
    expect(vi.getTimerCount()).toBe(0);
  });
});
