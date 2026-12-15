import { APPROVAL_MODES } from '../../../shared/contracts';
import type { ApprovalDecisionScope } from '../../../shared/contracts';
import { z } from 'zod';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { approvalFingerprint, isReadOperation, sessionApprovalOperation, sessionWebReadOperation } from './sessionApproval';
import type { SessionApprovalPolicy } from './sessionApproval';
import {
  ApprovalMode,
  createDefaultPolicyConfig,
  DataClass,
  EnvironmentScope,
  ExecutionProfile,
  RiskLevel
} from '../../../shared/contracts';
import {
  PROTECTED_PROMPT_FILES,
  SENSITIVE_DIRS_BLACKLIST
} from './policyConstants';

const DEFAULT_SHELL_TIMEOUT_MS = 60_000;
const DEFAULT_SHELL_MAX_BUFFER_BYTES = 256 * 1024;
const TRUSTED_SHELL_TIMEOUT_MS = 120_000;
const TRUSTED_SHELL_MAX_BUFFER_BYTES = 1024 * 1024;

export interface ShellExecutionPolicy {
  backgroundTimeoutMs?: number;
  processIsolation?: 'off' | 'workspace_write';
  enabled: boolean;
  requiresApproval: boolean;
  timeoutMs: number;
  maxBufferBytes: number;
  allowInteractive: boolean;
}

const PolicySchema = z.object({
  approvalMode: z.enum(APPROVAL_MODES).optional(),
  environmentScope: z.enum(['workspace', 'allowed_paths', 'isolated_env']).optional(),
  dataClass: z.enum(['public', 'project', 'sensitive']).optional(),
  redactSensitiveOutput: z.boolean().optional()
});

type PermissionConfigInput = {
  executionProfile: ExecutionProfile;
  policy?: z.infer<typeof PolicySchema>;
  fileSystem: {
    read: boolean;
    write: boolean;
    allowedPaths: string[];
  };
  network: {
    enabled: boolean;
    allowedDomains?: string[];
  };
  shell: {
    enabled: boolean;
    allowedCommands: string[];
    timeoutMs?: number;
    maxBufferBytes?: number;
    allowInteractive?: boolean;
    backgroundTimeoutMs?: number;
    processIsolation?: 'off' | 'workspace_write';
  };
};

// Define the permission schema
export const PermissionSchema = z.object({
  executionProfile: z.enum(['chat_only', 'read_only_workspace', 'approved_execution', 'trusted_automation']).default('chat_only'),
  policy: PolicySchema.default(createDefaultPolicyConfig('chat_only')),
  fileSystem: z.object({
    read: z.boolean().default(false),
    write: z.boolean().default(false),
    allowedPaths: z.array(z.string()).default([]), // Absolute paths only
  }),
  network: z.object({
    enabled: z.boolean().default(false),
    allowedDomains: z.array(z.string()).optional(),
  }),
  shell: z.object({
    enabled: z.boolean().default(false),
    allowedCommands: z.array(z.string()).default([]), // e.g., ['git', 'npm']
    timeoutMs: z.number().int().positive().optional(),
    maxBufferBytes: z.number().int().positive().optional(),
    allowInteractive: z.boolean().optional(),
    backgroundTimeoutMs: z.number().int().positive().max(3600000).optional(),
    processIsolation: z.enum(['off', 'workspace_write']).optional()
  }),
});

export type PermissionConfig = z.infer<typeof PermissionSchema>;

export function resolvePathForContainment(targetPath: string): string {
  const absolutePath = path.resolve(targetPath);
  const missingSegments: string[] = [];
  let currentPath = absolutePath;

  while (!fs.existsSync(currentPath)) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      break;
    }
    missingSegments.unshift(path.basename(currentPath));
    currentPath = parentPath;
  }

  try {
    if (fs.existsSync(currentPath)) {
      const resolvedExistingPath = fs.realpathSync(currentPath);
      return missingSegments.length > 0
        ? path.join(resolvedExistingPath, ...missingSegments)
        : resolvedExistingPath;
    }
  } catch {
    // Ignore and fall back to resolved absolute path below.
  }

  return absolutePath;
}

export class PermissionGuard {
  private config: PermissionConfig;
  private sessionApprovalPolicy?: SessionApprovalPolicy;

  bindSessionApprovals(policy: SessionApprovalPolicy) { this.sessionApprovalPolicy = policy; }

  getApprovalContextKey() { return approvalFingerprint(this.config); }

  private getSessionApprovalOperation(tool: string, args: Record<string, unknown>) {
    if (!this.sessionApprovalPolicy || this.getToolRiskLevel(tool, args) === 'critical') return undefined;
    return sessionApprovalOperation(tool, args, {
      workspaceRoot: this.getDefaultWorkspacePath(),
      directoryForPath: (target, mode) => {
        if (!path.isAbsolute(target) || !this.checkFileSystem(target, mode)) return undefined;
        if (mode === 'write' && !this.checkFileSystem(target, 'read')) return undefined;
        const root = [...this.config.fileSystem.allowedPaths]
          .sort((a, b) => b.length - a.length).find(base => this.isPathSafe(base, target));
        return root && resolvePathForContainment(root);
      }
    });
  }

  private getReusableApprovalOperation(tool: string, args: Record<string, unknown>, decisionScope: ApprovalDecisionScope) {
    const original = this.getSessionApprovalOperation(tool, args);
    if (!original || decisionScope === 'once') return undefined;
    if (original.scope.kind === 'origin') return sessionWebReadOperation(tool, args, decisionScope);
    return decisionScope === 'session' ? original : undefined;
  }

  getSessionApprovalScope(tool: string, args: Record<string, unknown>, decisionScope: ApprovalDecisionScope = 'session') {
    return this.getReusableApprovalOperation(tool, args, decisionScope)?.scope;
  }

  rememberSessionApproval(tool: string, args: Record<string, unknown>, approvalId: string, decisionScope: ApprovalDecisionScope = 'session') {
    const operation = this.getReusableApprovalOperation(tool, args, decisionScope);
    if (!operation || !this.sessionApprovalPolicy) throw new Error('This operation does not support the requested conversation permission.');
    this.sessionApprovalPolicy.remember(operation.key, approvalId, decisionScope);
  }

  getDefaultWorkspacePath(): string | undefined {
    return this.config.fileSystem.allowedPaths[0];
  }

  constructor(config: PermissionConfigInput | PermissionConfig) {
    this.config = PermissionSchema.parse({
      ...config,
      policy: {
        ...createDefaultPolicyConfig(config.executionProfile),
        ...(typeof config.policy === 'object' && config.policy ? config.policy : {})
      }
    });
  }

  getExecutionProfile(): ExecutionProfile {
    return this.config.executionProfile;
  }

  getApprovalMode(): ApprovalMode {
    return this.config.policy.approvalMode ?? createDefaultPolicyConfig(this.config.executionProfile).approvalMode;
  }

  getEnvironmentScope(): EnvironmentScope {
    return this.config.policy.environmentScope ?? createDefaultPolicyConfig(this.config.executionProfile).environmentScope;
  }

  getDataClass(): DataClass {
    return this.config.policy.dataClass ?? createDefaultPolicyConfig(this.config.executionProfile).dataClass;
  }

  shouldRedactSensitiveOutput(): boolean {
    return this.config.policy.redactSensitiveOutput ?? createDefaultPolicyConfig(this.config.executionProfile).redactSensitiveOutput;
  }

  canReadFileSystem(): boolean {
    if (this.config.executionProfile === 'chat_only') {
      return false;
    }
    return this.config.fileSystem.read;
  }

  canWriteFileSystem(): boolean {
    if (this.config.executionProfile === 'chat_only' || this.config.executionProfile === 'read_only_workspace') {
      return false;
    }
    return this.config.fileSystem.write;
  }

  isNetworkEnabled(): boolean {
    if (this.config.executionProfile === 'chat_only') {
      return false;
    }
    return this.config.network.enabled;
  }

  getAllowedNetworkTargets(): string[] {
    return [...(this.config.network.allowedDomains ?? [])];
  }

  isShellEnabled(): boolean {
    return this.getShellExecutionPolicy().enabled;
  }

  getShellExecutionPolicy(): ShellExecutionPolicy {
    const approvalMode = this.getApprovalMode();
    const processLimits = { backgroundTimeoutMs: this.config.shell.backgroundTimeoutMs ?? 600000, processIsolation: this.config.shell.processIsolation ?? 'off' as const };
    if (!this.config.shell.enabled) {
      return {
        enabled: false,
        ...processLimits,
        requiresApproval: false,
        timeoutMs: this.config.shell.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
        maxBufferBytes: this.config.shell.maxBufferBytes ?? DEFAULT_SHELL_MAX_BUFFER_BYTES,
        allowInteractive: this.config.shell.allowInteractive ?? false
      };
    }

    if (this.config.executionProfile === 'trusted_automation') {
      return {
        enabled: true,
        ...processLimits,
        requiresApproval: approvalMode !== 'never' && approvalMode !== 'on_write',
        timeoutMs: this.config.shell.timeoutMs ?? TRUSTED_SHELL_TIMEOUT_MS,
        maxBufferBytes: this.config.shell.maxBufferBytes ?? TRUSTED_SHELL_MAX_BUFFER_BYTES,
        allowInteractive: this.config.shell.allowInteractive ?? false
      };
    }

    return {
      enabled: this.config.executionProfile === 'approved_execution',
      requiresApproval: approvalMode !== 'never',
      timeoutMs: this.config.shell.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS,
      backgroundTimeoutMs: this.config.shell.backgroundTimeoutMs ?? 600000,
      processIsolation: this.config.shell.processIsolation ?? 'off',
      maxBufferBytes: this.config.shell.maxBufferBytes ?? DEFAULT_SHELL_MAX_BUFFER_BYTES,
      allowInteractive: this.config.shell.allowInteractive ?? false
    };
  }

  shouldAllowHighRiskWrites(): boolean {
    return this.config.executionProfile === 'trusted_automation';
  }

  getToolRiskLevel(toolName: string, args: Record<string, unknown> = {}): RiskLevel {
    if (toolName.startsWith('plugin_')) return 'high';
    if (toolName === 'delete_file') {
      return 'critical';
    }

    if (toolName === 'execute_command') {
      const command = typeof args.command === 'string' ? args.command.toLowerCase() : '';
      if (/(^|\/)(rm|sudo|chmod|chown|mv|dd|launchctl|osascript)$/.test(command)) {
        return 'critical';
      }
      return 'high';
    }

    if (toolName === 'run_skill_script') {
      return 'high';
    }

    if (toolName === 'write_file' || toolName === 'edit_file') {
      const targetPath = String(args.path || args.file_path || '').toLowerCase();
      if (targetPath.includes('.env') || targetPath.includes('/.ssh/') || targetPath.endsWith('/.ssh')) {
        return 'critical';
      }
      return 'high';
    }

    if (toolName === 'web_search' || toolName === 'fetch_webpage' || toolName === 'http_request') {
      return 'medium';
    }

    if (toolName === 'read_file' || toolName === 'read_attachment' || toolName === 'list_directory' || toolName === 'system_info') {
      return this.getDataClass() === 'sensitive' ? 'medium' : 'low';
    }

    return 'medium';
  }

  shouldRequireApproval(toolName: string, args: Record<string, unknown> = {}): boolean {
    const approvalMode = this.getApprovalMode();
    if (approvalMode === 'never') {
      return false;
    }
    // Third-party annotations cannot downgrade external actions or grant session-wide permission.
    if (toolName.startsWith('plugin_')) return true;

    const operation = this.getSessionApprovalOperation(toolName, args);
    if (operation && this.sessionApprovalPolicy?.allows(operation.key)) return false;
    if (operation?.scope.kind === 'origin') {
      const site = this.getReusableApprovalOperation(toolName, args, 'session');
      const network = this.getReusableApprovalOperation(toolName, args, 'session_network_read');
      if ((site && this.sessionApprovalPolicy?.allows(site.key)) || (network && this.sessionApprovalPolicy?.allows(network.key))) return false;
    }


    if (approvalMode === 'always') {
      return true;
    }

    const isWriteTool = toolName === 'write_file' || toolName === 'edit_file' || toolName === 'delete_file';
    const isExternalTool = toolName === 'web_search'
      || toolName === 'fetch_webpage'
      || toolName === 'http_request'
      || toolName === 'execute_command'
      || toolName === 'run_skill_script';

    if (approvalMode === 'on_change') {
      return !isReadOperation(toolName, args);
    }

    if (approvalMode === 'on_write') {
      return isWriteTool || this.getToolRiskLevel(toolName, args) === 'critical';
    }

    if (approvalMode === 'on_external') {
      return isExternalTool || this.getToolRiskLevel(toolName, args) === 'critical';
    }

    return false;
  }

  /**
   * Check if a path is safe and strictly contained within the base path.
   * This prevents directory traversal attacks (e.g. ../../etc/passwd)
   */
  private isPathSafe(basePath: string, targetPath: string): boolean {
    const resolvedBase = resolvePathForContainment(basePath);
    const resolvedTarget = resolvePathForContainment(targetPath);
    // It must start with the base path + separator (to avoid matching /project-evil with /project),
    // or it must be exactly the base path.
    return resolvedTarget.startsWith(resolvedBase + path.sep) || resolvedTarget === resolvedBase;
  }

  /**
   * Check if a file path is allowed for reading or writing.
   * Enforces strict path containment within allowed directories and blocks sensitive paths.
   */
  checkFileSystem(targetPath: string, mode: 'read' | 'write'): boolean {
    const isRead = mode === 'read';
    const isWrite = mode === 'write';

    if (isRead && !this.config.fileSystem.read) return false;
    if (isWrite && !this.config.fileSystem.write) return false;

    const absoluteTarget = resolvePathForContainment(targetPath);

    const targetBaseName = path.basename(absoluteTarget);
    if (PROTECTED_PROMPT_FILES.has(targetBaseName)) {
      console.warn(`[Security] Blocked access to protected prompt file: ${absoluteTarget}`);
      return false;
    }

    // 1. Check against hardcoded sensitive directories
    const pathSegments = absoluteTarget.split(path.sep);
    for (const segment of pathSegments) {
      if (SENSITIVE_DIRS_BLACKLIST.has(segment)) {
        console.warn(`[Security] Blocked access to sensitive directory: ${segment} in path ${absoluteTarget}`);
        return false;
      }
    }

    // 2. Prevent accessing root directories directly (e.g. /, C:\)
    if (absoluteTarget === path.parse(absoluteTarget).root) {
      console.warn(`[Security] Blocked access to filesystem root: ${absoluteTarget}`);
      return false;
    }

    // 3. Check if target is safely contained within any allowed workspace path
    return this.config.fileSystem.allowedPaths.some(allowedPath => {
      return this.isPathSafe(allowedPath, absoluteTarget);
    });
  }

  /**
   * Check if a shell command is allowed.
   * Matches the command binary name.
   */
  checkShellCommand(command: string): boolean {
    const shellPolicy = this.getShellExecutionPolicy();
    if (!shellPolicy.enabled) return false;

    return this.config.shell.allowedCommands.includes(command.trim());
  }

  private matchesAllowedNetworkTarget(targetUrl: URL, allowedTarget: string): boolean {
    const normalizedAllowedTarget = allowedTarget.trim();
    if (!normalizedAllowedTarget) {
      return false;
    }
    if (normalizedAllowedTarget === '*') {
      return true;
    }

    try {
      const allowedUrl = new URL(normalizedAllowedTarget);
      const allowedPrefix = allowedUrl.href;
      const targetPrefix = targetUrl.href;
      return targetPrefix === allowedPrefix || targetPrefix.startsWith(allowedPrefix);
    } catch {
      const hostname = targetUrl.hostname;
      return hostname === normalizedAllowedTarget || hostname.endsWith('.' + normalizedAllowedTarget);
    }
  }

  /**
   * Check if a network domain is allowed.
   */
  checkNetwork(url: string): boolean {
    if (!this.config.network.enabled) return false;
    
    if (!this.config.network.allowedDomains || this.config.network.allowedDomains.length === 0) {
      return false;
    }

    try {
      const targetUrl = new URL(url);
      return this.config.network.allowedDomains.some(domain =>
        this.matchesAllowedNetworkTarget(targetUrl, domain)
      );
    } catch {
      return false; // Invalid URL
    }
  }
}

export function redactSensitiveText(value: string): string {
  const normalizedHomePath = os.homedir().trim();
  let result = value;

  if (normalizedHomePath) {
    result = result.split(normalizedHomePath).join('~');
  }

  result = result
    .replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED_ACCESS_KEY]')
    .replace(/((?:bearer)\s+)([A-Za-z0-9._-]+)/gi, '$1[REDACTED]')
    .replace(/((?:token|api[_-]?key|secret|password|passwd|authorization|cookie)\s*[:=]\s*)([^\s,;]+)/gi, '$1[REDACTED]')
    .replace(/(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)\b\s*=\s*)([^\s]+)/gi, '$1[REDACTED]');

  return result;
}

export function redactSensitiveValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactSensitiveText(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveValue(item));
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entryValue]) => {
        if (/(token|secret|password|passwd|api[_-]?key|authorization|cookie)/i.test(key)) {
          return [key, '[REDACTED]'];
        }
        return [key, redactSensitiveValue(entryValue)];
      })
    );
  }

  return value;
}
