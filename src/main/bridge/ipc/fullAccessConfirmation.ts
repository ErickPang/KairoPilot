import { app, BrowserWindow, dialog, type WebContents } from 'electron';

// A renderer cannot authorize its own elevation by sending a boolean over IPC.
export async function confirmFullAccess(sender: WebContents, taskTitle?: string) {
  const owner = BrowserWindow.fromWebContents(sender);
  if (!owner || owner.isDestroyed()) return false;
  const zh = app.getLocale().startsWith('zh');
  const message = taskTitle === undefined
    ? (zh ? '将完全访问设为所有新任务的默认权限？' : 'Use full access by default for all new tasks?')
    : (zh ? '为当前任务启用完全访问？' : 'Enable full access for this task?');
  const detail = zh
    ? '在工作台允许的范围内，任务可读写和删除文件、联网、执行命令及调用插件，无需逐次确认。请仅对可信任务启用。'
    : 'Within workbench limits, tasks may read, change or delete files, access the network, run commands and call plugins without further prompts. Enable only for trusted tasks.';
  const result = await dialog.showMessageBox(owner, {
    type: 'warning', message, detail: taskTitle === undefined ? detail : detail + '\n\n' + taskTitle.slice(0, 100),
    buttons: zh ? ['取消', '启用完全访问'] : ['Cancel', 'Enable full access'],
    defaultId: 0, cancelId: 0, noLink: true
  });
  return result.response === 1 && !owner.isDestroyed();
}
