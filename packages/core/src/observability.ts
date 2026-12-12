/**
 * Worker observability: the health of the service behind a site, and its traces.
 *
 * Two sources fill the same shapes:
 * - `cloudflare`: Cloudflare Workers Observability (the Worker serving the site's domains),
 *   read through Cloudflare's telemetry query API
 * - `otlp`: spans that services send to this Worker over OTLP/HTTP, for services that
 *   don't run on Workers or don't have Cloudflare traces turned on
 *
 * This module is pure: types, span ordering and the summary line.
 */

export type TelemetrySource = 'cloudflare' | 'otlp';
export type SpanStatus = 'ok' | 'error' | 'unset';

/** One trace in a list: its root, how long it took and whether anything failed. */
export interface TraceSummary {
  traceId: string;
  /** Root span name, e.g. "GET /api/health" or "scheduled". */
  name: string;
  /** Start, in epoch milliseconds. */
  start: number;
  durationMs: number;
  spans: number;
  errors: number;
}

/** Something that happened during a span, e.g. an exception: OTLP's span event. */
export interface SpanEvent {
  name: string;
  /** When, in epoch milliseconds. */
  ts_ms: number;
  attributes: Record<string, string | number | boolean>;
}

export interface Span {
  spanId: string;
  parentId: string | null;
  name: string;
  service: string;
  /** Start, in epoch milliseconds. */
  start: number;
  durationMs: number;
  status: SpanStatus;
  attributes: Record<string, string | number | boolean>;
  /** The span's events, when the trace was read from the lake (D1 keeps only the first exception, as attributes). */
  events?: SpanEvent[];
}

/** A span placed in its trace: `depth` 0 is a root, children follow their parent. */
export type PlacedSpan = Span & { depth: number };

export interface ObservabilityResult {
  kind: 'observability';
  project: string;
  /** Where the numbers came from, or null when neither source has data for this site. */
  source: TelemetrySource | null;
  /** The Worker script (cloudflare) or OTLP `service.name` the numbers describe. */
  service: string | null;
  /** The domains used to find the Worker. */
  hosts: string[];
  range: { from: string; to: string };
  requests: number;
  errors: number;
  /** errors / requests, 0 without requests. */
  errorRate: number;
  /** Wall time per request (cloudflare) or root span duration (otlp), in milliseconds. */
  latency: { median: number | null; p99: number | null };
  /** Requests by outcome, most first: ok, exception, exceededCpu, canceled… */
  outcomes: { outcome: string; count: number }[];
  /** Most recent traces first. */
  traces: TraceSummary[];
  summary: string;
  /** How to connect a source, when `source` is null. */
  setup?: string;
  /** A source that failed before the fallback was used, and why. */
  warning?: string;
  /** OTLP (e.g. Effect) request metrics, endpoints and traces, when the site sends any. */
  app?: AppTelemetry;
  /** Log records received over OTLP in the range, counted at ingest (every record, stored or not). */
  logs?: LogTotals;
}

/** Log records by severity. Every level is present, 0 when there were none. */
export interface LogTotals {
  total: number;
  bySeverity: Record<'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal', number>;
}

export interface TraceResult {
  kind: 'trace';
  project: string;
  source: TelemetrySource;
  /** For OTLP traces, where the spans were read: the D1 copy or the lake (every span). */
  store?: 'd1' | 'lake';
  traceId: string;
  start: number;
  durationMs: number;
  spans: PlacedSpan[];
}

/** Outcomes that are not a failure of the Worker: success, and clients that went away. */
const HEALTHY_OUTCOMES = new Set(['ok', 'canceled', 'responseStreamDisconnected', 'unknown']);

export function isErrorOutcome(outcome: string): boolean {
  return !HEALTHY_OUTCOMES.has(outcome);
}

/**
 * Order spans depth-first, each parent before its children, siblings by start time.
 * A span whose parent isn't in the trace (not exported, or outside the query) becomes a root.
 */
export function placeSpans(spans: Span[]): PlacedSpan[] {
  const ids = new Set(spans.map((s) => s.spanId));
  const children = new Map<string | null, Span[]>();
  for (const span of spans) {
    const parent = span.parentId && ids.has(span.parentId) ? span.parentId : null;
    const list = children.get(parent) ?? [];
    list.push(span);
    children.set(parent, list);
  }
  for (const list of children.values()) list.sort((a, b) => a.start - b.start);
  const placed: PlacedSpan[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null, depth: number) => {
    for (const span of children.get(parent) ?? []) {
      if (seen.has(span.spanId)) continue;
      seen.add(span.spanId);
      placed.push({ ...span, depth });
      visit(span.spanId, depth + 1);
    }
  };
  visit(null, 0);
  return placed;
}

/** The start and duration of a whole trace, from its spans. */
export function traceExtent(spans: Span[]): { start: number; durationMs: number } {
  if (spans.length === 0) return { start: 0, durationMs: 0 };
  const start = Math.min(...spans.map((s) => s.start));
  const end = Math.max(...spans.map((s) => s.start + s.durationMs));
  return { start, durationMs: end - start };
}

/** The value at quantile `q` (0–1) of `values`, nearest rank; null without values. */
export function quantile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[rank]!;
}

const ms = (value: number | null) =>
  value === null
    ? 'n/a'
    : value >= 1000
      ? `${(value / 1000).toFixed(1)}s`
      : `${Math.round(value)}ms`;

/** One line an agent can act on. */
export function observabilitySummary(
  r: Pick<
    ObservabilityResult,
    'source' | 'service' | 'requests' | 'errors' | 'errorRate' | 'latency' | 'outcomes'
  >,
): string {
  if (!r.source) return 'No Worker traces or OTLP spans found for this site.';
  const from = r.source === 'cloudflare' ? `Worker ${r.service}` : `OTLP service ${r.service}`;
  if (r.requests === 0) return `${from}: no requests in this period.`;
  const failing = r.outcomes
    .filter((o) => isErrorOutcome(o.outcome))
    .map((o) => `${o.outcome} ${o.count}`)
    .join(', ');
  const errors = r.errors
    ? ` ${r.errors} failed (${(r.errorRate * 100).toFixed(1)}%${failing ? `: ${failing}` : ''}).`
    : ' No failures.';
  return `${from}: ${r.requests} requests, median ${ms(r.latency.median)}, p99 ${ms(r.latency.p99)}.${errors}`;
}

/** Upper bounds (ms) of the latency histogram buckets; the last bucket is everything above. */
export const HISTOGRAM_BOUNDS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000];
/** Number of histogram buckets: one per bound, plus the overflow. */
export const HISTOGRAM_SIZE = HISTOGRAM_BOUNDS.length + 1;

export function histogramBucket(ms: number): number {
  const i = HISTOGRAM_BOUNDS.findIndex((bound) => ms <= bound);
  return i === -1 ? HISTOGRAM_BOUNDS.length : i;
}

/**
 * The value at quantile `q` from bucket counts, interpolated linearly inside its bucket.
 * The overflow bucket reports its lower bound. Null without counts.
 */
export function histogramQuantile(counts: number[], q: number): number | null {
  const total = counts.reduce((n, c) => n + c, 0);
  if (total === 0) return null;
  const rank = q * total;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    const count = counts[i] ?? 0;
    if (count > 0 && seen + count >= rank) {
      const low = i === 0 ? 0 : HISTOGRAM_BOUNDS[i - 1]!;
      const high = HISTOGRAM_BOUNDS[i];
      if (high === undefined) return low;
      return Math.round(low + ((high - low) * Math.max(0, rank - seen)) / count);
    }
    seen += count;
  }
  return HISTOGRAM_BOUNDS[HISTOGRAM_BOUNDS.length - 1]!;
}

/** An endpoint (root span name) of an OTLP service, over the range. */
export interface EndpointStats {
  name: string;
  service: string;
  requests: number;
  errors: number;
  errorRate: number;
  latency: { median: number | null; p99: number | null };
}

/** The OTLP (e.g. Effect) side of a site: request metrics from every span, traces sampled. */
export interface AppTelemetry {
  services: string[];
  /** Service-wide rollups, independent of the top endpoint limit. */
  byService?: Omit<EndpointStats, 'name'>[];
  rollupFrom?: number;
  rollupTo?: number;
  requests: number;
  errors: number;
  errorRate: number;
  latency: { median: number | null; p99: number | null };
  /** Busiest first. */
  endpoints: EndpointStats[];
  /** Stored traces: failures, slow requests and a sample; most recent first. */
  traces: TraceSummary[];
}
