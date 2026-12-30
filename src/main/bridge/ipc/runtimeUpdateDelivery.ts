import type { WebContents } from 'electron';
import type { RuntimeUpdateEvent } from '../../../shared/contracts';
import { KAIRO_EVENT } from '../../../shared/ipc';

type Delta = Extract<RuntimeUpdateEvent, {type:'assistant-delta'}>;
type Sender = Pick<WebContents, 'send' | 'isDestroyed'>;
interface WindowState {
  runId: string;
  stepId: string;
  sessionId?: string;
  agentId?: string;
  timer: ReturnType<typeof setTimeout>;
  pending?: Delta;
}

// Different callbacks can forward to the same window (e.g. a failure after streaming).
const windows = new WeakMap<Sender, WindowState>();
const DELTA_WINDOW_MS = 32;

function flush(sender: Sender, state: WindowState) {
  clearTimeout(state.timer);
  windows.delete(sender);
  if (state.pending && !sender.isDestroyed()) sender.send(KAIRO_EVENT.agentUpdate, state.pending);
}

/** Called only after persistence. Keep the first chunk immediate and preserve event boundaries. */
export function deliverRuntimeUpdate(sender: Sender, update: RuntimeUpdateEvent) {
  const state = windows.get(sender);
  if (sender.isDestroyed()) {
    if (state) flush(sender, state);
    return;
  }
  if (update.type !== 'assistant-delta' || !update.stepId) {
    if (state) flush(sender, state);
    sender.send(KAIRO_EVENT.agentUpdate, update);
    return;
  }
  if (state && state.runId === update.runId && state.stepId === update.stepId &&
      state.sessionId === update.sessionId && state.agentId === update.agentId) {
    state.pending = state.pending ? { ...update, delta: state.pending.delta + update.delta } : update;
    return;
  }
  if (state) flush(sender, state);
  const next: WindowState = {
    runId: update.runId, stepId: update.stepId, sessionId: update.sessionId, agentId: update.agentId,
    timer: setTimeout(() => flush(sender, next), DELTA_WINDOW_MS)
  };
  windows.set(sender, next);
  sender.send(KAIRO_EVENT.agentUpdate, update);
}
