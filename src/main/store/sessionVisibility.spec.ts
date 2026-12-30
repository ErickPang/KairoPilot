import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeChatDatabase } from './chatDb';
import { querySessionPage } from './taskPages';

let db: Database.Database;
vi.mock('./chat', () => ({ getDb: () => db }));
beforeEach(() => { db = new Database(':memory:'); initializeChatDatabase(db); });
afterEach(() => db.close());
function session(id: string, title = 'New Chat', updatedAt = 1) {
  db.prepare('INSERT INTO sessions(id,title,agent_id,created_at,updated_at) VALUES(?,?,?,1,?)').run(id, title, 'workbench', updatedAt);
}
function run(sessionId: string, status: string) {
  db.prepare('INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at) VALUES(?,?,?,\'\',\'\',?,1,1)').run(`run-${sessionId}`, sessionId, 'workbench', status);
}

describe('conversation navigation visibility', () => {
  it('retains deliberately pinned blank conversations while still hiding unused placeholders', () => {
    session('pinned'); session('unused');
    db.prepare('INSERT INTO app_state VALUES(?,?)').run('nav:pin:pinned','123');
    const page = querySessionPage(undefined, { filter: 'open', hideEmpty: true, includeAttention: true });
    expect(page.items.map(item => item.id)).toEqual(['pinned']);
    expect(page.attentionItems).toEqual([expect.objectContaining({ id: 'pinned', pinnedAt: 123 })]);
  });
  it('hides only unused placeholders while retaining drafts, references, uploads, queued work and runs', () => {
    for (const id of ['empty', 'blank-draft', 'draft', 'draft-reference', 'draft-upload', 'invalid-draft', 'message', 'reference', 'upload', 'queued', 'run']) session(id);
    session('renamed', 'A deliberately named conversation');
    const draft = db.prepare('INSERT INTO task_drafts VALUES(?,1,?)');
    for (const [id, data] of [
      ['blank-draft', '{"input":"  ","referenceIds":[],"attachmentIds":[]}'],
      ['draft', '{"input":"unfinished"}'], ['draft-reference', '{"referenceIds":["r"]}'],
      ['draft-upload', '{"attachmentIds":["a"]}'], ['invalid-draft', 'unreadable draft']
    ]) draft.run(id, data);
    db.exec(`
      INSERT INTO messages(id,session_id,role,content,timestamp) VALUES('m','message','user','hello',1);
      INSERT INTO context_references VALUES('r','reference','{}');
      INSERT INTO message_attachments(id,session_id,name,mime_type,size,kind,stored_path,content_hash,created_at) VALUES('a','upload','file','text/plain',1,'file','/fixture','hash',1);
      INSERT INTO task_message_queue VALUES('q','queued',1,1,'queued',1,'{}');
    `);
    run('run', 'completed');
    const hidden = querySessionPage(undefined, { filter: 'open', hideEmpty: true });
    expect(hidden.items.map(item => item.id).sort()).toEqual(['draft','draft-reference','draft-upload','invalid-draft','message','queued','reference','renamed','run','upload']);
    expect(querySessionPage(undefined, { filter: 'open', hideEmpty: true, includeSessionId: 'empty' }).items.some(item => item.id === 'empty')).toBe(true);
    expect(querySessionPage(undefined, { filter: 'all' }).total).toBe(12);
  });

  it('keeps selected and waiting conversations available beyond the first page without changing its cursor', () => {
    for (let index = 0; index < 4; index += 1) session(`new-${index}`, `Conversation ${index}`, 10 + index);
    session('waiting'); run('waiting', 'waiting_approval');
    session('selected');
    const first = querySessionPage(undefined, { filter: 'open', hideEmpty: true, includeAttention: true, includeSessionId: 'selected', limit: 2 });
    expect(first.items.map(item => item.id)).toEqual(['new-3','new-2']);
    expect(first.attentionItems?.map(item => item.id).sort()).toEqual(['selected','waiting']);
    const next = querySessionPage(undefined, { filter: 'open', hideEmpty: true, includeSessionId: 'selected', limit: 2, before: first.nextCursor });
    expect(next.items.map(item => item.id)).toEqual(['new-1','new-0']);
    expect(querySessionPage(undefined, { filter: 'archived', hideEmpty: true, includeAttention: true, includeSessionId: 'selected' }).attentionItems).toEqual([]);
    expect(querySessionPage(undefined, { search: 'no match', includeAttention: true }).attentionItems).toEqual([]);
  });
});
