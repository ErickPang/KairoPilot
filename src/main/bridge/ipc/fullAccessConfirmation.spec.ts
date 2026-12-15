import { expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { confirmFullAccess } from './fullAccessConfirmation';

const electron = vi.hoisted(() => ({
  app: {getLocale: () => 'zh-CN'},
  BrowserWindow: {fromWebContents: vi.fn()},
  dialog: {showMessageBox: vi.fn()}
}));
vi.mock('electron', () => electron);

it('requires an explicit choice in the owning window and defaults to cancellation', async () => {
  const sender = {} as WebContents;
  const owner = {isDestroyed: vi.fn().mockReturnValue(false)};
  electron.BrowserWindow.fromWebContents.mockReturnValue(owner);
  electron.dialog.showMessageBox.mockResolvedValueOnce({response:0}).mockResolvedValue({response:1});
  expect(await confirmFullAccess(sender, 'fixture')).toBe(false);
  expect(electron.dialog.showMessageBox).toHaveBeenCalledWith(owner,expect.objectContaining({cancelId:0, defaultId:0}));
  expect(await confirmFullAccess(sender)).toBe(true);
  owner.isDestroyed.mockReturnValueOnce(false).mockReturnValue(true);
  expect(await confirmFullAccess(sender, 'fixture')).toBe(false);
});
