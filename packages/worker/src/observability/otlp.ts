/**
 * OTLP/HTTP trace ingest (JSON encoding): Effect and other OpenTelemetry services, sent directly
 * or forwarded by a collector.
 *
 * Point an exporter (or a collector's otlphttp exporter) at `<worker>/otlp` with the server key:
 *   OTEL_EXPORTER_OTLP_ENDPOINT=https://observe.example/otlp
 *   OTEL_EXPORTER_OTLP_PROTOCOL=http/json
 *   OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <server key>"
 *
 * Each resource's spans go to a project (see otlp-request.ts); spans of previews and unknown
 * services are dropped and counted in the response.
 *
 * The telemetry store decides what is kept (stores/types.ts): every request counts in
 * `span_metrics`; D1 `spans` holds whole traces that failed, were slow or fall in the sample;
 * with the telemetry lake every span also goes to the lake.
 */

import {
  type AppTelemetry,
  type EndpointStats,
  HISTOGRAM_SIZE,
  histogramQuantile,
  placeSpans,
  type Span,
  type TraceResult,
  type TraceSummary,
  traceExtent,
} from '@dataflare/core/observability';
import type { Target } from '@dataflare/core/observe';
import { boundedJson, TELEMETRY_CAPS } from '@dataflare/core/telemetry';
import type { D1Database, Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { bucketOf, HISTOGRAM_COLUMNS } from '../stores/telemetry-d1.ts';
import type { SpanRecord, TelemetryStore } from '../stores/types.ts';
import { type OtlpResource, parseOtlp } from './otlp-parse.ts';
import { checkBatchSize, projectResolver, readOtlp, routeResources } from './otlp-request.ts';

/** Spans, or log records, one request may carry. */
export const MAX_PER_REQUEST = 5000;

export interface OtlpIngest {
  accepted: number;
  rejected: number;
  /** Rows D1 took (every accepted record is in the lake when there is one). */
  stored: number;
}

/** Validate the whole batch before writing anything. Drop arbitrary attributes even in the lake. */
function restrictTraces(resources: OtlpResource[], target: Target) {
  const { project, routes } = target;
  for (const resource of resources) {
    if (resource.service !== project || (resource.project !== null && resource.project !== project))
      throw new HttpError(403, 'Trace resource mismatch');
    resource.attributes = { 'service.name': project };
    for (const span of resource.spans) {
      if (
        !routes.some((route) => route === span.name) ||
        span.kind !== 'server' ||
        span.parentId ||
        !span.httpStatus ||
        span.httpStatus > 599
      )
        throw new HttpError(400, 'Expected a server request with a known route and HTTP status');
      span.attributes = { 'http.response.status_code': span.httpStatus };
      span.status = span.httpStatus >= 500 ? 'error' : 'unset';
      span.events = [];
      span.statusMessage = null;
      span.extra = null;
    }
  }
}

/** Handle POST /otlp/v1/traces: store spans, count requests, report dropped spans. */
export async function handleOtlpTraces(
  request: Request,
  env: Env,
  store: TelemetryStore,
  target?: Target,
): Promise<OtlpIngest> {
  const resources = parseOtlp(await readOtlp(request));
  const total = resources.reduce((n, r) => n + r.spans.length, 0);
  checkBatchSize(total, MAX_PER_REQUEST, 'spans');
  if (target) restrictTraces(resources, target);
  if (total === 0) return { accepted: 0, rejected: 0, stored: 0 };
  const records: SpanRecord[] = [];
  const rejected = routeResources(
    resources,
    await projectResolver(request, env.DB),
    (resource) => resource.spans.length,
    (resource, project) => {
      const json = boundedJson(resource.attributes, TELEMETRY_CAPS.resource);
      for (const span of resource.spans) records.push({ project, resource: json, span });
    },
  );
  return { accepted: records.length, rejected, stored: await store.writeSpans(records) };
}

interface MetricRow {
  service: string;
  name: string;
  count: number;
  errors: number;
  [column: string]: string | number;
}

const latencyOf = (histogram: number[]) => ({
  median: histogramQuantile(histogram, 0.5),
  p99: histogramQuantile(histogram, 0.99),
});

function endpointFrom(r: MetricRow): EndpointStats & { histogram: number[] } {
  const histogram = HISTOGRAM_COLUMNS.map((c) => Number(r[c] ?? 0));
  const requests = Number(r.count);
  const errors = Number(r.errors);
  return {
    name: r.name,
    service: r.service,
    requests,
    errors,
    errorRate: requests ? errors / requests : 0,
    latency: latencyOf(histogram),
    histogram,
  };
}

/** Request metrics per endpoint over [from, to). `name` keeps one endpoint. */
export async function otlpEndpoints(
  db: D1Database,
  project: string,
  from: number,
  to: number,
  name?: string,
  { byService, service }: { byService?: boolean; service?: string } = {},
) {
  const sums = HISTOGRAM_COLUMNS.map((c) => `SUM(${c}) AS ${c}`).join(', ');
  const rows = (
    await db
      .prepare(
        `SELECT service, ${byService ? "'' AS name" : 'name'}, SUM(count) AS count, SUM(errors) AS errors, ${sums} FROM span_metrics
         WHERE project = ? AND bucket >= ? AND bucket < ? ${name ? 'AND name = ?' : ''} ${service ? 'AND service = ?' : ''}
         GROUP BY service${byService ? '' : ', name'} ORDER BY count DESC ${byService ? '' : 'LIMIT 200'}`,
      )
      .bind(project, bucketOf(from), to, ...(name ? [name] : []), ...(service ? [service] : []))
      .all<MetricRow>()
  ).results;
  return rows.map(endpointFrom);
}

/** The latest stored traces whose root started in [from, to). */
async function otlpTraces(
  db: D1Database,
  project: string,
  from: number,
  to: number,
): Promise<TraceSummary[]> {
  const roots = (
    await db
      .prepare(
        `SELECT trace_id, name, start_ms, duration_ms FROM spans
         WHERE project = ? AND parent_id = '' AND start_ms >= ? AND start_ms < ?
         ORDER BY start_ms DESC LIMIT 20`,
      )
      .bind(project, from, to)
      .all<{ trace_id: string; name: string; start_ms: number; duration_ms: number }>()
  ).results;
  if (roots.length === 0) return [];
  const counts = (
    await db
      .prepare(
        `SELECT trace_id, COUNT(*) AS spans, SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors
         FROM spans WHERE project = ? AND trace_id IN (${roots.map(() => '?').join(',')})
         GROUP BY trace_id`,
      )
      .bind(project, ...roots.map((r) => r.trace_id))
      .all<{ trace_id: string; spans: number; errors: number }>()
  ).results;
  const byTrace = new Map(counts.map((c) => [c.trace_id, c]));
  return roots.map((r) => ({
    traceId: r.trace_id,
    name: r.name,
    start: r.start_ms,
    durationMs: r.duration_ms,
    spans: Number(byTrace.get(r.trace_id)?.spans ?? 1),
    errors: Number(byTrace.get(r.trace_id)?.errors ?? 0),
  }));
}

/** The OTLP side of a site over [from, to), or null when it sent nothing. */
export async function appTelemetry(
  db: D1Database,
  project: string,
  from: number,
  to: number,
): Promise<AppTelemetry | null> {
  const [services, endpoints, traces] = await Promise.all([
    otlpEndpoints(db, project, from, to, undefined, { byService: true }),
    otlpEndpoints(db, project, from, to),
    otlpTraces(db, project, from, to),
  ]);
  if (endpoints.length === 0 && traces.length === 0) return null;
  const histogram = new Array<number>(HISTOGRAM_SIZE).fill(0);
  for (const e of services) e.histogram.forEach((n, i) => (histogram[i]! += n));
  const requests = services.reduce((n, e) => n + e.requests, 0);
  const errors = services.reduce((n, e) => n + e.errors, 0);
  return {
    services: services.map((e) => e.service),
    byService: services.map(({ histogram: _h, name: _name, ...metric }) => metric),
    rollupFrom: from,
    rollupTo: to,
    requests,
    errors,
    errorRate: requests ? errors / requests : 0,
    latency: latencyOf(histogram),
    endpoints: endpoints.slice(0, 20).map(({ histogram: _h, ...e }) => e),
    traces,
  };
}

interface SpanRow {
  trace_id: string;
  span_id: string;
  parent_id: string;
  service: string;
  name: string;
  start_ms: number;
  duration_ms: number;
  status: string;
  attributes: string;
}

const toSpan = (r: SpanRow): Span => ({
  spanId: r.span_id,
  parentId: r.parent_id || null,
  name: r.name,
  service: r.service,
  start: r.start_ms,
  durationMs: r.duration_ms,
  status: r.status === 'ok' || r.status === 'error' ? r.status : 'unset',
  attributes: JSON.parse(r.attributes) as Span['attributes'],
});

/** One trace from D1, or null when it isn't there. */
export async function otlpTrace(
  db: D1Database,
  project: string,
  traceId: string,
): Promise<TraceResult | null> {
  const rows = (
    await db
      .prepare('SELECT * FROM spans WHERE project = ? AND trace_id = ? LIMIT 2000')
      .bind(project, traceId)
      .all<SpanRow>()
  ).results;
  if (rows.length === 0) return null;
  const spans = rows.map(toSpan);
  return {
    kind: 'trace',
    project,
    source: 'otlp',
    store: 'd1',
    traceId,
    ...traceExtent(spans),
    spans: placeSpans(spans),
  };
}
