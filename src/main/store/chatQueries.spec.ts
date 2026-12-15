import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createRunStep, getAgentStats, getDb, getRunSteps, getTokenUsageDetails, updateRunStep } from './chat';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
beforeAll(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-query-'));
  getDb().exec(`
    INSERT INTO sessions(id,title,agent_id,created_at,updated_at) VALUES('s','fixture','workbench',1,1);
    INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at)
      VALUES('r','s','workbench','','','running',1,1);
  `);
});
afterAll(() => { getDb().close(); fs.rmSync(state.root, { recursive: true, force: true }); });

it('returns one step per write while preserving activity and partial patch semantics', () => {
  const db = getDb();
  const before = db.prepare("SELECT activity_version AS n FROM sessions WHERE id='s'").get() as { n: number };
  const prepare = vi.spyOn(db, 'prepare');
  const first = createRunStep('r', 'tool_call', 'first', { input: { x: 1 }, error: 'old' });
  const second = createRunStep('r', 'tool_result', 'second');
  expect(second.stepIndex).toBe(first.stepIndex + 1);
  const updated = updateRunStep(first.id, { output: { y: 2 }, error: null });
  expect(updated).toMatchObject({ input: { x: 1 }, output: { y: 2 }, error: undefined });
  expect(updateRunStep('missing', {})).toBeNull();
  expect(prepare.mock.calls.some(([sql]) => /FROM run_steps\s+WHERE run_id = \?\s+ORDER BY step_index/i.test(sql))).toBe(false);
  prepare.mockRestore();
  expect(getRunSteps('r')).toEqual([updated, second]);
  expect(db.prepare("SELECT activity_version AS n FROM sessions WHERE id='s'").get()).toEqual({ n: before.n + 3 });
});

it('groups usage independently of page size while preserving filters and auxiliary charges', () => {
  const db = getDb();
  db.exec(`
    INSERT INTO messages(id,session_id,role,content,model,usage,tool_calls,timestamp) VALUES
      ('a','s','assistant','answer','m','{"prompt_tokens":3,"total_tokens":3}',NULL,5),
      ('b','s','assistant','again','m','{"completion_tokens":2,"total_tokens":2}',NULL,4),
      ('c','s','user','request','m','{"total_tokens":1}',NULL,3),
      ('d','s','assistant','bad','m','invalid',NULL,2),
      ('e','s','assistant','tool','m','{"total_tokens":99}','[{}]',1),
      ('f','s','assistant',char(10),'m','{"total_tokens":100}',NULL,1);
    INSERT INTO auxiliary_usage VALUES('g','r','s','delegation','n','{"total_tokens":4}',6);
  `);
  const result = getTokenUsageDetails({ sessionId: 's', pageSize: 1 });
  expect(result.items.map(row => row.id)).toEqual(['g']);
  expect(result.aggregations).toMatchObject({
    totalRecords: 4, totalTokens: 10, promptTokens: 3, completionTokens: 2,
    models: [{ value: 'm', count: 3, totalTokens: 6 }, { value: 'n', count: 1, totalTokens: 4 }],
    roles: [{ value: 'assistant', count: 3, totalTokens: 9 }, { value: 'user', count: 1, totalTokens: 1 }]
  });
  expect(getTokenUsageDetails({ page: 2, pageSize: 1 }).items[0]).toMatchObject({ id: 'a', content: 'answer' });
  expect(getTokenUsageDetails({ search: 'delegation', model: 'n', role: 'assistant' }).aggregations.totalTokens).toBe(4);
  expect(getTokenUsageDetails({ sessionId: 'missing' })).toMatchObject({ total: 0, items: [], aggregations: { totalRecords: 0, totalTokens: 0 } });
  expect(getTokenUsageDetails({ search: 'again' }).aggregations.totalTokens).toBe(2);
  expect(getAgentStats()[0]).toMatchObject({ totalMessages: 4, totalTokens: 10, totalSessions: 1 });
});
