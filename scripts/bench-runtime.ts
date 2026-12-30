// Pass a trusted local source snapshot containing src/ as the first argument.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import type { ChatMessage } from '../src/main/core/llm/types';

type Api = typeof import('../src/main/core/agent/runtime') & typeof import('../src/main/store/chat') & typeof import('../src/main/store/conversation')
  & typeof import('../src/main/core/context/assembler');
const require = createRequire(import.meta.url);
async function load(root: string, dir: string): Promise<Api> {
  const result = await build({
    stdin: { contents: ['store/chat','store/conversation','core/agent/runtime','core/context/assembler']
      .map(file => `export * from './src/main/${file}'`).join('\n'), resolveDir: path.resolve(root) },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external'
  });
  const mod = { exports: {} };
  new Function('module','require',result.outputFiles[0].text)(mod,
    (id: string) => id === 'electron' ? {app:{getPath:()=>dir}} : require(id));
  return mod.exports as Api;
}

function compare(label: string, read: (api: Api) => unknown) {
  const [before, after] = apis;
  assert.deepStrictEqual(read(before), read(after));
  const times: number[][] = [[],[]];
  for (let i = 0; i < 24; i++) {
    for (const side of i % 2 ? [1,0] : [0,1]) {
      const start = performance.now();
      read(apis[side]);
      if (i >= 3) times[side].push(performance.now() - start);
    }
  }
  const [a,b] = times.map(t => [...t].sort((x,y)=>x-y));
  console.log(label,'P50',a[10].toFixed(4),b[10].toFixed(4),'P95',a[19].toFixed(4),b[19].toFixed(4),'x'+(a[10]/b[10]).toFixed(2));
  console.log('raw-ms', JSON.stringify(times));
}

if (!process.argv[2]) throw new Error('Usage: npm run bench:runtime -- <baseline-directory>');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'kp-messages-'));
const apis: Api[] = [];
try {
  type Runtime = {
    repairToolHistory(runId: string): void;
    buildModelContext(runId: string, sessionId: string): unknown;
    setHistory(history: ChatMessage[]): void;
    getHistory(): ChatMessage[];
  };
  const runtimes = new Map<Api,Runtime>();
  for (const source of [process.argv[2],process.cwd()]) {
    const api = await load(source,path.join(root,String(apis.length)));
    apis.push(api);
    // No model requests, filesystem reads or tool dispatch in these isolated calls.
    const runtime = new api.AgentRuntime({getCapabilities:()=>({contextWindowTokens:512000})} as never,
      {checkFileSystem:()=>false} as never,'');
    runtimes.set(api,runtime as unknown as Runtime);
    api.getDb().exec(`INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','task',1,1);
      INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at)
      VALUES('r','s','a','g','q','running',1,1),('events','s','a','g','q','running',2,2)`);
  }
  console.log(process.version,process.platform,process.arch,apis[0].getDb().prepare('SELECT sqlite_version() version').get(),'21 samples ms before after');
  const call = (id:string) => ({id,function:{name:'probe',arguments:'{}'}});
  let count = 0;
  for (const n of [10,500,5000]) {
    for (const api of apis) {
      const db = api.getDb();
      const insert = db.prepare("INSERT INTO run_steps(id,run_id,step_index,type,status,title,input,output,created_at,updated_at) VALUES(?,'r',?,'tool_result','completed','probe',?,?,1,1)");
      db.transaction(()=>{
        for(let i=count;i<n;i++)insert.run('step'+i,Math.floor(i/2),JSON.stringify({callId:'c'+i,tool:'probe'}),JSON.stringify({data:'x'.repeat(256),i}));
      })();
      const history: ChatMessage[] = [{role:'user',content:'q'}];
      for(let i=0;i<n;i++) {
        history.push({role:'assistant',content:'',tool_calls:[call('c'+i)]},{role:'tool',content:'ok',tool_call_id:'c'+i});
      }
      runtimes.get(api)!.setHistory(history);
    }
    count=n;
    compare('steps-tail-'+n,api=>api.getRunSteps('r',{recentLimit:6}).slice(-6));
    compare('paired-repair-'+n,api=>{
      const rt=runtimes.get(api)!;
      rt.repairToolHistory('r');
      return rt.getHistory();
    });
    compare('prepare-context-'+n,api=>{
      const rt=runtimes.get(api)!;
      rt.repairToolHistory('r');
      return rt.buildModelContext('r','s');
    });
    compare('missing-last-'+n,api=>{
      const rt=runtimes.get(api)!;
      rt.getHistory().pop();
      rt.repairToolHistory('r');
      return rt.getHistory();
    });
  }
  // Mixed model, dispatch and result records, each exchange has an independent ID.
  for (const api of apis) {
    const db=api.getDb();
    db.exec("INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at) VALUES('mixed','s','a','g','q','running',3,3)");
    const stmt=db.prepare("INSERT INTO run_steps(id,run_id,step_index,type,status,title,input,output,metadata,created_at,updated_at) VALUES(?,'mixed',?,?,'completed','probe',?,?,?,1,1)");
    const messages:ChatMessage[]=[{role:'user',content:'q'}];
    db.transaction(()=>{
      for(let i=0;i<1000;i++){
        const id='mix'+i, input=JSON.stringify({callId:id,tool:'probe'});
        stmt.run(id+'m',3*i,'model_call',null,JSON.stringify({toolCallIds:[id],content:'q'.repeat(200)}),null);
        stmt.run(id+'c',3*i+1,'tool_call',input,null,JSON.stringify({callId:id,dispatchStarted:true}));
        stmt.run(id+'r',3*i+2,'tool_result',input,JSON.stringify({i}),null);
        messages.push({role:'assistant',content:'',tool_calls:[call(id)]},{role:'tool',content:JSON.stringify({i}),tool_call_id:id});
      }
    })();
    runtimes.get(api)!.setHistory(messages);
  }
  compare('mixed-prepare-3000',api=>{
    const rt=runtimes.get(api)!;
    rt.repairToolHistory('mixed');
    return rt.buildModelContext('mixed','s');
  });
  compare('mixed-missing-3000',api=>{
    const rt=runtimes.get(api)!;
    rt.getHistory().pop();
    rt.repairToolHistory('mixed');
    return rt.getHistory();
  });
  const events = Array.from({length:100},(_,i)=>({type:'assistant-delta' as const,runId:'events',stepId:'m',delta:'a',content:'a'.repeat(i+1)}));
  // Each repetition starts a fresh draft; replays of shorter prefixes would be stale.
  const serial = new Map<Api, number>();
  compare('delta100',api=>{
    const stepId='chunk'+(serial.get(api)??0);
    serial.set(api,(serial.get(api)??0)+1);
    for (const event of events) api.recordConversationUpdate({...event,stepId});
  });
  assert.deepStrictEqual(apis[0].getConversationPage('s'),apis[1].getConversationPage('s'));
  for (const api of apis) {
    const group = {role:'assistant' as const,content:'',tool_calls:[call('c')]};
    const history:ChatMessage[]=[{role:'user',content:'now'},group,{role:'tool',tool_call_id:'c',content:'a'.repeat(5000)},
      {...group},{role:'tool',tool_call_id:'c',content:'b'}];
    const {metadata:m}=api.assembleRuntimeContext({systemPrompt:'rules',workspace:'',history,maxContextChars:1200});
    console.log('input recent omitted',history.length,m.recentMessageCount,m.omittedMessageCount);
    const delta={...events[0],runId:'r'};
    api.recordConversationUpdate(delta);
    api.recordConversationUpdate({type:'assistant-response',runId:'r',content:'done',status:'completed'});
    api.recordConversationUpdate(delta);
    const items=api.getConversationPage('s').rounds[0].items;
    console.log('late delta',items.map(item=>[item.kind,item.content]));
    if(api===apis[1]){
      assert.equal(m.recentMessageCount+m.omittedMessageCount,history.length);
      assert.equal(items[1].kind,'final');
    }
  }
} finally {
  for (const api of apis) {
    const db=api.getDb();
    const file=db.name;
    db.close();
    if(path.dirname(path.dirname(file))===root){
      fs.unlinkSync(file);
      fs.rmdirSync(path.dirname(file));
    }
  }
  fs.rmdirSync(root);
}
