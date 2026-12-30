import { describe, expect, it } from 'vitest';
import { PromptLifecycle, promptRevision, type PromptSection } from './promptLifecycle';
import { assembleRuntimeContext } from './assembler';

const section = (id: string, kind: PromptSection['kind'] = 'skill', scope = '/project', text = 'v1'): PromptSection => ({ id, kind, scope, revision: promptRevision(text) });

describe('prompt lifecycle', () => {
  it('does not consume changes during previews or failed context assembly', () => {
    const state = new PromptLifecycle();
    const first = state.preview('s', [section('workflow')]);
    expect(() => assembleRuntimeContext({ systemPrompt: 'RULES'.repeat(100), workspace: '/tmp', history: [], maxContextChars: 10, promptLifecycle: first })).toThrow();
    expect(state.snapshot()).toEqual({});
    expect(state.preview('s', [section('workflow')]).changes[0].action).toBe('added');
  });

  it('tracks replacement and retirement, including removal of the last skill and tool', () => {
    const state = new PromptLifecycle();
    state.commit(state.preview('s', [section('rules', 'rules'), section('workflow'), section('read_file', 'tool')]));
    const changed = state.preview('s', [section('rules', 'rules', '/project', 'v2')]);
    expect(changed.changes.map(change => change.action).sort()).toEqual(['replaced', 'retired', 'retired']);
    expect(changed.snapshot.retired.map(item => item.id).sort()).toEqual(['read_file', 'workflow']);
    state.commit(changed);
    const next = state.preview('s', [section('rules', 'rules', '/project', 'v2')]);
    expect(next.changes).toEqual([]);
    expect(next.content).toContain('historical context, not active instructions');
    expect(next.snapshot.retired).toHaveLength(2);
  });

  it('preserves retirement across snapshots, scopes and subsequent history compaction', () => {
    const state = new PromptLifecycle();
    state.commit(state.preview('s', [section('workflow')]));
    const moved = state.preview('s', [section('workflow', 'skill', '/other')]);
    state.commit(moved);
    const restored = new PromptLifecycle(); restored.restore(state.snapshot());
    const preview = restored.preview('s', [section('workflow', 'skill', '/other')]);
    const context = assembleRuntimeContext({ systemPrompt: 'current rules', workspace: '/tmp', history: [{ role: 'user', content: 'continue' }], promptLifecycle: preview });
    expect(context.messages.some(message => message.role === 'system' && message.content === preview.content)).toBe(true);
    expect(preview.snapshot.retired[0].scope).toBe('/project');
    expect(restored.preview('another-session', []).snapshot.retired).toEqual([]);
    const reactivated = restored.preview('s', [section('workflow')]);
    expect(reactivated.snapshot.retired.every(item => item.scope !== '/project')).toBe(true);
  });
});
