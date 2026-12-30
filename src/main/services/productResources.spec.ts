import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {initializeChatDatabase} from '../store/chatDb';
const state=vi.hoisted(()=>({root:'',db:null as unknown as Database.Database}));
vi.mock('electron',()=>({app:{getPath:()=>state.root}}));
vi.mock('../store/chat',()=>({getDb:()=>state.db,getRunById:(id:string)=>{const row=state.db.prepare('SELECT * FROM runs WHERE id=?').get(id) as Record<string,unknown>|undefined;return row?{id:row.id,sessionId:row.session_id,status:row.status,executionContext:JSON.parse(String(row.execution_context||'{}'))}:null;}}));
import {previewStorageCleanup,cleanStorageSnapshots} from './storageMaintenance';
import {saveExecutionLimits} from './executionLimits';
import {setWorkbenchShuttingDown,withTaskExecution} from './workbenchExecution';
import {registerArtifact} from '../core/tools/artifacts';
import {PermissionGuard} from '../core/security/permissions';
import {createDefaultAgentPermissions} from '../../shared/contracts';

function task(id:string,root:string,profile='approved_execution'){
 state.db.prepare('INSERT INTO sessions(id,title,created_at,updated_at,execution_root,execution_settings) VALUES(?,?,1,1,?,?)').run(id,id,root,JSON.stringify({permissions:{executionProfile:profile}}));
}
function run(id:string,sessionId:string,status='completed'){
 state.db.prepare('INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at,execution_context) VALUES(?,?,\'workbench\',\'\',\'\',?,1,1,?)').run(id,sessionId,status,JSON.stringify({executionRoot:state.root}));
}
beforeEach(()=>{state.root=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-resources-'));state.db=new Database(':memory:');initializeChatDatabase(state.db);setWorkbenchShuttingDown(false);});
afterEach(()=>{state.db.close();fs.rmSync(state.root,{recursive:true,force:true});});
describe('product resource boundaries',()=>{
 it('previews only terminal duplicate snapshots and preserves the latest per-step checkpoint and all active histories',()=>{
  task('s',state.root);run('done','s');run('paused','s','paused');
  const add=state.db.prepare('INSERT INTO context_snapshots VALUES(?,?,NULL,?,1)');
  add.run('first','done','{"old":true}');add.run('latest','done','{"latest":true}');add.run('paused-first','paused','{}');add.run('paused-latest','paused','{}');
  expect(previewStorageCleanup().candidateCount).toBe(1);
  expect(()=>cleanStorageSnapshots(30,previewStorageCleanup().token)).toThrow('pending run');
  state.db.prepare("UPDATE runs SET status='completed' WHERE id='paused'").run();
  const before=previewStorageCleanup();
  add.run('new','done','{}');expect(()=>cleanStorageSnapshots(30,before.token)).toThrow('Storage changed');
  const current=previewStorageCleanup();expect(cleanStorageSnapshots(30,current.token).deletedCount).toBe(3);
  expect(state.db.prepare('SELECT id FROM context_snapshots ORDER BY id').all()).toEqual([{id:'new'},{id:'paused-latest'}]);
  expect(state.db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({count:1});
 });
 it('enforces global capacity, releases failed leases and allows cancellation at capacity',async()=>{
  const other=path.join(state.root,'other');fs.mkdirSync(other);task('a',state.root,'read_only_workspace');task('b',other);
  saveExecutionLimits({maxConcurrent:1,serializeDirectoryWrites:true});
  await withTaskExecution('a',async()=>{
   await expect(withTaskExecution('b',async()=>{})).rejects.toThrow('EXECUTION_CAPACITY');
   await expect(withTaskExecution('b',async()=>7,{cancellation:true})).resolves.toBe(7);
  });
  await expect(withTaskExecution('b',async()=>{throw new Error('fixture');})).rejects.toThrow('fixture');
  await expect(withTaskExecution('b',async()=>8)).resolves.toBe(8);
 });
 it('serializes overlapping write roots while allowing readonly tasks and explicit opt-out',async()=>{
  const nested=path.join(state.root,'nested');fs.mkdirSync(nested);task('writer',state.root);task('reader',nested,'read_only_workspace');task('reader2',state.root,'read_only_workspace');
  await withTaskExecution('writer',async()=>{await expect(withTaskExecution('reader',async()=>{})).rejects.toThrow('DIRECTORY_BUSY');});
  await withTaskExecution('reader',async()=>{await expect(withTaskExecution('reader2',async()=>8)).resolves.toBe(8);});
  saveExecutionLimits({maxConcurrent:4,serializeDirectoryWrites:false});
  await withTaskExecution('writer',async()=>{await expect(withTaskExecution('reader',async()=>9)).resolves.toBe(9);});
 });
 it('respects suspended write runs restored from storage without blocking their cancellation',async()=>{
  task('suspended',state.root);task('other',state.root);run('pending','suspended','paused');
  await expect(withTaskExecution('other',async()=>{})).rejects.toThrow('DIRECTORY_BUSY');
  await expect(withTaskExecution('suspended',async()=>true,{cancellation:true})).resolves.toBe(true);
 });
 it('registers existing files idempotently without inventing a verification or permitting symlink escape',async()=>{
  task('s',state.root);run('r','s');const target=path.join(state.root,'report.txt');fs.writeFileSync(target,'report');
  const permissions=createDefaultAgentPermissions();permissions.executionProfile='read_only_workspace';permissions.fileSystem={read:true,write:false,allowedPaths:[state.root]};
  const guard=new PermissionGuard(permissions);
  await registerArtifact('r',target,guard);await registerArtifact('r',target,guard);
  expect(state.db.prepare('SELECT COUNT(*) AS count FROM task_artifacts').get()).toEqual({count:1});
  expect(state.db.prepare('SELECT COUNT(*) AS count FROM verification_records').get()).toEqual({count:0});
  await expect(registerArtifact('r',path.join(state.root,'missing'),guard)).rejects.toThrow();
  const outside=fs.mkdtempSync(path.join(os.tmpdir(),'kairo-outside-'));
  try{fs.writeFileSync(path.join(outside,'secret'),'secret');fs.symlinkSync(outside,path.join(state.root,'escape'));await expect(registerArtifact('r',path.join(state.root,'escape','secret'),guard)).rejects.toThrow();}finally{fs.rmSync(outside,{recursive:true,force:true});}
 });
});
