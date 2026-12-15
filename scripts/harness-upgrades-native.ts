import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { z } from 'zod';
import { AgentRuntime } from '../src/main/core/agent/runtime';
import type { ChatMessage, LLMProvider, LLMRequest } from '../src/main/core/llm/types';
import { PermissionGuard } from '../src/main/core/security/permissions';
import { isolationBackend } from '../src/main/core/security/processIsolation';
import { createExecuteCommandTool, runCommandProcess } from '../src/main/core/tools/shell';
import { readProcessJob, stopAllProcessJobs } from '../src/main/core/tools/processJobs';
import { createActiveAgentSession, deleteActiveAgentSession } from '../src/main/services/chatService';
import { createActiveProject, executionAgentForTask, executionContextForSession, listActiveProjects } from '../src/main/services/projectService';
import { getDb, getSessionById, createRun, updateRun, updateSessionMessages } from '../src/main/store/chat';
import { recordConversationUpdate, setConversationUser, getConversationPage } from '../src/main/store/conversation';
import { createRuntimeUpdateForwarder } from '../src/main/bridge/ipc/agentHandlerService';
import { stepInputSource } from '../src/main/services/stepInputService';
import { assertTaskMutable } from '../src/main/services/workbenchExecution';
import { getUsageOverview } from '../src/main/services/usageOverviewService';
import { createDefaultPolicyConfig, type BackgroundJobSnapshot } from '../src/shared/contracts';
import { KAIRO_INVOKE as C } from '../src/shared/ipc';
import { captureNativePage } from './native-capture';

type Invoke = (channel: string, ...args: unknown[]) => Promise<unknown>;
export async function verifyHarnessUpgrades(window: BrowserWindow, invoke: Invoke, output: string, assert: (condition: unknown, label: string) => void) {
  const js = async (source: string) => { try { return await window.webContents.executeJavaScript(source); } catch (error) { throw new Error(`${String(error)}; native script: ${source.slice(0,160)}`); } };
  const until = async (test: () => boolean | Promise<boolean>) => { const end = Date.now() + 12000; while (Date.now() < end) { if (await test()) return true; await new Promise(resolve => setTimeout(resolve, 30)); } return false; };
  const root = path.join(output, 'harness-upgrade-project'); fs.mkdirSync(root);
  const otherRoot = path.join(output, 'harness-other-project'); fs.mkdirSync(otherRoot);
  const project = createActiveProject('运行机制优化', root); createActiveProject('其他项目', otherRoot);
  const task = createActiveAgentSession('Harness 增量验收', project.id);
  const permissions = { ...task.executionSettings!.permissions, executionProfile: 'trusted_automation' as const, policy: createDefaultPolicyConfig('trusted_automation'), fileSystem: { read: true, write: true, allowedPaths: [root] }, shell: { enabled: true, allowedCommands: [] }, network: { enabled: false, allowedDomains: [] } };
  getDb().prepare('UPDATE sessions SET execution_settings=? WHERE id=?').run(JSON.stringify({ ...task.executionSettings, permissions }), task.id);
  const agent = executionAgentForTask(getSessionById(task.id)!);
  const executionContext = { ...executionContextForSession(getSessionById(task.id)!, agent), phase: 'execution' as const };
  let entered = false, release!: () => void, requests = 0, wrote = false, sawSteer = false, paired = false;
  const complete = async (request: LLMRequest) => {
    requests += 1;
    if (requests === 1) { entered = true; await new Promise<void>(resolve => { release = resolve; }); }
    else { sawSteer = request.messages.some(message => message.role === 'user' && message.content === '不要写文件，只总结当前发现。'); paired = request.messages.some(message => message.role === 'tool' && message.tool_call_id === 'unused-write' && message.content.includes('NOT_STARTED')); }
    const message: ChatMessage = requests === 1 ? { role: 'assistant', content: '准备写文件。', tool_calls: [{ id: 'unused-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: path.join(root, 'must-not-exist.txt'), content: 'wrong' }) } }] } : { role: 'assistant', content: '已按补充要求停止尚未开始的写入，只总结当前发现。', usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 } };
    return { message, model: 'fixture', provider: 'custom' as const };
  };
  const llm: LLMProvider = { adapter: { id: 'fixture', displayName: 'Fixture', protocol: 'openai-compatible' }, config: { provider: 'custom', model: 'fixture' }, complete, chat: async messages => (await complete({ messages })).message, getCapabilities: () => ({ chat: true, stream: false, toolCalling: true, modelListing: false, structuredOutput: false, multimodalInput: false, protocol: 'openai-compatible' }) };
  const runtime = new AgentRuntime(llm, new PermissionGuard(permissions), root, 'Use tools only within the task policy.');
  runtime.registerTool({ name: 'write_file', metadata: { source: 'builtin' }, description: 'Fixture writer', parameters: z.object({ path: z.string(), content: z.string() }), execute: async () => { wrote = true; fs.writeFileSync(path.join(root, 'must-not-exist.txt'), 'wrong'); return { ok: true }; } });
  runtime.setStepInputSource(stepInputSource(task.id, () => runtime.getActiveRunId(), () => runtime.getHistory()));
  await invoke(C.chatSetActiveSession, task.id); await window.loadFile(path.join(output, 'index.html'));
  assert(await until(async () => await js(`Boolean(document.querySelector('.input-textarea:not(:disabled)'))&&document.querySelector('.workbench-main-toolbar').textContent.includes('Harness 增量验收')`)), 'composer is ready after selecting the fixture conversation');
  await new Promise(resolve=>setTimeout(resolve,100));
  const running = runtime.chat('查看项目并整理发现。', createRuntimeUpdateForwarder(window.webContents, task.id), { sessionId: task.id, agentId: 'workbench', executionContext });
  assert(await until(() => entered), 'steering fixture reaches an in-flight model request');
  const data = { input: '不要写文件，只总结当前发现。', referenceIds: [], attachmentIds: [] };
  assert(await until(async()=>await js(`Boolean(document.querySelector('[data-composer-stop]:not(:disabled)'))`)), 'composer observes the running fixture before typing');
  await js(`(()=>{const input=document.querySelector('.input-textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(data.input)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  const canSteer=await until(async () => await js(`Boolean(document.querySelector('[data-steer-send]:not(:disabled)'))`));
  if(!canSteer)throw new Error('Steering composer state: '+JSON.stringify(await js(`({text:document.querySelector('.input-textarea')?.value,disabled:document.querySelector('.input-textarea')?.disabled,actions:document.querySelector('.input-actions')?.textContent,errors:Array.from(document.querySelectorAll('[role=alert]')).map(item=>item.textContent)})`)));
  assert(canSteer, 'composer exposes next-step steering during the active request');
  await js(`document.querySelector('[data-steer-send]').click()`);
  assert(await until(() => Boolean(getDb().prepare("SELECT id FROM task_message_queue WHERE session_id=? AND status='queued'").get(task.id))), 'composer saves its draft and submits next-step input through the real IPC bridge');
  const queued = getDb().prepare("SELECT id FROM task_message_queue WHERE session_id=? AND status='queued'").get(task.id) as { id: string };
  release(); const result = await running;
  assert(result.status === 'completed' && requests === 2 && sawSteer && paired, 'next-step input enters the same run with paired NOT_STARTED tool history');
  assert(!wrote && !fs.existsSync(path.join(root, 'must-not-exist.txt')), 'steering prevents the proposed write before dispatch');
  assert(getConversationPage(task.id).rounds[0].items.some(item => item.kind === 'user' && item.steering && item.content === data.input), 'steering is durable conversation history rather than an ephemeral UI hint');
  assert((getDb().prepare('SELECT status FROM task_message_queue WHERE id=?').get(queued.id) as { status: string }).status === 'sent', 'steering is claimed exactly once');
  const nativeNode = process.env.KAIROPILOT_TEST_NODE!;
  const command = createExecuteCommandTool({ cwd: root, policy: { enabled: true, backgroundTimeoutMs: 15000, maxBufferBytes: 4096 }, owner: () => ({ sessionId: task.id, runId: result.runId }) });
  const started = await command.execute({ command: nativeNode, args: ['-e', "console.log('job-ready');setInterval(()=>{},1000)"], background: true }) as { ok: boolean; data: { job: BackgroundJobSnapshot } };
  assert(started.ok && started.data.job.status === 'running', 'background execution returns without pretending the command has completed');
  const job = started.data.job;
  assert(await until(async () => (await readProcessJob(job.id, task.id)).stdout.includes('job-ready')), 'background output is available while the process remains alive');
  const first = await readProcessJob(job.id, task.id);
  assert((await readProcessJob(job.id, task.id, first.nextOffset)).stdout === '', 'incremental job reads do not repeat earlier output');
  let denied = false; try { await readProcessJob(job.id, 'another-conversation'); } catch { denied = true; }
  assert(denied, 'background output cannot cross conversation ownership');
  let protectedMutation = false; try { assertTaskMutable(task.id); } catch { protectedMutation = true; }
  assert(protectedMutation, 'live background work protects task settings and deletion from races');
  await invoke(C.chatSetActiveSession, task.id); await window.loadFile(path.join(output, 'index.html'));
  assert(await until(async () => await js(`Boolean(document.querySelector('[data-background-jobs]'))`)), 'real workbench displays the background job panel');
  await js(`document.querySelector('[data-background-jobs]').open=true`);
  assert(await until(async () => await js(`Boolean(document.querySelector('[data-job-id="${job.id}"][data-job-status="running"]'))`)), 'background job stays visible after the main run has finished');
  await js(`Array.from(document.querySelectorAll('[data-job-id="${job.id}"] button')).find(button=>button.textContent.includes('停止')).click()`);
  assert(await until(async () => (await readProcessJob(job.id, task.id)).job.status === 'cancelled'), 'UI stop waits for background process termination');
  const noisy = await command.execute({ command: nativeNode, args: ['-e', "process.stdout.write('x'.repeat(200000))"], background: true }) as typeof started;
  assert(await until(async () => (await readProcessJob(noisy.data.job.id, task.id)).job.status !== 'running'), 'large background output settles without retaining the complete stream');
  const tail = await readProcessJob(noisy.data.job.id, task.id);
  assert(tail.job.status === 'completed' && tail.truncated && Buffer.byteLength(tail.stdout) <= 65536, 'background output keeps a bounded tail and reports dropped history');
  const outside = path.join(output, 'outside-isolation.txt');
  if (isolationBackend()) {
    const allowed = await runCommandProcess(nativeNode, ['-e', "require('fs').writeFileSync('inside-isolation.txt','ok')"], { cwd: root, timeoutMs: 10000, maxBufferBytes: 8192, processIsolation: 'workspace_write' });
    assert(allowed.exitCode === 0 && fs.existsSync(path.join(root, 'inside-isolation.txt')), 'OS isolation allows writes inside the canonical workspace');
    const escaped = await runCommandProcess(nativeNode, ['-e', `require('fs').writeFileSync(${JSON.stringify(outside)},'wrong')`], { cwd: root, timeoutMs: 10000, maxBufferBytes: 8192, processIsolation: 'workspace_write' });
    assert(escaped.exitCode !== 0 && !fs.existsSync(outside), 'OS isolation denies writes outside the workspace');
    fs.symlinkSync(output, path.join(root, 'escape-link'), 'dir');
    const symlink = await runCommandProcess(nativeNode, ['-e', "require('fs').writeFileSync('escape-link/symlink-escape.txt','wrong')"], { cwd: root, timeoutMs: 10000, maxBufferBytes: 8192, processIsolation: 'workspace_write' });
    assert(symlink.exitCode !== 0 && !fs.existsSync(path.join(output, 'symlink-escape.txt')), 'workspace symlinks do not bypass OS write isolation');
  } else {
    let refused = false; try { await runCommandProcess(nativeNode, ['-e', ''], { cwd: root, timeoutMs: 1000, maxBufferBytes: 1024, processIsolation: 'workspace_write' }); } catch { refused = true; }
    assert(refused, 'requested isolation fails closed when this platform has no backend');
  }
  const defaults = await invoke(C.configGetWorkbench) as import('../src/shared/contracts').WorkbenchConfig;
  await invoke(C.configSaveWorkbench, { defaultModel: defaults.defaultModel, instructions: defaults.instructions, permissions: { ...defaults.permissions, shell: { ...defaults.permissions.shell, processIsolation: 'workspace_write', backgroundTimeoutMs: 12000 } } });
  const persistedDefaults = await invoke(C.configGetWorkbench) as import('../src/shared/contracts').WorkbenchConfig;
  assert(persistedDefaults.permissions.shell.processIsolation==='workspace_write' && persistedDefaults.permissions.shell.backgroundTimeoutMs===12000, 'process isolation and background limits survive the settings IPC and disk normalization');
  const newer = createActiveAgentSession('较新会话', project.id); updateSessionMessages(newer.id, [{role:'user',content:'较新会话'}]);getDb().prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(Date.now()+100000,newer.id);
  await invoke(C.projectMove, { projectId: project.id, direction: 'up' });
  assert(listActiveProjects()[0].id === project.id, 'manual project order is stored on the host');
  for (const title of ['中间轮次', 'future-only']) { const run = createRun(task.id, 'workbench', title); setConversationUser(run.id, title); recordConversationUpdate({ type: 'assistant-response', runId: run.id, content: title, status: 'completed' }); updateRun(run.id, { status: 'completed', completedAt: Date.now() }); }
  updateSessionMessages(task.id, runtime.getHistory());
  await invoke(C.chatSetActiveSession, task.id); await window.loadFile(path.join(output, 'index.html'));
  assert(await until(async () => await js(`Boolean(document.querySelector('[data-project-id="${project.id}"] .project-node-toggle'))`)), 'project order survives a real renderer reload');
  assert(await js(`document.querySelector('.workbench-project-tree [data-project-id]').dataset.projectId==='${project.id}'`), 'saved manual order determines the first project row');
  const moveInUI = async (direction: 'up' | 'down') => {
    await js(`document.querySelector('[data-project-id="${project.id}"] [data-project-action="manage"]').click()`);
    await until(async () => await js(`Boolean(document.querySelector('[data-project-action="move-${direction}"]'))`));
    await js(`document.querySelector('[data-project-action="move-${direction}"]').click()`);
    assert(await until(async () => await js(`(document.querySelector('.workbench-project-tree [data-project-id]').dataset.projectId==='${project.id}')===${direction === 'up'}`)), `project menu ${direction} action updates host order and the rendered list`);
  };
  await moveInUI('down'); await moveInUI('up');
  await js(`document.querySelector('[data-project-id="${project.id}"] .project-node-toggle').click()`);
  assert(await until(async () => await js(`Boolean(document.querySelector('.sidebar [data-session-id="${task.id}"]'))`)), 'project conversations remain accessible after runtime upgrades');
  const openMenu = async () => { await js(`document.querySelector('.sidebar [data-session-id="${task.id}"] .session-actions button').click()`); await until(async () => await js(`Boolean(document.querySelector('[data-session-action="pin"]'))`)); };
  await openMenu(); await js(`document.querySelector('[data-session-action="pin"]').click()`);
  assert(await until(async () => await js(`Boolean(document.querySelector('.sidebar [data-session-id="${task.id}"] .session-pin'))`)), 'pinning through the session menu updates the real conversation list');
  assert(await js(`document.querySelector('[data-project-id="${project.id}"] [data-session-id]').dataset.sessionId==='${task.id}'`), 'pinned conversation leads a newer ordinary conversation');
  await openMenu(); await js(`document.querySelector('[data-session-action="fork"]').click()`);
  assert(await until(async () => await js(`Boolean(document.querySelector('[data-dialog-kind="fork-conversation"] [role="combobox"]'))`)), 'fork dialog opens with completed-round selection');
  await js(`document.querySelector('[data-dialog-kind="fork-conversation"] [role="combobox"]').click()`);
  await until(async () => await js(`Boolean(document.querySelector('[data-option-value="${result.runId}"]'))`));
  await js(`document.querySelector('[data-option-value="${result.runId}"]').click()`);
  const usageBefore = getUsageOverview();
  await js(`document.querySelector('[data-confirm-fork]').click()`);
  assert(await until(() => Boolean(getDb().prepare("SELECT id FROM sessions WHERE title LIKE '%分支'").get())), 'fork creates a new conversation from the selected completed prefix');
  const child = getDb().prepare("SELECT id FROM sessions WHERE title LIKE '%分支'").get() as { id: string };
  const childSession = getSessionById(child.id)!;
  assert(childSession.messages.some(message => message.content === data.input) && !childSession.messages.some(message => message.content === 'future-only'), 'fork includes steering before the cut and excludes later history');
  assert(getConversationPage(child.id).rounds.length === 1 && getConversationPage(task.id).rounds.length === 3, 'fork preserves its selected prefix without rewriting the source');
  assert(!getDb().prepare('SELECT id FROM approval_records WHERE session_id=?').get(child.id) && !getDb().prepare('SELECT id FROM task_message_queue WHERE session_id=?').get(child.id), 'fork does not inherit live approvals or queued execution');
  const usageAfter = getUsageOverview();
  assert(usageAfter.totals.runCount === usageBefore.totals.runCount && usageAfter.totals.totalTokens === usageBefore.totals.totalTokens, 'inherited rounds do not double-count execution or token usage');
  let wrongCut = false; try { await invoke(C.chatForkSession, { sessionId: child.id, throughRunId: result.runId }); } catch { wrongCut = true; }
  assert(wrongCut, 'fork rejects a completed round belonging to another conversation');
  assert(await until(async () => await js(`Boolean(document.querySelector('.conversation-round[data-conversation-round^="fork:"]'))`)), 'selected fork renders its inherited conversation in the desktop UI');
  await stopAllProcessJobs(); deleteActiveAgentSession(task.id);
  assert(getConversationPage(child.id).rounds.length === 1, 'fork history remains intact after its source conversation is deleted');
  fs.writeFileSync(path.join(output, 'harness-upgrades.png'), (await captureNativePage(window)).toPNG());
  fs.writeFileSync(path.join(output, 'harness-upgrades-result.json'), JSON.stringify({ taskId: task.id, childId: child.id, steeringRunId: result.runId, jobId: job.id, platform: process.platform, isolationBackend: isolationBackend() || null }));
}
