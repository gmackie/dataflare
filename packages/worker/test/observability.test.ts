import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import type { ObservabilityResult, TraceResult } from '@dataflare/core/observability';
import type { TraceSearchResult } from '@dataflare/core/telemetry';
import { runMaintenance } from '../src/cron.ts';
import { clearCloudflareCache, healthFrom, spansFrom } from '../src/observability/cloudflare.ts';
import { siteHealth } from '../src/observability/index.ts';
import { parseOtlp } from '../src/observability/otlp-parse.ts';
import { D1Store } from '../src/stores/d1.ts';
import { READ, testApp, wire } from './harness.ts';

const ACCOUNT = 'acct1';
const NOW = Date.now();
const TRACE = 'fd1429f7f9ed38f6dcbd177e59f6e7cc';

type Call = { path: string; body: Record<string, unknown> | null };

/** Cloudflare's API as the recorded responses of a Worker `shop` on shop.test. */
function cloudflare(options: { status?: number; empty?: boolean } = {}) {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.cloudflare.com');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ path: url.pathname, body });
    if (options.status)
      return Response.json(
        { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
        { status: options.status },
      );
    const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
    if (url.pathname.endsWith('/workers/domains'))
      return ok([{ hostname: 'shop.test', service: 'shop' }]);
    if (options.empty) return ok({ calculations: [], traces: [] });
    if (body?.view === 'calculations')
      return ok({
        calculations: [
          {
            calculation: 'count',
            aggregates: [
              { groups: [{ key: '$workers.outcome', value: 'ok' }], value: 190 },
              { groups: [{ key: '$workers.outcome', value: 'exception' }], value: 6 },
              { groups: [{ key: '$workers.outcome', value: 'canceled' }], value: 4 },
            ],
          },
          {
            calculation: 'median($workers.wallTimeMs)',
            aggregates: [
              { groups: [{ value: 'exception' }], value: 900 },
              { groups: [{ value: 'ok' }], value: 41.6 },
            ],
          },
          {
            calculation: 'p99($workers.wallTimeMs)',
            aggregates: [{ groups: [{ value: 'ok' }], value: 2300 }],
          },
        ],
      });
    if (body?.view === 'traces')
      return ok({
        traces: [
          {
            traceId: 'aa',
            services: ['shop'],
            traceStartMs: NOW - 60_000,
            traceDurationMs: 11552,
            spans: 6,
            errors: [],
            rootSpanName: 'scheduled',
            rootTransactionName: 'scheduled',
          },
          {
            traceId: TRACE,
            services: ['shop'],
            traceStartMs: NOW - 1000,
            traceDurationMs: 3813,
            spans: 3,
            errors: [{}],
            rootSpanName: 'GET',
            rootTransactionName: 'GET https://shop.test/api/health',
          },
        ],
      });
    if (body?.view === 'events') return ok({ events: { events: TRACE_EVENTS } });
    throw new Error(`unexpected Cloudflare call ${url.pathname}`);
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

const TRACE_EVENTS = [
  {
    timestamp: NOW - 1000,
    $workers: {
      outcome: 'ok',
      wallTimeMs: 2785,
      cpuTimeMs: 109,
      event: { response: { status: 200 } },
    },
    $metadata: {
      id: 'inv1',
      traceId: TRACE,
      trigger: 'GET /api/health',
      service: 'shop',
      type: 'cf-worker-event',
    },
  },
  {
    timestamp: NOW - 3000,
    source: {
      http: { request: { method: 'POST' }, response: { status_code: 200 } },
      url: { full: 'https://otlp.example/v1/traces' },
    },
    $metadata: {
      traceId: TRACE,
      spanId: '70948d30603cf6d2',
      parentSpanId: '5d69341a77fa52a3',
      spanName: 'fetch',
      startTime: NOW - 3000,
      endTime: NOW - 2439,
      service: 'shop',
      type: 'span',
      spanStatus: 'unset',
    },
  },
  {
    timestamp: NOW - 3200,
    source: { db: { system: 'postgresql', query: { text: 'select 1' } } },
    $metadata: {
      traceId: TRACE,
      spanId: '845eff1841073bb9',
      parentSpanId: '70948d30603cf6d2',
      spanName: 'hyperdrive_query',
      startTime: NOW - 2900,
      endTime: NOW - 2800,
      service: 'shop',
      type: 'span',
      spanStatus: 'error',
    },
  },
  { timestamp: NOW, $metadata: { type: 'cf-worker-log', message: 'ignored' } },
];

const hex = (n: number, length: number) => n.toString(16).padStart(length, '0');

function otlpBody(
  project: string | null,
  spans: {
    trace: number;
    span: number;
    parent?: number;
    ms: number;
    error?: boolean;
    name?: string;
  }[],
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'api-go' } },
            ...(project ? [{ key: 'dataflare.project', value: { stringValue: project } }] : []),
          ],
        },
        scopeSpans: [
          {
            spans: spans.map((s) => ({
              traceId: hex(s.trace, 32),
              spanId: hex(s.span, 16),
              ...(s.parent && { parentSpanId: hex(s.parent, 16) }),
              name: s.name ?? `span ${s.span}`,
              startTimeUnixNano: String(BigInt(NOW - 5000) * 1_000_000n),
              endTimeUnixNano: String(BigInt(NOW - 5000 + s.ms) * 1_000_000n),
              status: { code: s.error ? 2 : 0 },
              attributes: [
                { key: 'http.route', value: { stringValue: '/orders' } },
                { key: 'http.status_code', value: { intValue: s.error ? '500' : '200' } },
                { key: 'retry', value: { boolValue: false } },
                { key: 'ratio', value: { doubleValue: 0.5 } },
              ],
            })),
          },
        ],
      },
    ],
  };
}

async function setup(env: Record<string, string> = {}) {
  const t = testApp(env);
  await t.json('POST', '/api/projects', {
    body: { id: 'shop', allowed_origins: ['https://shop.test'] },
  });
  await t.json('POST', '/api/projects', { body: { id: 'api' } });
  return t;
}

const CF_ENV = { CF_OBSERVABILITY_TOKEN: 'cf-token', CF_OBSERVABILITY_ACCOUNTS: ` ${ACCOUNT} ,` };

describe('worker observability', () => {
  beforeEach(() => clearCloudflareCache());
  let restore: (() => void) | undefined;
  afterEach(() => restore?.());

  it('keeps service totals independent of the endpoint ranking limit', async () => {
    const t = await setup();
    const seed = t.db.sqlite.prepare(
      'INSERT INTO span_metrics (project,service,name,bucket,count,errors,h1) VALUES (?,?,?,?,1,?,1)',
    );
    for (let i = 0; i < 205; i++)
      seed.run('shop', 'api-go', 'action' + i, NOW - 1000, i === 204 ? 1 : 0);
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    assert.equal(r.requests, 205);
    assert.equal(r.errors, 1);
    assert.equal(r.app?.endpoints.length, 20);
    assert.equal(r.app?.byService?.[0]?.requests, 205);
  });

  it('discovers traces by matching spans with stable ties, bounds and project isolation', async () => {
    const t = await setup();
    const ingest = await t.call('POST', '/otlp/v1/traces', {
      headers: { 'Content-Type': 'application/json' },
      body: otlpBody('shop', [
        { trace: 1, span: 1, ms: 300, name: 'GET /Orders' },
        { trace: 1, span: 2, parent: 1, ms: 220, error: true, name: 'Charge' },
        { trace: 2, span: 3, ms: 20, name: 'Charge' },
      ]),
    });
    assert.equal(ingest.status, 200);
    const path = '/api/observability/traces?project=shop';
    const search = (query: string) => t.json<TraceSearchResult>('GET', path + query);
    const page = await search('&limit=1');
    assert.equal(page.truncated, true);
    assert.equal(page.traces[0]!.traceId, hex(2, 32));
    const next = await search('&offset=1&limit=1');
    assert.equal(next.truncated, false);
    assert.deepEqual(next.traces, [
      {
        traceId: hex(1, 32),
        matches: 2,
        errors: 1,
        example: 'Charge',
        longestMs: 300,
        start: NOW - 5000,
      },
    ]);
    const filtered = await search(
      '&service=api-go&endpoint=char&min_ms=200&status=error&attribute=http.route&value=%2Forders',
    );
    assert.equal(filtered.traces[0]!.matches, 1);
    assert.equal(filtered.traces[0]!.longestMs, 220);
    assert.deepEqual((await search('&endpoint=Orders&status=error')).traces, []);
    assert.deepEqual((await search('&attribute=http.route&value=no')).traces, []);
    assert.deepEqual((await search('&endpoint=%27')).traces, []);
    assert.deepEqual(
      (await t.json<TraceSearchResult>('GET', '/api/observability/traces?project=api')).traces,
      [],
    );
    for (const q of [
      '&from=-32d',
      '&limit=201',
      '&min_ms=-1',
      '&status=broken',
      '&offset=10001',
      '&attribute=missing',
      '&attribute=bad%22key&value=1',
    ]) {
      assert.equal((await t.call('GET', path + q)).status, 400, q);
    }
    assert.equal((await t.call('GET', path, { key: null })).status, 401);
    const rpc = await t.json<{ result: { structuredContent: TraceSearchResult } }>('POST', '/mcp', {
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_traces', arguments: { project: 'shop', status: 'error' } },
      },
    });
    assert.equal(rpc.result.structuredContent.traces[0]?.traceId, hex(1, 32));
    const sql = await t.json<{ rows: { n: number }[]; tables: string }>('POST', '/api/sql', {
      body: { project: 'shop', query: "SELECT COUNT(*) AS n FROM spans WHERE project='shop'" },
    });
    assert.equal(sql.rows[0]?.n, 3);
    assert.match(sql.tables, /spans, logs/);
  });

  it("reads the Cloudflare Worker serving the site's domain", async () => {
    const cf = cloudflare();
    restore = cf.restore;
    const t = await setup(CF_ENV);
    await t.json('POST', '/api/import', {
      body: { project: 'shop', events: [wire('$pageview', { url: 'https://shop.test/' })] },
    });
    const r = await t.json<ObservabilityResult>(
      'GET',
      '/api/observability?project=shop&from=-30d',
      {
        key: READ,
      },
    );
    assert.equal(r.source, 'cloudflare');
    assert.equal(r.service, 'shop');
    assert.deepEqual(r.hosts, ['shop.test']);
    assert.equal(r.requests, 200);
    assert.equal(r.errors, 6);
    assert.equal(r.errorRate, 0.03);
    assert.deepEqual(r.latency, { median: 42, p99: 2300 });
    assert.deepEqual(
      r.traces.map((x) => [x.traceId, x.name, x.errors]),
      [
        [TRACE, 'GET https://shop.test/api/health', 1],
        ['aa', 'scheduled', 0],
      ],
    );
    assert.match(
      r.summary,
      /^Worker shop: 200 requests, median 42ms, p99 2\.3s\. 6 failed \(3\.0%: exception 6\)\.$/,
    );
    // A week at most, even when asked for 30 days.
    const query = cf.calls.find((c) => c.body?.view === 'calculations')!;
    const frame = query.body!.timeframe as { from: number; to: number };
    assert.ok(frame.to - frame.from <= 7 * 86_400_000 + 1000);
    assert.equal(cf.calls[0]!.path, `/client/v4/accounts/${ACCOUNT}/workers/domains`);

    // The domain list is cached between requests.
    await t.json('GET', '/api/observability?project=shop');
    assert.equal(cf.calls.filter((c) => c.path.endsWith('/domains')).length, 1);
  });

  it('opens a Cloudflare trace with the invocation folded into its top span', async () => {
    const cf = cloudflare();
    restore = cf.restore;
    const t = await setup(CF_ENV);
    const r = await t.json<TraceResult>('GET', `/api/observability/traces/${TRACE}?project=shop`);
    assert.equal(r.source, 'cloudflare');
    // Cloudflare doesn't export the Worker's root span: the top exported span (fetch) takes
    // the invocation's trigger, outcome and CPU time, and the invocation's whole wall time.
    assert.deepEqual(
      r.spans.map((s) => [s.name, s.depth, s.status]),
      [
        ['GET /api/health', 0, 'ok'],
        ['hyperdrive_query', 1, 'error'],
      ],
    );
    assert.deepEqual(r.spans[0]!.attributes, {
      'http.method': 'POST',
      'http.status_code': 200,
      'url.full': 'https://otlp.example/v1/traces',
      'cloudflare.outcome': 'ok',
      'cloudflare.cpu_ms': 109,
    });
    assert.equal(r.spans[1]!.attributes['db.statement'], 'select 1');
    assert.equal(r.durationMs, 2785);
  });

  it('uses a named Worker when the domains lead nowhere', async () => {
    const cf = cloudflare();
    restore = cf.restore;
    const t = await setup(CF_ENV);
    const r = await t.json<ObservabilityResult>(
      'GET',
      '/api/observability?project=api&service=api-worker',
    );
    assert.equal(r.service, 'api-worker');
    assert.ok(!cf.calls.some((c) => c.path.endsWith('/domains')));
  });

  it('uses project OTLP requests when a router reports zero, preserving explicit Cloudflare alerts', async () => {
    const cf = cloudflare({ empty: true });
    restore = cf.restore;
    const t = await setup(CF_ENV);
    const scope = {
      env: t.env,
      project: 'shop',
      hosts: ['shop.test'],
      from: NOW - 3600000,
      to: NOW,
    };
    assert.equal((await siteHealth(scope, { source: 'auto' })).source, 'cloudflare');
    assert.equal(
      (
        await t.call('POST', '/otlp/v1/traces', {
          headers: { 'Content-Type': 'application/json' },
          body: otlpBody('shop', [{ trace: 1, span: 1, ms: 25, error: true }]),
        })
      ).status,
      200,
    );
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    assert.equal(r.source, 'otlp');
    assert.equal(r.errors, 1);
    assert.equal(r.requests, 1);
    assert.match(r.warning!, /Cloudflare reported no requests/);
    const explicit = await t.json<ObservabilityResult>(
      'GET',
      '/api/observability?project=shop&service=other',
    );
    assert.equal(explicit.source, 'cloudflare');
    assert.equal(explicit.requests, 0);
    assert.equal(explicit.app?.requests, 1);
    assert.equal((await siteHealth(scope, { source: 'auto' })).requests, 1);
    assert.equal((await siteHealth(scope, { source: 'cloudflare' })).requests, 0);
  });

  it('falls back to OTLP spans, and says why Cloudflare failed', async () => {
    const cf = cloudflare({ status: 403 });
    restore = cf.restore;
    const t = await setup(CF_ENV);
    const sent = await t.call('POST', '/otlp/v1/traces', {
      headers: { 'Content-Type': 'application/json' },
      body: otlpBody('shop', [
        { trace: 1, span: 1, ms: 120 },
        { trace: 1, span: 2, parent: 1, ms: 80, name: 'db' },
        { trace: 2, span: 3, ms: 900, error: true },
      ]),
    });
    assert.equal(sent.status, 200);
    assert.deepEqual(await sent.json(), { partialSuccess: {} });
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    assert.equal(r.source, 'otlp');
    assert.deepEqual(r.app?.byService, [
      {
        service: 'api-go',
        requests: 2,
        errors: 1,
        errorRate: 0.5,
        latency: { median: 250, p99: 990 },
      },
    ]);
    assert.equal(r.service, 'api-go');
    assert.equal(r.requests, 2);
    assert.equal(r.errors, 1);
    // From the latency histogram: 120 ms falls in 100–250, 900 ms in 500–1000.
    assert.deepEqual(r.latency, { median: 250, p99: 990 });
    assert.deepEqual(
      r.app?.endpoints.map((e) => [e.name, e.requests, e.errors]),
      [
        ['span 1', 1, 0],
        ['span 3', 1, 1],
      ],
    );
    assert.deepEqual(r.outcomes, [
      { outcome: 'ok', count: 1 },
      { outcome: 'error', count: 1 },
    ]);
    assert.match(r.warning ?? '', /Authentication error/);
    assert.deepEqual(r.traces.map((x) => [x.spans, x.errors]).sort(), [
      [1, 1],
      [2, 0],
    ]);

    const trace = await t.json<TraceResult>(
      'GET',
      `/api/observability/traces/${hex(1, 32)}?project=shop`,
    );
    assert.equal(trace.source, 'otlp');
    assert.deepEqual(
      trace.spans.map((s) => [s.name, s.depth]),
      [
        ['span 1', 0],
        ['db', 1],
      ],
    );
    assert.deepEqual(trace.spans[0]!.attributes, {
      'http.route': '/orders',
      'http.status_code': 200,
      retry: false,
      ratio: 0.5,
      'span.kind': 'unspecified',
    });
  });

  it('explains how to connect a source when there is none', async () => {
    const t = await setup();
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=api');
    assert.equal(r.source, null);
    assert.match(r.setup ?? '', /CF_OBSERVABILITY_TOKEN.*\/otlp\/v1\/traces/s);
    assert.equal(r.warning, undefined);
    const missing = await t.call('GET', `/api/observability/traces/${hex(9, 32)}?project=api`);
    assert.equal(missing.status, 404);
  });

  it('takes OTLP only with the server key, as JSON, for a known project', async () => {
    const t = await setup();
    const post = (
      body: unknown,
      o: { key?: string | null; type?: string; project?: string } = {},
    ) =>
      t.call('POST', '/otlp/v1/traces', {
        key: o.key,
        headers: {
          'Content-Type': o.type ?? 'application/json',
          ...(o.project && { 'X-Dataflare-Project': o.project }),
        },
        body,
      });
    const spans = otlpBody(null, [{ trace: 3, span: 4, ms: 5 }]);
    assert.equal((await post(spans, { key: READ })).status, 403);
    assert.equal((await post(spans, { key: null })).status, 401);
    assert.equal((await post('x', { type: 'application/x-protobuf' })).status, 415);
    assert.equal((await post('not json')).status, 400);
    // service.name api-go isn't a project: its spans are dropped and counted; the header picks one.
    const dropped = await post(spans);
    assert.equal(dropped.status, 200);
    assert.deepEqual(((await dropped.json()) as { partialSuccess: unknown }).partialSuccess, {
      rejectedSpans: 1,
      errorMessage: 'Spans of services that map to no project were dropped.',
    });
    assert.equal((await post(spans, { project: 'nope' })).status, 404);
    assert.equal((await post(spans, { project: 'api' })).status, 200);
    assert.equal((await post({ resourceSpans: [] })).status, 200);
    const many = otlpBody(
      'api',
      Array.from({ length: 5001 }, (_, i) => ({ trace: 5, span: i + 1, ms: 1 })),
    );
    assert.equal((await post(many)).status, 413);
  });

  it('expires spans past retention', async () => {
    const t = await setup({ GLASS_SPAN_RETENTION_DAYS: '1' });
    await t.call('POST', '/otlp/v1/traces', {
      headers: { 'Content-Type': 'application/json', 'X-Dataflare-Project': 'api' },
      body: otlpBody(null, [{ trace: 6, span: 7, ms: 3 }]),
    });
    const store = new D1Store(t.db);
    const soon = await runMaintenance(t.env, store, NOW, { hourly: false });
    assert.equal(soon.tasks.spanRetention, 0);
    const later = await runMaintenance(t.env, store, NOW + 2 * 86_400_000, { hourly: false });
    // The span and its request's metric row.
    assert.equal(later.tasks.spanRetention, 2);
  });

  it('reads OTLP JSON value types and skips spans without valid ids', () => {
    const resources = parseOtlp({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'svc' } }] },
          scopeSpans: [
            {
              spans: [
                { traceId: 'xyz', spanId: hex(1, 16), name: 'bad trace id' },
                {
                  traceId: hex(1, 32).toUpperCase(),
                  spanId: hex(2, 16),
                  kind: 'SPAN_KIND_SERVER',
                  status: { code: 'STATUS_CODE_OK' },
                  attributes: [{ key: 'empty' }, { key: 'n', value: { intValue: 3 } }],
                },
              ],
            },
          ],
        },
        {},
      ],
    });
    assert.deepEqual(
      resources.map((r) => [r.service, r.project, r.spans.length]),
      [
        ['svc', null, 1],
        ['', null, 0],
      ],
    );
    const span = resources[0]!.spans[0]!;
    assert.equal(span.traceId, hex(1, 32));
    assert.equal(span.name, 'span');
    assert.equal(span.status, 'ok');
    assert.equal(span.request, true);
    assert.deepEqual(span.attributes, { n: 3, 'span.kind': 'server' });
    assert.deepEqual(parseOtlp(null), []);
  });

  it('normalises sparse Cloudflare responses', () => {
    assert.deepEqual(healthFrom([]), {
      requests: 0,
      errors: 0,
      median: null,
      p99: null,
      outcomes: [],
    });
    const alone = spansFrom([
      {
        timestamp: 1000,
        $workers: { outcome: 'exception', wallTimeMs: 40 },
        $metadata: { id: 'i', type: 'cf-worker-event', trigger: 'POST /x' },
      },
      // The Worker's own top span can begin before the invocation's wall-time window.
      {
        timestamp: 900,
        $metadata: {
          type: 'span',
          spanId: 'early',
          spanName: 'GET',
          parentSpanId: 'gone',
          startTime: 700,
          endTime: 990,
        },
      },
      {
        timestamp: 5000,
        $metadata: {
          type: 'span',
          spanId: 'late',
          spanName: 'late',
          parentSpanId: 'gone',
          startTime: 5000,
          endTime: 5010,
        },
      },
    ]);
    assert.deepEqual(
      alone.map((s) => [s.name, s.parentId, s.status]),
      [
        ['POST /x', null, 'error'],
        ['late', 'gone', 'unset'],
      ],
    );
    // 'early' (700–990) overlaps the invocation (960–1000) and became its root, over 700–1000.
    assert.deepEqual(
      alone.filter((s) => s.parentId === null).map((s) => [s.spanId, s.start, s.durationMs]),
      [['early', 700, 300]],
    );
    const orphans = spansFrom([
      {
        timestamp: 10,
        $metadata: { type: 'span', spanId: 's1', parentSpanId: 'gone', startTime: 5 },
      },
    ]);
    assert.equal(orphans[0]!.parentId, 'gone');
    assert.equal(orphans[0]!.durationMs, 0);
  });
});

describe('service dependencies and session context', () => {
  it('distinguishes observed, declared and missing peers without borrowing other projects', async () => {
    const t = await setup();
    const add = t.db.sqlite.prepare(
      "INSERT INTO spans(project,trace_id,span_id,parent_id,service,name,start_ms,duration_ms,status,attributes) VALUES(?,?,?,?,?,'fetch',?,?,?,?)",
    );
    function span(project: string, id: number, parent: number, service: string, peer?: string) {
      add.run(
        project,
        TRACE,
        hex(id, 16),
        parent ? hex(parent, 16) : '',
        service,
        NOW - 5000,
        id * 10,
        id === 2 ? 'error' : 'ok',
        JSON.stringify({ 'span.kind': parent ? 'server' : 'client', 'peer.service': peer }),
      );
    }
    span('shop', 1, 0, 'checkout', 'wrong');
    span('shop', 2, 1, 'payments');
    span('shop', 3, 1, 'payments');
    span('shop', 4, 0, 'checkout', 'inventory');
    span('shop', 5, 0, 'checkout');
    span('api', 6, 5, 'private');
    for (const [id, attrs] of [
      [7, { 'db.system.name': 'redis', 'server.address': 'cache.test' }],
      [8, { 'server.address': 'api.test' }],
      [9, { 'server.address': 'https://api.test/?secret=unsafe' }],
    ] as const)
      add.run(
        'shop',
        TRACE,
        hex(id, 16),
        '',
        'checkout',
        NOW - 5000,
        10,
        'ok',
        JSON.stringify({ 'span.kind': 'client', ...attrs }),
      );
    const path = '/api/observability/dependencies?project=shop';
    const result = await t.json<{
      edges: {
        callee: string | null;
        calls: number;
        meanMs: number;
        failed: number;
        evidence: string;
      }[];
    }>('GET', path, { key: READ });
    assert.equal(result.edges.length, 6);
    assert.equal(result.edges.find((e) => e.callee === 'redis')?.evidence, 'database');
    assert.equal(result.edges.find((e) => e.callee === 'api.test')?.evidence, 'host');
    assert.doesNotMatch(JSON.stringify(result.edges), /unsafe/);
    assert.deepEqual(
      result.edges.find((e) => e.callee === 'payments'),
      {
        caller: 'checkout',
        callee: 'payments',
        calls: 1,
        failed: 1,
        meanMs: 10,
        evidence: 'server',
        traceId: TRACE,
      },
    );
    assert.equal(result.edges.find((e) => e.callee === 'inventory')?.evidence, 'peer');
    assert.equal(result.edges.find((e) => e.evidence === 'unknown')?.callee, null);
    assert.equal((await t.call('GET', path + '&from=-2d')).status, 400);
    assert.equal((await t.call('GET', path, { key: null })).status, 401);
    const rpc = await t.json<{ result: { structuredContent: unknown } }>('POST', '/mcp', {
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'service_map', arguments: { project: 'shop' } },
      },
    });
    assert.deepEqual((rpc.result.structuredContent as typeof result).edges, result.edges);
  });
  it('joins an exception, session and replay in both directions without returning payloads', async () => {
    const t = await setup();
    for (const project of ['shop', 'api'])
      await t.json('POST', '/api/import', {
        body: {
          project,
          events: [
            wire('$exception', {
              props: { message: 'private failure', $trace_id: TRACE, $release: '1.2.3' },
            }),
            wire('next_screen', { props: { $trace_id: 'bad', private: 'hidden' } }),
          ],
        },
      });
    const path = '/api/observability/events?project=shop';
    const byTrace = path + '&trace_id=' + TRACE.toUpperCase();
    const read = async (url: string) =>
      (
        await t.json<{
          events: {
            issue: string | null;
            replay: string | null;
            traceId: string | null;
            session: string;
            release: string;
          }[];
        }>('GET', url, { key: READ })
      ).events;
    const first = await read(byTrace);
    assert.equal(first.length, 1);
    assert.ok(first[0]?.issue);
    assert.equal(first[0]?.release, '1.2.3');
    assert.equal(first[0]?.session, 'session-1');
    assert.equal(first[0]?.replay, null);
    t.db.sqlite
      .prepare(
        "INSERT INTO replays(project,session_id,distinct_id,started_at,ended_at) VALUES ('shop','session-1','device-1',?,?)",
      )
      .run(NOW - 15000, NOW);
    const session = await read(path + '&session_id=session-1');
    assert.equal(session.length, 2);
    assert.ok(session.every((e) => e.replay?.includes('replays/session-1')));
    assert.equal(session.filter((e) => e.traceId === TRACE).length, 1);
    assert.doesNotMatch(JSON.stringify(session), /private|hidden|device-1|bad/);
    assert.deepEqual(await read(path + '&session_id=%27'), []);
    for (const url of [
      path,
      byTrace + '&session_id=x',
      path + '&trace_id=bad',
      byTrace + '&from=-32d',
    ])
      assert.equal((await t.call('GET', url)).status, 400);
    const rpc = await t.json<{ result: { structuredContent: { events: unknown[] } } }>(
      'POST',
      '/mcp',
      {
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'telemetry_events',
            arguments: { project: 'shop', session_id: 'session-1' },
          },
        },
      },
    );
    assert.deepEqual(rpc.result.structuredContent.events, session);
  });
});
