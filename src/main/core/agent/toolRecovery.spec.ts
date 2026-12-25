import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '../llm/types';
import { recoverToolResults } from './toolRecovery';
import { historyGroups } from '../context/historySelection';

const call = (id: string) => ({ id, function: { name: 'write_file', arguments: '{}' } });

describe('interrupted tool history', () => {
  it('keeps saved evidence, pairs missing results and distinguishes undispatched and uncertain calls', () => {
    const history: ChatMessage[] = [
      { role: 'assistant', content: 'work', tool_calls: [call('done'), call('started'), call('pending')] },
      { role: 'tool', tool_call_id: 'done', content: 'saved evidence' }
    ];
    recoverToolResults(history, new Set(['done', 'started']), undefined, new Set(['done', 'started', 'pending']));
    expect(historyGroups(history)[0]).toHaveLength(4);
    expect(history[1].content).toBe('saved evidence');
    expect(JSON.parse(history[2].content)).toMatchObject({ error: 'TOOL_OUTCOME_UNKNOWN', sideEffectsMayExist: true });
    expect(JSON.parse(history[3].content)).toMatchObject({ error: 'TOOL_NOT_STARTED', sideEffectsMayExist: false });
    expect(recoverToolResults(history, new Set(['started']))).toEqual([]);
  });

  it('leaves an approval unresolved and preserves all other calls until its response', () => {
    const history: ChatMessage[] = [{ role: 'assistant', content: '', tool_calls: [call('approval'), call('later')] }];
    recoverToolResults(history, new Set(), 'approval', new Set(['approval', 'later']));
    expect(history).toHaveLength(2);
    expect(history[1].tool_call_id).toBe('later');
    history.push({ role: 'tool', content: 'approved result', tool_call_id: 'approval' });
    expect(recoverToolResults(history, new Set())).toEqual([]);
    expect(historyGroups(history)[0]).toHaveLength(3);
    expect(history.slice(1).map(result => result.tool_call_id)).toEqual(['approval', 'later']);
  });

  it('treats an old checkpoint without dispatch bookkeeping conservatively', () => {
    const history: ChatMessage[] = [{ role: 'assistant', content: '', tool_calls: [call('legacy')] }];
    recoverToolResults(history, new Set());
    expect(JSON.parse(history[1].content).error).toBe('TOOL_OUTCOME_UNKNOWN');
  });

  it('restores a durably recorded result that was missing from the history checkpoint', () => {
    const history: ChatMessage[] = [{ role: 'assistant', content: '', tool_calls: [call('saved')] }];
    recoverToolResults(history, new Set(['saved']), undefined, new Set(['saved']), new Map([
      ['saved', { role: 'tool', tool_call_id: 'saved', content: 'Confirmed completed result' }]
    ]));
    expect(history[1].content).toBe('Confirmed completed result');
  });
});

it('never copies ambiguous legacy evidence into a different exchange or releases the latest approval', () => {
 const history: ChatMessage[] = [
  {role:'assistant',content:'old',tool_calls:[call('shared')]},
  {role:'assistant',content:'pending',tool_calls:[call('shared')]}
 ];
 const saved = new Map<string,ChatMessage>([['shared',{role:'tool',tool_call_id:'shared',content:'unattributed'}]]);
 const repaired = recoverToolResults(history,new Set(),'shared',new Set(['shared']),saved);
 expect(repaired).toHaveLength(1);
 expect(JSON.parse(repaired[0].content)).toMatchObject({error:'TOOL_OUTCOME_UNKNOWN',sideEffectsMayExist:true});
 expect(history.map(m=>m.role)).toEqual(['assistant','tool','assistant']);
 expect(recoverToolResults(history,new Set(),'shared',new Set(['shared']),saved)).toEqual([]);
});

it('repairs several separated gaps without moving existing evidence between calls', () => {
 const history: ChatMessage[] = [
  {role:'assistant',content:'',tool_calls:[call('a'),call('b')]},
  {role:'tool',content:'B',tool_call_id:'b'},
  {role:'user',content:'next'},
  {role:'assistant',content:'',tool_calls:[call('c'),call('d')]},
  {role:'tool',content:'D',tool_call_id:'d'}
 ];
 recoverToolResults(history,new Set(['c']),undefined,new Set(['a','c']));
 expect(history.filter(m=>m.role==='tool').map(m=>m.tool_call_id)).toEqual(['a','b','c','d']);
 expect(history[1].content).toContain('TOOL_NOT_STARTED');
 expect(history[5].content).toContain('TOOL_OUTCOME_UNKNOWN');
 expect(recoverToolResults(history,new Set())).toEqual([]);
});
