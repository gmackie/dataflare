/**
 * Telemetry in D1: the whole store for a deployment without the telemetry lake, and the small
 * copy next to the lake for one with it.
 *
 * Spans: every request (a server span, or a span without a parent) counts in `span_metrics`.
 * A trace's spans are stored in `spans` when one of them failed, a request took at least
 * GLASS_SPAN_SLOW_MS (default 1000), or the trace id falls in the GLASS_SPAN_SAMPLE_RATE sample
 * (default 1: all).
 *
 * Logs: every record counts in `log_metrics`. Records at or above the store's minimum severity
 * are stored in `logs`.
 *
 * Rows are written first and counts last, so an export that fails part-way has not been
 * counted and the sender's retry counts once.
 */

import type { Row } from '@dataflare/core/insights/types';
import { HISTOGRAM_SIZE, histogramBucket } from '@dataflare/core/observability';
import { sqlite } from '@dataflare/core/sql/dialect';
import {
  type LogRow,
  type Severity,
  severityFloor,
  severityLevel,
} from '@dataflare/core/telemetry';
import type { D1Database, D1PreparedStatement, Env } from '../env.ts';
import type { StoredSpan } from '../observability/otlp-parse.ts';
import { D1Store } from './d1.ts';
import type { SpanRecord, TelemetryStore } from './types.ts';

/** The width of a rollup bucket in `span_metrics` and `log_metrics`. */
const BUCKET_MS = 5 * 60_000;
export const HISTOGRAM_COLUMNS = Array.from({ length: HISTOGRAM_SIZE }, (_, i) => `h${i}`);
const MAX_ATTRIBUTES_BYTES = 8192;
/** Statements per D1 batch (one transaction). */
const BATCH_SIZE = 100;

export const bucketOf = (ms: number) => Math.floor(ms / BUCKET_MS) * BUCKET_MS;

/** Root span names with ids in them ("GET /orders/123") folded to one endpoint. */
export function endpointName(name: string): string {
  return name
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
    .replace(/\b[0-9a-f]{12,}\b/gi, ':id')
    .replace(/\b\d{2,}\b/g, ':id')
    .slice(0, 120);
}

/** Whether a trace id falls in a sample of `rate` (0–1), the same way in every batch. */
export function sampled(traceId: string, rate: number): boolean {
  if (rate >= 1) return true;
  return Number.parseInt(traceId.slice(0, 8), 16) / 0xffffffff < rate;
}

interface Metric {
  project: string;
  service: string;
  name: string;
  bucket: number;
  count: number;
  errors: number;
  slow: number;
  sumMs: number;
  histogram: number[];
}

function addRequest(
  metrics: Map<string, Metric>,
  project: string,
  span: StoredSpan,
  slowMs: number,
) {
  const name = endpointName(span.name);
  const bucket = bucketOf(span.start);
  const key = `${project}\u0000${span.service}\u0000${name}\u0000${bucket}`;
  let m = metrics.get(key);
  if (!m) {
    m = {
      project,
      service: span.service,
      name,
      bucket,
      count: 0,
      errors: 0,
      slow: 0,
      sumMs: 0,
      histogram: new Array<number>(HISTOGRAM_SIZE).fill(0),
    };
    metrics.set(key, m);
  }
  m.count++;
  if (span.status === 'error') m.errors++;
  if (span.durationMs >= slowMs) m.slow++;
  m.sumMs += span.durationMs;
  m.histogram[histogramBucket(span.durationMs)]!++;
}

function upsertMetric(db: D1Database, m: Metric): D1PreparedStatement {
  const columns = [
    'project',
    'service',
    'name',
    'bucket',
    'count',
    'errors',
    'slow',
    'sum_ms',
    ...HISTOGRAM_COLUMNS,
  ];
  const adds = ['count', 'errors', 'slow', 'sum_ms', ...HISTOGRAM_COLUMNS].map(
    (c) => `${c} = ${c} + excluded.${c}`,
  );
  return db
    .prepare(
      `INSERT INTO span_metrics (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT (project, service, name, bucket) DO UPDATE SET ${adds.join(', ')}`,
    )
    .bind(
      m.project,
      m.service,
      m.name,
      m.bucket,
      m.count,
      m.errors,
      m.slow,
      m.sumMs,
      ...m.histogram,
    );
}

/** The spans of one trace that one resource (a service instance) sent in this export. */
interface TraceGroup {
  project: string;
  traceId: string;
  spans: StoredSpan[];
}

function traceGroups(records: SpanRecord[]): TraceGroup[] {
  // Keyed by resource first: its spans share one (long) string, which is cheap to look up.
  const resources = new Map<string, Map<string, TraceGroup>>();
  const groups: TraceGroup[] = [];
  for (const { project, resource, span } of records) {
    let traces = resources.get(resource);
    if (!traces) resources.set(resource, (traces = new Map()));
    const key = `${project}\u0000${span.traceId}`;
    let group = traces.get(key);
    if (!group) {
      group = { project, traceId: span.traceId, spans: [] };
      traces.set(key, group);
      groups.push(group);
    }
    group.spans.push(span);
  }
  return groups;
}

interface SpanPolicy {
  /** Share of traces stored whatever happened in them (0–1). */
  sampleRate: number;
  /** Requests at least this slow (ms) keep their trace. */
  slowMs: number;
  keepPerEndpoint: number | undefined;
}

function spanPolicy(env: Env): SpanPolicy {
  const configured = Number(env.GLASS_SPAN_KEEP_PER_ENDPOINT);
  const keepPerEndpoint =
    Number.isSafeInteger(configured) && configured >= 0
      ? configured
      : env.SPANS_STREAM
        ? 20
        : undefined;
  const defaultSampleRate = env.SPANS_STREAM ? 0.01 : 1;
  return {
    keepPerEndpoint,
    sampleRate: Number(env.GLASS_SPAN_SAMPLE_RATE ?? defaultSampleRate),
    slowMs: Number(env.GLASS_SPAN_SLOW_MS) || 1000,
  };
}

function admission(trace: TraceGroup, policy: SpanPolicy) {
  const request =
    trace.spans.find((span) => span.request && !span.parentId) ??
    trace.spans.find((span) => span.request);
  const failed = trace.spans.find((span) => span.status === 'error');
  const slow = trace.spans.find((span) => span.request && span.durationMs >= policy.slowMs);
  const representative = request ?? failed ?? slow;
  return representative && (failed || slow)
    ? { span: representative, reason: failed ? 'error' : 'slow' }
    : undefined;
}

/** Admit each trace at most once. D1 serializes the count and reservation in this statement. */
function reserveTrace(
  db: D1Database,
  trace: TraceGroup,
  choice: NonNullable<ReturnType<typeof admission>>,
  limit: number,
) {
  const key = [
    trace.project,
    choice.span.service,
    endpointName(choice.span.name),
    bucketOf(choice.span.start),
    choice.reason,
  ];
  return db
    .prepare(
      `INSERT INTO span_admission (project, service, endpoint, bucket, reason, trace_id)
     SELECT ?, ?, ?, ?, ?, ?
     WHERE (SELECT COUNT(*) FROM span_admission WHERE project = ? AND service = ? AND endpoint = ?
            AND bucket = ? AND reason = ?) < ?
        OR EXISTS (SELECT 1 FROM span_admission WHERE project = ? AND service = ? AND endpoint = ?
                   AND bucket = ? AND reason = ? AND trace_id = ?)
     ON CONFLICT DO UPDATE SET trace_id = excluded.trace_id`,
    )
    .bind(...key, trace.traceId, ...key, limit, ...key, trace.traceId);
}

async function keptTraces(
  db: D1Database,
  traces: TraceGroup[],
  policy: SpanPolicy,
): Promise<TraceGroup[]> {
  const kept: TraceGroup[] = [];
  const budgeted: { trace: TraceGroup; reservation: D1PreparedStatement }[] = [];
  for (const trace of traces) {
    if (sampled(trace.traceId, policy.sampleRate)) {
      kept.push(trace);
      continue;
    }
    const choice = admission(trace, policy);
    if (!choice) continue;
    if (policy.keepPerEndpoint === undefined) kept.push(trace);
    else
      budgeted.push({
        trace,
        reservation: reserveTrace(db, trace, choice, policy.keepPerEndpoint),
      });
  }
  for (let i = 0; i < budgeted.length; i += BATCH_SIZE) {
    const batch = budgeted.slice(i, i + BATCH_SIZE);
    const results = await db.batch(batch.map(({ reservation }) => reservation));
    kept.push(
      ...batch
        .filter((_, index) => Number(results[index]?.meta.changes) > 0)
        .map(({ trace }) => trace),
    );
  }
  return kept;
}

function insertSpan(db: D1Database, project: string, s: StoredSpan): D1PreparedStatement {
  let attrs = JSON.stringify(s.attributes);
  if (attrs.length > MAX_ATTRIBUTES_BYTES) {
    const { 'exception.stacktrace': _stack, ...rest } = s.attributes;
    attrs = JSON.stringify(rest);
    if (attrs.length > MAX_ATTRIBUTES_BYTES) attrs = '{}';
  }
  return db
    .prepare(
      `INSERT OR REPLACE INTO spans
         (project, trace_id, span_id, parent_id, service, name, start_ms, duration_ms, status, attributes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      project,
      s.traceId,
      s.spanId,
      s.parentId ?? '',
      s.service,
      s.name,
      s.start,
      s.durationMs,
      s.status,
      attrs,
    );
}

const LOG_COLUMNS = [
  'project',
  'ts_ms',
  'observed_ms',
  'severity_number',
  'severity',
  'body',
  'service',
  'trace_id',
  'span_id',
  'attributes',
  'resource',
] as const;
/** D1 binds at most 100 values per statement: nine records of eleven columns. */
const LOGS_PER_STATEMENT = Math.floor(100 / LOG_COLUMNS.length);

function insertLogs(db: D1Database, rows: LogRow[]): D1PreparedStatement[] {
  const tuple = `(${LOG_COLUMNS.map(() => '?').join(', ')})`;
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += LOGS_PER_STATEMENT) {
    const slice = rows.slice(i, i + LOGS_PER_STATEMENT);
    statements.push(
      db
        .prepare(
          `INSERT INTO logs (${LOG_COLUMNS.join(', ')}) VALUES ${slice.map(() => tuple).join(', ')}`,
        )
        .bind(...slice.flatMap((row) => LOG_COLUMNS.map((column) => row[column]))),
    );
  }
  return statements;
}

/** One upsert per project, bucket, service and severity in the export. */
function countLogs(db: D1Database, rows: LogRow[]): D1PreparedStatement[] {
  const counts = new Map<string, { row: LogRow; bucket: number; count: number }>();
  for (const row of rows) {
    const bucket = bucketOf(row.ts_ms);
    const key = `${row.project}\u0000${bucket}\u0000${row.service}\u0000${row.severity}`;
    const entry = counts.get(key);
    if (entry) entry.count++;
    else counts.set(key, { row, bucket, count: 1 });
  }
  return [...counts.values()].map(({ row, bucket, count }) =>
    db
      .prepare(
        `INSERT INTO log_metrics (project, bucket, service, severity, count) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (project, bucket, service, severity) DO UPDATE SET count = count + excluded.count`,
      )
      .bind(row.project, bucket, row.service, row.severity, count),
  );
}

/**
 * Write rows, then counts. The counts go in the last batch, and a batch is one transaction, so
 * an export that fails anywhere has counted nothing and a retry counts once. (More than a
 * hundred counts in one export, which takes that many endpoints, need more than one batch.)
 */
async function writeThenCount(
  db: D1Database,
  rows: D1PreparedStatement[],
  counts: D1PreparedStatement[],
) {
  const room = Math.max(0, BATCH_SIZE - counts.length);
  const alone = rows.length > room ? rows.length - room : 0;
  for (let i = 0; i < alone; i += BATCH_SIZE)
    await db.batch(rows.slice(i, Math.min(i + BATCH_SIZE, alone)));
  const last = [...rows.slice(alone), ...counts];
  for (let i = 0; i < last.length; i += BATCH_SIZE) await db.batch(last.slice(i, i + BATCH_SIZE));
}

const positive = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return n > 0 ? n : fallback;
};

/** Default days spans and the rollups are kept (`GLASS_SPAN_RETENTION_DAYS`). */
const SPAN_RETENTION_DAYS = 14;
/** Default days log records are kept without the lake (`GLASS_LOG_RETENTION_DAYS`). */
const LOG_RETENTION_DAYS = 7;
/** Default days of warn-and-above records kept next to the lake (`GLASS_LOG_HOT_DAYS`). */
const LOG_HOT_DAYS = 3;

export const spanRetentionDays = (env: Env) =>
  positive(env.GLASS_SPAN_RETENTION_DAYS, SPAN_RETENTION_DAYS);

/**
 * Which log records D1 stores, and for how long. Without the lake (no LOGS_STREAM) D1 is where
 * logs live: GLASS_LOG_MIN_SEVERITY (info) and above for GLASS_LOG_RETENTION_DAYS (7). Next to
 * the lake it keeps what has to open at once: warn and above for GLASS_LOG_HOT_DAYS (3).
 */
export function d1LogPolicy(env: Env): { minSeverity: Severity; days: number } {
  return env.LOGS_STREAM
    ? { minSeverity: 'warn', days: positive(env.GLASS_LOG_HOT_DAYS, LOG_HOT_DAYS) }
    : {
        minSeverity: severityLevel(env.GLASS_LOG_MIN_SEVERITY) ?? 'info',
        days: positive(env.GLASS_LOG_RETENTION_DAYS, LOG_RETENTION_DAYS),
      };
}

export class D1TelemetryStore implements TelemetryStore {
  readonly kind = 'd1';
  readonly dialect = sqlite;
  readonly freshnessSeconds = 0;
  private readonly db: D1Database;
  private readonly policy: SpanPolicy;
  private readonly logFloor: number;

  constructor(env: Env) {
    this.db = env.DB;
    this.policy = spanPolicy(env);
    this.logFloor = severityFloor(d1LogPolicy(env).minSeverity);
  }

  async writeSpans(records: SpanRecord[]): Promise<number> {
    const metrics = new Map<string, Metric>();
    const traces = traceGroups(records);
    for (const { project, span } of records) {
      if (span.request) addRequest(metrics, project, span, this.policy.slowMs);
    }
    const kept = await keptTraces(this.db, traces, this.policy);
    const inserts = kept.flatMap(({ project, spans }) =>
      spans.map((span) => insertSpan(this.db, project, span)),
    );
    const counts = [...metrics.values()].map((m) => upsertMetric(this.db, m));
    await writeThenCount(this.db, inserts, counts);
    return inserts.length;
  }

  async writeLogs(rows: LogRow[]): Promise<number> {
    const stored = rows.filter((row) => row.severity_number >= this.logFloor);
    await writeThenCount(this.db, insertLogs(this.db, stored), countLogs(this.db, rows));
    return stored.length;
  }

  query(sql: string): Promise<Row[]> {
    return new D1Store(this.db).query(sql);
  }
}
