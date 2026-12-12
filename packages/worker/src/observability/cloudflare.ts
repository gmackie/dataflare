/**
 * Cloudflare Workers Observability: which Worker serves a site, and its requests and traces.
 *
 * Reads Cloudflare's API with `CF_OBSERVABILITY_TOKEN` (falling back to `CF_API_TOKEN`) across
 * the accounts in `CF_OBSERVABILITY_ACCOUNTS` (falling back to `CF_ACCOUNT_ID`). The token needs
 * Workers Observability Write (Cloudflare's telemetry query is a POST) and Workers Scripts Read.
 */

import {
  isErrorOutcome,
  type Span,
  type SpanStatus,
  type TraceSummary,
} from '@dataflare/core/observability';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';

const API = 'https://api.cloudflare.com/client/v4';
/** How long Workers Observability keeps events on paid plans. */
export const CLOUDFLARE_RETENTION_MS = 7 * 86_400_000;
const DOMAINS_TTL_MS = 10 * 60_000;

export interface WorkerRef {
  account: string;
  service: string;
}

export interface WorkerHealth {
  requests: number;
  errors: number;
  median: number | null;
  p99: number | null;
  outcomes: { outcome: string; count: number }[];
}

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
}

type Fields = Record<string, unknown>;

const domainCache = new Map<string, { until: number; hosts: Map<string, string> }>();

/** Forget cached domain lists (tests). */
export function clearCloudflareCache(): void {
  domainCache.clear();
}

export class CloudflareTelemetry {
  readonly accounts: string[];
  private readonly token: string;

  private constructor(token: string, accounts: string[]) {
    this.token = token;
    this.accounts = accounts;
  }

  /** A client, or null when this Worker has no token or account to read Cloudflare with. */
  static fromEnv(env: Env): CloudflareTelemetry | null {
    const token = env.CF_OBSERVABILITY_TOKEN ?? env.CF_API_TOKEN;
    const accounts = (env.CF_OBSERVABILITY_ACCOUNTS ?? env.CF_ACCOUNT_ID ?? '')
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    return token && accounts.length ? new CloudflareTelemetry(token, accounts) : null;
  }

  private async call<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(`${API}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      ...(body && { body: JSON.stringify(body) }),
    });
    const data = (await response.json().catch(() => null)) as Envelope<T> | null;
    if (response.ok && data?.success) return data.result;
    const detail = data?.errors?.map((e) => e.message).join('; ') || `HTTP ${response.status}`;
    throw new HttpError(
      502,
      `Cloudflare API ${path.split('/').slice(3).join('/')} failed: ${detail}`,
      response.status === 401 || response.status === 403
        ? 'Give CF_OBSERVABILITY_TOKEN Workers Observability Write and Workers Scripts Read on each account in CF_OBSERVABILITY_ACCOUNTS.'
        : undefined,
    );
  }

  /** Custom domain hostname -> Worker script, for one account (cached for ten minutes). */
  private async domains(account: string): Promise<Map<string, string>> {
    const hit = domainCache.get(account);
    if (hit && hit.until > Date.now()) return hit.hosts;
    const rows = await this.call<{ hostname: string; service: string }[]>(
      `/accounts/${account}/workers/domains`,
    );
    const hosts = new Map(rows.map((r) => [r.hostname.toLowerCase(), r.service]));
    domainCache.set(account, { until: Date.now() + DOMAINS_TTL_MS, hosts });
    return hosts;
  }

  /**
   * The Worker serving the first of `hosts` that one does: a custom domain on one of the
   * accounts, or `<script>.<subdomain>.workers.dev`.
   */
  async findWorker(hosts: string[]): Promise<WorkerRef | null> {
    for (const account of this.accounts) {
      const domains = await this.domains(account);
      for (const host of hosts) {
        const service = domains.get(host.toLowerCase());
        if (service) return { account, service };
      }
    }
    const dev = hosts.map((h) => /^([a-z0-9-]+)\.[a-z0-9-]+\.workers\.dev$/i.exec(h)).find(Boolean);
    return dev ? { account: this.accounts[0]!, service: dev[1]! } : null;
  }

  private query<T>(account: string, from: number, to: number, body: object): Promise<T> {
    return this.call<T>(`/accounts/${account}/workers/observability/telemetry/query`, {
      queryId: 'dataflare-observability',
      timeframe: { from, to },
      ...body,
    });
  }

  async performance(worker: WorkerRef, from: number, to: number) {
    const query = `query Performance($account:String!,$service:String!,$from:Time!,$to:Time!){
      viewer {accounts(filter:{accountTag:$account}){
        workersInvocationsAdaptive(limit:1441,orderBy:[datetimeMinute_ASC],
          filter:{scriptName:$service,datetime_geq:$from,datetime_lt:$to}){
          dimensions{datetimeMinute} quantiles{cpuTimeP50 wallTimeP50} sum{subrequests requests}
        }
      }}
    }`;
    const variables = {
      account: worker.account,
      service: worker.service,
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    };
    const response = await fetch(`${API}/graphql`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    type Measurement = {
      dimensions: { datetimeMinute: string };
      quantiles: { cpuTimeP50: number; wallTimeP50: number };
      sum: { requests: number; subrequests: number };
    };
    const data = (await response.json()) as {
      errors?: unknown[];
      data?: { viewer: { accounts: { workersInvocationsAdaptive: Measurement[] }[] } };
    };
    const rows = data.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
    if (!response.ok || data.errors?.length || !rows)
      throw new HttpError(
        502,
        'Workers analytics unavailable',
        'Grant Account Analytics Read and retry.',
      );
    return rows.map((r) => ({
      bucket: Date.parse(r.dimensions.datetimeMinute),
      cpuP50Us: r.quantiles.cpuTimeP50,
      wallP50Us: r.quantiles.wallTimeP50,
      ...r.sum,
    }));
  }

  /** Invocations of the Worker by outcome, with median and p99 wall time. */
  async health(worker: WorkerRef, from: number, to: number): Promise<WorkerHealth> {
    const result = await this.query<{ calculations?: Calculation[] }>(worker.account, from, to, {
      view: 'calculations',
      ignoreSeries: true,
      parameters: {
        filters: [
          serviceFilter(worker.service),
          { key: '$metadata.type', operation: 'eq', type: 'string', value: 'cf-worker-event' },
        ],
        calculations: [
          { operator: 'count' },
          { operator: 'median', key: '$workers.wallTimeMs', keyType: 'number' },
          { operator: 'p99', key: '$workers.wallTimeMs', keyType: 'number' },
        ],
        groupBys: [{ type: 'string', value: '$workers.outcome' }],
      },
    });
    return healthFrom(result.calculations ?? []);
  }

  /** The Worker's most recent traces. */
  async traces(worker: WorkerRef, from: number, to: number, limit = 20): Promise<TraceSummary[]> {
    const result = await this.query<{ traces?: CloudflareTrace[] }>(worker.account, from, to, {
      view: 'traces',
      limit,
      parameters: { filters: [serviceFilter(worker.service)] },
    });
    return (result.traces ?? []).map(traceFrom).sort((a, b) => b.start - a.start);
  }

  /** Every span of one trace, with the Worker invocation as the root of spans without a parent. */
  async trace(account: string, traceId: string, from: number, to: number): Promise<Span[]> {
    const result = await this.query<{ events?: { events?: Fields[] } }>(account, from, to, {
      view: 'events',
      limit: 500,
      parameters: {
        filters: [{ key: '$metadata.traceId', operation: 'eq', type: 'string', value: traceId }],
      },
    });
    return spansFrom(result.events?.events ?? []);
  }
}

const serviceFilter = (service: string) => ({
  key: '$metadata.service',
  operation: 'eq',
  type: 'string',
  value: service,
});

interface Calculation {
  calculation: string;
  aggregates?: { groups?: { key: string; value: unknown }[]; value: number; count?: number }[];
}

interface CloudflareTrace {
  traceId: string;
  rootSpanName?: string;
  rootTransactionName?: string;
  traceStartMs: number;
  traceDurationMs: number;
  spans: number;
  services?: string[];
  errors?: unknown[];
}

/** Count-weighted outcomes, and latency over the healthy outcomes (else everything). */
export function healthFrom(calculations: Calculation[]): WorkerHealth {
  const by = (prefix: string) => calculations.find((c) => c.calculation.startsWith(prefix));
  const group = (a: { groups?: { value: unknown }[] }) => String(a.groups?.[0]?.value ?? 'unknown');
  const outcomes = (by('count')?.aggregates ?? [])
    .map((a) => ({ outcome: group(a), count: a.value }))
    .sort((a, b) => b.count - a.count);
  const requests = outcomes.reduce((n, o) => n + o.count, 0);
  const errors = outcomes.filter((o) => isErrorOutcome(o.outcome)).reduce((n, o) => n + o.count, 0);
  const latency = (prefix: string) => {
    const rows = by(prefix)?.aggregates ?? [];
    const ok = rows.find((a) => group(a) === 'ok') ?? rows[0];
    return ok ? Math.round(ok.value) : null;
  };
  return { requests, errors, median: latency('median'), p99: latency('p99'), outcomes };
}

function traceFrom(t: CloudflareTrace): TraceSummary {
  return {
    traceId: t.traceId,
    name:
      t.rootTransactionName ||
      t.rootSpanName ||
      (t.services?.[0] ? `${t.services[0]} trace` : 'trace'),
    start: t.traceStartMs,
    durationMs: t.traceDurationMs,
    spans: t.spans,
    errors: t.errors?.length ?? 0,
  };
}

const ATTRIBUTE_KEYS: [string, (source: Fields) => unknown][] = [
  ['http.method', (s) => get(s, 'http', 'request', 'method')],
  ['http.status_code', (s) => get(s, 'http', 'response', 'status_code')],
  ['url.full', (s) => get(s, 'url', 'full')],
  ['db.system', (s) => get(s, 'db', 'system')],
  ['db.statement', (s) => get(s, 'db', 'query', 'text') ?? get(s, 'db', 'statement')],
];

function get(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const key of path) {
    if (!at || typeof at !== 'object') return undefined;
    at = (at as Fields)[key];
  }
  return at;
}

const scalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function spanStatus(value: unknown): SpanStatus {
  return value === 'error' || value === 'ok' ? value : 'unset';
}

function spanFromEvent(event: Fields, meta: Fields): Span {
  const source = (event.source ?? {}) as Fields;
  const attributes: Span['attributes'] = {};
  for (const [key, read] of ATTRIBUTE_KEYS) {
    const value = read(source);
    if (scalar(value)) attributes[key] = typeof value === 'string' ? value.slice(0, 500) : value;
  }
  const start = Number(meta.startTime ?? event.timestamp);
  return {
    spanId: String(meta.spanId),
    parentId: typeof meta.parentSpanId === 'string' ? meta.parentSpanId : null,
    name: String(meta.spanName ?? meta.transactionName ?? 'span'),
    service: String(meta.service ?? ''),
    start,
    durationMs: Math.max(0, Number(meta.endTime ?? start) - start),
    status: spanStatus(meta.spanStatus),
    attributes,
  };
}

/** A Worker invocation event as the root span of its trace. Its timestamp is when it ended. */
function invocationSpan(event: Fields, meta: Fields): Span {
  const workers = (event.$workers ?? {}) as Fields;
  const wall = Number(workers.wallTimeMs ?? 0);
  const end = Number(event.timestamp);
  const outcome = String(workers.outcome ?? 'ok');
  const status = get(workers, 'event', 'response', 'status');
  return {
    spanId: `invocation-${String(meta.id ?? meta.requestId ?? end)}`,
    parentId: null,
    name: String(meta.trigger ?? workers.eventType ?? 'invocation'),
    service: String(meta.service ?? ''),
    start: end - wall,
    durationMs: wall,
    status: isErrorOutcome(outcome) ? 'error' : 'ok',
    attributes: {
      'cloudflare.outcome': outcome,
      ...(scalar(status) && { 'http.status_code': status }),
      ...(typeof workers.cpuTimeMs === 'number' && { 'cloudflare.cpu_ms': workers.cpuTimeMs }),
    },
  };
}

/** Spans from telemetry events: `span` rows as they are, and each invocation as a root span. */
export function spansFrom(events: Fields[]): Span[] {
  const spans: Span[] = [];
  for (const event of events) {
    const meta = (event.$metadata ?? {}) as Fields;
    if (meta.type === 'span' && typeof meta.spanId === 'string')
      spans.push(spanFromEvent(event, meta));
    else if (meta.type === 'cf-worker-event') spans.push(invocationSpan(event, meta));
  }
  return adoptOrphans(spans);
}

const isInvocation = (span: Span) => span.spanId.startsWith('invocation-');

/** The invocation merged into the top exported span it covers: that span's id, with its name and wall time. */
function mergeInvocation(invocation: Span, root: Span): Span {
  const start = Math.min(root.start, invocation.start);
  const end = Math.max(root.start + root.durationMs, invocation.start + invocation.durationMs);
  return {
    ...root,
    parentId: null,
    name: invocation.name,
    start,
    durationMs: end - start,
    status: root.status === 'unset' ? invocation.status : root.status,
    attributes: { ...root.attributes, ...invocation.attributes },
  };
}

/**
 * Exported spans without an exported parent that overlap the invocation, longest first. Overlap,
 * not containment: the Worker's top span can start before Cloudflare's wall-time window.
 */
function topSpansOf(invocation: Span, orphans: Span[]): Span[] {
  const end = invocation.start + invocation.durationMs;
  return orphans
    .filter((s) => s.start <= end && s.start + s.durationMs >= invocation.start)
    .sort((a, b) => b.durationMs - a.durationMs);
}

/**
 * Join each invocation to its trace. Cloudflare doesn't export the Worker's own root span, so
 * the top spans have a parent that isn't there. The longest of those that overlaps the
 * invocation becomes the root: it takes the invocation's name (its trigger, e.g. "GET /api"),
 * outcome, CPU time and wall time, and the other top spans hang under it. An invocation without
 * such a span stays as the root itself.
 */
function adoptOrphans(spans: Span[]): Span[] {
  const ids = new Set(spans.map((s) => s.spanId));
  let orphans = spans.filter((s) => !isInvocation(s) && !(s.parentId && ids.has(s.parentId)));
  /** Span id -> its replacement: a merged root, or a top span re-parented under one. */
  const replaced = new Map<string, Span | null>();
  for (const invocation of spans.filter(isInvocation)) {
    const [root, ...others] = topSpansOf(invocation, orphans);
    if (!root) continue;
    replaced.set(invocation.spanId, null);
    replaced.set(root.spanId, mergeInvocation(invocation, root));
    for (const other of others) replaced.set(other.spanId, { ...other, parentId: root.spanId });
    orphans = orphans.filter((s) => s !== root && !others.includes(s));
  }
  return spans
    .map((span) => (replaced.has(span.spanId) ? replaced.get(span.spanId)! : span))
    .filter((span): span is Span => span !== null);
}
