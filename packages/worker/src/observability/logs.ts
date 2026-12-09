/**
 * Logs: OTLP/HTTP ingest (JSON encoding), search, and the per-site counts.
 *
 * Cloudflare's Workers log export, a collector's otlphttp exporter and OpenTelemetry SDKs all
 * send `POST <worker>/otlp/v1/logs` with the server key. Records go to a project the way spans
 * do (see otlp-request.ts). Every record counts in `log_metrics`; the telemetry store decides
 * what is kept (stores/types.ts).
 */

import type { LogTotals } from '@dataflare/core/observability';
import {
  boundedJson,
  type LogRow,
  type LogsResult,
  logFromRow,
  logSearchSql,
  logsSummary,
  SEVERITIES,
  type Severity,
  TELEMETRY_CAPS,
} from '@dataflare/core/telemetry';
import { iso } from '@dataflare/core/time';
import type { D1Database, Env } from '../env.ts';
import { bucketOf, d1LogPolicy } from '../stores/telemetry-d1.ts';
import type { TelemetryStore } from '../stores/types.ts';
import { MAX_PER_REQUEST, type OtlpIngest } from './otlp.ts';
import { parseOtlpLogs } from './otlp-parse.ts';
import { checkBatchSize, projectResolver, readOtlp, routeResources } from './otlp-request.ts';

/** Handle POST /otlp/v1/logs: store log records, count them, report dropped ones. */
export async function handleOtlpLogs(
  request: Request,
  env: Env,
  store: TelemetryStore,
  now: number,
): Promise<OtlpIngest> {
  const resources = parseOtlpLogs(await readOtlp(request), now);
  const total = resources.reduce((n, r) => n + r.logs.length, 0);
  checkBatchSize(total, MAX_PER_REQUEST, 'log records');
  // Cloudflare tests a destination with an empty export before it saves it.
  if (total === 0) return { accepted: 0, rejected: 0, stored: 0 };
  const rows: LogRow[] = [];
  const rejected = routeResources(
    resources,
    await projectResolver(request, env.DB),
    (resource) => resource.logs.length,
    (resource, project) => {
      const json = boundedJson(resource.attributes, TELEMETRY_CAPS.resource);
      for (const log of resource.logs)
        rows.push({
          project,
          ts_ms: log.ts,
          observed_ms: log.observed,
          severity_number: log.severityNumber,
          severity: log.severity,
          body: log.body,
          service: resource.service,
          trace_id: log.traceId,
          span_id: log.spanId,
          attributes: boundedJson(log.attributes, TELEMETRY_CAPS.attributes),
          resource: json,
        });
    },
  );
  return { accepted: rows.length, rejected, stored: await store.writeLogs(rows) };
}

/** Log records received in [from, to), by severity, from the 5-minute rollup. */
export async function logTotals(
  db: D1Database,
  project: string,
  from: number,
  to: number,
): Promise<LogTotals> {
  const { results } = await db
    .prepare(
      `SELECT severity, SUM(count) AS count FROM log_metrics
       WHERE project = ? AND bucket >= ? AND bucket < ? GROUP BY severity`,
    )
    .bind(project, bucketOf(from), to)
    .all<{ severity: string; count: number }>();
  const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as LogTotals['bySeverity'];
  for (const r of results)
    if (Object.hasOwn(bySeverity, r.severity)) bySeverity[r.severity as Severity] = Number(r.count);
  return { total: Object.values(bySeverity).reduce((n, c) => n + c, 0), bySeverity };
}

export interface LogSearch {
  project: string;
  from: number;
  to: number;
  service?: string;
  minSeverity?: Severity;
  traceId?: string;
  text?: string;
  limit: number;
}

/** What a store holds, for a reader deciding whether a missing record should be there. */
function freshness(store: TelemetryStore, env: Env): string {
  if (store.kind === 'lake')
    return 'Read from the lake, which holds every record about two minutes after it arrives.';
  const { minSeverity, days } = d1LogPolicy(env);
  return `Read from D1, which holds records of ${minSeverity} and above as they arrive, for ${days} days.`;
}

/** Log records matching a search, newest first, from wherever the deployment keeps logs. */
export async function searchLogs(
  store: TelemetryStore,
  env: Env,
  search: LogSearch,
): Promise<LogsResult & { sql: string[] }> {
  // One more than asked for, to know whether there are more.
  const sql = logSearchSql(store.dialect, { ...search, limit: search.limit + 1 });
  const rows = await store.query(sql);
  const logs = rows.slice(0, search.limit).map(logFromRow);
  const truncated = rows.length > search.limit;
  return {
    kind: 'logs',
    project: search.project,
    range: { from: iso(search.from), to: iso(search.to) },
    store: store.kind,
    freshnessSeconds: store.freshnessSeconds,
    freshness: freshness(store, env),
    logs,
    truncated,
    summary: logsSummary(logs, truncated),
    sql: [sql],
  };
}
