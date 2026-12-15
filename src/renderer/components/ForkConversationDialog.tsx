import { useEffect, useState } from 'react';
import { Select } from './Select';
import { WorkbenchDialog } from './WorkbenchDialog';
import { KAIRO_INVOKE as C } from '../../shared/ipc';
import type { ConversationNavigationPage } from '../../shared/contracts';
import { useTranslation } from '../hooks/useTranslation';

export function ForkConversationDialog({ sessionId, onClose, onCreated }: { sessionId: string; onClose: () => void; onCreated: (id: string) => void }) {
  const { t } = useTranslation();
  const [page, setPage] = useState<ConversationNavigationPage>();
  const [runId, setRunId] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  useEffect(() => { let current = true; void window.kairo.invoke(C.chatConversationNavigation, { sessionId }).then(value => { if (current) { setPage(value); setRunId([...value.entries].reverse().find(entry => entry.status === 'completed')?.runId || ''); } }).catch(reason => { if (current) setError(String(reason)); }); return () => { current = false; }; }, [sessionId]);
  const more = async () => { if (!page?.before || busy) return; setBusy(true); try { const older = await window.kairo.invoke(C.chatConversationNavigation, { sessionId, before: page.before }); setPage({ ...older, entries: [...older.entries, ...page.entries] }); } catch (reason) { setError(String(reason)); } finally { setBusy(false); } };
  const fork = async () => { setBusy(true); setError(''); try { const child = await window.kairo.invoke(C.chatForkSession, { sessionId, throughRunId: runId }); onCreated(child.id); onClose(); } catch (reason) { setError(String(reason)); } finally { setBusy(false); } };
  return <WorkbenchDialog kind="fork-conversation" title={t('runtime.fork')} busy={busy} onClose={onClose} actions={<><button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>{t('common.cancel')}</button><button className="btn btn-primary" type="button" data-confirm-fork disabled={busy || !runId} onClick={() => void fork()}>{t('runtime.fork')}</button></>}>
    <p>{t('runtime.forkHelp')}</p>
    <Select aria-label={t('runtime.forkRound')} value={runId} onChange={setRunId} options={[...(page?.entries || [])].reverse().filter(entry => entry.status === 'completed').map(entry => ({ value: entry.runId, label: entry.question || entry.runId }))}/>
    {page && !page.entries.some(entry => entry.status === 'completed') && <p>{t('runtime.noCompletedRound')}</p>}
    {page?.before && <button type="button" disabled={busy} onClick={() => void more()}>{t('sidebar.loadMore')}</button>}
    {error && <p role="alert" className="workbench-error">{error}</p>}
  </WorkbenchDialog>;
}
