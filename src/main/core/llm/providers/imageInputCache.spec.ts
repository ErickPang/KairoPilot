import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ImageInputCache } from './imageInputCache';

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'kairo-images-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

async function fixture(name: string) {
  const storedPath = path.join(root, name);
  await fs.writeFile(storedPath, name);
  return { storedPath, contentHash: createHash('sha256').update(name).digest('hex') };
}

it('reads an unchanged image once and never serves a changed or deleted copy', async () => {
  const cache = new ImageInputCache();
  const image = await fixture('abc');
  const read = vi.spyOn(fs, 'readFile');
  expect(await cache.encode(image)).toBe('YWJj');
  expect(await cache.encode(image)).toBe('YWJj');
  expect(read).toHaveBeenCalledTimes(1);
  await fs.writeFile(image.storedPath, 'changed');
  await expect(cache.encode(image)).rejects.toThrow('IMAGE_ATTACHMENT_UNAVAILABLE');
  const removed = await fixture('xyz');
  await cache.encode(removed);
  await fs.unlink(removed.storedPath);
  await expect(cache.encode(removed)).rejects.toThrow('IMAGE_ATTACHMENT_UNAVAILABLE');
});

it('evicts the least recently used encoded image within the byte budget', async () => {
  const cache = new ImageInputCache(8);
  const [a, b, c] = await Promise.all(['a','b','c'].map(fixture));
  const read = vi.spyOn(fs, 'readFile');
  for (const image of [a, b, a, c, a, b]) await cache.encode(image);
  expect(read.mock.calls.map(call => call[0])).toEqual([a.storedPath, b.storedPath, c.storedPath, b.storedPath]);
});
