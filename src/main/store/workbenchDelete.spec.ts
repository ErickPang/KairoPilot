import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeChatDatabase } from './chatDb';
import { getSessionAttachmentUploadDir } from './attachments';
import { getActiveSessionSummary, querySessionPage } from './taskPages';
import { cleanupDeletedProjectUploads, deleteProject, getProject, insertProject } from './workbench';

let db: Database.Database;
let directory: string;
let projectRoot: string;
let managementRoot: string;
vi.mock('./chat', () => ({ getDb: () => db }));

function openDatabase() {
  db = new Database(path.join(directory, 'workbench.db'));
  db.pragma('foreign_keys = ON');
  initializeChatDatabase(db);
}

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-project-delete-')));
  projectRoot = path.join(directory, 'project');
  managementRoot = path.join(directory, 'workbench');
  fs.mkdirSync(projectRoot);
  fs.writeFileSync(path.join(projectRoot, 'notes.txt'), 'keep original');
  openDatabase();
  const addProject = db.prepare('INSERT INTO projects (id,name,root_path,created_at,previous_project_id) VALUES (?, ?, ?, 1, ?)');
  addProject.run('first', 'First', projectRoot, null);
  addProject.run('other', 'Other project sharing folder', projectRoot, 'first');
  db.exec(`
    INSERT INTO project_memories VALUES ('memory','first','{}');
    INSERT INTO project_memory_settings VALUES ('first',1,1);
    INSERT INTO sessions (id,title,created_at,updated_at,project_id,archived_at)
      VALUES ('open','Old history',1,1,'first',NULL), ('archived','Old history archived',1,1,'first',2),
             ('independent','Keep independent',1,1,NULL,NULL), ('other-task','Keep other',1,1,'other',NULL);
    INSERT INTO messages (id,session_id,role,content,timestamp) VALUES ('message','open','user','Old history message',1);
    INSERT INTO runs (id,session_id,agent_id,goal,user_input,status,created_at,updated_at)
      VALUES ('run','archived','workbench','Old result','','completed',1,1);
    INSERT INTO task_drafts VALUES ('open',1,'{}');
    INSERT INTO app_state VALUES ('active_session_id:workbench','open');
    CREATE TABLE audit_logs (session_id TEXT, run_id TEXT);
    INSERT INTO audit_logs VALUES ('open',NULL), (NULL,'run'), ('other-task',NULL);
  `);
  db.prepare('INSERT INTO project_authorizations VALUES (?,?,1)').run('first', projectRoot);
  for (const id of ['open', 'archived', 'other-task']) {
    const uploads = getSessionAttachmentUploadDir(managementRoot, id);
    fs.mkdirSync(uploads, { recursive: true });
    fs.writeFileSync(path.join(uploads, 'upload.txt'), 'uploaded copy');
  }
});
afterEach(() => {
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('permanent project deletion', () => {
  it('clears open and archived history and retains source files across restart and same-folder creation', async () => {
    expect(deleteProject('first', managementRoot).sort()).toEqual(['archived','open']);
    db.close();
    openDatabase();
    expect(await cleanupDeletedProjectUploads()).toBe(true);
    expect(getProject('first')).toBeUndefined();
    expect(getProject('other')?.previousProjectId).toBeNull();
    expect(querySessionPage(undefined, { filter: 'all', search: 'Old history' }).total).toBe(0);
    expect(querySessionPage(undefined, { filter: 'all' }).items.map(item => item.id).sort()).toEqual(['independent','other-task']);
    expect(getActiveSessionSummary(undefined)?.id).toBe('other-task');
    for (const table of ['messages','runs','task_drafts','project_memories','project_memory_settings','project_authorizations','app_state']) {
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()).toBe(0);
    }
    expect(db.prepare('SELECT session_id FROM audit_logs').pluck().all()).toEqual(['other-task']);
    for (const id of ['open','archived']) expect(fs.existsSync(getSessionAttachmentUploadDir(managementRoot, id))).toBe(false);
    expect(fs.existsSync(path.join(getSessionAttachmentUploadDir(managementRoot, 'other-task'), 'upload.txt'))).toBe(true);
    const recreated = insertProject('First', projectRoot, 'workbench');
    expect(recreated.id).not.toBe('first');
    expect(querySessionPage(undefined, { projectId: recreated.id, filter: 'all' }).total).toBe(0);
    expect(fs.readFileSync(path.join(projectRoot,'notes.txt'),'utf8')).toBe('keep original');
  });

  it('rolls back history deletion and pending file cleanup when the transaction fails', async () => {
    db.exec("CREATE TRIGGER reject_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT,'test rollback'); END");
    expect(() => deleteProject('first', managementRoot)).toThrow('test rollback');
    expect(await cleanupDeletedProjectUploads()).toBe(true);
    expect(querySessionPage(undefined, { projectId: 'first', filter: 'all' }).total).toBe(2);
    expect(fs.existsSync(path.join(getSessionAttachmentUploadDir(managementRoot, 'open'), 'upload.txt'))).toBe(true);
  });
});
