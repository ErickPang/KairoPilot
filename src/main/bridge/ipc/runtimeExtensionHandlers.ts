import { previewStorageCleanup, cleanStorageSnapshots } from '../../services/storageMaintenance';
import { getExecutionLimits, saveExecutionLimits } from '../../services/executionLimits';
import { assertWorkbenchIdle } from '../../services/workbenchExecution';
import { registerArtifact } from '../../core/tools/artifacts';
import { getRunById } from '../../store/chat';
import { permissionGuardForSession } from '../../services/projectService';
import { ipcMain } from 'electron';
import { z } from 'zod';
import { KAIRO_INVOKE as C } from '../../../shared/ipc';
import { forkConversation } from '../../services/conversationForkService';
import { pinConversation, moveProject } from '../../services/navigationService';
import { requireTask } from '../../services/taskSettingsService';
import { listProcessJobs, readProcessJob, stopProcessJob } from '../../core/tools/processJobs';
import { redactSensitiveText } from '../../core/security/permissions';

const id = z.string().trim().min(1).max(200);
export function registerRuntimeExtensionHandlers() {
  const days=z.number().int().min(7).max(3650);
  ipcMain.handle(C.storagePreview,(_,value)=>previewStorageCleanup(days.parse(value)));
  ipcMain.handle(C.storageClean,(_,value)=>{const input=z.object({retentionDays:days,token:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(value);return cleanStorageSnapshots(input.retentionDays,input.token);});
  ipcMain.handle(C.executionLimitsGet,()=>getExecutionLimits());
  ipcMain.handle(C.executionLimitsSave,(_,value)=>{const input=z.object({maxConcurrent:z.number().int().min(1).max(16),serializeDirectoryWrites:z.boolean()}).strict().parse(value);assertWorkbenchIdle();saveExecutionLimits(input);return input;});
  ipcMain.handle(C.artifactRegister, async (_, value) => { const input = z.object({sessionId:id,runId:id,path:z.string().min(1).max(4096)}).strict().parse(value); const task = requireTask(input.sessionId); if(task.archivedAt || getRunById(input.runId)?.sessionId!==task.id) throw new Error('Artifact run is unavailable.'); return registerArtifact(input.runId,input.path,permissionGuardForSession(task)); });
  ipcMain.handle(C.chatPinSession, (_, value) => { const input = z.object({ sessionId: id, pinned: z.boolean() }).strict().parse(value); pinConversation(input.sessionId, input.pinned); });
  ipcMain.handle(C.projectMove, (_, value) => { const input = z.object({ projectId: id, direction: z.enum(['up','down']) }).strict().parse(value); moveProject(input.projectId, input.direction); });
  ipcMain.handle(C.chatForkSession, (_, value) => { const input = z.object({ sessionId: id, throughRunId: id }).strict().parse(value); return forkConversation(input.sessionId, input.throughRunId); });
  ipcMain.handle(C.backgroundJobsList, (_, value) => { const sessionId = id.parse(value); requireTask(sessionId); return listProcessJobs(sessionId).map(job => ({ ...job, error: job.error ? redactSensitiveText(job.error) : undefined })); });
  ipcMain.handle(C.backgroundJobOutput, async (_, value) => {
    const input = z.object({ sessionId: id, jobId: id, offset: z.number().int().nonnegative().optional() }).strict().parse(value); requireTask(input.sessionId);
    const output = await readProcessJob(input.jobId, input.sessionId, input.offset);
    return { ...output, stdout: redactSensitiveText(output.stdout), stderr: redactSensitiveText(output.stderr), job: { ...output.job, error: output.job.error ? redactSensitiveText(output.job.error) : undefined } };
  });
  ipcMain.handle(C.backgroundJobStop, async (_, value) => { const input = z.object({ sessionId: id, jobId: id }).strict().parse(value); requireTask(input.sessionId); return stopProcessJob(input.jobId, input.sessionId); });
}
