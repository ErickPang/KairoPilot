import type Database from 'better-sqlite3';
import type { MonitoringTokenQuery, MonitoringTokenQueryResult } from '../../shared/contracts';
import { mapMonitoringRows, TOKEN_SUMS_SQL, VISIBLE_CONTENT_SQL } from './chatAnalyticsUtils';
import { buildMonitoringWhereClause, buildTokenMetricFacets } from './chatStoreUtils';

export function queryTokenUsage(db: Database.Database, query: MonitoringTokenQuery = {}): MonitoringTokenQueryResult {
  const page = Number.isFinite(query.page) && Number(query.page) > 0 ? Math.floor(Number(query.page)) : 1;
  const pageSize = Number.isFinite(query.pageSize) && Number(query.pageSize) > 0 ? Math.min(Math.floor(Number(query.pageSize)), 100) : 20;
  const { whereClause, params, normalizedAgentId } = buildMonitoringWhereClause(query);
  // Apply filters to each source before combining them. Avoid materializing a UNION
  // of every message body, and only fetch full content for the selected rowids.
  const selectBoth = (columns: string) => `
    SELECT ${columns}, 0 AS auxiliary FROM messages
    JOIN sessions ON sessions.id=messages.session_id ${whereClause}
    UNION ALL
    SELECT ${columns}, 1 AS auxiliary FROM (
      SELECT rowid AS rowid, session_id, 'assistant' AS role, purpose AS content,
             timestamp, usage, NULL AS tool_calls, model FROM auxiliary_usage
    ) AS messages JOIN sessions ON sessions.id=messages.session_id ${whereClause}
  `;
  const bindings = [...params, ...params];
  const groups = db.prepare(`
    WITH filtered AS (${selectBoth(`
      COALESCE(NULLIF(model, ''), 'Unknown') AS model, role,
      CASE WHEN role IN ('user','assistant') AND json_valid(usage) AND ${VISIBLE_CONTENT_SQL}
           THEN usage END AS reported`)})
    SELECT model, role, COUNT(*) AS matched, COUNT(usage) AS count, ${TOKEN_SUMS_SQL}
    FROM (SELECT model, role, reported AS usage FROM filtered)
    GROUP BY model, role
  `).all(...bindings) as Array<{
    model: string; role: string; matched: number; count: number;
    promptTokens: number; completionTokens: number; totalTokens: number;
  }>;
  // Pagination counts matching rows, while facets only count visible, parseable usage.
  const total = groups.reduce((sum, group) => sum + group.matched, 0);
  const aggregateItems = groups.filter(group => group.count > 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const offset = (safePage - 1) * pageSize;
  const rows = db.prepare(`
    WITH page AS MATERIALIZED (
      ${selectBoth('messages.rowid AS sourceId, messages.session_id, messages.timestamp')}
      ORDER BY timestamp DESC LIMIT ? OFFSET ?
    )
    SELECT COALESCE(m.id, a.id) AS id, page.session_id, s.title AS session_title, s.agent_id,
           COALESCE(m.role,'assistant') AS role, COALESCE(m.content,a.purpose) AS content,
           page.timestamp, COALESCE(m.usage,a.usage) AS usage, m.tool_calls, COALESCE(m.model,a.model) AS model
    FROM page JOIN sessions s ON s.id=page.session_id
    LEFT JOIN messages m ON page.auxiliary=0 AND m.rowid=page.sourceId
    LEFT JOIN auxiliary_usage a ON page.auxiliary=1 AND a.rowid=page.sourceId
    ORDER BY page.timestamp DESC
  `).all(...bindings, pageSize, offset) as Parameters<typeof mapMonitoringRows>[0];
  const items = mapMonitoringRows(rows, () => undefined);
  const aggregations = aggregateItems.reduce((acc, item) => ({
    promptTokens: acc.promptTokens + item.promptTokens,
    completionTokens: acc.completionTokens + item.completionTokens,
    totalTokens: acc.totalTokens + item.totalTokens
  }), {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0
  });

  return {
    items,
    total,
    page: safePage,
    pageSize,
    totalPages,
    aggregations: {
      agentId: normalizedAgentId || undefined,
      promptTokens: aggregations.promptTokens,
      completionTokens: aggregations.completionTokens,
      totalTokens: aggregations.totalTokens,
      totalRecords: aggregateItems.reduce((sum, item) => sum + item.count, 0),
      models: buildTokenMetricFacets(aggregateItems, (item) => item.model),
      roles: buildTokenMetricFacets(aggregateItems, (item) => item.role)
    }
  };
}
