import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareChatAttachments, cleanupOldAttachmentFiles, getSessionAttachmentUploadDir } from './attachments';

const tempRoots: string[] = [];

async function createTempRoot() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kairopilot-attachments-'));
  tempRoots.push(tempRoot);
  return tempRoot;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((tempRoot) => fs.rm(tempRoot, { recursive: true, force: true })));
});

describe('prepareChatAttachments', () => {
  it('keeps previous uploads when the second file in a batch fails', async () => {
    const workspace = await createTempRoot();
    const source = path.join(workspace, 'source.txt');
    await fs.writeFile(source, 'content');
    const params = { workspace, sessionId: 's', files: [{ path: source }] };
    const [previous] = await prepareChatAttachments(params);
    await expect(prepareChatAttachments({ ...params, files: [...params.files, { path: source + '.missing' }] })).rejects.toThrow();
    expect(await fs.readdir(path.dirname(previous.storedPath))).toEqual([path.basename(previous.storedPath)]);
  });

  it.each(['.kairopilot', '.kairopilot/uploads', '.kairopilot/uploads/s'])('rejects redirected %s', async segment => {
    const workspace = await createTempRoot();
    const other = await createTempRoot();
    const link = path.join(workspace, segment);
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(other, link, 'junction');
    const source = path.join(workspace, 'source.txt');
    await fs.writeFile(source, 'content');
    await expect(prepareChatAttachments({ workspace, sessionId: 's', files: [{ path: source }] })).rejects.toThrow('redirected');
    expect(await fs.readdir(other)).toEqual([]);
    if (segment === '.kairopilot/uploads') {
      const kept = path.join(other, 'kept');
      await fs.writeFile(kept, 'keep');
      await expect(cleanupOldAttachmentFiles(workspace, () => false, -1)).rejects.toThrow('redirected');
      expect(await fs.readFile(kept, 'utf8')).toBe('keep');
    }
  });

  it('only cleans expired uploads without a stored reference', async () => {
    const root = await createTempRoot();
    const directory = getSessionAttachmentUploadDir(root, 'fixture');
    await fs.mkdir(directory, { recursive: true });
    const kept = path.join(directory, 'referenced.txt');
    const orphan = path.join(directory, 'orphan.txt');
    for (const file of [kept, orphan]) {
      await fs.writeFile(file, 'synthetic');
      const old = new Date(Date.now() - 31 * 86400000);
      await fs.utimes(file, old, old);
    }
    expect(await cleanupOldAttachmentFiles(root, file => file === kept)).toMatchObject({ removedFiles: 1 });
    expect(await fs.readFile(kept, 'utf8')).toBe('synthetic');
    expect(await fs.stat(orphan).catch(() => null)).toBeNull();
  });
  it('preserves the original display name while bounding the stored file name', async () => {
    const tempRoot = await createTempRoot();
    const workspace = path.join(tempRoot, 'workspace');
    const sourcePath = path.join(tempRoot, 'source.txt');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(sourcePath, 'uploaded content', 'utf-8');

    const originalName = `示例文件 (最终版) ${'very-long-name-'.repeat(28)}.txt`;
    const [attachment] = await prepareChatAttachments({
      sessionId: 'session-1',
      workspace,
      files: [{ path: sourcePath, name: originalName, mimeType: 'text/plain' }]
    });

    expect(attachment.name).toBe(originalName);
    expect(attachment.extractedText).toBe('uploaded content');
    expect(Buffer.byteLength(path.basename(attachment.storedPath))).toBeLessThanOrEqual(240);
    await expect(fs.access(attachment.storedPath)).resolves.toBeUndefined();
  });
});
