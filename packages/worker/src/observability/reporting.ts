import {
  httpOutcomesSql,
  type ProjectReporting,
  reportingSql,
  type Signal,
  signals,
} from '@dataflare/core/insights/reporting';
import type { QueryContext } from '@dataflare/core/insights/types';
import { DAY_MS, type TimeRange } from '@dataflare/core/time';
import type { Env } from '../env.ts';
import { bucketOf, spanRetentionDays } from '../stores/telemetry-d1.ts';
import type { TelemetryStore } from '../stores/types.ts';

type Row = {
  project: string;
  signal: Signal;
  recent: number;
  prior: number;
  latest: number;
  failures: number;
};

function aggregate(env: Env, range: TimeRange, project?: string) {
  const queries = (
    [
      ['requests', 'span_metrics', 'count'],
      ['logs', 'log_metrics', 'count'],
      ['metrics', 'metric_rollups', 'samples'],
    ] as const
  ).map(
    ([signal, table, column]) => `SELECT project, '${signal}' AS signal,
    ${signal === 'requests' ? 'SUM(CASE WHEN bucket >= ?1 THEN errors ELSE 0 END)' : '0'} AS failures,
    SUM(CASE WHEN bucket >= ?1 THEN ${column} ELSE 0 END) AS recent,
    SUM(CASE WHEN bucket < ?1 THEN ${column} ELSE 0 END) AS prior, MAX(bucket) AS latest
    FROM ${table} WHERE bucket >= ?2 AND bucket < ?3 ${project ? 'AND project = ?4' : ''} GROUP BY project`,
  );
  return env.DB.prepare(queries.join(' UNION ALL '))
    .bind(range.from, range.from - DAY_MS, range.to, ...(project ? [project] : []))
    .all<Row>();
}

function signalCounts(id: string, byKey: Map<string, Record<string, unknown>>) {
  const counts = {} as ProjectReporting['signals'];
  const stopped: Signal[] = [];
  for (const signal of signals) {
    const r = byKey.get(id + '|' + signal);
    const count = Number(r?.recent ?? 0);
    const previous = Number(r?.prior ?? 0);
    counts[signal] = { count, previous, lastSeen: r ? Number(r.latest) : null };
    if (signal === 'ios' || signal === 'android') {
      counts[signal].withBuild = Number(r?.built ?? 0);
      counts[signal].productionBuild = Number(r?.released ?? 0);
    }
    if (previous && !count && signal !== 'probes' && signal !== 'testBuilds') stopped.push(signal);
  }
  return { signals: counts, stopped };
}

/** Use the same completed five-minute buckets for all signals. The event lake can lag writes. */
export async function reporting(
  env: Env,
  projects: string[],
  ctx: Omit<QueryContext, 'project'>,
  project?: string,
  spans?: TelemetryStore,
) {
  const to = bucketOf(Date.now());
  const range = { from: to - DAY_MS, to };
  const [events, backend, outcomes] = await Promise.all([
    ctx.execute(reportingSql(ctx.dialect, range, project)),
    aggregate(env, range, project),
    spans?.kind === 'lake'
      ? spans.query(httpOutcomesSql(spans.dialect, range, project))
      : undefined,
  ]);
  const http = new Map(
    outcomes?.map((r) => [
      String(r.project),
      {
        observed: Number(r.observed),
        failures: Number(r.failures),
        unavailable: Number(r.unavailable),
      },
    ]),
  );
  const rows: Record<string, unknown>[] = [...events, ...backend.results];
  const byKey = new Map(rows.map((r) => [r.project + '|' + r.signal, r]));
  const entries = projects.map((id): ProjectReporting => {
    const failedRequests = Number(byKey.get(id + '|requests')?.failures ?? 0);
    return {
      project: id,
      ...signalCounts(id, byKey),
      failedRequests,
      ...(outcomes && { http: http.get(id) ?? { observed: 0, failures: 0, unavailable: 0 } }),
    };
  });
  const totals = Object.fromEntries(
    signals.map((s) => [s, entries.filter((e) => e.signals[s].count > 0).length]),
  );
  return {
    range,
    projects: entries,
    totals,
    httpSource: spans ? (outcomes ? 'lake' : 'unavailable') : 'omitted',
    rollupDays: spanRetentionDays(env),
    summary: `${entries.length} registered projects. ${entries.filter((e) => e.stopped.length).length} had signals only seen on the preceding day. Build channels are self-reported. Failed requests use OTLP error status. Retention can shorten the preceding day. Backend times are five-minute bucket starts.`,
  };
}
