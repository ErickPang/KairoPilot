import { ITERATION_LIMIT_REACHED } from '../../shared/runLimits';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import type { ConversationRun } from '../../shared/contracts';
import { useTranslation } from '../hooks/useTranslation';
import { runElapsedSeconds } from './runProgressPresentation';

const processChevron = <ChevronRight size={14} aria-hidden="true" />;

export function ConversationProcess({ run, live, now, children }: {
  run?: ConversationRun; live: boolean; now?: number; children?: ReactNode;
}) {
  const { t } = useTranslation();
  const status = run?.status;
  const defaultOpen = live || status === 'failed' || status === 'paused';
  const [open, setOpen] = useState(defaultOpen);
  // Approval round trips preserve the user's choice. Terminal transitions apply defaults.
  useEffect(() => { setOpen(defaultOpen); }, [run?.id, defaultOpen]);
  // Tick only the live process, keeping its children and the rest of the page stable.
  const [clock, setClock] = useState(Date.now);
  useEffect(() => {
    if (!live || now !== undefined) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [run?.id, live, now]);
  const elapsed = run ? runElapsedSeconds(run, now ?? clock) : 0;
  const duration = elapsed >= 60 ? t('progress.minutesSeconds', { minutes: Math.floor(elapsed / 60), seconds: elapsed % 60 }) : t('progress.seconds', { seconds: elapsed });
  const pausedLabel = run?.error === ITERATION_LIMIT_REACHED ? 'progress.iterationLimitDuration' : 'progress.pausedDuration';
  const key = status === 'cancelled' ? 'progress.cancelled' : status === 'failed' ? 'progress.failed' : status === 'paused' ? pausedLabel : live ? 'progress.working' : 'progress.elapsed';
  return <details className="conversation-run" data-process-run={run?.id} open={open} onToggle={event => {
    if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
  }}>
    <summary className="conversation-run-summary" data-run-summary={status}>
      <span>{run ? t(key, { duration }) : t('progress.history')}</span>{!live && processChevron}
    </summary>
    {open && children}
  </details>;
}
