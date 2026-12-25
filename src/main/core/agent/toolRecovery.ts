import type { ChatMessage } from '../llm/types';

/** Already paired history needs neither step deserialization nor array rewrites. */
function pairedInOrder(history: readonly ChatMessage[], index: number, calls: NonNullable<ChatMessage['tool_calls']>) {
  for (let j = 0; j < calls.length; j++) {
    const result = history[index + 1 + j];
    if (!calls[j].id || result?.role !== 'tool' || result.tool_call_id !== calls[j].id) return false;
  }
  return true;
}

export function toolRepairCandidates(history: readonly ChatMessage[]) {
  let ids: Set<string> | undefined;
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    if (pairedInOrder(history, i, message.tool_calls)) {
      i += message.tool_calls.length;
      continue;
    }
    ids ??= new Set();
    for (const call of message.tool_calls) if (typeof call.id === 'string') ids.add(call.id);
  }
  return ids;
}

/** Repair missing results without retrying operations with an uncertain outcome. */
export function recoverToolResults(history: ChatMessage[], started: ReadonlySet<string>, waitingCallId?: string, knownCalls: ReadonlySet<string> = new Set(), savedResults: ReadonlyMap<string, ChatMessage> = new Map()): ChatMessage[] {
  const recovered: ChatMessage[] = [];
  const last = new Map<string, number>();
  const ambiguous = new Set<string>();
  for (let i = 0; i < history.length; i++) {
    const item = history[i];
    if (item.role !== 'assistant') continue;
    for (const {id} of item.tool_calls ?? []) {
      if (typeof id !== 'string') continue;
      if (last.has(id)) ambiguous.add(id);
      last.set(id, i);
    }
  }
  const repaired: ChatMessage[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    repaired.push(message);
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    if (pairedInOrder(history, index, message.tool_calls)) continue;
    const results = new Set<string>();
    let end = index + 1;
    while (end < history.length && history[end].role === 'tool') {
      if (history[end].tool_call_id) results.add(history[end].tool_call_id!);
      end += 1;
    }
    const missing: ChatMessage[] = [];
    for (const call of message.tool_calls) {
      const id = typeof call.id === 'string' ? call.id : undefined;
      if (!id || (id === waitingCallId && last.get(id) === index) || results.has(id)) continue;
      // A legacy checkpoint with repeated IDs cannot bind step evidence to one occurrence.
      const saved = ambiguous.has(id) ? undefined : savedResults.get(id);
      if (saved) {
        missing.push({ ...saved });
        results.add(id);
        continue;
      }
      // Historical checkpoints without dispatch bookkeeping cannot prove a call never ran.
      const unknown = ambiguous.has(id) || started.has(id) || !knownCalls.has(id);
      const fn = call.function as { name?: string } | undefined;
      missing.push({
        role: 'tool', name: fn?.name, tool_call_id: id, timestamp: Date.now(),
        content: JSON.stringify({
          error: unknown ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED',
          message: unknown
            ? 'Execution started but no result was saved. Retry only read-only or idempotent operations; verify external state or ask the user before repeating possible side effects.'
            : 'This tool call was not dispatched. Retry it only if still needed.',
          sideEffectsMayExist: unknown
        })
      });
      results.add(id);
    }
    for (const result of missing) recovered.push(result);
    const paired = history.slice(index + 1, end).concat(missing);
    const byId = new Map(paired.map(result => [result.tool_call_id, result]));
    const ids = new Set(message.tool_calls.map(call => call.id));
    if (ids.size === message.tool_calls.length && paired.length === ids.size
      && message.tool_calls.every(call => typeof call.id === 'string' && byId.has(call.id))) {
      for (const call of message.tool_calls) repaired.push(byId.get(call.id as string)!);
    } else {
      for (const result of paired) repaired.push(result);
    }
    index = end - 1;
  }
  for (let i = 0; i < repaired.length; i++) history[i] = repaired[i];
  return recovered;
}
