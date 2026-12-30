import { applyExecutionProfileConstraints, createDefaultPolicyConfig } from './contracts';
import type { AgentPermissionConfig, ExecutionProfile, TaskExecutionSettings, WorkbenchConfig } from './contracts';

export function permissionsForProfile(limits: AgentPermissionConfig, profile: ExecutionProfile): AgentPermissionConfig {
  const permissions = structuredClone(limits);
  permissions.executionProfile = profile;
  permissions.policy = {
    ...createDefaultPolicyConfig(profile),
    dataClass: limits.policy.dataClass,
    redactSensitiveOutput: true
  };
  return permissions;
}

// Both the renderer and the executor resolve the same snapshot. Only the main
// process can write a versioned snapshot, never an IPC-supplied permission object.
export function resolveTaskPermissions(config: WorkbenchConfig, settings?: TaskExecutionSettings) {
  const limits = config.permissions;
  const permissions = applyExecutionProfileConstraints(structuredClone(settings?.permissions ?? limits));
  permissions.fileSystem.read &&= limits.fileSystem.read;
  permissions.fileSystem.write &&= limits.fileSystem.write;
  permissions.network.enabled &&= limits.network.enabled;
  permissions.shell.enabled &&= limits.shell.enabled;
  permissions.shell.allowedCommands = permissions.shell.allowedCommands.filter(item => limits.shell.allowedCommands.includes(item));
  if (limits.shell.processIsolation === 'workspace_write') permissions.shell.processIsolation = 'workspace_write';
  if (limits.shell.backgroundTimeoutMs !== undefined) {
    permissions.shell.backgroundTimeoutMs = Math.min(permissions.shell.backgroundTimeoutMs ?? 600000, limits.shell.backgroundTimeoutMs);
  }
  const allowed = limits.network.allowedDomains;
  permissions.network.allowedDomains = permissions.network.allowedDomains.includes('*') ? [...allowed]
    : permissions.network.allowedDomains.filter(item => allowed.includes('*') || allowed.includes(item));
  if (!permissions.network.allowedDomains.length) permissions.network.enabled = false;
  if (settings && settings.approvalPolicyVersion !== 2) {
    const globalMode = config.legacyApprovalMode ?? limits.policy.approvalMode;
    const taskMode = permissions.policy.approvalMode;
    if (globalMode !== 'never' && globalMode !== taskMode) {
      permissions.policy.approvalMode = taskMode === 'never' ? globalMode : 'always';
    }
  }
  permissions.policy.redactSensitiveOutput ||= limits.policy.redactSensitiveOutput;
  const classes = ['public', 'project', 'sensitive'] as const;
  permissions.policy.dataClass = classes[Math.max(classes.indexOf(permissions.policy.dataClass), classes.indexOf(limits.policy.dataClass))];
  return permissions;
}
