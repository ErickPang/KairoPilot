// Node 24, synthetic SQLite/WAL files only. Baseline and candidate use the same dependencies.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import type Database from 'better-sqlite3';

type Store = typeof import('../src/main/store/chat') & typeof import('../src/main/store/conversation')
  & typeof import('../src/main/store/taskPages') & typeof import('../src/main/store/chatDb');
const baseline = '1e11a8088292f88f0e410228a23bf9beb508e425';
const require = createRequire(import.meta.url);
const samples = 31;
async function bundle(old: boolean) {
  const result = await build({
    stdin: { contents: ['chat','conversation','taskPages','chatDb'].map(name =>
      `export * from './src/main/store/${name}'`).join('\n'), resolveDir: process.cwd() },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    plugins: old ? [{ name: 'baseline', setup(builder) {
      builder.onLoad({ filter: /[/\\]src[/\\].*\.ts$/ }, ({path:file}) => {
        const relative = path.relative(process.cwd(),file).split(path.sep).join('/');
        return { contents: execFileSync('git',['show',baseline+':'+relative],{encoding:'utf8'}), loader:'ts' };
      });
    }}] : []
  });
  const load = new Function('module','require',result.outputFiles[0].text);
  return (dir: string): Store => {
    const mod = {exports:{}};
    load(mod,(id:string)=>id==='electron'?{app:{getPath:()=>dir}}:require(id));
    return mod.exports as Store;
  };
}
function writer(db:Database.Database) {
  const run=db.prepare("INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at) VALUES(?,?,'a','goal','input','completed',?,?)");
  const item=db.prepare("INSERT INTO conversation_items(id,run_id,sequence,kind,content,status) VALUES(?,?,?,?,?,'completed')");
  return db.transaction((start:number,end:number)=>{
    for(let i=start;i<=end;i++){
      const id='r'+i;
      run.run(id,i%5?'s':'x',i,i);
      if(i%17){
        item.run(id+':u',id,0,'user','q'+i);
        item.run(id+':f',id,1,'final','a'+i);
      }
    }
  });
}
function timed(fn:()=>unknown) {
  const start=performance.now();fn();return performance.now()-start;
}
function compare(label:string, a:(i:number)=>unknown,b:(i:number)=>unknown){
  const left:number[]=[],right:number[]=[];
  for(let i=0;i<samples+4;i++){
    const order=i%2 ? [1,0] : [0,1];
    for(const side of order){
      const ms=timed(()=>side?b(i):a(i));
      if(i>=4)(side?right:left).push(ms);
    }
  }
  for(const times of [left,right])times.sort((x,y)=>x-y);
  console.log(label,'P50',left[15].toFixed(4),right[15].toFixed(4),'P95',left[29].toFixed(4),right[29].toFixed(4),'x'+(left[15]/right[15]).toFixed(2));
  console.log('raw-ms',JSON.stringify([left,right]));
}
function inspect(store:Store){
  const db=store.getDb();
  const prepare=db.prepare.bind(db);
  const sql:string[]=[];
  db.prepare=new Proxy(prepare,{apply(target,self,args){sql.push(args[0]);return Reflect.apply(target,self,args);}});
  try {store.getConversationPage('s');} finally {db.prepare=prepare;}
  const query=sql.find(s=>s.includes('rowid AS cursor'))!;
  const plan=prepare('EXPLAIN QUERY PLAN '+query).all('s',Number.MAX_SAFE_INTEGER) as {detail:string}[];
  console.log('page prepares',sql.length,plan.map(row=>row.detail).join(' | '));
}
const old=await bundle(true),current=await bundle(false);
console.log('baseline',baseline,'node',process.version,os.platform(),os.arch(), 'samples',samples,'ms before after');
for(const n of [1000,50000,200000]){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kp-history-'));
  const a=old(path.join(root,'a')),b=current(path.join(root,'b'));
  const db=a.getDb();
  let candidate:Database.Database|undefined;
  try {
    db.exec("INSERT INTO sessions(id,title,created_at,updated_at) VALUES('s','Test',1,2),('x','Other',1,1)");
    writer(db)(1,n);
    db.pragma('wal_checkpoint(TRUNCATE)');
    fs.mkdirSync(path.join(root,'b'));
    fs.copyFileSync(db.name,path.join(root,'b','kairopilot.db'));
    const open=timed(()=>{candidate=b.getDb();});
    const next=b.getDb();
    const bytes=(d:Database.Database)=>Number(d.pragma('page_count',{simple:true}))*Number(d.pragma('page_size',{simple:true}));
    console.log('rows',n,'SQLite',db.prepare('SELECT sqlite_version() AS version').get(),'bytes',bytes(db),bytes(next),'upgrade+open ms',open.toFixed(2));
    inspect(a);inspect(b);
    const reads={
      navigation:(s:Store)=>s.getConversationNavigation('s'),
      page:(s:Store)=>s.getConversationPage('s'),
      around:(s:Store)=>s.getConversationPage('s',undefined,'r501')
    };
    for(const [label,read] of Object.entries(reads)){
      assert.deepStrictEqual(read(a),read(b));
      compare(label,()=>read(a),()=>read(b));
    }
    const insert=(d:Database.Database)=>{
      const write=writer(d);
      return (i:number)=>write(n+100*i+1,n+100*i+100);
    };
    compare('insert100',insert(db),insert(next));
    const update=(d:Database.Database)=>{
      const stmt=d.prepare('UPDATE runs SET updated_at=? WHERE id=?');
      return d.transaction((i:number)=>{for(let j=1;j<=100;j++)stmt.run(n+10000+i,'r'+j);});
    };
    compare('update100',update(db),update(next));
    for(const d of [db,next])d.exec("UPDATE runs SET created_at=999999,updated_at=999999 WHERE id IN ('r1','r2'); UPDATE runs SET status='failed' WHERE id='r2'");
    for(const s of [a,b])console.log('tie',s.getLatestRun('s')?.id,s.getOwnedSessionSummary(undefined,'s')?.runStatus);
    assert.equal(b.getLatestRun('s')?.id,'r2');
  } finally {
    candidate?.close();db.close();
    for(const sub of ['a','b']){
      const dir=path.join(root,sub);
      if(!fs.existsSync(dir))continue;
      for(const suffix of ['','-wal','-shm']){
        const file=path.join(dir,'kairopilot.db'+suffix);
        if(fs.existsSync(file))fs.unlinkSync(file);
      }
      fs.rmdirSync(dir);
    }
    fs.rmdirSync(root);
  }
}
