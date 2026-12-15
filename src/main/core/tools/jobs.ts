import { z } from 'zod';
import type { ToolDefinition } from '../llm/types';
import { listProcessJobs, readProcessJob, stopProcessJob } from './processJobs';
import { toolOk } from './result';

export function createJobTools(owner: () => string | null): ToolDefinition[] {
  const session = () => { const id = owner(); if (!id) throw new Error('No active conversation.'); return id; };
  const output = z.object({ job_id: z.string().min(1).max(200), offset: z.number().int().nonnegative().default(0), wait_ms: z.number().int().min(0).max(10000).default(0) }).strict();
  const kill = z.object({ job_id: z.string().min(1).max(200) }).strict();
  return [
    { name: 'job_list', metadata: { source: 'builtin' }, description: 'List background command statuses in this conversation.', parameters: z.object({}).strict(), execute: async () => toolOk(listProcessJobs(session())) },
    { name: 'job_output', metadata: { source: 'builtin' }, description: 'Read incremental background output with a non-consuming character offset; optionally wait up to 10 seconds. Check job.status and exitCode before claiming success.', parameters: output, execute: async (args, signal) => { const input = output.parse(args); return toolOk(await readProcessJob(input.job_id, session(), input.offset, input.wait_ms, signal)); } },
    { name: 'job_kill', metadata: { source: 'builtin' }, description: 'Stop an owned background job and its process tree, waiting for termination.', parameters: kill, execute: async args => toolOk(await stopProcessJob(kill.parse(args).job_id, session())) }
  ];
}
