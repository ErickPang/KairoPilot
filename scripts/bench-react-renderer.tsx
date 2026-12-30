import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import type {ConversationPage, ConversationRound, RuntimeUpdateEvent} from '../src/shared/contracts';
import {ChatMessagesPanel} from '../src/renderer/components/ChatMessagesPanel';
import * as feedModule from '../src/renderer/hooks/useConversationFeed';
const { withDraftContent } = feedModule;
const share = Reflect.get(feedModule,'shareConversationPage') as typeof feedModule.shareConversationPage | undefined;
import {KAIRO_EVENT} from '../src/shared/ipc';

const root = createRoot(document.getElementById('root')!);
const containerRef=React.createRef<HTMLDivElement>(), messagesEndRef=React.createRef<HTMLDivElement>();
const noop=()=>{};
const props = {sessionId:'s',run:null,containerRef,messagesEndRef,onNavigate:noop,
  loading:true,markdownComponents:{},onViewReference:noop,t:(key:string)=>key,toRenderableMarkdown:(text='')=>text};
let page: ConversationPage;
let step = 0;
let observers = 0;
const NativeObserver = window.ResizeObserver;
window.ResizeObserver = class extends NativeObserver {
  constructor(cb:ResizeObserverCallback) { super(cb); observers++; }
};
function render(data:ConversationPage) {
  const feed = {data,navigationPage:page,isHistory:false,error:'',before:undefined,navigationTarget:undefined,
    refresh:noop,jumpTo:noop,finishNavigation:noop,earlier:noop,recent:noop};
  flushSync(()=>root.render(<ChatMessagesPanel {...props} feed={feed}/>));
}
async function setup(count:number, tools:number) {
  step=0;
  const rounds: ConversationRound[] = Array.from({length:count},(_,i)=>{
    const live=i===count-1;
    const id=live?'live':'r'+i;
    const status=live?'running':'completed';
    const round:ConversationRound = {
      run:{id,status,createdAt:1,updatedAt:2},
      items:[{runId:id,id:id+':user',kind:'user',status:'completed',sequence:0,content:'Question '+i}]
    };
    if(live) for(let j=0;j<tools;j++)round.items.push({
      runId:id,id:id+':tool:'+j,kind:'tool',status:'completed',sequence:j+1,content:'read '+j
    });
    round.items.push({runId:id,id:id+':message:m',kind:live?'draft':'final',status,sequence:round.items.length,
      content:live?'live':'## Answer '+i+'\n\n**Summary** of this task.'});
    return round;
  });
  page={rounds};
  render(page);
  for(let i=0;i<100 && document.querySelectorAll('[data-navigation-run]').length!==100;i++)
    await new Promise(resolve=>setTimeout(resolve,10));
  if(document.querySelectorAll('[data-navigation-run]').length!==100)throw Error('navigation did not load');
  await new Promise(resolve=>setTimeout(resolve,40));
}
function sample(mode:'draft'|'parent'|'snapshot'|'replace'|'rewrite') {
  const content='live'+'.'.repeat(++step);
  const startCount=observers;
  const start=performance.now();
  if(mode==='snapshot'||mode==='replace'||mode==='rewrite') {
    const next = structuredClone(page);
    if(mode!=='snapshot') for(const round of next.rounds) {
      round.run.updatedAt+=1;
      for (const item of round.items) {
        if(item.kind==='tool')item.status=step%2?'failed':'completed';
        if(mode==='rewrite')item.content=item.content.split(' [rev ')[0]+' [rev '+step+']';
      }
    }
    page=share?share(page,next):next;
  }
  render(mode==='draft'?withDraftContent(page,{runId:'live',stepId:'m',content}):page);
  const ms=performance.now()-start;
  const current=document.querySelector('[data-conversation-round="live"] .markdown-body')?.textContent;
  if(mode==='replace'||mode==='rewrite') {
    const tools=document.querySelectorAll<HTMLElement>('[data-tool-activity]');
    const expected=page.rounds.at(-1)!.items.filter(item=>item.kind==='tool');
    if(tools.length!==expected.length||expected.some((item,i)=>tools[i].dataset.toolStatus!==item.status))
      throw Error('incorrect tool status');
    if(mode==='rewrite') {
      const messages=document.querySelectorAll('.message-prewrap, .markdown-body');
      if(messages.length!==2*page.rounds.length||Array.from(messages).some(node=>!node.textContent?.includes('[rev '+step+']')))
        throw Error('stale question or answer');
    }
  }
  if(current!==(mode==='draft'?content:mode==='rewrite'?'live [rev '+step+']':'live'))throw Error('unexpected draft: '+current);
  return {ms,observers:observers-startCount};
}

let events=0,bytes=0,joined='',last='',terminal=false,consistent=true;
let acknowledge: (()=>void) | undefined;
const encoder=new TextEncoder();
window.kairo.on(KAIRO_EVENT.agentUpdate,raw=>{
  const event=raw as RuntimeUpdateEvent;
  if(event.type==='assistant-delta') {
    if(terminal || event.sessionId!=='s' || event.agentId!=='a')throw Error('unexpected event identity/order');
    joined+=event.delta;
    last=event.content;
    if(joined!==last)consistent=false;
    events++;
    bytes+=encoder.encode(JSON.stringify(event)).length;
  }
  if(event.type==='assistant-response'){terminal=true;acknowledge?.();}
});
function paint(mode: 'revisit' | 'unique' | 'stream', sequence: number) {
  const start = performance.now();
  const group = mode === 'unique' ? 'new-' + sequence : mode === 'stream' ? 'live' : 'page-' + (sequence % 2);
  const rounds = Array.from({length: 20}, (_, i): ConversationRound => {
    const id = group + '-' + i;
    const live = mode === 'stream' && i === 0;
    const status = live ? 'running' : 'completed';
    const body = '## Report ' + id + '\n\n**Findings** with ~~old~~ and [reference](https://example.org).\n\n' +
      '- [x] Validate output\n- [ ] Review\n\n|Key|Value|\n|---|---|\n|task|42|\n\n```ts\nconst answer = 42;\n```';
    return {run:{id,createdAt:1,updatedAt:2,status},items:[
      {id:id+':user',runId:id,kind:'user',status:'completed',sequence:0,content:'Question '+id},
      {id:id+':text',runId:id,kind:live?'draft':'final',sequence:1,status,content:body+(live?'\n\nToken '+sequence:'')}
    ]};
  });
  const next={rounds};
  page=share?share(page,next):next;
  render(page);
  const stamp=document.getElementById('stamp')!;
  stamp.style.backgroundColor='rgb('+ (sequence%251+1) +',42,77)';
  const commit=performance.now()-start;
  const answers=document.querySelectorAll('.markdown-body');
  if(answers.length!==20||Array.from(answers).some((node,i)=>!node.textContent?.includes('Report '+group+'-'+i))||
     (mode==='stream'&&!answers[0].textContent?.includes('Token '+sequence)))throw Error('stale frame');
  return commit;
}

Object.assign(window,{bench:{
  paint,
  setup,sample,
  reset(){events=0;bytes=0;joined='';last='';terminal=false;consistent=true;},
  async result(){
    if(!terminal)await new Promise<void>((resolve,reject)=>{
      const timeout=setTimeout(()=>reject(Error('no terminal IPC event')),8000);
      acknowledge=()=>{clearTimeout(timeout);resolve();};
    });
    acknowledge=undefined;
    return {events,bytes,joined,last,terminal,consistent};
  }
}});
