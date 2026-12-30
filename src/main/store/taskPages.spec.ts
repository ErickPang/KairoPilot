import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeChatDatabase } from './chatDb';
import { getSessionMessagePage } from './taskPages';

let db: Database.Database;
vi.mock('./chat', () => ({ getDb: () => db }));
beforeEach(() => {
  db = new Database(':memory:');
  initializeChatDatabase(db);
  db.exec("INSERT INTO sessions(id,title,agent_id,created_at,updated_at) VALUES('s','test','a',1,1),('x','other','b',1,1)");
});
afterEach(() => db.close());

it('pages visible rows through hidden stretches and timestamp ties, retaining raw totals', () => {
  const add = db.prepare('INSERT INTO messages(id,session_id,role,content,tool_calls,timestamp) VALUES(?,?,?,?,?,?)');
  const expected: string[] = [];
  for (let i=0; i<235; i++) {
    const session = i%7 ? 's' : 'x';
    const role = ['user','assistant','assistant','tool','system','assistant'][i%6];
    const content = i%6===5 ? ' \n\t' : 'm'+i;
    add.run('id'+i,session,role,content,i%6===2?'[{}]':'[]',Math.floor(i/15));
    if (session==='s' && i%6<2) expected.push(content);
  }
  for (const limit of [1,2,7,50,100]) {
    const actual: string[] = [];
    let page = getSessionMessagePage('a',{sessionId:'s',limit});
    for (let i=0; i<=expected.length; i++) {
      expect(page.total).toBe(201);
      expect(page.messages.length).toBeGreaterThan(0);
      actual.unshift(...page.messages.map(m=>m.content));
      if (!page.nextCursor) break;
      expect(page.messages).toHaveLength(limit);
      page = getSessionMessagePage('a',{sessionId:'s',limit,before:page.nextCursor});
    }
    expect(actual).toEqual(expected);
  }
});

it('rejects stale generations and foreign sessions and terminates on all-hidden history', () => {
  db.exec("INSERT INTO messages(id,session_id,role,content,timestamp) VALUES('t','s','tool','hidden',1)");
  expect(getSessionMessagePage('a',{sessionId:'s'})).toMatchObject({messages:[],total:1});
  expect(getSessionMessagePage('a',{sessionId:'s'}).nextCursor).toBeUndefined();
  expect(()=>getSessionMessagePage('b',{sessionId:'s'})).toThrow('does not belong');
  expect(()=>getSessionMessagePage('a',{sessionId:'s',before:{generation:9,timestamp:1,rowId:1}})).toThrow('HISTORY_CHANGED');
});
