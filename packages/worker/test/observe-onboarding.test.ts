import assert from 'node:assert/strict';
import { it } from 'node:test';
import { observeKey, type Target } from '@dataflare/core/observe';

import { ADMIN, READ, type TestApp, testApp } from './harness.ts';

const project = 'nathan-staging';
const staging = { project, stage: 'staging' } as const;
const production = { project: 'nathan', stage: 'production' } as const;
const target: Target = {
  ...staging,
  app: 'nathan',
  worker: 'nathan-stg-auth',
  variable: 'NATHAN_DATAFLARE_SERVER_KEY',
  routes: ['health', 'admin-mcp', 'studio', 'sign-in', 'auth', 'other'],
  events: ['onboarding_verified'],
};
const prod: Target = { ...target, ...production, worker: 'nathan-prod-auth' };
const approved = {
  GLASS_PUBLIC_URL: 'https://observe.gmac.io',
  GLASS_OBSERVE_TARGETS: JSON.stringify([target]),
};
const message = (name: string, args: object = staging) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const ensure = 'ensure_trace_project';
const verify = 'verify_trace_project';
const ingest = '/otlp/v1/traces';
const grant = await observeKey(ADMIN, target, 'onboard');
const traces = await observeKey(ADMIN, target, 'traces');
const secretText = 'private-exception-and-user';
const headers = { 'Content-Type': 'application/json', 'X-Dataflare-Project': project };

function resource(service = project, name = 'auth', code = 503, id = 'a') {
  const now = Date.now() - 2000;
  return {
    resource: {
      attributes: [
        { key: 'service.name', value: { stringValue: service } },
        { key: 'host', value: { stringValue: secretText } },
      ],
    },
    scopeSpans: [
      {
        spans: [
          {
            traceId: id.repeat(32),
            spanId: id.repeat(16),
            kind: 2,
            name,
            startTimeUnixNano: now + '000000',
            endTimeUnixNano: now + 35 + '000000',
            status: { code: 2, message: secretText },
            events: [{ name: secretText }],
            attributes: [
              { key: 'http.response.status_code', value: { intValue: String(code) } },
              { key: 'email', value: { stringValue: secretText } },
            ],
          },
        ],
      },
    ],
  };
}

function exportSpans(t: TestApp, resources: unknown[], key = traces, header = project) {
  return t.call('POST', ingest, {
    key,
    headers: { ...headers, 'X-Dataflare-Project': header },
    body: { resourceSpans: resources },
  });
}

async function rpc(t: TestApp, name: string, args: object = staging, key = grant) {
  const r = await t.json<{
    result: { isError?: boolean; structuredContent: Record<string, unknown> };
  }>('POST', '/mcp', { body: message(name, args), key });
  return r.result;
}

it('limits a grant to onboarding tools and one reviewed stage, with no fallback to ambient access', async () => {
  const t = testApp(approved);
  const req = (key: string | null, body: object) => t.call('POST', '/mcp', { body, key });
  assert.equal((await req(null, message(ensure))).status, 401);
  assert.equal((await req(grant + 'x', message(ensure))).status, 401);
  assert.equal(
    (await req(await observeKey(ADMIN, prod, 'onboard'), message(ensure, production))).status,
    403,
  );
  assert.equal((await rpc(t, ensure, staging, READ)).isError, true);
  assert.equal((await rpc(t, ensure, production, ADMIN)).isError, true);
  for (const [name, args] of [
    ['sql', staging],
    ['list_projects', staging],
    ['unknown', staging],
    [ensure, production],
    [ensure, { ...staging, variable: secretText }],
  ] as const)
    assert.equal((await rpc(t, name, args)).isError, true);
  const batch = await req(grant, [
    { jsonrpc: '2.0', id: 1, method: 'initialize' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    message(ensure),
    message('list_projects'),
  ]);
  const results = (await batch.json()) as {
    result: { tools: { name: string }[]; isError?: boolean };
  }[];
  assert.deepEqual(
    results[1]!.result.tools.map((x) => x.name),
    [
      'capture_event',
      'verify_events',
      'list_onboarding_targets',
      'plan_trace_project',
      'onboard_trace_project',
      ensure,
      verify,
    ],
  );
  assert.equal(results[3]!.result.isError, true);
  assert.equal((await t.call('GET', '/api/projects', { key: grant })).status, 401);
  assert.equal((await exportSpans(t, [resource()], grant)).status, 401);
  assert.equal((await req(traces, message(ensure))).status, 401);
  assert.equal((await t.call('POST', '/api/import', { key: traces, body: {} })).status, 401);
  assert.equal((await t.call('POST', '/otlp/v1/logs', { key: traces, body: {} })).status, 401);
  const audit = t.db.sqlite.prepare('SELECT * FROM audit_log').all();
  assert.equal(audit.length, 1);
  assert.equal(audit[0]!.actor, 'observe-nathan-staging');
  for (const value of [grant, traces, secretText, ADMIN])
    assert.ok(!JSON.stringify(audit).includes(value));
  t.env.GLASS_OBSERVE_TARGETS = undefined;
  assert.equal((await req(grant, message(ensure))).status, 403);
});

it('preserves existing settings and fails closed on ambiguous Worker assignments', async () => {
  const t = testApp(approved);
  assert.ok((await rpc(t, verify)).isError);
  await t.json('POST', '/api/projects', {
    body: { id: project, name: 'existing', allowed_origins: ['https://example.org'] },
  });
  const row = () => t.db.sqlite.prepare('SELECT * FROM projects WHERE id=?').get(project);
  assert.ok((await rpc(t, ensure)).isError);
  t.db.sqlite
    .prepare('UPDATE projects SET settings=?')
    .run(JSON.stringify({ worker: target.worker, timezone: 'UTC' }));
  const before = row();
  assert.deepEqual((await rpc(t, ensure)).structuredContent, {
    ...staging,
    worker: target.worker,
    app: target.app,
    variable: target.variable,
    created: false,
    endpoint: approved.GLASS_PUBLIC_URL + ingest,
  });
  assert.deepEqual(row(), before);
  assert.equal((await rpc(t, 'plan_trace_project')).structuredContent.projectState, 'matched');
  assert.equal((await rpc(t, verify, staging, READ)).structuredContent.received, false);
  t.env.GLASS_OBSERVE_TARGETS = '{';
  assert.equal((await t.call('POST', '/mcp', { body: message(ensure), key: grant })).status, 503);
  t.env.GLASS_OBSERVE_TARGETS = JSON.stringify([target, target]);
  assert.equal((await t.call('POST', '/mcp', { body: message(ensure), key: grant })).status, 503);
});

it('rejects mixed batches before any writes and isolates production even when separately approved', async () => {
  const t = testApp({ ...approved, GLASS_OBSERVE_TARGETS: JSON.stringify([target, prod]) });
  await rpc(t, ensure);
  const prodGrant = await observeKey(ADMIN, prod, 'onboard');
  const prodTrace = await observeKey(ADMIN, prod, 'traces');
  assert.ok((await rpc(t, ensure, production, prodGrant)).structuredContent);
  const conflict = resource();
  conflict.resource.attributes.push({ key: 'dataflare.project', value: { stringValue: 'nathan' } });
  for (const other of [conflict, resource('nathan')])
    assert.equal((await exportSpans(t, [resource(), other])).status, 403);
  assert.equal((await exportSpans(t, [resource(project, secretText)])).status, 400);
  assert.equal((await exportSpans(t, [resource(project, 'auth', 602)])).status, 400);
  assert.equal((await exportSpans(t, [resource()], traces, '')).status, 403);
  assert.equal((await exportSpans(t, [resource()], prodTrace)).status, 403);
  assert.equal((await exportSpans(t, [resource('nathan')], traces, 'nathan')).status, 403);
  assert.equal((await exportSpans(t, [resource('nathan')], prodTrace, 'nathan')).status, 200);
  assert.equal(
    t.db.sqlite.prepare('SELECT count(*) AS n FROM span_metrics WHERE project=?').get(project)?.n,
    0,
  );
  assert.equal(
    t.db.sqlite.prepare('SELECT count(*) AS n FROM span_metrics WHERE project=?').get('nathan')?.n,
    1,
  );
});

it('checks receipt independently of delivery and returns only route rollups and safe sampled attributes', async () => {
  const t = testApp(approved);
  await rpc(t, ensure);
  assert.equal((await rpc(t, verify)).structuredContent.received, false);
  assert.equal(
    (await exportSpans(t, [resource(), resource(project, 'auth', 302, 'b')])).status,
    200,
  );
  assert.ok(!JSON.stringify(t.db.sqlite.prepare('SELECT * FROM spans').all()).includes(secretText));
  t.env.GLASS_SPAN_SAMPLE_RATE = '0';
  assert.equal((await exportSpans(t, [resource(project, 'health', 200, 'c')])).status, 200);
  await exportSpans(t, [resource('wrong'), resource(project, secretText)], ADMIN);
  const r = (await rpc(t, verify)).structuredContent;
  assert.equal(r.received, true);
  assert.ok(!JSON.stringify(r).includes(secretText));
  assert.ok(Array.isArray(r.routes));
  assert.equal(r.routes.length, 2);
  const [health, auth] = r.routes;
  assert.equal(health.sample, null);
  assert.equal(health.requests, 1);
  assert.equal(auth.route, 'auth');
  assert.deepEqual([auth.requests, auth.errors, auth.nonErrors], [2, 1, 1]);
  assert.ok(auth.latencyMs.median > 0 && auth.latencyMs.p99 >= auth.latencyMs.median);
  assert.deepEqual(Object.keys(auth.sample), ['http.response.status_code']);
});

it('serves scoped discovery, MCP Apps and streamed progress on the existing endpoint', async () => {
  const t = testApp({ ...approved, GLASS_OBSERVE_TARGETS: JSON.stringify([target, prod]) });
  const request = (body: object, headers: Record<string, string> = {}) =>
    t.call('POST', '/mcp', { body, key: grant, headers });
  const method = (method: string, params = {}) => ({ id: 1, jsonrpc: '2.0', method, params });
  assert.equal(
    (await request(method('initialize'), { Origin: 'https://untrusted.invalid' })).status,
    403,
  );
  assert.equal(
    (await request(method('initialize'), { 'MCP-Protocol-Version': 'invalid' })).status,
    400,
  );
  const discovery = (await rpc(t, 'list_onboarding_targets', {})).structuredContent;
  assert.ok(Array.isArray(discovery.targets));
  assert.deepEqual(
    discovery.targets.map((t) => t.project),
    [project],
  );
  assert.ok((await rpc(t, ensure, production)).isError);
  assert.ok((await rpc(t, ensure, { project, stage: 'production' })).isError);
  const list = (await (await request(method('tools/list'))).json()) as {
    result: { tools: { name: string; _meta?: { ui: { resourceUri: string } } }[] };
  };
  const uri = list.result.tools.find((t) => t.name === 'verify_events')?._meta?.ui.resourceUri;
  assert.equal(uri, 'ui://dataflare/onboarding.html');
  assert.match(await (await request(method('resources/list'))).text(), /profile=mcp-app/);
  assert.match(await (await request(method('resources/read', { uri }))).text(), /ui\/initialize/);
  assert.match(
    await (await request(method('resources/read', { uri: 'unknown' }))).text(),
    /-32002/,
  );
  assert.match(
    await (await request(method('resources/templates/list'))).text(),
    /resourceTemplates/,
  );
  const msg = message('plan_trace_project');
  const res = await request(
    { ...msg, params: { ...msg.params, _meta: { progressToken: 55 } } },
    { Accept: 'application/json, text/event-stream' },
  );
  assert.equal(res.headers.get('Content-Type'), 'text/event-stream');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  const frames = (await res.text())
    .split('\n')
    .filter((l) => l.startsWith('data: '))
    .map((l) => JSON.parse(l.slice(6)));
  assert.equal(frames[0].method, 'notifications/progress');
  assert.equal(frames[1].params.progressToken, 55);
  assert.equal(frames[2].result.structuredContent.projectState, 'absent');
  assert.equal(frames[2].result.structuredContent.delivery, 'unconfigured');
  assert.equal((await request({ ...message(ensure), id: undefined })).status, 202);
  assert.equal(t.db.sqlite.prepare('SELECT * FROM projects').get(), undefined);
});

it('records only approved verification events and counts unique IDs without exposing other events', async () => {
  const t = testApp(approved);
  const args = { ...staging, event: 'onboarding_verified', id: crypto.randomUUID() };
  assert.ok((await rpc(t, 'capture_event', args)).isError);
  assert.ok((await rpc(t, 'verify_events')).isError);
  await rpc(t, ensure);
  assert.equal((await rpc(t, 'verify_events')).structuredContent.received, false);
  for (const input of [
    { ...args, props: { token: secretText } },
    { ...args, event: secretText },
    { ...args, ...production },
  ])
    assert.ok((await rpc(t, 'capture_event', input)).isError);
  assert.ok((await rpc(t, 'capture_event', args, READ)).isError);
  await rpc(t, 'capture_event', args);
  await rpc(t, 'capture_event', args);
  const r = (await rpc(t, 'verify_events')).structuredContent;
  assert.equal(r.received, true);
  assert.ok(Array.isArray(r.events));
  assert.equal(r.events[0].count, 1);
  assert.equal(r.events[0].event, args.event);
  assert.ok(!JSON.stringify(r).includes(args.id));
  assert.ok(
    !JSON.stringify(t.db.sqlite.prepare('SELECT * FROM audit_log').all()).includes(secretText),
  );
});

const credential = 'nathan-staging-dataflare-traces';
const binding = {
  credential,
  id: credential + '-forgegraph',
  destination: 'forgegraph-stage-secret:nathan/staging/' + target.variable,
};
const version = { id: 'v1', credential };
const delivered = {
  binding: binding.id,
  credential,
  destination: binding.destination,
  versionId: version.id,
  status: 'delivered',
};
const onboard = 'onboard_trace_project';

function vault() {
  const state = {
    bindings: [binding],
    latest: null as typeof version | null,
    receipts: [] as (typeof delivered)[],
    writes: [] as string[],
    fail: '',
    retrievableBy: [] as string[],
  };
  const api = async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url).replace('https://keys.gmac.io/api/llavero/agent/', '');
    assert.equal(init?.redirect, 'manual');
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer ' + secretText);
    if (path === 'bindings') return Response.json({ bindings: state.bindings });
    if (path === 'credentials')
      return Response.json({
        credentials: [
          {
            ref: credential,
            latestVersion: state.latest,
            versions: state.latest ? 1 : 0,
            retrievableBy: state.retrievableBy,
          },
        ],
      });
    if (path === 'receipts') return Response.json({ receipts: state.receipts });
    assert.equal(init?.method, 'POST');
    state.writes.push(path);
    if (path === 'credentials/' + credential + '/versions') {
      assert.deepEqual(JSON.parse(String(init?.body)), { value: traces });
      state.latest = version;
      if (state.fail === 'intake') throw new Error(traces);
      return Response.json({ version, debug: traces });
    }
    assert.equal(path, 'bindings/' + binding.id + '/deliver');
    assert.deepEqual(JSON.parse(String(init?.body)), { versionId: version.id });
    if (state.fail === 'response') return new Response(secretText, { status: 502 });
    state.receipts.push(delivered);
    if (state.fail === 'timeout') throw new Error(secretText);
    return Response.json({ receipt: delivered, debug: secretText });
  };
  const t = testApp({ ...approved, GLASS_LLAVERO_TOKEN: secretText });
  const call = async (name = onboard) => {
    const res = await rpc(t, name);
    for (const value of [traces, secretText, grant, ADMIN])
      assert.ok(!JSON.stringify(res).includes(value));
    return res.structuredContent.delivery;
  };
  return { state, api, t, call };
}

it('refuses a Llavero redirect before intake even if the body describes a valid binding', async ({
  mock,
}) => {
  const { call, t } = vault();
  t.env.GLASS_LLAVERO_ACCESS_ID = 'client';
  t.env.GLASS_LLAVERO_ACCESS_SECRET = 'secret';
  const requests: Array<[string, RequestRedirect | undefined]> = [];
  mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push([String(url), init?.redirect]);
    return Response.json(
      { bindings: [binding] },
      { status: 307, headers: { Location: 'https://other.invalid/' } },
    );
  });
  assert.equal(await call(), 'unconfirmed');
  assert.deepEqual(requests, [['https://keys.gmac.io/api/llavero/agent/bindings', 'manual']]);
  assert.equal(t.db.sqlite.prepare('SELECT 1 FROM trace_delivery').get(), undefined);
});

it('pins the binding, credential and destination before sending anything', async ({ mock }) => {
  const { state, call, api, t } = vault();
  mock.method(globalThis, 'fetch', api);
  state.bindings = [
    { ...binding, destination: binding.destination.replace('staging', 'production') },
  ];
  assert.equal(await call(), 'binding_required');
  state.bindings = [binding, binding];
  assert.equal(await call(), 'binding_required');
  state.bindings = [binding];
  state.retrievableBy = ['someone'];
  assert.equal(await call(), 'binding_required');
  state.retrievableBy = [];
  state.latest = version;
  assert.equal(await call(), 'conflict');
  t.env.GLASS_LLAVERO_ACCESS_ID = 'client';
  assert.equal(await call(), 'unconfirmed');
  assert.deepEqual(state.writes, []);
});

it('uses one version and one delivery, reads back a lost reply and never exposes provider data', async ({
  mock,
}) => {
  const { state, call, api, t } = vault();
  mock.method(globalThis, 'fetch', api);
  t.env.GLASS_LLAVERO_ACCESS_ID = 'client';
  t.env.GLASS_LLAVERO_ACCESS_SECRET = 'secret';
  assert.equal(await call('plan_trace_project'), 'missing');
  state.fail = 'timeout';
  assert.equal(await call(), 'unconfirmed');
  assert.equal(await call(verify), 'confirmed');
  assert.equal(await call(), 'confirmed');
  state.latest = { ...version, id: 'v2' };
  assert.equal(await call(), 'conflict');
  assert.equal(state.writes.length, 2);
  const data = JSON.stringify(
    ['audit_log', 'trace_delivery'].map((table) =>
      t.db.sqlite.prepare('SELECT * FROM ' + table).all(),
    ),
  );
  for (const value of [traces, secretText, grant, ADMIN]) assert.ok(!data.includes(value));
  assert.match(data, /trace_delivery/);
});

it('serializes simultaneous requests and blocks unknown intake or delivery status', async ({
  mock,
}) => {
  const { state, call, api } = vault();
  mock.method(globalThis, 'fetch', api);
  const results = await Promise.all([call(), call()]);
  assert.ok(results.includes('confirmed'));
  assert.equal(state.writes.length, 2);
  state.receipts = [{ ...delivered, versionId: 'wrong' }];
  assert.equal(await call(), 'reconciliation_required');
  assert.equal(state.writes.length, 2);
});

for (const failure of ['intake', 'response']) {
  it('never replays ambiguous ' + failure, async ({ mock }) => {
    const { state, call, api } = vault();
    mock.method(globalThis, 'fetch', api);
    state.fail = failure;
    assert.equal(await call(), 'unconfirmed');
    assert.equal(await call(), 'reconciliation_required');
    assert.equal(state.writes.length, failure === 'intake' ? 1 : 2);
  });
}
