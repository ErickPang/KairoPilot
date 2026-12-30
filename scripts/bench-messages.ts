// Pass a trusted local source snapshot containing src/ as the first argument.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import type { ChatMessage } from '../src/main/core/llm/types';

type Api = typeof import('../src/main/store/chat') & typeof import('../src/main/store/conversation')
  & typeof import('../src/main/store/taskPages') & typeof import('../src/main/core/context/assembler');
const require = createRequire(import.meta.url);
async function load(root: string, dir: string): Promise<Api> {
  const result = await build({
    stdin: { contents: ['store/chat','store/conversation','store/taskPages','core/context/assembler']
      .map(file => `export * from './src/main/${file}'`).join('\n'), resolveDir: path.resolve(root) },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external'
  });
  const mod = { exports: {} };
  new Function('module','require',result.outputFiles[0].text)(mod,
    (id: string) => id === 'electron' ? {app:{getPath:()=>dir}} : require(id));
  return mod.exports as Api;
}

function compare(label: string, read: (api: Api) => unknown, prepare?: (api: Api) => void) {
  const [before, after] = apis;
  assert.deepStrictEqual(read(before), read(after));
  const times: number[][] = [[],[]];
  for (let i = 0; i < 24; i++) {
    for (const side of i % 2 ? [1,0] : [0,1]) {
      prepare?.(apis[side]);
      const start = performance.now();
      read(apis[side]);
      if (i >= 3) times[side].push(performance.now() - start);
    }
  }
  const [a,b] = times.map(t => [...t].sort((x,y)=>x-y));
  console.log(label,'P50',a[10].toFixed(4),b[10].toFixed(4),'P95',a[19].toFixed(4),b[19].toFixed(4),'x'+(a[10]/b[10]).toFixed(2));
  console.log('raw-ms', JSON.stringify(times));
}

if (!process.argv[2]) throw new Error('Usage: npm run bench:messages -- <baseline-directory>');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'kp-messages-'));
const apis: Api[] = [];
try {
  for (const source of [process.argv[2],process.cwd()]) {
    const api = await load(source,path.join(root,String(apis.length)));
    apis.push(api);
    const db = api.getDb();
    db.exec(`INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','stream',1,1),('mixed','mixed',1,1),('clean','clean',1,1)`);
    const run = db.prepare("INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at,execution_context) VALUES(?,'s','a','g','q','running',1,1,?)");
    for (const size of [0,65536]) run.run('r'+size,JSON.stringify({text:'x'.repeat(size)}));
    const insert = db.prepare('INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,?,?,?,?)');
    db.transaction(()=>{
      for (const id of ['clean','mixed']) for (let i=0;i<1000;i++) {
        const hidden = id==='mixed' && i%10!==0;
        insert.run(id+i,id,hidden?'tool':'user',hidden?'x'.repeat(512):'m'+i,Math.floor(i/4));
      }
    })();
  }
  console.log(process.version,process.platform,process.arch,apis[0].getDb().prepare('SELECT sqlite_version() version').get(),'21 samples ms before after');
  let rejected = 0;
  for (let i = 0; i < 128; i++) {
    const history: ChatMessage[] = [
      {role:'system',content:'prior'},
      {role:'user',content:'old'.repeat(i*6)},
      {role:'assistant',content:'older'},
      {role:'user',content:'任务🙂'.repeat(i+1)},
      {role:'assistant',content:'',tool_calls:[{id:'c',function:{name:'tool',arguments:'{}'}}]},
      {role:'tool',tool_call_id:i%7?'c':'orphan',content:'结'.repeat(i%4?i:5000)}
    ];
    if (i%2) history.push({role:'assistant',content:'answer'});
    const input = {systemPrompt:'rules',workspace:'',history,availableToolsSummary:'test',maxContextChars:[300,1400,4096,24000][i%4]+i*2};
    const results = apis.map(api=>{
      try { return api.assembleRuntimeContext(input); }
      catch (error) {
        if (!(error instanceof Error && error.message.startsWith('CONTEXT_BUDGET_EXCEEDED'))) throw error;
        return error.message;
      }
    });
    assert.deepStrictEqual(results[0],results[1]);
    if (typeof results[0] === 'string') rejected++;
  }
  console.log('context differential',128-rejected,'identical outputs',rejected,'identical budget errors');
  for (const n of [10,100,500,1500]) {
    const history: ChatMessage[] = Array.from({length:n},(_,i)=>({role:i%2?'assistant':'user',content:'任务 '+i+'x'.repeat(80)}));
    for (const limit of n===1500 ? [8192,512000] : [512000]) {
      compare('context-'+n+'-window-'+limit,api=>api.assembleRuntimeContext({systemPrompt:'rules',workspace:'',history,modelContextWindowTokens:limit}));
    }
  }
  for (const size of [0,65536]) {
    const runId = 'r'+size;
    const events = Array.from({length:100},(_,i)=>({type:'assistant-delta' as const,runId,stepId:'m',delta:'a',content:'a'.repeat(i+1)}));
    // Reset only the synthetic draft outside the timer. Shorter prefixes are stale in a live attempt.
    compare('delta100-contextBytes-'+size,api=>{
      for (const event of events) {
        if (api.recordConversationUpdate(event) === false) throw new Error('Unexpected stale delta in benchmark');
      }
    },api=>api.getDb().prepare("UPDATE conversation_items SET content='' WHERE run_id=? AND kind='draft' AND status='running'").run(runId));
    const pages = apis.map(api=>api.getConversationPage('s'));
    assert.deepStrictEqual(pages[0],pages[1]);
  }
  for (const sessionId of ['clean','mixed']) {
    const page = (api:Api)=>api.getSessionMessagePage(undefined,{sessionId,limit:50});
    console.log(sessionId,'first visible counts',...apis.map(api=>page(api).messages.length));
    compare(sessionId+'-first-page-ms',api=>page(api).messages.slice(-5));
    compare(sessionId+'-all-pages',api=>{
      let current = page(api);
      const messages = [...current.messages];
      while(current.nextCursor) {
        current = api.getSessionMessagePage(undefined,{sessionId,limit:50,before:current.nextCursor});
        messages.unshift(...current.messages);
      }
      return messages;
    });
  }
  const writers = apis.map(api=>{
    const db = api.getDb();
    const insert = db.prepare("INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,'s',?,'text',?)");
    let n = 0;
    return db.transaction((role:string)=>{
      for (let i=0;i<100;i++) insert.run('new'+(++n),role,n);
    });
  });
  for (const role of ['user','tool']) compare('insert100-'+role,api=>writers[apis.indexOf(api)](role));
  const oldDb = apis[0].getDb();
  const seed = oldDb.prepare("INSERT INTO messages(id,session_id,role,content,timestamp) VALUES(?,'s',?,'text',?)");
  oldDb.transaction(()=>{
    for (let i=0;i<43000;i++) seed.run('seed'+i,i%2?'user':'tool',i);
  })();
  const bytes = (api:Api)=>Number(api.getDb().pragma('page_count',{simple:true}))*Number(api.getDb().pragma('page_size',{simple:true}));
  oldDb.pragma('wal_checkpoint(TRUNCATE)');
  const dir = path.join(root,'upgrade');
  fs.mkdirSync(dir);
  fs.copyFileSync(oldDb.name,path.join(dir,path.basename(oldDb.name)));
  const upgraded = await load(process.cwd(),dir);
  const start = performance.now();
  const newDb = upgraded.getDb();
  const open = performance.now()-start;
  console.log('upgrade',newDb.prepare('SELECT count(*) AS rows FROM messages').get(),'bytes',bytes(apis[0]),bytes(upgraded),'open+index ms',open.toFixed(3));
  assert.equal(newDb.pragma('integrity_check',{simple:true}),'ok');
  const filename = newDb.name;
  newDb.close();
  fs.unlinkSync(filename);
  fs.rmdirSync(dir);
  for (const api of apis) {
    const event = {type:'assistant-response' as const,runId:'r0',status:'completed' as const,content:'answer'};
    api.recordConversationUpdate(event);
    api.recordConversationUpdate(event);
    const finals = api.getDb().prepare("SELECT id,sequence FROM conversation_items WHERE run_id='r0' AND kind='final'").all();
    console.log('finals',finals);
    if (api === apis[1]) assert.deepStrictEqual(finals,[{id:'r0:message:m',sequence:1}]);
    const page = api.getSessionMessagePage(undefined,{sessionId:'mixed',limit:1});
    console.log('limit1',page.total,page.messages.map(m=>m.content),!!page.nextCursor);
    if (api === apis[1]) assert.deepStrictEqual(page.messages.map(m=>m.content),['m990']);
  }
} finally {
  for (const api of apis) {
    const db = api.getDb();
    const file = db.name;
    db.close();
    if (path.dirname(path.dirname(file))===root) {
      fs.unlinkSync(file);
      fs.rmdirSync(path.dirname(file));
    }
  }
  fs.rmdirSync(root);
}
