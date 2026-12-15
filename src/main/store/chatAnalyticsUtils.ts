import type Database from 'better-sqlite3';
import type { ChatMessage } from '../core/llm/types';
import { isVisibleSessionMessage, parseUsage } from './chatMessageUtils';
import type {
  AgentStats,
  MonitoringTokenUsageItem
} from '../../shared/contracts';

// Match String.trim() for blank messages, including newlines and Unicode spaces.
export const VISIBLE_CONTENT_SQL = `trim(content, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)) <> ''`;
export const TOKEN_SUMS_SQL = `
  SUM(COALESCE(json_extract(usage,'$.prompt_tokens'),0)) AS promptTokens,
  SUM(COALESCE(json_extract(usage,'$.completion_tokens'),0)) AS completionTokens,
  SUM(COALESCE(json_extract(usage,'$.total_tokens'),0)) AS totalTokens`;

export function queryAgentStats(db: Database.Database, defaultAgentId: string): AgentStats[] {
  // Separate each one-to-many relation before joining to avoid multiplying counters.
  return db.prepare(`
    WITH owned AS (
      SELECT id, COALESCE(NULLIF(agent_id,''), @fallback) AS agentId FROM sessions
    ), countedRuns AS (
      SELECT id, COALESCE(NULLIF(agent_id,''), @fallback) AS agentId, status
      FROM runs WHERE id NOT LIKE 'fork:%'
    ), agents AS (
      SELECT agentId FROM owned UNION SELECT agentId FROM countedRuns
    ), messagesByAgent AS (
      SELECT agentId, SUM(isMessage) AS totalMessages, ${TOKEN_SUMS_SQL}
      FROM (
        SELECT agentId, 1 AS isMessage, CASE WHEN json_valid(usage) THEN usage ELSE '{}' END AS usage
        FROM messages JOIN owned ON owned.id = messages.session_id
        WHERE ${VISIBLE_CONTENT_SQL} AND (role='user' OR (role='assistant' AND
          CASE WHEN json_valid(tool_calls) THEN COALESCE(json_array_length(tool_calls),0)=0
               ELSE trim(COALESCE(tool_calls,''))='' END))
        UNION ALL
        SELECT agentId, 0, CASE WHEN json_valid(usage) THEN usage ELSE '{}' END
        FROM auxiliary_usage JOIN owned ON owned.id = auxiliary_usage.session_id
      ) GROUP BY agentId
    ), runsByAgent AS (
      SELECT agentId, COUNT(*) AS totalRuns, SUM(status='completed') AS completedRuns,
        SUM(status='failed') AS failedRuns, SUM(status='cancelled') AS cancelledRuns,
        SUM(status='waiting_approval') AS waitingApprovalRuns FROM countedRuns GROUP BY agentId
    ), approvals AS (
      SELECT agentId, COUNT(*) AS approvalRequests, SUM(a.status='approved') AS approvalApproved
      FROM approval_records a JOIN countedRuns r ON r.id=a.run_id GROUP BY agentId
    ), tools AS (
      SELECT agentId, COUNT(*) AS toolCalls, SUM(t.status='success') AS successfulToolCalls
      FROM tool_call_records t JOIN countedRuns r ON r.id=t.run_id GROUP BY agentId
    )
    SELECT agentId, COALESCE(totalSessions,0) AS totalSessions, COALESCE(totalMessages,0) AS totalMessages,
      COALESCE(promptTokens,0) AS promptTokens, COALESCE(completionTokens,0) AS completionTokens,
      COALESCE(totalTokens,0) AS totalTokens, COALESCE(totalRuns,0) AS totalRuns,
      COALESCE(completedRuns,0) AS completedRuns, COALESCE(failedRuns,0) AS failedRuns,
      COALESCE(cancelledRuns,0) AS cancelledRuns, COALESCE(waitingApprovalRuns,0) AS waitingApprovalRuns,
      COALESCE(approvalRequests,0) AS approvalRequests, COALESCE(approvalApproved,0) AS approvalApproved,
      COALESCE(toolCalls,0) AS toolCalls, COALESCE(successfulToolCalls,0) AS successfulToolCalls
    FROM agents LEFT JOIN (SELECT agentId, COUNT(*) AS totalSessions FROM owned GROUP BY agentId) USING(agentId)
      LEFT JOIN messagesByAgent USING(agentId) LEFT JOIN runsByAgent USING(agentId)
      LEFT JOIN approvals USING(agentId) LEFT JOIN tools USING(agentId)
  `).all({ fallback: defaultAgentId }) as AgentStats[];
}

export function mapMonitoringRows(
  rows: Array<{
    id: string;
    session_id: string;
    session_title: string;
    agent_id: string | null;
    role: ChatMessage['role'];
    content: string;
    timestamp: number;
    usage: string;
    tool_calls: string | null;
    model: string | null;
  }>,
  resolveAgentModel: (agentId: string) => string | undefined
): MonitoringTokenUsageItem[] {
  return rows.flatMap((row) => {
    if (!isVisibleSessionMessage(row)) {
      return [];
    }

    const usage = parseUsage(row.usage);
    if (!usage) {
      return [];
    }

    const agentId = row.agent_id || 'mainAgent';
    const fallbackModel = resolveAgentModel(agentId) || '';
    return [{
      id: row.id,
      sessionId: row.session_id,
      sessionTitle: row.session_title,
      agentId,
      role: row.role,
      content: row.content,
      timestamp: row.timestamp,
      model: row.model || fallbackModel || 'Unknown',
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens
    }];
  });
}
