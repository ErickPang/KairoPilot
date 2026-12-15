import fs from 'node:fs';
import path from 'node:path';
import { getExecutionLimits } from './executionLimits';
import { getDb } from '../store/chat';
import { hasProcessJobs } from '../core/tools/processJobs';

const directoryLeases = new Map<string, {root:string; writes:boolean}>();
function directoryForTask(sessionId:string) {
  const row=getDb().prepare('SELECT execution_root,execution_settings FROM sessions WHERE id=?').get(sessionId) as {execution_root?:string;execution_settings?:string}|undefined;
  if(!row?.execution_root)return undefined;
  const settings=JSON.parse(row.execution_settings||'{}');
  const profile=settings.permissions?.executionProfile;
  return {root:fs.realpathSync(row.execution_root),writes:profile!=='chat_only'&&profile!=='read_only_workspace'};
}
function overlaps(a:string,b:string){const relative=path.relative(a,b);return !relative||(!relative.startsWith(`..${path.sep}`)&&relative!=='..'&&!path.isAbsolute(relative));}

const executingSessions = new Set<string>();
const unsettled = "status IN ('running','waiting_approval','paused')";
let shuttingDown = false;

export function setWorkbenchShuttingDown(value: boolean) { shuttingDown = value; }
export function isWorkbenchShuttingDown() { return shuttingDown; }
export function hasLiveTaskExecution() { return executingSessions.size > 0; }
export function isTaskExecuting(sessionId: string) { return executingSessions.has(sessionId); }

function hasPendingRun(sessionId: string, exceptRunId = '') {
  return Boolean(getDb().prepare(`SELECT id FROM runs WHERE session_id = ? AND id != ? AND ${unsettled} LIMIT 1`).get(sessionId, exceptRunId));
}

export function isTaskBusy(sessionId: string) {
  return isTaskExecuting(sessionId) || hasPendingRun(sessionId);
}

export function assertTaskMutable(sessionId: string) {
  if (isTaskBusy(sessionId) || hasProcessJobs(sessionId)) throw new Error('Finish or cancel this task’s pending run and background jobs first.');
}

export function assertWorkbenchIdle() {
  if (hasLiveTaskExecution() || hasProcessJobs() || getDb().prepare(`SELECT id FROM runs WHERE ${unsettled} LIMIT 1`).get()) {
    throw new Error('Finish or cancel the pending run before changing execution configuration.');
  }
}

export async function withTaskExecution<T>(sessionId: string, operation: () => Promise<T>, options: { resumeRunId?: string; cancellation?: boolean } = {}): Promise<T> {
  if (shuttingDown) throw new Error('Application is quitting. Start a new conversation after reopening.');
  if (isTaskExecuting(sessionId)) throw new Error('This task execution is already in progress.');
  if (!options.cancellation && hasPendingRun(sessionId, options.resumeRunId)) throw new Error('Finish or cancel this task’s pending run first.');
  const directory = options.cancellation ? undefined : directoryForTask(sessionId);
  if (!options.cancellation) {
    const limits = getExecutionLimits();
    if (executingSessions.size >= limits.maxConcurrent) throw new Error('EXECUTION_CAPACITY: 已达到并发上限，请等待其他任务结束后重试，或将消息加入队列。');
    if (directory && limits.serializeDirectoryWrites) {
      for (const [id,lease] of directoryLeases) {
        if (!isTaskBusy(id) && !hasProcessJobs(id)) { directoryLeases.delete(id); continue; }
        if (id !== sessionId && (lease.writes || directory.writes) && (overlaps(lease.root,directory.root)||overlaps(directory.root,lease.root))) throw new Error('DIRECTORY_BUSY: 同一目录已有写任务或后台进程。请先完成或停止该任务；可在执行设置调整串行策略。');
      }
      const pending=getDb().prepare("SELECT s.id FROM sessions s JOIN runs r ON r.session_id=s.id WHERE s.id!=? AND r.status IN ('running','paused','waiting_approval')").all(sessionId) as {id:string}[];
      for(const item of pending){const other=directoryForTask(item.id);if(other&&(other.writes||directory.writes)&&(overlaps(other.root,directory.root)||overlaps(directory.root,other.root)))throw new Error('DIRECTORY_BUSY: 此目录有尚未完成的写任务，请先继续或取消该任务。');}
    }
  }
  if(directory)directoryLeases.set(sessionId,directory);
  executingSessions.add(sessionId);
  try {
    return await operation();
  } finally {
    executingSessions.delete(sessionId);
  }
}

export function assertNoLiveExecution() {
  if (hasLiveTaskExecution()) throw new Error('Pause or cancel the active execution first.');
}
