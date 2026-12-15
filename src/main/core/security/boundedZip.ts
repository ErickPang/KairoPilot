import { inflateRawSync, crc32 } from 'node:zlib';

// Parse and verify the exact bytes that callers consume. Never delegate extraction
// to a second parser that might interpret local names or ZIP extra fields differently.
export function readBoundedZip(bytes: Buffer, limits: { entries: number; totalBytes: number }) {
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || bytes.readUInt32LE(end) !== 0x06054b50) throw new Error('Invalid ZIP directory.');
  if (bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw new Error('Multi-disk ZIP is unsupported.');
  const count = bytes.readUInt16LE(end + 10);
  if (count > limits.entries) throw new Error('Too many ZIP entries.');
  let cursor = bytes.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  let total = 0;
  const directoryStart = cursor;
  if (bytes.readUInt16LE(end + 8) !== count || cursor + bytes.readUInt32LE(end + 12) !== end
      || end + 22 + bytes.readUInt16LE(end + 20) !== bytes.length) throw new Error('Invalid ZIP directory.');
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > end || bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Invalid ZIP entry.');
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10);
    const compressed = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28), extra = bytes.readUInt16LE(cursor + 30), comment = bytes.readUInt16LE(cursor + 32);
    const offset = bytes.readUInt32LE(cursor + 42);
    const next = cursor + 46 + nameLength + extra + comment;
    if (next > end || !nameLength || bytes.readUInt16LE(cursor + 34)) throw new Error('Invalid ZIP entry.');
    const rawName = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawName);
    if (!name || name.includes('\0') || name.includes('\\') || name.includes(':') || name.startsWith('/') || name.replace(/\/$/, '').split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Unsafe ZIP path.');
    const key = name.replace(/\/$/, '').normalize('NFC').toLowerCase();
    if (names.has(key)) throw new Error('Duplicate ZIP path.');
    names.add(key);
    if (((bytes.readUInt32LE(cursor + 38) >>> 16) & 0xf000) === 0xa000) throw new Error('ZIP symlinks are unsupported.');
    if (bytes.readUInt32LE(cursor + 38) & 0x400) throw new Error('Unsupported ZIP reparse point.');
    if (flags & 1 || ![0, 8].includes(method)) throw new Error('Unsupported ZIP encoding.');
    total += size;
    if (size > limits.totalBytes || total > limits.totalBytes) throw new Error('ZIP resources exceed size limit.');
    if (offset + 30 > directoryStart || bytes.readUInt32LE(offset) !== 0x04034b50) throw new Error('Invalid ZIP local entry.');
    const localLength = bytes.readUInt16LE(offset + 26);
    if (localLength !== nameLength || !bytes.subarray(offset + 30, offset + 30 + localLength).equals(rawName)
        || bytes.readUInt16LE(offset + 6) !== flags || bytes.readUInt16LE(offset + 8) !== method) {
      throw new Error('Invalid ZIP local entry.');
    }
    const start = offset + 30 + localLength + bytes.readUInt16LE(offset + 28);
    if (start + compressed > directoryStart) throw new Error('Invalid ZIP resource size.');
    const content = method === 8 ? inflateRawSync(bytes.subarray(start, start + compressed), { maxOutputLength: Math.max(1, size) }) : bytes.subarray(start, start + compressed);
    if (content.length !== size || crc32(content) !== bytes.readUInt32LE(cursor + 16)) throw new Error('Corrupt ZIP resource.');
    files.set(name, content);
    cursor = next;
  }
  if (cursor !== end) throw new Error('Invalid ZIP directory length.');
  return files;
}
