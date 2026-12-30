import { createHash } from 'node:crypto';
import type { ApprovalDecisionScope, SessionApprovalScope } from '../../../shared/contracts';
import { sessionCommandAction } from './sessionCommandApproval';

export interface SessionApprovalContext {
  workspaceRoot?: string;
  directoryForPath: (target: string, mode: 'read' | 'write') => string | undefined;
}

export interface SessionApprovalPolicy {
  allows: (key: string) => boolean;
  remember: (key: string, approvalId: string, decisionScope?: ApprovalDecisionScope) => void;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stableValue(item)]));
  return value;
}

export function approvalFingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

export function sessionApprovalOperation(tool: string, args: Record<string, unknown>, context?: SessionApprovalContext): { key: string; scope: SessionApprovalScope } | undefined {
  const operation = (action: string, scope: SessionApprovalScope) => ({
    // A new namespace keeps old argument-specific grants from acquiring a broader meaning.
    key: approvalFingerprint(['session-action-v2', action, scope]), scope
  });
  if (tool === 'web_search') return operation('web-search', { kind: 'tool', target: tool });
  if (tool === 'fetch_webpage' || tool === 'http_request') {
    const origin = webReadOrigin(tool, args);
    return origin ? operation(`${tool}:read`, { kind: 'origin', target: origin }) : undefined;
  }
  if (tool === 'execute_command') {
    const action = context && sessionCommandAction(args, context);
    return action ? operation('command', { kind: 'command', target: action }) : undefined;
  }
  const mode = ['read_file', 'list_directory', 'grep', 'glob'].includes(tool) ? 'read'
    : ['write_file', 'edit_file'].includes(tool) ? 'write' : undefined;
  if (mode && context) {
    const target = args.path || args.file_path || (['grep', 'glob'].includes(tool) ? context.workspaceRoot : undefined);
    if (typeof target !== 'string') return undefined;
    const root = context.directoryForPath(target, mode);
    return root ? operation(`files:${mode}`, { kind: 'directory', target: root }) : undefined;
  }
  // Unknown tools and executable skill scripts need individual review.
  return undefined;
}

// Separate keys preserve the narrower meaning of existing tool-specific grants.
export function sessionWebReadOperation(tool: string, args: Record<string, unknown>, decisionScope: ApprovalDecisionScope) {
  const original = sessionApprovalOperation(tool, args);
  if (original?.scope.kind !== 'origin' || decisionScope === 'once') return undefined;
  const scope: SessionApprovalScope = decisionScope === 'session_network_read'
    ? { kind: 'network', target: 'web-read' }
    : original.scope;
  return { key: approvalFingerprint(['session-web-read-v1', scope]), scope };
}

// Use the same definition for unattended reads, read-only tasks and reusable grants.
function webReadOrigin(tool: string, args: Record<string, unknown>) {
  const method = tool === 'fetch_webpage' ? 'GET' : String(args.method ?? 'GET').toUpperCase();
  if (!['GET', 'HEAD'].includes(method) || args.body !== undefined || args.json !== undefined || args.headers !== undefined) return;
  try {
    const url = new URL(String(args.url));
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { return; }
}

const READ_TOOLS = new Set([
  'read_attachment', 'read_file', 'list_directory', 'glob', 'grep', 'system_info',
  'delegate_readonly', 'read_history', 'job_list', 'job_output', 'list_available_skills', 'load_skill',
  'read_skill_resource', 'search_tools', 'web_search', 'register_artifact'
]);

export function isReadOperation(tool: string, args: Record<string, unknown>) {
  if (tool === 'http_request' || tool === 'fetch_webpage') return Boolean(webReadOrigin(tool, args));
  return READ_TOOLS.has(tool);
}
