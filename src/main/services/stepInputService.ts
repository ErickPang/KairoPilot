import { getDb, getRunById, updateSessionMessages } from '../store/chat';
import { setConversationSteering } from '../store/conversation';
import { queuedMessages, updateQueueMessage } from '../store/taskQueue';
import { queueBasis } from './taskQueueService';
import type { ChatMessage } from '../core/llm/types';
import type { StepInputSource } from '../core/agent/runtime';

export function stepInputSource(sessionId: string, runId: () => string | null, history: () => ChatMessage[]): StepInputSource {
  const pending = () => queuedMessages(sessionId).filter(item => item.status === 'queued' && item.delivery === 'next_step' && item.targetRunId === runId());
  return {
    hasPending: () => pending().length > 0,
    consume: (accept, persist) => getDb().transaction(() => {
      const id = runId();
      const run = id ? getRunById(id) : null;
      if (!run || run.sessionId !== sessionId || run.status !== 'running' || run.executionContext?.planId) return [];
      const accepted: Array<{ id: string; content: string }> = [];
      for (const item of pending()) {
        if (queueBasis(sessionId, item.data) !== item.basis) {
          updateQueueMessage(item, { status: 'blocked', error: 'Task context changed. Review and continue this input explicitly.' });
          continue;
        }
        const message = { id: item.id, content: item.data.input };
        accept(message);
        setConversationSteering(id!, item.id, item.data.input);
        updateQueueMessage(item, { status: 'sent', runId: id! });
        accepted.push(message);
      }
      if (accepted.length) { persist(); updateSessionMessages(sessionId, history()); }
      return accepted;
    })()
  };
}
