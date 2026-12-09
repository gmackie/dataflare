import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HISTOGRAM_BOUNDS,
  histogramBucket,
  histogramQuantile,
  type ObservabilityResult,
  type TraceResult,
} from '@dataflare/core/observability';
import { endpointName, sampled } from '../src/stores/telemetry-d1.ts';
import { testApp } from './harness.ts';

const NOW = Date.now();
const hex = (n: number, length: number) => n.toString(16).padStart(length, '0');
const ns = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);

interface TestSpan {
  trace: number;
  span: number;
  parent?: number;
  ms: number;
  name?: string;
  error?: boolean;
  exception?: boolean;
  kind?: number;
}

/** A collector-style export: several services in one request. */
function batch(resources: { service: string; project?: string; spans: TestSpan[] }[]) {
  return {
    resourceSpans: resources.map((r) => ({
      resource: {
        attributes: [
          { key: 'service.name', value: { stringValue: r.service } },
          ...(r.project ? [{ key: 'dataflare.project', value: { stringValue: r.project } }] : []),
        ],
      },
      scopeSpans: [
        {
          scope: { name: '@effect/opentelemetry' },
          spans: r.spans.map((s) => ({
            traceId: hex(s.trace, 32),
            spanId: hex(s.span, 16),
            ...(s.parent && { parentSpanId: hex(s.parent, 16) }),
            name: s.name ?? 'OrdersApi.list',
            kind: s.kind ?? (s.parent ? 1 : 2),
            startTimeUnixNano: ns(NOW - 60_000),
            endTimeUnixNano: ns(NOW - 60_000 + s.ms),
            status: s.error ? { code: 2, message: 'Fail: OrderNotFound' } : { code: 0 },
            ...(s.exception && {
              events: [
                {
                  name: 'exception',
                  timeUnixNano: ns(NOW - 60_000),
                  attributes: [
                    { key: 'exception.type', value: { stringValue: 'OrderNotFound' } },
                    { key: 'exception.message', value: { stringValue: 'No order 42' } },
                    {
                      key: 'exception.stacktrace',
                      value: {
                        stringValue: `OrderNotFound: No order 42\n${'    at x\n'.repeat(1000)}`,
                      },
                    },
                  ],
                },
              ],
            }),
          })),
        },
      ],
    })),
  };
}

async function setup(env: Record<string, string> = {}) {
  const t = testApp(env);
  for (const id of ['shop', 'blog', 'forgegraph'])
    await t.json('POST', '/api/projects', { body: { id } });
  await t.json('PATCH', '/api/settings?project=forgegraph', {
    body: { services: ['forgegraf'] },
  });
  const send = async (body: unknown) => {
    const res = await t.call('POST', '/otlp/v1/traces', {
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(res.status, 200, await res.clone().text());
    return ((await res.json()) as { partialSuccess: { rejectedSpans?: number } }).partialSuccess;
  };
  return { t, send };
}

describe('OTLP ingest from a collector', () => {
  it('routes each service to its project and drops previews and unknown services', async () => {
    const { t, send } = await setup();
    const result = await send(
      batch([
        { service: 'shop-web', spans: [{ trace: 1, span: 1, ms: 40 }] },
        { service: 'blog', spans: [{ trace: 2, span: 2, ms: 40 }] },
        { service: 'forgegraf', spans: [{ trace: 3, span: 3, ms: 40 }] },
        { service: 'anything', project: 'blog', spans: [{ trace: 4, span: 4, ms: 40 }] },
        { service: 'shop-beta', spans: [{ trace: 5, span: 5, ms: 40 }] },
        { service: 'shop-pr-21', spans: [{ trace: 6, span: 6, ms: 40 }] },
        { service: 'linear-clone', spans: [{ trace: 7, span: 7, ms: 40 }] },
      ]),
    );
    assert.equal(result.rejectedSpans, 3);
    const requests = async (project: string) =>
      (await t.json<ObservabilityResult>('GET', `/api/observability?project=${project}`)).requests;
    assert.equal(await requests('shop'), 1);
    assert.equal(await requests('blog'), 2);
    assert.equal(await requests('forgegraph'), 1);
  });

  it('counts every request but stores only failed, slow and sampled traces', async () => {
    const { t, send } = await setup({ GLASS_SPAN_SAMPLE_RATE: '0', GLASS_SPAN_SLOW_MS: '500' });
    await send(
      batch([
        {
          service: 'shop',
          spans: [
            // fast and fine: counted, not stored
            ...Array.from({ length: 8 }, (_, i) => ({ trace: 10 + i, span: 10 + i, ms: 20 })),
            // slow: stored whole
            { trace: 30, span: 30, ms: 800, name: 'OrdersApi.export' },
            { trace: 30, span: 31, parent: 30, ms: 700, name: 'sql.query' },
            // a child failed: the whole trace is stored, the request isn't counted as failed
            { trace: 40, span: 40, ms: 30 },
            { trace: 40, span: 41, parent: 40, ms: 5, name: 'kv.get', error: true },
            // the request failed with an Effect exception
            { trace: 50, span: 50, ms: 12, name: 'OrdersApi.get', error: true, exception: true },
          ],
        },
      ]),
    );
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    assert.equal(r.requests, 11);
    assert.equal(r.errors, 1);
    assert.deepEqual(
      r.app!.endpoints.map((e) => [e.name, e.requests, e.errors]),
      [
        ['OrdersApi.list', 9, 0],
        ['OrdersApi.export', 1, 0],
        ['OrdersApi.get', 1, 1],
      ],
    );
    assert.deepEqual(r.app!.traces.map((x) => x.traceId).sort(), [
      hex(30, 32),
      hex(40, 32),
      hex(50, 32),
    ]);
    assert.equal(t.db.sqlite.prepare('SELECT COUNT(*) AS n FROM spans').get()!.n, 5);

    const failed = await t.json<TraceResult>(
      'GET',
      `/api/observability/traces/${hex(50, 32)}?project=shop`,
    );
    const attrs = failed.spans[0]!.attributes;
    assert.equal(attrs['exception.type'], 'OrderNotFound');
    assert.equal(attrs['exception.message'], 'No order 42');
    assert.equal(attrs['otel.status_message'], 'Fail: OrderNotFound');
    assert.equal(String(attrs['exception.stacktrace']).length, 3000);
    assert.equal(failed.spans[0]!.status, 'error');
  });

  it('adds repeated exports of the same bucket together', async () => {
    const { t, send } = await setup();
    const one = batch([{ service: 'shop', spans: [{ trace: 60, span: 60, ms: 300 }] }]);
    await send(one);
    await send(batch([{ service: 'shop', spans: [{ trace: 61, span: 61, ms: 3 }] }]));
    const rows = t.db.sqlite.prepare('SELECT count, h0, h6 FROM span_metrics').all();
    assert.deepEqual(
      rows.map((r) => ({ ...r })),
      [{ count: 2, h0: 1, h6: 1 }],
    );
  });

  it('accepts gzip, the OTLP default, and refuses other encodings', async () => {
    const { t } = await setup();
    const json = JSON.stringify(
      batch([{ service: 'shop', spans: [{ trace: 70, span: 70, ms: 9 }] }]),
    );
    const gzipped = new Uint8Array(
      await new Response(
        new Blob([json]).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    const post = (body: Uint8Array | string, encoding: string) =>
      t.call('POST', '/otlp/v1/traces', {
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': encoding },
        body,
      });
    assert.equal((await post(gzipped, 'gzip')).status, 200);
    assert.equal(t.db.sqlite.prepare('SELECT SUM(count) AS n FROM span_metrics').get()!.n, 1);
    assert.equal((await post(json, 'zstd')).status, 415);
    assert.equal((await post('not gzip', 'gzip')).status, 400);
  });

  it('folds ids out of endpoint names', () => {
    assert.equal(endpointName('GET /orders/12345'), 'GET /orders/:id');
    assert.equal(endpointName('GET /u/0c7e5f0a-1b2c-4d5e-8f90-a1b2c3d4e5f6/x'), 'GET /u/:id/x');
    assert.equal(endpointName('GET /blob/a1b2c3d4e5f6a7b8'), 'GET /blob/:id');
    assert.equal(endpointName('OrdersApi.v2'), 'OrdersApi.v2');
  });

  it('samples the same traces in every batch', () => {
    assert.equal(sampled('00000000'.padEnd(32, '0'), 0.01), true);
    assert.equal(sampled('ffffffff'.padEnd(32, '0'), 0.99), false);
    assert.equal(sampled('ffffffff'.padEnd(32, '0'), 1), true);
  });

  it('reads quantiles from latency buckets', () => {
    assert.equal(histogramBucket(0), 0);
    assert.equal(histogramBucket(5), 0);
    assert.equal(histogramBucket(6), 1);
    assert.equal(histogramBucket(1e9), HISTOGRAM_BOUNDS.length);
    const counts = new Array<number>(HISTOGRAM_BOUNDS.length + 1).fill(0);
    assert.equal(histogramQuantile(counts, 0.5), null);
    counts[4] = 10; // 10 requests at 50–100 ms
    assert.equal(histogramQuantile(counts, 0.5), 75);
    counts[HISTOGRAM_BOUNDS.length] = 1; // one over 30 s
    assert.equal(histogramQuantile(counts, 1), 30_000);
  });
});
