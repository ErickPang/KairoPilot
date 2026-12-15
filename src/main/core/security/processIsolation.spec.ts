import { describe, expect, it } from 'vitest';
import { isolationBackend, isolateProcess, seatbeltWriteProfile } from './processIsolation';
import { PermissionGuard } from './permissions';
describe('process isolation boundary', () => {
  it('does not silently advertise an unsupported platform and leaves disabled execution unchanged', () => {
    expect(isolationBackend('win32')).toBeUndefined();
    const launch = isolateProcess('node', ['a'], '/fixture', false);
    expect({ command: launch.command, args: launch.args }).toEqual({ command: 'node', args: ['a'] });
  });
  it('quotes arbitrary workspace paths instead of allowing profile injection', () => {
    const profile = seatbeltWriteProfile('/tmp/a"\n(allow file-write*)', '/tmp/private');
    expect(profile).toContain(JSON.stringify('/tmp/a"\n(allow file-write*)')); expect(profile).toContain('(deny file-write*)');
  });
  it.each(['approved_execution','trusted_automation'] as const)('preserves explicit confinement in the %s profile', executionProfile => {
    const guard = new PermissionGuard({ executionProfile, fileSystem: { read: true, write: true, allowedPaths: ['/fixture'] }, network: { enabled: false }, shell: { enabled: true, allowedCommands: [], processIsolation: 'workspace_write', backgroundTimeoutMs: 12000 } });
    expect(guard.getShellExecutionPolicy()).toMatchObject({ processIsolation: 'workspace_write', backgroundTimeoutMs: 12000 });
  });
});
