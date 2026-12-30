import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function isolationBackend(platform = process.platform): string | undefined {
  const candidates = platform === 'darwin' ? ['/usr/bin/sandbox-exec'] : platform === 'linux' ? ['/usr/bin/bwrap', '/bin/bwrap'] : [];
  return candidates.find(file => { try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; } });
}
export function seatbeltWriteProfile(workspace: string, temporary: string): string {
  const quote = (value: string) => JSON.stringify(value);
  return `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath ${quote(workspace)}) (subpath ${quote(temporary)}) (literal "/dev/null"))\n`;
}
/** File-effect confinement only: it does not claim complete read or network isolation. */
export function isolateProcess(command: string, args: string[], cwd: string, enabled: boolean) {
  if (!enabled) return { command, args, env: process.env, dispose: () => {} };
  const backend = isolationBackend();
  if (!backend) throw new Error('PROCESS_ISOLATION_UNAVAILABLE: this platform needs macOS sandbox-exec or Linux bubblewrap. Execution was not started.');
  const workspace = fs.realpathSync(cwd);
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kairo-process-')));
  const env = { ...process.env, TMPDIR: temporary, TMP: temporary, TEMP: temporary };
  const dispose = () => fs.rmSync(temporary, { recursive: true, force: true });
  if (process.platform === 'darwin') return { command: backend, args: ['-p', seatbeltWriteProfile(workspace, temporary), command, ...args], env, dispose };
  return { command: backend, args: ['--die-with-parent', '--new-session', '--unshare-pid', '--ro-bind', '/', '/', '--bind', workspace, workspace, '--bind', temporary, temporary, '--proc', '/proc', '--dev', '/dev', '--chdir', workspace, '--', command, ...args], env, dispose };
}
