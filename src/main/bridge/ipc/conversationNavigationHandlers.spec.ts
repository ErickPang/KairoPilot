import { beforeEach, describe, expect, it, vi } from 'vitest';
import { KAIRO_INVOKE as C } from '../../../shared/ipc';
const mocks = vi.hoisted(() => ({
  requireTask: vi.fn(), updateTaskSettings: vi.fn(), confirmFullAccess: vi.fn(),
  handlers: new Map<string, (_event: unknown, input: unknown) => unknown>(),
  getConversationPage: vi.fn(), getConversationNavigation: vi.fn(), getConversationDetails: vi.fn()
}));
vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (_event: unknown, input: unknown) => unknown) => mocks.handlers.set(channel, handler) } }));
vi.mock('../../store/conversation', () => mocks);
vi.mock('../../store/taskPages', () => ({ getActiveSessionSummary: vi.fn(), getSessionMessagePage: vi.fn(), querySessionPage: vi.fn() }));
vi.mock('../../services/taskSettingsService', () => mocks);
vi.mock('./fullAccessConfirmation', () => mocks);
vi.mock('../../services/taskOrganizationService', () => ({ archiveTask: vi.fn(), createTaskReference: vi.fn(), getTaskDraft: vi.fn(), readTask: vi.fn(), saveTaskDraft: vi.fn() }));
import { registerTaskOrganizationHandlers } from './taskOrganizationHandlers';
const invoke = (channel: string, input: unknown) => mocks.handlers.get(channel)!(null, input);
beforeEach(() => { vi.clearAllMocks(); mocks.handlers.clear(); registerTaskOrganizationHandlers(); });
describe('conversation navigation IPC', () => {
  it('requires native confirmation before granting full access', async () => {
    const sender = {};
    const handler = mocks.handlers.get(C.chatUpdateTaskSettings)!;
    const task = { title: 'Current task' };
    const input = { sessionId: 'task', executionProfile: 'trusted_automation' };
    mocks.requireTask.mockReturnValue(task);
    await expect(handler({ sender }, { ...input, approvalPolicyVersion: 2 })).rejects.toThrow();
    expect(mocks.confirmFullAccess).not.toHaveBeenCalled();
    mocks.confirmFullAccess.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await expect(handler({ sender }, input)).resolves.toBe(task);
    expect(mocks.confirmFullAccess).toHaveBeenCalledWith(sender, task.title);
    expect(mocks.updateTaskSettings).not.toHaveBeenCalled();
    await handler({ sender }, input);
    expect(mocks.updateTaskSettings).toHaveBeenCalledWith('task', input);
  });
  it('forwards only validated session-scoped directory and target queries', () => {
    invoke(C.chatConversationNavigation, { sessionId: 'task', before: 100 });
    expect(mocks.getConversationNavigation).toHaveBeenCalledWith('task', 100);
    invoke(C.chatConversation, { sessionId: 'task', aroundRunId: 'round' });
    expect(mocks.getConversationPage).toHaveBeenCalledWith('task', undefined, 'round');
  });
  it('rejects conflicting selectors, invalid cursors and extra fields before reading data', () => {
    for (const value of [{ sessionId: '' }, { sessionId: 'task', before: 0 }, { sessionId: 'task', before: 1.5 }, { sessionId: 'task', extra: true }]) {
      expect(() => invoke(C.chatConversationNavigation, value)).toThrow();
    }
    expect(() => invoke(C.chatConversation, { sessionId: 'task', before: 1, aroundRunId: 'round' })).toThrow();
    expect(() => invoke(C.chatConversation, { sessionId: 'task', aroundRunId: '' })).toThrow();
    expect(mocks.getConversationNavigation).not.toHaveBeenCalled();
    expect(mocks.getConversationPage).not.toHaveBeenCalled();
  });
});
