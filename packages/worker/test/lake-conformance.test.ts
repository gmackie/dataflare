/**
 * Lake conformance: every read API gives the same answer in lake mode as on D1.
 *
 * Two Workers get the same events. One keeps them in D1 (SQLite). The other runs in lake mode:
 * its Pipelines streams and Basin SQL calls go to DataFusion (the engine Basin SQL runs), started
 * as a subprocess (datafusion_server.py) with Basin's JSON functions added. Each query compiler's
 * Basin dialect therefore really executes, and LakeStore's request and response handling are
 * exercised too. Needs uv; CI sets DATAFLARE_REQUIRE_PYTHON=1 so a missing uv fails rather
 * than skips.
 */
import assert from 'node:assert/strict';
import { type ChildProcessByStdio, execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { after, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { exceptionInfo, fingerprint, issueIdFor } from '@dataflare/core/issues';
import {
  LAKE_TABLES,
  type LakeSchemaChange,
  lakeFields,
  lakeTableName,
  TELEMETRY_TABLES,
  type TelemetryTable,
} from '@dataflare/core/lake';
import type { TraceResult } from '@dataflare/core/observability';
import type { LogsResult } from '@dataflare/core/telemetry';
import { configureExports, runExports } from '../src/exports.ts';
import { clearGroupTypeCache } from '../src/ingest.ts';
import { D1Store } from '../src/stores/d1.ts';
import { LakeStore } from '../src/stores/lake.ts';
import { telemetryStores } from '../src/stores/telemetry.ts';
import type { EventStore } from '../src/stores/types.ts';
import { type TestApp, testApp } from './harness.ts';

const DATAFUSION = 'datafusion==55.0.0';

const uv = (() => {
  try {
    execFileSync('uv', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const skip = !uv && process.env.DATAFLARE_REQUIRE_PYTHON !== '1' && 'uv is not installed';

/** JSON lines to and from datafusion_server.py, one request at a time. */
class DataFusion {
  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private readonly waiting: ((line: string) => void)[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  constructor() {
    const script = fileURLToPath(new URL('./datafusion_server.py', import.meta.url));
    this.proc = spawn(
      'uv',
      [
        'run',
        '--no-project',
        '--quiet',
        '--python',
        '3.13',
        '--with',
        DATAFUSION,
        '--with',
        'pyarrow',
        'python',
        script,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    createInterface({ input: this.proc.stdout }).on('line', (line) => this.waiting.shift()?.(line));
  }

  request<T>(message: object): Promise<T> {
    const next = this.chain.then(
      () =>
        new Promise<T>((resolve) => {
          this.waiting.push((line) => resolve(JSON.parse(line) as T));
          this.proc.stdin.write(`${JSON.stringify(message)}\n`);
        }),
    );
    this.chain = next.catch(() => undefined);
    return next;
  }

  close() {
    this.proc.stdin.end();
  }
}

const DAY = 86_400_000;
const HOUR = 3_600_000;

/** A small but varied week of traffic: sources, pages, sessions, identities, errors, vitals, an experiment. */
function fixture(now: number) {
  const events: Record<string, unknown>[] = [];
  let n = 0;
  const add = (event: string, extra: Record<string, unknown>) =>
    events.push({ id: `fx-${++n}`, event, ...extra });
  const sources = [
    'https://news.ycombinator.com/',
    'https://www.google.com/',
    '',
    'https://x.com/',
  ];
  const pages = ['/', '/pricing', '/docs', '/signup', '/blog/launch'];
  for (let u = 0; u < 24; u++) {
    const device = `dev-${u}`;
    for (let s = 0; s < 1 + (u % 3); s++) {
      const session = `${device}-s${s}`;
      let ts = now - (u % 7) * DAY - s * 5 * HOUR - 20 * 60_000;
      const visited = pages.slice(0, 1 + ((u + s) % pages.length));
      for (const [i, page] of visited.entries()) {
        ts += 30_000;
        const utm = u % 4 === 1 && i === 0 ? '?utm_source=newsletter&utm_campaign=nov' : '';
        add('$pageview', {
          ts,
          distinct_id: device,
          session_id: session,
          url: `https://acme.com${page}${utm}`,
          referrer: i === 0 ? sources[u % sources.length] : `https://acme.com${visited[i - 1]}`,
          title: page,
          props: { $trace_id: PLAIN_TRACE },
        });
      }
      if (u % 5 === 0)
        add('$exception', {
          ts: ts + 1000,
          distinct_id: device,
          session_id: session,
          url: 'https://acme.com/docs',
          props: u % 10 === 0 ? CART_ERROR : { message: 'TypeError: x is undefined' },
        });
      add('$web_vitals', {
        ts: ts + 2000,
        distinct_id: device,
        session_id: session,
        url: `https://acme.com${visited.at(-1)}`,
        props: { metric: 'LCP', value: 900 + u * 70 },
      });
      if (visited.includes('/signup') && s === 0) {
        add('signup_completed', {
          ts: ts + 3000,
          distinct_id: device,
          session_id: session,
          url: 'https://acme.com/signup',
          props: { plan: u % 2 ? 'pro' : 'free', seats: 1 + (u % 4), trial: u % 3 === 0 },
        });
        if (u % 2)
          add('$identify', {
            ts: ts + 4000,
            distinct_id: device,
            session_id: session,
            url: 'https://acme.com/signup',
            user_id: `user-${u}`,
          });
      }
      if (u % 6 === 0 && s === 0)
        add('purchase', {
          ts: ts + 5000,
          distinct_id: device,
          session_id: session,
          url: 'https://acme.com/pricing',
          props: { value: 49 + u, plan: u % 12 ? 'pro' : 'team', sub: `sub-${u}` },
        });
    }
    add('$exposure', {
      ts: now - 10 * HOUR + u * 1000,
      distinct_id: device,
      session_id: `${device}-x`,
      url: 'https://acme.com/',
      props: { flag: 'checkout-v2', variant: u % 2 ? 'test' : 'control' },
    });
  }
  // Every device belongs to one of four companies (group analytics).
  for (const e of events) {
    const m = /^dev-(\d+)/.exec(String(e.distinct_id));
    if (m)
      e.props = {
        ...((e.props as object | undefined) ?? {}),
        $groups: { company: `co-${Number(m[1]) % 4}` },
      };
  }
  return events;
}

/** An exception with a stack (error tracking groups these into issues). */
const CART_ERROR = {
  type: 'TypeError',
  message: "Cannot read properties of undefined (reading 'price')",
  stack:
    "TypeError: Cannot read properties of undefined (reading 'price')\n    at total (https://acme.com/assets/app-BxT8QXh2.js:1:2345)\n    at https://acme.com/assets/app-BxT8QXh2.js:1:99",
  $release: 'v1.4.0',
};
const CART_ISSUE = issueIdFor(await fingerprint(exceptionInfo(CART_ERROR, 'acme.com')));

const hex = (n: number, length: number) => n.toString(16).padStart(length, '0');
const nanos = (ms: number) => String(BigInt(ms) * 1_000_000n);
const text = (key: string, value: string) => ({ key, value: { stringValue: value } });
/** A trace of an ordinary request, and one whose child span has an event. */
const PLAIN_TRACE = hex(0xa1, 32);
const EVENT_TRACE = hex(0xa2, 32);

/** Spans of two services, as a collector exports them. Whole milliseconds, so D1 and the lake agree. */
function otlpTraces(now: number) {
  const span = (
    trace: string,
    id: number,
    parent: number | null,
    name: string,
    startAgo: number,
    ms: number,
    extra: object = {},
  ) => ({
    traceId: trace,
    spanId: hex(id, 16),
    ...(parent && { parentSpanId: hex(parent, 16) }),
    name,
    kind: parent ? 3 : 2,
    startTimeUnixNano: nanos(now - startAgo),
    endTimeUnixNano: nanos(now - startAgo + ms),
    status: { code: 0 },
    ...extra,
  });
  return {
    resourceSpans: [
      {
        resource: { attributes: [text('service.name', 'acme'), text('host.name', 'edge-1')] },
        scopeSpans: [
          {
            spans: [
              span(PLAIN_TRACE, 1, null, 'GET /pricing', 600_000, 42, {
                attributes: [
                  text('http.route', '/pricing'),
                  { key: 'http.response.status_code', value: { intValue: '200' } },
                  { key: 'cached', value: { boolValue: true } },
                ],
              }),
              span(PLAIN_TRACE, 2, 1, 'kv.get', 599_990, 7, {
                attributes: [text('kv.key', "plan's"), text('peer.service', 'edge-kv')],
              }),
              span(EVENT_TRACE, 4, null, 'GET /docs', 300_000, 20),
              span(EVENT_TRACE, 5, 4, 'render', 299_995, 9, {
                events: [
                  {
                    name: 'cache.miss',
                    timeUnixNano: nanos(now - 299_990),
                    attributes: [text('tier', 'edge')],
                  },
                ],
              }),
            ],
          },
        ],
      },
      {
        resource: { attributes: [text('service.name', 'acme-worker')] },
        scopeSpans: [{ spans: [span(PLAIN_TRACE, 3, 2, 'queue.send', 599_985, 3)] }],
      },
    ],
  };
}

/** Log records of two services at every level, some within the trace. */
function otlpLogs(now: number) {
  const record = (ago: number, severityNumber: number, body: object, extra: object = {}) => ({
    timeUnixNano: nanos(now - ago),
    observedTimeUnixNano: nanos(now - ago + 3),
    severityNumber,
    body,
    ...extra,
  });
  return {
    resourceLogs: [
      {
        resource: { attributes: [text('service.name', 'acme'), text('host.name', 'edge-1')] },
        scopeLogs: [
          {
            logRecords: [
              record(50 * 60_000, 1, { stringValue: 'tick' }),
              record(40 * 60_000, 5, { stringValue: 'cache miss for /pricing' }),
              record(30 * 60_000, 9, { stringValue: 'order placed' }, { traceId: PLAIN_TRACE }),
              record(20 * 60_000, 13, { stringValue: "slow query: it's 900 ms" }),
              record(
                10 * 60_000,
                17,
                { stringValue: 'Payment FAILED for order 7' },
                {
                  traceId: PLAIN_TRACE,
                  spanId: hex(2, 16),
                  attributes: [text('order.id', '7'), { key: 'attempt', value: { intValue: '3' } }],
                },
              ),
              record(5 * 60_000, 21, {
                kvlistValue: { values: [text('msg', 'out of memory')] },
              }),
              // Three hours ago: outside the ranges the reads ask for.
              record(180 * 60_000, 17, { stringValue: 'an older failure' }),
            ],
          },
        ],
      },
      {
        resource: { attributes: [text('service.name', 'acme-worker')] },
        scopeLogs: [
          {
            logRecords: [
              record(9 * 60_000, 9, { stringValue: 'payment retried' }, { traceId: PLAIN_TRACE }),
              record(8 * 60_000, 14, { stringValue: 'payment queue is long' }),
            ],
          },
        ],
      },
    ],
  };
}

const READS: [string, string, unknown?][] = [
  // Telemetry: log search, and a trace by id (from D1 on one side, from the lake on the other).
  ['GET', '/api/logs?project=acme&from=-2h'],
  ['GET', '/api/logs?project=acme&from=-2h&severity=warn'],
  ['GET', '/api/logs?project=acme&from=-2h&service=acme-worker&q=PAYMENT'],
  ['GET', "/api/logs?project=acme&from=-2h&q=it's%20900"],
  ['GET', `/api/logs?project=acme&from=-2h&trace_id=${PLAIN_TRACE}&limit=2`],
  ['GET', '/api/logs?project=acme&from=-25m&to=-6m&severity=info&service=acme'],
  ['GET', '/api/logs?project=acme&from=-4h&to=-2h'],
  ['GET', `/api/observability/traces/${PLAIN_TRACE}?project=acme`],
  ['GET', `/api/observability/traces/${PLAIN_TRACE}?project=acme&from=-20m&to=-5m`],
  // Group analytics: counted by company instead of person.
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      aggregateBy: 'company',
      series: [{ event: '$pageview', math: 'dau' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: '$pageview', math: 'unique_groups', groupType: 'company' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      aggregateBy: 'company',
      steps: [{ event: '$pageview' }, { event: 'signup_completed' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-7d',
      period: 'day',
      aggregateBy: 'company',
      cohortEvent: { event: '$pageview' },
      returnEvent: { event: '$pageview' },
    },
  ],
  ['POST', '/api/query', { kind: 'revenue', from: '-30d', aggregateBy: 'company' }],
  ['GET', '/api/groups/company/co-1?from=-7d'],
  ['GET', '/api/groups?type=company'],
  ['POST', '/api/query', { kind: 'revenue', from: '-30d', interval: 'week' }],
  ['POST', '/api/query', { kind: 'revenue', from: '-14d', interval: 'day', breakdown: 'product' }],
  [
    'POST',
    '/api/query',
    { kind: 'revenue', from: '-30d', breakdown: 'channel', aggregateBy: 'session' },
  ],
  ['POST', '/api/reports/sources?from=-7d', { dimension: 'utm_source' }],
  ['GET', '/api/issues?from=-7d'],
  ['GET', `/api/issues/${CART_ISSUE}?from=-7d`],
  ['GET', '/api/issues?from=-7d&order=users&filters=[{"property":"browser","value":"Chrome"}]'],
  ['GET', '/api/overview?from=-7d'],
  ['GET', '/api/sites?from=-7d'],
  ['GET', '/api/reporting-coverage'],
  ['GET', '/api/reporting-coverage?project=acme'],
  ['GET', '/api/instrumentation?from=-7d'],
  ['GET', '/api/instrumentation?from=-7d&project=acme'],
  ['GET', '/api/product?from=-7d&project=acme'],
  ['GET', '/api/traffic?from=-7d&limit=1&offset=1'],
  ['GET', '/api/traffic/breakdown?from=-7d'],
  ['GET', '/api/traffic/breakdown?from=-7d&project=acme'],
  ['GET', '/api/traffic?from=-7d&path=%2F'],
  ['GET', '/api/traffic?from=-7d&project=acme&path=%2F'],
  ['GET', '/api/report-readiness?project=acme&from=-7d'],
  ['GET', '/api/report-readiness?project=acme&from=-45d&to=-40d'],
  ['POST', '/api/query', { kind: 'web', from: '-7d' }],
  [
    'POST',
    '/api/query',
    { kind: 'web', from: '-7d', filters: [{ property: 'utm_source', value: 'newsletter' }] },
  ],
  ['POST', '/api/query', { kind: 'trends', from: '-7d', series: [{ event: '$pageview' }] }],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      interval: 'hour',
      series: [{ event: '$pageview', math: 'unique_persons' }],
    },
  ],
  [
    'POST',
    '/api/query',
    { kind: 'trends', from: '-7d', series: [{ event: 'signup_completed' }], breakdown: 'plan' },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: 'signup_completed', math: 'sum', property: 'seats' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: '$pageview', math: 'unique_sessions' }],
      breakdown: 'browser',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: 'signup_completed' }],
      filters: [{ property: 'trial', value: true }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: 'signup_completed' }],
      filters: [{ property: 'seats', operator: 'gt', value: 2 }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [
        { event: '$pageview', math: 'dau' },
        { event: '$pageview', math: 'wau' },
        { event: '$pageview', math: 'mau' },
        { event: 'signup_completed', math: 'first_time' },
      ],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [
        { event: 'signup_completed', math: 'median', property: 'seats' },
        { event: 'signup_completed', math: 'p90', property: 'seats' },
        { event: 'signup_completed', math: 'min', property: 'seats' },
        { event: 'signup_completed', math: 'max', property: 'seats' },
        { event: '$pageview', math: 'avg_count_per_actor' },
        { event: '$pageview', math: 'median_count_per_actor' },
        { event: '$pageview', math: 'max_count_per_actor' },
      ],
      breakdown: 'device',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: ['signup_completed', 'purchase'] }, { event: '$pageview' }],
      formulas: [{ expr: 'A / B * 100' }],
      cumulative: true,
      compare: true,
      timezone: 'Europe/London',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: 'signup_completed' }],
      breakdown: 'seats',
      breakdownBins: 3,
      aggregateBy: 'session',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      steps: [{ event: '$pageview' }, { event: 'signup_completed' }, { event: 'purchase' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      steps: [{ event: '$pageview' }, { event: 'signup_completed' }],
      breakdown: 'utm_source',
      window: '1d',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      steps: [
        { event: '$pageview' },
        { event: 'signup_completed', optional: true },
        { event: 'purchase' },
      ],
      exclusions: [{ event: '$web_vitals', fromStep: 2, toStep: 3 }],
      breakdown: 'device',
      breakdownAttribution: 'last_touch',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      steps: [{ event: '$pageview' }, { event: '$web_vitals' }],
      order: 'strict',
      viz: 'time_to_convert',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel',
      from: '-7d',
      steps: [{ event: 'signup_completed' }, { event: '$pageview' }],
      order: 'unordered',
      viz: 'trends',
      aggregateBy: 'session',
      interval: 'day',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel_correlation',
      from: '-7d',
      steps: [{ event: '$pageview' }, { event: 'signup_completed' }],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'funnel_correlation',
      from: '-7d',
      steps: [{ event: '$pageview' }, { event: 'purchase' }],
      correlation: 'properties',
      properties: ['device', 'utm_source'],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-7d',
      cohortEvent: { event: '$pageview' },
      returnEvent: { event: '$pageview' },
      period: 'day',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-7d',
      cohortEvent: { event: 'signup_completed' },
      returnEvent: { event: '$pageview' },
      period: 'day',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-7d',
      cohortEvent: { event: '$pageview' },
      returnEvent: { event: '*' },
      period: 'day',
      retentionType: 'recurring',
      cumulative: true,
      breakdown: 'device',
      meanMethod: 'simple',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-2d',
      cohortEvent: { event: '$pageview' },
      returnEvent: { event: '$pageview' },
      period: 'hour',
      periods: 6,
      aggregateBy: 'session',
      timezone: 'America/New_York',
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'trends',
      from: '-7d',
      series: [{ event: '$pageview', math: 'unique_persons' }],
      breakdown: 'cohort',
      breakdownCohorts: ['engaged', 'vips'],
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'retention',
      from: '-7d',
      cohortEvent: { event: '$pageview' },
      returnEvent: { event: '$pageview' },
      period: 'day',
      filters: [{ property: 'cohort', value: 'vips' }],
    },
  ],
  ['POST', '/api/query', { kind: 'paths', from: '-7d' }],
  [
    'POST',
    '/api/query',
    { kind: 'paths', from: '-7d', steps: 3, collapseRepeats: false, aggregateBy: 'session' },
  ],
  [
    'POST',
    '/api/query',
    { kind: 'paths', from: '-7d', start: { value: '/pri*' }, include: { events: true } },
  ],
  ['POST', '/api/query', { kind: 'paths', from: '-7d', end: { value: '/signup' }, steps: 4 }],
  [
    'POST',
    '/api/query',
    { kind: 'paths', from: '-7d', start: { value: '/' }, end: { value: '/docs' } },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'paths',
      from: '-7d',
      groups: ['/blog/*'],
      exclude: ['/docs'],
      perStep: 2,
      minPeople: 2,
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'paths',
      from: '-7d',
      cleaning: [
        { match: '/b*_launch', alias: '/blog' },
        { match: '/sign*', alias: '/join' },
      ],
      boundary: { minutes: 600 },
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'paths',
      from: '-7d',
      funnel: {
        spec: { steps: [{ event: '$pageview' }, { event: 'signup_completed' }] },
        step: 2,
        mode: 'before',
      },
    },
  ],
  [
    'POST',
    '/api/query',
    {
      kind: 'paths',
      from: '-7d',
      funnel: {
        spec: { steps: [{ event: '$pageview' }, { event: 'signup_completed' }] },
        step: 2,
        mode: 'dropoff',
      },
    },
  ],
  [
    'POST',
    '/api/actors',
    { kind: 'paths', spec: { from: '-7d' }, selection: { node: '1:/', target: '2:/pricing' } },
  ],
  ['GET', '/api/paths/suggest-rules'],
  ['GET', '/api/cohorts'],
  ['GET', '/api/cohorts/engaged/members'],
  ['GET', '/api/events?days=30'],
  ['GET', '/api/events?from=-7d&to=-3d'],
  ['GET', '/api/events/signup_completed?from=-30d'],
  ['GET', '/api/properties/values?property=plan&event=signup_completed'],
  ['GET', '/api/persons/user-3'],
  ['POST', '/api/reports/conversions?from=-7d'],
  ['POST', '/api/reports/sources?from=-7d'],
  ['POST', '/api/reports/health?from=-7d'],
  ['GET', '/api/experiments/checkout-v2'],
  ['GET', '/api/experiments/checkout-metrics'],
  [
    'POST',
    '/api/experiments/plan',
    { metric: { kind: 'conversion', event: 'signup_completed' }, lookback: '-7d', mde: 0.2 },
  ],
];

/** Fields that legitimately differ by store: generated SQL, links, store names and freshness notes. */
const IGNORED = new Set([
  'sql',
  'dashboard',
  'store',
  'tables',
  'freshness',
  'freshnessSeconds',
  'generatedAt',
  'updated_at',
  'created_at',
  'started_at',
  'link',
  'links',
]);

function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalise);
  if (typeof value === 'number') return Math.round(value * 1e6) / 1e6;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([k]) => !IGNORED.has(k))
        .map(([k, v]) => [k, normalise(v)]),
    );
  return value;
}

/** A schema change for the split run: events_v2 adds a column the compilers never read. */
const V2: LakeSchemaChange[] = [
  { version: 2, table: 'events', add: [{ name: 'locale', type: 'string', required: false }] },
];

/**
 * One conformance run. With `split`, the lake has had a schema change: event batches alternate
 * between `events` (version 1) and `events_v2`, and queries read both through a UNION ALL.
 */
function conformance(name: string, split: boolean) {
  describe(name, { skip }, () => {
    let df: DataFusion;
    let d1: TestApp;
    let lake: TestApp;
    let stores: Map<TestApp, EventStore>;

    before(async () => {
      // One frozen clock, so both Workers resolve `-7d` to the same instant.
      mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 5, 15, 30) });
      df = new DataFusion();
      for (const table of ['events', 'identities'] as const)
        await df.request({ op: 'schema', table, fields: LAKE_TABLES[table].fields });
      // A version applies to the whole lake: upgrade creates events_v2 and identities_v2.
      if (split)
        for (const table of ['events', 'identities'] as const)
          await df.request({
            op: 'schema',
            table: `${table}_v2`,
            fields: lakeFields(table, 2, V2),
          });
      // The telemetry tables: at version 1, or only at version 2 when the deployment opted in to
      // telemetry after the schema change (it then has `spans_v2` and no `spans`).
      const telemetryTable = (table: TelemetryTable) => lakeTableName(table, split ? 2 : 1);
      for (const table of TELEMETRY_TABLES)
        await df.request({
          op: 'schema',
          table: telemetryTable(table),
          fields: LAKE_TABLES[table].fields,
        });
      const telemetryStream = (table: TelemetryTable) => ({
        send: async (rows: object[]) => {
          await df.request({ op: 'write', table: telemetryTable(table), rows });
        },
      });
      const sent = { events: 0, identities: 0 };
      const stream = (table: 'events' | 'identities') => ({
        send: async (rows: object[]) => {
          const v2 = split && sent[table]++ % 2 === 1;
          await df.request({
            op: 'write',
            table: v2 ? `${table}_v2` : table,
            rows: v2 && table === 'events' ? rows.map((r) => ({ ...r, locale: 'en-GB' })) : rows,
          });
        },
      });
      const basin = (async (_url: string, init: RequestInit) => {
        const reply = await df.request<{ success: boolean }>({
          op: 'query',
          sql: JSON.parse(String(init.body)).query,
        });
        return Response.json(reply, { status: reply.success ? 200 : 400 });
      }) as typeof fetch;

      // D1 keeps every log record and every trace here, so it has what the lake has.
      d1 = testApp({ GLASS_LOG_MIN_SEVERITY: 'trace' });
      lake = testApp(
        {
          GLASS_STORE: 'lake',
          EVENTS_STREAM: stream('events'),
          IDENTITIES_STREAM: stream('identities'),
          SPANS_STREAM: telemetryStream('spans'),
          LOGS_STREAM: telemetryStream('logs'),
          METRIC_POINTS_STREAM: telemetryStream('metric_points'),
          // No sample: D1 keeps none of these traces, so they are read from the lake.
          GLASS_SPAN_SAMPLE_RATE: '0',
          CF_ACCOUNT_ID: 'acct',
          LAKE_BUCKET: 'lake',
          CF_API_TOKEN: 'tok',
          ...(split ? { LAKE_VERSIONS: '1,2', LAKE_TELEMETRY_VERSIONS: '2' } : {}),
        },
        {
          createStore: (e) => new LakeStore(e, basin, split ? V2 : []),
          createTelemetry: (e) => telemetryStores(e, basin),
        },
      );
      stores = new Map<TestApp, EventStore>([
        [d1, new D1Store(d1.db)],
        [lake, new LakeStore(lake.env, basin, split ? V2 : [])],
      ]);
      const events = fixture(Date.now());
      for (const app of [d1, lake]) {
        // Group types are cached per isolate by project; these two apps share one isolate and project.
        clearGroupTypeCache();
        app.db.sqlite.exec('UPDATE traffic_collection SET started_ms = 1');
        await app.json('POST', '/api/projects', { body: { id: 'acme' } });
        await app.json('PUT', '/api/events/purchase/role', {
          body: { project: 'acme', role: 'conversion' },
        });
        // Purchases are revenue (and subscription payments, for MRR).
        await app.json('PATCH', '/api/settings', {
          body: {
            project: 'acme',
            settings: {
              baseCurrency: 'GBP',
              revenueEvents: [
                {
                  event: 'purchase',
                  amountProperty: 'value',
                  productProperty: 'plan',
                  subscriptionProperty: 'sub',
                },
              ],
            },
          },
        });
        await app.json('POST', '/api/experiments', {
          body: { key: 'checkout-v2', goal: { event: 'purchase' } },
        });
        await app.json('POST', '/api/experiments/checkout-v2/start');
        await app.json('POST', '/api/experiments', {
          body: {
            key: 'checkout-metrics',
            flag: 'checkout-v2',
            metrics: [
              {
                kind: 'mean',
                event: 'purchase',
                math: 'sum',
                property: 'value',
                winsorize: { upper: 95 },
              },
              {
                kind: 'ratio',
                numerator: { event: 'purchase', math: 'sum', property: 'value' },
                denominator: { event: '$pageview' },
              },
              {
                kind: 'funnel',
                steps: [{ event: '$pageview' }, { event: 'purchase' }],
                window: '1d',
              },
              { kind: 'retention', event: '$pageview', from: '1h', to: '2h' },
            ],
            secondary: [{ kind: 'conversion', event: 'signup_completed', within: '1d' }],
            engine: 'frequentist',
            minimumDays: 0,
            minimumExposures: 0,
          },
        });
        await app.json('POST', '/api/experiments/checkout-metrics/start');
        await app.json('POST', '/api/cohorts', {
          body: {
            key: 'engaged',
            name: 'Engaged',
            definition: {
              groups: [
                {
                  match: 'any',
                  conditions: [
                    {
                      type: 'performed',
                      event: '$pageview',
                      count: { op: 'gte', value: 3 },
                      within: '7d',
                    },
                    {
                      type: 'performed_regularly',
                      event: '$pageview',
                      period: 'day',
                      periods: 7,
                      minPeriods: 2,
                    },
                  ],
                },
                { conditions: [{ type: 'not_performed', event: 'purchase', within: '7d' }] },
              ],
            },
          },
        });
        await app.json('POST', '/api/cohorts', {
          body: { key: 'vips', name: 'VIPs', static: true, ids: ['user-1', 'user-3', 'user-5'] },
        });
        // Batches as the SDK sends them, so identities resolve in the same order in both stores.
        for (let i = 0; i < events.length; i += 25) await app.ingest(events.slice(i, i + 25));
        for (const [path, body] of [
          ['/otlp/v1/traces', otlpTraces(Date.now())],
          ['/otlp/v1/logs', otlpLogs(Date.now())],
        ] as const) {
          const res = await app.call('POST', path, {
            headers: { 'Content-Type': 'application/json' },
            body,
          });
          assert.equal(res.status, 200, await res.clone().text());
        }
      }
    });

    after(() => {
      mock.timers.reset();
      df?.close();
    });

    for (const [method, path, body] of READS) {
      it(`${method} ${path}${body ? ` ${JSON.stringify(body)}` : ''}`, async () => {
        const [a, b] = await Promise.all(
          [d1, lake].map(async (app) => {
            const res = await app.call(method, path, body === undefined ? {} : { body });
            const text = await res.text();
            assert.equal(res.status, 200, `${app === d1 ? 'D1' : 'lake'}: ${text.slice(0, 600)}`);
            return JSON.parse(text) as unknown;
          }),
        );
        assert.deepEqual(normalise(b), normalise(a));
      });
    }

    it('counts an entire log alert window using Basin and SQLite and adjusts for lake lag', async () => {
      for (const app of [d1, lake]) {
        const body = {
          project: 'acme',
          name: 'checkout failure',
          service: 'acme',
          metric: 'log_rate',
          threshold: 0,
          windowMinutes: 60,
          log: { minSeverity: 'error', contains: 'payment failed' },
          channels: {},
          shadow: true,
          enabled: false,
        };
        const { id } = await app.json<{ id: string }>('POST', '/api/worker-alerts', { body });
        const check = await app.json<{
          context: { to: number };
          reading: { value: number };
          state: string;
        }>('POST', '/api/worker-alerts/' + id + '/check', { body: { project: 'acme' } });
        assert.equal(check.state, 'firing');
        assert.equal(check.reading.value, 1 / 60);
        assert.ok(check.context.to <= Date.now() - (app === lake ? 120000 : 0));
      }
    });

    it('queries label-filtered metric points on real DataFusion', async () => {
      const point = {
        timeUnixNano: String(BigInt(Date.now() - 5000) * 1000000n),
        asDouble: 3.5,
        attributes: [{ key: 'http.route', value: { stringValue: '/buy' } }],
      };
      const body = {
        resourceMetrics: [
          { scopeMetrics: [{ metrics: [{ name: 'requests', gauge: { dataPoints: [point] } }] }] },
        ],
      };
      const res = await lake.call('POST', '/otlp/v1/metrics', {
        headers: { 'X-Dataflare-Project': 'acme', 'Content-Type': 'application/json' },
        body,
      });
      assert.equal(res.status, 200, await res.clone().text());
      const data = await lake.json<{ points: { value: number }[] }>(
        'GET',
        '/api/observability/metrics?project=acme&source=lake&name=requests&label=http.route&value=%2Fbuy',
      );
      assert.equal(data.points[0]!.value, 3.5);
    });

    it('returns HTTP outcomes only for an explicit request on the full span lake', async () => {
      const path = '/api/reporting-coverage?project=acme&outcomes=http';
      const result = await lake.json<{ httpSource: string; projects: { http: unknown }[] }>(
        'GET',
        path,
      );
      assert.equal(result.httpSource, 'lake');
      assert.deepEqual(
        result.projects.map((p) => p.http),
        [{ observed: 1, failures: 0, unavailable: 0 }],
      );
      assert.equal((await d1.json<{ httpSource: string }>('GET', path)).httpSource, 'unavailable');
    });

    it('compares telemetry that is really there, read from each store', async () => {
      for (const app of [d1, lake]) {
        const source = app === lake ? 'glass.spans' : 'spans';
        const { rows, tables } = await app.json<{ rows: { n: number }[]; tables: string }>(
          'POST',
          '/api/sql',
          {
            body: {
              project: 'acme',
              query: `SELECT COUNT(*) AS n FROM ${source} WHERE project = 'acme' AND start_ms > 0`,
            },
          },
        );
        assert.ok(Number(rows[0]!.n) > 0);
        assert.ok(tables.includes(source));
        const deps = await app.json<{
          edges: { caller: string; callee: string | null; calls: number }[];
        }>('GET', '/api/observability/dependencies?project=acme');
        assert.ok(
          deps.edges.some((e) => e.caller === 'acme' && e.callee === 'edge-kv' && e.calls === 1),
        );
        const linked = await app.json<{ events: { traceId: string; session: string }[] }>(
          'GET',
          '/api/observability/events?project=acme&session_id=dev-0-s0',
        );
        assert.ok(linked.events.some((e) => e.traceId === PLAIN_TRACE));
        const found = await app.json<{ traces: { traceId: string; matches: number }[] }>(
          'GET',
          '/api/observability/traces?project=acme&service=acme&endpoint=pricing&min_ms=40&attribute=http.route&value=%2Fpricing',
        );
        assert.equal(found.traces.length, 1);
        assert.equal(found.traces[0]?.traceId, PLAIN_TRACE);
        assert.equal(found.traces[0]?.matches, 1);
        const filtered = await app.json<LogsResult>(
          'GET',
          '/api/logs?project=acme&attribute=order.id&value=7',
        );
        assert.equal(filtered.logs.length, 1);
      }
      const logs = (app: TestApp) => app.json<LogsResult>('GET', '/api/logs?project=acme&from=-2h');
      const [fromD1, fromLake] = await Promise.all([logs(d1), logs(lake)]);
      assert.equal(fromD1.store, 'd1');
      assert.equal(fromLake.store, 'lake');
      assert.equal(fromLake.logs.length, 8);
      assert.equal(fromLake.logs[0]!.body, '{"msg":"out of memory"}');
      // The lake app's D1 holds only warn and above: the rest can only have come from the lake.
      assert.equal(Number(lake.db.sqlite.prepare('SELECT COUNT(*) AS n FROM logs').get()!.n), 5);
      const trace = (app: TestApp) =>
        app.json<TraceResult>('GET', `/api/observability/traces/${PLAIN_TRACE}?project=acme`);
      const [d1Trace, lakeTrace] = await Promise.all([trace(d1), trace(lake)]);
      assert.equal(d1Trace.store, 'd1');
      assert.equal(lakeTrace.store, 'lake');
      assert.deepEqual(
        lakeTrace.spans.map((s) => [s.name, s.service, s.depth, s.durationMs]),
        [
          ['GET /pricing', 'acme', 0, 42],
          ['kv.get', 'acme', 1, 7],
          ['queue.send', 'acme-worker', 2, 3],
        ],
      );
      assert.equal(Number(lake.db.sqlite.prepare('SELECT COUNT(*) AS n FROM spans').get()!.n), 0);
    });

    it('returns span events from the lake, and says which range it searched for a trace', async () => {
      const found = await lake.json<TraceResult>(
        'GET',
        `/api/observability/traces/${EVENT_TRACE}?project=acme`,
      );
      assert.equal(found.store, 'lake');
      assert.deepEqual(
        found.spans.map((s) => [s.name, s.events ?? null]),
        [
          ['GET /docs', null],
          [
            'render',
            [{ name: 'cache.miss', ts_ms: Date.now() - 299_990, attributes: { tier: 'edge' } }],
          ],
        ],
      );
      // A range the trace did not run in, further than the hour allowed either side.
      const missing = await lake.call(
        'GET',
        `/api/observability/traces/${EVENT_TRACE}?project=acme&from=-9d&to=-8d`,
      );
      assert.equal(missing.status, 404);
      const { hint } = (await missing.json()) as { hint: string };
      assert.match(
        hint,
        /^The lake was searched for spans starting between 2026-10-27T14:30.* and 2026-10-28T16:30/,
      );
      // Another project has no such trace.
      await lake.json('POST', '/api/projects', { body: { id: 'other' } }).catch(() => undefined);
      const elsewhere = await lake.call(
        'GET',
        `/api/observability/traces/${EVENT_TRACE}?project=other`,
      );
      assert.equal(elsewhere.status, 404);
    });

    it('compares revenue that is really there', async () => {
      const r = await d1.json<{ totals: { net: number; mrr: number; customers: number } }>(
        'POST',
        '/api/query',
        {
          body: { kind: 'revenue', from: '-30d' },
        },
      );
      assert.ok(
        r.totals.net > 0 && r.totals.mrr > 0 && r.totals.customers > 1,
        JSON.stringify(r.totals),
      );
    });

    it('runs both product questions and reopens the review query on each storage backend', async () => {
      const ts = Date.now() - 3 * DAY;
      for (const app of [d1, lake]) {
        for (const id of ['levelforge', 'habitplay'])
          await app.json('POST', '/api/projects', { body: { id } });
        const send = (project: string, events: object[]) =>
          app.json('POST', '/api/import', { body: { project, events } });
        await send('levelforge', [
          {
            id: 'question-submission',
            ts,
            distinct_id: 'agent',
            event: 'agent_operation_completed',
            props: {
              operation: 'taskBoard.advance',
              action: 'submit',
              status: 'review',
              task_id: 'task',
              project_id: 'studio',
            },
          },
        ]);
        await send('habitplay', [
          {
            id: 'question-guest',
            ts,
            distinct_id: 'guest',
            event: 'onboarding_completed',
            props: { path: 'guest', first_task_done: true },
          },
          {
            id: 'question-next',
            ts: ts + 1000,
            distinct_id: 'guest',
            event: 'habit_completed',
            props: { status: 'done', surface: 'today' },
          },
        ]);
        const run = (project: string, key: string) =>
          app.json<{ answer: Record<string, number>; dashboard: string }>(
            'GET',
            `/api/product-questions/${key}/run?project=${project}&from=-7d`,
          );
        const review = await run('levelforge', 'review-intake');
        assert.equal(review.answer.distinctTasks, 1);
        const query = new URLSearchParams(new URL(review.dashboard).hash.split('?')[1]).get(
          'query',
        );
        const reopened = await app.json<{ rows: { tasks: number }[] }>('POST', '/api/sql', {
          body: { project: 'levelforge', query },
        });
        assert.equal(reopened.rows[0]?.tasks, 1);
        const habit = await run('habitplay', 'guest-habit-follow-up');
        assert.equal(habit.answer.followedUp, 1);
        assert.equal(habit.answer.eligibleGuests, 1);
      }
    });
    it('batch exports send the same rows from both stores', async () => {
      const exported = new Map<TestApp, Record<string, unknown>[]>();
      for (const app of [d1, lake]) {
        const rows: Record<string, unknown>[] = [];
        configureExports({
          fetch: async (_url, init) => {
            for (const line of String(init?.body).trim().split('\n')) rows.push(JSON.parse(line));
            return new Response('{}');
          },
        });
        await app.json('POST', '/api/exports', {
          body: {
            project: 'acme',
            target: 'http',
            settings: { url: 'https://etl.test/in' },
            from: '-30d',
          },
        });
        // Pages of 2,000, five a tick: enough ticks to finish the window.
        for (let i = 0; i < 5; i++)
          await runExports(app.env, stores.get(app)!, Date.now() + 2 * 3_600_000);
        exported.set(
          app,
          rows.sort((x, y) => String(x.id).localeCompare(String(y.id))),
        );
      }
      const fromD1 = exported.get(d1)!;
      assert.ok(fromD1.length > 100, `${fromD1.length} rows`);
      assert.deepEqual(normalise(exported.get(lake)), normalise(fromD1));
    });
  });
}

conformance('lake conformance', false);
conformance('lake conformance across schema versions', true);
