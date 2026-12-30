import { describe, expect, it } from 'vitest';
import { startProcessJob, readProcessJob, stopProcessJob, stopAllProcessJobs, hasProcessJobs } from './processJobs';
describe('owned background process lifecycle', () => {
  it('keeps incremental reads non-consuming, bounds output, and rejects another conversation', async () => {
    let append!: (stream: 'stdout' | 'stderr', text: string) => void; let finish!: (value: { stdout: string; stderr: string; exitCode: number }) => void;
    const job = startProcessJob('scope-a', 'r', 'node', async (_signal, output) => { append = output; return new Promise(resolve => { finish = resolve; }); });
    await Promise.resolve(); append('stdout', 'first');
    const first = await readProcessJob(job.id, 'scope-a'); expect(first.stdout).toBe('first');
    expect((await readProcessJob(job.id, 'scope-a')).stdout).toBe('first');
    append('stderr', 'second'); expect((await readProcessJob(job.id, 'scope-a', first.nextOffset)).stderr).toBe('second');
    append('stdout', 'x'.repeat(200000)); const bounded = await readProcessJob(job.id, 'scope-a');
    expect(bounded.truncated).toBe(true); expect(Buffer.byteLength(bounded.stdout + bounded.stderr)).toBeLessThanOrEqual(65536);
    await expect(readProcessJob(job.id, 'scope-b')).rejects.toThrow('not found'); await expect(stopProcessJob(job.id, 'scope-b')).rejects.toThrow('not found');
    finish({ stdout: '', stderr: '', exitCode: 0 });
    expect((await readProcessJob(job.id, 'scope-a', 0, 100)).job.status).toBe('completed');
  });
  it('stopping waits for actual cancellation and global shutdown drains owned jobs', async () => {
    const job = startProcessJob('scope-c', 'r', 'node', signal => new Promise(resolve => signal.addEventListener('abort', () => resolve({ stdout: '', stderr: '', exitCode: 1, error: 'stopped' }), { once: true })));
    await Promise.resolve(); await stopAllProcessJobs(); expect((await stopProcessJob(job.id, 'scope-c')).status).toBe('cancelled');
  });
  it('a termination failure stays protected and may be retried without rerunning the command', async () => {
    let retries = 0;
    const job = startProcessJob('scope-d', 'r', 'node', (signal, _output, registerStop) => {
      registerStop(async () => { retries += 1; });
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ stdout: '', stderr: '', exitCode: 1, error: 'Unable to terminate the command process tree.', terminationFailed: true }), { once: true }));
    });
    await Promise.resolve();
    expect(await stopProcessJob(job.id, 'scope-d')).toMatchObject({ status: 'failed', terminationFailed: true });
    expect(hasProcessJobs('scope-d')).toBe(true);
    expect(await stopProcessJob(job.id, 'scope-d')).toMatchObject({ status: 'cancelled', terminationFailed: false });
    expect(retries).toBe(1); expect(hasProcessJobs('scope-d')).toBe(false);
  });
});
