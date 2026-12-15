import { randomUUID } from 'node:crypto';
import { createSession, getDb, getLatestContextSnapshot, getSessionById, updateSessionMessages } from '../store/chat';
import { contextForProjectSession, executionAgentForTask } from './projectService';
import { requireTask, settingsForTask, initializeIndependentDirectory } from './taskSettingsService';
import type { ChatMessage } from '../core/llm/types';

/** An inert completed prefix; live approvals, tool capabilities, jobs and snapshots never transfer. */
export function forkConversation(sessionId: string, throughRunId: string) {
  const source = requireTask(sessionId);
  executionAgentForTask(source);
  const context = contextForProjectSession(source.projectId);
  const db = getDb();
  const target = db.prepare("SELECT rowid AS position FROM runs WHERE id=? AND session_id=? AND status='completed'").get(throughRunId, sessionId) as { position: number } | undefined;
  if (!target) throw new Error('Choose a completed round from this conversation.');
  const rounds = db.prepare('SELECT id FROM runs WHERE session_id=? AND rowid<=? ORDER BY rowid').all(sessionId, target.position) as Array<{ id: string }>;
  if (rounds.length > 2000) throw new Error('This prefix is too large to fork safely. Choose an earlier round.');
  const snapshot = getLatestContextSnapshot<{ history?: ChatMessage[] }>(throughRunId);
  return db.transaction(() => {
    const previous = db.prepare('SELECT value FROM app_state WHERE key=?').get('active_session_id:workbench') as { value: string } | undefined;
    const child = createSession(`${source.title.slice(0, 290)} · 分支`, 'workbench', { ...context, executionSettings: settingsForTask(source) });
    if (!source.projectId) initializeIndependentDirectory(child.id);
    const fallback: ChatMessage[] = [];
    for (const round of rounds) {
      const id = `fork:${randomUUID()}`;
      db.prepare(`INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,error,created_at,updated_at,started_at,completed_at)
        SELECT ?,?,'workbench',goal,user_input,CASE WHEN status IN ('completed','failed','cancelled') THEN status ELSE 'cancelled' END,error,created_at,updated_at,started_at,completed_at FROM runs WHERE id=?`).run(id, child.id, round.id);
      const items = db.prepare('SELECT sequence,kind,content,status,details,metadata FROM conversation_items WHERE run_id=? ORDER BY sequence').all(round.id) as Array<{ sequence: number; kind: string; content: string; status: string; details: string | null; metadata: string | null }>;
      for (const item of items) {
        const metadata = item.metadata ? JSON.parse(item.metadata) : {};
        delete metadata.attachments; delete metadata.references;
        db.prepare('INSERT INTO conversation_items(id,run_id,sequence,kind,content,status,details,metadata) VALUES(?,?,?,?,?,?,?,?)').run(`${id}:${item.sequence}`, id, item.sequence, item.kind, item.content, item.status === 'running' ? 'cancelled' : item.status, item.details, JSON.stringify({ ...metadata, inherited: true }));
        if (item.kind === 'user' || item.kind === 'final') fallback.push({ role: item.kind === 'user' ? 'user' : 'assistant', content: item.content });
      }
    }
    const history = (snapshot?.history || fallback).filter(message => message.role !== 'system').map(message => {
      const copied = { ...message }; delete copied.usage; delete copied.attachments; delete copied.references; return copied;
    });
    history.push({ role: 'user', content: '分支背景：以上是历史副本，不代表本会话已执行操作或已获得批准。附件、引用、运行授权和后台任务没有复制。项目会话沿用项目目录；未关联项目的分支使用新的空目录，原文件未复制。后续操作应重新核实当前文件。', timestamp: Date.now() });
    updateSessionMessages(child.id, history);
    db.prepare('INSERT INTO app_state(key,value) VALUES(?,?)').run(`fork-origin:${child.id}`, JSON.stringify({ sessionId, throughRunId }));
    if (previous) db.prepare('INSERT OR REPLACE INTO app_state(key,value) VALUES(?,?)').run('active_session_id:workbench', previous.value);
    else db.prepare('DELETE FROM app_state WHERE key=?').run('active_session_id:workbench');
    return getSessionById(child.id)!;
  })();
}
