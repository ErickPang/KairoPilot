import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { ApprovalRecord } from '../../shared/contracts';
import { serializeJson } from './chatMessageUtils';
import { mapApprovalRowToRecord } from './chatStoreUtils';

export function createApprovalStore(
  getDb: () => Database.Database,
  touchRunActivity: (runId: string, updatedAt: number) => void
) {
  function createApprovalRecord(args: {
    runId: string;
    stepId?: string;
    sessionId?: string;
    toolName: string;
    toolArgs: Record<string, unknown>;
    metadata?: Record<string, unknown>;
  }): ApprovalRecord {
    const database = getDb();
    const now = Date.now();
    const id = uuidv4();
    database.prepare(`
      INSERT INTO approval_records (
        id, run_id, step_id, session_id, tool_name, args, status, metadata, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      args.runId,
      args.stepId || null,
      args.sessionId || null,
      args.toolName,
      serializeJson(args.toolArgs) || '{}',
      'pending',
      serializeJson(args.metadata),
      now,
      now
    );
    touchRunActivity(args.runId, now);
    return getApprovalRecord(id)!;
  }

  function getApprovalRecord(approvalId: string): ApprovalRecord | null {
    const database = getDb();
    const row = database.prepare(`
      SELECT
        id,
        run_id,
        step_id,
        session_id,
        tool_name,
        args,
        status,
        metadata,
        created_at,
        updated_at,
        resolved_at
      FROM approval_records
      WHERE id = ?
    `).get(approvalId) as {
      id: string;
      run_id: string;
      step_id: string | null;
      session_id: string | null;
      tool_name: string;
      args: string;
      status: 'pending' | 'approved' | 'denied' | 'invalidated';
      metadata: string | null;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
    } | undefined;

    return row ? mapApprovalRowToRecord(row) : null;
  }

  function resolveApprovalRecord(approvalId: string, approved: boolean) {
    const database = getDb();
    const now = Date.now();
    const runRow = database.prepare('SELECT run_id FROM approval_records WHERE id = ?').get(approvalId) as { run_id: string } | undefined;
    database.prepare(`
      UPDATE approval_records
      SET status = ?, updated_at = ?, resolved_at = ?
      WHERE id = ?
    `).run(approved ? 'approved' : 'denied', now, now, approvalId);
    if (runRow?.run_id) {
      touchRunActivity(runRow.run_id, now);
    }
    return getApprovalRecord(approvalId);
  }

  function getPendingApproval(sessionId?: string): ApprovalRecord | null {
    const database = getDb();
    const row = sessionId
      ? database.prepare(`
          SELECT
            id,
            run_id,
            step_id,
            session_id,
            tool_name,
            args,
            status,
            metadata,
            created_at,
            updated_at,
            resolved_at
          FROM approval_records
          WHERE session_id = ? AND status = 'pending'
          ORDER BY updated_at DESC, created_at DESC, rowid DESC
          LIMIT 1
        `).get(sessionId)
      : database.prepare(`
          SELECT
            id,
            run_id,
            step_id,
            session_id,
            tool_name,
            args,
            status,
            metadata,
            created_at,
            updated_at,
            resolved_at
          FROM approval_records
          WHERE status = 'pending'
          ORDER BY updated_at DESC, created_at DESC, rowid DESC
          LIMIT 1
        `).get();

    return row
      ? mapApprovalRowToRecord(row as {
          id: string;
          run_id: string;
          step_id: string | null;
          session_id: string | null;
          tool_name: string;
          args: string;
          status: 'pending' | 'approved' | 'denied' | 'invalidated';
          metadata: string | null;
          created_at: number;
          updated_at: number;
          resolved_at: number | null;
        })
      : null;
  }

  function getApprovalRecords(runId: string): ApprovalRecord[] {
    const database = getDb();
    const rows = database.prepare(`
      SELECT
        id,
        run_id,
        step_id,
        session_id,
        tool_name,
        args,
        status,
        metadata,
        created_at,
        updated_at,
        resolved_at
      FROM approval_records
      WHERE run_id = ?
      ORDER BY created_at ASC, updated_at ASC
    `).all(runId) as Array<{
      id: string;
      run_id: string;
      step_id: string | null;
      session_id: string | null;
      tool_name: string;
      args: string;
      status: 'pending' | 'approved' | 'denied' | 'invalidated';
      metadata: string | null;
      created_at: number;
      updated_at: number;
      resolved_at: number | null;
    }>;

    return rows.map(mapApprovalRowToRecord);
  }

  return { createApprovalRecord, getApprovalRecord, resolveApprovalRecord, getPendingApproval, getApprovalRecords };
}
