import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PermissionGuard } from '../security/permissions';
import { captureToolStep } from './toolStep';
import { createPermissionGuardedTool, executeApprovedTool } from './toolPipeline';

const store = vi.hoisted(() => ({ createRunStep: vi.fn(() => ({ id: 'result' })), updateRunStep: vi.fn(), updateToolCallRecord: vi.fn() }));
vi.mock('../../store/chat', () => ({ ...store, getRunById: () => null }));

function fixture() {
  const guard = new PermissionGuard({ executionProfile: 'approved_execution', fileSystem: { read: true, write: true, allowedPaths: ['/tmp'] }, shell: { enabled: false, allowedCommands: [] }, network: { enabled: false } });
  const append = vi.fn();
  return {
    guard, append,
    params: { runId: 'r', toolName: 'read_file', args: { path: '/tmp/file' }, callId: 'c', toolStepId: 's', toolRecordId: 't', permissionGuard: guard, emitUpdate: vi.fn(), appendToolMessage: append, policyTags: [] }
  };
}

describe('tool dispatch boundaries', () => {
  it('redacts stored results and failure messages without changing execution input', async () => {
    const { params, append } = fixture();
    const execute = vi.fn(async () => ({ token: 'private-value' }));
    const tool = { name: 'read_file', description: '', parameters: z.object({}), execute };
    vi.clearAllMocks();
    await executeApprovedTool({ ...params, tool });
    expect(execute).toHaveBeenCalledWith(params.args, expect.any(AbortSignal));
    expect(store.updateToolCallRecord).toHaveBeenCalledWith('t', { result: { token: '[REDACTED]' }, status: 'success' });
    await executeApprovedTool({ ...params, tool: { ...tool, execute: async () => { throw new Error('password=private-value'); } } });
    expect(append).toHaveBeenLastCalledWith('read_file', 'c', expect.stringContaining('password=[REDACTED]'));
    for (const mock of Object.values(store)) expect(JSON.stringify(mock.mock.calls)).not.toContain('private-value');
  });

  it('does not execute when cancellation arrives before dispatch', async () => {
    const { params, append } = fixture();
    const execute = vi.fn();
    await executeApprovedTool({ ...params, tool: { name: 'read_file', description: '', parameters: z.object({}), execute }, shouldInterrupt: () => ({ kind: 'cancel' }) });
    expect(execute).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith('read_file', 'c', expect.stringContaining('TOOL_NOT_STARTED'));
  });

  it('marks a started operation with no returned result as uncertain instead of safe to repeat', async () => {
    const { params, append } = fixture();
    await executeApprovedTool({ ...params, tool: { name: 'read_file', description: '', parameters: z.object({}), execute: async () => { throw new Error('transport lost'); } } });
    expect(append).toHaveBeenCalledWith('read_file', 'c', expect.stringContaining('TOOL_OUTCOME_UNKNOWN'));
    expect(store.updateRunStep).toHaveBeenCalledWith('s', { metadata: { callId: 'c', dispatchStarted: true } });
  });

  it('keeps a registered implementation fixed while still enforcing current permissions', async () => {
    const { guard } = fixture();
    const original = { name: 'read_file', description: '', parameters: z.object({ path: z.string() }), execute: vi.fn(async () => 'original') };
    const tool = createPermissionGuardedTool(original, guard);
    const admitted = captureToolStep([tool]).get('read_file')!;
    original.execute = vi.fn(async () => 'replaced');
    expect(await admitted.execute({ path: '/tmp/file' })).toBe('original');
    vi.spyOn(guard, 'checkFileSystem').mockReturnValue(false);
    expect(await admitted.execute({ path: '/tmp/file' })).toMatchObject({ ok: false });
    expect(original.execute).not.toHaveBeenCalled();
  });
});
