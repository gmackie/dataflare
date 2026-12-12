/**
 * Spans and logs at full fidelity: OTLP parsing, ingest into both telemetry stores (D1 alone,
 * and the lake with D1 next to it), and reading logs back. The lake's reads run on DataFusion
 * in lake-conformance.test.ts.
 */
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import { LAKE_TABLES, TELEMETRY_TABLES, type TelemetryTable } from '@dataflare/core/lake';
import type { ObservabilityResult, TraceResult } from '@dataflare/core/observability';
import {
  DROPPED_KEY,
  type LogsResult,
  TELEMETRY_CAPS,
  TRACE_EDGE_MS,
  TRACE_SEARCH_DAYS,
} from '@dataflare/core/telemetry';
import { runMaintenance } from '../src/cron.ts';
import type { PipelineStream } from '../src/env.ts';
import { clearCloudflareCache } from '../src/observability/cloudflare.ts';
import { parseOtlp, parseOtlpLogs } from '../src/observability/otlp-parse.ts';
import { D1Store } from '../src/stores/d1.ts';
import { LakeStore } from '../src/stores/lake.ts';
import { telemetryStores } from '../src/stores/telemetry.ts';
import { spanRow } from '../src/stores/telemetry-lake.ts';
import { ArrayStream, READ, type TestApp, testApp } from './harness.ts';

const NOW = Date.now();
const DAY = 86_400_000;
const hex = (n: number, length: number) => n.toString(16).padStart(length, '0');
const ns = (ms: number) => String(BigInt(Math.round(ms)) * 1_000_000n);
const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

interface TestLog {
  body?: unknown;
  text?: string;
  /** Milliseconds before NOW. */
  ago?: number;
  severity?: number | string;
  severityText?: string;
  trace?: number;
  span?: number;
  attributes?: unknown[];
}

function logsBody(resources: { service: string; project?: string; logs: TestLog[] }[]) {
  return {
    resourceLogs: resources.map((r) => ({
      resource: {
        attributes: [
          str('service.name', r.service),
          str('host.name', 'worker-1'),
          ...(r.project ? [str('dataflare.project', r.project)] : []),
        ],
      },
      scopeLogs: [
        {
          scope: { name: 'app' },
          logRecords: r.logs.map((l) => ({
            timeUnixNano: ns(NOW - (l.ago ?? 60_000)),
            observedTimeUnixNano: ns(NOW - (l.ago ?? 60_000) + 5),
            ...(l.severity !== undefined && { severityNumber: l.severity }),
            ...(l.severityText !== undefined && { severityText: l.severityText }),
            body: l.body ?? { stringValue: l.text ?? 'hello' },
            ...(l.trace && { traceId: hex(l.trace, 32) }),
            ...(l.span && { spanId: hex(l.span, 16) }),
            attributes: l.attributes ?? [],
          })),
        },
      ],
    })),
  };
}

interface TestSpan {
  trace: number;
  span: number;
  parent?: number;
  ms: number;
  error?: boolean;
  name?: string;
}

function tracesBody(service: string, spans: TestSpan[]) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [str('service.name', service), str('host.name', 'worker-1')] },
        scopeSpans: [
          {
            spans: spans.map((s) => ({
              traceId: hex(s.trace, 32),
              spanId: hex(s.span, 16),
              ...(s.parent && { parentSpanId: hex(s.parent, 16) }),
              name: s.name ?? 'GET /orders',
              kind: s.parent ? 3 : 2,
              startTimeUnixNano: ns(NOW - 60_000),
              endTimeUnixNano: ns(NOW - 60_000 + s.ms),
              status: s.error ? { code: 2, message: 'boom' } : { code: 0 },
            })),
          },
        ],
      },
    ],
  };
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

async function setup(env: Record<string, unknown> = {}) {
  const t = testApp(env);
  for (const id of ['shop', 'blog']) await t.json('POST', '/api/projects', { body: { id } });
  const post = (path: string) => async (body: unknown) => {
    const res = await t.call('POST', path, { headers: JSON_HEADERS, body });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { partialSuccess?: Record<string, unknown> };
  };
  return { t, sendLogs: post('/otlp/v1/logs'), sendTraces: post('/otlp/v1/traces') };
}

const count = (t: TestApp, sql: string) => Number(t.db.sqlite.prepare(sql).get()!.n);
const rows = (t: TestApp, sql: string) =>
  t.db.sqlite
    .prepare(sql)
    .all()
    .map((r) => ({ ...r }));

describe('OTLP log records', () => {
  const parse = (record: Record<string, unknown>, resource: unknown[] = []) =>
    parseOtlpLogs(
      {
        resourceLogs: [
          { resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] },
        ],
      },
      NOW,
    )[0]!;

  it('reads every body shape as text', () => {
    const body = (value: unknown) => parse({ body: value }).logs[0]!.body;
    assert.equal(body({ stringValue: 'plain text' }), 'plain text');
    assert.equal(body({ intValue: '42' }), '42');
    assert.equal(body({ doubleValue: 1.5 }), '1.5');
    assert.equal(body({ boolValue: false }), 'false');
    assert.equal(body({ bytesValue: 'aGk=' }), 'aGk=');
    assert.equal(
      body({ arrayValue: { values: [{ stringValue: 'a' }, { intValue: 2 }, {}] } }),
      '["a",2,null]',
    );
    assert.equal(
      body({
        kvlistValue: {
          values: [
            { key: 'msg', value: { stringValue: 'paid' } },
            {
              key: 'order',
              value: { kvlistValue: { values: [{ key: 'id', value: { intValue: 7 } }] } },
            },
            { key: 'tags', value: { arrayValue: {} } },
            { key: 'none' },
          ],
        },
      }),
      '{"msg":"paid","order":{"id":7},"tags":[],"none":null}',
    );
    assert.equal(body(undefined), '');
    assert.equal(body({}), '');
    assert.equal(body({ stringValue: '' }), '');
    assert.equal(body({ stringValue: 'x'.repeat(20_000) }).length, TELEMETRY_CAPS.body);
    // Nesting stops at eight levels: what is deeper is left out, not followed forever.
    let deep: unknown = { stringValue: 'bottom' };
    for (let i = 0; i < 12; i++) deep = { arrayValue: { values: [deep] } };
    assert.equal(body(deep), '[[[[[[[[null]]]]]]]]');
  });

  it('takes the time from the record, then from when it was observed, then from the clock', () => {
    const times = (record: Record<string, unknown>) => {
      const log = parse(record).logs[0]!;
      return [log.ts, log.observed];
    };
    assert.deepEqual(
      times({ timeUnixNano: ns(1000), observedTimeUnixNano: ns(2000) }),
      [1000, 2000],
    );
    assert.deepEqual(times({ observedTimeUnixNano: ns(2000) }), [2000, 2000]);
    assert.deepEqual(times({ timeUnixNano: '0', observedTimeUnixNano: ns(2000) }), [2000, 2000]);
    assert.deepEqual(times({ timeUnixNano: ns(1000) }), [1000, 1000]);
    assert.deepEqual(times({}), [NOW, NOW]);
    assert.deepEqual(times({ timeUnixNano: 'soon', observedTimeUnixNano: {} }), [NOW, NOW]);
    // A number is accepted as well as OTLP's decimal string.
    assert.deepEqual(times({ timeUnixNano: 5_000_000 }), [5, 5]);
  });

  it('normalises the severity from its number or its text', () => {
    const severity = (record: Record<string, unknown>) => {
      const log = parse(record).logs[0]!;
      return [log.severity, log.severityNumber];
    };
    assert.deepEqual(severity({ severityNumber: 17, severityText: 'whatever' }), ['error', 17]);
    assert.deepEqual(severity({ severityNumber: 'SEVERITY_NUMBER_DEBUG3' }), ['debug', 7]);
    assert.deepEqual(severity({ severityText: 'WARNING' }), ['warn', 13]);
    assert.deepEqual(severity({ severityNumber: 0, severityText: 'fatal' }), ['fatal', 21]);
    assert.deepEqual(severity({}), ['info', 9]);
  });

  it('keeps trace and span ids that are ids', () => {
    const ids = (record: Record<string, unknown>) => {
      const log = parse(record).logs[0]!;
      return [log.traceId, log.spanId];
    };
    assert.deepEqual(ids({ traceId: 'AB'.repeat(16), spanId: 'CD'.repeat(8) }), [
      'ab'.repeat(16),
      'cd'.repeat(8),
    ]);
    assert.deepEqual(ids({ traceId: '0'.repeat(32), spanId: '0'.repeat(16) }), [null, null]);
    assert.deepEqual(ids({ traceId: 'short', spanId: '' }), [null, null]);
    assert.deepEqual(ids({}), [null, null]);
  });

  it('keeps attributes of every shape, with bounded values', () => {
    const resource = parse(
      {
        eventName: 'checkout.failed',
        attributes: [
          str('http.route', '/pay'),
          { key: 'attempt', value: { intValue: '3' } },
          { key: 'ok', value: { boolValue: false } },
          { key: 'ratio', value: { doubleValue: 0.25 } },
          { key: 'tags', value: { arrayValue: { values: [{ stringValue: 'a' }] } } },
          { key: 'user', value: { kvlistValue: { values: [str('plan', 'pro')] } } },
          { key: 'empty' },
          str('long', 'x'.repeat(900)),
          str('exception.stacktrace', 's'.repeat(5000)),
          { key: 'big', value: { arrayValue: { values: [{ stringValue: 'y'.repeat(900) }] } } },
        ],
      },
      [str('service.name', 'shop-api'), str('dataflare.project', 'shop'), str('region', 'weur')],
    );
    assert.equal(resource.service, 'shop-api');
    assert.equal(resource.project, 'shop');
    assert.deepEqual(resource.attributes, {
      'service.name': 'shop-api',
      'dataflare.project': 'shop',
      region: 'weur',
    });
    const attrs = resource.logs[0]!.attributes;
    assert.deepEqual(
      { ...attrs, long: undefined, 'exception.stacktrace': undefined, big: undefined },
      {
        'http.route': '/pay',
        attempt: 3,
        ok: false,
        ratio: 0.25,
        tags: '["a"]',
        user: '{"plan":"pro"}',
        long: undefined,
        'exception.stacktrace': undefined,
        big: undefined,
        'event.name': 'checkout.failed',
      },
    );
    assert.equal(String(attrs.long).length, TELEMETRY_CAPS.value);
    assert.equal(String(attrs['exception.stacktrace']).length, TELEMETRY_CAPS.longValue);
    assert.equal(String(attrs.big).length, TELEMETRY_CAPS.value);
    // An attribute named event.name wins over the record's eventName.
    const named = parse({ eventName: 'a', attributes: [str('event.name', 'b')] }).logs[0]!;
    assert.equal(named.attributes['event.name'], 'b');
  });

  it('reads an export without resources, scopes or records', () => {
    assert.deepEqual(parseOtlpLogs(null, NOW), []);
    assert.deepEqual(parseOtlpLogs({ resourceLogs: [] }, NOW), []);
    assert.deepEqual(parseOtlpLogs({ resourceLogs: [{}, { scopeLogs: [{}] }] }, NOW), [
      { service: '', project: null, attributes: {}, logs: [] },
      { service: '', project: null, attributes: {}, logs: [] },
    ]);
  });
});

describe('span rows for the lake', () => {
  const START = NOW - 60_000;
  const resource = parseOtlp({
    resourceSpans: [
      {
        resource: {
          attributes: [
            str('service.name', 'shop-api'),
            {
              key: 'process.command_args',
              value: { arrayValue: { values: [str('', 'x').value] } },
            },
          ],
        },
        scopeSpans: [
          {
            spans: [
              {
                traceId: hex(1, 32),
                spanId: hex(1, 16),
                name: 'GET /orders/42',
                kind: 2,
                startTimeUnixNano: ns(START),
                // 12.75 ms later.
                endTimeUnixNano: String(BigInt(START) * 1_000_000n + 12_750_000n),
                status: { code: 2, message: 'OrderNotFound' },
                attributes: [
                  { key: 'http.response.status_code', value: { intValue: '404' } },
                  { key: 'http.status_code', value: { intValue: '500' } },
                  {
                    key: 'http.request.header.accept',
                    value: { arrayValue: { values: [str('', 'json').value] } },
                  },
                ],
                events: [
                  {
                    name: 'cache.miss',
                    timeUnixNano: ns(START + 1),
                    attributes: [str('key', 'o:42')],
                  },
                  {
                    name: 'exception',
                    timeUnixNano: ns(START + 2),
                    attributes: [
                      str('exception.type', 'OrderNotFound'),
                      str('exception.message', 'No order 42'),
                      str('exception.stacktrace', `OrderNotFound\n${'    at x\n'.repeat(1000)}`),
                    ],
                  },
                ],
              },
              {
                traceId: hex(1, 32),
                spanId: hex(2, 16),
                parentSpanId: hex(1, 16),
                name: 'kv.get',
                kind: 'SPAN_KIND_CLIENT',
                startTimeUnixNano: ns(START + 3),
                endTimeUnixNano: ns(START + 2),
                attributes: [{ key: 'http.status_code', value: { stringValue: '204' } }],
              },
              {
                traceId: hex(2, 32),
                spanId: hex(3, 16),
                name: 'cron',
                attributes: [{ key: 'http.status_code', value: { stringValue: 'n/a' } }],
              },
            ],
          },
        ],
      },
    ],
  })[0]!;
  const row = (i: number) =>
    spanRow({ project: 'shop', resource: '{"service.name":"shop-api"}', span: resource.spans[i]! });

  it('keeps the kind, both ends, the status message and the HTTP status', () => {
    const root = row(0);
    assert.deepEqual(
      { ...root, attributes: undefined, events: undefined },
      {
        project: 'shop',
        trace_id: hex(1, 32),
        span_id: hex(1, 16),
        parent_id: '',
        service: 'shop-api',
        name: 'GET /orders/42',
        kind: 'server',
        start_ms: START,
        end_ms: START + 12,
        duration_ms: 12.75,
        status: 'error',
        status_message: 'OrderNotFound',
        request: true,
        // The current attribute name wins over the older one.
        http_status: 404,
        attributes: undefined,
        resource: '{"service.name":"shop-api"}',
        events: undefined,
        ts: new Date(START).toISOString(),
      },
    );
    const child = row(1);
    assert.equal(child.parent_id, hex(1, 16));
    assert.equal(child.kind, 'client');
    assert.equal(child.request, false);
    assert.equal(child.http_status, 204);
    assert.equal(child.status, 'unset');
    assert.equal(child.status_message, null);
    // A span that ends before it starts has no duration, and ends where it starts.
    assert.equal(child.duration_ms, 0);
    assert.equal(child.end_ms, child.start_ms);
    const cron = row(2);
    // No parent: a request, whatever its kind. No times: the epoch, which is still a timestamp.
    assert.equal(cron.request, true);
    assert.equal(cron.kind, 'unspecified');
    assert.equal(cron.http_status, null);
    assert.equal(cron.ts, '1970-01-01T00:00:00.000Z');
  });

  it('keeps every event, and the exception as attributes too', () => {
    const root = row(0);
    const attrs = JSON.parse(root.attributes);
    assert.equal(attrs['exception.type'], 'OrderNotFound');
    assert.equal(attrs['exception.message'], 'No order 42');
    assert.equal(attrs['otel.status_message'], 'OrderNotFound');
    assert.equal(attrs['span.kind'], 'server');
    assert.equal(attrs['exception.stacktrace'].length, TELEMETRY_CAPS.longValue);
    // A list is kept in the lake as JSON text. The D1 copy leaves it out, as it always has.
    assert.equal(attrs['http.request.header.accept'], '["json"]');
    assert.equal(resource.spans[0]!.attributes['http.request.header.accept'], undefined);
    const events = JSON.parse(root.events);
    assert.deepEqual(
      events.map((e: { name: string; ts_ms: number }) => [e.name, e.ts_ms]),
      [
        ['cache.miss', START + 1],
        ['exception', START + 2],
      ],
    );
    assert.deepEqual(events[0].attributes, { key: 'o:42' });
    assert.equal(events[1].attributes['exception.type'], 'OrderNotFound');
    assert.equal(row(1).events, '[]');
    // The resource keeps its list too.
    assert.equal(resource.attributes['process.command_args'], '["x"]');
  });

  it('bounds the attributes of a span with too many', () => {
    const many = parseOtlp({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: hex(9, 32),
                  spanId: hex(9, 16),
                  attributes: Array.from({ length: 80 }, (_, i) => str(`k${i}`, 'v'.repeat(500))),
                  events: Array.from({ length: 50 }, (_, i) => ({ name: `e${i}` })),
                },
              ],
            },
          ],
        },
      ],
    })[0]!;
    const big = spanRow({ project: 'shop', resource: '{}', span: many.spans[0]! });
    assert.ok(big.attributes.length <= TELEMETRY_CAPS.attributes);
    assert.ok(JSON.parse(big.attributes)[DROPPED_KEY] > 0);
    assert.equal(JSON.parse(big.events).length, TELEMETRY_CAPS.events);
  });
});

describe('OTLP log ingest', () => {
  it('takes logs only with the server key, as JSON, for a known project', async () => {
    const { t } = await setup();
    const post = (
      body: unknown,
      o: { key?: string | null; type?: string; project?: string } = {},
    ) =>
      t.call('POST', '/otlp/v1/logs', {
        key: o.key,
        headers: {
          'Content-Type': o.type ?? 'application/json',
          ...(o.project && { 'X-Dataflare-Project': o.project }),
        },
        body,
      });
    const logs = logsBody([{ service: 'unknown-service', logs: [{}] }]);
    assert.equal((await post(logs, { key: READ })).status, 403);
    assert.equal((await post(logs, { key: null })).status, 401);
    assert.equal((await post('x', { type: 'application/x-protobuf' })).status, 415);
    assert.equal((await post('not json')).status, 400);
    assert.equal((await post(logs, { project: 'nope' })).status, 404);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 0);
    // The header sends every record to one project, whatever service wrote it.
    const forced = await post(logs, { project: 'blog' });
    assert.equal(forced.status, 200);
    assert.deepEqual(await forced.json(), {});
    assert.deepEqual(rows(t, 'SELECT project, service FROM logs'), [
      { project: 'blog', service: 'unknown-service' },
    ]);
    assert.equal((await t.call('GET', '/otlp/v1/logs')).status, 404);
  });

  it('answers an empty export, the test Cloudflare sends before it saves a destination', async () => {
    const { t } = await setup();
    for (const body of [{ resourceLogs: [] }, {}, { resourceLogs: [{ scopeLogs: [] }] }]) {
      const res = await t.call('POST', '/otlp/v1/logs', { headers: JSON_HEADERS, body });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {});
    }
    // Before any project is looked up: an empty export passes with a header that names none.
    const res = await t.call('POST', '/otlp/v1/logs', {
      headers: { ...JSON_HEADERS, 'X-Dataflare-Project': 'nope' },
      body: { resourceLogs: [] },
    });
    assert.equal(res.status, 200);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM log_metrics'), 0);
  });

  it('routes each service to its project and counts the records it drops', async () => {
    const { t, sendLogs } = await setup();
    const result = await sendLogs(
      logsBody([
        { service: 'shop-web', logs: [{ text: 'a' }, { text: 'b' }] },
        { service: 'anything', project: 'blog', logs: [{ text: 'c' }] },
        { service: 'shop-beta', logs: [{ text: 'preview' }, { text: 'preview' }] },
        { service: 'someone-else', logs: [{ text: 'unknown' }] },
      ]),
    );
    assert.deepEqual(result, {
      partialSuccess: {
        rejectedLogRecords: 3,
        errorMessage: 'Log records of services that map to no project were dropped.',
      },
    });
    assert.deepEqual(rows(t, 'SELECT project, service, body FROM logs ORDER BY body'), [
      { project: 'shop', service: 'shop-web', body: 'a' },
      { project: 'shop', service: 'shop-web', body: 'b' },
      { project: 'blog', service: 'anything', body: 'c' },
    ]);
    // Every record of every service was dropped: still a success, with the count.
    const dropped = await sendLogs(logsBody([{ service: 'nobody', logs: [{}, {}] }]));
    assert.equal(dropped.partialSuccess?.rejectedLogRecords, 2);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 3);
  });

  it('accepts gzip, the OTLP default, and refuses other encodings', async () => {
    const { t } = await setup();
    const json = JSON.stringify(logsBody([{ service: 'shop', logs: [{ text: 'zipped' }] }]));
    const gzipped = new Uint8Array(
      await new Response(
        new Blob([json]).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    const post = (body: Uint8Array | string, encoding: string) =>
      t.call('POST', '/otlp/v1/logs', {
        headers: { ...JSON_HEADERS, 'Content-Encoding': encoding },
        body,
      });
    assert.equal((await post(gzipped, 'gzip')).status, 200);
    assert.deepEqual(rows(t, 'SELECT body FROM logs'), [{ body: 'zipped' }]);
    assert.equal((await post(json, 'zstd')).status, 415);
    assert.equal((await post('not gzip', 'gzip')).status, 400);
  });

  it('takes at most 5,000 records in one request', async () => {
    const { t } = await setup();
    const many = (n: number) =>
      logsBody([{ service: 'shop', logs: Array.from({ length: n }, () => ({ text: 'x' })) }]);
    const over = await t.call('POST', '/otlp/v1/logs', { headers: JSON_HEADERS, body: many(5001) });
    assert.equal(over.status, 413);
    assert.match(await over.text(), /At most 5000 log records per request.*OTEL_BLRP/s);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM log_metrics'), 0);
    const most = await t.call('POST', '/otlp/v1/logs', { headers: JSON_HEADERS, body: many(5000) });
    assert.equal(most.status, 200);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 5000);
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM log_metrics'), 5000);
  });
});

/** One record of each level from debug to fatal, a minute apart, oldest first. */
const LEVELS: TestLog[] = [
  { text: 'cache miss', severity: 5, ago: 5 * 60_000 },
  { text: 'order placed', severity: 9, ago: 4 * 60_000 },
  { text: 'slow query', severity: 14, ago: 3 * 60_000 },
  { text: 'Payment FAILED', severity: 17, ago: 2 * 60_000, trace: 7, span: 8 },
  { text: 'out of memory', severityText: 'FATAL', ago: 60_000 },
];

describe('logs in D1', () => {
  it('stores info and above, and counts every record', async () => {
    const { t, sendLogs } = await setup();
    assert.deepEqual(await sendLogs(logsBody([{ service: 'shop', logs: LEVELS }])), {});
    assert.deepEqual(rows(t, 'SELECT severity, body, trace_id, span_id FROM logs ORDER BY ts_ms'), [
      { severity: 'info', body: 'order placed', trace_id: null, span_id: null },
      { severity: 'warn', body: 'slow query', trace_id: null, span_id: null },
      { severity: 'error', body: 'Payment FAILED', trace_id: hex(7, 32), span_id: hex(8, 16) },
      { severity: 'fatal', body: 'out of memory', trace_id: null, span_id: null },
    ]);
    const stored = t.db.sqlite.prepare("SELECT * FROM logs WHERE severity = 'error'").get()!;
    assert.equal(stored.project, 'shop');
    assert.equal(stored.service, 'shop');
    assert.equal(stored.ts_ms, NOW - 2 * 60_000);
    assert.equal(stored.observed_ms, NOW - 2 * 60_000 + 5);
    assert.equal(stored.severity_number, 17);
    assert.equal(stored.attributes, '{}');
    assert.equal(stored.resource, '{"service.name":"shop","host.name":"worker-1"}');
    // The debug record was counted though it wasn't stored.
    assert.deepEqual(
      rows(
        t,
        'SELECT severity, SUM(count) AS n FROM log_metrics GROUP BY severity ORDER BY severity',
      ),
      [
        { severity: 'debug', n: 1 },
        { severity: 'error', n: 1 },
        { severity: 'fatal', n: 1 },
        { severity: 'info', n: 1 },
        { severity: 'warn', n: 1 },
      ],
    );
  });

  it('stores from the level GLASS_LOG_MIN_SEVERITY names', async () => {
    const stored = async (level: string | undefined) => {
      const { t, sendLogs } = await setup(
        level === undefined ? {} : { GLASS_LOG_MIN_SEVERITY: level },
      );
      await sendLogs(logsBody([{ service: 'shop', logs: LEVELS }]));
      return count(t, 'SELECT COUNT(*) AS n FROM logs');
    };
    assert.equal(await stored('trace'), 5);
    assert.equal(await stored('debug'), 5);
    assert.equal(await stored('WARN'), 3);
    assert.equal(await stored('fatal'), 1);
    // Not a level: the default, info.
    assert.equal(await stored('loud'), 4);
  });

  it('adds repeated exports of the same bucket together, per service and severity', async () => {
    const { t, sendLogs } = await setup();
    const at = NOW - (NOW % 300_000) - 60_000;
    const body = (service: string, n: number) =>
      logsBody([
        {
          service,
          logs: Array.from({ length: n }, () => ({ text: 'x', severity: 9, ago: NOW - at })),
        },
      ]);
    await sendLogs(body('shop', 2));
    await sendLogs(body('shop', 3));
    await sendLogs(body('shop-worker', 1));
    await sendLogs(
      logsBody([
        { service: 'shop', logs: [{ text: 'old', severity: 9, ago: NOW - at + 600_000 }] },
      ]),
    );
    assert.deepEqual(
      rows(
        t,
        'SELECT project, service, severity, bucket, count FROM log_metrics ORDER BY bucket, service',
      ),
      [
        {
          project: 'shop',
          service: 'shop',
          severity: 'info',
          bucket: at - (at % 300_000) - 600_000,
          count: 1,
        },
        {
          project: 'shop',
          service: 'shop',
          severity: 'info',
          bucket: at - (at % 300_000),
          count: 5,
        },
        {
          project: 'shop',
          service: 'shop-worker',
          severity: 'info',
          bucket: at - (at % 300_000),
          count: 1,
        },
      ],
    );
  });

  it('deletes log records and their counts past retention', async () => {
    const { t, sendLogs } = await setup({
      GLASS_LOG_RETENTION_DAYS: '2',
      GLASS_SPAN_RETENTION_DAYS: '4',
    });
    await sendLogs(logsBody([{ service: 'shop', logs: [{ text: 'a' }, { text: 'b' }] }]));
    const store = new D1Store(t.db);
    const tick = async (days: number) =>
      (await runMaintenance(t.env, store, NOW + days * DAY, { hourly: false })).tasks.spanRetention;
    assert.equal(await tick(1), 0);
    // After two days the records go; their count stays for as long as span metrics do.
    assert.equal(await tick(3), 2);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 0);
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM log_metrics'), 2);
    assert.equal(await tick(5), 1);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM log_metrics'), 0);
  });

  it('prunes a bounded span backlog across maintenance ticks', async () => {
    const { t } = await setup({ GLASS_SPAN_RETENTION_DAYS: '2' });
    await t.db
      .prepare(
        `WITH RECURSIVE ids(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM ids WHERE n < 20002)
         INSERT INTO spans (project, trace_id, span_id, parent_id, service, name, start_ms, duration_ms, status, attributes)
         SELECT 'shop', 'trace', CAST(n AS TEXT), '', 'shop', 'request',
                CASE WHEN n = 20002 THEN ? ELSE ? END, 1, 'ok', '{}' FROM ids`,
      )
      .bind(NOW, NOW - 3 * DAY)
      .run();
    const store = new D1Store(t.db);
    const tick = async () =>
      (await runMaintenance(t.env, store, NOW, { hourly: false })).tasks.spanRetention;
    assert.equal(await tick(), 20_000);
    assert.equal(await tick(), 1);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM spans'), 1);
  });

  it('keeps log records for seven days unless told otherwise', async () => {
    const { t, sendLogs } = await setup();
    await sendLogs(logsBody([{ service: 'shop', logs: [{ text: 'a' }] }]));
    const store = new D1Store(t.db);
    await runMaintenance(t.env, store, NOW + 6 * DAY, { hourly: false });
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 1);
    await runMaintenance(t.env, store, NOW + 8 * DAY, { hourly: false });
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 0);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM log_metrics'), 1);
  });
});

describe('GET /api/logs', () => {
  async function seeded() {
    const s = await setup({ GLASS_LOG_MIN_SEVERITY: 'debug' });
    await s.sendLogs(
      logsBody([
        { service: 'shop', logs: LEVELS },
        {
          service: 'shop-worker',
          logs: [
            {
              text: 'payment retried',
              severity: 9,
              ago: 30_000,
              trace: 7,
              attributes: [{ key: 'attempt', value: { intValue: 2 } }],
            },
          ],
        },
        { service: 'blog', logs: [{ text: 'post published', ago: 10_000 }] },
      ]),
    );
    const logs = (query = '') =>
      s.t.json<LogsResult & { sql: string[] }>('GET', `/api/logs?project=shop${query}`, {
        key: READ,
      });
    const bodies = async (query: string) => (await logs(query)).logs.map((l) => l.body);
    return { ...s, logs, bodies };
  }

  it('returns the last hour of a project, newest first, and says where it read', async () => {
    const { logs } = await seeded();
    const r = await logs();
    assert.equal(r.kind, 'logs');
    assert.equal(r.project, 'shop');
    assert.equal(r.store, 'd1');
    assert.equal(r.freshnessSeconds, 0);
    assert.equal(
      r.freshness,
      'Read from D1, which holds records of debug and above as they arrive, for 7 days.',
    );
    assert.equal(r.truncated, false);
    assert.deepEqual(
      r.logs.map((l) => l.body),
      [
        'payment retried',
        'out of memory',
        'Payment FAILED',
        'slow query',
        'order placed',
        'cache miss',
      ],
    );
    assert.deepEqual(r.logs[0], {
      ts: NOW - 30_000,
      observed: NOW - 30_000 + 5,
      severity: 'info',
      severityNumber: 9,
      body: 'payment retried',
      service: 'shop-worker',
      traceId: hex(7, 32),
      spanId: null,
      attributes: { attempt: 2 },
      resource: { 'service.name': 'shop-worker', 'host.name': 'worker-1' },
    });
    assert.match(
      r.summary,
      /^6 log records, newest first \(1 fatal, 1 error, 1 warn, 2 info, 1 debug\)/,
    );
    assert.equal(new Date(r.range.to).getTime() - new Date(r.range.from).getTime(), 3_600_000);
    assert.match(r.sql[0]!, /FROM logs/);
  });

  it('filters by service, minimum severity, trace and text', async () => {
    const { bodies } = await seeded();
    assert.deepEqual(await bodies('&attribute=attempt&value=2'), ['payment retried']);
    assert.deepEqual(await bodies('&offset=1&limit=1'), ['out of memory']);
    assert.deepEqual(await bodies('&service=shop-worker'), ['payment retried']);
    assert.deepEqual(await bodies('&severity=error'), ['out of memory', 'Payment FAILED']);
    assert.deepEqual(await bodies('&severity=warn&service=shop'), [
      'out of memory',
      'Payment FAILED',
      'slow query',
    ]);
    assert.deepEqual(await bodies(`&trace_id=${hex(7, 32).toUpperCase()}`), [
      'payment retried',
      'Payment FAILED',
    ]);
    assert.deepEqual(await bodies('&q=payment'), ['payment retried', 'Payment FAILED']);
    assert.deepEqual(await bodies('&q=payment&severity=error'), ['Payment FAILED']);
    assert.deepEqual(await bodies("&q=it's%20not%20there"), []);
    // A range: only the two oldest records.
    assert.deepEqual(await bodies(`&from=${NOW - 6 * 60_000}&to=${NOW - 3.5 * 60_000}`), [
      'order placed',
      'cache miss',
    ]);
    assert.deepEqual(await bodies(`&from=${NOW - 90_000}`), ['payment retried', 'out of memory']);
  });

  it('says when more records match than it returned', async () => {
    const { logs } = await seeded();
    const two = await logs('&limit=2');
    assert.deepEqual(
      two.logs.map((l) => l.body),
      ['payment retried', 'out of memory'],
    );
    assert.equal(two.truncated, true);
    assert.match(two.summary, /More match/);
    assert.equal((await logs('&limit=6')).truncated, false);
    const none = await logs('&q=nothing-like-this');
    assert.equal(none.summary, 'No log records match in this period.');
  });

  it('refuses what it cannot search', async () => {
    const { t } = await seeded();
    const status = async (query: string, key: string | null = READ) => {
      const res = await t.call('GET', `/api/logs?project=shop${query}`, { key });
      return [res.status, await res.text()] as const;
    };
    assert.equal((await status('', null))[0], 401);
    assert.equal((await status('&limit=201'))[0], 400);
    assert.equal((await status('&limit=0'))[0], 400);
    assert.equal((await status('&severity=loud'))[0], 400);
    assert.equal((await status('&trace_id=xyz'))[0], 400);
    assert.equal((await status('&from=-1h&to=-2h'))[0], 400);
    const [code, text] = await status('&from=-32d');
    assert.equal(code, 400);
    assert.match(text, /A log search covers at most 31 days.*Bring from and to closer/s);
    assert.equal((await status('&from=-31d'))[0], 200);
    assert.equal((await t.call('GET', '/api/logs?project=nope', { key: READ })).status, 404);
  });

  it('returns a five minute tail snapshot even if a caller supplies a longer range', async () => {
    const { t } = await seeded();
    const rpc = await t.json<{ result: { structuredContent: LogsResult } }>('POST', '/mcp', {
      key: READ,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'tail_logs', arguments: { project: 'shop', from: '-7d', limit: 1 } },
      },
    });
    const data = rpc.result.structuredContent;
    assert.equal(Date.parse(data.range.to) - Date.parse(data.range.from), 300000);
    assert.deepEqual(
      data.logs.map((l) => l.body),
      ['payment retried'],
    );
  });
  it('is an MCP tool', async () => {
    const { t } = await seeded();
    const rpc = await t.json<{
      result: { structuredContent: LogsResult; isError?: boolean };
    }>('POST', '/mcp', {
      key: READ,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_logs', arguments: { project: 'shop', severity: 'fatal' } },
      },
    });
    assert.ok(!rpc.result.isError, JSON.stringify(rpc.result));
    assert.deepEqual(
      rpc.result.structuredContent.logs.map((l) => l.body),
      ['out of memory'],
    );
  });
});

describe('log counts on a site', () => {
  it('reports the log records received in the range, by severity', async () => {
    const { t, sendLogs } = await setup();
    const none = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    assert.deepEqual(none.logs, {
      total: 0,
      bySeverity: { trace: 0, debug: 0, info: 0, warn: 0, error: 0, fatal: 0 },
    });
    await sendLogs(
      logsBody([
        { service: 'shop', logs: [...LEVELS, { text: 'again', severity: 18, ago: 90_000 }] },
        { service: 'shop-worker', logs: [{ text: 'x', severity: 17, ago: 90_000 }] },
        { service: 'blog', logs: [{ text: 'elsewhere', severity: 17 }] },
        // Two days ago: outside the default range of a day.
        { service: 'shop', logs: [{ text: 'old', severity: 21, ago: 2 * DAY }] },
      ]),
    );
    const r = await t.json<ObservabilityResult>('GET', '/api/observability?project=shop');
    // Every record counts, the debug one too, though D1 didn't store it.
    assert.deepEqual(r.logs, {
      total: 7,
      bySeverity: { trace: 0, debug: 1, info: 1, warn: 1, error: 3, fatal: 1 },
    });
    // Logs alone don't make a source of request numbers.
    assert.equal(r.source, null);
    const wider = await t.json<ObservabilityResult>(
      'GET',
      '/api/observability?project=shop&from=-3d',
    );
    assert.equal(wider.logs?.total, 8);
    assert.equal(wider.logs?.bySeverity.fatal, 2);
  });
});

const BASIN_ENV = { CF_ACCOUNT_ID: 'acct', LAKE_BUCKET: 'lake', CF_API_TOKEN: 'tok' };

/**
 * Cloudflare's API, stubbed: a lake deployment has a token, so a trace that isn't stored is
 * looked for at Cloudflare too. `events` is what the telemetry query for one trace returns.
 */
function cloudflare(events: unknown[] = []) {
  const real = globalThis.fetch;
  const calls: string[] = [];
  let failing = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.cloudflare.com');
    calls.push(url.pathname);
    if (failing)
      return Response.json(
        { success: false, errors: [{ message: 'Authentication error' }] },
        { status: 403 },
      );
    const result = url.pathname.endsWith('/workers/domains') ? [] : { events: { events } };
    return Response.json({ success: true, errors: [], result });
  }) as typeof fetch;
  return {
    calls,
    fail: () => {
      failing = true;
    },
    restore: () => {
      globalThis.fetch = real;
    },
  };
}

/** A stream that refuses to take anything while `down` is set. */
class FlakyStream implements PipelineStream {
  readonly records: object[] = [];
  readonly batches: number[] = [];
  down = false;
  async send(records: object[]) {
    if (this.down) throw new Error('stream unavailable');
    this.batches.push(records.length);
    this.records.push(...records);
  }
}

const LAKE_ENV = { GLASS_SPAN_SAMPLE_RATE: '0', GLASS_SPAN_SLOW_MS: '500' };

describe('the telemetry lake', () => {
  it('budgets slow and failed traces independently across exports while counting every request', async () => {
    const spans = new FlakyStream();
    const { t, sendTraces } = await setup({
      ...LAKE_ENV,
      SPANS_STREAM: spans,
      GLASS_SPAN_KEEP_PER_ENDPOINT: '1',
    });
    const requests = (start: number) =>
      tracesBody('shop', [
        { trace: start, span: start, ms: 800 },
        { trace: start + 1, span: start + 1, ms: 800, error: true },
        { trace: start + 2, span: start + 2, ms: 20 },
      ]);
    await sendTraces(requests(10));
    await sendTraces(requests(20));
    assert.equal(spans.records.length, 6);
    assert.deepEqual(
      rows(t, 'SELECT trace_id FROM spans ORDER BY trace_id').map((row) => row.trace_id),
      [hex(10, 32), hex(11, 32)],
    );
    assert.deepEqual(rows(t, 'SELECT count, slow, errors FROM span_metrics'), [
      { count: 6, slow: 4, errors: 2 },
    ]);
  });

  it('sends every span to its stream and gives D1 the failed and slow traces', async () => {
    const spans = new FlakyStream();
    const { t, sendTraces } = await setup({ ...LAKE_ENV, SPANS_STREAM: spans });
    await sendTraces(
      tracesBody('shop', [
        ...Array.from({ length: 6 }, (_, i) => ({ trace: 10 + i, span: 10 + i, ms: 20 })),
        { trace: 30, span: 30, ms: 800 },
        { trace: 30, span: 31, parent: 30, ms: 700, name: 'sql.query' },
        { trace: 40, span: 40, ms: 30, error: true },
      ]),
    );
    assert.equal(spans.records.length, 9);
    const sent = spans.records as Record<string, unknown>[];
    assert.deepEqual(Object.keys(sent[0]!), [
      'project',
      'trace_id',
      'span_id',
      'parent_id',
      'service',
      'name',
      'kind',
      'start_ms',
      'end_ms',
      'duration_ms',
      'status',
      'status_message',
      'request',
      'http_status',
      'attributes',
      'resource',
      'events',
      'ts',
    ]);
    assert.equal(sent[0]!.project, 'shop');
    assert.equal(sent[0]!.ts, new Date(NOW - 60_000).toISOString());
    assert.equal(sent[0]!.resource, '{"service.name":"shop","host.name":"worker-1"}');
    assert.equal(sent.at(-1)!.status_message, 'boom');
    // D1 keeps what it kept before: the slow trace and the failed one, and every request counted.
    assert.deepEqual(
      rows(t, 'SELECT trace_id FROM spans ORDER BY trace_id, span_id').map((r) => r.trace_id),
      [hex(30, 32), hex(30, 32), hex(40, 32)],
    );
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM span_metrics'), 8);
    assert.equal(count(t, 'SELECT SUM(errors) AS n FROM span_metrics'), 1);
    const health = await t.json<{ telemetry: unknown }>('GET', '/health');
    assert.deepEqual(health.telemetry, { spans: 'lake', logs: 'd1' });
    // A trace D1 has opens from D1, at once.
    const trace = await t.json<TraceResult>(
      'GET',
      `/api/observability/traces/${hex(40, 32)}?project=shop`,
    );
    assert.equal(trace.store, 'd1');
    assert.equal(trace.source, 'otlp');
  });

  it('sends every log record to its stream and gives D1 warnings and worse', async () => {
    const logs = new ArrayStream();
    const { t, sendLogs } = await setup({
      ...LAKE_ENV,
      LOGS_STREAM: logs,
      GLASS_LOG_MIN_SEVERITY: 'trace',
    });
    await sendLogs(
      logsBody([
        { service: 'shop', logs: LEVELS },
        { service: 'shop-beta', logs: [{ text: 'dropped' }] },
      ]),
    );
    const sent = logs.records as Record<string, unknown>[];
    assert.deepEqual(
      sent.map((r) => r.body),
      ['cache miss', 'order placed', 'slow query', 'Payment FAILED', 'out of memory'],
    );
    assert.deepEqual(sent[3], {
      project: 'shop',
      ts_ms: NOW - 2 * 60_000,
      observed_ms: NOW - 2 * 60_000 + 5,
      severity_number: 17,
      severity: 'error',
      body: 'Payment FAILED',
      service: 'shop',
      trace_id: hex(7, 32),
      span_id: hex(8, 16),
      attributes: '{}',
      resource: '{"service.name":"shop","host.name":"worker-1"}',
      ts: new Date(NOW - 2 * 60_000).toISOString(),
    });
    assert.equal(sent[0]!.trace_id, null);
    // The copy in D1: warn and above, whatever GLASS_LOG_MIN_SEVERITY says.
    assert.deepEqual(
      rows(t, 'SELECT body FROM logs ORDER BY ts_ms').map((r) => r.body),
      ['slow query', 'Payment FAILED', 'out of memory'],
    );
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM log_metrics'), 5);
    assert.deepEqual((await t.json<{ telemetry: unknown }>('GET', '/health')).telemetry, {
      spans: 'd1',
      logs: 'lake',
    });
  });

  it('keeps the copy of logs in D1 for three days, or GLASS_LOG_HOT_DAYS', async () => {
    const remaining = async (env: Record<string, unknown>, days: number) => {
      const { t, sendLogs } = await setup({ ...LAKE_ENV, LOGS_STREAM: new ArrayStream(), ...env });
      await sendLogs(logsBody([{ service: 'shop', logs: [{ text: 'w', severity: 13 }] }]));
      await runMaintenance(t.env, new D1Store(t.db), NOW + days * DAY, { hourly: false });
      return count(t, 'SELECT COUNT(*) AS n FROM logs');
    };
    assert.equal(await remaining({}, 2), 1);
    assert.equal(await remaining({}, 4), 0);
    // The D1-only setting doesn't apply next to the lake.
    assert.equal(await remaining({ GLASS_LOG_RETENTION_DAYS: '30' }, 4), 0);
    assert.equal(await remaining({ GLASS_LOG_HOT_DAYS: '10' }, 4), 1);
    assert.equal(await remaining({ GLASS_LOG_HOT_DAYS: '10' }, 11), 0);
  });

  it('fails the request when the stream is down, counts nothing, and counts a retry once', async () => {
    const spans = new FlakyStream();
    const logs = new FlakyStream();
    const { t } = await setup({ ...LAKE_ENV, SPANS_STREAM: spans, LOGS_STREAM: logs });
    const post = (path: string, body: unknown) =>
      t.call('POST', path, { headers: JSON_HEADERS, body });
    const traces = tracesBody('shop', [
      { trace: 50, span: 50, ms: 900 },
      { trace: 51, span: 51, ms: 5, error: true },
    ]);
    const records = logsBody([{ service: 'shop', logs: LEVELS }]);

    spans.down = true;
    logs.down = true;
    const failedTraces = await post('/otlp/v1/traces', traces);
    // 503: an OTLP sender retries it. It would drop the export on a 500.
    assert.equal(failedTraces.status, 503);
    assert.match(
      await failedTraces.text(),
      /SPANS_STREAM stream did not take the export: stream unavailable.*Nothing was counted/s,
    );
    const failedLogs = await post('/otlp/v1/logs', records);
    assert.equal(failedLogs.status, 503);
    assert.match(await failedLogs.text(), /LOGS_STREAM stream did not take the export/);
    for (const table of ['spans', 'span_metrics', 'logs', 'log_metrics'])
      assert.equal(count(t, `SELECT COUNT(*) AS n FROM ${table}`), 0, table);

    spans.down = false;
    logs.down = false;
    assert.equal((await post('/otlp/v1/traces', traces)).status, 200);
    assert.equal((await post('/otlp/v1/logs', records)).status, 200);
    assert.equal(spans.records.length, 2);
    assert.equal(logs.records.length, 5);
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM span_metrics'), 2);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM spans'), 2);
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM log_metrics'), 5);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 3);
  });

  it('sends a large export in several batches, and nothing when every record was dropped', async () => {
    const spans = new FlakyStream();
    const logs = new FlakyStream();
    const { sendTraces, sendLogs } = await setup({
      ...LAKE_ENV,
      SPANS_STREAM: spans,
      LOGS_STREAM: logs,
    });
    await sendTraces(
      tracesBody(
        'shop',
        Array.from({ length: 2500 }, (_, i) => ({ trace: 1000 + i, span: 1000 + i, ms: 1 })),
      ),
    );
    assert.deepEqual(spans.batches, [1000, 1000, 500]);
    // Big records: batches are cut by size before they reach a thousand rows.
    await sendLogs(
      logsBody([
        {
          service: 'shop',
          logs: Array.from({ length: 120 }, () => ({ text: 'x'.repeat(16_000), severity: 9 })),
        },
      ]),
    );
    assert.equal(logs.records.length, 120);
    assert.ok(logs.batches.length >= 3 && Math.max(...logs.batches) < 60, String(logs.batches));
    // Pipelines refuses an empty send.
    const before = [spans.batches.length, logs.batches.length];
    await sendTraces(tracesBody('nobody', [{ trace: 1, span: 1, ms: 1 }]));
    await sendLogs(logsBody([{ service: 'nobody', logs: [{}] }]));
    assert.deepEqual([spans.batches.length, logs.batches.length], before);
  });

  it('leaves a lake deployment without the streams as it was', async () => {
    const events = new ArrayStream();
    const basin = (async () => Response.json({ result: { rows: [] } })) as unknown as typeof fetch;
    const cf = cloudflare();
    after(cf.restore);
    const t = testApp(
      { ...LAKE_ENV, ...BASIN_ENV, GLASS_STORE: 'lake', EVENTS_STREAM: events },
      { createStore: (env) => new LakeStore(env, basin) },
    );
    await t.json('POST', '/api/projects', { body: { id: 'shop' } });
    const send = (path: string) => (body: unknown) =>
      t.call('POST', path, { headers: JSON_HEADERS, body });
    const [sendTraces, sendLogs] = [send('/otlp/v1/traces'), send('/otlp/v1/logs')];
    await sendTraces(
      tracesBody('shop', [
        { trace: 60, span: 60, ms: 5 },
        { trace: 61, span: 61, ms: 5, error: true },
      ]),
    );
    await sendLogs(logsBody([{ service: 'shop', logs: LEVELS }]));
    assert.equal(events.records.length, 0);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM spans'), 1);
    assert.equal(count(t, 'SELECT SUM(count) AS n FROM span_metrics'), 2);
    // Logs are stored as on a D1 deployment: info and above.
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 4);
    assert.deepEqual((await t.json<{ telemetry: unknown }>('GET', '/health')).telemetry, {
      spans: 'd1',
      logs: 'd1',
    });
    const stores = telemetryStores(t.env);
    assert.equal(stores.spans, stores.logs);
    assert.equal(stores.spans.dialect.name, 'sqlite');
    // A trace that isn't in D1 isn't looked for anywhere else, and the hint says so.
    const missing = await t.call('GET', `/api/observability/traces/${hex(60, 32)}?project=shop`);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Traces expire: Cloudflare keeps a week/);
  });

  it('refuses a send when the binding the store was made for is gone', async () => {
    const { t } = await setup({ ...LAKE_ENV, SPANS_STREAM: new ArrayStream() });
    const lake = telemetryStores(t.env).spans;
    assert.equal(lake.kind, 'lake');
    assert.equal(lake.freshnessSeconds, 120);
    assert.equal(lake.dialect.table('spans'), 'glass.spans');
    await assert.rejects(
      lake.writeLogs([
        {
          project: 'shop',
          ts_ms: NOW,
          observed_ms: NOW,
          severity_number: 9,
          severity: 'info',
          body: 'x',
          service: 'shop',
          trace_id: null,
          span_id: null,
          attributes: '{}',
          resource: '{}',
        },
      ]),
      /LOGS_STREAM binding is missing/,
    );
    assert.equal(await lake.writeLogs([]), 0);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 0);
  });

  it('reads the telemetry tables at the versions LAKE_TELEMETRY_VERSIONS names', async () => {
    const table = (env: Record<string, unknown>) =>
      telemetryStores({
        ...testApp().env,
        SPANS_STREAM: new ArrayStream(),
        ...env,
      }).spans.dialect.table('logs');
    assert.equal(table({}), 'glass.logs');
    assert.equal(table({ LAKE_NAMESPACE: 'obs', LAKE_TELEMETRY_VERSIONS: '2' }), 'obs.logs_v2');
    assert.equal(table({ LAKE_VERSIONS: '1,2', LAKE_TELEMETRY_VERSIONS: '2' }), 'glass.logs_v2');
    assert.match(table({ LAKE_VERSIONS: '1,2' }), /glass\.logs UNION ALL .* glass\.logs_v2/);
  });
});

/**
 * A lake for tests that don't need DataFusion: the telemetry tables in SQLite under the
 * namespace `glass`, filled by the streams and read by a stand-in for the Basin SQL API.
 * (lake-conformance.test.ts runs the same queries on DataFusion.)
 */
function sqliteLake() {
  const db = new DatabaseSync(':memory:');
  db.exec("ATTACH DATABASE ':memory:' AS glass");
  for (const table of TELEMETRY_TABLES)
    db.exec(
      `CREATE TABLE glass.${table} (${LAKE_TABLES[table].fields.map((f) => f.name).join(', ')})`,
    );
  // Basin SQL's name for SQLite's instr().
  db.function('strpos', (text: unknown, part: unknown) => String(text).indexOf(String(part)) + 1);
  const queries: string[] = [];
  let broken = false;
  const stream = (table: TelemetryTable): PipelineStream => ({
    async send(records) {
      for (const record of records as Record<string, unknown>[]) {
        const names = Object.keys(record);
        const values = names.map((n) =>
          typeof record[n] === 'boolean' ? Number(record[n]) : record[n],
        );
        db.prepare(
          `INSERT INTO glass.${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
        ).run(...(values as (string | number | null)[]));
      }
    },
  });
  const basin = (async (_url: string, init: RequestInit) => {
    const sql = (JSON.parse(String(init.body)) as { query: string }).query;
    queries.push(sql);
    if (broken)
      return Response.json(
        { success: false, errors: [{ message: 'table glass.spans not found' }] },
        { status: 400 },
      );
    return Response.json({ success: true, result: { rows: db.prepare(sql).all() } });
  }) as typeof fetch;
  return {
    db,
    queries,
    basin,
    spans: stream('spans'),
    logs: stream('logs'),
    breakIt: () => {
      broken = true;
    },
  };
}

describe('reading from the telemetry lake', () => {
  let cf: ReturnType<typeof cloudflare>;
  beforeEach(() => {
    clearCloudflareCache();
    cf = cloudflare();
  });
  afterEach(() => cf.restore());

  async function lakeApp(env: Record<string, unknown> = {}) {
    const lake = sqliteLake();
    const t = testApp(
      { ...LAKE_ENV, ...BASIN_ENV, SPANS_STREAM: lake.spans, LOGS_STREAM: lake.logs, ...env },
      { createTelemetry: (e) => telemetryStores(e, lake.basin) },
    );
    await t.json('POST', '/api/projects', { body: { id: 'shop' } });
    const send = async (path: string, body: unknown) => {
      const res = await t.call('POST', path, { headers: JSON_HEADERS, body });
      assert.equal(res.status, 200, await res.clone().text());
    };
    const trace = (id: number, query = '') =>
      t.call('GET', `/api/observability/traces/${hex(id, 32)}?project=shop${query}`, { key: READ });
    return { t, lake, send, trace };
  }

  /** A fast, healthy request with a child and a span event: nothing D1 would keep. */
  const ORDINARY = {
    resourceSpans: [
      {
        resource: { attributes: [str('service.name', 'shop')] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: hex(70, 32),
                spanId: hex(71, 16),
                parentSpanId: hex(70, 16),
                name: 'kv.get',
                kind: 3,
                startTimeUnixNano: ns(NOW - 59_990),
                endTimeUnixNano: ns(NOW - 59_985),
                attributes: [str('kv.key', 'o:42')],
                events: [
                  {
                    name: 'cache.miss',
                    timeUnixNano: ns(NOW - 59_988),
                    attributes: [str('tier', 'edge')],
                  },
                ],
              },
              {
                traceId: hex(70, 32),
                spanId: hex(70, 16),
                name: 'GET /orders/42',
                kind: 2,
                startTimeUnixNano: ns(NOW - 60_000),
                endTimeUnixNano: ns(NOW - 59_960),
                attributes: [{ key: 'http.response.status_code', value: { intValue: 200 } }],
              },
            ],
          },
        ],
      },
    ],
  };

  it('opens a trace D1 never kept, with its span events', async () => {
    const { t, lake, send, trace } = await lakeApp();
    await send('/otlp/v1/traces', ORDINARY);
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM spans'), 0);
    const res = await trace(70);
    assert.equal(res.status, 200, await res.clone().text());
    const r = (await res.json()) as TraceResult;
    assert.equal(r.source, 'otlp');
    assert.equal(r.store, 'lake');
    assert.equal(r.traceId, hex(70, 32));
    assert.equal(r.start, NOW - 60_000);
    assert.equal(r.durationMs, 40);
    assert.deepEqual(
      r.spans.map((s) => [s.name, s.depth, s.service, s.status, s.durationMs]),
      [
        ['GET /orders/42', 0, 'shop', 'unset', 40],
        ['kv.get', 1, 'shop', 'unset', 5],
      ],
    );
    assert.deepEqual(r.spans[0]!.attributes, {
      'http.response.status_code': 200,
      'span.kind': 'server',
    });
    assert.equal(r.spans[0]!.events, undefined);
    assert.deepEqual(r.spans[1]!.events, [
      { name: 'cache.miss', ts_ms: NOW - 59_988, attributes: { tier: 'edge' } },
    ]);
    // The read carries a range on the time column: three days back, an hour either side.
    assert.equal(lake.queries.length, 1);
    const bounds = /start_ms >= (\d+) AND start_ms < (\d+)/.exec(lake.queries[0]!)!;
    assert.ok(Math.abs(Number(bounds[2]) - (Date.now() + TRACE_EDGE_MS)) < 5000);
    assert.equal(
      Number(bounds[2]) - Number(bounds[1]),
      TRACE_SEARCH_DAYS * DAY + 2 * TRACE_EDGE_MS,
    );
    assert.match(lake.queries[0]!, /^SELECT span_id, parent_id, service, name, start_ms/);
    assert.match(lake.queries[0]!, /FROM glass\.spans/);
  });

  it('answers from D1 without asking the lake when D1 has the trace', async () => {
    const { lake, send, trace } = await lakeApp();
    await send(
      '/otlp/v1/traces',
      tracesBody('shop', [{ trace: 80, span: 80, ms: 5, error: true }]),
    );
    const r = (await (await trace(80)).json()) as TraceResult;
    assert.equal(r.store, 'd1');
    assert.equal(lake.queries.length, 0);
    assert.deepEqual(cf.calls, []);
  });

  it('returns a span once when a retried export wrote it twice', async () => {
    const { lake, send, trace } = await lakeApp();
    await send('/otlp/v1/traces', ORDINARY);
    await send('/otlp/v1/traces', ORDINARY);
    assert.equal(Number(lake.db.prepare('SELECT COUNT(*) AS n FROM glass.spans').get()!.n), 4);
    const r = (await (await trace(70)).json()) as TraceResult;
    assert.equal(r.spans.length, 2);
  });

  it('searches the range it is given, and says which range it searched', async () => {
    const { lake, send, trace } = await lakeApp();
    await send('/otlp/v1/traces', ORDINARY);
    // A range a week ago: the trace ran outside it (and outside the hour either side).
    const from = NOW - 8 * DAY;
    const to = NOW - 7 * DAY;
    const missing = await trace(70, `&from=${from}&to=${to}`);
    assert.equal(missing.status, 404);
    const body = (await missing.json()) as { error: string; hint: string };
    assert.equal(body.error, `No trace ${hex(70, 32)} for shop`);
    assert.ok(
      body.hint.startsWith(
        `The lake was searched for spans starting between ${new Date(from - TRACE_EDGE_MS).toISOString()} and ${new Date(to + TRACE_EDGE_MS).toISOString()}; pass from and to`,
      ),
      body.hint,
    );
    assert.match(
      lake.queries[0]!,
      new RegExp(`start_ms >= ${from - TRACE_EDGE_MS} AND start_ms < ${to + TRACE_EDGE_MS}`),
    );
    // A range that ends half an hour before the trace ran still finds it: the edge is an hour.
    const near = await trace(70, `&from=${NOW - 3 * 3_600_000}&to=${NOW - 60_000 - 1_800_000}`);
    assert.equal(near.status, 200);
    // Relative times work as everywhere else.
    assert.equal((await trace(70, '&from=-1h')).status, 200);
    // Nothing in the lake under this id at all: the default window is in the hint.
    const never = await trace(99);
    assert.equal(never.status, 404);
    assert.match(
      ((await never.json()) as { hint: string }).hint,
      /The lake was searched for spans starting between/,
    );
  });

  it('finds a Cloudflare trace that the lake does not have', async () => {
    cf.restore();
    cf = cloudflare([
      {
        timestamp: NOW - 1000,
        $workers: { outcome: 'ok', wallTimeMs: 40 },
        $metadata: {
          id: 'inv',
          type: 'cf-worker-event',
          trigger: 'GET /health',
          traceId: hex(90, 32),
        },
      },
    ]);
    const { lake, trace } = await lakeApp();
    const res = await trace(90, '&service=shop-worker');
    assert.equal(res.status, 200, await res.clone().text());
    const r = (await res.json()) as TraceResult;
    assert.equal(r.source, 'cloudflare');
    assert.equal(r.store, undefined);
    assert.equal(lake.queries.length, 1);
  });

  it('answers from the lake before Cloudflare when both have the trace', async () => {
    cf.restore();
    cf = cloudflare([
      {
        timestamp: NOW - 1000,
        $workers: { outcome: 'ok', wallTimeMs: 40 },
        $metadata: {
          id: 'inv',
          type: 'cf-worker-event',
          trigger: 'GET /health',
          traceId: hex(70, 32),
        },
      },
    ]);
    const { send, trace } = await lakeApp();
    await send('/otlp/v1/traces', ORDINARY);
    const r = (await (await trace(70, '&service=shop-worker')).json()) as TraceResult;
    assert.equal(r.store, 'lake');
    // Cloudflare isn't asked for a trace the lake has.
    assert.deepEqual(cf.calls, []);
  });

  it('says so when the lake cannot be read, unless Cloudflare has the trace', async () => {
    const { lake, trace } = await lakeApp();
    lake.breakIt();
    const failed = await trace(70);
    assert.equal(failed.status, 400);
    assert.match(await failed.text(), /Basin SQL error: table glass\.spans not found/);
    cf.restore();
    cf = cloudflare([
      {
        timestamp: NOW - 1000,
        $workers: { outcome: 'ok', wallTimeMs: 40 },
        $metadata: {
          id: 'inv',
          type: 'cf-worker-event',
          trigger: 'GET /health',
          traceId: hex(70, 32),
        },
      },
    ]);
    const found = await trace(70, '&service=shop-worker');
    assert.equal(found.status, 200);
    assert.equal(((await found.json()) as TraceResult).source, 'cloudflare');
  });

  it('still says which range the lake was searched over when Cloudflare fails', async () => {
    const { trace } = await lakeApp();
    cf.fail();
    const res = await trace(70, '&service=shop-worker');
    assert.equal(res.status, 404);
    const { hint } = (await res.json()) as { hint: string };
    assert.match(hint, /The lake was searched/);
    assert.match(hint, /Cloudflare was not searched: .*Authentication error/);
  });

  it('searches every log record in the lake, including those D1 did not keep', async () => {
    const { t, lake, send } = await lakeApp();
    await send(
      '/otlp/v1/logs',
      logsBody([
        { service: 'shop', logs: LEVELS },
        {
          service: 'shop-worker',
          logs: [{ text: 'payment retried', severity: 9, ago: 30_000, trace: 7 }],
        },
      ]),
    );
    assert.equal(count(t, 'SELECT COUNT(*) AS n FROM logs'), 3);
    const logs = (query = '') =>
      t.json<LogsResult & { sql: string[] }>('GET', `/api/logs?project=shop${query}`, {
        key: READ,
      });
    const all = await logs();
    assert.equal(all.store, 'lake');
    assert.equal(all.freshnessSeconds, 120);
    assert.equal(
      all.freshness,
      'Read from the lake, which holds every record about two minutes after it arrives.',
    );
    assert.deepEqual(
      all.logs.map((l) => l.body),
      [
        'payment retried',
        'out of memory',
        'Payment FAILED',
        'slow query',
        'order placed',
        'cache miss',
      ],
    );
    assert.equal(all.logs[0]!.traceId, hex(7, 32));
    assert.deepEqual(all.logs[0]!.resource, {
      'service.name': 'shop-worker',
      'host.name': 'worker-1',
    });
    const bodies = async (query: string) => (await logs(query)).logs.map((l) => l.body);
    assert.deepEqual(await bodies('&severity=error'), ['out of memory', 'Payment FAILED']);
    assert.deepEqual(await bodies('&service=shop-worker'), ['payment retried']);
    assert.deepEqual(await bodies(`&trace_id=${hex(7, 32)}`), [
      'payment retried',
      'Payment FAILED',
    ]);
    assert.deepEqual(await bodies('&q=PAYMENT'), ['payment retried', 'Payment FAILED']);
    const two = await logs('&limit=2');
    assert.equal(two.logs.length, 2);
    assert.equal(two.truncated, true);
    // Every read is bounded on the time column, on both sides.
    for (const sql of lake.queries)
      assert.match(sql, /FROM glass\.logs\s+WHERE .*ts_ms >= \d+ AND ts_ms < \d+/s);
    const wide = await t.call('GET', '/api/logs?project=shop&from=-40d', { key: READ });
    assert.equal(wide.status, 400);
  });

  it('keeps each signal where its binding says', async () => {
    const spansOnly = await lakeApp({ LOGS_STREAM: undefined });
    await spansOnly.send('/otlp/v1/logs', logsBody([{ service: 'shop', logs: LEVELS }]));
    // Without LOGS_STREAM logs live in D1 on D1's terms: info and above.
    assert.equal(count(spansOnly.t, 'SELECT COUNT(*) AS n FROM logs'), 4);
    const fromD1 = await spansOnly.t.json<LogsResult>('GET', '/api/logs?project=shop');
    assert.equal(fromD1.store, 'd1');
    assert.equal(fromD1.logs.length, 4);
    assert.equal(spansOnly.lake.queries.length, 0);

    const logsOnly = await lakeApp({ SPANS_STREAM: undefined });
    await logsOnly.send('/otlp/v1/traces', ORDINARY);
    assert.equal(
      Number(logsOnly.lake.db.prepare('SELECT COUNT(*) AS n FROM glass.spans').get()!.n),
      0,
    );
    // Without SPANS_STREAM a trace D1 didn't keep isn't in the lake either.
    const missing = await logsOnly.trace(70);
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Traces expire/);
    assert.equal(logsOnly.lake.queries.length, 0);
  });
});
