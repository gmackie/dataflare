import assert from 'node:assert/strict';
import { it } from 'node:test';
import { DAY_MS } from '@dataflare/core/time';
import { expireTelemetry } from '../src/observability/retention.ts';
import { READ, testApp } from './harness.ts';

const config = { GLASS_MOBILE_COUNTERS: 'school:parent:store,school:driver:store' };
const body = { project: 'school', app: 'parent', platform: 'ios', channel: 'store' };
const send = { body, key: null, headers: { 'Content-Type': 'application/json' } };
const route = '/mobile-launch';
const report = '/api/mobile-launches?project=school';

it('increments only fixed daily counters and reads them through scoped API and MCP', async () => {
  const t = testApp(config);
  await t.json('POST', '/api/projects', { body: { id: 'school' } });
  await t.json('POST', '/api/projects', { body: { id: 'other' } });
  for (const extra of [{}, {}, { app: 'driver', platform: 'android' }]) {
    assert.equal(
      (await t.call('POST', route, { ...send, body: { ...body, ...extra } })).status,
      204,
    );
  }
  const db = t.db.sqlite;
  for (const table of ['events', 'persons', 'identities'])
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table).get()?.n, 0);
  assert.equal((await t.call('GET', report, { key: null })).status, 401);
  assert.equal((await t.call('GET', '/api/mobile-launches?project=missing')).status, 404);
  const read = await t.json<{ counts: unknown[] }>('GET', report, { key: READ });
  const day_ms = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  assert.deepEqual(read.counts, [
    { day_ms, app: 'driver', platform: 'android', channel: 'store', launches: 1 },
    { day_ms, app: 'parent', platform: 'ios', channel: 'store', launches: 2 },
  ]);
  const rpc = await t.json<{ result: { structuredContent: unknown } }>('POST', '/mcp', {
    key: READ,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'mobile_launches', arguments: { project: 'school' } },
    },
  });
  assert.deepEqual(rpc.result.structuredContent, read);
  assert.deepEqual(
    (await t.json<{ counts: unknown[] }>('GET', '/api/mobile-launches?project=other')).counts,
    [],
  );
  await expireTelemetry(t.env, Date.now() + 8 * DAY_MS);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mobile_launch_counts').get()?.n, 0);
});
it('rejects disabled destinations, staging substitutions, browser requests and arbitrary properties', async () => {
  const t = testApp(config);
  assert.equal((await t.call('POST', route, send)).status, 403);
  await t.json('POST', '/api/projects', { body: { id: 'school' } });
  for (const extra of [
    { user: 'private' },
    { platform: 'web' },
    { count: 200 },
    { timestamp: 1 },
    { app: 'random' },
    { project: 'school-staging' },
    { channel: 'beta' },
  ]) {
    const r = await t.call('POST', route, { ...send, body: { ...body, ...extra } });
    assert.ok([400, 403].includes(r.status));
    assert.ok(!(await r.text()).includes('private'));
  }
  for (const key of ['Origin', 'Cookie', 'Authorization', 'Referer']) {
    const headers = { ...send.headers, [key]: 'private' };
    assert.equal((await t.call('POST', route, { ...send, headers })).status, 403);
  }
  assert.equal((await t.call('POST', route + '?uid=private', send)).status, 403);
  assert.equal((await t.call('POST', route, { ...send, headers: {} })).status, 415);
  assert.equal(
    (
      await t.call('POST', route, {
        ...send,
        headers: { ...send.headers, 'Content-Length': '300' },
      })
    ).status,
    413,
  );
  assert.equal((await t.call('POST', route, { ...send, body: 'x'.repeat(257) })).status, 413);
  t.env.GLASS_MOBILE_COUNTERS = undefined;
  assert.equal((await t.call('POST', route, send)).status, 403);
  assert.equal(t.db.sqlite.prepare('SELECT COUNT(*) n FROM mobile_launch_counts').get()?.n, 0);
});
