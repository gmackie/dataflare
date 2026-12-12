/**
 * Telemetry: spans and log records at full fidelity.
 *
 * The Worker receives both over OTLP and stores them in a telemetry store (the lake's `spans`
 * and `logs` tables, or D1 for small deployments). This module is the pure part: the row
 * shapes, severity normalisation, the size caps, and the SQL that reads them back, which runs
 * on SQLite and on Basin SQL.
 *
 * Every read carries a time range on the table's time column (`start_ms`, `ts_ms`). Basin SQL
 * bills by bytes scanned and the lake tables are partitioned by day of ingest only, so a query
 * without one would read that column of every file ever written.
 */

import type { Row } from './insights/types.ts';
import type { Span, SpanEvent, SpanStatus } from './observability.ts';
import type { Dialect } from './sql/dialect.ts';
import { HOUR_MS, iso } from './time.ts';

export type Attributes = Record<string, string | number | boolean>;

/** Log levels, least severe first. OTLP gives each four severity numbers (info is 9 to 12). */
export const SEVERITIES = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The lowest OTLP severity number of a level: trace 1, debug 5, info 9, warn 13, error 17, fatal 21. */
export const severityFloor = (level: Severity): number => SEVERITIES.indexOf(level) * 4 + 1;

/** What senders call each level. Anything else is unknown. */
const SEVERITY_WORDS: Record<string, Severity> = {
  trace: 'trace',
  debug: 'debug',
  info: 'info',
  information: 'info',
  informational: 'info',
  notice: 'info',
  log: 'info',
  warn: 'warn',
  warning: 'warn',
  error: 'error',
  err: 'error',
  fatal: 'fatal',
  critical: 'fatal',
  crit: 'fatal',
  alert: 'fatal',
  emergency: 'fatal',
  emerg: 'fatal',
  panic: 'fatal',
};

/** The level a severity text names ("WARN", "Warning", "error2"), or null. */
export function severityLevel(text: unknown): Severity | null {
  if (typeof text !== 'string') return null;
  const word = text.trim().toLowerCase().replace(/\d$/, '');
  return Object.hasOwn(SEVERITY_WORDS, word) ? SEVERITY_WORDS[word]! : null;
}

/** OTLP JSON may carry the enum's name instead of its number: SEVERITY_NUMBER_WARN2 is 14. */
function severityEnum(name: string): number {
  const m = /^SEVERITY_NUMBER_([A-Z]+)([2-4])?$/.exec(name);
  const level = m ? severityLevel(m[1]) : null;
  return level ? severityFloor(level) + Number(m![2] ?? 1) - 1 : 0;
}

function severityNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n =
    typeof value === 'string' && value.startsWith('SEVERITY_')
      ? severityEnum(value)
      : Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 24 ? n : null;
}

/**
 * A record's level and severity number. The OTLP number wins when it is valid (1 to 24), then
 * the text; a record with neither counts as info, so a minimum-severity filter treats it as an
 * ordinary line.
 */
export function normaliseSeverity(
  number: unknown,
  text: unknown,
): { severity: Severity; severity_number: number } {
  const n = severityNumber(number);
  if (n !== null) return { severity: SEVERITIES[Math.floor((n - 1) / 4)]!, severity_number: n };
  const severity = severityLevel(text) ?? 'info';
  return { severity, severity_number: severityFloor(severity) };
}

/** Size caps on what is stored. docs/observability.md lists them for people. */
export const TELEMETRY_CAPS = {
  /** Characters of a string attribute value. */
  value: 500,
  /** Characters of the values in LONG_VALUE_KEYS. */
  longValue: 3000,
  /** Characters of a span's or log record's `attributes` JSON in the lake. */
  attributes: 16_384,
  /** Characters of the `resource` JSON. */
  resource: 8192,
  /** Span events kept per span. */
  events: 32,
  /** Characters of one span event's attributes JSON, and of all of a span's events. */
  eventAttributes: 8192,
  eventsJson: 32_768,
  /** Characters of a log body. */
  body: 16_384,
  /** Characters of a span, event or service name. */
  name: 200,
} as const;

/** Attribute keys whose values may be long: a stack, and the status message of a failure. */
export const LONG_VALUE_KEYS: ReadonlySet<string> = new Set([
  'exception.stacktrace',
  'otel.status_message',
]);

/** Added to a capped JSON object: how many entries did not fit. */
export const DROPPED_KEY = 'dataflare.dropped_attributes';

/**
 * A flat object as JSON of at most `maxChars`. Entries are kept in order while they fit; the
 * rest are dropped and counted under `dataflare.dropped_attributes`, so a reader can tell the
 * object is incomplete.
 */
export function boundedJson(values: Attributes, maxChars: number): string {
  const whole = JSON.stringify(values);
  if (whole.length <= maxChars) return whole;
  // Room for the count itself: `"dataflare.dropped_attributes":99999,`.
  const budget = maxChars - DROPPED_KEY.length - 12;
  const kept: string[] = [];
  let size = 2;
  let dropped = 0;
  for (const [key, value] of Object.entries(values)) {
    const part = `${JSON.stringify(key)}:${JSON.stringify(value)}`;
    if (size + part.length + 1 > budget) {
      dropped++;
      continue;
    }
    kept.push(part);
    size += part.length + 1;
  }
  kept.push(`${JSON.stringify(DROPPED_KEY)}:${dropped}`);
  return `{${kept.join(',')}}`;
}

/** A span's events as the JSON the lake stores: at most 32, each with bounded attributes. */
export function eventsJson(events: readonly SpanEvent[]): string {
  const parts: string[] = [];
  let size = 2;
  for (const event of events.slice(0, TELEMETRY_CAPS.events)) {
    const part = `{"name":${JSON.stringify(event.name)},"ts_ms":${event.ts_ms},"attributes":${boundedJson(event.attributes, TELEMETRY_CAPS.eventAttributes)}}`;
    if (size + part.length + 1 > TELEMETRY_CAPS.eventsJson) break;
    parts.push(part);
    size += part.length + 1;
  }
  return `[${parts.join(',')}]`;
}

/** A row of the lake `spans` table (the stream also gets `ts`, the start as a timestamp). */
export interface SpanRow {
  project: string;
  trace_id: string;
  span_id: string;
  /** Empty for a root span. */
  parent_id: string;
  service: string;
  name: string;
  kind: string;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  status: SpanStatus;
  status_message: string | null;
  request: boolean;
  http_status: number | null;
  attributes: string;
  resource: string;
  events: string;
}

/** A row of the `logs` table, in D1 and in the lake (whose stream also gets `ts`). */
export interface LogRow {
  project: string;
  ts_ms: number;
  observed_ms: number;
  severity_number: number;
  severity: Severity;
  body: string;
  service: string;
  trace_id: string | null;
  span_id: string | null;
  attributes: string;
  resource: string;
}

/** Without `from`, a trace is looked for in the lake over this many days before `to`. */
export const TRACE_SEARCH_DAYS = 3;
/** A trace's spans may start a little outside the range asked for; the lake read allows an hour. */
export const TRACE_EDGE_MS = HOUR_MS;
/** The longest range one log search may cover. */
export const LOG_SEARCH_MAX_DAYS = 31;
/** Spans read for one trace. */
const TRACE_SPAN_LIMIT = 2000;

function parseJson<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || text === '') return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/** The window a lake trace read covers: the range, an hour wider on each side. */
export function traceWindow(range: { from: number; to: number }): { from: number; to: number } {
  return { from: range.from - TRACE_EDGE_MS, to: range.to + TRACE_EDGE_MS };
}

/** Every span of one trace that started in the range (an hour wider on each side). */
export function traceSpansSql(
  d: Dialect,
  q: { project: string; traceId: string; from: number; to: number },
): string {
  const window = traceWindow(q);
  return `SELECT span_id, parent_id, service, name, start_ms, duration_ms, status, attributes, events
FROM ${d.table('spans')}
WHERE project = ${d.str(q.project)} AND trace_id = ${d.str(q.traceId)}
  AND start_ms >= ${d.num(window.from)} AND start_ms < ${d.num(window.to)}
LIMIT ${d.num(TRACE_SPAN_LIMIT)}`;
}

const spanStatus = (value: unknown): SpanStatus =>
  value === 'ok' || value === 'error' ? value : 'unset';

/**
 * Spans from `traceSpansSql` rows. The lake is written at least once (a sender retries a
 * failed export), so a span that arrived twice is returned once.
 */
export function spansFromRows(rows: readonly Row[]): Span[] {
  const spans = new Map<string, Span>();
  for (const r of rows) {
    const spanId = String(r.span_id);
    if (spans.has(spanId)) continue;
    const events = parseJson<SpanEvent[]>(r.events, []);
    spans.set(spanId, {
      spanId,
      parentId: r.parent_id ? String(r.parent_id) : null,
      name: String(r.name),
      service: String(r.service),
      start: Number(r.start_ms),
      durationMs: Number(r.duration_ms),
      status: spanStatus(r.status),
      attributes: parseJson<Attributes>(r.attributes, {}),
      ...(events.length > 0 && { events }),
    });
  }
  return [...spans.values()];
}

export interface TelemetryFilter {
  /** A literal OTLP key (dots included) and its text value. */
  attribute?: string;
  value?: string;
  offset?: number;
}

function matchAttribute(d: Dialect, q: TelemetryFilter, where: string[]) {
  if (q.attribute && q.value !== undefined)
    where.push(`${d.jsonText('attributes', [q.attribute])} = ${d.str(q.value)}`);
}

export interface TraceQuery extends TelemetryFilter {
  project: string;
  from: number;
  to: number;
  service?: string;
  endpoint?: string;
  status?: SpanStatus;
  min_ms?: number;
  limit: number;
}

/** All predicates apply to the same span. Count matching spans once even on lake retries. */
export function traceSearchSql(d: Dialect, q: TraceQuery): string {
  const where = [
    `project = ${d.str(q.project)}`,
    `start_ms >= ${d.num(q.from)}`,
    `start_ms < ${d.num(q.to)}`,
  ];
  if (q.service) where.push(`service = ${d.str(q.service)}`);
  if (q.endpoint) where.push(d.containsIgnoreCase('name', q.endpoint));
  if (q.status) where.push(`status = ${d.str(q.status)}`);
  if (q.min_ms !== undefined) where.push(`duration_ms >= ${d.num(q.min_ms)}`);
  matchAttribute(d, q, where);
  return `SELECT trace_id, MIN(start_ms) AS first_ms, MAX(duration_ms) AS longest_ms,
  COUNT(DISTINCT span_id) AS matches, COUNT(DISTINCT CASE WHEN status = 'error' THEN span_id END) AS failures,
  MIN(name) AS example_name
FROM ${d.table('spans')}
WHERE ${where.join(' AND ')}
GROUP BY trace_id
ORDER BY first_ms DESC, trace_id DESC
LIMIT ${d.num(q.limit)}${q.offset ? ` OFFSET ${d.num(q.offset)}` : ''}`;
}

export interface TraceSearchResult {
  kind: 'traces';
  project: string;
  range: { from: string; to: string };
  store: 'd1' | 'lake';
  freshnessSeconds: number;
  traces: {
    traceId: string;
    start: number;
    longestMs: number;
    matches: number;
    errors: number;
    example: string;
  }[];
  truncated: boolean;
  summary: string;
  sql: string[];
}

export interface LogQuery extends TelemetryFilter {
  project: string;
  /** Inclusive start and exclusive end, epoch milliseconds. */
  from: number;
  to: number;
  service?: string;
  /** The least severe level to return. */
  minSeverity?: Severity;
  traceId?: string;
  /** Text the body contains, in any case. */
  text?: string;
  limit: number;
}

function logWhere(d: Dialect, q: Omit<LogQuery, 'limit'>): string {
  const where = [
    `project = ${d.str(q.project)}`,
    `ts_ms >= ${d.num(q.from)}`,
    `ts_ms < ${d.num(q.to)}`,
  ];
  if (q.service) where.push(`service = ${d.str(q.service)}`);
  if (q.minSeverity) where.push(`severity_number >= ${d.num(severityFloor(q.minSeverity))}`);
  if (q.traceId) where.push(`trace_id = ${d.str(q.traceId)}`);
  if (q.text) where.push(d.containsIgnoreCase('body', q.text));
  matchAttribute(d, q, where);
  return where.join(' AND ');
}

/** Count the full window, independent of the log explorer page size. */
export function logCountSql(d: Dialect, q: Omit<LogQuery, 'limit'>): string {
  return `SELECT COUNT(*) AS matches FROM ${d.table('logs')} WHERE ${logWhere(d, q)}`;
}

/** Log records in a range, newest first, with the filters given. */
export function logSearchSql(d: Dialect, q: LogQuery): string {
  return `SELECT ts_ms, observed_ms, severity_number, severity, body, service, trace_id, span_id, attributes, resource
FROM ${d.table('logs')}
WHERE ${logWhere(d, q)}
ORDER BY ts_ms DESC, observed_ms DESC, service, severity_number, trace_id, span_id, body, attributes, resource
LIMIT ${d.num(q.limit)}${q.offset ? ` OFFSET ${d.num(q.offset)}` : ''}`;
}

/** One log record, as the API returns it. */
export interface LogRecord {
  /** When it happened, in epoch milliseconds. */
  ts: number;
  /** When the collector or SDK saw it. */
  observed: number;
  severity: Severity;
  severityNumber: number;
  body: string;
  service: string;
  traceId: string | null;
  spanId: string | null;
  attributes: Attributes;
  resource: Attributes;
}

export function logFromRow(r: Row): LogRecord {
  const { severity, severity_number } = normaliseSeverity(r.severity_number, r.severity);
  return {
    ts: Number(r.ts_ms),
    observed: Number(r.observed_ms),
    severity,
    severityNumber: severity_number,
    body: String(r.body ?? ''),
    service: String(r.service ?? ''),
    traceId: r.trace_id ? String(r.trace_id) : null,
    spanId: r.span_id ? String(r.span_id) : null,
    attributes: parseJson<Attributes>(r.attributes, {}),
    resource: parseJson<Attributes>(r.resource, {}),
  };
}

export interface LogsResult {
  kind: 'logs';
  project: string;
  range: { from: string; to: string };
  /** Where the records were read: the lake (every record) or D1. */
  store: 'd1' | 'lake';
  /** Roughly how long a record takes to show up in that store. */
  freshnessSeconds: number;
  /** The same, in words, with what that store keeps. */
  freshness: string;
  /** Newest first. */
  logs: LogRecord[];
  /** More records match than `limit` returned. */
  truncated: boolean;
  summary: string;
}

/** One line an agent can act on. */
export function logsSummary(logs: readonly LogRecord[], truncated: boolean): string {
  if (logs.length === 0) return 'No log records match in this period.';
  const counts = new Map<Severity, number>();
  for (const l of logs) counts.set(l.severity, (counts.get(l.severity) ?? 0) + 1);
  const by = [...SEVERITIES]
    .reverse()
    .filter((s) => counts.has(s))
    .map((s) => `${counts.get(s)} ${s}`)
    .join(', ');
  const span = `${iso(logs.at(-1)!.ts)} to ${iso(logs[0]!.ts)}`;
  const more = truncated ? ' More match: narrow the range or filters, or raise limit.' : '';
  return `${logs.length} log records, newest first (${by}), ${span}.${more}`;
}
