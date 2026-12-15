import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { scanFiles, searchFileNames } from './fileSearch';

let root: string;
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kairo-file-search-'))); });
afterEach(async () => { await fs.rm(root, {recursive: true, force: true}); });

const canRead = (target: string) => target === root || target.startsWith(root + path.sep);

describe('project file name search', () => {
  it('finds files in unopened directories using a case-insensitive relative path', async () => {
    await fs.mkdir(path.join(root, 'Nested', 'Documents'), {recursive: true});
    const file = path.join(root, 'Nested', 'Documents', 'Report.PDF');
    await fs.writeFile(file, 'binary fixture');
    const result = await searchFileNames(root, 'documents/report', canRead);
    expect(result.matches).toEqual([{name: path.join('Nested', 'Documents', 'Report.PDF'), path: file, isDirectory: false}]);
    expect(result.scanTruncated).toBe(false);
    expect(result.resultsTruncated).toBe(false);
  });

  it('skips denied files, hidden directories, dependencies and symbolic links', async () => {
    for (const name of ['allowed', 'denied', '.hidden', 'node_modules']) {
      await fs.mkdir(path.join(root, name));
      await fs.writeFile(path.join(root, name, 'report.txt'), 'fixture');
    }
    await fs.symlink(path.join(root, 'denied'), path.join(root, 'linked-directory'));
    await fs.symlink(path.join(root, 'denied', 'report.txt'), path.join(root, 'linked-report.txt'));
    const result = await searchFileNames(root, 'report', target => canRead(target) && !target.includes(path.sep + 'denied'));
    expect(result.matches.map(file => file.path)).toEqual([path.join(root, 'allowed', 'report.txt')]);
  });

  it('reports incomplete scans separately from a limited result list', async () => {
    await fs.writeFile(path.join(root, 'first.txt'), '');
    await fs.writeFile(path.join(root, 'second.txt'), '');
    const scan = await scanFiles(root, {matches: () => true, maxEntries: 1});
    expect(scan).toMatchObject({scannedEntries: 1, scanTruncated: true});
    expect(scan.files).toHaveLength(1);
    const limited = await scanFiles(root, {matches: () => true, maxFiles: 1});
    expect(limited.scanTruncated).toBe(true);
    expect(limited.files).toHaveLength(1);
  });

  it('stops a cancelled scan before it returns or enters additional directories', async () => {
    await fs.writeFile(path.join(root, 'report.txt'), '');
    const controller = new AbortController();
    await expect(scanFiles(root, {
      signal: controller.signal,
      matches: () => { controller.abort(); return true; }
    })).rejects.toThrow();
    await expect(scanFiles(root, {signal: controller.signal, matches: () => true})).rejects.toThrow();
  });
});
