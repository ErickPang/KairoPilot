import { describe, expect, it } from 'vitest';
import type { ConversationPage } from '../../shared/contracts';
import { withDraftContent } from './useConversationFeed';

function fixture(): ConversationPage {
  return { rounds: [
    { run: { id: 'old', status: 'completed', createdAt: 1, updatedAt: 2 }, items: [] },
    { run: { id: 'live', status: 'running', createdAt: 3, updatedAt: 4 }, items: [
      { id: 'live:user', runId: 'live', kind: 'user', sequence: 0, status: 'completed', content: 'question' },
      { id: 'live:message:step', runId: 'live', kind: 'draft', sequence: 1, status: 'running', content: 'first' }
    ] }
  ] };
}
const delta = { runId: 'live', stepId: 'step', content: 'first part' };

describe('streamed conversation drafts', () => {
  it('only replaces the live attempt and preserves historical and user item identity', () => {
    const page = fixture();
    const next = withDraftContent(page, delta);
    expect(next.rounds[0]).toBe(page.rounds[0]);
    expect(next.rounds[1].items[0]).toBe(page.rounds[1].items[0]);
    expect(next.rounds[1].items[1].content).toBe('first part');
    expect(page.rounds[1].items[1].content).toBe('first');
    expect(withDraftContent(next, { ...delta, content: 'first' })).toBe(next);
  });
  it('ignores replacement attempts, unrelated runs, inconsistent prefixes and terminal records', () => {
    const page = fixture();
    for (const patch of [{ stepId: 'retry' }, { runId: 'other' }, { content: 'different' }]) {
      expect(withDraftContent(page, { ...delta, ...patch })).toBe(page);
    }
    page.rounds[1].items[1].kind = 'final';
    expect(withDraftContent(page, delta)).toBe(page);
    page.rounds[1].items[1].kind = 'draft';
    page.rounds[1].run.status = 'cancelled';
    expect(withDraftContent(page, delta)).toBe(page);
  });
});
