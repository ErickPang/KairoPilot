import {
  createRunStep,
  updateRunStep,
  updateToolCallRecord
} from '../../store/chat';
import type { ToolDefinition } from '../llm/types';
import { PermissionGuard, redactSensitiveValue, resolvePathForContainment } from '../security/permissions';
import { toolError, unwrapToolExecutionResult } from '../tools/result';
import { normalizeExecuteCommandInput } from '../tools/shell';
import { getConfiguredWebSearchProviders } from '../tools/web';
import { withWebRequestPolicy } from '../tools/web/fetch';
import type { RuntimeUpdate } from './runEngine';
import { prepareTaskEvidence, recordTaskEvidence } from './taskEvidence';
import path from 'node:path';

export interface PermissionGuardedToolDefinition extends ToolDefinition {
  executeApproved: (args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

export type PermissionDecision =
  | { kind: 'allow'; args: Record<string, unknown> }
  | { kind: 'approval'; args: Record<string, unknown> }
  | { kind: 'deny'; args: Record<string, unknown>; error: string };

interface AuditLogEntry {
  tool: string;
  args: Record<string, unknown>;
  result?: unknown;
  error?: string;
  policyTags?: string[];
  sessionId?: string;
  runId?: string;
  stepId?: string;
}

interface ToolFailureParams {
  runId: string;
  sessionId?: string;
  permissionGuard: PermissionGuard;
  toolName: string;
  callId: string;
  args: Record<string, unknown>;
  errorMessage: string;
  onUpdate?: (update: RuntimeUpdate) => void;
  toolStepId?: string;
  toolRecordId?: string;
  policyTags: string[];
  auditLog?: (entry: AuditLogEntry) => void;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  appendToolMessage: (toolName: string, callId: string, content: string) => void;
}

interface ExecuteApprovedToolParams {
  runId: string;
  sessionId?: string;
  permissionGuard: PermissionGuard;
  tool: ToolDefinition;
  toolName: string;
  args: Record<string, unknown>;
  callId: string;
  onUpdate?: (update: RuntimeUpdate) => void;
  toolStepId?: string;
  toolRecordId?: string;
  policyTags: string[];
  auditLog?: (entry: AuditLogEntry) => void;
  shouldInterrupt?: () => { kind: 'pause' | 'cancel'; reason?: string } | null;
  emitUpdate: (onUpdate: ((update: RuntimeUpdate) => void) | undefined, update: RuntimeUpdate) => void;
  appendToolMessage: (toolName: string, callId: string, content: string) => void;
}

function isPermissionGuardedTool(tool: ToolDefinition): tool is PermissionGuardedToolDefinition {
  return typeof (tool as Partial<PermissionGuardedToolDefinition>).executeApproved === 'function';
}

export function createPermissionGuardedTool(
  tool: ToolDefinition,
  permissionGuard: PermissionGuard
): PermissionGuardedToolDefinition {
  if (isPermissionGuardedTool(tool)) {
    return tool;
  }

  const definition = { ...tool };
  return {
    ...definition,
    async execute(args: Record<string, unknown>, signal?: AbortSignal) {
      const decision = checkPermission(permissionGuard, definition.name, args);
      if (decision.kind === 'deny') {
        return toolError(decision.error);
      }
      if (decision.kind === 'approval') {
        return toolError(`Permission Denied: Tool '${definition.name}' requires approval through the runtime approval flow.`);
      }
      return withWebRequestPolicy(url => permissionGuard.checkNetwork(url), signal, () => definition.execute(decision.args, signal));
    },
    async executeApproved(args: Record<string, unknown>, signal?: AbortSignal) {
      const decision = checkPermission(permissionGuard, definition.name, args);
      if (decision.kind === 'deny') {
        return toolError(decision.error);
      }
      return withWebRequestPolicy(url => permissionGuard.checkNetwork(url), signal, () => definition.execute(decision.args, signal));
    }
  };
}

// Hold through evidence capture so a concurrent write cannot be attributed to the wrong run.
const activeFileWrites = new Set<string>();

function reserveFileWrite(tool: ToolDefinition, args: Record<string, unknown>) {
  if (tool.metadata?.source !== 'builtin' || !['write_file', 'edit_file', 'delete_file'].includes(tool.name)) return;
  const target = tool.name === 'edit_file' ? args.file_path : args.path;
  if (typeof target !== 'string' || !path.isAbsolute(target)) return;
  const resolved = resolvePathForContainment(target);
  const key = process.platform === 'linux' ? resolved : resolved.toLowerCase();
  for (const active of activeFileWrites) {
    if (active === key || active.startsWith(key + path.sep) || key.startsWith(active + path.sep)) {
      throw new Error('Another file operation is modifying this path. Read the current content before retrying.');
    }
  }
  activeFileWrites.add(key);
  return key;
}

export async function executeApprovedTool(params: ExecuteApprovedToolParams) {
  const {
    runId,
    sessionId,
    permissionGuard,
    tool,
    toolName,
    args,
    callId,
    onUpdate,
    toolStepId,
    toolRecordId,
    policyTags,
    auditLog,
    shouldInterrupt,
    emitUpdate,
    appendToolMessage
  } = params;

  const redactedArgs = permissionGuard.shouldRedactSensitiveOutput()
    ? redactSensitiveValue(args) as Record<string, unknown>
    : args;

  emitUpdate(onUpdate, {
    type: 'tool-call', callId,
    tool: toolName,
    args: redactedArgs,
    runId,
    stepId: toolStepId,
    status: 'running'
  });

  let interruptPoller: ReturnType<typeof setInterval> | undefined;
  let reservedPath: string | undefined;
  let dispatchStarted = false;
  try {
    reservedPath = reserveFileWrite(tool, args);
    const file = await prepareTaskEvidence(tool, args, permissionGuard);
    const beforeDispatch = shouldInterrupt?.();
    if (beforeDispatch) {
      await recordToolFailure({ ...params, errorMessage: 'TOOL_NOT_STARTED: interrupted before dispatch.' });
      return;
    }
    const toolAbortController = new AbortController();
    interruptPoller = shouldInterrupt ? setInterval(() => {
      const sig = shouldInterrupt();
      if (sig) {
        toolAbortController.abort();
        clearInterval(interruptPoller);
      }
    }, 300) : undefined;

    updateRunStep(toolStepId || '', { metadata: { callId, dispatchStarted: true } });
    dispatchStarted = true;
    const rawOutput = isPermissionGuardedTool(tool)
      ? await tool.executeApproved(args, toolAbortController.signal)
      : await tool.execute(args, toolAbortController.signal);

    if (interruptPoller) clearInterval(interruptPoller);
    const postToolInterrupt = shouldInterrupt?.();
    await recordTaskEvidence({ runId, toolCallId: toolRecordId, tool, args, output: rawOutput, guard: permissionGuard, file, interrupted: Boolean(postToolInterrupt) });
    const executionResult = unwrapToolExecutionResult(rawOutput);
    if (!executionResult.ok) {
      await recordToolFailure({
        runId,
        sessionId,
        permissionGuard,
        toolName,
        callId,
        args,
        errorMessage: executionResult.error,
        onUpdate,
        toolStepId,
        toolRecordId,
        policyTags: [...policyTags, 'decision:error'],
        auditLog,
        emitUpdate,
        appendToolMessage
      });
      return;
    }
    const output = executionResult.data;
    const redactedOutput = permissionGuard.shouldRedactSensitiveOutput()
      ? redactSensitiveValue(output)
      : output;
    updateRunStep(toolStepId || '', {
      status: 'completed',
      output: {
        tool: toolName,
        result: redactedOutput,
        callId
      }
    });
    createRunStep(runId, 'tool_result', `${toolName} 返回结果`, {
      status: 'completed',
      input: {
        tool: toolName,
        callId
      },
      output: redactedOutput
    });
    if (toolRecordId) {
      updateToolCallRecord(toolRecordId, {
        result: redactedOutput,
        status: 'success'
      });
    }
    if (auditLog) {
      auditLog({
        tool: toolName,
        args: redactedArgs,
        result: redactedOutput,
        policyTags,
        sessionId,
        runId,
        stepId: toolStepId
      });
    }
    emitUpdate(onUpdate, {
      type: 'tool-result', callId,
      tool: toolName,
      result: redactedOutput,
      runId,
      stepId: toolStepId,
      status: 'completed'
    });
    appendToolMessage(toolName, callId, JSON.stringify(output));
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown error';
    const errorMessage = dispatchStarted
      ? `TOOL_OUTCOME_UNKNOWN: ${detail}. Verify external state before repeating possible side effects; retry only read-only or idempotent operations.`
      : detail;
    await recordToolFailure({
      runId,
      sessionId,
      permissionGuard,
      toolName,
      callId,
      args,
      errorMessage,
      onUpdate,
      toolStepId,
      toolRecordId,
      policyTags: [...policyTags, 'decision:error'],
      auditLog,
      emitUpdate,
      appendToolMessage
    });
  } finally {
    if (reservedPath) activeFileWrites.delete(reservedPath);
    if (interruptPoller) clearInterval(interruptPoller);
  }
}

export async function recordToolFailure(params: ToolFailureParams) {
  const {
    runId,
    sessionId,
    permissionGuard,
    toolName,
    callId,
    args,
    errorMessage,
    onUpdate,
    toolStepId,
    toolRecordId,
    policyTags,
    auditLog,
    emitUpdate,
    appendToolMessage
  } = params;

  const redactedArgs = permissionGuard.shouldRedactSensitiveOutput()
    ? redactSensitiveValue(args) as Record<string, unknown>
    : args;
  const redactedErrorMessage = permissionGuard.shouldRedactSensitiveOutput()
    ? String(redactSensitiveValue(errorMessage))
    : errorMessage;

  if (toolStepId) {
    updateRunStep(toolStepId, {
      status: 'failed',
      error: redactedErrorMessage,
      output: {
        tool: toolName,
        callId
      }
    });
  } else {
    createRunStep(runId, 'tool_call', `调用工具 ${toolName}`, {
      status: 'failed',
      input: {
        tool: toolName,
        args: redactedArgs,
        callId
      },
      error: redactedErrorMessage
    });
  }

  createRunStep(runId, 'tool_result', `${toolName} 执行失败`, {
    status: 'failed',
    input: {
      tool: toolName,
      callId
    },
    error: redactedErrorMessage
  });

  if (toolRecordId) {
    updateToolCallRecord(toolRecordId, {
      error: redactedErrorMessage,
      status: 'failed'
    });
  }

  if (auditLog) {
    auditLog({
      tool: toolName,
      args: redactedArgs,
      error: redactedErrorMessage,
      policyTags,
      sessionId,
      runId,
      stepId: toolStepId
    });
  }

  emitUpdate(onUpdate, {
    type: 'tool-error', callId,
    tool: toolName,
    error: redactedErrorMessage,
    runId,
    stepId: toolStepId,
    status: 'failed'
  });
  appendToolMessage(toolName, callId, `Error executing tool: ${redactedErrorMessage}`);
}

export function checkPermission(
  permissionGuard: PermissionGuard,
  toolName: string,
  rawArgs: Record<string, unknown>
): PermissionDecision {
  const args = { ...rawArgs };
  const executionProfile = permissionGuard.getExecutionProfile();
  if (toolName.startsWith('plugin_') && (executionProfile === 'chat_only' || executionProfile === 'read_only_workspace')) return { kind: 'deny', args, error: 'External MCP tools are unavailable in chat-only and read-only tasks.' };
  const isWriteTool = toolName === 'write_file' || toolName === 'delete_file' || toolName === 'edit_file';
  const isCommandTool = toolName === 'execute_command' || toolName === 'run_skill_script';
  if ((toolName === 'grep' || toolName === 'glob') && !args.path) args.path = permissionGuard.getDefaultWorkspacePath();

  if (executionProfile === 'chat_only' && toolName !== 'read_attachment') {
    return {
      kind: 'deny',
      args,
      error: `Permission Denied: Execution profile '${executionProfile}' does not allow tool execution.`
    };
  }

  if (executionProfile === 'read_only_workspace' && (isWriteTool || isCommandTool)) {
    return {
      kind: 'deny',
      args,
      error: `Permission Denied: Execution profile '${executionProfile}' does not allow ${toolName}.`
    };
  }

  if (toolName === 'register_artifact' || toolName === 'read_file' || toolName === 'write_file' || toolName === 'list_directory' || toolName === 'delete_file' || toolName === 'edit_file' || toolName === 'grep' || toolName === 'glob') {
    const mode = isWriteTool ? 'write' : 'read';
    const targetPath = (args.path || args.file_path) as string;
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || !permissionGuard.checkFileSystem(targetPath, mode)
      || (toolName === 'edit_file' && !permissionGuard.checkFileSystem(targetPath, 'read'))) {
      return {
        kind: 'deny',
        args,
        error: `Permission Denied: File System access to ${targetPath} is not allowed.`
      };
    }
  }

  if (toolName === 'execute_command') {
    try {
      const normalizedCommand = normalizeExecuteCommandInput(args);
      args.command = normalizedCommand.command;
      args.args = normalizedCommand.args;
      if (!permissionGuard.checkShellCommand(normalizedCommand.command)) {
        return {
          kind: 'deny',
          args,
          error: `Permission Denied: Command '${normalizedCommand.command}' is not allowed.`
        };
      }
    } catch (error) {
      return {
        kind: 'deny',
        args,
        error: error instanceof Error ? error.message : 'Invalid execute_command arguments.'
      };
    }
  }

  if (toolName === 'run_skill_script') {
    const scriptPath = typeof args.scriptPath === 'string' ? args.scriptPath.trim().toLowerCase() : '';
    const supportedScriptExtensions = ['.js', '.mjs', '.cjs', '.py', '.sh'];
    const isSupportedSkillScript = scriptPath.startsWith('scripts/')
      && supportedScriptExtensions.some((extension) => scriptPath.endsWith(extension));
    if (!isSupportedSkillScript) {
      return {
        kind: 'deny',
        args,
        error: `Permission Denied: Skill scripts must stay under scripts/ and use one of ${supportedScriptExtensions.join(', ')}.`
      };
    }
    let command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command) {
      if (scriptPath.endsWith('.js') || scriptPath.endsWith('.mjs') || scriptPath.endsWith('.cjs')) {
        command = 'node';
      } else if (scriptPath.endsWith('.py')) {
        command = 'python3';
      } else if (scriptPath.endsWith('.sh')) {
        command = 'bash';
      }
    }
    if (!command) {
      return {
        kind: 'deny',
        args,
        error: 'Permission Denied: Skill script command is required.'
      };
    }
    args.command = command;
    if (!permissionGuard.checkShellCommand(command)) {
      return {
        kind: 'deny',
        args,
        error: `Permission Denied: Command '${command}' is not allowed.`
      };
    }
  }

  if (toolName === 'web_search' || toolName === 'fetch_webpage' || toolName === 'http_request') {
    if (toolName === 'web_search') {
      const searchProviders = getConfiguredWebSearchProviders();
      const allowedSearchProviders = searchProviders
        .filter((provider) => provider.permissionUrls.some((permissionUrl) => permissionGuard.checkNetwork(permissionUrl)))
        .map((provider) => provider.id);

      if (allowedSearchProviders.length === 0) {
        const allowedTargets = permissionGuard.getAllowedNetworkTargets();
        const hasAllowlist = allowedTargets.length > 0;
        const providerTargets = searchProviders
          .map((provider) => `${provider.label}: ${provider.permissionUrls.join(' | ')}`)
          .join(', ');
        const allowlistHint = hasAllowlist
          ? ` Current allowed network targets: ${allowedTargets.join(', ')}.`
          : ' No allowed network targets are configured, so this usually means the execution profile or network toggle is still blocking access.';
        return {
          kind: 'deny',
          args,
          error: `Real-time web access is not available for this request. web_search requires at least one reachable search provider. Supported providers: ${providerTargets}.${allowlistHint}`
        };
      }

      args.__allowedSearchProviders = allowedSearchProviders;
    } else {
      const urlToCheck = args.url as string;
      if (!permissionGuard.checkNetwork(urlToCheck)) {
        const allowedTargets = permissionGuard.getAllowedNetworkTargets();
        const hasAllowlist = allowedTargets.length > 0;
        const allowlistHint = hasAllowlist
          ? ` Current allowed network targets: ${allowedTargets.join(', ')}.`
          : ' No allowed network targets are configured, so this usually means the execution profile or network toggle is still blocking access.';
        const toolLabel = toolName === 'http_request' ? 'http_request' : 'fetch_webpage';
        return {
          kind: 'deny',
          args,
          error: `Real-time web access is not available for this request. ${toolLabel} requires access to the target page URL.${allowlistHint}`
        };
      }
    }
  }

  if (toolName === 'read_attachment') {
    return {
      kind: 'allow',
      args
    };
  }

  if (permissionGuard.shouldRequireApproval(toolName, args)) {
    return {
      kind: 'approval',
      args
    };
  }

  return {
    kind: 'allow',
    args
  };
}

export function getPolicyTags(toolName: string, args: Record<string, unknown>, permissionGuard?: PermissionGuard): string[] {
  const tags = [`tool:${toolName}`];
  const riskLevel = permissionGuard?.getToolRiskLevel(toolName, args);
  if (toolName === 'load_skill' || toolName === 'read_skill_resource' || toolName === 'run_skill_script') {
    tags.push('policy:skill_used');
    tags.push('tool_category:skill');
    const skillName = typeof args.skill === 'string'
      ? args.skill
      : typeof args.name === 'string'
        ? args.name
        : '';
    const normalizedSkillName = normalizePolicyTagValue(skillName);
    if (normalizedSkillName) {
      tags.push(`skill:${normalizedSkillName}`);
    }
    if (toolName === 'read_skill_resource' && typeof args.path === 'string') {
      const resourcePath = normalizePolicyTagValue(args.path);
      if (resourcePath) {
        tags.push(`skill_resource:${resourcePath}`);
      }
    }
    if (toolName === 'run_skill_script' && typeof args.scriptPath === 'string') {
      const scriptPath = normalizePolicyTagValue(args.scriptPath);
      if (scriptPath) {
        tags.push(`skill_script:${scriptPath}`);
      }
    }
  }

  if (riskLevel) {
    tags.push(`risk:${riskLevel}`);
  }

  if (permissionGuard) {
    tags.push(`approval_mode:${permissionGuard.getApprovalMode()}`);
    tags.push(`scope:${permissionGuard.getEnvironmentScope()}`);
    tags.push(`data_class:${permissionGuard.getDataClass()}`);
    if (permissionGuard.shouldRedactSensitiveOutput()) {
      tags.push('policy:redaction_enabled');
    }
    if (permissionGuard.shouldRequireApproval(toolName, args)) {
      tags.push('policy:confirmation_required');
    }
  }

  if (toolName === 'execute_command' && typeof args.command === 'string') {
    try {
      const normalizedCommand = normalizeExecuteCommandInput(args);
      tags.push(`command:${normalizedCommand.command}`);
    } catch {
      tags.push(`command:${args.command as string}`);
    }
  }

  return permissionGuard?.shouldRedactSensitiveOutput() ? tags.map(tag => String(redactSensitiveValue(tag))) : tags;
}

export function getToolMetadataPolicyTags(tool?: ToolDefinition): string[] {
  if (tool?.metadata?.source !== 'plugin') {
    return [];
  }

  const tags = ['tool_category:plugin'];
  if (tool.metadata?.pluginConnectionId) tags.push(`plugin_connection:${normalizePolicyTagValue(tool.metadata.pluginConnectionId)}`);
  if (tool.metadata?.pluginPackageHash) tags.push(`plugin_package:${tool.metadata.pluginPackageHash}`);
  if (tool.metadata?.pluginCatalogHash) tags.push(`plugin_catalog:${tool.metadata.pluginCatalogHash}`);
  const pluginId = normalizePolicyTagValue(tool.metadata.pluginId || '');
  const pluginScope = normalizePolicyTagValue(tool.metadata.pluginScope || '');
  const riskLevel = tool.metadata.riskLevel;
  if (pluginId) {
    tags.push(`plugin:${pluginId}`);
  }
  if (pluginScope) {
    tags.push(`plugin_scope:${pluginScope}`);
  }
  if (riskLevel) {
    tags.push(`plugin_risk:${riskLevel}`);
  }
  return tags;
}

function normalizePolicyTagValue(value: string) {
  return value
    .trim()
    .replace(/\\/g, '/')
    .replace(/[^a-zA-Z0-9._/-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
}
