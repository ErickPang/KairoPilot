import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ db: null as unknown as DatabaseSync }));
vi.mock('../store/chat', () => ({ getDb: () => state.db }));
import { getUsageOverview } from './usageOverviewService';
afterEach(() => state.db?.close());

describe('reported extra model-attempt usage', () => {
  it('attributes failed-attempt usage to the main task once, with project filtering', () => {
    state.db = new DatabaseSync(':memory:');
    state.db.exec(`CREATE TABLE sessions(id TEXT,project_id TEXT); INSERT INTO sessions VALUES('s','p'),('other','q');
      CREATE TABLE messages(role TEXT,content TEXT,timestamp INTEGER,usage TEXT,tool_calls TEXT,model TEXT,session_id TEXT);
      CREATE TABLE auxiliary_usage(purpose TEXT,timestamp INTEGER,usage TEXT,model TEXT,session_id TEXT);
      CREATE TABLE runs(id TEXT,created_at INTEGER,session_id TEXT);
      INSERT INTO runs VALUES('actual-run',1,'s'),('fork:inherited',1,'s');`);
    const now = Date.now();
    const usage = (total: number) => JSON.stringify({ prompt_tokens: total - 1, completion_tokens: 1, total_tokens: total });
    state.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run('assistant', 'success', now, usage(10), null, 'model', 's');
    const add = state.db.prepare('INSERT INTO auxiliary_usage VALUES(?,?,?,?,?)');
    add.run('main-attempt:failed', now, usage(3), 'model', 's');
    add.run('delegation', now, usage(7), 'model', 's');
    add.run('project-memory', now, usage(2), 'model', 's');
    add.run('main-attempt:other', now, usage(90), 'model', 'other');
    const result = getUsageOverview('p');
    expect(result.sources).toEqual({ main: 13, delegation: 7, memory: 2 });
    expect(result.totals).toMatchObject({ totalTokens: 22, records: 4, runCount: 1 });
  });
});
