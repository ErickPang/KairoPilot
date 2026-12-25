import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ db: null as unknown as DatabaseSync }));
vi.mock('./chat', () => ({ getDb: () => state.db }));
vi.mock('./taskPages', () => ({ getOwnedSessionSummary: (_: unknown, id: string) => id === 's' ? { id } : null }));
import { setConversationUser, recordConversationUpdate, getConversationPage, getConversationDetails, getConversationNavigation } from './conversation';
beforeEach(() => {
 state.db?.close(); state.db = new DatabaseSync(':memory:');
 state.db.exec(`CREATE TABLE runs(id TEXT PRIMARY KEY,session_id TEXT,user_input TEXT DEFAULT 'read',status TEXT DEFAULT 'completed',created_at INTEGER DEFAULT 1,updated_at INTEGER DEFAULT 1,started_at INTEGER,completed_at INTEGER,error TEXT);INSERT INTO runs(id,session_id) VALUES('r','s');
 CREATE TABLE conversation_items(id TEXT PRIMARY KEY,run_id TEXT,sequence INTEGER,kind TEXT,content TEXT,status TEXT,details TEXT,metadata TEXT,UNIQUE(run_id,sequence));`);
});
describe('persisted conversation', () => {
 it('matches an independent visible-round list across gaps, sessions, pages and every anchor', () => {
  state.db.exec('CREATE INDEX idx_runs_history ON runs(session_id)');
  const run = state.db.prepare('INSERT INTO runs(id,session_id,started_at,completed_at,error) VALUES(?,?,0,7,?)');
  const item = state.db.prepare('INSERT INTO conversation_items VALUES(?,?,?,?,?,?,?,?)');
  const expected: string[] = [];
  for (let i = 1; i <= 237; i++) {
   const id = 'r'+i;
   run.run(id, i%5 ? 's' : 'other', '');
   if (i%17 === 0) continue;
   item.run(id+'f',id,3,'final','answer','completed','{}',null);
   item.run(id+'u',id,0,'user',id,'completed',null,'{"skillMentions":[]}');
   if (i%5) expected.push(id);
  }
  for (const size of [20,100]) {
   let cursor: number | undefined;
   for (let end = expected.length; end > 0; end -= size) {
    const start = Math.max(0,end-size);
    const page = size === 20 ? getConversationPage('s',cursor) : getConversationNavigation('s',cursor);
    const ids = 'rounds' in page ? page.rounds.map(r=>r.run.id) : page.entries.map(e=>e.runId);
    expect(ids).toEqual(expected.slice(start,end));
    cursor = page.before;
    expect(cursor).toBe(start ? Number(expected[start].slice(1))+1 : undefined);
   }
  }
  expected.forEach((id,i)=>{
   const end = Math.min(i+20,expected.length);
   const rounds = getConversationPage('s',undefined,id).rounds;
   expect(rounds.map(r=>r.run.id)).toEqual(expected.slice(end-20,end));
   const {run,items} = rounds.find(r=>r.run.id===id)!;
   expect(run).toStrictEqual({id,status:'completed',createdAt:1,updatedAt:1,startedAt:undefined,completedAt:7,error:undefined});
   expect(items.map(v=>v.id)).toEqual([id+'u',id+'f']);
   expect(items[0].skillMentions).toEqual([]);
   expect(items[1]).not.toHaveProperty('details');
  });
  for (const id of ['r5','r17']) expect(()=>getConversationPage('s',undefined,id)).toThrow('round not found');
 });
 it('returns the sent skill snapshot without needing the current skill catalog', () => {
  const skillMentions = [{ id: 'search', name: '发送时的技能名称' }];
  setConversationUser('r', '/search 今天的新闻', undefined, undefined, skillMentions);
  skillMentions[0].name = '已经改名';
  expect(getConversationPage('s').rounds[0].items[0]).toMatchObject({
   content: '/search 今天的新闻', skillMentions: [{ id: 'search', name: '发送时的技能名称' }]
  });
 });
 it('keeps streaming identity, commentary order and a distinct final across reloads', () => {
  setConversationUser('r','read');
  recordConversationUpdate({type:'assistant-delta',runId:'r',stepId:'m1',delta:'checking',content:'checking'});
  recordConversationUpdate({type:'assistant-message',runId:'r',stepId:'m1',phase:'commentary',content:'checking now'});
  recordConversationUpdate({type:'assistant-delta',runId:'r',stepId:'m2',delta:'answer',content:'answer'});
  recordConversationUpdate({type:'assistant-response',runId:'r',status:'completed',content:'final answer'});
  const items=getConversationPage('s').rounds[0].items;
  expect(items.map(item=>[item.kind,item.content])).toEqual([['user','read'],['commentary','checking now'],['final','final answer']]);
  expect(new Set(items.map(item=>item.id)).size).toBe(3);
  expect(getConversationPage('s').rounds[0].run).not.toHaveProperty('executionContext');
  expect(getConversationPage('s').rounds[0].run).not.toHaveProperty('goal');
 });
 it('preserves an interrupted attempt separately from a successful retry across reloads', () => {
  recordConversationUpdate({type:'assistant-delta',runId:'r',stepId:'m',delta:'partial',content:'partial'});
  recordConversationUpdate({type:'assistant-message',runId:'r',stepId:'m',phase:'commentary',content:'partial',status:'failed'});
  recordConversationUpdate({type:'assistant-delta',runId:'r',stepId:'m:attempt:2',delta:'answer',content:'answer'});
  recordConversationUpdate({type:'assistant-response',runId:'r',status:'completed',content:'answer'});
  expect(getConversationPage('s').rounds[0].items.slice(1).map(item=>[item.content,item.status,item.kind])).toEqual([
   ['partial','failed','commentary'],['answer','completed','final']
  ]);
 });
 it('updates a failed tool once and keeps a retry separate, with task-scoped lazy details', () => {
  recordConversationUpdate({type:'tool-call',runId:'r',callId:'c1',tool:'load_skill',args:{name:'skill'}});
  recordConversationUpdate({type:'tool-error',runId:'r',callId:'c1',tool:'load_skill',error:'bad argument'});
  recordConversationUpdate({type:'tool-call',runId:'r',callId:'c2',tool:'load_skill',args:{name:'skill'}});
  recordConversationUpdate({type:'tool-result',runId:'r',callId:'c2',tool:'load_skill',result:'loaded'});
  const tools=getConversationPage('s').rounds[0].items.filter(item=>item.kind==='tool');
  expect(tools.map(item=>item.status)).toEqual(['failed','completed']);
  expect(tools[0]).not.toHaveProperty('details');
  expect(tools[1].activity).toEqual({action:'tool',target:'load_skill skill',icon:'tool'});
  expect(getConversationDetails('s',tools[1].id)).toEqual({output:'loaded',error:''});
  expect(getConversationDetails('s',tools[0].id)).toEqual({output:'',error:'bad argument'});
  expect(()=>getConversationDetails('foreign',tools[0].id)).toThrow();
 });
});


describe('conversation navigation', () => {
 function seed(count: number) {
  const insert = state.db.prepare("INSERT INTO runs(id,session_id) VALUES(?,'s')");
  for (let index = 1; index <= count; index++) { insert.run(`r${index}`); setConversationUser(`r${index}`, `Question ${index}`); }
 }
 it('pages bounded previews in chronological order without exposing details or attachment metadata', () => {
  seed(125);
  state.db.prepare("UPDATE conversation_items SET content=?,details=?,metadata=? WHERE id='r125:user'").run('Q'.repeat(500), 'SECRET_DETAILS', JSON.stringify({ attachments: [{ name: 'SECRET_ATTACHMENT' }] }));
  state.db.prepare("INSERT INTO conversation_items VALUES('f','r125',1,'final',?,'completed',NULL,NULL)").run('A'.repeat(500));
  const page = getConversationNavigation('s');
  expect(page.entries).toHaveLength(100);
  expect(page.entries[0].runId).toBe('r26');
  expect(page.entries[page.entries.length - 1]).toMatchObject({ runId: 'r125', question: 'Q'.repeat(160), answer: 'A'.repeat(240) });
  expect(JSON.stringify(page)).not.toContain('SECRET');
  const older = getConversationNavigation('s', page.before);
  expect(older.entries).toHaveLength(25);
  expect(older.entries.map(entry => entry.runId)).not.toContain('r26');
  expect(older.before).toBeUndefined();
 });
 it('loads a selected old round and its following context without rendering the entire history', () => {
  seed(65);
  expect(getConversationPage('s').rounds[0].run.id).toBe('r46');
  const selected = getConversationPage('s', undefined, 'r5');
  expect(selected.rounds).toHaveLength(20);
  expect(selected.rounds[0].run.id).toBe('r5');
  expect(selected.rounds[selected.rounds.length - 1]?.run.id).toBe('r24');
  expect(getConversationPage('s', selected.before).rounds.map(round => round.run.id)).toEqual(['r1','r2','r3','r4']);
  expect(getConversationPage('s', undefined, 'r65').rounds.slice(-1)[0]?.run.id).toBe('r65');
 });
 it('rejects a foreign or empty round even when the session itself is valid', () => {
  state.db.prepare("INSERT INTO runs(id,session_id) VALUES('foreign','other')").run();
  setConversationUser('foreign','private');
  expect(() => getConversationNavigation('other')).toThrow('Task not found');
  expect(() => getConversationPage('s',undefined,'foreign')).toThrow('not found in this task');
  expect(() => getConversationPage('s',undefined,'r')).toThrow('not found in this task');
  expect(getConversationNavigation('s').entries).toEqual([]);
 });
});

it('replays a promoted draft without consuming another draft or overwriting user metadata', () => {
 setConversationUser('r','explicit',undefined,undefined,[{id:'a',name:'skill'}]);
 for (const stepId of ['old','current']) {
  recordConversationUpdate({type:'assistant-delta',runId:'r',stepId,content:stepId,delta:stepId});
 }
 const response = {type:'assistant-response' as const,runId:'r',status:'completed' as const,content:'done'};
 recordConversationUpdate(response);
 const first = getConversationPage('s');
 recordConversationUpdate(response);
 expect(getConversationPage('s')).toStrictEqual(first);
 expect(first.rounds[0].items.map(item=>[item.id,item.kind])).toEqual([
  ['r:user','user'],['r:message:old','draft'],['r:message:current','final']
 ]);
 expect(first.rounds[0].items[0].skillMentions).toEqual([{id:'a',name:'skill'}]);
});

it('ignores missing runs and preserves the fallback final identity without a draft', () => {
 const response = {type:'assistant-response' as const,runId:'r',status:'completed' as const,content:'done'};
 recordConversationUpdate({...response,runId:'missing'});
 expect(state.db.prepare('SELECT * FROM conversation_items').all()).toHaveLength(0);
 recordConversationUpdate(response);
 recordConversationUpdate(response);
 expect(getConversationPage('s').rounds[0].items.map(item=>[item.id,item.content])).toEqual([
  ['r:user','read'],['r:final','done']
 ]);
});

it('keeps the final answer across every delivery order of two prefixes and the terminal event', () => {
 const permutations = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
 for (const order of permutations) {
  const runId = order.join('');
  state.db.prepare("INSERT INTO runs(id,session_id) VALUES(?,'s')").run(runId);
  const events = [
   ...['a','ab'].map(content=>({type:'assistant-delta' as const,runId,stepId:'m',content,delta:'a'})),
   {type:'assistant-response' as const,runId,status:'completed' as const,content:'done'}
  ];
  for (const index of order) recordConversationUpdate(events[index]);
  const page = getConversationPage('s');
  expect(page.rounds[page.rounds.length-1].items.map(item=>[item.kind,item.content])).toEqual([['user','read'],['final','done']]);
  expect(recordConversationUpdate({runId,type:'assistant-delta',stepId:'late',delta:'late',content:'late'})).toBe(false);
  expect(recordConversationUpdate({type:'assistant-message',runId,stepId:'m',phase:'draft',content:'stale'})).toBe(false);
  expect(getConversationPage('s')).toEqual(page);
 }
});

it('accepts only extensions of a live draft and keeps interrupted attempts closed', () => {
 const delta = {type:'assistant-delta' as const,runId:'r',stepId:'m',delta:'b',content:'ab'};
 recordConversationUpdate(delta);
 for (const content of ['a','ab','xyz']) expect(recordConversationUpdate({...delta,content})).toBe(false);
 recordConversationUpdate({...delta,content:'abc'});
 expect(getConversationPage('s').rounds[0].items[1].content).toBe('abc');
 recordConversationUpdate({type:'run-paused',runId:'r',status:'paused',error:'pause'});
 expect(recordConversationUpdate({...delta,content:'abcd'})).toBe(false);
 recordConversationUpdate({...delta,stepId:'retry',content:'retry'});
 expect(getConversationPage('s').rounds[0].items.slice(1).map(item=>item.content)).toEqual(['abc','retry']);
});

it('isolates two steps with a shared provider ID and handles a late tool start', () => {
 const event = {runId:'r',callId:'shared',tool:'load_skill'};
 recordConversationUpdate({...event,stepId:'a',type:'tool-result',result:'first'});
 recordConversationUpdate({...event,stepId:'a',type:'tool-call',args:{name:'alpha'}});
 recordConversationUpdate({...event,stepId:'b',type:'tool-error',error:'second'});
 recordConversationUpdate({...event,stepId:'b',type:'tool-result',result:'stale'});
 const tools = getConversationPage('s').rounds[0].items.filter(item=>item.kind==='tool');
 expect(tools.map(item=>item.status)).toEqual(['completed','failed']);
 expect(tools[0].activity?.target).toContain('alpha');
 expect(getConversationDetails('s',tools[0].id)).toEqual({output:'first',error:''});
 expect(getConversationDetails('s',tools[1].id)).toEqual({output:'',error:'second'});
});
