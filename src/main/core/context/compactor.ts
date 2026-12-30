import type {ChatMessage} from '../llm/types';
import { structuredHistoryMemory } from './historyMemory';

function compactContent(value: string, maxLen: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

export function buildCompactedHistorySummary(messages: ChatMessage[], maxChars: number) {
  return structuredHistoryMemory(messages, maxChars);
}

export function buildSelectedToolResults(messages: ChatMessage[], maxChars: number) {
  if (messages.length === 0 || maxChars <= 0) return '';

  const toolMessages = messages.filter((message) => message.role === 'tool');
  if (toolMessages.length === 0) return '';

  const lines: string[] = [];
  let remainingChars = maxChars;

  for (let index = toolMessages.length - 1; index >= 0; index -= 1) {
    const message = toolMessages[index];
    const line = `- ${message.name || 'tool'}: ${compactContent(message.content || '', 320)}`;
    if (line.length > remainingChars) break;
    lines.unshift(line);
    remainingChars -= line.length + 1;
    if (lines.length >= 4) break;
  }

  return lines.join('\n');
}
