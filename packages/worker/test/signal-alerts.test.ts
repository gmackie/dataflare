import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { runMaintenance } from '../src/cron.ts';
import { clearDestinationCache, configureDeliveries } from '../src/destinations.ts';
import { D1Store } from '../src/stores/d1.ts';
import { bucketOf } from '../src/stores/telemetry-d1.ts';
import type { CheckContext, Reading } from '../src/worker-alerts.ts';
import { READ, testApp } from './harness.ts';

const end = bucketOf(Date.now());
const minute = 60_000;
const last = end - 5 * minute;
const scope = { project: 'shop' };
const path = '/api/worker-alerts';
const common = {
  ...scope,
  name: 'Checkout health',
  channels: {},
  shadow: true,
  windowMinutes: 60,
  threshold: 2,
  service: 'checkout',
};
const availability = {
  metric: 'slo_burn',
  slo: { target: 0.99, shortMinutes: 5 },
  endpoint: 'POST /order',
};
const latency = { ...availability, slo: { ...availability.slo, latencyMs: 500 } };
const logs = {
  metric: 'log_rate',
  log: { minSeverity: 'error' },
  threshold: 0.1,
  windowMinutes: 5,
};
const value = { metric: 'metric_value', series: { name: 'queue.depth' }, threshold: 4 };
type Rule = Record<string, unknown>;
type Check = {
  state: string;
  notified: string | null;
  errors: string[];
  context: CheckContext;
  links: { logs: string; traces: string; metrics?: string };
  reading: Reading;
};
async function setup() {
  const t = testApp();
  for (const id of ['shop', 'other']) await t.json('POST', '/api/projects', { body: { id } });
  const db = t.db.sqlite;
  const save = async (rule: Rule) =>
    (await t.json<{ id: string }>('POST', path, { body: { ...common, ...rule } })).id;
  const check = (id: string) => t.json<Check>('POST', path + '/' + id + '/check', { body: scope });
  const get = (id: string) =>
    t.json<{ startedAt: number | null; history: Check[]; state: string }>(
      'GET',
      path + '/' + id + '?project=shop',
      { key: READ },
    );
  function requests(
    bucket: number,
    n: number,
    errors: number,
    slow: number,
    project = 'shop',
    endpoint = 'POST /order',
  ) {
    db.prepare(
      "INSERT INTO span_metrics (project,service,name,bucket,count,errors,h6,h7) VALUES (?,'checkout',?,?,?,?,?,?)",
    ).run(project, endpoint, bucket, n, errors, n - slow, slow);
  }
  async function gauge(n: number, minutes: number, region = 'east', extra = {}) {
    const dataPoints = [
      {
        asDouble: n,
        timeUnixNano: String(BigInt(end - minutes * minute) * 1000000n),
        attributes: [{ key: 'region', value: { stringValue: region } }],
      },
    ];
    const metrics = [{ name: 'queue.depth', gauge: { dataPoints }, ...extra }];
    const body = {
      resourceMetrics: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout' } }] },
          scopeMetrics: [{ metrics }],
        },
      ],
    };
    const res = await t.call('POST', '/otlp/v1/metrics', {
      body,
      headers: { 'Content-Type': 'application/json', 'X-Dataflare-Project': 'shop' },
    });
    assert.equal(res.status, 200);
  }
  return { t, db, save, check, get, requests, gauge };
}
afterEach(() => configureDeliveries({ fetch: (input, init) => fetch(input, init) }));

test('burn requires both windows, isolates endpoint and project, and uses inclusive latency bounds', async () => {
  const { requests, save, check, db, get } = await setup();
  const id = await save(availability);
  const slow = await save(latency);
  requests(last, 100, 10, 5);
  requests(end - 30 * minute, 900, 0, 45);
  requests(end - 70 * minute, 2000, 2000, 2000);
  requests(end, 1000, 1000, 1000);
  requests(last, 400, 400, 400, 'other');
  requests(last, 400, 400, 400, 'shop', 'GET /');
  const first = await check(id);
  assert.equal(first.state, 'ok');
  assert.equal(first.context.burn!.short.bad, 10);
  assert.equal(first.context.burn!.long.bad, 10);
  assert.equal(first.context.burn!.long.requests, 1000);
  assert.equal(first.context.burn!.short.from, last);
  assert.equal(first.context.burn!.long.to, end);
  assert.equal(new URL(first.links.traces).hash.includes('endpoint=POST+%2Forder'), true);
  const l = await check(slow);
  assert.equal(l.state, 'firing');
  assert.equal(l.context.burn!.long.bad, 50);
  assert.equal(l.context.transition, 'firing');
  assert.equal(l.notified, null);
  db.prepare('UPDATE span_metrics SET errors=90 WHERE bucket=?').run(end - 30 * minute);
  assert.equal((await check(id)).state, 'firing');
  const started = (await get(id)).startedAt;
  db.prepare('UPDATE span_metrics SET count=2,errors=1 WHERE bucket=?').run(last);
  const sparse = await check(id);
  assert.equal(sparse.state, 'firing');
  assert.equal(sparse.reading.value, null);
  assert.match(sparse.errors[0]!, /Insufficient/);
  assert.equal((await get(id)).startedAt, started);
  db.prepare('UPDATE span_metrics SET count=100,errors=0 WHERE bucket=?').run(last);
  const recovery = await check(id);
  assert.equal(recovery.context.transition, 'resolved');
  assert.equal(recovery.state, 'ok');
  assert.equal((await get(id)).history.length, 4);
});

test('a burn equal to the threshold stays healthy and history pages from the newest check', async () => {
  const { save, check, requests, t, db } = await setup();
  const id = await save({ ...availability, slo: { shortMinutes: 5, target: 0.98 }, threshold: 1 });
  requests(last, 100, 2, 0);
  assert.equal((await check(id)).state, 'ok');
  db.exec('UPDATE span_metrics SET errors=3');
  assert.equal((await check(id)).state, 'firing');
  const page = async (offset: number) =>
    await t.json<{ hasMore: boolean; history: { value: number }[] }>(
      'GET',
      path + '/' + id + '?project=shop&limit=1&offset=' + offset,
    );
  assert.equal((await page(0)).hasMore, true);
  assert.equal((await page(0)).history[0]?.value, 1.5);
  assert.equal((await page(1)).hasMore, false);
  assert.equal((await page(1)).history[0]?.value, 1);
});

test('severity rates include all severities at or above the floor and use full case-insensitive literal search', async () => {
  const { save, db, t, get, check } = await setup();
  const id = await save(logs);
  const insert = db.prepare('INSERT INTO log_metrics VALUES(?,?,?,?,?)');
  for (const [service, severity, count] of [
    ['checkout', 'warn', 99],
    ['checkout', 'error', 1],
    ['checkout', 'fatal', 2],
    ['other', 'fatal', 88],
  ] as const)
    insert.run('shop', last, service, severity, count);
  insert.run('shop', end, 'checkout', 'error', 50);
  assert.equal((await check(id)).reading.value, 0.6);
  const text = "can't %_";
  const pattern = await save({ ...logs, log: { minSeverity: 'warn', contains: text } });
  const add = db.prepare(
    "INSERT INTO logs(project,service,ts_ms,observed_ms,severity,severity_number,body) VALUES('shop','checkout',?,?, 'error',17,?)",
  );
  for (let i = 0; i < 125; i++) add.run(last + i, last, "CAN'T %_ pay");
  add.run(last, last, "can't skip");
  const matched = await check(pattern);
  assert.equal(matched.reading.value, 25);
  assert.equal(new URLSearchParams(matched.links.logs.split('?')[1]).get('q'), text);
  await t.json('PUT', path + '/' + pattern, { body: { ...common, ...logs } });
  const { history } = await get(pattern);
  assert.equal(history[0]!.context.spec.log?.contains, text);
  assert.equal(history[0]!.links.logs, matched.links.logs);
  const rpc = await t.json<{ result: { structuredContent: { history: unknown[] } } }>(
    'POST',
    '/mcp',
    {
      key: READ,
      body: {
        jsonrpc: '2.0',
        method: 'tools/call',
        id: 1,
        params: { name: 'get_worker_alert', arguments: { ...scope, id: pattern } },
      },
    },
  );
  assert.deepEqual(rpc.result.structuredContent.history, history);
  assert.equal((await t.call('GET', path + '/' + pattern + '?project=other')).status, 404);
});

test('metric thresholds use weighted means, fail on ambiguous selectors and distinguish zero from missing', async () => {
  const { save, gauge, check, db } = await setup();
  const mean = await save({
    ...value,
    series: { name: 'queue.depth', aggregate: 'mean', label: 'region', value: 'east' },
  });
  const samples = await save({ ...value, metric: 'metric_samples', op: 'below', threshold: 1 });
  assert.equal((await check(samples)).state, 'firing');
  assert.equal((await check(mean)).state, 'errored');
  await gauge(0, 9);
  assert.equal((await check(samples)).context.transition, 'resolved');
  assert.equal((await check(mean)).reading.value, 0);
  await gauge(6, 4);
  await gauge(12, 3);
  await gauge(500, -1);
  const weighted = await check(mean);
  assert.equal(weighted.reading.value, 6);
  assert.equal(weighted.state, 'firing');
  assert.match(weighted.links.metrics!, /name=queue.depth&label=region&value=east/);
  const latest = await save(value);
  assert.equal((await check(latest)).reading.value, 12);
  assert.equal(
    (await check(await save({ ...value, series: { name: 'queue.depth', aggregate: 'sum' } })))
      .reading.value,
    18,
  );
  await gauge(3, 2, 'west');
  assert.match((await check(latest)).errors[0]!, /Multiple metric series/);
  assert.equal((await check(mean)).reading.value, 6);
  db.exec("UPDATE metric_rollups SET series=json_set(series,'$.temporality','cumulative')");
  assert.match((await check(mean)).errors[0]!, /cumulative/);
});

test('cron fires, refreshes then resolves with stable Alertmanager identity and linked evidence', async () => {
  const { save, db, t, get } = await setup();
  clearDestinationCache();
  const notices: {
    labels: { dataflare_alert: string };
    generatorURL: string;
    startsAt: string;
    endsAt: string;
  }[] = [];
  configureDeliveries({
    fetch: async (input, init) => {
      assert.equal(String(input), 'https://am.example/api/v2/alerts');
      notices.push(JSON.parse(String(init?.body))[0]);
      return new Response('{}', { status: 202 });
    },
  });
  const dest = await t.json<{ destination: { id: string } }>('POST', '/api/destinations', {
    body: { ...scope, template: 'alertmanager', inputs: { url: 'https://am.example' } },
  });
  const id = await save({
    ...logs,
    windowMinutes: 15,
    shadow: false,
    channels: { destinations: [dest.destination.id] },
  });
  const now = Date.now() + 500;
  db.prepare("INSERT INTO log_metrics VALUES('shop',?,'checkout','error',10)").run(last);
  for (const step of [0, 5, 10]) {
    if (step === 10) db.exec('DELETE FROM log_metrics');
    await runMaintenance(t.env, new D1Store(t.db), now + step * minute, { hourly: false });
  }
  assert.equal(notices.length, 3);
  assert.ok(
    notices.every(
      (n) =>
        n.labels.dataflare_alert === 'shop:worker:' + id && n.startsAt === notices[0]!.startsAt,
    ),
  );
  assert.match(notices[0]!.generatorURL, /logs\?project=shop&from=/);
  assert.equal((await get(id)).state, 'ok');
});

test('signal input errors are actionable and shadow mode forbids delivery', async () => {
  const { t, save, check } = await setup();
  for (const rule of [
    { metric: 'slo_burn' },
    { ...availability, slo: { target: 1, shortMinutes: 5 } },
    { ...availability, windowMinutes: 5 },
    { ...availability, op: 'below' },
    { ...latency, slo: { ...latency.slo, latencyMs: 321 } },
    { ...value, windowMinutes: 6 },
    { ...value, metric: 'metric_samples', series: { name: 'q', aggregate: 'sum' } },
    { ...value, source: 'cloudflare' },
    { ...logs, threshold: -1 },
    { ...value, endpoint: 'checkout' },
    { ...value, series: { name: 'foo', label: 'version' } },
    { ...logs, log: { minSeverity: 'trace', contains: 'lost' } },
    { ...logs, channels: { emails: ['example@example.com'] } },
    { metric: 'errors' },
    { metric: 'requests', service: undefined, threshold: -1 },
  ]) {
    const res = await t.call('POST', path, { body: { ...common, ...rule } });
    assert.equal(res.status, 400, JSON.stringify(rule));
  }
  const id = await save({ ...value, threshold: -1 });
  assert.equal(
    (await t.call('POST', path + '/' + id + '/check', { key: READ, body: scope })).status,
    403,
  );
  assert.equal((await check(id)).state, 'errored');
});
