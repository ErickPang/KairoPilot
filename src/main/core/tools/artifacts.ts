import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { getDb, getRunById } from '../../store/chat';
import { insertArtifact } from '../../store/workbench';
import type { PermissionGuard } from '../security/permissions';
import type { ToolDefinition } from '../llm/types';
import { captureFileSnapshot } from '../agent/taskEvidence';
import { toolOk } from './result';

export async function registerArtifact(runId: string, filePath: string, guard: PermissionGuard) {
  const run = getRunById(runId);
  const root = run?.executionContext?.executionRoot;
  if (!run || !root) throw new Error('Artifact execution context is unavailable.');
  if (!path.isAbsolute(filePath) || !guard.checkFileSystem(filePath, 'read')) throw new Error('Artifact read permission is required.');
  const canonical = await fs.realpath(filePath);
  const relative = path.relative(await fs.realpath(root), canonical);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative) || !guard.checkFileSystem(canonical, 'read')) throw new Error('Artifact must be inside this task directory.');
  const stat = await fs.stat(canonical);
  if (!stat.isFile()) throw new Error('Artifact must be a regular file.');
  const rows = getDb().prepare('SELECT data FROM task_artifacts WHERE run_id=?').all(runId) as { data: string }[];
  if (rows.some(row => { const value = JSON.parse(row.data); return value.path === canonical && value.source === 'registered'; })) return canonical;
  if (rows.length >= 200) throw new Error('At most 200 artifacts per run.');
  const after = await captureFileSnapshot(canonical, guard);
  insertArtifact({ runId, sessionId: run.sessionId, toolCallId: `registration:${runId}`, path: canonical, source: 'registered', operation: 'written', diffAvailable: false, afterHash: after.hash });
  return canonical;
}

export function createRegisterArtifactTool(owner: () => { runId: string } | null, guard: PermissionGuard): ToolDefinition {
  const schema = z.object({ path: z.string().min(1) }).strict();
  return { name: 'register_artifact', description: 'Register an existing deliverable file after creating it with Shell, a skill or plugin. Only files in this task directory are accepted. Registration confirms existence, not correctness or successful validation.', metadata: { source: 'builtin' }, parameters: schema,
    execute: async args => { const current = owner(); if (!current || getRunById(current.runId)?.status !== 'running') throw new Error('No active run.'); return toolOk({ path: await registerArtifact(current.runId, schema.parse(args).path, guard), evidence: 'registered existing file; not verified' }); } };
}
