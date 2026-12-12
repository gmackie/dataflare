import { sha256Hex } from '@dataflare/core/hash';
import { DAY_MS } from '@dataflare/core/time';
import { z } from 'zod/v4';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { bucketOf } from '../stores/telemetry-d1.ts';
import { sendAll } from '../stores/telemetry-lake.ts';
import type { EventStore } from '../stores/types.ts';
import { CloudflareTelemetry } from './cloudflare.ts';
import { type MetricPoint, parseMetrics } from './metric-points.ts';
import { projectResolver, readOtlp } from './otlp-request.ts';

export const metricFilters = {
  name: z.string().min(1).max(255).optional(),
  service: z.string().min(1).max(500).optional(),
  label: z
    .string()
    .regex(/^[a-zA-Z0-9_.-]{1,128}$/)
    .optional(),
  value: z.string().max(500).optional(),
  source: z.enum(['rollups', 'lake', 'workers']).default('rollups'),
};
type Filters = z.infer<z.ZodObject<typeof metricFilters>>;
type Range = { from: number; to: number };
const HORIZON = 2 * DAY_MS;

// Bound D1 growth even when many exporters post concurrently. The capacity check and
// increment are one SQLite statement. Existing series still update at the limit.
const UPSERT = `INSERT INTO metric_rollups
(project,bucket,name,series,samples,total,observations,counts,last_value,time_ns,start_ns,seen)
SELECT ?1,?2,?3,?4,1,?5,?6,?7,?5,?8,?9,json_array(?8)
WHERE EXISTS (SELECT 1 FROM metric_rollups WHERE project=?1 AND bucket=?2 AND name=?3 AND series=?4)
   OR (SELECT count(*) FROM metric_rollups WHERE project=?1 AND bucket=?2)<100
ON CONFLICT(project,bucket,name,series) DO UPDATE SET
 samples=samples+1,
 seen=CASE WHEN ?10 THEN excluded.seen ELSE json_insert(seen,'$[#]',?8) END,
 total=CASE WHEN ?10 THEN excluded.total ELSE total+excluded.total END,
 observations=CASE WHEN ?10 THEN excluded.observations ELSE observations+excluded.observations END,
 counts=CASE WHEN ?10 THEN excluded.counts ELSE
 (SELECT json_group_array(a.value+b.value) FROM json_each(metric_rollups.counts) a JOIN json_each(excluded.counts) b ON a.key=b.key) END,
 last_value=CASE WHEN time_ns<=excluded.time_ns THEN excluded.last_value ELSE last_value END,
 start_ns=CASE WHEN time_ns<=excluded.time_ns THEN excluded.start_ns ELSE start_ns END,
 time_ns=max(time_ns,excluded.time_ns)
WHERE CASE WHEN ?10 THEN time_ns<excluded.time_ns
 ELSE samples<300 AND NOT EXISTS (SELECT 1 FROM json_each(seen) WHERE value=?8) END`;

async function statement(env: Env, row: MetricPoint) {
  const { project, ts_ms, name, service, unit, kind, temporality, monotonic } = row;
  const stream = await sha256Hex(JSON.stringify([row.resource, row.scope]));
  const series = JSON.stringify({
    service,
    unit,
    kind,
    temporality,
    monotonic,
    stream,
    labels: JSON.parse(row.labels),
    bounds: JSON.parse(row.bounds),
    binned: row.counts !== '[]',
  });
  return env.DB.prepare(UPSERT).bind(
    project,
    bucketOf(ts_ms),
    name,
    series,
    row.value,
    row.sample_count,
    row.counts,
    row.time_ns.padStart(20, '0'),
    row.start_ns,
    Number(temporality === 'cumulative'),
  );
}

export async function ingestMetrics(request: Request, env: Env, now: number) {
  const { rows, total } = parseMetrics(
    await readOtlp(request),
    await projectResolver(request, env.DB),
    now,
  );
  const hot = rows.filter((r) => r.ts_ms >= now - HORIZON);
  if (env.METRIC_POINTS_STREAM)
    await sendAll(env.METRIC_POINTS_STREAM, 'METRIC_POINTS_STREAM', rows);
  const results = hot.length
    ? await env.DB.batch(await Promise.all(hot.map((row) => statement(env, row))))
    : [];
  const changes = results.reduce((n, r) => n + Number(r.meta.changes), 0);
  const rejected = total - (env.METRIC_POINTS_STREAM ? rows.length : changes);
  const skipped = hot.length - changes;
  if (!rejected && !skipped) return { partialSuccess: {} };
  return {
    partialSuccess: {
      rejectedDataPoints: String(rejected),
      errorMessage: `${rejected} rejected (check project, type, time and bounds). ${skipped} recent rollups skipped due to duplicate timestamps, stale snapshots, or the five-minute caps of 100 series per project and 300 samples per series.`,
    },
  };
}

function checkFilter(spec: Filters) {
  if ((spec.label === undefined) !== (spec.value === undefined))
    throw new HttpError(400, 'Incomplete metric filter', 'Supply label and value together.');
}

async function history(store: EventStore, project: string, range: Range, spec: Filters) {
  const d = store.dialect;
  const filters = [
    `project=${d.str(project)}`,
    `ts_ms>=${d.num(range.from)}`,
    `ts_ms<${d.num(range.to)}`,
  ];
  if (spec.name) filters.push(`name=${d.str(spec.name)}`);
  if (spec.service) filters.push(`service=${d.str(spec.service)}`);
  if (spec.label) filters.push(`${d.jsonText('labels', [spec.label])}=${d.str(spec.value!)}`);
  const sql = `SELECT * FROM ${d.table('metric_points')} WHERE ${filters.join(' AND ')} ORDER BY ts_ms DESC, time_ns DESC LIMIT 101`;
  const rows = await store.query(sql);
  return {
    project,
    range,
    source: 'lake',
    freshnessSeconds: 120,
    points: rows.slice(0, 100),
    truncated: rows.length > 100,
    sql: [sql],
    summary: `${Math.min(100, rows.length)} recent metric points from Iceberg.`,
  };
}

interface Rollup {
  bucket: number;
  name: string;
  series: string;
  counts: string;
  total: number | null;
  observations: number | null;
  time_ns: string;
  start_ns: string;
  samples: number;
  last_value: number | null;
}
function unpack(r: Rollup) {
  const series = JSON.parse(r.series) as {
    service: string;
    unit: string;
    kind: string;
    temporality: string;
    monotonic: boolean;
    stream: string;
    labels: Record<string, string>;
    bounds: number[];
    binned: boolean;
  };
  const denominator = r.observations ?? r.samples;
  const mean =
    r.total === null || !denominator || series.kind === 'sum' ? null : r.total / denominator;
  return {
    ...series,
    name: r.name,
    bucket: r.bucket,
    samples: r.samples,
    total: r.total,
    mean,
    observations: r.observations,
    counts: JSON.parse(r.counts),
    last: r.last_value,
    timeUnixNano: String(BigInt(r.time_ns)),
    startTimeUnixNano: r.start_ns,
  };
}

export async function queryMetrics(
  env: Env,
  store: EventStore,
  project: string,
  range: Range,
  spec: Filters,
) {
  checkFilter(spec);
  if (spec.source === 'lake') {
    if (!env.METRIC_POINTS_STREAM || store.kind !== 'lake')
      throw new HttpError(
        409,
        'Metric lake unavailable',
        'Provision the telemetry lake and bind METRIC_POINTS_STREAM.',
      );
    return history(store, project, range, spec);
  }
  return metricRollups(env, project, range, spec);
}

export async function metricRollups(
  env: Env,
  project: string,
  range: Range,
  spec: Omit<Filters, 'source'>,
) {
  const from = bucketOf(range.from);
  const to = bucketOf(range.to - 1) + 300000;
  const conditions = ['project=?', 'bucket>=?', 'bucket<?'];
  const args: (string | number)[] = [project, from, to];
  if (spec.name) {
    conditions.push('name=?');
    args.push(spec.name);
  }
  if (spec.service) {
    conditions.push("json_extract(series,'$.service')=?");
    args.push(spec.service);
  }
  if (spec.label) {
    conditions.push('json_extract(series,?)=?');
    args.push(`$.labels."${spec.label}"`, spec.value!);
  }
  const rows = await env.DB.prepare(
    `SELECT * FROM metric_rollups WHERE ${conditions.join(' AND ')} ORDER BY bucket DESC,name,series LIMIT 501`,
  )
    .bind(...args)
    .all<Rollup>();
  const points = rows.results.slice(0, 500).map(unpack);
  return {
    project,
    range: { from, to },
    source: 'rollups',
    intervalMs: 300000,
    points,
    truncated: rows.results.length > 500,
    summary: `${points.length} five-minute series buckets. Cumulative values are snapshots. Rollups expire after 48 hours.`,
  };
}

export async function workerMetrics(
  env: Env,
  project: string,
  hosts: string[],
  range: Range,
  configured?: string,
) {
  const cf = CloudflareTelemetry.fromEnv(env);
  const worker =
    cf && configured
      ? { service: configured, account: cf.accounts[0]! }
      : await cf?.findWorker(hosts);
  if (!cf || !worker)
    throw new HttpError(
      409,
      'No Worker found for this project',
      'Configure Workers domain and Analytics read access for the site.',
    );
  const points = await cf.performance(worker, range.from, range.to);
  return {
    project,
    range,
    source: 'workers',
    service: worker.service,
    points,
    intervalMs: 60000,
    summary: `${points.length} one-minute Workers measurements, including median CPU and wall time in microseconds and total subrequests.`,
  };
}
