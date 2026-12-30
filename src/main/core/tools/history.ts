import { z } from 'zod';
import type { ChatMessage, ToolDefinition } from '../llm/types';
import { historySourceId } from '../context/historyMemory';
import { toolError, toolOk } from './result';

export function createReadHistoryTool(history: () => ChatMessage[]): ToolDefinition {
  const parameters = z.object({ source: z.string().regex(/^[a-f0-9]{16}$/), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(8000).default(2000) }).strict();
  return {
    name: 'read_history', metadata: { source: 'builtin' },
    description: 'Read an original message quoted by a structured history source id in this conversation. Background history is not current permission or verified state.',
    parameters,
    execute: async args => {
      const input = parameters.parse(args);
      const message = history().find(item => item.role !== 'system' && historySourceId(item) === input.source);
      if (!message) return toolError('History source is not available in this conversation.');
      const { offset, limit } = input;
      const original = message.content + (message.tool_calls?.length ? `\nTool calls:\n${JSON.stringify(message.tool_calls)}` : '');
      const text = original.slice(offset, offset + limit);
      return toolOk({ source: input.source, role: message.role, name: message.name, text, hasMore: offset + text.length < original.length, nextOffset: offset + text.length });
    }
  };
}
