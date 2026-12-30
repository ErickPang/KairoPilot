import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import type { ChatAttachment } from '../../../../shared/contracts';

const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

// Bound encoded data per provider. A hash alone must never serve a deleted or replaced file.
export class ImageInputCache {
  private readonly entries = new Map<string, { version: string; data: string }>();
  private bytes = 0;

  constructor(private readonly budget = 32 * 1024 * 1024) {}

  async encode(attachment: Pick<ChatAttachment, 'storedPath' | 'contentHash'>): Promise<string> {
    const { storedPath, contentHash } = attachment;
    try {
      const stat = await fs.lstat(storedPath, { bigint: true });
      if (!stat.isFile() || stat.size === 0n || stat.size > MAX_IMAGE_BYTES) throw new Error();
      const version = [contentHash, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
      const previous = this.entries.get(storedPath);
      if (previous) {
        this.entries.delete(storedPath);
        if (previous.version === version) {
          this.entries.set(storedPath, previous);
          return previous.data;
        }
        this.bytes -= previous.data.length;
      }
      const buffer = await fs.readFile(storedPath);
      if (BigInt(buffer.length) !== stat.size || (contentHash && createHash('sha256').update(buffer).digest('hex') !== contentHash)) {
        throw new Error();
      }
      const data = buffer.toString('base64');
      if (data.length <= this.budget) {
        while (this.entries.size && (this.entries.size >= 64 || this.bytes + data.length > this.budget)) {
          const [oldest, entry] = this.entries.entries().next().value!;
          this.entries.delete(oldest);
          this.bytes -= entry.data.length;
        }
        // Another concurrent request may have populated the same entry.
        this.bytes -= this.entries.get(storedPath)?.data.length ?? 0;
        this.entries.set(storedPath, { version, data });
        this.bytes += data.length;
      }
      return data;
    } catch {
      throw new Error('IMAGE_ATTACHMENT_UNAVAILABLE: 图片附件无法读取、已变更或超出大小限制，请重新添加图片。');
    }
  }
}
