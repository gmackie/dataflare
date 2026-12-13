/**
 * The health of the service behind a site: Cloudflare Workers Observability first, OTLP
 * spans stored on this Worker as the fallback.
 *
 * A trace is looked for in D1 first (failures, slow requests and the sample, at once), then in
 * the lake when the deployment has the telemetry lake (every span), then at Cloudflare.
 */

import {
  type AppTelemetry,
  HISTOGRAM_SIZE,
  histogramQuantile,
  type ObservabilityResult,
  observabilitySummary,
  placeSpans,
  type TraceResult,
  traceExtent,
} from '@dataflare/core/observability';
import { spansFromRows, traceSpansSql, traceWindow } from '@dataflare/core/telemetry';
import { DAY_MS, iso } from '@dataflare/core/time';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { spanRetentionDays } from '../stores/telemetry-d1.ts';
import type { TelemetryStore } from '../stores/types.ts';
import { CLOUDFLARE_RETENTION_MS, CloudflareTelemetry, type WorkerRef } from './cloudflare.ts';
import { logTotals } from './logs.ts';
import { appTelemetry, otlpEndpoints, otlpTrace } from './otlp.ts';

const OBSERVABILITY_SETUP =
  "Cloudflare: set CF_OBSERVABILITY_TOKEN (Workers Observability Write, Workers Scripts Read) and CF_OBSERVABILITY_ACCOUNTS on this Worker, and turn on observability traces in the site Worker's wrangler config. Anything else: send OTLP/HTTP JSON traces to <this Worker>/otlp/v1/traces (and logs to /otlp/v1/logs) with the server key; spans go to the project named by X-Dataflare-Project, the dataflare.project resource attribute, the project's services setting, or a service.name equal to the project id.";

interface Scope {
  env: Env;
  project: string;
  /** The site's domains, most traffic first. */
  hosts: string[];
  from: number;
  to: number;
  /** A Worker script to use instead of looking one up from the domains. */
  service?: string;
  explicitService?: boolean;
}

/** The Worker serving the site, or null without Cloudflare access or a matching Worker. */
async function cloudflareWorker(
  cf: CloudflareTelemetry | null,
  scope: Scope,
): Promise<WorkerRef | null> {
  if (!cf) return null;
  if (scope.service) return { account: cf.accounts[0]!, service: scope.service };
  return cf.findWorker(scope.hosts);
}

function result(
  scope: Scope,
  from: number,
  fields: Omit<
    ObservabilityResult,
    'kind' | 'project' | 'hosts' | 'range' | 'summary' | 'errorRate'
  >,
): ObservabilityResult {
  const errorRate = fields.requests ? fields.errors / fields.requests : 0;
  return {
    kind: 'observability',
    project: scope.project,
    hosts: scope.hosts,
    range: { from: iso(from), to: iso(scope.to) },
    ...fields,
    errorRate,
    summary: observabilitySummary({ ...fields, errorRate }),
  };
}

async function fromCloudflare(cf: CloudflareTelemetry, worker: WorkerRef, scope: Scope) {
  // Workers Observability keeps a week; ask only for what it has.
  const from = Math.max(scope.from, scope.to - CLOUDFLARE_RETENTION_MS);
  const [health, traces] = await Promise.all([
    cf.health(worker, from, scope.to),
    cf.traces(worker, from, scope.to),
  ]);
  return result(scope, from, {
    source: 'cloudflare',
    service: worker.service,
    requests: health.requests,
    errors: health.errors,
    latency: { median: health.median, p99: health.p99 },
    outcomes: health.outcomes,
    traces,
  });
}

/** The OTLP view as the site's numbers, when Cloudflare has nothing for it. */
function fromApp(scope: Scope, app: AppTelemetry | null, warning?: string) {
  if (!app)
    return result(scope, scope.from, {
      source: null,
      service: null,
      requests: 0,
      errors: 0,
      latency: { median: null, p99: null },
      outcomes: [],
      traces: [],
      setup: OBSERVABILITY_SETUP,
      ...(warning && { warning }),
    });
  return result(scope, app.rollupFrom ?? scope.from, {
    source: 'otlp',
    service: app.services.join(', ') || null,
    requests: app.requests,
    errors: app.errors,
    latency: app.latency,
    outcomes: [
      { outcome: 'ok', count: app.requests - app.errors },
      { outcome: 'error', count: app.errors },
    ].filter((o) => o.count > 0),
    traces: app.traces,
    app,
    ...(warning && { warning }),
  });
}

/**
 * The site's Cloudflare Worker numbers when there is a Worker, else its OTLP numbers; with the
 * OTLP (e.g. Effect) endpoints and traces attached as `app` either way.
 */
async function workerNumbers(scope: Scope): Promise<ObservabilityResult> {
  const cf = CloudflareTelemetry.fromEnv(scope.env);
  const retainedFrom = Math.max(scope.from, Date.now() - spanRetentionDays(scope.env) * DAY_MS);
  const appPromise =
    retainedFrom < scope.to
      ? appTelemetry(scope.env.DB, scope.project, retainedFrom, scope.to)
      : Promise.resolve(null);
  let warning: string | undefined;
  try {
    const worker = await cloudflareWorker(cf, scope);
    if (cf && worker) {
      const [worked, app] = await Promise.all([fromCloudflare(cf, worker, scope), appPromise]);
      if (!scope.explicitService && worked.requests === 0 && app?.requests)
        return fromApp(
          scope,
          app,
          'Cloudflare reported no requests. Showing project OTLP traffic.',
        );
      return app ? { ...worked, app } : worked;
    }
  } catch (err) {
    warning = err instanceof Error ? err.message : String(err);
  }
  return fromApp(scope, await appPromise, warning);
}

/** The site's numbers, with the log records it sent over OTLP in the range, by severity. */
export async function siteObservability(scope: Scope): Promise<ObservabilityResult> {
  const [numbers, logs] = await Promise.all([
    workerNumbers(scope),
    logTotals(scope.env.DB, scope.project, scope.from, scope.to),
  ]);
  return { ...numbers, logs };
}

export interface TraceLookup extends Scope {
  traceId: string;
  /** Where every span is, when the deployment has the telemetry lake. */
  lake: TelemetryStore | null;
  /** The range the lake is searched over (spans starting an hour either side are included). */
  lakeRange: { from: number; to: number };
}

/** The trace from the lake, or null when no span of it started in the range. */
async function lakeTrace(lookup: TraceLookup): Promise<TraceResult | null> {
  if (!lookup.lake) return null;
  const { project, traceId } = lookup;
  const rows = await lookup.lake.query(
    traceSpansSql(lookup.lake.dialect, { project, traceId, ...lookup.lakeRange }),
  );
  if (rows.length === 0) return null;
  const spans = spansFromRows(rows);
  return {
    kind: 'trace',
    project,
    source: 'otlp',
    store: 'lake',
    traceId,
    ...traceExtent(spans),
    spans: placeSpans(spans),
  };
}

async function cloudflareTrace(scope: TraceLookup): Promise<TraceResult | null> {
  const cf = CloudflareTelemetry.fromEnv(scope.env);
  const worker = await cloudflareWorker(cf, scope);
  if (!cf || !worker) return null;
  const from = Math.max(scope.from, scope.to - CLOUDFLARE_RETENTION_MS);
  const spans = await cf.trace(worker.account, scope.traceId, from, scope.to);
  if (spans.length === 0) return null;
  return {
    kind: 'trace',
    project: scope.project,
    source: 'cloudflare',
    traceId: scope.traceId,
    ...traceExtent(spans),
    spans: placeSpans(spans),
  };
}

/** Where to look next for a trace that wasn't found. */
function traceHint(lookup: TraceLookup, cloudflareError: unknown): string {
  const listed = 'List current ones with GET /api/observability.';
  if (!lookup.lake)
    return `Traces expire: Cloudflare keeps a week, OTLP spans GLASS_SPAN_RETENTION_DAYS (14). ${listed}`;
  const window = traceWindow(lookup.lakeRange);
  const cloudflare =
    cloudflareError instanceof Error
      ? ` Cloudflare was not searched: ${cloudflareError.message}.`
      : '';
  return `The lake was searched for spans starting between ${iso(window.from)} and ${iso(window.to)}; pass from and to (around when the trace ran) to search another time. A span reaches the lake about two minutes after it is sent.${cloudflare} ${listed}`;
}

/** A lookup's answer or its failure, so one source failing doesn't hide what the next has. */
const settled = <T>(promise: Promise<T>) =>
  promise.then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: null, error }),
  );

/**
 * One trace: from D1 when it is there (at once), else from the lake (every span, a second or
 * more), else from Cloudflare.
 */
export async function siteTrace(lookup: TraceLookup): Promise<TraceResult> {
  const stored = await otlpTrace(lookup.env.DB, lookup.project, lookup.traceId);
  if (stored) return stored;
  const lake = await settled(lakeTrace(lookup));
  if (lake.value) return lake.value;
  const cloudflare = await settled(cloudflareTrace(lookup));
  if (cloudflare.value) return cloudflare.value;
  // A lake that can't be read is the answer, rather than "no such trace".
  const failure = lake.error ?? (lookup.lake ? undefined : cloudflare.error);
  if (failure) throw failure;
  throw new HttpError(
    404,
    `No trace ${lookup.traceId} for ${lookup.project}`,
    traceHint(lookup, cloudflare.error),
  );
}

export interface HealthReading {
  requests: number;
  errors: number;
  median: number | null;
  p99: number | null;
  service: string | null;
  source: 'cloudflare' | 'otlp' | null;
}

/** OTLP request totals over the scope, for the whole service or one endpoint. */
async function otlpReading(scope: Scope, endpoint?: string): Promise<HealthReading> {
  const rows = await otlpEndpoints(scope.env.DB, scope.project, scope.from, scope.to, endpoint, {
    byService: true,
  });
  const histogram = new Array<number>(HISTOGRAM_SIZE).fill(0);
  for (const r of rows) r.histogram.forEach((n, i) => (histogram[i]! += n));
  return {
    requests: rows.reduce((n, r) => n + r.requests, 0),
    errors: rows.reduce((n, r) => n + r.errors, 0),
    median: histogramQuantile(histogram, 0.5),
    p99: histogramQuantile(histogram, 0.99),
    service: [...new Set(rows.map((r) => r.service))].join(', ') || null,
    source: rows.length ? 'otlp' : null,
  };
}

/**
 * Request totals and latency for an alert: one endpoint or the OTLP service when asked, else the
 * Cloudflare Worker serving the site (falling back to OTLP under `auto` when there is none).
 * No traces are read.
 */
export async function siteHealth(
  scope: Scope,
  options: { source: 'auto' | 'cloudflare' | 'otlp'; endpoint?: string },
): Promise<HealthReading> {
  if (options.endpoint || options.source === 'otlp') return otlpReading(scope, options.endpoint);
  const cf = CloudflareTelemetry.fromEnv(scope.env);
  const worker = await cloudflareWorker(cf, scope);
  if (cf && worker) {
    const health = await cf.health(worker, scope.from, scope.to);
    if (!scope.explicitService && !health.requests && options.source === 'auto') {
      const app = await otlpReading(scope);
      if (app.requests) return app;
    }
    return { ...health, service: worker.service, source: 'cloudflare' };
  }
  if (options.source === 'cloudflare')
    throw new HttpError(
      400,
      cf ? `No Cloudflare Worker serves ${scope.project}` : 'Cloudflare access is not set up',
      cf
        ? "Set the project's worker setting to its script name."
        : 'Set CF_OBSERVABILITY_TOKEN and CF_OBSERVABILITY_ACCOUNTS.',
    );
  return otlpReading(scope);
}
