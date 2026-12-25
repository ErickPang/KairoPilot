import { describe, expect, it } from 'vitest';
import type { ConversationPage } from '../../shared/contracts';
import { shareConversationPage, withDraftContent } from './useConversationFeed';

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

describe('IPC snapshot sharing',()=>{
  it('retains an identical page but preserves cursor, order, status and metadata changes',()=>{
    const page=fixture();
    const live=page.rounds[1];
    live.items[0].skillMentions=[{id:'skill',name:'before'}];
    expect(shareConversationPage(page,structuredClone(page))).toBe(page);
    const next=structuredClone(page);
    next.rounds[1].items[0].skillMentions![0].name='after';
    next.rounds[1].run.status='paused';
    const merged=shareConversationPage(page,next);
    expect(merged).toStrictEqual(next);
    expect(merged.rounds[0]).toBe(page.rounds[0]);
    expect(merged.rounds[1].items[1]).toBe(live.items[1]);
    expect(live.items[0].skillMentions[0].name).toBe('before');
    expect(shareConversationPage(page,{...page,before:7}).before).toBe(7);
    const reversed=structuredClone(page);
    reversed.rounds.reverse();
    expect(shareConversationPage(page,reversed)).toStrictEqual(reversed);
  });

  it('shares the item list only when all items still match, even if every timestamp changed', () => {
    const page = fixture();
    for (let mask = 0; mask < 64; mask++) {
      const next = structuredClone(page);
      for (const round of next.rounds) round.run.updatedAt++;
      const live = next.rounds[1];
      if (mask & 1) live.items[0].content = 'revised';
      if (mask & 2) live.items[1].status = 'failed';
      if (mask & 4) live.items[0].skillMentions = [{ id: 'x', name: 'added' }];
      if (mask & 8) live.items.reverse();
      if (mask & 16) live.items.pop();
      if (mask & 32) live.run.error = 'new error';
      const expected = structuredClone(next);
      const merged = shareConversationPage(page, next);
      expect(merged).toStrictEqual(expected);
      expect(merged.rounds[1].items === page.rounds[1].items).toBe((mask & 31) === 0);
    }
    expect(page).toStrictEqual(fixture());
  });

  it('does not treat a matching timestamp as evidence that run metadata is unchanged', () => {
    const page = fixture();
    const next = structuredClone(page);
    next.rounds[1].run.error = 'late failure';
    expect(shareConversationPage(page, next)).toStrictEqual(next);
  });

  it('never merges the temporary overlay into a final or a different attempt',()=>{
    const page=fixture();
    const old=withDraftContent(page,delta);
    const next=structuredClone(page);
    Object.assign(next.rounds[1].items[1],{kind:'final',status:'completed',content:'done'});
    const result=shareConversationPage(old,next);
    expect(withDraftContent(result,delta)).toStrictEqual(next);
    expect(shareConversationPage(page,{rounds:[]})).toEqual({rounds:[]});
  });
});
