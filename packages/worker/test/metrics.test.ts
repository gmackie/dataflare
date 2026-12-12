import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CloudflareTelemetry } from '../src/observability/cloudflare.ts';
import { expireTelemetry } from '../src/observability/retention.ts';
import { bucketOf } from '../src/stores/telemetry-d1.ts';
import { ArrayStream, READ, testApp } from './harness.ts';

const base = bucketOf(Date.now()) - 300000;
const ns = (ms: number) => String(BigInt(ms) * 1000000n);
const attr = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const p = (x: number, offset = 0) => ({
  asInt: String(x),
  timeUnixNano: ns(base + offset),
  attributes: [attr('http.route', '/pay')],
});
const headers = { 'Content-Type': 'application/json' };
const path = '/otlp/v1/metrics';
const url = '/api/observability/metrics?project=shop';
const payload = (metrics: unknown[], service = 'shop-api') => ({
  resourceMetrics: [
    { resource: { attributes: [attr('service.name', service)] }, scopeMetrics: [{ metrics }] },
  ],
});
const gauge = (...dataPoints: unknown[]) => ({ name: 'depth', gauge: { dataPoints } });
const hist = (aggregationTemporality: number, ...dataPoints: unknown[]) => ({
  name: 'latency',
  histogram: { aggregationTemporality, dataPoints },
});
const sum = (aggregationTemporality: number, ...dataPoints: unknown[]) => ({
  name: 'requests',
  sum: { aggregationTemporality, isMonotonic: true, dataPoints },
});
const h = {
  timeUnixNano: ns(base),
  count: '3',
  sum: 30,
  explicitBounds: [5, 15],
  bucketCounts: [1, 1, 1],
};
type Points = { points: Record<string, unknown>[] };
async function setup(env = {}) {
  const t = testApp({ GLASS_SERVER_KEY: 'server', ...env });
  for (const id of ['shop', 'blog'])
    await t.json('POST', '/api/projects', {
      body: { id, allowed_origins: ['https://' + id + '.test'] },
    });
  async function post(metrics: unknown[], service?: string) {
    const r = await t.call('POST', path, {
      body: payload(metrics, service),
      headers,
      key: 'server',
    });
    assert.equal(r.status, 200, await r.clone().text());
    return (
      (await r.json()) as { partialSuccess: { rejectedDataPoints?: string; errorMessage?: string } }
    ).partialSuccess;
  }
  const get = async (s = '') => (await t.json<Points>('GET', url + s, { key: READ })).points;
  return { t, post, get };
}

test('rolls up gauges, delta sums and histograms and isolates project, scope and labels', async () => {
  const { t, post, get } = await setup();
  assert.deepEqual(
    await post([
      gauge({ ...p(5, 3), asInt: undefined, asDouble: 5.5 }, p(2)),
      sum(1, p(3), p(4, 1)),
      hist(1, h, { ...h, timeUnixNano: ns(base + 5) }),
    ]),
    {},
  );
  const points = await get('&label=http.route&value=%2Fpay&service=shop-api');
  assert.equal(points.length, 2);
  assert.equal(points[0]!.mean, 3.75);
  assert.equal(points[0]!.last, 5.5);
  assert.equal(points[1]!.total, 7);
  assert.equal(points[1]!.mean, null);
  assert.equal((await get('&label=http.route&value=wrong')).length, 0);
  const dist = (await get('&name=latency'))[0]!;
  assert.deepEqual(dist.counts, [2, 2, 2]);
  assert.equal(dist.mean, 10);
  assert.equal(dist.observations, 6);
  assert.equal((await t.json<Points>('GET', url.replace('shop', 'blog'))).points.length, 0);
  const rpc = await t.json<{ result: { structuredContent: Points } }>('POST', '/mcp', {
    key: READ,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'query_metrics', arguments: { project: 'shop', name: 'latency' } },
    },
  });
  assert.deepEqual(rpc.result.structuredContent.points, [dist]);
  await expireTelemetry(t.env, base + 3 * 86400000);
  assert.deepEqual(await get(), []);
});

test('retries do not add gauge, histogram or delta observations twice', async () => {
  const { post, get } = await setup();
  const batch = [gauge(p(4)), sum(1, p(7)), hist(1, h)];
  assert.deepEqual(await post(batch), {});
  assert.equal((await post(batch)).rejectedDataPoints, '3');
  assert.deepEqual(
    (await get()).map((row) => [row.total, row.samples]),
    [
      [4, 1],
      [30, 1],
      [7, 1],
    ],
  );
  const over = await post([gauge(...Array.from({ length: 300 }, (_, i) => p(i, i + 1)))]);
  assert.equal(over.rejectedDataPoints, '1');
  assert.equal((await get('&name=depth'))[0]!.samples, 300);
});

test('uses latest cumulative snapshot including resets and never adds old snapshots', async () => {
  const { post, get } = await setup();
  const reset = { ...p(1, 20), startTimeUnixNano: ns(base + 10) };
  assert.deepEqual(
    await post([sum(2, p(99), reset), hist(2, h, { ...h, timeUnixNano: ns(base + 8), sum: 12 })]),
    {},
  );
  assert.equal((await post([sum(2, p(102, 3), reset)])).rejectedDataPoints, '2');
  const [dist, counter] = await get();
  assert.equal(counter!.total, 1);
  assert.equal(counter!.startTimeUnixNano, reset.startTimeUnixNano);
  assert.equal(dist!.total, 12);
  assert.deepEqual(dist!.counts, [1, 1, 1]);
});

test('rejects malformed metrics, unsafe integers and unsupported types with useful counts', async () => {
  const { post, t, get } = await setup();
  assert.equal((await post([gauge(p(1))], 'unknown')).rejectedDataPoints, '1');
  const wide = payload([gauge(p(2))]);
  wide.resourceMetrics[0]!.resource.attributes.push(
    ...Array.from({ length: 5 }, (_, i) => attr('size' + i, 'z'.repeat(500))),
  );
  assert.equal((await t.call('POST', path, { body: wide, headers })).status, 413);
  const bad = await post([
    gauge(
      {},
      p(2, 9999999),
      { ...p(3), asInt: '9007199254740992' },
      { ...p(1), asDouble: 3 },
      { ...p(1), flags: 1 },
    ),
    sum(0, p(3)),
    hist(1, { ...h, explicitBounds: [2, 1] }, { ...h, count: 10 }),
    { name: 'unsupported', summary: { dataPoints: [h] } },
    gauge(p(7)),
  ]);
  assert.equal(bad.rejectedDataPoints, '9');
  assert.equal((await get())[0]!.last, 7);
  for (const key of [null, READ])
    assert.equal((await t.call('POST', path, { headers, key })).status, key ? 403 : 401);
  assert.equal(
    (await t.call('POST', path, { headers, body: payload([{ name: 'bad' }]) })).status,
    400,
  );
  assert.equal(
    (await t.call('POST', path, { headers, body: payload([gauge(...Array(501).fill(p(1)))]) }))
      .status,
    413,
  );
  assert.equal(
    (await t.call('POST', path, { headers, body: payload([gauge(p(1))], 'x'.repeat(501)) })).status,
    400,
  );
  assert.equal((await t.call('GET', url + '&label=x')).status, 400);
  assert.equal((await t.call('GET', url + '&from=-2d')).status, 400);
  assert.equal((await t.call('GET', url + '&source=lake')).status, 409);
  assert.equal((await t.call('GET', url + '&source=workers')).status, 409);
});

test('bounds hot cardinality but keeps rejected rollups in the lake and fails before counting on stream errors', async () => {
  const lake = new ArrayStream();
  const { post, get, t } = await setup({ METRIC_POINTS_STREAM: lake });
  const result = await post(
    Array.from({ length: 101 }, (_, i) => ({ ...gauge(p(i)), name: 'depth' + i })),
  );
  assert.equal(result.rejectedDataPoints, '0');
  assert.match(result.errorMessage!, /1 recent/);
  assert.equal((await get()).length, 100);
  await post([{ ...gauge(p(2, 3)), name: 'depth0' }]);
  assert.equal((await get('&name=depth0'))[0]!.samples, 2);
  await post([gauge(p(4, -3 * 86400000))]);
  assert.equal(lake.records.length, 103);
  assert.equal(JSON.parse((lake.records[0] as { point: string }).point).asInt, '0');
  lake.send = async () => {
    throw new Error('offline');
  };
  assert.equal(
    (await t.call('POST', path, { headers, body: payload([gauge(p(2))], 'blog') })).status,
    503,
  );
  assert.deepEqual((await t.json<Points>('GET', url.replace('shop', 'blog'))).points, []);
});

test('Workers series use the resolved domain, bounded GraphQL variables and explicit units', async (ctx) => {
  const { t } = await setup({ CF_OBSERVABILITY_TOKEN: 'token', CF_ACCOUNT_ID: 'acct' });
  const cf = CloudflareTelemetry.fromEnv(t.env)!;
  let failed = false;
  ctx.mock.method(globalThis, 'fetch', async (_u: string, init: RequestInit) => {
    if (!init.body)
      return Response.json({
        success: true,
        result: [{ hostname: 'shop.test', service: 'example' }],
      });
    assert.equal(JSON.parse(String(init.body)).variables.service, 'example');
    return Response.json(
      failed
        ? { errors: [{}] }
        : {
            data: {
              viewer: {
                accounts: [
                  {
                    workersInvocationsAdaptive: [
                      {
                        dimensions: { datetimeMinute: new Date(base).toISOString() },
                        quantiles: { cpuTimeP50: 12, wallTimeP50: 1000 },
                        sum: { requests: 3, subrequests: 5 },
                      },
                    ],
                  },
                ],
              },
            },
          },
    );
  });
  const worker = await cf.findWorker(['shop.test']);
  assert.ok(worker);
  assert.deepEqual(await cf.performance(worker, base, base + 60000), [
    { bucket: base, cpuP50Us: 12, wallP50Us: 1000, requests: 3, subrequests: 5 },
  ]);
  const live = await t.json<Points>('GET', url + '&source=workers');
  assert.equal(live.points[0]!.subrequests, 5);
  failed = true;
  await assert.rejects(cf.performance(worker, base, base + 60000), /analytics unavailable/);
});
