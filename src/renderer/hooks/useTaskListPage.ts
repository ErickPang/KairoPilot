import { useEffect, useRef, useState } from 'react';
import { KAIRO_INVOKE } from '../../shared/ipc';
import type { SessionListPage, SessionListQuery } from '../../shared/contracts';

type Cursor = SessionListQuery['before'];
export function useTaskListPage(agentId: string | null, projectId: string | null | undefined, filter: SessionListQuery['filter'], search: string, refresh: unknown, activeSessionId?: string | null, limit = 50) {
  const [settledSearch, setSettledSearch] = useState(search);
  useEffect(() => { const timer = window.setTimeout(() => setSettledSearch(search), 180); return () => window.clearTimeout(timer); }, [search]);
  const key = JSON.stringify([agentId, projectId === undefined ? 'all' : projectId, filter, settledSearch, limit]);
  const [navigation, setNavigation] = useState<{ key: string; cursors: Cursor[] }>({ key, cursors: [undefined] });
  const cursors = navigation.key === key ? navigation.cursors : [undefined];
  const cursorKey = JSON.stringify(cursors);
  const [result, setResult] = useState<{ key: string; page: SessionListPage }>();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const version = useRef(0);
  const [retryToken, setRetryToken] = useState(0);
  useEffect(() => {
    const request = ++version.current;
    if (!agentId) return;
    setIsLoading(true); setError('');
    const query = { ...(projectId !== undefined ? { projectId } : {}), filter, search: settledSearch, hideEmpty: true, includeSessionId: activeSessionId || undefined };
    const requestedCursors = JSON.parse(cursorKey) as Array<Cursor | null>;
    void Promise.all(requestedCursors.map((before, index) => window.kairo.invoke(KAIRO_INVOKE.chatQuerySessions, { ...query, before: before || undefined, limit, includeAttention: index === 0 })))
      .then(pages => {
        if (request !== version.current) return;
        const unique = new Map([...pages.flatMap(page => page.items), ...(pages[0].attentionItems || [])].map(item => [item.id, item]));
        const items = [...unique.values()].sort((a, b) => (b.pinnedAt || 0) - (a.pinnedAt || 0) || b.updatedAt - a.updatedAt || b.id.localeCompare(a.id));
        setResult({ key, page: { items, total: pages[0].total, nextCursor: pages[pages.length - 1].nextCursor } });
      })
      .catch((reason: unknown) => { if (request === version.current) setError(String(reason)); })
      .finally(() => { if (request === version.current) setIsLoading(false); });
    return () => { version.current += 1; };
  }, [agentId, projectId, filter, settledSearch, key, cursorKey, refresh, retryToken, activeSessionId, limit]);
  const page = result?.key === key && agentId ? result.page : { items: [], total: 0 };
  return {
    key, error, isLoading, items: page.items, total: page.total, nextCursor: page.nextCursor,
    retry: () => setRetryToken(value => value + 1),
    next: () => { if (!isLoading && page.nextCursor) setNavigation({ key, cursors: [...cursors, page.nextCursor] }); }
  };
}
