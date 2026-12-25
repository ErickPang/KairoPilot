import { describeConversationTool, conversationToolOutput } from '../../shared/conversationActivity';
import type { ChatAttachment, ContextReference, ConversationItem, ConversationPage, ConversationRun, ConversationNavigationEntry, ConversationNavigationPage, RuntimeUpdateEvent, SkillMention } from '../../shared/contracts';
import { getDb } from './chat';
import { getOwnedSessionSummary } from './taskPages';

// Keep statements scoped to their connection. No message or run data is cached.
function prepareWrites(db: ReturnType<typeof getDb>) {
  return {
    user: db.prepare(`SELECT id, CASE WHEN NOT EXISTS
      (SELECT 1 FROM conversation_items WHERE id=runs.id||':user')
      THEN user_input END AS missingInput FROM runs WHERE id=?`),
    advance: db.prepare(`UPDATE conversation_items SET content=?
      WHERE run_id=? AND id=? AND kind='draft' AND status='running'
      AND content<>? AND instr(?,content)=1
      AND EXISTS(SELECT 1 FROM conversation_items WHERE id=?)
      AND EXISTS(SELECT 1 FROM runs WHERE id=?)`),
    attempt: db.prepare(`SELECT kind,status,content FROM conversation_items WHERE run_id=? AND id=?`),
    final: db.prepare("SELECT 1 FROM conversation_items WHERE run_id=? AND kind='final' LIMIT 1"),
    tool: db.prepare('SELECT details,status FROM conversation_items WHERE run_id=? AND id=?'),
    put: db.prepare(`INSERT INTO conversation_items(id,run_id,sequence,kind,content,status,details,metadata)
    VALUES(?,?,COALESCE((SELECT MAX(sequence)+1 FROM conversation_items WHERE run_id=?),0),?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,content=excluded.content,status=excluded.status,
    details=COALESCE(excluded.details,details),metadata=COALESCE(excluded.metadata,metadata)`)
  };
}
const statements = new WeakMap<ReturnType<typeof getDb>, ReturnType<typeof prepareWrites>>();
function writes() {
  const db = getDb();
  let prepared = statements.get(db);
  if (!prepared) {
    prepared = prepareWrites(db);
    statements.set(db, prepared);
  }
  return prepared;
}

function put(runId: string, key: string, kind: ConversationItem['kind'], content: string, status: string, details?: unknown, metadata?: unknown) {
  const id = `${runId}:${key}`;
  writes().put.run(id, runId, runId, kind, content, status, details === undefined ? null : JSON.stringify(details), metadata === undefined ? null : JSON.stringify(metadata));
}
export function setConversationUser(runId: string, content: string, attachments?: ChatAttachment[], references?: ContextReference[], skillMentions?: SkillMention[]) {
  put(runId, 'user', 'user', content, 'completed', undefined, { attachments, references, skillMentions });
}
export function setConversationSteering(runId: string, id: string, content: string) {
  put(runId, `steer:${id}`, 'user', content, 'completed', undefined, { steering: true });
}
export function recordConversationUpdate(update: RuntimeUpdateEvent) {
  const prepared = writes();
  if (update.type === 'assistant-delta' && update.content.trim()) {
    const { content, runId, stepId } = update;
    if (prepared.advance.run(content, runId, `${runId}:message:${stepId}`, content, content, `${runId}:user`, runId).changes) return;
  }
  const run = prepared.user.get(update.runId) as { id: string; missingInput: string | null } | undefined;
  if (!run) return;
  const db = getDb();
  if (run.missingInput !== null) setConversationUser(run.id, run.missingInput);
  if (update.type === 'assistant-delta' || update.type === 'assistant-message') {
    if (!update.content.trim()) return;
    const key = `message:${update.stepId}`;
    const previous = prepared.attempt.get(run.id, `${run.id}:${key}`) as
      { kind: string; status: string; content: string } | undefined;
    if (previous && previous.kind !== 'draft') return false;
    if ((!previous || update.type === 'assistant-message') && prepared.final.get(run.id)) return false;
    if (update.type === 'assistant-delta' && previous &&
      (previous.status !== 'running' || previous.content.length >= update.content.length
        || !update.content.startsWith(previous.content))) return false;
    put(run.id, key, update.type === 'assistant-message' ? update.phase : 'draft', update.content, update.type === 'assistant-message' ? update.status ?? 'completed' : 'running');
  } else if (update.type === 'tool-call' || update.type === 'tool-result' || update.type === 'tool-error') {
    // Runtime step IDs are stable for the whole dispatch and independent of provider IDs.
    const key = update.stepId ? `tool-step:${update.stepId}` : `tool:${update.callId}`;
    const previous = prepared.tool.get(run.id, `${run.id}:${key}`) as { details: string | null; status: string } | undefined;
    const details = previous?.details ? JSON.parse(previous.details) : {};
    const settled = previous?.status === 'completed' || previous?.status === 'failed';
    if (settled && (update.type !== 'tool-call' || details.input !== undefined)) return false;
    if (update.type === 'tool-call') details.input = update.args;
    if (update.type === 'tool-result') details.output = update.result;
    if (update.type === 'tool-error') details.error = update.error;
    put(run.id, key, 'tool', update.tool, update.type === 'tool-call' ? (settled ? previous.status : 'running') : update.type === 'tool-error' ? 'failed' : 'completed', details, update.type === 'tool-call' ? { activity: describeConversationTool(update.tool, update.args) } : undefined);
  } else if (update.type === 'assistant-response') {
    if (prepared.final.get(run.id)) return false;
    // Close any prior abandoned drafts so a delayed chunk cannot revive them.
    const target = db.prepare("SELECT id FROM conversation_items WHERE run_id=? AND kind='draft' ORDER BY sequence DESC LIMIT 1").get(run.id) as { id: string } | undefined;
    if (target) db.prepare("UPDATE conversation_items SET kind='final',content=?,status='completed' WHERE id=?").run(update.content, target.id);
    else put(run.id, 'final', 'final', update.content, 'completed');
    db.prepare("UPDATE conversation_items SET status='completed' WHERE run_id=? AND kind='draft' AND status='running'").run(run.id);
  } else if (update.type === 'run-failed' || update.type === 'run-cancelled' || update.type === 'run-paused') {
    db.prepare("UPDATE conversation_items SET status=? WHERE run_id=? AND status='running'").run(update.status, run.id);
  }
}
export function getConversationNavigation(sessionId: string, before?: number): ConversationNavigationPage {
  if (!getOwnedSessionSummary(undefined, sessionId)) throw new Error('Task not found.');
  // Read bounded previews only; tool output, attachments and execution context stay out of the index.
  const entries = getDb().prepare(`SELECT id AS runId,rowid AS cursor,status,
    COALESCE((SELECT substr(content,1,160) FROM conversation_items WHERE run_id=runs.id AND kind='user' ORDER BY sequence LIMIT 1),'') AS question,
    COALESCE((SELECT substr(content,1,240) FROM conversation_items WHERE run_id=runs.id AND kind='final' ORDER BY sequence DESC LIMIT 1),'') AS answer
    FROM runs WHERE session_id=? AND rowid<?
    AND EXISTS(SELECT 1 FROM conversation_items WHERE run_id=runs.id) ORDER BY rowid DESC LIMIT 101`)
    .all(sessionId, before ?? Number.MAX_SAFE_INTEGER) as ConversationNavigationEntry[];
  return { entries: entries.slice(0,100).reverse(), ...(entries.length > 100 ? { before: entries[99].cursor } : {}) };
}

export function getConversationPage(sessionId: string, before?: number, aroundRunId?: string): ConversationPage {
  if (!getOwnedSessionSummary(undefined, sessionId)) throw new Error('Task not found.');
  if (aroundRunId !== undefined) {
    const target = getDb().prepare(`SELECT rowid AS cursor FROM runs WHERE id=? AND session_id=?
      AND EXISTS(SELECT 1 FROM conversation_items WHERE run_id=runs.id)`).get(aroundRunId, sessionId) as { cursor: number } | undefined;
    if (!target) throw new Error('Conversation round not found in this task.');
    const following = getDb().prepare(`SELECT rowid AS cursor FROM runs WHERE session_id=? AND rowid>=?
      AND EXISTS(SELECT 1 FROM conversation_items WHERE run_id=runs.id) ORDER BY rowid LIMIT 20`).all(sessionId, target.cursor) as Array<{ cursor: number }>;
    // Reuse normal page hydration, keeping the selected round at the beginning when possible.
    before = following[following.length - 1].cursor + 1;
  }
  const db = getDb();
  const rows = db.prepare(`SELECT id, rowid AS cursor, status, created_at AS createdAt,
    updated_at AS updatedAt, started_at AS startedAt, completed_at AS completedAt, error
    FROM runs WHERE session_id=? AND rowid<?
    AND EXISTS(SELECT 1 FROM conversation_items WHERE run_id=runs.id) ORDER BY rowid DESC LIMIT 21`)
    .all(sessionId, before || Number.MAX_SAFE_INTEGER) as Array<ConversationRun & { cursor: number }>;
  if (!rows.length) return { rounds: [] };

  // Only hydrate the displayed rows. Keep the same optional fields as mapRunRowToSummary.
  const rounds = rows.slice(0, 20).reverse().map(({ id, status, createdAt, startedAt, updatedAt, completedAt, error }) => ({
    run: { id, status, createdAt, startedAt: startedAt || undefined, updatedAt,
      completedAt: completedAt || undefined, error: error || undefined },
    items: [] as ConversationItem[]
  }));
  const itemsByRun = new Map(rounds.map(round => [round.run.id, round.items]));
  const ids = [...itemsByRun.keys()];
  const items = db.prepare(`SELECT id, run_id AS runId, sequence, kind, content, status, metadata
    FROM conversation_items WHERE run_id IN (${ids.map(() => '?').join(',')}) ORDER BY run_id, sequence`)
    .iterate(...ids) as Iterable<ConversationItem & { metadata: string | null }>;
  for (const { metadata, ...item } of items) {
    itemsByRun.get(item.runId)!.push(metadata ? { ...item, ...JSON.parse(metadata) } : item);
  }
  return { rounds, ...(rows.length > 20 ? { before: rows[19].cursor } : {}) };
}
export function getConversationDetails(sessionId: string, itemId: string): unknown {
  if (!getOwnedSessionSummary(undefined, sessionId)) throw new Error('Task not found.');
  const row = getDb().prepare('SELECT details FROM conversation_items JOIN runs ON runs.id=conversation_items.run_id WHERE conversation_items.id=? AND runs.session_id=?').get(itemId,sessionId) as { details: string | null } | undefined;
  if (!row) throw new Error('Activity not found in this task.');
  const details = row.details ? JSON.parse(row.details) : {};
  return { output: conversationToolOutput(details.output), error: typeof details.error === 'string' ? details.error : '' };
}
