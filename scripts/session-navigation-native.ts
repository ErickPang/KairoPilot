import fs from 'node:fs';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { createActiveProject } from '../src/main/services/projectService';
import { createActiveAgentSession } from '../src/main/services/chatService';
import { createRun, getDb, setActiveSessionId, updateRun, updateSessionMessages } from '../src/main/store/chat';
import { querySessionPage } from '../src/main/store/taskPages';
import { recordConversationUpdate, setConversationUser } from '../src/main/store/conversation';
import { KAIRO_INVOKE as C } from '../src/shared/ipc';
import type { SessionSummary } from '../src/shared/contracts';
import { captureNativePage } from './native-capture';

type Invoke = <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>;
export async function verifySessionNavigation(window: BrowserWindow, invoke: Invoke, output: string, assert: (condition: unknown, label: string) => void) {
  const js = (source: string) => window.webContents.executeJavaScript(source);
  const until = async (condition: string) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await js(`Boolean(${condition})`)) return true;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    return false;
  };
  const root = path.join(output, 'navigation-projects'); fs.mkdirSync(root);
  assert(await until(`document.querySelector('[data-recent-toggle][aria-expanded="true"]')`), 'a workbench without projects opens recent conversations automatically');
  const dailyRoot = path.join(root, 'daily'); fs.mkdirSync(dailyRoot);
  const codeRoot = path.join(root, 'code'); fs.mkdirSync(codeRoot);
  const daily = createActiveProject('日常沟通', dailyRoot);
  const code = createActiveProject('KairoPilot', codeRoot);
  for (const [index, name] of ['moxiang-ai', '非车核保智能化', '个人知识库', 'ai-news-press', 'markdown-to-x', 'WorkPilot'].entries()) {
    const folder = path.join(root, `project-${index}`); fs.mkdirSync(folder); createActiveProject(name, folder);
  }
  const db = getDb();
  const emptyIds = Array.from({ length: 12 }, () => createActiveAgentSession('New Chat').id);
  const titles = ['今天的科技资讯整理', '运行机制与上下文优化', '周报提纲与表达调整', '临时问题与想法', '下一次迭代的实施计划', '接口联调记录', '整理文章的表达结构', '文件处理流程核对'];
  let selected!: SessionSummary;
  for (let index = 0; index < 58; index += 1) {
    const title = titles[index] || `较早的讨论 ${index - titles.length + 1}`;
    const projectId = index % 3 === 0 ? daily.id : index % 3 === 1 ? code.id : undefined;
    const task = createActiveAgentSession(title, projectId);
    updateSessionMessages(task.id, [
      { role: 'user', content: index === 0 ? '把这次会话侧栏的变化整理一下。' : title, timestamp: Date.now() },
      { role: 'assistant', content: index === 0 ? '现在左侧以项目作为入口。\n\n- 展开项目查看所属会话。\n- 跨项目查找时可以展开「最近」。\n- 项目内更早的会话通过「加载更多」继续查看。\n\n这是一条界面预览用的示例会话。' : '界面预览示例内容。', timestamp: Date.now() }
    ]);
    const run = createRun(task.id, 'workbench', title);
    setConversationUser(run.id, index === 0 ? '把这次会话侧栏的变化整理一下。' : title);
    recordConversationUpdate({ type: 'assistant-response', status: 'completed', sessionId: task.id, runId: run.id, content: index === 0 ? '现在左侧以项目作为入口。\n\n- 展开项目查看所属会话。\n- 项目内会话采用紧凑单行，只显示需要关注的运行状态。\n- 项目内更早的会话通过「加载更多」继续查看。\n\n这是一条界面预览用的示例会话。' : '界面预览示例内容。' });
    updateRun(run.id, { status: index === 1 ? 'paused' : 'completed', completedAt: Date.now() });
    db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(Date.now() - index * 3600000, task.id);
    if (index === 0) selected = task;
  }
  // A waiting session older than the first page must remain discoverable without loading history.
  const waiting = createActiveAgentSession('等待确认的文件操作', code.id);
  const waitingRun = createRun(waiting.id, 'workbench', 'preview'); updateRun(waitingRun.id, { status: 'waiting_approval' });
  db.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(1, waiting.id);
  setActiveSessionId(selected.id, 'workbench');
  await invoke(C.chatSetActiveSession, selected.id);
  await js(`localStorage.setItem('kairo.workbench.recentExpanded','false')`);
  await window.loadFile(path.join(output, 'index.html'));
  assert(await until(`document.querySelectorAll('.workbench-project-tree [data-project-id]').length===8`), 'projects are the primary navigation and remain visible without expanding conversations');
  assert(await js(`!document.querySelector('.standalone-sessions')&&!document.querySelector('[data-session-history-toggle]')&&!document.querySelector('.session-project-filter')&&!document.querySelector('[data-session-view]')`), 'independent/history categories and view-switch controls are absent');
  assert(await js(`document.querySelector('[data-recent-toggle]').getAttribute('aria-expanded')==='false'&&!document.querySelector('.sidebar [data-session-id]')`), 'projects and recent conversations start collapsed in a fresh workbench');
  assert(await until(`document.querySelector('.message.assistant')`), 'selected conversation remains readable with its project collapsed');
  const capture = async (name: string) => {
    await js(`document.querySelector('.sidebar .session-list').scrollTop=0; document.activeElement.blur()`);
    await new Promise(resolve => setTimeout(resolve, 180));
    fs.writeFileSync(path.join(output, `session-navigation-${name}.png`), (await captureNativePage(window)).toPNG());
    const rect = await js(`(()=>{const r=document.querySelector('.workbench-navigation').getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.width),height:Math.round(r.height)}})()`);
    fs.writeFileSync(path.join(output, `session-sidebar-${name}.png`), (await window.webContents.capturePage(rect)).toPNG());
  };
  for (const theme of ['light', 'dark']) {
    await invoke(C.configSaveAppearance, { theme });
    await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    await capture(theme);
  }
  await invoke(C.configSaveAppearance, { theme: 'light' });
  await js(`document.documentElement.dataset.theme='light';document.querySelector('[data-project-id="${daily.id}"] .project-node-toggle').click()`);
  assert(await until(`document.querySelectorAll('[data-project-id="${daily.id}"] [data-session-id]').length===5`), 'expanding a project shows five recent conversations in that project');
  assert(await js(`!document.querySelector('[data-project-id="${daily.id}"] .session-project-name')`), 'project rows do not repeat their parent project name');
  await capture('expanded-light');
  await js(`document.querySelector('[data-project-id="${daily.id}"] [data-session-load-more]').click()`);
  assert(await until(`document.querySelectorAll('[data-project-id="${daily.id}"] [data-session-id]').length===10`), 'project load more appends earlier conversations in place');
  const dailyIds = querySessionPage(undefined, { projectId: daily.id, filter: 'open', limit: 100 }).items.map(item => item.id);
  assert(await js(`Array.from(document.querySelectorAll('[data-project-id="${daily.id}"] [data-session-id]')).every(row=>${JSON.stringify(dailyIds)}.includes(row.dataset.sessionId))`), 'project navigation never mixes conversations from other projects');
  await js(`document.querySelector('[data-project-id="${daily.id}"] .project-node-toggle').click();document.querySelector('[data-recent-toggle]').click()`);
  assert(await until(`document.querySelectorAll('.recent-sessions [data-session-id]').length>5`), 'recent is one cross-project shortcut rather than another conversation category');
  assert(await js(`Array.from(document.querySelectorAll('.sidebar [data-session-id]')).every(row=>!${JSON.stringify(emptyIds)}.includes(row.dataset.sessionId))`), 'unused placeholders do not clutter the sidebar');
  assert(await js(`!document.querySelector('.sidebar [data-session-status="completed"]')&&!document.querySelector('.sidebar [aria-label="删除会话"]')`), 'idle completion and inline delete actions are absent');
  assert(await until(`document.querySelector('.recent-sessions [data-session-id="${waiting.id}"]')`), 'waiting work beyond the first page remains available in recent');
  await js(`document.querySelector('[data-project-id="${daily.id}"] .project-node-toggle').click()`);
  assert(await until(`document.querySelectorAll('.sidebar [data-session-id="${selected.id}"]').length===2`), 'project and recent entries point to the same underlying conversation');
  await js(`document.querySelector('[data-project-id="${daily.id}"] [data-session-id="${selected.id}"] .session-actions button').click()`);
  await until(`document.querySelector('[data-session-action="rename"]')`);
  await js(`document.querySelector('[data-session-action="rename"]').click()`);
  assert(await until(`document.querySelectorAll('.session-title-input').length===1`), 'renaming edits only the chosen row when a conversation has two navigation entries');
  await js(`(()=>{const input=document.querySelector('.session-title-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'今天的科技资讯整理 · 已重命名');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await js(`document.querySelector('.session-title-input').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  assert(await until(`Array.from(document.querySelectorAll('.sidebar [data-session-id="${selected.id}"] .session-title')).filter(row=>row.textContent.includes('已重命名')).length===2`), 'saving a title updates both navigation entries');
  await js(`document.querySelector('[data-project-id="${daily.id}"] .project-node-toggle').click()`);
  await js(`document.querySelector('.sidebar [data-session-id="${selected.id}"] .session-actions button').click()`);
  assert(await until(`document.querySelectorAll('.session-context-menu [data-session-action]').length===5`), 'more menu exposes rename, archive and delete actions');
  await js(`document.querySelector('[data-session-action="delete"]').click()`);
  assert(await until(`document.querySelector('[data-dialog-kind="confirm-action"]')`), 'deleting through the menu still requires explicit confirmation');
  await js(`document.querySelector('[data-dialog-kind="confirm-action"] .btn-secondary').click()`);
  assert(await until(`!document.querySelector('[data-dialog-kind="confirm-action"]')`), 'deletion confirmation can be cancelled');
  assert(Boolean(db.prepare('SELECT id FROM sessions WHERE id=?').get(selected.id)), 'cancelling deletion retains the conversation and its content');
  await js(`document.querySelector('.recent-sessions [data-session-load-more]').click()`);
  assert(await until(`document.querySelectorAll('.recent-sessions [data-session-id]').length>=59`), 'recent load more appends older conversations');
  await js(`(()=>{const input=document.querySelector('.sidebar-search-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'今天的科技资讯');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  assert(await until(`document.querySelectorAll('.session-search-results [data-session-id]').length===1&&document.querySelector('.session-search-results [data-session-id="${selected.id}"]')`), 'search finds conversations globally without opening each project');
  await js(`document.querySelector('.sidebar-search-clear').click()`);
  assert(await until(`document.querySelector('.workbench-project-tree')&&document.querySelector('[data-recent-toggle][aria-expanded="true"]')`), 'clearing search restores the project navigation and recent state');
  await js(`document.querySelector('[data-recent-toggle]').click()`);
  const reusedA = await invoke<SessionSummary>(C.chatCreateSession, { projectId: daily.id, reuseBlank: true });
  const reusedB = await invoke<SessionSummary>(C.chatCreateSession, { projectId: daily.id, reuseBlank: true });
  assert(reusedA.id === reusedB.id, 'repeated new-conversation actions reuse a compatible empty conversation');
  await invoke(C.chatSetActiveSession, selected.id);
  await window.loadFile(path.join(output, 'index.html'));
  assert(await until(`document.querySelector('[data-recent-toggle][aria-expanded="false"]')&&document.querySelectorAll('.workbench-project-tree [data-project-id]').length===8`), 'project and recent collapse state survives a page reload');
  assert(querySessionPage(undefined, { hideEmpty: true, filter: 'open' }).items.every(item => !emptyIds.includes(item.id)), 'hiding unused sessions is read-only and does not delete stored records');
  assert((db.prepare(`SELECT COUNT(*) AS count FROM sessions WHERE id IN (${emptyIds.map(() => '?').join(',')})`).get(...emptyIds) as { count: number }).count === emptyIds.length, 'all existing empty records remain stored');
  window.show();
}
