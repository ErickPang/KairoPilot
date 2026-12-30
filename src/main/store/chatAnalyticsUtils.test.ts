import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initializeChatDatabase } from './chatDb';
import { queryAgentStats, mapMonitoringRows } from './chatAnalyticsUtils';

describe('chatAnalyticsUtils', () => {
  it('聚合 agent stats 时会忽略不可见消息并统计运行状态', () => {
    const db = new Database(':memory:');
    initializeChatDatabase(db);
    db.exec(`
      INSERT INTO sessions(id,title,agent_id,created_at,updated_at) VALUES('s1','','agent-a',1,1),('s2','','',1,1);
      INSERT INTO messages(id,session_id,role,content,usage,timestamp) VALUES
        ('m1','s1','assistant','done','{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}',1),
        ('m2','s1','assistant','','{"total_tokens":18}',2), ('m3','s2','user','hello',NULL,3);
      INSERT INTO runs(id,session_id,agent_id,goal,user_input,status,created_at,updated_at) VALUES
        ('r1','s1','agent-a','','','completed',1,1), ('r2','s2','','','','waiting_approval',1,1),
        ('fork:r1','s1','agent-a','','','completed',1,1);
      INSERT INTO approval_records(id,run_id,tool_name,args,status,created_at,updated_at) VALUES
        ('a','r1','test','{}','approved',1,1), ('b','fork:r1','test','{}','pending',1,1);
      INSERT INTO tool_call_records(id,run_id,tool_name,status,created_at,updated_at) VALUES
        ('t1','r1','test','success',1,1), ('t2','r2','test','failed',1,1);
    `);
    const stats = queryAgentStats(db, 'mainAgent').sort((a,b) => a.agentId.localeCompare(b.agentId));
    db.close();

    expect(stats).toEqual([
      {
        agentId: 'agent-a',
        totalSessions: 1,
        totalMessages: 1,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        totalRuns: 1,
        completedRuns: 1,
        failedRuns: 0,
        cancelledRuns: 0,
        waitingApprovalRuns: 0,
        approvalRequests: 1,
        approvalApproved: 1,
        toolCalls: 1,
        successfulToolCalls: 1
      },
      {
        agentId: 'mainAgent',
        totalSessions: 1,
        totalMessages: 1,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        totalRuns: 1,
        completedRuns: 0,
        failedRuns: 0,
        cancelledRuns: 0,
        waitingApprovalRuns: 1,
        approvalRequests: 0,
        approvalApproved: 0,
        toolCalls: 1,
        successfulToolCalls: 0
      }
    ]);
  });

  it('映射 monitoring rows 时会补默认模型并过滤不可见消息', () => {
    const items = mapMonitoringRows([
      {
        id: 'm1',
        session_id: 's1',
        session_title: 'Session 1',
        agent_id: 'agent-a',
        role: 'assistant',
        content: 'answer',
        timestamp: 1,
        usage: JSON.stringify({ prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 }),
        tool_calls: null,
        model: null
      },
      {
        id: 'm2',
        session_id: 's1',
        session_title: 'Session 1',
        agent_id: 'agent-a',
        role: 'assistant',
        content: 'tool calling',
        timestamp: 2,
        usage: JSON.stringify({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }),
        tool_calls: '[{"id":"call_1"}]',
        model: 'hidden'
      }
    ], (agentId) => agentId === 'agent-a' ? 'fallback-model' : undefined);

    expect(items).toEqual([
      {
        id: 'm1',
        sessionId: 's1',
        sessionTitle: 'Session 1',
        agentId: 'agent-a',
        role: 'assistant',
        content: 'answer',
        timestamp: 1,
        model: 'fallback-model',
        promptTokens: 4,
        completionTokens: 6,
        totalTokens: 10
      }
    ]);
  });
});
