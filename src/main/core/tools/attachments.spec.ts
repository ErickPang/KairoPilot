import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAttachment } from '../../../shared/contracts';
import type { ToolFailureResult, ToolSuccessResult } from './result';

const store = vi.hoisted(() => ({ getAttachment: vi.fn() }));
vi.mock('../../store/chat', () => ({ getSessionAttachmentById: store.getAttachment }));
import { createReadAttachmentTool } from './attachments';

interface ReadResult {
  attachment: Partial<ChatAttachment>;
  content: string;
  contentAvailable: boolean;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  searchFound?: boolean;
}

let root: string;
let attachment: ChatAttachment;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'kairo-read-attachment-'));
  attachment = {
    id: 'attachment', sessionId: 'session', name: 'source.txt', mimeType: 'text/plain',
    size: 0, kind: 'text', storedPath: path.join(root, 'source.txt'), contentHash: 'fixture',
    previewUri: 'fixture', createdAt: 1, extractedText: 'upload preview only'
  };
  store.getAttachment.mockReset();
  store.getAttachment.mockImplementation((id, sessionId) => id === attachment.id && sessionId === attachment.sessionId ? attachment : null);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function read(args: Record<string, unknown> = {}): Promise<ReadResult> {
  const result = await createReadAttachmentTool(() => 'session').execute({ attachmentId: 'attachment', ...args }) as ToolSuccessResult<ReadResult>;
  expect(result.ok).toBe(true);
  return result.data;
}

describe('read_attachment full-text paging', () => {
  it('reads the full stored copy in default pages without repeating the upload preview', async () => {
    const source = 'a'.repeat(20000) + 'FINAL_RECORD';
    await fs.writeFile(attachment.storedPath, source);
    const first = await read();
    expect(first).toMatchObject({ content: source.slice(0, 2000), contentAvailable: true, offset: 0, hasMore: true, nextOffset: 2000 });
    expect(first.attachment.id).toBe(attachment.id);
    expect(first.attachment.extractedText).toBeUndefined();
    const last = await read({ offset: 20000 });
    expect(last).toMatchObject({ content: 'FINAL_RECORD', offset: 20000, hasMore: false });
    expect(last.nextOffset).toBeUndefined();
  });

  it('returns bounded pages that continue without missing or duplicating text', async () => {
    const source = '段落🙂'.repeat(18000) + 'FINAL_RECORD';
    await fs.writeFile(attachment.storedPath, source);
    let offset = 0;
    const pages: string[] = [];
    for (;;) {
      const page = await read({ offset, limit: 9001 });
      expect(page.content.length).toBeLessThanOrEqual(9001);
      expect((page.content as string & { toWellFormed(): string }).toWellFormed()).toBe(page.content);
      expect(page.offset).toBe(offset);
      pages.push(page.content);
      if (!page.hasMore) break;
      expect(page.nextOffset).toBe(offset + page.content.length);
      offset = page.nextOffset!;
    }
    expect(pages.join('')).toBe(source);
    expect(await read({ offset: source.length + 10 })).toMatchObject({ content: '', hasMore: false });
  });

  it('preserves whole surrogate pairs at page boundaries, including a one-unit request', async () => {
    const source = 'a🙂b🙂c';
    await fs.writeFile(attachment.storedPath, source);
    for (const limit of [1, 2, 3]) {
      let offset = 0;
      const pages: string[] = [];
      for (;;) {
        const page = await read({ offset, limit });
        expect((page.content as string & { toWellFormed(): string }).toWellFormed()).toBe(page.content);
        expect(page.content.length).toBeGreaterThan(0);
        expect(page.content.length).toBeLessThanOrEqual(Math.max(2, limit));
        pages.push(page.content);
        if (!page.hasMore) break;
        expect(page.nextOffset).toBe(offset + page.content.length);
        offset = page.nextOffset!;
      }
      expect(pages.join('')).toBe(source);
    }
    await fs.writeFile(attachment.storedPath, '🙂');
    expect(await read({ search: '🙂', limit: 1 })).toMatchObject({ content: '🙂', hasMore: false, searchFound: true });
  });

  it('finds text across stream chunk boundaries and resumes subsequent matches', async () => {
    const match = 'needle';
    const firstOffset = 65534;
    const source = 'a'.repeat(firstOffset) + match + 'padding' + match + 'tail';
    await fs.writeFile(attachment.storedPath, source);
    const first = await read({ search: match, limit: match.length });
    expect(first).toMatchObject({ content: match, offset: firstOffset, hasMore: true, searchFound: true });
    const second = await read({ search: match, offset: first.nextOffset, limit: 100 });
    expect(second).toMatchObject({ content: match + 'tail', offset: firstOffset + match.length + 7, hasMore: false, searchFound: true });
    expect(await read({ search: 'unmatched' })).toMatchObject({ content: '', searchFound: false, hasMore: false });
  });

  it('uses character offsets when searching UTF-8 text across decoding boundaries', async () => {
    const prefix = 'a'.repeat(65534);
    const match = '🙂关键字';
    const middle = '下一段';
    await fs.writeFile(attachment.storedPath, prefix + match + middle + match);
    const first = await read({ search: match, limit: match.length });
    expect(first).toMatchObject({ offset: prefix.length, content: match, hasMore: true, nextOffset: prefix.length + match.length });
    const secondOffset = prefix.length + match.length + middle.length;
    const second = await read({ search: match, offset: first.nextOffset, limit: match.length });
    expect(second).toMatchObject({ offset: secondOffset, content: match, searchFound: true, hasMore: false });
    expect(second.nextOffset).toBeUndefined();
    expect(await read({ search: match, offset: secondOffset + match.length })).toMatchObject({ content: '', searchFound: false, hasMore: false });
  });

  it('rejects invalid ranges and restricts every lookup to its session', async () => {
    const tool = createReadAttachmentTool(() => 'session');
    for (const args of [{ offset: -1 }, { offset: 0.5 }, { limit: 64001 }, { search: '' }]) {
      const result = await tool.execute({ attachmentId: attachment.id, ...args }) as ToolFailureResult;
      expect(result.ok).toBe(false);
    }
    expect(store.getAttachment).not.toHaveBeenCalled();
    const other = await createReadAttachmentTool(() => 'other').execute({ attachmentId: attachment.id }) as ToolFailureResult;
    expect(other.ok).toBe(false);
    expect(store.getAttachment).toHaveBeenLastCalledWith(attachment.id, 'other');
    store.getAttachment.mockClear();
    const missing = await createReadAttachmentTool(() => null).execute({ attachmentId: attachment.id }) as ToolFailureResult;
    expect(missing.ok).toBe(false);
    expect(store.getAttachment).not.toHaveBeenCalled();
  });

  it('reports missing stored text and cancellation without substituting stale preview text', async () => {
    const tool = createReadAttachmentTool(() => 'session');
    expect((await tool.execute({ attachmentId: attachment.id }) as ToolFailureResult).ok).toBe(false);
    await fs.writeFile(attachment.storedPath, 'original content');
    const controller = new AbortController();
    controller.abort();
    expect(await tool.execute({ attachmentId: attachment.id }, controller.signal)).toMatchObject({ ok: false, error: 'Attachment read cancelled.' });
  });

  it('preserves metadata-only images and binary files, and extracted document text', async () => {
    attachment.kind = 'image';
    expect(await read()).toMatchObject({ contentAvailable: false });
    attachment.kind = 'file';
    attachment.extractedText = undefined;
    expect(await read()).toMatchObject({ contentAvailable: false });
    attachment.extractedText = 'existing extracted document text';
    expect(await read({ offset: 9, limit: 9 })).toMatchObject({ content: 'extracted', hasMore: true, nextOffset: 18 });
  });
});
