import { useEffect, useState } from 'react';
import { useAdaptiveResource } from '../hooks/useAdaptiveResource';
import { useTranslation } from '../hooks/useTranslation';
import { KAIRO_INVOKE as C } from '../../shared/ipc';
import type { BackgroundJobOutput, BackgroundJobSnapshot } from '../../shared/contracts';

export function BackgroundJobsPanel({ sessionId, active }: { sessionId: string; active: boolean }) {
  const { t } = useTranslation();
  const jobs = useAdaptiveResource<BackgroundJobSnapshot[]>(sessionId, () => window.kairo.invoke(C.backgroundJobsList, sessionId), items => active || items.some(job => job.status === 'running'));
  const refreshJobs = jobs.refresh;
  useEffect(() => { refreshJobs(); }, [active, refreshJobs]);
  const [output, setOutput] = useState<BackgroundJobOutput>();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const act = async (jobId: string, stop = false) => {
    setBusy(jobId); setError('');
    try { if (stop) await window.kairo.invoke(C.backgroundJobStop, { sessionId, jobId }); setOutput(await window.kairo.invoke(C.backgroundJobOutput, { sessionId, jobId })); jobs.refresh(); }
    catch (reason) { setError(String(reason)); } finally { setBusy(''); }
  };
  if (!jobs.data?.length && !jobs.error) return null;
  return <details className="background-jobs-panel" data-background-jobs><summary>{t('runtime.jobs')} · {jobs.data?.length || 0}</summary>
    {jobs.data?.map(job => <div className="background-job-row" data-job-id={job.id} data-job-status={job.status} key={job.id}><span>{job.label} · {t(`runtime.job.${job.status}`)}</span>
      <button type="button" disabled={Boolean(busy)} onClick={() => void act(job.id)}>{t('runtime.jobOutput')}</button>
      {(job.status === 'running' || job.terminationFailed) && <button type="button" disabled={Boolean(busy)} onClick={() => void act(job.id, true)}>{t('runtime.stopJob')}</button>}
    </div>)}
    {output && <div className="background-job-output">{output.truncated && <small>{t('runtime.outputTruncated')}</small>}<pre>{output.stdout}{output.stderr ? `\n${output.stderr}` : ''}</pre>{output.job.error && <p role="status">{output.job.error}</p>}{output.job.exitCode !== undefined && <small>Exit code: {output.job.exitCode}</small>}</div>}
    {(error || jobs.error) && <p className="workbench-error" role="alert">{error || jobs.error}</p>}
  </details>;
}
