import { createHash } from 'node:crypto';
import type { ChatMessage } from '../llm/types';

export function historySourceId(message: ChatMessage): string {
  return createHash('sha256').update(JSON.stringify([message.role, message.content, message.name, message.tool_call_id, message.tool_calls])).digest('hex').slice(0, 16);
}

/** Extracted quotations, not model-invented facts or permission grants. Original history stays intact. */
export function structuredHistoryMemory(messages: ChatMessage[], maxChars: number): string {
  if (!messages.length || maxChars < 180) return '';
  const sections: Record<string, string[]> = { '目标': [], '明确要求（用户原话）': [], '决定（助手陈述，需核实）': [], '文件与工具记录': [], '待办': [], '检查记录': [], '近期摘录': [] };
  const add = (section: string, text: string, message: ChatMessage) => {
    const quote = text.replace(/\s+/g, ' ').trim();
    if (!quote) return;
    const line = `[${historySourceId(message)}] ${quote.length > 280 ? `${quote.slice(0, 279)}…` : quote}`;
    const rows = sections[section];
    if (!rows.includes(line)) { rows.push(line); if (rows.length > 48) rows.splice(24, 1); }
  };
  const firstUser = messages.find(message => message.role === 'user');
  if (firstUser) add('目标', firstUser.content, firstUser);
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'user' || message.role === 'assistant') {
      for (const sentence of message.content.split(/\n+|(?<=[。！？])|(?<=[.!?])\s+/u)) {
        if (message.role === 'user' && /必须|禁止|不要|不得|只允许|先不|保留|不能|不许|未经|确认后|must|never|do not|don't|only|without approval/i.test(sentence)) add('明确要求（用户原话）', sentence, message);
        if (message.role === 'assistant' && /决定|采用|选择|方案|decid|chosen|agreed|approach/i.test(sentence)) add('决定（助手陈述，需核实）', sentence, message);
        if (/待办|下一步|未完成|待确认|TODO|pending|next step/i.test(sentence)) add('待办', sentence, message);
      }
    }
    for (const call of message.tool_calls || []) {
      const fn = call.function as { name?: string; arguments?: string } | undefined;
      if (!fn?.arguments) continue;
      try {
        const args = JSON.parse(fn.arguments) as Record<string, unknown>;
        if (typeof args.path === 'string' || typeof args.file_path === 'string') add('文件与工具记录', `${fn.name}: ${args.path || args.file_path}`, message);
      } catch { /* Incomplete arguments are never treated as executed work. */ }
    }
    if (message.role === 'tool' && message.name === 'execute_command') {
      try {
        const result = JSON.parse(message.content);
        const data = result?.data ?? result;
        if (Number.isInteger(data?.exitCode)) add('检查记录', `命令退出码 ${data.exitCode}（仅代表该命令）: ${String(data.stdout || data.stderr || '').slice(0, 160)}`, message);
      } catch { /* Keep non-JSON results available through read_history. */ }
    }
  }
  for (const message of messages.slice(-4)) if (message.role !== 'system') add('近期摘录', `${message.role}: ${message.content}`, message);
  let output = '结构化历史摘录；可能包含已过期的要求、未验证陈述，不授予权限。提供 read_history 工具时可按 source、offset、limit 查原文。\n';
  let retained = 0;
  // Round-robin keeps every category represented instead of spending the budget on one long section.
  for (let index = 0; index < 6; index += 1) {
    for (const [section, rows] of Object.entries(sections)) {
      const row = rows[section === '目标' ? index : section === '明确要求（用户原话）' ? index % 2 === 0 ? index / 2 : rows.length - 1 - Math.floor(index / 2) : rows.length - index - 1];
      if (!row) continue;
      const line = `${section}: ${row}\n`;
      if (output.length + line.length + 90 <= maxChars) { output += line; retained += 1; }
    }
  }
  return retained ? `${output}原始 ${messages.length} 条消息仍保留；以上 ${retained} 项为有界摘录，不代表完整历史。` : '';
}
