import { describe, expect, it } from 'vitest';
import { historySourceId, structuredHistoryMemory } from './historyMemory';
import { createReadHistoryTool } from '../tools/history';
import type { ChatMessage } from '../llm/types';
describe('bounded structured history quotations', () => {
  it('retains an early user constraint beyond the last twelve messages without promoting assistant claims', async () => {
    const messages: ChatMessage[] = [{ role: 'user', content: '整理报告。必须保留客户原话，不要修改源文件。' }, ...Array.from({ length: 30 }, (_, i): ChatMessage => ({ role: 'assistant', content: `分析片段 ${i}。` })), { role: 'assistant', content: '采用分组方案。下一步待确认。' }];
    const original = structuredClone(messages); const summary = structuredHistoryMemory(messages, 1800);
    expect(summary).toContain('必须保留客户原话'); expect(summary).toContain('决定（助手陈述，需核实）'); expect(summary.length).toBeLessThanOrEqual(1800);
    expect(summary).toContain(historySourceId(messages[0])); expect(messages).toEqual(original);
    const tool = createReadHistoryTool(() => messages); const result = await tool.execute({ source: historySourceId(messages[0]), offset: 0, limit: 8 });
    expect(result).toMatchObject({ ok: true, data: { text: messages[0].content.slice(0, 8), hasMore: true, nextOffset: 8 } });
    await expect(tool.execute({ source: '0000000000000000' })).resolves.toMatchObject({ ok: false });
  });
  it('does not expose system instructions through history retrieval', async () => {
    const message: ChatMessage = { role: 'system', content: 'private rules' };
    await expect(createReadHistoryTool(() => [message]).execute({ source: historySourceId(message) })).resolves.toMatchObject({ ok: false });
    expect(structuredHistoryMemory([], 2000)).toBe(''); expect(structuredHistoryMemory([message], 50)).toBe('');
  });
});
