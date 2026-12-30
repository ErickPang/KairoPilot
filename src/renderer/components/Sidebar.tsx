import {Select} from './Select';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, SquarePen, FileText, ListFilter, MoreHorizontal, Pin, GitFork } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ProjectNavigation, type ProjectNavigationProps } from './ProjectNavigation';
import { ProjectSessionList } from './ProjectSessionList';
import type { ProjectSummary } from '../../shared/contracts';
import type { SessionSummary } from '../types';
import { IconEdit, IconTrash, IconSearch, IconX } from './Icons';
import { useTranslation } from '../hooks/useTranslation';
import { visibleSessionTitle } from './chatMessagePresentation';
import { ForkConversationDialog } from './ForkConversationDialog';
import { KAIRO_INVOKE as C } from '../../shared/ipc';

export type TaskFilter = 'open' | 'archived' | 'unread' | 'all';

interface SidebarProps {
  projectNavigation: ProjectNavigationProps;
  sessions: SessionSummary[];
  filter: TaskFilter;
  setFilter: (value: TaskFilter) => void;
  searchText: string;
  setSearchText: (value: string) => void;
  handleArchiveTask: (id: string, archived: boolean) => void;
  disabled: boolean;
  activeSessionId: string | null;
  handleCreateSession: () => void;
  handleSelectSession: (id: string) => void;
  handleDeleteSession: (e: React.MouseEvent, id: string) => void;
  handleUpdateSessionTitle: (id: string, title: string) => void;
  focusSearchToken: number;
  shortcutModifierLabel: string;
}

type SessionMenu = { session: SessionSummary; rowKey: string; anchor: HTMLElement; x: number; y: number };

export const Sidebar = React.memo(function Sidebar(props: SidebarProps) {
  const { t } = useTranslation();
  const [forkSessionId, setForkSessionId] = useState<string>();
  const [navigationVersion, setNavigationVersion] = useState(0);
  // Coalesce closely spaced run, title and read receipts without starving long tasks.
  const [listedSessions, setListedSessions] = useState(props.sessions);
  const pendingSessions = useRef(props.sessions);
  pendingSessions.current = props.sessions;
  const hasPendingSessions = props.sessions !== listedSessions;
  useEffect(() => {
    if (!hasPendingSessions) return;
    const timer = window.setTimeout(() => setListedSessions(pendingSessions.current), 100);
    return () => window.clearTimeout(timer);
  }, [hasPendingSessions, listedSessions]);
  const refresh = React.useMemo(() => {
    // A truncated global list cannot tell us which off-page project changed.
    if (listedSessions.length >= 100) {
      const revision = { sessions: listedSessions, navigationVersion };
      return () => revision;
    }
    const grouped = new Map<string | null, SessionSummary[]>();
    for (const session of listedSessions) {
      const key = session.projectId ?? null;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key)!.push(session);
    }
    const keys = new Map([...grouped].map(([id, rows]) => [id, JSON.stringify([navigationVersion, rows])]));
    const all = JSON.stringify([navigationVersion, listedSessions]);
    return (projectId?: string | null) => projectId === undefined ? all : keys.get(projectId) ?? navigationVersion;
  }, [listedSessions, navigationVersion]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [menu, setMenu] = useState<SessionMenu | null>(null);
  const currentMenuRef = useRef(menu);
  currentMenuRef.current = menu;
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const menuRoot = document.querySelector('.workbench-app');
  const closeMenu = useCallback((restoreFocus = false) => {
    restoreFocusRef.current = restoreFocus ? currentMenuRef.current?.anchor || null : null;
    setMenu(null);
  }, []);

  useEffect(() => {
    if (!props.focusSearchToken) return;
    searchInputRef.current?.focus(); searchInputRef.current?.select();
  }, [props.focusSearchToken]);
  useEffect(() => { closeMenu(); editingRef.current = null; setEditingId(null); }, [props.projectNavigation.agentId, props.filter, props.searchText, props.disabled, closeMenu]);
  useEffect(() => {
    if (!menu) {
      if (restoreFocusRef.current?.isConnected) restoreFocusRef.current.focus({ preventScroll: true });
      restoreFocusRef.current = null;
      return;
    }
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) closeMenu();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); closeMenu(true); }
    };
    const dismiss = () => closeMenu();
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('wheel', dismiss, { capture: true, passive: true });
    document.addEventListener('touchmove', dismiss, { capture: true, passive: true });
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('wheel', dismiss, true);
      document.removeEventListener('touchmove', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [menu, closeMenu]);

  const openMenu = (session: SessionSummary, rowKey: string, anchor: HTMLElement, x: number, y: number) => {
    if (props.disabled || editingId) return;
    setMenu({ session, rowKey, anchor, x: Math.max(8, Math.min(x, window.innerWidth - 184)), y: Math.max(8, Math.min(y, window.innerHeight - 216)) });
  };
  const saveTitle = (id: string, rowKey: string) => {
    if (editingRef.current !== rowKey) return;
    editingRef.current = null;
    if (editTitle.trim()) props.handleUpdateSessionTitle(id, editTitle.trim());
    setEditingId(null);
  };
  const renderSession = (session: SessionSummary, projects: ProjectSummary[], showProject: boolean) => {
    const rowKey = `${showProject ? 'recent' : 'project'}:${session.id}`;
    const project = projects.find(item => item.id === session.projectId);
    const status = session.runStatus && ['running', 'waiting_approval', 'paused', 'failed'].includes(session.runStatus) ? session.runStatus : undefined;
    const date = new Date(session.updatedAt);
    const dateLabel = date.toDateString() === new Date().toDateString() ? t('sidebar.today') : `${date.getMonth() + 1}/${date.getDate()}`;
    return <div
    key={session.id} data-session-id={session.id} data-archived={Boolean(session.archivedAt)}
    className={`session-item ${session.id === props.activeSessionId ? 'active' : ''}`}
    role="button" tabIndex={props.disabled ? -1 : 0} aria-disabled={props.disabled}
    aria-current={session.id === props.activeSessionId ? 'page' : undefined} aria-haspopup="menu"
    onContextMenu={(event) => { event.preventDefault(); openMenu(session, rowKey, event.currentTarget, event.clientX, event.clientY); }}
    onKeyDown={(event) => {
      if (event.target !== event.currentTarget) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect();
        openMenu(session, rowKey, event.currentTarget, bounds.left + 16, bounds.bottom); return;
      }
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (!props.disabled) props.handleSelectSession(session.id); }
    }}
    onClick={() => { if (!props.disabled && !editingId) props.handleSelectSession(session.id); }}>
    {editingId === rowKey ? <input type="text" className="session-title-input" value={editTitle}
      aria-label={t('sidebar.rename')} autoFocus onChange={(event) => setEditTitle(event.target.value)}
      onBlur={() => saveTitle(session.id, rowKey)} onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') { event.preventDefault(); saveTitle(session.id, rowKey); }
        if (event.key === 'Escape') { event.preventDefault(); editingRef.current = null; setEditingId(null); }
      }}/>
      : <><FileText size={14} className="session-document" aria-hidden="true"/><div className="session-main">
          <div className="session-title-row">{session.pinnedAt && <Pin size={11} className="session-pin" aria-label={t('runtime.pinned')}/>}<span className={`session-title ${(session.activityVersion || 0) > (session.readVersion || 0) ? 'is-unread' : ''}`} title={visibleSessionTitle(session.title, t('sidebar.newChat'))}>{visibleSessionTitle(session.title, t('sidebar.newChat'))}</span>
            {!showProject && status && <small className="session-run-status" data-session-status={status}>{t(`chat.runStatus.${status === 'waiting_approval' ? 'waitingApproval' : status}`)}</small>}
            {showProject && <time className="session-updated" dateTime={date.toISOString()} title={date.toLocaleString()}>{dateLabel}</time>}</div>
          {showProject && (project || status) && <div className="session-subline">{project && <span className="session-project-name">{project.name}</span>}
            {status && <small className="session-run-status" data-session-status={status}>{t(`chat.runStatus.${status === 'waiting_approval' ? 'waitingApproval' : status}`)}</small>}
          </div>}
        </div>
        <div className="session-actions"><button type="button" className="icon-btn" disabled={props.disabled} aria-haspopup="menu"
          aria-label={`${t('sidebar.moreActions')} · ${visibleSessionTitle(session.title, t('sidebar.newChat'))}`} title={t('sidebar.moreActions')}
          onClick={event => { event.stopPropagation(); const bounds = event.currentTarget.getBoundingClientRect(); openMenu(session, rowKey, event.currentTarget, bounds.left, bounds.bottom + 4); }}><MoreHorizontal size={16}/></button></div></>}
  </div>;
  };
  return <div className="sidebar sidebar-shell session-browser">
    <div className="sidebar-header"><button type="button" disabled={props.disabled} className="new-chat-btn" onClick={props.handleCreateSession} title={`${t('sidebar.newChat')} · ${props.shortcutModifierLabel}+N`}><SquarePen size={16}/><span>{t('sidebar.newChat')}</span><kbd>{props.shortcutModifierLabel}N</kbd></button></div>
    <div className="sidebar-tools"><div className="sidebar-search"><IconSearch size={14}/><input ref={searchInputRef} type="text" className="sidebar-search-input"
      disabled={props.disabled} value={props.searchText} onChange={(event) => props.setSearchText(event.target.value)} placeholder={t('sidebar.searchPlaceholder')}
      title={`${t('sidebar.searchPlaceholder')} · ${props.shortcutModifierLabel}+K`} onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        if (props.searchText) { event.preventDefault(); props.setSearchText(''); } else event.currentTarget.blur();
      }}/>{props.searchText && <button type="button" className="icon-btn sidebar-search-clear" onClick={() => props.setSearchText('')} title={t('common.clear')}><IconX size={14}/></button>}</div>
      <label className="sidebar-filter-control" data-active={props.filter !== 'open' || undefined} title={`${t('workbench.taskFilter')} · ${t(`workbench.filter.${props.filter}`)}`}>
        <ListFilter size={16} aria-hidden="true"/>
        <Select className="task-filter" size="sm" variant="inline" aria-label={t('workbench.taskFilter')} value={props.filter} disabled={props.disabled} onChange={value=>props.setFilter(value as TaskFilter)} options={(['open','unread','archived','all'] as const).map(value=>({value,label:t(`workbench.filter.${value}`)}))}/>
      </label>
    </div>

    <div className="session-list">
      <ProjectNavigation {...props.projectNavigation} resultLabel={props.searchText.trim() ? t('sidebar.searchResults') : props.filter !== 'open' ? t(`workbench.filter.${props.filter}`) : undefined}
        renderSessions={(projectId, projects) => <ProjectSessionList key={projectId === undefined ? 'all' : projectId || 'unassigned'} agentId={props.projectNavigation.agentId} projectId={projectId} filter={props.filter} search={props.searchText} refresh={refresh(projectId)} activeSessionId={projectId === undefined || projectId === (props.projectNavigation.projectId ?? null) ? props.activeSessionId : null} initialLimit={projectId === undefined ? 50 : 5} renderSession={session => renderSession(session, projects, projectId === undefined)}/>}/>

    </div>
    {menu && menuRoot && createPortal(<div ref={menuRef} className="session-context-menu" role="menu" aria-label={visibleSessionTitle(menu.session.title, t('sidebar.newChat'))} style={{ left: menu.x, top: menu.y }} onKeyDown={(event) => {
      const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'));
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
      if (event.key === 'Tab') closeMenu();
    }}>
      <button type="button" role="menuitem" data-session-action="pin" onClick={() => { void window.kairo.invoke(C.chatPinSession, { sessionId: menu.session.id, pinned: !menu.session.pinnedAt }).then(() => setNavigationVersion(value => value + 1)).catch(reason => props.projectNavigation.onError(String(reason))); closeMenu(); }}><Pin size={15}/>{t(menu.session.pinnedAt ? 'runtime.unpin' : 'runtime.pin')}</button>
      <button type="button" role="menuitem" data-session-action="rename" onClick={() => { editingRef.current = menu.rowKey; setEditingId(menu.rowKey); setEditTitle(visibleSessionTitle(menu.session.title, '')); closeMenu(); }}><IconEdit size={15}/>{t('sidebar.rename')}</button>
      <button type="button" role="menuitem" data-session-action="fork" onClick={() => { setForkSessionId(menu.session.id); closeMenu(); }}><GitFork size={15}/>{t('runtime.fork')}</button>
      <button type="button" role="menuitem" data-session-action="archive" onClick={() => { props.handleArchiveTask(menu.session.id, !menu.session.archivedAt); closeMenu(); }}>{menu.session.archivedAt ? <ArchiveRestore size={15}/> : <Archive size={15}/>} {t(menu.session.archivedAt ? 'workbench.restoreTask' : 'workbench.archiveTask')}</button>
      <button type="button" role="menuitem" className="session-delete-action" data-session-action="delete" onClick={event => { props.handleDeleteSession(event, menu.session.id); closeMenu(); }}><IconTrash size={15}/>{t('sidebar.delete')}</button>
    </div>, menuRoot)}
    {forkSessionId && <ForkConversationDialog key={forkSessionId} sessionId={forkSessionId} onClose={() => setForkSessionId(undefined)} onCreated={id => { setNavigationVersion(value => value + 1); props.handleSelectSession(id); }}/> }
  </div>;
});
