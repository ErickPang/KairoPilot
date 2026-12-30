import type { ReactNode } from 'react';
import type { SessionSummary } from '../types';
import type { TaskFilter } from './Sidebar';
import { useTaskListPage } from '../hooks/useTaskListPage';
import { useTranslation } from '../hooks/useTranslation';

export function ProjectSessionList({ agentId, projectId, filter, search = '', refresh, activeSessionId, initialLimit, renderSession }: {
  agentId: string | null; projectId?: string | null; filter: TaskFilter; search?: string; refresh: unknown;
  activeSessionId?: string | null;
  initialLimit?: number;
  renderSession: (session: SessionSummary) => ReactNode;
}) {
  const { t } = useTranslation();
  const page = useTaskListPage(agentId, projectId, filter, search, refresh, activeSessionId, initialLimit);
  return <div className="project-session-list" aria-busy={page.isLoading}>
    {page.isLoading && !page.items.length && <p className="project-list-notice" role="status">{t('common.loading')}</p>}
    {page.error && <div className="workbench-error" role="alert">{page.error}<button type="button" onClick={page.retry}>{t('workbench.retry')}</button></div>}
    {!page.isLoading && !page.error && !page.items.length && <div className="session-list-empty"><p>{t(search ? 'sidebar.noResultsTitle' : 'sidebar.emptyConversations')}</p><small>{t('sidebar.emptyConversationsHint')}</small></div>}
    <div className="session-recent-list">{page.items.map(renderSession)}</div>
    {page.nextCursor && <button type="button" className="session-load-more" data-session-load-more disabled={page.isLoading} onClick={page.next}>{t(page.isLoading ? 'common.loading' : 'sidebar.loadMore')}</button>}
  </div>;
}
