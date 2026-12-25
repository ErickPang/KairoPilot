import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeUpdateEvent } from '../../../shared/contracts';
import { deliverRuntimeUpdate } from './runtimeUpdateDelivery';

const delta = (text: string, content = text, stepId = 'm') => ({
  type: 'assistant-delta' as const, runId:'r', sessionId:'s', agentId:'a', delta:text, content, stepId
});
function windowStub() {
  const messages: RuntimeUpdateEvent[] = [];
  return { messages, isDestroyed: vi.fn(()=>false), send: (_:string, update: RuntimeUpdateEvent)=>{ messages.push(update); } };
}

describe('stream IPC delivery', () => {
  beforeEach(()=>{ vi.useFakeTimers(); });
  afterEach(()=>{ vi.clearAllTimers(); vi.useRealTimers(); });

  it('delivers the leading chunk immediately and the latest snapshot on a fixed deadline', () => {
    const sender = windowStub();
    deliverRuntimeUpdate(sender,delta('a'));
    deliverRuntimeUpdate(sender,delta('中','a中'));
    vi.advanceTimersByTime(31);
    deliverRuntimeUpdate(sender,delta('🙂','a中🙂'));
    expect(sender.messages).toEqual([delta('a')]);
    vi.advanceTimersByTime(1);
    expect(sender.messages).toEqual([delta('a'),delta('中🙂','a中🙂')]);
    deliverRuntimeUpdate(sender,delta('b','a中🙂b'));
    expect(sender.messages).toHaveLength(3);
  });

  it.each([{agentId:'b'},{sessionId:'s2'},{runId:'r2'},{stepId:'m:retry'},{stepId:undefined}])(
    'never combines different identities %o', patch=>{
      const sender = windowStub();
      const events = [delta('a'),delta('b','ab'),delta('c','abc'),{...delta('z'),...patch}];
      events.forEach(event=>deliverRuntimeUpdate(sender,event));
      vi.runAllTimers();
      expect(sender.messages).toEqual([events[0],delta('bc','abc'),events[3]]);
    });

  it('flushes before each non-text event without duplicate timer sends',()=>{
    const sender = windowStub();
    const barriers: RuntimeUpdateEvent[] = [
      {type:'tool-call',runId:'r',tool:'probe',args:{}},
      {type:'run-paused',runId:'r',status:'paused'},
      {type:'assistant-response',runId:'r',status:'completed',content:'done'}
    ];
    for (const barrier of barriers) {
      for (const event of [delta('a'),delta('b','ab'),delta('c','abc'),barrier]) deliverRuntimeUpdate(sender,event);
      expect(sender.messages.splice(0)).toEqual([delta('a'),delta('bc','abc'),barrier]);
    }
    vi.runAllTimers();
    expect(sender.messages).toEqual([]);
  });

  it('isolates windows and discards queued updates after destruction',()=>{
    const a=windowStub(), b=windowStub();
    for (const sender of [a,b]) {
      deliverRuntimeUpdate(sender,delta('x'));
      deliverRuntimeUpdate(sender,delta('y','xy'));
    }
    a.isDestroyed.mockReturnValue(true);
    vi.runAllTimers();
    expect(a.messages).toEqual([delta('x')]);
    expect(b.messages).toEqual([delta('x'),delta('y','xy')]);
  });
});
