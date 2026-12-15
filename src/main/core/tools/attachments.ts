import { attachmentReadiness } from '../../../shared/attachmentReadiness';
import { createReadStream } from 'node:fs';
import { z } from 'zod';
import type { ToolDefinition } from '../llm/types';
import { getSessionAttachmentById } from '../../store/chat';
import { toolError, toolOk } from './result';

const MAX_ATTACHMENT_READ_CHARS = 64_000;
const DEFAULT_ATTACHMENT_READ_CHARS = 2_000;
const attachmentReadSchema = z.object({
  attachmentId: z.string().trim().min(1).describe('The id of the uploaded attachment to read.'),
  offset: z.number().int().nonnegative().default(0).describe('Zero-based character offset, measured in JavaScript UTF-16 code units. Use nextOffset from the previous result to continue.'),
  limit: z.number().int().min(1).max(MAX_ATTACHMENT_READ_CHARS).default(DEFAULT_ATTACHMENT_READ_CHARS).describe('Maximum page size in UTF-16 code units. Defaults to 2000 to fit model context. Surrogate pairs stay whole; limit=1 may return a two-code-unit pair. Use nextOffset to continue.'),
  search: z.string().min(1).max(1000).optional().describe('Find this exact, case-sensitive text at or after offset and return text beginning at the match. Omit to read a normal page.')
});

interface TextPage {
  content: string;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  searchFound?: boolean;
}

async function readTextPage(chunks: AsyncIterable<string> | Iterable<string>, offset: number, limit: number, search?: string, signal?: AbortSignal): Promise<TextPage> {
  let position = 0;
  let pageOffset = offset;
  let content = '';
  let searchTail = '';
  let found = search === undefined;

  for await (const chunk of chunks) {
    signal?.throwIfAborted();
    const chunkOffset = position;
    position += chunk.length;
    if (position <= offset) continue;
    const available = chunk.slice(Math.max(0, offset - chunkOffset));

    if (!found && search !== undefined) {
      const candidate = searchTail + available;
      const match = candidate.indexOf(search);
      if (match < 0) {
        searchTail = candidate.slice(Math.max(0, candidate.length - search.length + 1));
        continue;
      }
      found = true;
      pageOffset = position - candidate.length + match;
      content = candidate.slice(match);
      searchTail = '';
    } else {
      content += available;
    }

    if (content.length > limit) {
      let end = limit;
      const previous = content.charCodeAt(end - 1);
      const next = content.charCodeAt(end);
      if (previous >= 0xD800 && previous <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
        // A one-unit request must still make progress through an astral character.
        end = limit === 1 ? 2 : limit - 1;
      }
      if (content.length === end) continue;
      const page = content.slice(0, end);
      return {
        content: page, offset: pageOffset, hasMore: true,
        nextOffset: pageOffset + page.length,
        ...(search === undefined ? {} : { searchFound: true })
      };
    }
  }

  signal?.throwIfAborted();
  return { content, offset: pageOffset, hasMore: false, ...(search === undefined ? {} : { searchFound: found }) };
}

export function createReadAttachmentTool(getSessionId: () => string | undefined | null): ToolDefinition {
  return {
    name: 'read_attachment',
    description: 'Read or search the full text of an uploaded chat attachment by attachment id. Results are bounded pages; continue using nextOffset while hasMore is true. This is scoped to the current chat session and does not require a filesystem path.',
    parameters: attachmentReadSchema,
    execute: async (args: Record<string, unknown>, signal?: AbortSignal) => {
      const parsed = attachmentReadSchema.safeParse(args);
      if (!parsed.success) return toolError(`Invalid attachment read arguments: ${parsed.error.message}`);
      const { attachmentId, offset, limit, search } = parsed.data;
      const sessionId = getSessionId();
      if (!sessionId) return toolError('Select a chat session before reading attachments.');
      const attachment = getSessionAttachmentById(attachmentId, sessionId);
      if (!attachment) return toolError('Attachment not found in the current session.');
      const { extractedText, ...metadata } = attachment;

      if (attachment.kind === 'image') {
        return toolOk({
          attachment: metadata,
          contentAvailable: false,
          note: 'This attachment is an image. Its visual content is provided to multimodal models directly; use storedPath only if a file path is explicitly needed.'
        });
      }

      if (attachment.kind !== 'text' && !extractedText) {
        return toolOk({
          attachment: metadata,
          contentAvailable: false,
          readiness: attachmentReadiness(attachment),
          note: attachmentReadiness(attachment)==='requires_skill' ? 'Document text has not been extracted. A document-reading skill must be integrated before the content can be read. If an appropriate skill is available, use it under the current approval policy and preserve page, paragraph, sheet and cell references. Otherwise report that only metadata is available; do not claim the document was parsed.' : 'No supported text extractor is available for this format. Metadata is not document content; ask for a supported conversion.'
        });
      }

      try {
        // Text attachments retain a full uploaded copy. extractedText is only its preview.
        const chunks = attachment.kind === 'text'
          ? createReadStream(attachment.storedPath, { encoding: 'utf-8', signal })
          : [extractedText!];
        const page = await readTextPage(chunks, offset, limit, search, signal);
        return toolOk({ attachment: metadata, contentAvailable: true, ...page });
      } catch (error) {
        return toolError(signal?.aborted ? 'Attachment read cancelled.' : `Failed to read attachment: ${error instanceof Error ? error.message : 'Unknown error'}`);
      }
    }
  };
}
