import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtimeMocks = vi.hoisted(() => ({
  createRun: vi.fn(),
  createToolCallRecord: vi.fn(),
  createApprovalRecord: vi.fn(),
  createRunStep: vi.fn(),
  getApprovalRecord: vi.fn(),
  getLatestContextSnapshot: vi.fn(),
  getLatestContextSnapshotByStep: vi.fn(),
  getRecentSessionContextSummaries: vi.fn(),
  getPendingApproval: vi.fn(),
  getRunById: vi.fn(),
  getRunSteps: vi.fn(),
  resolveApprovalRecord: vi.fn(),
  saveContextSnapshot: vi.fn(),
  saveRunContextSummary: vi.fn(),
  updateRun: vi.fn(),
  updateRunStep: vi.fn(),
  updateToolCallRecord: vi.fn()
}));

vi.mock('../../store/chat', () => ({
  getDb:()=>({transaction:(operation:()=>unknown)=>operation}),
  createRun: runtimeMocks.createRun,
  createToolCallRecord: runtimeMocks.createToolCallRecord,
  createApprovalRecord: runtimeMocks.createApprovalRecord,
  createRunStep: runtimeMocks.createRunStep,
  getApprovalRecord: runtimeMocks.getApprovalRecord,
  getLatestContextSnapshot: runtimeMocks.getLatestContextSnapshot,
  getLatestContextSnapshotByStep: runtimeMocks.getLatestContextSnapshotByStep,
  getRecentSessionContextSummaries: runtimeMocks.getRecentSessionContextSummaries,
  getPendingApproval: runtimeMocks.getPendingApproval,
  getRunById: runtimeMocks.getRunById,
  getRunSteps: runtimeMocks.getRunSteps,
  resolveApprovalRecord: runtimeMocks.resolveApprovalRecord,
  saveContextSnapshot: runtimeMocks.saveContextSnapshot,
  saveRunContextSummary: runtimeMocks.saveRunContextSummary,
  updateRun: runtimeMocks.updateRun,
  updateRunStep: runtimeMocks.updateRunStep,
  updateToolCallRecord: runtimeMocks.updateToolCallRecord
}));

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => `/tmp/kairopilot-test/${name}`),
    getAppPath: vi.fn(() => '/tmp/kairopilot-test/app'),
    isPackaged: false
  }
}));

import { AgentRuntime } from './runtime';

describe('AgentRuntime', () => {
  beforeEach(() => {
    for (const mock of Object.values(runtimeMocks)) {
      mock.mockReset();
    }

    runtimeMocks.createRunStep.mockReturnValue({ id: 'summary-step' });
  });

  it('reports an explicit skill loading failure before calling the model', async () => {
    runtimeMocks.createRun.mockReturnValue({ id: 'skill-run' });
    const chat = vi.fn();
    const resolveSkills = vi.fn().mockRejectedValue(new Error('Failed to load requested skill "search": missing script'));
    const runtime = new AgentRuntime({ chat } as never, {} as never, '/tmp/workspace', '', undefined, undefined, undefined, resolveSkills);
    // Context assembly is unrelated to this pre-inference loading failure.
    vi.spyOn(runtime as unknown as { buildModelContext: () => unknown }, 'buildModelContext').mockReturnValue({ metadata: {} });
    const onUpdate = vi.fn();
    const result = await runtime.chat('/search 新闻', onUpdate, { sessionId: 's' });
    expect(result).toMatchObject({ status: 'failed', error: 'Failed to load requested skill "search": missing script' });
    expect(onUpdate).toHaveBeenCalledWith(expect.objectContaining({ type: 'run-failed', runId: 'skill-run', error: result.error }));
    expect(chat).not.toHaveBeenCalled();
    expect(runtimeMocks.updateRun).toHaveBeenCalledWith('skill-run', expect.objectContaining({ status: 'failed', waitingApprovalId: null }));
  });

  it('暂停态取消会立即将 run 标记为 cancelled', async () => {
    runtimeMocks.getRunById.mockReturnValue({
      id: 'run-1',
      sessionId: 'session-1',
      agentId: 'agent-1',
      userInput: 'do work',
      status: 'paused'
    });

    const runtime = new AgentRuntime({} as never, {} as never, '/tmp/workspace');
    await runtime.cancelRun('run-1');

    expect(runtimeMocks.createRunStep).toHaveBeenCalledWith('run-1', 'summary', '运行已取消', {
      status: 'cancelled',
      output: {
        reason: 'cancel_requested'
      }
    });
    expect(runtimeMocks.updateRun).toHaveBeenCalledWith('run-1', expect.objectContaining({
      status: 'cancelled',
      error: 'Run cancelled by user.',
      waitingApprovalId: null,
      completedAt: expect.any(Number)
    }));
  });

  it.each([
    { iterations: 8, iterationLimit: 8 },
    { iterations: 24 },
    { iterations: 24, maxIterations: 24 }
  ])('resumes a limit-paused snapshot without a new batch cap: %j', async saved => {
    const run = { id: 'limit', sessionId: 's', agentId: 'a', status: 'paused', userInput: 'finish', error: 'ITERATION_LIMIT_REACHED' };
    runtimeMocks.getRunById.mockReturnValue(run);
    runtimeMocks.getLatestContextSnapshot.mockReturnValue({
      ...saved, systemPrompt: '', lastUserInput: 'finish',
      history: [{ role: 'user', content: 'finish' }, { role: 'tool', content: 'prior evidence' }]
    });
    const chat = vi.fn().mockResolvedValue({ role: 'assistant', content: 'finished' });
    const runtime = new AgentRuntime({ chat } as never, {} as never, '/tmp/workspace');
    vi.spyOn(runtime as unknown as { buildModelContext: () => unknown }, 'buildModelContext')
      .mockReturnValue({ messages: [{ role: 'user', content: 'finish' }], metadata: {} });
    const result = await runtime.resumeInterruptedRun('limit');
    expect(result.status).toBe('completed');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(runtimeMocks.saveContextSnapshot).toHaveBeenLastCalledWith('limit', expect.objectContaining({ iterations: saved.iterations + 1, maxIterations: undefined, history: expect.arrayContaining([{ role: 'tool', content: 'prior evidence' }]) }), expect.anything());
  });

  it('rejects broad network authorization for a file approval before resolving it', async () => {
    runtimeMocks.getApprovalRecord.mockReturnValue({toolName:'write_file',args:{path:'/tmp/workspace/a.txt'}});
    const { PermissionGuard } = await import('../security/permissions');
    const guard = new PermissionGuard({executionProfile:'approved_execution',fileSystem:{read:true,write:true,allowedPaths:['/tmp/workspace']},network:{enabled:false},shell:{enabled:false,allowedCommands:[]}});
    guard.bindSessionApprovals({allows:()=>false,remember:vi.fn()});
    const runtime = new AgentRuntime({} as never,guard,'/tmp/workspace');
    await expect(runtime.resumeRun('file',true,undefined,'session_network_read')).rejects.toThrow('does not support');
    expect(runtimeMocks.resolveApprovalRecord).not.toHaveBeenCalled();
    expect(runtimeMocks.getLatestContextSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    { saved: { iterationLimit: 8 }, expectedLimit: undefined, status: 'completed', modelCalls: 1 },
    { saved: {}, expectedLimit: undefined, status: 'completed', modelCalls: 1 },
    { saved: { maxIterations: 8 }, expectedLimit: 8, status: 'paused', modelCalls: 0 }
  ])('restores the explicit limit policy after approval: %j', async ({ saved, expectedLimit, status, modelCalls }) => {
    const { z } = await import('zod');
    const { PermissionGuard } = await import('../security/permissions');
    const args = { path: '/tmp/workspace' };
    runtimeMocks.getRunById.mockReturnValue({ id: 'approval-run', sessionId: 's', agentId: 'a', status: 'waiting_approval', waitingApprovalId: 'approval', userInput: 'inspect' });
    runtimeMocks.getApprovalRecord.mockReturnValue({ id: 'approval', runId: 'approval-run', status: 'pending', toolName: 'list_directory', args });
    runtimeMocks.getLatestContextSnapshot.mockReturnValue({
      ...saved, iterations: 8, systemPrompt: '', lastUserInput: 'inspect', history: [],
      pendingToolCall: { callId: 'list', toolName: 'list_directory', args }
    });
    const chat = vi.fn().mockResolvedValue({ role: 'assistant', content: 'finished' });
    const guard = new PermissionGuard({ executionProfile: 'approved_execution', fileSystem: { read: true, write: false, allowedPaths: ['/tmp/workspace'] }, network: { enabled: false }, shell: { enabled: false, allowedCommands: [] } });
    const runtime = new AgentRuntime({ chat } as never, guard, '/tmp/workspace');
    const execute = vi.fn(async () => ({ content: 'approved evidence' }));
    runtime.registerTool({ name: 'list_directory', description: '', parameters: z.object({ path: z.string() }), execute });
    vi.spyOn(runtime as unknown as { buildModelContext: () => unknown }, 'buildModelContext')
      .mockImplementation(() => ({ messages: [...runtime.getHistory()], metadata: {} }));
    const result = await runtime.resumeRun('approval', true);
    expect(result.status).toBe(status);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(chat).toHaveBeenCalledTimes(modelCalls);
    if (modelCalls) expect(chat.mock.calls[0][0]).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'list', content: expect.stringContaining('approved evidence') })]));
    expect(runtimeMocks.saveContextSnapshot).toHaveBeenLastCalledWith('approval-run', expect.objectContaining({ maxIterations: expectedLimit }), expect.anything());
  });

  it('已结束 run 不再接受取消请求', async () => {
    runtimeMocks.getRunById.mockReturnValue({
      id: 'run-2',
      sessionId: 'session-2',
      agentId: 'agent-1',
      userInput: 'done',
      status: 'completed'
    });

    const runtime = new AgentRuntime({} as never, {} as never, '/tmp/workspace');

    await expect(runtime.cancelRun('run-2')).rejects.toThrow(
      'Run is not suspended.'
    );
    expect(runtimeMocks.updateRun).not.toHaveBeenCalled();
  });
  it('restores saved tool evidence and uncertain outcomes before the next model request', async () => {
    runtimeMocks.getRunById.mockReturnValue({ id: 'recovery', sessionId: 's', agentId: 'a', status: 'paused', userInput: 'finish' });
    runtimeMocks.getLatestContextSnapshot.mockReturnValue({
      iterations: 1, systemPrompt: '', lastUserInput: 'finish',
      history: [{ role: 'assistant', content: 'working', tool_calls: ['saved', 'started', 'later'].map(id => ({ id, function: { name: 'read_file', arguments: '{}' } })) }]
    });
    runtimeMocks.getRunSteps.mockReturnValue([
      { type: 'model_call', output: { toolCallIds: ['saved', 'started', 'later'] } },
      { metadata: { dispatchStarted: true, callId: 'saved' } },
      { metadata: { dispatchStarted: true, callId: 'started' } },
      { type: 'tool_result', status: 'completed', input: { callId: 'saved', tool: 'read_file' }, output: { content: 'persisted evidence' } }
    ]);
    const chat = vi.fn().mockResolvedValue({ role: 'assistant', content: 'finished' });
    const runtime = new AgentRuntime({ chat } as never, {} as never, '/tmp/workspace');
    vi.spyOn(runtime as unknown as { buildModelContext: () => unknown }, 'buildModelContext').mockImplementation(() => ({ messages: [...runtime.getHistory()], metadata: {} }));
    const result = await runtime.resumeInterruptedRun('recovery');
    expect(result.status).toBe('completed');
    const sent = chat.mock.calls[0][0] as Array<{ content: string }>;
    expect(sent[1].content).toContain('persisted evidence');
    expect(sent[2].content).toContain('TOOL_OUTCOME_UNKNOWN');
    expect(sent[3].content).toContain('TOOL_NOT_STARTED');
  });

  it('runs independent builtin reads concurrently and sends their results in call order', async () => {
    const { z } = await import('zod');
    const { PermissionGuard } = await import('../security/permissions');
    const run = { id: 'reads', sessionId: 's', agentId: 'a', status: 'running', userInput: 'read files' };
    const steps: Array<Record<string, unknown>> = [];
    runtimeMocks.createRun.mockReturnValue(run);
    runtimeMocks.getRunById.mockReturnValue(run);
    runtimeMocks.createRunStep.mockImplementation((_runId, type, _title, patch) => {
      const step = { id: `step-${steps.length}`, type, ...patch }; steps.push(step); return step;
    });
    runtimeMocks.updateRunStep.mockImplementation((id, patch) => Object.assign(steps.find(step => step.id === id)!, patch));
    runtimeMocks.getRunSteps.mockImplementation(() => steps);
    runtimeMocks.createToolCallRecord.mockReturnValue('record');
    let release!: () => void;
    const bothStarted = new Promise<void>(resolve => { release = resolve; });
    let started = 0;
    const execute = vi.fn(async (args: Record<string, unknown>) => {
      started += 1; if (started === 2) release();
      await bothStarted;
      return { content: args.path };
    });
    const chat = vi.fn().mockResolvedValueOnce({ role: 'assistant', content: '', tool_calls: ['a', 'b'].map(id => ({ id, function: { name: 'read_file', arguments: JSON.stringify({ path: `/tmp/${id}` }) } })) })
      .mockResolvedValueOnce({ role: 'assistant', content: 'finished' });
    const guard = new PermissionGuard({ executionProfile: 'approved_execution', fileSystem: { read: true, write: true, allowedPaths: ['/tmp'] }, network: { enabled: false }, shell: { enabled: false, allowedCommands: [] } });
    const runtime = new AgentRuntime({ chat } as never, guard, '/tmp');
    runtime.registerTool({ name: 'read_file', description: '', parameters: z.object({ path: z.string() }), metadata: { source: 'builtin' }, parallelSafe: true, execute });
    vi.spyOn(runtime as unknown as { buildModelContext: () => unknown }, 'buildModelContext').mockImplementation(() => ({ messages: [...runtime.getHistory()], metadata: {} }));
    expect((await runtime.chat('read files', undefined, { sessionId: 's' })).status).toBe('completed');
    expect(execute).toHaveBeenCalledTimes(2);
    expect((chat.mock.calls[1][0] as Array<{ tool_call_id?: string }>).filter(message => message.tool_call_id).map(message => message.tool_call_id)).toEqual(['a', 'b']);
    const toolSteps = new Set(steps.filter(step => step.type === 'tool_call').map(step => step.id));
    expect(runtimeMocks.saveContextSnapshot.mock.calls.filter(([, , stepId]) => toolSteps.has(stepId))).toHaveLength(2);
  });

  it('withdraws the prior skill and refreshes applicable rules on the next user turn', async () => {
    const { PermissionGuard } = await import('../security/permissions');
    runtimeMocks.createRun.mockReturnValue({ id: 'prompt-run' });
    runtimeMocks.getRunById.mockReturnValue({ id: 'prompt-run', status: 'running' });
    runtimeMocks.getRunSteps.mockReturnValue([]);
    runtimeMocks.getRecentSessionContextSummaries.mockReturnValue([]);
    let rules = 'ORIGINAL_PROJECT_RULES';
    let includeSkill = true;
    const chat = vi.fn().mockResolvedValue({ role: 'assistant', content: 'done' });
    const guard = new PermissionGuard({ executionProfile: 'chat_only', fileSystem: { read: false, write: false, allowedPaths: [] }, network: { enabled: false }, shell: { enabled: false, allowedCommands: [] } });
    const runtime = new AgentRuntime({ chat, config: { model: 'fixture' }, getCapabilities: () => ({ stream: false, contextWindowTokens: 128000 }) } as never, guard, '/tmp/nonexistent-runtime-lifecycle', rules,
      undefined, async () => rules, undefined, async () => includeSkill ? [{ skillName: 'workflow', allowedTools: [], loadedAt: 1, instructions: 'ORIGINAL_SKILL_WORKFLOW' }] : []);
    await runtime.chat('first', undefined, { sessionId: 's' });
    includeSkill = false; rules = 'REPLACEMENT_PROJECT_RULES';
    await runtime.chat('second', undefined, { sessionId: 's' });
    const messages = chat.mock.calls[1][0] as Array<{ role: string; content: string }>;
    expect(messages[0].content).toBe('REPLACEMENT_PROJECT_RULES');
    const manifest = messages.find(message => message.content.includes('<prompt_lifecycle>'))!.content;
    expect(manifest).toContain('historical context, not active instructions');
    expect(JSON.parse(manifest.split('\n')[2]).retired).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'workflow', kind: 'skill' })]));
    expect(messages.filter(message => message.role === 'system').every(message => !message.content.includes('ORIGINAL_SKILL_WORKFLOW'))).toBe(true);
  });

});
