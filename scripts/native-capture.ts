import type { BrowserWindow } from 'electron';

/** Hidden/rapidly resized Electron surfaces can temporarily lack a capturable Viz frame. */
export async function captureNativePage(window: BrowserWindow) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await window.webContents.capturePage();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'UnknownVizError' || attempt >= 2 || window.isDestroyed()) throw error;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }
}
