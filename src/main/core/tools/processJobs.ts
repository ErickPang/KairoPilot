import { randomUUID } from 'node:crypto';
import type { BackgroundJobSnapshot, BackgroundJobOutput } from '../../../shared/contracts';

type Output = { stdout: string; stderr: string; exitCode: number; error?: string; terminationFailed?: boolean };
type Entry = { snapshot: BackgroundJobSnapshot; controller: AbortController; promise: Promise<void>; stop?: () => Promise<void>; chunks: Array<{ start: number; text: string; stream: 'stdout' | 'stderr' }>; cursor: number; size: number };
const jobs = new Map<string, Entry>();
const MAX_OUTPUT_BYTES = 64 * 1024;

function owned(id: string, sessionId: string): Entry {
  const entry = jobs.get(id);
  if (!entry || entry.snapshot.sessionId !== sessionId) throw new Error('Background job not found in this conversation.');
  return entry;
}
export function listProcessJobs(sessionId: string): BackgroundJobSnapshot[] {
  return [...jobs.values()].filter(entry => entry.snapshot.sessionId === sessionId).map(entry => ({ ...entry.snapshot })).reverse();
}
export function hasProcessJobs(sessionId?: string): boolean {
  return [...jobs.values()].some(entry => (!sessionId || entry.snapshot.sessionId === sessionId) && (entry.snapshot.status === 'running' || entry.snapshot.terminationFailed));
}
export function startProcessJob(sessionId: string, runId: string, label: string,
  execute: (signal: AbortSignal, onOutput: (stream: 'stdout' | 'stderr', text: string) => void, registerStop: (stop: () => Promise<void>) => void) => Promise<Output>,
  onComplete?: (snapshot: BackgroundJobSnapshot) => void): BackgroundJobSnapshot {
  if (listProcessJobs(sessionId).filter(job => job.status === 'running' || job.terminationFailed).length >= 4) throw new Error('At most four background jobs may run in one conversation.');
  for (const [id, entry] of jobs) if (jobs.size >= 100 && entry.snapshot.status !== 'running' && !entry.snapshot.terminationFailed) jobs.delete(id);
  if (jobs.size >= 100) throw new Error('Background job limit reached.');
  const snapshot: BackgroundJobSnapshot = { id: randomUUID(), sessionId, runId, label, status: 'running', startedAt: Date.now() };
  const entry: Entry = { snapshot, controller: new AbortController(), chunks: [], cursor: 0, size: 0, promise: Promise.resolve() };
  jobs.set(snapshot.id, entry);
  const append = (stream: 'stdout' | 'stderr', text: string) => {
    entry.chunks.push({ start: entry.cursor, text, stream }); entry.cursor += text.length; entry.size += Buffer.byteLength(text);
    while (entry.size > MAX_OUTPUT_BYTES && entry.chunks.length) {
      const first = entry.chunks.shift()!; entry.size -= Buffer.byteLength(first.text);
      if (!entry.chunks.length && first.text.length > MAX_OUTPUT_BYTES / 4) {
        const tail = first.text.slice(-MAX_OUTPUT_BYTES / 4); entry.chunks.push({ ...first, start: entry.cursor - tail.length, text: tail }); entry.size = Buffer.byteLength(tail);
      }
    }
  };
  entry.promise = Promise.resolve().then(() => execute(entry.controller.signal, append, stop => { entry.stop = stop; })).then(result => {
    Object.assign(snapshot, { status: result.terminationFailed ? 'failed' : entry.controller.signal.aborted ? 'cancelled' : result.error || result.exitCode !== 0 ? 'failed' : 'completed', exitCode: result.exitCode, error: result.error, terminationFailed: result.terminationFailed });
  }, error => { Object.assign(snapshot, { status: entry.controller.signal.aborted ? 'cancelled' : 'failed', error: error instanceof Error ? error.message : String(error) }); })
    .then(() => { snapshot.completedAt = Date.now(); try { onComplete?.({ ...snapshot }); } catch { /* A notification cannot change a settled process outcome. */ } });
  return { ...snapshot };
}
export async function readProcessJob(id: string, sessionId: string, offset = 0, waitMs = 0, signal?: AbortSignal): Promise<BackgroundJobOutput> {
  const entry = owned(id, sessionId);
  if (waitMs > 0 && entry.snapshot.status === 'running' && !signal?.aborted) {
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, Math.min(waitMs, 10000));
      signal?.addEventListener('abort', finish, { once: true }); void entry.promise.then(finish);
      if (signal?.aborted) finish();
    });
  }
  let stdout = '', stderr = '';
  for (const chunk of entry.chunks) {
    const text = chunk.text.slice(Math.max(0, offset - chunk.start));
    if (chunk.stream === 'stdout') stdout += text; else stderr += text;
  }
  return { job: { ...entry.snapshot }, stdout, stderr, nextOffset: entry.cursor, truncated: offset < (entry.chunks[0]?.start ?? entry.cursor) };
}
export async function stopProcessJob(id: string, sessionId: string): Promise<BackgroundJobSnapshot> {
  const entry = owned(id, sessionId);
  if (entry.snapshot.terminationFailed && entry.stop) {
    try { await entry.stop(); Object.assign(entry.snapshot, { status: 'cancelled', terminationFailed: false, error: undefined, completedAt: Date.now() }); }
    catch { entry.snapshot.error = 'Unable to terminate the command process tree. Retry stopping it.'; }
    return { ...entry.snapshot };
  }
  if (entry.snapshot.status === 'running') { entry.controller.abort(); await entry.promise; }
  return { ...entry.snapshot };
}
export async function stopRunProcessJobs(runId: string): Promise<void> {
  const active = [...jobs.values()].filter(entry => entry.snapshot.runId === runId && (entry.snapshot.status === 'running' || entry.snapshot.terminationFailed));
  await Promise.all(active.map(entry => stopProcessJob(entry.snapshot.id, entry.snapshot.sessionId)));
  if (active.some(entry => entry.snapshot.terminationFailed)) throw new Error('Unable to stop an owned background process. Retry stopping it.');
}
export async function stopAllProcessJobs(): Promise<void> {
  await Promise.all([...jobs.values()].filter(entry => entry.snapshot.status === 'running' || entry.snapshot.terminationFailed).map(entry => stopProcessJob(entry.snapshot.id, entry.snapshot.sessionId)));
  if (hasProcessJobs()) throw new Error('Background process cleanup did not complete. Retry stopping the failed jobs.');
}
