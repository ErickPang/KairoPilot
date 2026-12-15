import fs from 'node:fs/promises';
import path from 'node:path';

interface FileScanOptions {
  canRead?: (target: string) => boolean;
  matches: (file: string) => boolean;
  maxFiles?: number;
  maxEntries?: number;
  includeGitignore?: boolean;
  signal?: AbortSignal;
}

export interface FileScanResult {
  files: string[];
  scannedEntries: number;
  scanTruncated: boolean;
  unreadableDirectories: number;
}

/** Search file names without reading file contents or following directory symlinks. */
export async function scanFiles(root: string, options: FileScanOptions): Promise<FileScanResult> {
  const result: FileScanResult = { files: [], scannedEntries: 0, scanTruncated: false, unreadableDirectories: 0 };
  const pending = [root];
  const maxFiles = options.maxFiles ?? 5000;
  const maxEntries = options.maxEntries ?? 50000;
  while (pending.length) {
    options.signal?.throwIfAborted();
    const directory = pending.pop()!;
    if (options.canRead && !options.canRead(directory)) continue;
    let handle;
    try {
      handle = await fs.opendir(directory);
    } catch {
      result.unreadableDirectories += 1;
      continue;
    }
    for await (const entry of handle) {
      options.signal?.throwIfAborted();
      if (result.scannedEntries >= maxEntries) return { ...result, scanTruncated: true };
      result.scannedEntries += 1;
      if (entry.name === 'node_modules' || (entry.name.startsWith('.') && !(options.includeGitignore && entry.name === '.gitignore'))) continue;
      const target = path.join(directory, entry.name);
      if (options.canRead && !options.canRead(target)) continue;
      if (entry.isDirectory()) pending.push(target);
      else if (entry.isFile() && options.matches(target)) {
        if (result.files.length >= maxFiles) return { ...result, scanTruncated: true };
        result.files.push(target);
      }
    }
  }
  options.signal?.throwIfAborted();
  return result;
}

export async function searchFileNames(root: string, query: string, canRead: (target: string) => boolean, signal?: AbortSignal) {
  const needle = query.trim().normalize('NFKC').toLocaleLowerCase().replace(/\\/g, '/');
  const result = await scanFiles(root, {
    canRead, signal, includeGitignore: true,
    matches: file => path.relative(root, file).split(path.sep).join('/').normalize('NFKC').toLocaleLowerCase().includes(needle)
  });
  const files = result.files.sort((left, right) => left.localeCompare(right));
  return {
    matches: files.slice(0, 250).map(file => ({ name: path.relative(root, file), path: file, isDirectory: false })),
    scannedEntries: result.scannedEntries,
    scanTruncated: result.scanTruncated,
    resultsTruncated: files.length > 250,
    unreadableDirectories: result.unreadableDirectories
  };
}
