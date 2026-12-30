import {ProjectMemoryPanel} from './ProjectMemoryPanel';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, Folder, FolderOpen, FolderPlus, MessageSquarePlus, MoreHorizontal, Plus } from 'lucide-react';
import { KAIRO_INVOKE } from '../../shared/ipc';
import type { ProjectSummary } from '../../shared/contracts';
import { useTranslation } from '../hooks/useTranslation';
import { useWorkbenchPreference } from '../hooks/useWorkbenchViewState';
import { WorkbenchDialog } from './WorkbenchDialog';

type Mode = 'create' | 'rename' | 'continue' | 'delete' | 'rules';
export interface ProjectNavigationProps {
  onActiveProjectChange?: (name: string) => void;
  agentId: string | null; projectId?: string; disabled: boolean;
  onDeleted: (sessionIds: string[]) => Promise<void>; onSelect: (id?: string) => Promise<void>; onCreateSession: (id?: string) => Promise<void>;
  onError: (message: string) => void; onBusyChange: (value: boolean) => void;
}
export function ProjectNavigation({ agentId, projectId, onActiveProjectChange, disabled, onDeleted, onSelect, onCreateSession, onError, onBusyChange, renderSessions, resultLabel }: ProjectNavigationProps & {
  renderSessions: (id: string | null | undefined, projects: ProjectSummary[]) => ReactNode;
  resultLabel?: string;
}) {
  const { t } = useTranslation();
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [hasLoadedProjects, setHasLoadedProjects] = useState(false);
  const [expanded, setExpanded] = useWorkbenchPreference<Record<string, boolean>>(`kairo.workbench.projects.${agentId}`, {}, (value): value is Record<string, boolean> => Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'boolean')));
  const [isRecentOpen, setIsRecentOpen] = useWorkbenchPreference<boolean>('kairo.workbench.recentExpanded', false, (value): value is boolean => typeof value === 'boolean');
  const [dialog, setDialog] = useState<{ mode: Mode; project?: ProjectSummary } | null>(null);
  const [menu, setMenu] = useState<{ project: ProjectSummary; anchor: HTMLElement; x: number; y: number } | null>(null);
  const [isPending, setIsPending] = useState(false);
  const pending = useRef(false);
  const dialogTrigger = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const owner = useRef(agentId); owner.current = agentId;
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [rules, setRules] = useState('');
  const [memoryProject,setMemoryProject]=useState<string|null>(null);
  const [memory, setMemory] = useState('');
  const [deleteCount, setDeleteCount] = useState<number | null>(null);
  const [error, setError] = useState('');
  const root = document.querySelector('.workbench-app');
  useEffect(() => {
    let current = true;
    if (agentId) void window.kairo.invoke(KAIRO_INVOKE.projectList).then(items => { if (current) { setProjects(items); setHasLoadedProjects(true); } }).catch(reason => { if (current) onError(String(reason)); });
    return () => { current = false; };
  }, [agentId, onError]);
  useEffect(() => { if (hasLoadedProjects && !projects.some(project => project.authorized)) setIsRecentOpen(true); }, [hasLoadedProjects, projects, setIsRecentOpen]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const dismiss = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setMenu(null); menu.anchor.focus({ preventScroll: true }); } };
    const close = () => setMenu(null);
    document.addEventListener('pointerdown', dismiss); document.addEventListener('keydown', onKey);
    document.addEventListener('wheel', close, { capture: true, passive: true }); window.addEventListener('resize', close);
    return () => { document.removeEventListener('pointerdown', dismiss); document.removeEventListener('keydown', onKey); document.removeEventListener('wheel', close, true); window.removeEventListener('resize', close); };
  }, [menu]);
  useEffect(() => {
    if (dialog?.mode !== 'delete' || !dialog.project) return;
    let current = true;
    void window.kairo.invoke(KAIRO_INVOKE.chatQuerySessions, { projectId: dialog.project.id, filter: 'all', limit: 1 })
      .then(page => { if (current) setDeleteCount(page.total); })
      .catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [dialog]);
  const openDialog = (mode: Mode, project?: ProjectSummary) => { dialogTrigger.current = menu?.anchor || document.activeElement as HTMLElement; setMenu(null); setDeleteCount(null); setDialog({ mode, project }); setName(project?.name || ''); setRules(project?.rules || ''); setMemory(project?.memory || ''); setRootPath(''); setError(''); };
  const perform = async (operation: () => Promise<void>) => {
    if (pending.current || disabled || !agentId) return;
    const operationOwner = agentId;
    pending.current = true; setIsPending(true); onBusyChange(true); setError('');
    try {
      await operation();
      const items = await window.kairo.invoke(KAIRO_INVOKE.projectList);
      if (owner.current === operationOwner) setProjects(items);
    } catch (reason) {
      if (owner.current === operationOwner) { if (dialog) setError(String(reason)); else onError(String(reason)); }
    } finally { pending.current = false; setIsPending(false); onBusyChange(false); }
  };
  const toggle = (id: string) => setExpanded(current => ({ ...current, [id]: !current[id] }));
  const submit = () => void perform(async () => {
    if (!dialog) return;
    const { mode, project } = dialog;
    if (mode === 'rules' && project) await window.kairo.invoke(KAIRO_INVOKE.projectUpdateRules,{projectId:project.id,rules,memory});
    else if (mode === 'rename' && project) await window.kairo.invoke(KAIRO_INVOKE.projectRename, { projectId: project.id, name });
    else if (mode === 'delete' && project) {
      const result = await window.kairo.invoke(KAIRO_INVOKE.projectDelete, project.id);
      setProjects(current => current.filter(item => item.id !== project.id));
      setDialog(null);
      setExpanded(current => {
        const updated = { ...current };
        delete updated[project.id];
        return updated;
      });
      await onDeleted(result.sessionIds);
      if (!result.uploadsCleaned) onError(t('workbench.projectUploadCleanupPending'));
    } else {
      const created = mode === 'continue' && project
        ? await window.kairo.invoke(KAIRO_INVOKE.projectContinue, { projectId: project.id, name, rootPath })
        : await window.kairo.invoke(KAIRO_INVOKE.projectCreate, { name, rootPath });
      if (mode === 'continue') await onSelect(created.id);
      else {
        setExpanded(current => ({ ...current, [created.id]: true }));
      }
    }
    setDialog(null);
  });
  const actionLabel = dialog ? t(dialog.mode === 'rules' ? 'workbench.projectRules' : dialog.mode === 'rename' ? 'workbench.renameProject' : dialog.mode === 'continue' ? 'workbench.continueProject' : dialog.mode === 'delete' ? 'workbench.deleteProject' : 'workbench.addProject') : '';
  const activeName = projects.find(project => project.id === projectId)?.name ?? '';
  useEffect(() => { onActiveProjectChange?.(activeName); }, [activeName, onActiveProjectChange]);
  const authorizedProjects = projects.filter(project => project.authorized);
  const canSubmit = dialog?.mode === 'delete' ? deleteCount !== null : dialog?.mode === 'rules' || Boolean(name.trim() && (dialog?.mode === 'rename' || rootPath));
  return <>
    {resultLabel ? <section className="session-search-results" aria-label={resultLabel}>
      <div className="project-section-heading"><span>{resultLabel}</span></div>
      {renderSessions(undefined, projects)}
    </section> : <>
    <div className="project-section-heading">
      <span>{t('workbench.project')}</span>
      <button type="button" className="workbench-icon-button" data-project-action="add" aria-label={t('workbench.addProject')} title={t('workbench.addProject')} disabled={disabled || !agentId} onClick={() => openDialog('create')}><Plus size={16}/></button>
    </div>
    <section className="workbench-project-tree" aria-label={t('workbench.project')}>
      {authorizedProjects.map(project => <div className={`project-node ${project.id === projectId ? 'is-active' : ''}`} key={project.id} data-project-id={project.id} data-bound={Boolean(project.authorized)}>
        <div className="project-node-row">
          <button type="button" className="project-node-toggle" title={project.rootPath} aria-expanded={Boolean(expanded[project.id])} onClick={() => toggle(project.id)}>{expanded[project.id] ? <FolderOpen size={17}/> : <Folder size={17}/>}<span>{project.name}</span></button>
          <div className="project-node-actions"><button type="button" className="workbench-icon-button" data-project-action="manage" aria-label={`${t('workbench.manageProject')} · ${project.name}`} disabled={disabled} aria-haspopup="menu" onClick={event => { const bounds = event.currentTarget.getBoundingClientRect(); setMenu({ project, anchor: event.currentTarget, x: Math.max(8, Math.min(bounds.left, window.innerWidth - 208)), y: Math.max(8, Math.min(bounds.bottom + 4, window.innerHeight - 256)) }); }}><MoreHorizontal size={16}/></button>
          {project.authorized && <button type="button" className="workbench-icon-button" data-project-action="new-task" aria-label={`${t('sidebar.newChat')} · ${project.name}`} disabled={disabled} onClick={() => { setExpanded(current => ({ ...current, [project.id]: true })); void onCreateSession(project.id); }}><MessageSquarePlus size={16}/></button>}</div>
        </div>
        {expanded[project.id] && renderSessions(project.id, projects)}
      </div>)}
      {hasLoadedProjects && authorizedProjects.length === 0 && <p className="project-list-notice">{t('workbench.noProjects')}</p>}
    </section>
    <section className="recent-sessions">
      <button type="button" className="recent-sessions-toggle" data-recent-toggle aria-expanded={isRecentOpen} onClick={() => setIsRecentOpen(value => !value)}><span>{t('sidebar.recentConversations')}</span><ChevronRight size={14} className={isRecentOpen ? 'is-open' : ''}/></button>
      {isRecentOpen && renderSessions(undefined, projects)}
    </section>
    </>}
    {menu && root && createPortal(<div ref={menuRef} className="session-context-menu project-context-menu" role="menu" aria-label={t('workbench.manageProject')} style={{ left: menu.x, top: menu.y }} onKeyDown={event => { const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')); const index = items.indexOf(document.activeElement as HTMLButtonElement); if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); } if (event.key === 'Tab') setMenu(null); }}>
      <button type="button" role="menuitem" data-project-action="move-up" disabled={disabled || projects[0]?.id===menu.project.id} onClick={() => { const projectId=menu.project.id;setMenu(null);void perform(async()=>{await window.kairo.invoke(KAIRO_INVOKE.projectMove,{projectId,direction:'up'});}); }}>{t('runtime.projectUp')}</button>
      <button type="button" role="menuitem" data-project-action="move-down" disabled={disabled || projects[projects.length-1]?.id===menu.project.id} onClick={() => { const projectId=menu.project.id;setMenu(null);void perform(async()=>{await window.kairo.invoke(KAIRO_INVOKE.projectMove,{projectId,direction:'down'});}); }}>{t('runtime.projectDown')}</button>
      <button type="button" role="menuitem" data-project-action="memory" disabled={!menu.project.authorized} onClick={()=>{setMemoryProject(menu.project.id);setMenu(null);}}>{t('intelligence.projectMemory')}</button>
      <button type="button" role="menuitem" data-project-action="rules" disabled={!menu.project.authorized || disabled} onClick={() => openDialog('rules',menu.project)}>{t('workbench.projectRules')}</button>
      <button type="button" role="menuitem" data-project-action="rename" disabled={!menu.project.authorized || disabled} onClick={() => openDialog('rename', menu.project)}>{t('workbench.renameProject')}</button>
      <button type="button" role="menuitem" data-project-action="continue" disabled={!menu.project.authorized || disabled} onClick={() => openDialog('continue', menu.project)}>{t('workbench.continueProject')}</button>
      <button type="button" role="menuitem" data-project-action="delete" disabled={disabled} onClick={() => openDialog('delete', menu.project)}>{t('workbench.deleteProject')}</button>
    </div>, root)}
    {memoryProject&&<WorkbenchDialog kind="project-memory" title={`${t('intelligence.projectMemory')} · ${projects.find(item=>item.id===memoryProject)?.name || ''}`} onClose={()=>setMemoryProject(null)}><ProjectMemoryPanel key={memoryProject} projectId={memoryProject}/></WorkbenchDialog>}
    {dialog && <WorkbenchDialog kind={`project-${dialog.mode}`} className="project-dialog" returnFocus={dialogTrigger.current} title={actionLabel} busy={isPending} onClose={() => setDialog(null)} actions={<><button type="button" className="btn btn-secondary" disabled={isPending} onClick={() => setDialog(null)}>{t('common.cancel')}</button><button type="submit" form="workbench-project-form" className="btn btn-primary" disabled={isPending || !canSubmit}>{isPending ? t('common.loading') : actionLabel}</button></>}>
      <form id="workbench-project-form" className="workbench-project-form" data-project-mode={dialog.mode} onSubmit={event => { event.preventDefault(); if (canSubmit) submit(); }}>
        {dialog.mode === 'rules' ? <><label>AGENTS.md <small>{dialog.project?.instructionPath}</small><textarea data-autofocus value={rules} maxLength={100000} onChange={event=>setRules(event.target.value)}/></label><label>{t('workbench.projectMemory')}<textarea value={memory} maxLength={100000} onChange={event=>setMemory(event.target.value)}/></label></> : dialog.mode === 'delete' ? <p>{deleteCount === null ? t('common.loading') : t('workbench.deleteProjectNotice', { name: dialog.project?.name || '', count: deleteCount })}</p> : <>
          <label>{t('workbench.projectName')}<input data-autofocus aria-label={t('workbench.projectName')} placeholder={t('workbench.projectName')} value={name} maxLength={100} required disabled={isPending} onChange={event => setName(event.target.value)}/></label>
          {dialog.mode !== 'rename' && <label>{t('workbench.sourceDirectory')}<button type="button" className="project-directory-select" disabled={isPending} title={rootPath} onClick={() => { const selectionOwner = agentId; void window.kairo.invoke(KAIRO_INVOKE.systemSelectDirectory).then(directory => { if (directory && owner.current === selectionOwner) { setRootPath(directory); if (!name) setName(directory.split(/[/\\]/).filter(Boolean).pop() || 'Project'); } }).catch(reason => setError(String(reason))); }}><FolderPlus size={24}/><span>{rootPath || t('workbench.chooseProjectDirectory')}</span><small>{t('workbench.localDevice')}</small></button></label>}
          <p>{t(dialog.mode === 'continue' ? 'workbench.continueProjectNotice' : dialog.mode === 'rename' ? 'workbench.renameProjectNotice' : 'workbench.projectPermissionsNote')}</p>
        </>}
      </form>
      {error && <p className="project-form-error" role="alert">{error}</p>}
    </WorkbenchDialog>}
  </>;
}
