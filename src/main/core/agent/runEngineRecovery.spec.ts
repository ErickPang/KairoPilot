import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ChatMessage, LLMProvider, ToolDefinition } from '../llm/types';
import type { ContextAssemblyMetadata } from '../context/assembler';
import { executeRunEngine } from './runEngine';

vi.mock('../../store/chat', () => ({ createRunStep: vi.fn(() => ({ id: 'model-step' })), updateRun: vi.fn(), updateRunStep: vi.fn() }));

function setup(llm: Partial<LLMProvider>, tools: ToolDefinition[] = []) {
  const history: ChatMessage[] = [{ role: 'user', content: 'work' }];
  return {
    history,
    params: {
      llm: llm as LLMProvider, tools, runId: 'run', userInput: 'work',
      buildModelContext: () => ({ messages: [...history], metadata: {} as ContextAssemblyMetadata }),
      handleToolCall: vi.fn(async () => ({ type: 'continue' as const })),
      persistSnapshot: vi.fn(), emitUpdate: vi.fn(),
      pushHistory: (message: ChatMessage) => { history.push(message); },
      shouldBlockSensitiveDisclosure: () => false
    }
  };
}

afterEach(() => vi.useRealTimers());

describe('model attempt settlement', () => {
  it('retains delivered text after cancellation without dispatching incomplete tool arguments', async () => {
    let cancel = false;
    const { history, params } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
      stream: async (_request, emit) => {
        emit({ type: 'assistant_delta', delta: 'Visible progress', provider: 'custom', model: 'fixture' });
        cancel = true;
        emit({ type: 'tool_call_delta', delta: [{ index: 0, id: 'incomplete', function: { name: 'write_file', arguments: '{' } }], provider: 'custom', model: 'fixture' });
        throw new Error('aborted');
      }
    });
    const result = await executeRunEngine({ ...params, shouldInterrupt: () => cancel ? { kind: 'cancel' } : null });
    expect(result.status).toBe('cancelled');
    expect(history[1]).toMatchObject({ role: 'assistant', interrupted: true, content: expect.stringContaining('Visible progress') });
    expect(history[1].tool_calls).toBeUndefined();
    expect(params.handleToolCall).not.toHaveBeenCalled();
    expect(params.emitUpdate).toHaveBeenCalledWith(undefined, expect.objectContaining({ type: 'assistant-message', content: 'Visible progress', status: 'cancelled' }));
    expect(params.persistSnapshot).toHaveBeenCalled();
  });

  it('keeps failed and successful attempts distinct and retries the same admitted messages', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const requests: ChatMessage[][] = [];
    const { history, params } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
      stream: async (request, emit) => {
        requests.push(structuredClone(request.messages));
        attempt += 1;
        emit({ type: 'assistant_delta', delta: attempt === 1 ? 'Partial attempt' : 'Final answer', provider: 'custom', model: 'fixture' });
        if (attempt === 1) throw Object.assign(new Error('temporary failure'), { status: 503 });
      }
    });
    const running = executeRunEngine(params);
    await vi.advanceTimersByTimeAsync(1500);
    expect((await running).content).toBe('Final answer');
    expect(requests[0]).toEqual(requests[1]);
    expect(history.slice(1).map(message => message.content)).toEqual([expect.stringContaining('Partial attempt'), 'Final answer']);
    expect(params.emitUpdate).toHaveBeenCalledWith(undefined, expect.objectContaining({ type: 'assistant-message', stepId: 'model-step', status: 'failed' }));
    expect(params.emitUpdate).toHaveBeenCalledWith(undefined, expect.objectContaining({ type: 'assistant-message', stepId: 'model-step:attempt:2', content: 'Final answer' }));
  });

  it('saves partial text when a non-retryable stream failure ends the run', async () => {
    const { history, params } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
      stream: async (_request, emit) => {
        emit({ type: 'assistant_delta', delta: 'Already shown', provider: 'custom', model: 'fixture' });
        throw new Error('unrecoverable');
      }
    });
    expect((await executeRunEngine(params)).status).toBe('failed');
    expect(history[1]).toMatchObject({ interrupted: true, content: expect.stringContaining('Already shown') });
    expect(params.persistSnapshot).toHaveBeenCalled();
  });

  it('dispatches the tool definition captured before inference, even after registry replacement', async () => {
    const original = { name: 'read', description: 'old', parameters: z.object({}), execute: vi.fn(async () => 'old') };
    const replacement = { ...original, description: 'new', execute: vi.fn(async () => 'new') };
    let live: ToolDefinition[] = [original];
    const { params } = setup({ chat: vi.fn(async () => {
      live = [replacement];
      return { role: 'assistant' as const, content: '', tool_calls: [{ id: 'r', function: { name: 'read', arguments: '{}' } }] };
    }) });
    const result = await executeRunEngine({
      ...params, getTools: () => live, options: { maxIterations: 1 },
      handleToolCall: async ({ call, tools }) => { await tools.get(call.function.name)!.execute({}); return { type: 'continue' }; }
    });
    expect(result.status).toBe('paused');
    expect(original.execute).toHaveBeenCalledOnce();
    expect(replacement.execute).not.toHaveBeenCalled();
  });
  it('audits every attempt, preserves reported failed usage and admits the request only once', async () => {
    vi.useFakeTimers();
    let attempt = 0;
    const { params } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
      stream: async (_request, emit) => {
        attempt += 1;
        emit({ type: 'usage_delta', usage: { prompt_tokens: 7, completion_tokens: attempt, total_tokens: 7 + attempt }, provider: 'custom', model: 'fixture' });
        if (attempt === 1) throw Object.assign(new Error('temporary'), { status: 503 });
        emit({ type: 'assistant_delta', delta: 'answer', provider: 'custom', model: 'fixture' });
      }
    });
    const onModelAttempt = vi.fn(); const onRequestAdmitted = vi.fn();
    const running = executeRunEngine({ ...params, onModelAttempt, onRequestAdmitted });
    await vi.advanceTimersByTimeAsync(1500);
    expect((await running).status).toBe('completed');
    expect(onRequestAdmitted).toHaveBeenCalledTimes(1);
    expect(onModelAttempt.mock.calls.map(([record]) => [record.status, record.usageStatus, record.usage.total_tokens])).toEqual([['failed', 'reported', 8], ['completed', 'reported', 9]]);
    expect(onModelAttempt.mock.calls[0][0]).toMatchObject({ finishReason: 'server_error', durationMs: expect.any(Number) });
  });

  it('records partial and missing usage explicitly rather than inventing zero-token consumption', async () => {
    for (const usage of [undefined, { prompt_tokens: 3 }]) {
      const onModelAttempt = vi.fn();
      const { params } = setup({
        config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
        stream: async (_request, emit) => {
          if (usage) emit({ type: 'usage_delta', usage, provider: 'custom', model: 'fixture' });
          throw new Error('terminal failure');
        }
      });
      expect((await executeRunEngine({ ...params, onModelAttempt })).status).toBe('failed');
      expect(onModelAttempt).toHaveBeenCalledWith(expect.objectContaining({ usageStatus: usage ? 'partial' : 'unreported', usage }));
    }
  });

  it.each([false, true])('pauses on truncated output and never dispatches its unfinished tools (stream=%s)', async stream => {
    const truncated = { role: 'assistant' as const, content: 'Partial report', tool_calls: [{ id: 'unfinished', function: { name: 'write_file', arguments: '{' } }] };
    const llm: Partial<LLMProvider> = {
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream } as never),
      complete: async () => ({ message: truncated, provider: 'custom', model: 'fixture', finishReason: 'length' }),
      stream: async (_request, emit) => {
        emit({ type: 'assistant_delta', delta: truncated.content, provider: 'custom', model: 'fixture' });
        emit({ type: 'tool_call_delta', delta: truncated.tool_calls, provider: 'custom', model: 'fixture' });
        emit({ type: 'completed', finishReason: 'length', provider: 'custom', model: 'fixture' });
      }
    };
    const { params, history } = setup(llm);
    const onModelAttempt = vi.fn();
    expect(await executeRunEngine({ ...params, onModelAttempt })).toMatchObject({ status: 'paused', error: 'MODEL_OUTPUT_TRUNCATED' });
    expect(history[1]).toMatchObject({ interrupted: true, content: expect.stringContaining('Partial report') });
    expect(history[1].tool_calls).toBeUndefined();
    expect(params.handleToolCall).not.toHaveBeenCalled();
    expect(onModelAttempt).toHaveBeenCalledWith(expect.objectContaining({ status: 'paused', finishReason: 'length' }));
    expect(params.emitUpdate).not.toHaveBeenCalledWith(undefined, expect.objectContaining({ type: 'run-completed' }));
    const continued = await executeRunEngine({ ...params, llm: { chat: async () => ({ role: 'assistant', content: 'Rest of report' }) } as unknown as LLMProvider });
    expect(continued).toMatchObject({ status: 'completed', content: 'Rest of report' });
    expect(params.handleToolCall).not.toHaveBeenCalled();
  });

  it.each([false, true])('fails content-filtered output without retrying or executing calls (stream=%s)', async stream => {
    const request = vi.fn(async () => ({ message: { role: 'assistant' as const, content: 'Partial filtered response' }, provider: 'custom' as const, model: 'fixture', finishReason: 'content_filter' }));
    const streaming = vi.fn<NonNullable<LLMProvider['stream']>>(async (_request, emit) => {
      emit({ type: 'assistant_delta', delta: 'Partial filtered response', provider: 'custom', model: 'fixture' });
      emit({ type: 'completed', finishReason: 'content_filter', provider: 'custom', model: 'fixture' });
    });
    const { params, history } = setup({ config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream } as never), complete: request, stream: streaming });
    expect((await executeRunEngine(params)).status).toBe('failed');
    expect(stream ? streaming : request).toHaveBeenCalledTimes(1);
    expect(history[1].interrupted).toBe(true);
    expect(params.handleToolCall).not.toHaveBeenCalled();
  });

  it('preserves partial text at idle timeout and ignores late stream output', async () => {
    vi.useFakeTimers();
    let late: () => void = () => {};
    const { params, history } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: true } as never),
      stream: async (_request, emit) => {
        emit({ type: 'assistant_delta', delta: 'Before timeout', provider: 'custom', model: 'fixture' });
        late = () => emit({ type: 'assistant_delta', delta: 'LATE', provider: 'custom', model: 'fixture' });
        await new Promise<never>(() => {});
      }
    });
    const onModelAttempt = vi.fn();
    const pending = executeRunEngine({ ...params, onModelAttempt });
    await vi.advanceTimersByTimeAsync(30000);
    expect(await pending).toMatchObject({ status: 'failed', error: expect.stringContaining('(idle)') });
    expect(history[1]).toMatchObject({ interrupted: true, content: expect.stringContaining('Before timeout') });
    const count = params.emitUpdate.mock.calls.length;
    late();
    expect(params.emitUpdate).toHaveBeenCalledTimes(count);
    expect(onModelAttempt).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', finishReason: 'timeout' }));
    expect(params.handleToolCall).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('also pauses when the final summary hits its output limit', async () => {
    let requests = 0;
    const { params, history } = setup({
      config: { provider: 'custom', model: 'fixture' }, getCapabilities: () => ({ stream: false } as never),
      complete: async () => ({ message: { role: 'assistant', content: ++requests === 1 ? '' : 'Partial summary' }, provider: 'custom', model: 'fixture', finishReason: requests === 1 ? 'stop' : 'length' })
    });
    expect(await executeRunEngine(params)).toMatchObject({ status: 'paused', error: 'MODEL_OUTPUT_TRUNCATED' });
    expect(requests).toBe(2);
    expect(history[history.length - 1]).toMatchObject({ interrupted: true, content: expect.stringContaining('Partial summary') });
    expect(params.handleToolCall).not.toHaveBeenCalled();
  });

});
