// Usage: npm run bench:react -- <trusted baseline directory containing src/>
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import process from 'node:process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';

const require=createRequire(import.meta.url);
const root=process.cwd();
const output=await fs.mkdtemp(path.join(os.tmpdir(),'kp-react-'));
const frames=process.argv.includes('--frames');
const modules=path.join(root,'node_modules');
async function bundle(source,side){
  const src=path.resolve(source,'src');
  const base=path.join(output,String(side));
  const options={bundle:true,nodePaths:[modules],logLevel:'error'};
  await build({...options,platform:'browser',jsx:'automatic',format:'iife',outfile:base+'.js',
    entryPoints:['scripts/bench-react-renderer.tsx'],
    define:{'process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    plugins:[{name:'compare-source',setup(b){
      b.onResolve({filter:/^\.\.\/src\//},args=>({path:require.resolve(path.join(src,args.path.slice(7)+(
        args.path.endsWith('ChatMessagesPanel')?'.tsx':'.ts')))}));
    }}]});
  await build({...options,platform:'node',format:'cjs',external:['electron'],outfile:base+'-preload.cjs',
    entryPoints:[path.join(src,'preload/index.ts')]});
  // Keep the production forwarder and IPC contract. Stub storage and unrelated services only.
  await build({...options,platform:'node',format:'cjs',outfile:base+'-forward.cjs',
    entryPoints:[path.join(src,'main/bridge/ipc/agentHandlerService.ts')],
    plugins:[{name:'synthetic-owner',setup(b){
      b.onResolve({filter:/^\./},args=>{
        if(args.importer.endsWith('agentHandlerService.ts') && !args.path.endsWith('shared/ipc') &&
          !args.path.endsWith('runtimeUpdateDelivery'))return {path:'fixture',namespace:'synthetic'};
      });
      b.onLoad({filter:/.*/,namespace:'synthetic'},()=>({contents:`
        module.exports={getRunById:id=>({id,sessionId:'s',agentId:'a'}),recordConversationUpdate:()=>{globalThis.persisted++}};
      `}));
    }}]});
  if(frames)await build({...options,stdin:{contents:['index','App','components/Workbench'].map(file=>'@import "./'+file+'.css";').join('\n'),loader:'css',resolveDir:path.join(src,'renderer')},outfile:base+'.css'});
  await fs.writeFile(base+'.html',`<!doctype html><meta charset="UTF-8">${frames?'<link rel="stylesheet" href="'+side+'.css"><div id="stamp" style="position:fixed;inset:0 auto auto 0;width:12px;height:12px;z-index:999999"></div>':''}<div id="root" class="workbench-app"></div><script src="${side}.js"></script>`);
  return base;
}

async function launch(){
  if(!process.argv[2])throw Error('Provide a baseline source directory');
  await build({entryPoints:['src/shared/ipc.ts'],platform:'node',format:'cjs',outfile:path.join(output,'ipc.cjs')});
  for(const [side,source] of [process.argv[2],root].entries())await bundle(source,side);
  const child=spawn(require('electron'),[fileURLToPath(import.meta.url),...process.argv.slice(3)],{
    env:{...process.env,KP_REACT_FIXTURE:output},stdio:'inherit'
  });
  const timer=setTimeout(()=>child.kill('SIGKILL'),frames?900000:120000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',resolve);});
    if(code!==0)throw Error('Electron benchmark failed: '+code);
  } finally { clearTimeout(timer); }
}

function report(label,values){
  const [a,b]=values.map(v=>[...v].sort((x,y)=>x-y));
  console.log(label,'P50',a[15].toFixed(3),b[15].toFixed(3),'P95',a[29].toFixed(3),b[29].toFixed(3),a[15]===0||b[15]===0?'below timer resolution':'x'+(a[15]/b[15]).toFixed(2));
  console.log('raw-ms',JSON.stringify(values));
}

async function run(){
  const {app,BrowserWindow,ipcMain}=require('electron');
  const dir=process.env.KP_REACT_FIXTURE;
  app.setPath('userData',output);
  await app.whenReady();
  const errors=[];
  const {KAIRO_INVOKE}=require(path.join(dir,'ipc.cjs'));
  ipcMain.handle(KAIRO_INVOKE.chatConversationNavigation,()=>({entries:Array.from({length:100},(_,i)=>({
    cursor:i+1,runId:i===99?'live':'r'+i,status:i===99?'running':'completed',question:'Q'+i,answer:'A'+i
  }))}));
  if(frames){
    const {measureFrames}=await import('./bench-frames.mjs');
    return measureFrames(dir);
  }
  const windows=[];
  try{
    console.log('Electron',process.versions.electron,'Chromium',process.versions.chrome,'31 samples ms before after');
    for(const side of [0,1]){
      const base=path.join(dir,String(side));
      const window=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{
        sandbox:true,nodeIntegration:false,backgroundThrottling:false,contextIsolation:true,preload:base+'-preload.cjs'
      }});
      const sender=window.webContents;
      sender.on('console-message',(details)=>{if(details.level==='error')errors.push(details.message);});
      await window.loadFile(base+'.html');
      const forward=require(base+'-forward.cjs').createRuntimeUpdateForwarder(sender);
      windows.push({window,forward,js:code=>sender.executeJavaScript('window.bench.'+code)});
    }
    for(const [rounds,tools] of [[1,0],[20,0],[20,80]]){
      for(const w of windows)await w.js(`setup(${rounds},${tools})`);
      for(const mode of ['parent','draft','snapshot','replace','rewrite']){
        const values=[[],[]],observers=[0,0];
        for(let i=0;i<36;i++)for(const side of i%2?[1,0]:[0,1]){
          const sample=await windows[side].js(`sample('${mode}')`);
          if(i>=5){values[side].push(sample.ms);observers[side]+=sample.observers;}
        }
        report(`${mode}-rounds${rounds}-tools${tools}`,values);
        console.log('observer setups',...observers);
      }
    }
    for(const [count,gap] of [[1,0],[1000,0],[100,2],[4,45]]){
      const elapsed=[[],[]];
      const iterations=gap?1:36;
      for(let i=0;i<iterations;i++)for(const side of i%2?[1,0]:[0,1]){
        const w=windows[side];
        await w.js('reset()');
        globalThis.persisted=0;
        let content='';
        const started=performance.now();
        for(let i=0;i<count;i++){
          const delta='文'+i+'🙂';
          content+=delta;
          w.forward({type:'assistant-delta',delta,content,runId:'live',stepId:'m'});
          if(gap)await new Promise(resolve=>setTimeout(resolve,gap));
        }
        w.forward({type:'assistant-response',content,runId:'live',status:'completed'});
        const result=await w.js('result()');
        assert.equal(result.terminal,true);
        assert.equal(result.joined,content);
        assert.equal(result.last,content);
        assert.equal(result.consistent,true);
        assert.equal(globalThis.persisted,count+1);
        const ms=performance.now()-started;
        if(i>=5)elapsed[side].push(ms);
        if(i===iterations-1)console.log('IPC',side?'after':'before','count',count,'gap',gap,'received',result.events,'JSON bytes',result.bytes,
          'store callbacks',globalThis.persisted,'elapsed ms',ms.toFixed(2));
      }
      if(!gap)report('burst-'+count,elapsed);
    }
    assert.deepEqual(errors,[]);
    console.log('IPC content, terminal ordering and DOM assertions passed');
  } finally { for(const w of windows)w.window.destroy(); }
}
if(process.versions.electron){
  run().then(()=>require('electron').app.exit(0),error=>{console.error(error);require('electron').app.exit(1);});
}else await launch();
