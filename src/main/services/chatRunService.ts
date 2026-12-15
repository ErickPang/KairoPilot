import {
  getApprovalRecord,
  getLatestRun,
  getPendingApproval
} from '../store/chat';
import { getSessionForActiveAgent } from './chatService';

export function getLatestRunForActiveAgentSession(sessionId: string) {
  if (!getSessionForActiveAgent(sessionId)) {
    return null;
  }
  return getLatestRun(sessionId);
}

export function getPendingApprovalForActiveAgentSession(sessionId?: string) {
  const approval = readPendingApproval(sessionId);
  if (!approval?.metadata?.redacted) return approval;
  const { argsDigest: _digest, ...metadata } = approval.metadata;
  const display = metadata.redactedArgs;
  const args = display && typeof display === 'object' && !Array.isArray(display)
    ? display as Record<string, unknown> : {};
  return { ...approval, args, metadata: { ...metadata, redactedArgs: args } };
}

function readPendingApproval(sessionId?: string) {
  if (sessionId) {
    if (!getSessionForActiveAgent(sessionId)) {
      return null;
    }
    return getPendingApproval(sessionId);
  }

  const approval = getPendingApproval();
  if (!approval?.id) {
    return null;
  }
  return getApprovalRecord(approval.id);
}
