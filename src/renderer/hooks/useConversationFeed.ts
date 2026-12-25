import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ConversationPage, RunSummary, RuntimeUpdateEvent } from '../../shared/contracts';
import { KAIRO_EVENT, KAIRO_INVOKE } from '../../shared/ipc';
import { isRunUnsettled } from './runtimeEventUtils';
import { useAdaptiveResource } from './useAdaptiveResource';

interface PageQuery { sessionId: string | null; before?: number; aroundRunId?: string }

type DraftUpdate = Pick<Extract<RuntimeUpdateEvent, { type: 'assistant-delta' }>, 'runId' | 'stepId' | 'content'>;

// Conversation snapshots contain plain records, arrays and primitives. If a future
// payload falls outside that contract, prefer rendering it over reusing a stale value.
function sameValue(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' || depth >= 12) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length
      && left.every((value, i) => sameValue(value, right[i], depth + 1));
  }
  if (Object.getPrototypeOf(left) !== Object.prototype || Object.getPrototypeOf(right) !== Object.prototype) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(right, key) && sameValue(Reflect.get(left, key), Reflect.get(right, key), depth + 1));
}

export function shareConversationPage(previous: ConversationPage, next: ConversationPage): ConversationPage {
  let unchanged = previous.before === next.before && previous.rounds.length === next.rounds.length;
  const rounds = next.rounds.map((round, index) => {
    const old = previous.rounds[index];
    if (old?.run.id !== round.run.id) {
      unchanged = false;
      return round;
    }
    const sameRun = old.run.updatedAt === round.run.updatedAt && sameValue(old.run, round.run);
    let identical = old.items.length === round.items.length;
    const items = round.items.map((item, i) => {
      const prior = old.items[i];
      if (prior && prior.status === item.status && prior.content === item.content && sameValue(prior, item)) return prior;
      identical = false;
      return item;
    });
    if (identical && sameRun) return old;
    unchanged = false;
    return identical ? { ...round, items: old.items } : { ...round, items };
  });
  return unchanged ? previous : { ...next, rounds };
}

// The store owns ordering and item creation. Overlay only a known, live attempt.
export function withDraftContent(page: ConversationPage, update: DraftUpdate): ConversationPage {
  const round = page.rounds.find(entry => entry.run.id === update.runId);
  if (!round || round.run.status !== 'running') return page;
  const id = `${update.runId}:message:${update.stepId}`;
  const item = round.items.find(entry => entry.id === id);
  if (item?.kind !== 'draft' || item.status !== 'running' || item.content.length >= update.content.length
      || !update.content.startsWith(item.content)) return page;
  const items = round.items.map(entry => entry === item ? { ...entry, content: update.content } : entry);
  return { ...page, rounds: page.rounds.map(entry => entry === round ? { ...round, items } : entry) };
}

export function useConversationFeed(sessionId: string | null, run: RunSummary | null, loading: boolean) {
  const [selection, setSelection] = useState<PageQuery>({ sessionId });
  const query = selection.sessionId === sessionId ? selection : { sessionId };
  const [target, setTarget] = useState<{ sessionId: string; runId: string }>();
  const key = JSON.stringify(query);
  // Tag results so a task/page change cannot briefly render the previous resource's data.
  const committed = useRef<{ key: string; page: ConversationPage }>();
  const resource = useAdaptiveResource(key, async () => {
    const incoming = sessionId ? await window.kairo.invoke(KAIRO_INVOKE.chatConversation, query) as ConversationPage : { rounds: [] };
    const previous = committed.current;
    if (previous?.key !== key) return { key, page: incoming };
    const page = shareConversationPage(previous.page, incoming);
    return page === previous.page ? previous : { key, page };
  }, value => value.page.rounds.some(round => isRunUnsettled(round.run)));
  useEffect(() => { committed.current = resource.data; }, [resource.data]);
  const page = resource.data?.key === key ? resource.data.page : undefined;
  const [draft, setDraft] = useState<{ key: string; update: DraftUpdate }>();
  const data = useMemo(() => page && draft?.key === key ? withDraftContent(page, draft.update) : page, [page, key, draft]);
  const refresh = resource.refresh;
  const lastRun = useRef<string>();
  const runId = run?.id;
  const runStatus = run?.status;
  useEffect(() => {
    const identity = `${sessionId}:${runId}`;
    if (!runId || lastRun.current === identity) return;
    lastRun.current = identity;
    if (isRunUnsettled(runStatus ? { status: runStatus } : null)) {
      setSelection({ sessionId });
      setTarget(undefined);
    }
  }, [sessionId, runId, runStatus]);
  useEffect(() => {
    let timer: number | undefined;
    let latest: DraftUpdate | undefined;
    let attempt: string | undefined;
    let needsPage = false;
    const unsubscribe = window.kairo.on(KAIRO_EVENT.agentUpdate, raw => {
      if (raw.sessionId !== sessionId) return;
      if (raw.type === 'assistant-delta' && raw.runId && raw.stepId && typeof raw.content === 'string') {
        if (!raw.content.trim()) return;
        const identity = `${raw.runId}:${raw.stepId}`;
        if (attempt !== identity) needsPage = true;
        attempt = identity;
        latest = { runId: raw.runId, stepId: raw.stepId, content: raw.content };
      } else {
        needsPage = true;
        if (raw.type === 'assistant-message' || raw.type === 'assistant-response'
            || raw.type === 'run-failed' || raw.type === 'run-cancelled' || raw.type === 'run-paused') {
          latest = undefined;
          attempt = undefined;
        }
      }
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        setDraft(latest ? { key, update: latest } : undefined);
        if (needsPage) refresh();
        needsPage = false;
      }, 80);
    });
    return () => { unsubscribe(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [sessionId, key, refresh]);
  const previousState = useRef({ key, runId, runStatus, loading });
  useEffect(() => {
    const previous = previousState.current;
    previousState.current = { key, runId, runStatus, loading };
    // The resource already loads on mount and page changes.
    if (previous.key === key && (previous.runId !== runId || previous.runStatus !== runStatus || previous.loading !== loading)) refresh();
  }, [key, runId, runStatus, loading, refresh]);
  // Navigation only needs page membership. Encode IDs without delimiter collisions.
  const visibleIds = useMemo(() => JSON.stringify(page?.rounds.map(round => round.run.id) ?? []), [page]);
  const jumpTo = useCallback((runId: string) => {
    if (!sessionId) return;
    setTarget({ sessionId, runId });
    if (!(JSON.parse(visibleIds) as string[]).includes(runId)) setSelection({ sessionId, aroundRunId: runId });
  }, [sessionId, visibleIds]);
  const finishNavigation = useCallback(() => setTarget(undefined), []);
  return {
    // Only the committed page can change round IDs, navigation previews or status.
    navigationPage: page, data, error: resource.error, refresh, before: query.before,
    isHistory: query.before !== undefined || query.aroundRunId !== undefined,
    navigationTarget: target?.sessionId === sessionId ? target : undefined,
    finishNavigation,
    jumpTo,
    earlier: () => { if (data?.before) { setTarget(undefined); setSelection({ sessionId, before: data.before }); } },
    recent: () => { setTarget(undefined); setSelection({ sessionId }); }
  };
}
