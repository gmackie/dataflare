import { HISTOGRAM_BOUNDS, HISTOGRAM_SIZE } from '@dataflare/core/observability';
import { logCountSql, SEVERITIES, severityFloor } from '@dataflare/core/telemetry';
import { z } from 'zod/v4';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { bucketOf, d1LogPolicy } from '../stores/telemetry-d1.ts';
import type { TelemetryStore } from '../stores/types.ts';
import type { Reading, WorkerAlertSpec } from '../worker-alerts.ts';
import { metricFilters, metricRollups } from './metrics.ts';

export const signalOptions = {
  service: z.string().min(1).max(100).optional(),
  shadow: z
    .boolean()
    .optional()
    .describe('Record transitions without sending notifications. Supply empty channels.'),
  log: z
    .strictObject({
      minSeverity: z.enum(SEVERITIES).default('info'),
      contains: z.string().trim().min(1).max(200).optional(),
    })
    .optional(),
  series: z
    .strictObject({
      name: z.string().min(1).max(255),
      label: metricFilters.label,
      value: metricFilters.value,
      aggregate: z.enum(['last', 'mean', 'sum']).default('last'),
    })
    .optional(),
  slo: z
    .strictObject({
      target: z.number().gt(0).lt(1),
      shortMinutes: z.int().min(5).multipleOf(5),
      latencyMs: z
        .number()
        .refine(
          (n) => HISTOGRAM_BOUNDS.includes(n),
          'Use a latency histogram upper bound in milliseconds.',
        )
        .optional(),
    })
    .optional(),
};
export type SignalOptions = z.infer<z.ZodObject<typeof signalOptions>>;
export interface BurnWindow {
  from: number;
  to: number;
  requests: number;
  bad: number;
  rate: number | null;
}
type Range = { from: number; to: number };

function invalid(hint: string): never {
  throw new HttpError(400, 'Invalid signal alert', hint);
}

export function validateSignal(s: WorkerAlertSpec, env: Env) {
  const isSeries = s.metric === 'metric_value' || s.metric === 'metric_samples';
  if (
    Boolean(s.log) !== (s.metric === 'log_rate') ||
    Boolean(s.series) !== isSeries ||
    Boolean(s.slo) !== (s.metric === 'slo_burn')
  )
    invalid('Supply only the matching log, series or slo configuration for this metric.');
  if (!s.log && !s.series && !s.slo) {
    if (s.service) invalid('Use endpoint for a legacy Worker alert.');
    if (s.threshold < 0) invalid('Use a nonnegative threshold.');
    return;
  }
  if (s.windowMinutes % 5 || s.source === 'cloudflare')
    invalid('Use five-minute multiples and OTLP data.');
  if (s.metric !== 'metric_value' && s.threshold < 0)
    invalid('Use a nonnegative rate, count or burn multiplier.');
  if (!s.slo && s.endpoint) invalid('Only request alerts can filter by endpoint.');
  validateFilters(s, env);
}
function validateFilters(s: WorkerAlertSpec, env: Env) {
  if (s.slo && (s.slo.shortMinutes >= s.windowMinutes || s.op !== 'above' || s.threshold === 0))
    invalid(
      'Use a positive burn multiplier, above, and a short window smaller than windowMinutes.',
    );
  if (s.metric === 'metric_samples' && s.series?.aggregate !== 'last')
    invalid('Sample alerts count points. Omit aggregate or use metric_value.');
  if (s.series && (s.series.label === undefined) !== (s.series.value === undefined))
    invalid('Supply a label and value together.');
  if (
    s.log?.contains &&
    !env.LOGS_STREAM &&
    severityFloor(s.log.minSeverity) < severityFloor(d1LogPolicy(env).minSeverity)
  )
    invalid('Pattern matching requires stored messages. Raise minSeverity or enable the log lake.');
}

/** Use only complete UTC buckets. A text scan also needs time to reach Iceberg. */
export function checkRange(s: WorkerAlertSpec, now: number, lagSeconds: number): Range {
  const lag = s.log?.contains ? lagSeconds * 1000 : 0;
  const to = s.log || s.series || s.slo ? bucketOf(now - lag) : now;
  return { from: to - s.windowMinutes * 60000, to };
}

async function logReading(
  env: Env,
  store: TelemetryStore,
  project: string,
  s: WorkerAlertSpec,
  range: Range,
): Promise<Reading> {
  const { minSeverity, contains } = s.log!;
  const service = s.service;
  let count: number;
  if (contains) {
    const sql = logCountSql(store.dialect, {
      project,
      ...range,
      service,
      minSeverity,
      text: contains,
    });
    const rows = await store.query(sql);
    count = Number(rows[0]?.matches);
    if (!Number.isFinite(count)) throw new Error('Log count unavailable.');
  } else {
    const levels = SEVERITIES.slice(SEVERITIES.indexOf(minSeverity));
    const row = await env.DB.prepare(`SELECT COALESCE(SUM(count),0) AS n FROM log_metrics
    WHERE project=? AND bucket>=? AND bucket<? AND (? IS NULL OR service=?)
    AND severity IN (${levels.map(() => '?').join(',')})`)
      .bind(project, range.from, range.to, service ?? null, service ?? null, ...levels)
      .first<{ n: number }>();
    count = Number(row!.n);
  }
  return {
    source: 'logs',
    service: service ?? null,
    requests: count,
    value: count / s.windowMinutes,
  };
}

type Points = Awaited<ReturnType<typeof metricRollups>>['points'];
function aggregate(points: Points, mode: NonNullable<SignalOptions['series']>['aggregate']) {
  const first = points[0];
  if (!first) return null;
  const keys = new Set(
    points.map((p) =>
      JSON.stringify([
        p.stream,
        p.unit,
        p.kind,
        p.monotonic,
        p.temporality,
        p.labels,
        p.bounds,
        p.binned,
      ]),
    ),
  );
  if (keys.size > 1)
    throw new Error('Multiple metric series matched. Narrow the service or label filter.');
  if (mode === 'last') return first.last;
  if (first.temporality === 'cumulative')
    throw new Error('Use last for cumulative snapshots to avoid double counting.');
  if (points.some((p) => p.total === null)) return null;
  const sum = points.reduce((n, p) => n + p.total!, 0);
  if (mode === 'sum') return sum;
  const count = points.reduce((n, p) => n + (p.observations ?? p.samples), 0);
  return count ? sum / count : null;
}

async function metricReading(
  env: Env,
  project: string,
  s: WorkerAlertSpec,
  range: Range,
): Promise<Reading> {
  const series = s.series!;
  const result = await metricRollups(env, project, range, { ...series, service: s.service });
  if (result.truncated)
    throw new Error('Metric window truncated. Narrow the service, label or time range.');
  const samples = result.points.reduce((n, p) => n + p.samples, 0);
  const value =
    s.metric === 'metric_samples' ? samples : aggregate(result.points, series.aggregate);
  return { value, requests: samples, source: 'metrics', service: s.service ?? null };
}

async function burnWindow(
  env: Env,
  project: string,
  s: WorkerAlertSpec,
  range: Range,
): Promise<BurnWindow> {
  const { target, latencyMs } = s.slo!;
  const bad = latencyMs
    ? Array.from({ length: HISTOGRAM_SIZE }, (_, i) => 'h' + i)
        .slice(HISTOGRAM_BOUNDS.indexOf(latencyMs) + 1)
        .join('+')
    : 'errors';
  const row =
    await env.DB.prepare(`SELECT sum(count) AS requests,sum(${bad}) AS bad FROM span_metrics
   WHERE project=? AND bucket>=? AND bucket<? AND (? IS NULL OR service=?) AND (? IS NULL OR name=?)`)
      .bind(
        project,
        range.from,
        range.to,
        s.service ?? null,
        s.service ?? null,
        s.endpoint ?? null,
        s.endpoint ?? null,
      )
      .first<{ requests: number | null; bad: number | null }>();
  const requests = Number(row!.requests),
    failures = Number(row!.bad);
  // Preserve the target’s decimal precision so e.g. 3% at a 97% goal is exactly 1×.
  const decimals = String(target).split('.')[1]?.length ?? 0;
  const budget = target < 0.1 ? 1 - target : Number((1 - target).toFixed(decimals));
  const rate =
    requests && requests >= s.minRequests
      ? Number((failures / requests / budget).toPrecision(14))
      : null;
  return { ...range, requests, bad: failures, rate };
}

export async function signalReading(
  env: Env,
  logs: TelemetryStore,
  project: string,
  s: WorkerAlertSpec,
  range: Range,
): Promise<Reading> {
  if (s.log) return logReading(env, logs, project, s, range);
  if (s.series) return metricReading(env, project, s, range);
  const from = range.to - s.slo!.shortMinutes * 60000;
  const [short, long] = await Promise.all([
    burnWindow(env, project, s, { ...range, from }),
    burnWindow(env, project, s, range),
  ]);
  const value = short.rate === null || long.rate === null ? null : Math.min(short.rate, long.rate);
  return {
    source: 'otlp',
    service: s.service ?? null,
    value,
    requests: long.requests,
    burn: { short, long },
  };
}
