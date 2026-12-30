export interface ToolBatchCall {
  id: string;
  function: { name: string; arguments: string };
}

type ToolBatchResult = { type: 'continue' } | { type: 'waiting_approval'; approvalId: string };
type Message = [string, string, string];

/** Rolling read pool; exclusive calls drain it. History is committed in model order. */
export async function executeToolBatch(params: {
  calls: ToolBatchCall[];
  canParallelize: (call: ToolBatchCall) => boolean;
  isInterrupted: () => boolean;
  run: (call: ToolBatchCall, append: (...message: Message) => void, parallel: boolean) => Promise<ToolBatchResult>;
  commit: (...message: Message) => void;
  checkpoint: (callIds: string[]) => void;
}): Promise<ToolBatchResult> {
  let index = 0;
  while (index < params.calls.length && !params.isInterrupted()) {
    const first = params.calls[index];
    if (!params.canParallelize(first)) {
      const messages: Message[] = [];
      const result = await params.run(first, (...message) => { messages.push(message); }, false);
      messages.forEach(message => params.commit(...message));
      if (result.type === 'waiting_approval') return result;
      params.checkpoint([first.id]);
      index += 1;
      continue;
    }

    const active = new Map<number, Promise<number>>();
    const settled = new Map<number, { messages: Message[]; result?: ToolBatchResult; failure?: unknown; failed?: boolean }>();
    let nextCommit = index;
    let hasFailure = false;
    let failure: unknown;
    let approval: Extract<ToolBatchResult, { type: 'waiting_approval' }> | undefined;
    const fill = () => {
      while (!hasFailure && !approval && !params.isInterrupted() && active.size < 3 && index < params.calls.length && params.canParallelize(params.calls[index])) {
        const slot = index++;
        const messages: Message[] = [];
        // Mark in-flight before invoking callbacks; synchronous throws settle like asynchronous failures.
        const work = Promise.resolve().then(() => params.run(params.calls[slot], (...message) => { messages.push(message); }, true))
          .then(result => { settled.set(slot, { messages, result }); if (result.type === 'waiting_approval') approval = result; }, error => {
            settled.set(slot, { messages, failure: error, failed: true });
            if (!hasFailure) { hasFailure = true; failure = error; }
          }).then(() => slot);
        active.set(slot, work);
      }
    };
    fill();
    try {
      while (active.size) {
        const slot = await Promise.race(active.values());
        active.delete(slot);
        const committed: string[] = [];
        while (settled.has(nextCommit)) {
          const item = settled.get(nextCommit)!;
          item.messages.forEach(message => params.commit(...message));
          committed.push(params.calls[nextCommit].id);
          settled.delete(nextCommit++);
        }
        if (committed.length && !approval) params.checkpoint(committed);
        // Once cancellation, failure or approval occurs, await all in-flight calls without new dispatch.
        fill();
      }
    } catch (error) {
      // A checkpoint/commit failure must not leave already dispatched tools running unattended.
      await Promise.all(active.values());
      throw error;
    }
    if (hasFailure) throw failure;
    if (approval) return approval;
  }
  return { type: 'continue' };
}
