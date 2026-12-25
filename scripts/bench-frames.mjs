import assert from 'node:assert/strict';
import path from 'node:path';
import process from 'node:process';
import {createRequire} from 'node:module';
import {setTimeout as sleep} from 'node:timers/promises';

const {app,BrowserWindow}=createRequire(import.meta.url)('electron');
const short=process.argv.includes('--pilot');
const reverse=process.argv.includes('--reverse');
const round=n=>Number(n.toFixed(3));
function stats(values){
  const a=[...values].sort((a,b)=>a-b);
  return [a.length,...[.5,.95,1].map(q=>round(a[Math.ceil(a.length*q)-1]??0))];
}
async function openWindow(dir,side){
  const base=path.join(dir,String(side));
  const win=new BrowserWindow({show:false,width:1000,height:720,webPreferences:{
    offscreen:true,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,preload:base+'-preload.cjs'
  }});
  const wc=win.webContents;
  wc.setFrameRate(60);
  const errors=[];
  wc.on('console-message',d=>{if(d.level==='error')errors.push(d.message);});
  await win.loadFile(base+'.html');
  await wc.executeJavaScript("document.documentElement.dataset.theme='light';window.bench.setup(1,0)");
  wc.debugger.attach();
  const pid=wc.getOSProcessId();
  const send=cmd=>wc.debugger.sendCommand(cmd);
  async function memory(force){
    if(force)await send('HeapProfiler.collectGarbage');
    const heap=await send('Runtime.getHeapUsage');
    const ws=app.getAppMetrics().find(m=>m.pid===pid).memory.workingSetSize;
    return [round(heap.usedSize/1048576),round(ws/1024)];
  }
  let seq=0;
  async function frame(mode){
    const id=++seq;
    const start=performance.now();
    const painted=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{wc.off('paint',onPaint);reject(Error('paint timeout '+id));},8000);
      function onPaint(_event,_rect,image){
        const [b,g,r]=image.crop({x:2,y:2,width:1,height:1}).toBitmap();
        if(r!==id%251+1||g!==42||b!==77)return;
        clearTimeout(timer);
        wc.off('paint',onPaint);
        resolve(performance.now()-start);
      }
      wc.on('paint',onPaint);
    });
    const [commit,ms]=await Promise.all([wc.executeJavaScript(`window.bench.paint('${mode}',${id})`),painted]);
    return [round(commit),round(ms)];
  }
  return {win,pid,side,frame,memory,errors};
}
async function startTrace({win,pid}){
  const client=win.webContents.debugger;
  const traceEvents=[];
  const complete=new Promise((resolve,reject)=>{
    function collect(_event,method,params){
      if(method==='Tracing.dataCollected') {
        for(const e of params.value)if(e.name==='thread_name'||(e.ph==='X'&&/gc|scavenge|compact/i.test(e.name)))traceEvents.push(e);
      }
      if(method==='Tracing.tracingComplete'){
        client.off('message',collect);
        if(params.dataLossOccurred)reject(Error('trace data loss'));
        else resolve();
      }
    }
    client.on('message',collect);
  });
  await client.sendCommand('Tracing.start',{categories:'devtools.timeline,v8',transferMode:'ReportEvents'});
  return async ()=>{
    await client.sendCommand('Tracing.end');
    await complete;

    const main=traceEvents.find(e=>e.pid===pid&&e.name==='thread_name'&&e.args.name==='CrRendererMain')?.tid;
    assert(main,'missing renderer thread');
    const events=traceEvents.filter(e=>e.pid===pid&&e.tid===main&&e.ph==='X'&&e.dur>0);

    // Trace duration is elapsed time. Keep thread time separately when supplied by Chromium.
    return events.filter(e=>['MinorGC','MajorGC'].includes(e.name)).map(e=>[e.name,e.ts,e.dur,e.tdur??null]);
  };
}

export async function measureFrames(dir){
  const windows=[];
  try{
    for(const side of reverse?[1,0]:[0,1])windows.push(await openWindow(dir,side));
    windows.sort((a,b)=>a.side-b.side);
    assert.notEqual(windows[0].pid,windows[1].pid);
    console.log('renderer PIDs',windows.map(w=>w.pid),'stats: count p50 p95 max (ms)');
    for(const mode of ['revisit','unique','stream']){
      const data=[[],[]];
      for(let i=0;i<(short?8:46);i++)for(const w of i%2?[windows[1],windows[0]]:windows){
        const row=await w.frame(mode);
        if(i>=5)data[w.side].push(row);
      }
      for(const [side,rows] of data.entries())console.log(mode,side,'commit',stats(rows.map(v=>v[0])),'paint',stats(rows.map(v=>v[1])));
      console.log('frame-samples',mode,JSON.stringify(data));
    }
    if(process.argv.includes('--frames-only')) {
      for(const w of windows)assert.deepEqual(w.errors,[]);
      return;
    }
    const memory=force=>Promise.all(windows.map(w=>w.memory(force)));
    console.log('postGC-start MiB [heap, workingSet]',await memory(true));
    const gc=[[],[]];
    const start=performance.now();
    let pairs=0;
    // Chromium allows one tracing session. Alternate equal workloads between renderers.
    for(let chunk=0;chunk<(short?2:20);chunk++){
      const side=(reverse?[1,0,0,1]:[0,1,1,0])[chunk%4];
      const stop=await startTrace(windows[side]);
      for(let i=0;i<(short?10:60);i++){
        const tick=performance.now();
        const mode=['unique','unique','revisit','revisit','revisit','revisit','stream','stream','stream','stream'][pairs++%10];
        await Promise.all(windows.map(w=>w.frame(mode)));
        await sleep(Math.max(0,250-(performance.now()-tick)));
      }
      const samples=await stop();
      gc[side].push(...samples);
      console.log('memory',round((performance.now()-start)/1000),pairs,await memory(false));
      console.log('gc-us',side,JSON.stringify(samples));
    }
    console.log('postGC-end MiB [heap, workingSet]',await memory(true));
    for(const w of windows){
      const durations=gc[w.side].map(row=>row[2]/1000);
      console.log('GC',w.side,stats(durations),'sum ms',round(durations.reduce((a,b)=>a+b,0)));
      assert.deepEqual(w.errors,[]);
      assert(durations.length>0,'no GC records');
    }
  }finally{for(const w of windows)w.win.destroy();}
}
