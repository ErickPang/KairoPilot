import {verifyProductResources} from './product-resources-native';
import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import type { BrowserWindow } from 'electron';
import { createActiveAgentSession } from '../src/main/services/chatService';
import { getTaskDraft } from '../src/main/services/taskOrganizationService';
import { getDb, getLatestRun, getLatestContextSnapshot } from '../src/main/store/chat';
import { readKairoPilotConfig } from '../src/main/store/configRepository';
import { createLLMProvider } from '../src/main/core/llm/provider';
import { executeWithRetry, ModelRequestTimeoutError } from '../src/main/core/agent/retryPolicy';
import { KAIRO_INVOKE as C } from '../src/shared/ipc';
import { captureNativePage } from './native-capture';

let hangingEntered = false;
let hangingClosed = false;
export function productReliabilityFixture(input: { messages: Array<{ role: string; content: unknown }> }, response: ServerResponse) {
  const goal = input.messages.find(item => item.role === 'user' && typeof item.content === 'string' && item.content.includes('PRODUCT_FOUR_'))?.content;
  if (typeof goal !== 'string') return false;
  if (goal.includes('PRODUCT_FOUR_HANG')) {
    hangingEntered = true;
    response.once('close', () => { hangingClosed = true; });
    response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.flushHeaders();
    return true;
  }
  const resumed = input.messages.some(item => item.role === 'assistant' && typeof item.content === 'string' && item.content.includes('truncated at the model output limit'));
  const filtered = goal.includes('PRODUCT_FOUR_FILTER');
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const delta = resumed ? { role: 'assistant', content: 'PRODUCT_FOUR_REST 已继续完成剩余内容。' } : {
    role: 'assistant', content: filtered ? 'PRODUCT_FOUR_FILTERED_PARTIAL' : 'PRODUCT_FOUR_PARTIAL 已保留的前半段。',
    tool_calls: [{ index: 0, id: 'must-not-dispatch', type: 'function', function: { name: 'write_file', arguments: '{' } }]
  };
  response.write(`data: ${JSON.stringify({ id: 'product-four', object: 'chat.completion.chunk', created: 1, model: 'local-a', choices: [{ index: 0, delta, finish_reason: filtered ? 'content_filter' : resumed ? 'stop' : 'length' }] })}\n\n`);
  response.end('data: [DONE]\n\n');
  return true;
}

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;
export async function verifyProductReliability(window: BrowserWindow, invoke: Invoke, output: string, assert: (ok: unknown, label: string) => void) {
  const js = (code: string) => window.webContents.executeJavaScript(code);
  const until = async (check: () => boolean | Promise<boolean>) => {
    const end = Date.now() + 12000;
    while (Date.now() < end) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 30)); }
    return false;
  };
  const select = async (id: string, title: string) => {
    await invoke(C.chatSetActiveSession, id); await window.loadFile(path.join(output, 'index.html'));
    assert(await until(() => js(`Boolean(document.querySelector('.input-textarea:not(:disabled)'))&&document.querySelector('.workbench-main-toolbar')?.textContent.includes(${JSON.stringify(title)})`)), `composer ready: ${title}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  };
  const task = createActiveAgentSession('附件拖拽验收');
  await select(task.id, task.title);
  const filePath = path.join(output, '真实拖入附件.txt'); fs.writeFileSync(filePath, 'SYNTHETIC_ATTACHMENT_CONTENT');
  await js(`(()=>{const input=document.createElement('input');input.type='file';input.id='native-drop-file';input.hidden=true;document.body.append(input);})()`);
  const debuggerClient = window.webContents.debugger;
  debuggerClient.attach('1.3');
  try {
    const doc = await debuggerClient.sendCommand('DOM.getDocument');
    const input = await debuggerClient.sendCommand('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#native-drop-file' });
    await debuggerClient.sendCommand('DOM.setFileInputFiles', { nodeId: input.nodeId, files: [filePath] });
    assert(await js(`(()=>{const file=document.querySelector('#native-drop-file').files[0];return typeof file.path==='undefined'&&window.kairo.getPathForFile(file)===${JSON.stringify(filePath)};})()`), 'real Electron File resolves through the restricted preload bridge without File.path');
    await js(`(()=>{const data=new DataTransfer();data.items.add(document.querySelector('#native-drop-file').files[0]);document.querySelector('.chat-interface').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));})()`);
  } finally { debuggerClient.detach(); }
  assert(await until(() => js(`Boolean(document.querySelector('.attachment-chip[title="真实拖入附件.txt"]'))`)), 'dropping a real file creates a visible attachment');
  assert(await until(() => getTaskDraft(task.id).attachments.length === 1), 'dropped attachment is saved in the task draft');
  assert(fs.readFileSync(getTaskDraft(task.id).attachments[0].storedPath, 'utf8') === 'SYNTHETIC_ATTACHMENT_CONTENT', 'attachment storage contains the original file');
  await js(`(()=>{const data=new DataTransfer();data.items.add(new File(['virtual'],'virtual.txt',{type:'text/plain'}));document.querySelector('.chat-interface').dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));})()`);
  assert(await until(() => js(`document.querySelector('.attachment-error')?.textContent.includes('添加附件')`)), 'virtual files without a disk path produce an actionable error');
  assert(getTaskDraft(task.id).attachments.length === 1, 'failed drops do not remove the existing attachment');

  const truncated = createActiveAgentSession('截断回复验收'); await select(truncated.id, truncated.title);
  const first = await invoke(C.agentChat, { sessionId: truncated.id, content: 'PRODUCT_FOUR_LENGTH 生成报告。' }) as { status: string; runId: string };
  assert(first.status === 'paused' && getLatestRun(truncated.id)?.error === 'MODEL_OUTPUT_TRUNCATED', 'real HTTP length finish reason pauses the run');
  assert((getLatestContextSnapshot<{ history: Array<{ content: string }> }>(first.runId)?.history || []).some(item => item.content.includes('PRODUCT_FOUR_PARTIAL')), 'partial response survives in the saved execution snapshot');
  assert(!(getDb().prepare('SELECT id FROM tool_call_records WHERE run_id=?').get(first.runId)), 'truncated tool arguments are never dispatched or approved');
  assert(await until(() => js(`Boolean(document.querySelector('[data-resume-run]:not(:disabled)'))&&document.querySelector('[data-run-continuation]')?.textContent.includes('模型输出上限')`)), 'UI explains truncation and exposes explicit continuation');
  await js(`document.querySelector('[data-resume-run]').click()`);
  assert(await until(() => getLatestRun(truncated.id)?.status === 'completed'), 'the continue button resumes and completes the same run');
  assert(getLatestRun(truncated.id)?.id === first.runId, 'continuation keeps the original run identity');
  assert(await until(() => js(`document.querySelector('.conversation-final-answer')?.textContent.includes('PRODUCT_FOUR_REST')`)), 'continued response is rendered as the final answer');
  assert(!(getDb().prepare('SELECT id FROM tool_call_records WHERE run_id=?').get(first.runId)), 'continuation does not replay unfinished tools');

  const filtered = createActiveAgentSession('拦截回复验收');
  const blocked = await invoke(C.agentChat, { sessionId: filtered.id, content: 'PRODUCT_FOUR_FILTER 合成内容。' }) as { status: string; runId: string };
  assert(blocked.status === 'failed' && getLatestRun(filtered.id)?.status === 'failed', 'content-filter finish reason fails rather than reports successful completion');
  assert(!(getDb().prepare('SELECT id FROM tool_call_records WHERE run_id=?').get(blocked.runId)), 'content-filtered tool calls are never dispatched');

  const config = readKairoPilotConfig().models.providers.fixture;
  const provider = createLLMProvider({ provider: 'custom', model: 'local-a', baseUrl: config.baseUrl, apiKey: config.apiKey });
  let timeout: unknown;
  const startedAt = Date.now();
  try {
    await executeWithRetry({ config: { maxElapsedMs: 800, firstResponseTimeoutMs: 1500, idleTimeoutMs: 1500 }, streamFn: async (_attempt, signal, activity) => {
      await provider.stream!({ messages: [{ role: 'user', content: 'PRODUCT_FOUR_HANG' }], signal }, event => { if (event.type === 'assistant_delta') activity(); });
      return { content: '', toolCalls: [], model: 'local-a' };
    } });
  } catch (error) { timeout = error; }
  assert(timeout instanceof ModelRequestTimeoutError && timeout.phase === 'total' && Date.now() - startedAt < 4000, 'deadline terminates an actual silent HTTP model request');
  assert(hangingEntered && await until(() => hangingClosed), 'the model request connection closes on cancellation');
  await select(truncated.id, truncated.title);
  fs.writeFileSync(path.join(output, 'product-four.png'), (await captureNativePage(window)).toPNG());
  await verifyProductResources(window,invoke,output,assert);
}
