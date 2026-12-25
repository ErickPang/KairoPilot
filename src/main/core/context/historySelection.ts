import type {ChatMessage} from '../llm/types';

/** Use source positions, since providers can reuse call IDs across exchanges. */
export function historyGroupIndices(history: ChatMessage[]) {
  const groups: number[][] = [];
  for (let i = 0; i < history.length; i++) {
    const message = history[i];
    if (message.role === 'system' || message.role === 'tool') continue;
    const group = [i];
    if (message.role === 'assistant' && message.tool_calls?.length) {
      const ids = new Set(message.tool_calls.map(call => call.id).filter((id): id is string => typeof id === 'string'));
      const results = new Set<string>();
      while (history[i+1]?.role === 'tool') {
        const id = history[++i].tool_call_id;
        if (id && ids.has(id)) {
          results.add(id);
          group.push(i);
        }
      }
      if (ids.size !== message.tool_calls.length || results.size !== ids.size || group.length !== ids.size+1) continue;
    }
    groups.push(group);
  }
  return groups;
}

export function historyGroups(history: ChatMessage[]) {
  return historyGroupIndices(history).map(group => group.map(index => history[index]));
}

export function compactToolResult(message:ChatMessage,maxBytes=12000):ChatMessage {
 if(message.role!=='tool'||Buffer.byteLength(message.content,'utf8')<=maxBytes)return message;
 let text=message.content;while(Buffer.byteLength(text,'utf8')>maxBytes)text=text.slice(0,Math.floor(text.length*0.8));
 return {...message,content:`${text}\n[Tool output shortened for model context. Original result remains in this run's execution record; read a smaller range or rerun a narrower query if needed.]`};
}
