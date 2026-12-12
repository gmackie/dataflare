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
    const nodes =
      r.page === 'services' ? servicesPage() : r.page === 'logs' ? logsPage(r) : tracesPage(r);
    const output = new TestNode();
    for (const node of nodes) output.append(node as unknown as TestNode);
    await setImmediate();
    assert.equal(request.searchParams.get('project'), 'shop');
    return output;
  }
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
