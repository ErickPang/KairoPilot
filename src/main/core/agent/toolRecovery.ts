import type { ChatMessage } from '../llm/types';

/** Repair missing results without retrying operations with an uncertain outcome. */
export function recoverToolResults(history: ChatMessage[], started: ReadonlySet<string>, waitingCallId?: string, knownCalls: ReadonlySet<string> = new Set(), savedResults: ReadonlyMap<string, ChatMessage> = new Map()): ChatMessage[] {
  const recovered: ChatMessage[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    const results = new Set<string>();
    let end = index + 1;
    while (end < history.length && history[end].role === 'tool') {
      if (history[end].tool_call_id) results.add(history[end].tool_call_id!);
      end += 1;
    }
    const missing: ChatMessage[] = [];
    for (const call of message.tool_calls) {
      const id = typeof call.id === 'string' ? call.id : undefined;
      if (!id || id === waitingCallId || results.has(id)) continue;
      const saved = savedResults.get(id);
      if (saved) {
        missing.push({ ...saved });
        results.add(id);
        continue;
      }
      // Historical checkpoints without dispatch bookkeeping cannot prove a call never ran.
      const unknown = started.has(id) || !knownCalls.has(id);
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
    history.splice(end, 0, ...missing);
    recovered.push(...missing);
    const paired = history.slice(index + 1, end + missing.length);
    const byId = new Map(paired.map(result => [result.tool_call_id, result]));
    if (message.tool_calls.every(call => typeof call.id === 'string' && byId.has(call.id)) && paired.length === message.tool_calls.length) {
      history.splice(index + 1, paired.length, ...message.tool_calls.map(call => byId.get(call.id as string)!));
    }
    index = end + missing.length - 1;
  }
  return recovered;
}
