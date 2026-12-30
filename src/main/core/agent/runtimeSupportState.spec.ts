import { describe, expect, it } from 'vitest';
import { RuntimeSupportState } from './runtimeSupportState';

describe('RuntimeSupportState', () => {
  it('技能目录按会话隔离，恢复后仅向新会话重新公告', () => {
    const supportState = new RuntimeSupportState();
    const snapshot = {
      fingerprint: 'skills-v1',
      fullSummary: '- issue-triage: debug workflow',
      entries: [
        {
          id: 'issue-triage',
          summary: '- issue-triage: debug workflow'
        }
      ]
    };

    const firstSummary = supportState.resolveAvailableSkillsSummary('run-1', 'session-1', snapshot, true);
    const restored = new RuntimeSupportState();
    restored.restore(supportState.snapshot());
    const secondSummary = restored.resolveAvailableSkillsSummary('run-2', 'session-1', snapshot, true);

    expect(firstSummary).toContain('issue-triage');
    expect(secondSummary).toBe('');
    expect(restored.resolveAvailableSkillsSummary('run-3', 'session-2', snapshot, true)).toBe(snapshot.fullSummary);
  });
});
