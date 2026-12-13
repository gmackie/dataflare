import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

// Minimal text/link sink for server-side view tests. The e2e suite drives real form events.
class TestNode {
  children: (TestNode | string)[] = [];
  attrs: Record<string, string> = {};
  classList = { add() {} };
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener() {}
  append(n: TestNode | string) {
    this.children.push(n);
  }
  replaceChildren() {
    this.children = [];
  }
  get text(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.text)).join(' ');
  }
  links(): string[] {
    return [
      this.attrs.href ?? '',
      ...this.children.flatMap((c) => (typeof c === 'string' ? [] : c.links())),
    ].filter(Boolean);
  }
}

test('telemetry navigation preserves project, absolute page boundaries and failure context', async (t) => {
  const location = { hash: '', origin: 'https://local.test' };
  const element = () => new TestNode();
  Object.assign(globalThis, {
    location,
    Node: TestNode,
    document: { querySelector: () => null, createElement: element, createElementNS: element },
  });
  const { currentRoute } = await import('../src/state.ts');
  const { signalAlertsPage } = await import('../src/pages/signal-alerts.ts');
  const { metricsPage } = await import('../src/pages/metrics.ts');
  const { logsPage, tracesPage, servicesPage } = await import('../src/pages/observability.ts');
  const range = { from: '2026-10-10T10:00:00.000Z', to: '2026-10-10T11:00:00.000Z' };
  const traceId = 'bc'.repeat(16);
  let reply: unknown;
  let request: URL;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    request = url;
    return Response.json(reply);
  });
  async function show(path: string, result: unknown) {
    location.hash = '#/' + path;
    reply = result;
    const r = currentRoute();
    const pages: Record<string, typeof metricsPage> = {
      metrics: metricsPage,
      services: servicesPage,
      logs: logsPage,
      'signal-alerts': signalAlertsPage,
    };
    const nodes = (pages[r.page] ?? tracesPage)(r);
    const output = new TestNode();
    for (const node of nodes) output.append(node as unknown as TestNode);
    await setImmediate();
    assert.equal(request.searchParams.get('project'), 'shop');
    return output;
  }
  const { reportingPanel } = await import('../src/pages/coverage.ts');
  const { signals } = await import('@dataflare/core/insights/reporting');
  const quiet = Object.fromEntries(
    signals.map((s) => [s, { count: 0, previous: 0, lastSeen: null }]),
  );
  reply = {
    range: { to: 300000 },
    rollupDays: 1,
    projects: [
      { project: 'shop-staging', signals: quiet, stopped: [], failedRequests: 0 },
      {
        project: 'shop',
        signals: {
          ...quiet,
          web: { count: 0, previous: 5, lastSeen: 1000 },
          ios: { count: 4, previous: 2, withBuild: 3, productionBuild: 1, lastSeen: 1500 },
          requests: { count: 10, previous: 20, lastSeen: 1000 },
        },
        stopped: ['web'],
        failedRequests: 2,
      },
    ],
  };
  const fleet = reportingPanel(null) as unknown as TestNode;
  await setImmediate();
  assert.match(fleet.text, /2 projects .*1 with gaps/);
  assert.match(fleet.text, /Short rollup retention/);
  assert.match(fleet.text, /shop Prior only 4/);
  assert.match(fleet.text, /Staging projects .*shop-staging/);
  assert.ok(fleet.links().includes('#/services?project=shop'));
  const alert = {
    id: 'w1',
    name: 'Checkout',
    watches: 'availability',
    spec: { metric: 'slo_burn', shadow: true },
    state: 'firing',
    enabled: false,
    lastCheckedAt: 2000,
    lastValue: 3,
    error: 'Delivery failed',
  };
  assert.match((await show('signal-alerts?project=shop', { alerts: [] })).text, /No signal alerts/);
  const index = await show('signal-alerts?project=shop', { alerts: [alert] });
  assert.match(index.text, /firing .*Shadow .*Disabled/);
  assert.ok(index.links().includes('#/signal-alerts/w1?project=shop'));
  const burn = { from: 0, to: 300000, bad: 3, requests: 100, rate: 3 };
  const old = {
    at: 1000,
    value: null,
    requests: null,
    error: 'No data',
    fired: false,
    context: null,
    links: null,
  };
  const latest = {
    ...old,
    at: 2000,
    fired: true,
    value: 3,
    requests: 100,
    error: null,
    context: {
      spec: alert.spec,
      from: 0,
      to: 300000,
      burn: { short: burn, long: { ...burn, rate: null } },
    },
    links: { logs: '#/logs?project=shop&from=0&to=300000' },
  };
  const history = await show('signal-alerts/w1?project=shop&offset=50', {
    ...alert,
    history: [old, latest],
    hasMore: true,
  });
  assert.match(history.text, /Firing .*3× .*3 .*100 .*bad .*Insufficient traffic/s);
  assert.match(history.text, /Errored .*No data .*Window unavailable/);
  assert.ok(history.links().includes(latest.links.logs));
  assert.ok(history.links().includes('#/signal-alerts/w1?project=shop&offset=100'));
  assert.match(
    (await show('signal-alerts/w1?project=shop', { ...alert, history: [] })).text,
    /No checks/,
  );
  const sample = { traceId, start: 1000, durationMs: 456, errors: 1, name: 'charge', spans: 1 };
  const health = { requests: 60, errors: 1, errorRate: 1 / 60, latency: { median: 10, p99: null } };
  const view = await show('services?project=shop', {
    range,
    hosts: ['shop.test'],
    ...health,
    source: 'otlp',
    service: 'payments',
    traces: [sample],
    app: {
      byService: [{ ...health, service: 'payments' }],
      endpoints: [{ ...health, service: 'payments', name: 'charge' }],
    },
  });
  assert.match(view.text, /shop.test/);
  assert.ok(view.links().includes('#/traces?project=shop&service=payments'));
  assert.ok(view.links().includes('#/traces/' + traceId + '?project=shop'));
  const metrics = await show('metrics?project=shop&name=latency&from=-1h', {
    source: 'rollups',
    summary: 'one series',
    truncated: true,
    points: [
      {
        bucket: 1000,
        service: 'pay',
        name: 'latency',
        kind: 'histogram',
        temporality: 'delta',
        unit: 'ms',
        labels: { route: '/checkout' },
        stream: 'abc',
        observations: 3,
        total: 42,
        mean: 14,
        bounds: [20],
        counts: [2, 1],
      },
    ],
  });
  assert.match(metrics.text, /route=\/checkout/);
  assert.match(metrics.text, /latest 500/);
  assert.match(metrics.text, /Upper bound/);
  const workers = await show('metrics?project=shop&source=workers', {
    source: 'workers',
    service: 'shop',
    summary: 'site',
    points: [{ bucket: 1000, cpuP50Us: 1, wallP50Us: 5, requests: 2, subrequests: 1 }],
  });
  assert.match(workers.text, /Subrequests/);
  assert.match(
    (await show('metrics?project=shop', { source: 'rollups', summary: '', points: [] })).text,
    /No measurements/,
  );
  const map = await show('services/map?project=shop&from=-1h', {
    store: 'lake',
    truncated: true,
    edges: [
      {
        caller: 'pay',
        callee: 'worker',
        evidence: 'server',
        calls: 2,
        failed: 1,
        meanMs: 1.345,
        traceId,
      },
      { caller: 'pay', callee: null, evidence: 'unknown', calls: 1, failed: 0, meanMs: 2, traceId },
    ],
  });
  assert.match(map.text, /Server span/);
  assert.match(map.text, /Unknown/);
  assert.ok(map.links().some((l) => l.includes(traceId)));
  assert.match(
    (await show('services/map?project=shop', { edges: [], store: 'd1' })).text,
    /No client spans/,
  );
  const item = {
    time: 1700000000000,
    session: 's1',
    traceId,
    release: '1',
    event: '$exception',
    issue: 'i1',
    replay: 'https://local.test/app#/replays/s1',
  };
  const links = await show('traces/events?project=shop&trace_id=' + traceId, {
    events: [item],
    summary: 'Linked.',
    truncated: true,
  });
  assert.ok(links.links().includes('#/replays/s1'));
  assert.ok(links.links().includes('#/errors/i1?project=shop'));
  assert.ok(links.links().some((l) => l.includes('session_id=s1')));
  assert.match(
    (
      await show('traces/events?project=shop&session_id=s1', {
        events: [{ time: item.time, session: 's1', event: 'done' }],
        summary: 'One.',
      })
    ).text,
    /done/,
  );
  assert.match(
    (await show('traces/events?project=shop&session_id=x', { events: [], summary: '' })).text,
    /No matching events/,
  );
  const traces = await show('traces?project=shop&status=error&offset=50', {
    range,
    kind: 'traces',
    store: 'lake',
    sql: ['SELECT 1'],
    truncated: true,
    traces: [{ ...sample, example: 'charge', longestMs: 456, matches: 1 }],
  });
  assert.match(traces.text, /456 ms/);
  assert.match(traces.text, /Newer Older/);
  const older = new URLSearchParams(traces.links().at(-1)!.split('?')[1]);
  assert.deepEqual(Object.fromEntries(older), {
    project: 'shop',
    status: 'error',
    offset: '100',
    ...range,
  });
  const detail = await show('traces/' + traceId + '?project=shop', {
    ...sample,
    store: 'd1',
    spans: [
      {
        ...sample,
        depth: 0,
        service: 'payments',
        status: 'error',
        attributes: { 'exception.message': 'failed' },
      },
    ],
  });
  assert.match(detail.text, /failed/);
  assert.ok(detail.links().includes('#/logs?project=shop&trace_id=' + traceId));
  const logs = await show('logs?project=shop&severity=error', {
    kind: 'logs',
    range,
    logs: [
      {
        ts: 100000,
        traceId,
        service: 'payments',
        body: '<test>',
        severity: 'error',
        severityNumber: 17,
      },
    ],
  });
  assert.match(logs.text, /<test>/);
  assert.ok(logs.links().includes('#/logs?project=shop&service=payments&from=40000&to=160001'));
  assert.match(
    (await show('logs?project=shop', { kind: 'logs', logs: [] })).text,
    /No matching logs/,
  );
  assert.match(
    (await show('traces?project=shop', { kind: 'traces', traces: [] })).text,
    /No matching traces/,
  );
});
