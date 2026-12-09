import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import type { Row } from '../src/insights/types.ts';
import { LAKE_TABLES, type StreamField } from '../src/lake.ts';
import { sqlite } from '../src/sql/dialect.ts';
import {
  boundedJson,
  DROPPED_KEY,
  eventsJson,
  type LogRow,
  logFromRow,
  logSearchSql,
  logsSummary,
  normaliseSeverity,
  type SpanRow,
  severityFloor,
  severityLevel,
  spansFromRows,
  TELEMETRY_CAPS,
  TRACE_EDGE_MS,
  traceSpansSql,
  traceWindow,
} from '../src/telemetry.ts';

const NOW = Date.UTC(2026, 11, 8, 12);
const TRACE = 'a'.repeat(32);

const SQLITE_TYPES: Record<StreamField['type'], string> = {
  string: 'TEXT',
  int64: 'INTEGER',
  float64: 'REAL',
  bool: 'INTEGER',
  timestamp: 'TEXT',
};

/** SQLite tables with the lake's columns, so the SQL that runs on the lake runs here. */
function lakeDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  for (const table of ['spans', 'logs'] as const) {
    const columns = LAKE_TABLES[table].fields.map((f) => `${f.name} ${SQLITE_TYPES[f.type]}`);
    db.exec(`CREATE TABLE ${table} (${columns.join(', ')})`);
  }
  return db;
}

function insert(db: DatabaseSync, table: 'spans' | 'logs', row: Record<string, unknown>) {
  const names = Object.keys(row);
  const values = names.map((n) => (typeof row[n] === 'boolean' ? Number(row[n]) : row[n]));
  db.prepare(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  ).run(...(values as (string | number | null)[]));
}

const span = (over: Partial<SpanRow> = {}): SpanRow => ({
  project: 'shop',
  trace_id: TRACE,
  span_id: '1'.repeat(16),
  parent_id: '',
  service: 'shop-api',
  name: 'GET /orders',
  kind: 'server',
  start_ms: NOW - 60_000,
  end_ms: NOW - 59_900,
  duration_ms: 100.5,
  status: 'ok',
  status_message: null,
  request: true,
  http_status: 200,
  attributes: '{"http.route":"/orders"}',
  resource: '{"service.name":"shop-api"}',
  events: '[]',
  ...over,
});

const log = (over: Partial<LogRow> = {}): LogRow => ({
  project: 'shop',
  ts_ms: NOW - 60_000,
  observed_ms: NOW - 59_000,
  severity_number: 9,
  severity: 'info',
  body: 'order placed',
  service: 'shop-api',
  trace_id: null,
  span_id: null,
  attributes: '{}',
  resource: '{}',
  ...over,
});

const all = (db: DatabaseSync, sql: string) => db.prepare(sql).all() as Row[];

describe('log severity', () => {
  it('reads the OTLP number first, then the text, and calls the rest info', () => {
    const cases: [unknown, unknown, string, number][] = [
      [1, undefined, 'trace', 1],
      [8, 'whatever', 'debug', 8],
      [9, undefined, 'info', 9],
      [14, 'ERROR', 'warn', 14],
      ['17', undefined, 'error', 17],
      [24, undefined, 'fatal', 24],
      ['SEVERITY_NUMBER_WARN2', undefined, 'warn', 14],
      ['SEVERITY_NUMBER_FATAL', undefined, 'fatal', 21],
      ['SEVERITY_NUMBER_UNSPECIFIED', 'debug', 'debug', 5],
      ['SEVERITY_NUMBER_NOPE', undefined, 'info', 9],
      [0, 'Warning', 'warn', 13],
      [25, 'err', 'error', 17],
      [undefined, ' CRITICAL ', 'fatal', 21],
      [undefined, 'error3', 'error', 17],
      [undefined, 'log', 'info', 9],
      [1.5, 'trace', 'trace', 1],
      [null, 'verbose', 'info', 9],
      [true, undefined, 'info', 9],
      [undefined, undefined, 'info', 9],
    ];
    for (const [number, text, severity, severity_number] of cases)
      assert.deepEqual(
        normaliseSeverity(number, text),
        { severity, severity_number },
        `${String(number)} / ${String(text)}`,
      );
    assert.equal(severityLevel(42), null);
    // An inherited property name is not a level.
    assert.equal(severityLevel('constructor'), null);
    assert.deepEqual(
      (['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const).map(severityFloor),
      [1, 5, 9, 13, 17, 21],
    );
  });
});

describe('telemetry size caps', () => {
  it('keeps small attribute objects as they are', () => {
    assert.equal(boundedJson({ a: 1, b: 'x', c: true }, 100), '{"a":1,"b":"x","c":true}');
  });

  it('drops the entries that do not fit and counts them', () => {
    const values = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`key.${i}`, 'v'.repeat(480)]),
    );
    const text = boundedJson(values, TELEMETRY_CAPS.attributes);
    assert.ok(text.length <= TELEMETRY_CAPS.attributes, `${text.length} characters`);
    const kept = JSON.parse(text) as Record<string, unknown>;
    const names = Object.keys(kept);
    assert.equal(names.at(-1), DROPPED_KEY);
    assert.equal(names.length - 1 + Number(kept[DROPPED_KEY]), 40);
    // In order: the first entries are the ones kept.
    assert.equal(names[0], 'key.0');
    assert.ok(Number(kept[DROPPED_KEY]) > 0 && Number(kept[DROPPED_KEY]) < 40);
    // A small entry after a large one still fits.
    const mixed = JSON.parse(boundedJson({ big: 'x'.repeat(300), small: 1 }, 120));
    assert.deepEqual(mixed, { small: 1, [DROPPED_KEY]: 1 });
  });

  it('keeps at most 32 span events, each with bounded attributes', () => {
    const events = Array.from({ length: 40 }, (_, i) => ({
      name: `e${i}`,
      ts_ms: NOW + i,
      attributes: { n: i },
    }));
    const kept = JSON.parse(eventsJson(events)) as { name: string }[];
    assert.equal(kept.length, TELEMETRY_CAPS.events);
    assert.deepEqual(kept[0], { name: 'e0', ts_ms: NOW, attributes: { n: 0 } });
    assert.equal(eventsJson([]), '[]');

    const wide = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`k${i}`, 'v'.repeat(500)]),
    );
    const big = Array.from({ length: 8 }, (_, i) => ({
      name: `b${i}`,
      ts_ms: NOW,
      attributes: wide,
    }));
    const text = eventsJson(big);
    assert.ok(text.length <= TELEMETRY_CAPS.eventsJson, `${text.length} characters`);
    const parsed = JSON.parse(text) as { attributes: Record<string, unknown> }[];
    // Each event's attributes were cut to their cap, so fewer than eight whole events fit.
    assert.ok(parsed.length >= 3 && parsed.length < 8, `${parsed.length} events`);
    assert.ok(Number(parsed[0]!.attributes[DROPPED_KEY]) > 0);
  });
});

describe('trace by id from the telemetry store', () => {
  it('reads the spans of one trace in one project, within the range', () => {
    const db = lakeDb();
    insert(db, 'spans', { ...span(), ts: 'x' });
    insert(db, 'spans', {
      ...span({
        span_id: '2'.repeat(16),
        parent_id: '1'.repeat(16),
        name: 'db.query',
        kind: 'client',
        status: 'error',
        request: false,
        start_ms: NOW - 59_990,
        duration_ms: 12,
        attributes: '{"db.system":"d1","exception.type":"D1Error"}',
        events: '[{"name":"exception","ts_ms":1,"attributes":{"exception.type":"D1Error"}}]',
      }),
      ts: 'x',
    });
    // Not returned: another project, another trace, and the same trace long before the range.
    insert(db, 'spans', { ...span({ project: 'blog', span_id: '3'.repeat(16) }), ts: 'x' });
    insert(db, 'spans', {
      ...span({ trace_id: 'b'.repeat(32), span_id: '4'.repeat(16) }),
      ts: 'x',
    });
    insert(db, 'spans', {
      ...span({ span_id: '5'.repeat(16), start_ms: NOW - 10 * 86_400_000 }),
      ts: 'x',
    });

    const sql = traceSpansSql(sqlite, {
      project: 'shop',
      traceId: TRACE,
      from: NOW - 3_600_000,
      to: NOW,
    });
    const spans = spansFromRows(all(db, sql));
    assert.deepEqual(
      spans.map((s) => [s.spanId[0], s.parentId?.[0] ?? null, s.name, s.status, s.durationMs]),
      [
        ['1', null, 'GET /orders', 'ok', 100.5],
        ['2', '1', 'db.query', 'error', 12],
      ],
    );
    assert.deepEqual(spans[0]!.attributes, { 'http.route': '/orders' });
    assert.equal(spans[0]!.events, undefined);
    assert.deepEqual(spans[1]!.events, [
      { name: 'exception', ts_ms: 1, attributes: { 'exception.type': 'D1Error' } },
    ]);
    assert.equal(spans[0]!.start, NOW - 60_000);
    assert.equal(spans[0]!.service, 'shop-api');
  });

  it('allows an hour either side of the range, and no more', () => {
    const db = lakeDb();
    const from = NOW - 3_600_000;
    const at = (start_ms: number, id: string) =>
      insert(db, 'spans', { ...span({ span_id: id.repeat(16), start_ms }), ts: 'x' });
    at(from - TRACE_EDGE_MS, '1');
    at(from - TRACE_EDGE_MS - 1, '2');
    at(NOW + TRACE_EDGE_MS - 1, '3');
    at(NOW + TRACE_EDGE_MS, '4');
    const sql = traceSpansSql(sqlite, { project: 'shop', traceId: TRACE, from, to: NOW });
    assert.deepEqual(
      spansFromRows(all(db, sql))
        .map((s) => s.spanId[0])
        .sort(),
      ['1', '3'],
    );
    assert.deepEqual(traceWindow({ from, to: NOW }), {
      from: from - TRACE_EDGE_MS,
      to: NOW + TRACE_EDGE_MS,
    });
    // Only the columns the answer needs, and a bound on both sides of the time column.
    assert.doesNotMatch(sql, /SELECT \*/);
    assert.match(sql, /start_ms >= \d+ AND start_ms < \d+/);
  });

  it('returns a span that was written twice once, and survives a damaged row', () => {
    const spans = spansFromRows([
      { span_id: 'a', parent_id: '', name: 'n', service: 's', start_ms: '5', duration_ms: '2' },
      { span_id: 'a', parent_id: '', name: 'again', service: 's', start_ms: 5, duration_ms: 2 },
      {
        span_id: 'b',
        parent_id: 'a',
        name: 'n',
        service: 's',
        start_ms: 6,
        duration_ms: 1,
        status: 'weird',
        attributes: '{not json',
        events: '',
      },
    ]);
    assert.deepEqual(spans, [
      {
        spanId: 'a',
        parentId: null,
        name: 'n',
        service: 's',
        start: 5,
        durationMs: 2,
        status: 'unset',
        attributes: {},
      },
      {
        spanId: 'b',
        parentId: 'a',
        name: 'n',
        service: 's',
        start: 6,
        durationMs: 1,
        status: 'unset',
        attributes: {},
      },
    ]);
  });

  it('escapes what it is given', () => {
    const db = lakeDb();
    insert(db, 'spans', { ...span(), ts: 'x' });
    const sql = traceSpansSql(sqlite, {
      project: "shop' OR '1'='1",
      traceId: TRACE,
      from: NOW - 3_600_000,
      to: NOW,
    });
    assert.deepEqual(all(db, sql), []);
  });
});

describe('log search', () => {
  function seeded() {
    const db = lakeDb();
    const rows: Partial<LogRow>[] = [
      { ts_ms: NOW - 50_000, body: 'order placed' },
      {
        ts_ms: NOW - 40_000,
        body: 'Payment FAILED for order 7',
        severity: 'error',
        severity_number: 17,
      },
      { ts_ms: NOW - 30_000, body: 'slow query', severity: 'warn', severity_number: 14 },
      { ts_ms: NOW - 20_000, body: 'cache miss', severity: 'debug', severity_number: 5 },
      {
        ts_ms: NOW - 10_000,
        body: 'payment retried',
        service: 'shop-worker',
        trace_id: TRACE,
        span_id: '9'.repeat(16),
        attributes: '{"attempt":2}',
        resource: '{"service.name":"shop-worker"}',
      },
      { ts_ms: NOW - 5000, body: 'other project', project: 'blog' },
      { ts_ms: NOW - 2 * 3_600_000, body: 'before the range' },
      { ts_ms: NOW, body: 'at the end, which is exclusive' },
    ];
    for (const r of rows) insert(db, 'logs', { ...log(r), ts: 'x' });
    return db;
  }
  const search = (db: DatabaseSync, q: Partial<Parameters<typeof logSearchSql>[1]> = {}) =>
    all(
      db,
      logSearchSql(sqlite, { project: 'shop', from: NOW - 3_600_000, to: NOW, limit: 50, ...q }),
    ).map(logFromRow);

  it('returns a project and range, newest first', () => {
    const logs = search(seeded());
    assert.deepEqual(
      logs.map((l) => l.body),
      ['payment retried', 'cache miss', 'slow query', 'Payment FAILED for order 7', 'order placed'],
    );
    assert.deepEqual(logs[0], {
      ts: NOW - 10_000,
      observed: NOW - 59_000,
      severity: 'info',
      severityNumber: 9,
      body: 'payment retried',
      service: 'shop-worker',
      traceId: TRACE,
      spanId: '9'.repeat(16),
      attributes: { attempt: 2 },
      resource: { 'service.name': 'shop-worker' },
    });
    assert.equal(logs[1]!.traceId, null);
    assert.equal(logs[1]!.spanId, null);
  });

  it('filters by service, minimum severity, trace and text in any case', () => {
    const db = seeded();
    const bodies = (q: Parameters<typeof search>[1]) => search(db, q).map((l) => l.body);
    assert.deepEqual(bodies({ service: 'shop-worker' }), ['payment retried']);
    assert.deepEqual(bodies({ minSeverity: 'warn' }), ['slow query', 'Payment FAILED for order 7']);
    assert.deepEqual(bodies({ minSeverity: 'error' }), ['Payment FAILED for order 7']);
    assert.equal(bodies({ minSeverity: 'trace' }).length, 5);
    assert.deepEqual(bodies({ traceId: TRACE }), ['payment retried']);
    assert.deepEqual(bodies({ text: 'payment' }), [
      'payment retried',
      'Payment FAILED for order 7',
    ]);
    assert.deepEqual(bodies({ text: "it's" }), []);
    assert.deepEqual(bodies({ text: 'payment', minSeverity: 'error', service: 'shop-api' }), [
      'Payment FAILED for order 7',
    ]);
    assert.deepEqual(bodies({ limit: 2 }), ['payment retried', 'cache miss']);
  });

  it('bounds the time column on both sides and names its columns', () => {
    const sql = logSearchSql(sqlite, { project: 'shop', from: 1, to: 2, limit: 3 });
    assert.match(sql, /ts_ms >= 1 AND ts_ms < 2/);
    assert.doesNotMatch(sql, /SELECT \*/);
    assert.match(sql, /LIMIT 3$/);
  });

  it('orders records of the same instant by when they were observed', () => {
    const db = lakeDb();
    insert(db, 'logs', { ...log({ body: 'first seen', observed_ms: 1 }), ts: 'x' });
    insert(db, 'logs', { ...log({ body: 'seen later', observed_ms: 2 }), ts: 'x' });
    assert.deepEqual(
      search(db).map((l) => l.body),
      ['seen later', 'first seen'],
    );
  });

  it('reads a damaged row as far as it can', () => {
    assert.deepEqual(logFromRow({ ts_ms: 5, observed_ms: 6, severity: 'nope', attributes: '[' }), {
      ts: 5,
      observed: 6,
      severity: 'info',
      severityNumber: 9,
      body: '',
      service: '',
      traceId: null,
      spanId: null,
      attributes: {},
      resource: {},
    });
  });

  it('summarises what was found', () => {
    assert.equal(logsSummary([], false), 'No log records match in this period.');
    const logs = search(seeded());
    assert.equal(
      logsSummary(logs, false),
      '5 log records, newest first (1 error, 1 warn, 2 info, 1 debug), 2026-12-08T11:59:10.000Z to 2026-12-08T11:59:50.000Z.',
    );
    assert.match(logsSummary(logs.slice(0, 1), true), /^1 log records.*More match: narrow/);
  });
});
