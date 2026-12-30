import { describe, expect, it, vi } from 'vitest';
import { executeToolBatch, type ToolBatchCall } from './toolBatch';

const calls = (...names: string[]): ToolBatchCall[] => names.map((name, index) => ({ id: String(index), function: { name, arguments: '{}' } }));

describe('bounded tool batches', () => {
  it('fills a freed slot while an earlier read is still pending and delays the write barrier', async () => {
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const started: string[] = [];
    const commit = vi.fn();
    const checkpoint = vi.fn();
    const work = executeToolBatch({
      calls: calls('slow', 'fast', 'fast2', 'replacement', 'write'),
      canParallelize: call => call.function.name !== 'write', isInterrupted: () => false, commit, checkpoint,
      run: async (call, append) => {
        started.push(call.function.name);
        if (call.function.name === 'slow') await slow;
        if (call.function.name === 'replacement') {
          expect(started).toEqual(['slow', 'fast', 'fast2', 'replacement']);
          expect(commit).not.toHaveBeenCalled();
          release();
        }
        append(call.function.name, call.id, 'result');
        return { type: 'continue' };
      }
    });
    await work;
    expect(commit.mock.calls.map(([name]) => name)).toEqual(['slow', 'fast', 'fast2', 'replacement', 'write']);
    expect(checkpoint.mock.calls.flatMap(([ids]) => ids)).toEqual(['0', '1', '2', '3', '4']);
  });

  it('limits read concurrency, drains before exclusive calls and commits in model order', async () => {
    let active = 0;
    let maxActive = 0;
    const starts: string[] = [];
    const commit = vi.fn();
    await executeToolBatch({
      calls: calls('read1', 'read2', 'read3', 'read4', 'write', 'read5'),
      canParallelize: call => call.function.name.startsWith('read'),
      isInterrupted: () => false, commit, checkpoint: vi.fn(),
      run: async (call, append) => {
        if (call.function.name === 'write') expect(active).toBe(0);
        active += 1; maxActive = Math.max(active, maxActive); starts.push(call.function.name);
        // Reverse completion inside the first group deliberately.
        await new Promise(resolve => setTimeout(resolve, call.id === '0' ? 15 : 1));
        active -= 1;
        append(call.function.name, call.id, 'result');
        return { type: 'continue' };
      }
    });
    expect(maxActive).toBe(3);
    expect(starts).toEqual(['read1', 'read2', 'read3', 'read4', 'write', 'read5']);
    expect(commit.mock.calls.map(([name]) => name)).toEqual(starts);
  });

  it('stops dispatching after cancellation while awaiting all already started work', async () => {
    let interrupted = false;
    let finished = 0;
    const run = vi.fn(async (_call, append) => {
      await Promise.resolve(); interrupted = true;
      await Promise.resolve(); finished += 1; append('read', String(finished), 'done');
      return { type: 'continue' as const };
    });
    await executeToolBatch({ calls: calls('read', 'read', 'read', 'later'), canParallelize: () => true, isInterrupted: () => interrupted, run, commit: vi.fn(), checkpoint: vi.fn() });
    expect(run).toHaveBeenCalledTimes(3);
    expect(finished).toBe(3);
  });

  it('suspends at an approval barrier and never starts subsequent calls', async () => {
    const run = vi.fn(async () => ({ type: 'waiting_approval' as const, approvalId: 'a' }));
    expect(await executeToolBatch({ calls: calls('write', 'read'), canParallelize: () => false, isInterrupted: () => false, run, commit: vi.fn(), checkpoint: vi.fn() })).toEqual({ type: 'waiting_approval', approvalId: 'a' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('drains in-flight reads when persisting a committed prefix fails', async () => {
    let siblingSettled = false;
    const execution = executeToolBatch({
      calls: calls('fast', 'slow', 'other'), canParallelize: () => true, isInterrupted: () => false,
      commit: vi.fn(), checkpoint: () => { throw new Error('checkpoint unavailable'); },
      run: async (call, append) => {
        if (call.function.name === 'slow') {
          await new Promise(resolve => setTimeout(resolve, 10));
          siblingSettled = true;
        }
        append(call.function.name, call.id, 'result');
        return { type: 'continue' };
      }
    });
    await expect(execution).rejects.toThrow('checkpoint unavailable');
    expect(siblingSettled).toBe(true);
  });

  it('waits for sibling calls and commits their evidence even if another handler throws', async () => {
    let siblingSettled = false;
    const commit = vi.fn();
    const execution = executeToolBatch({
      calls: calls('bad', 'good'), canParallelize: () => true, isInterrupted: () => false, commit, checkpoint: vi.fn(),
      run: async (call, append) => {
        if (call.function.name === 'bad') throw new Error('handler failure');
        await Promise.resolve(); siblingSettled = true; append('good', call.id, 'evidence');
        return { type: 'continue' };
      }
    });
    await expect(execution).rejects.toThrow('handler failure');
    expect(siblingSettled).toBe(true);
    expect(commit).toHaveBeenCalledWith('good', '1', 'evidence');
  });
});
