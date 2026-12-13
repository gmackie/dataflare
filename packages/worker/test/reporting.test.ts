import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { ProjectReporting } from '@dataflare/core/insights/reporting';
import { DAY_MS } from '@dataflare/core/time';
import { bucketOf } from '../src/stores/telemetry-d1.ts';
import { READ, testApp, wire } from './harness.ts';

const path = '/api/reporting-coverage';
type Report = { projects: ProjectReporting[]; totals: Record<string, number> };
it('reports actual emitters across web, native and backend, separating verification and missing signals', async () => {
  const t = testApp();
  for (const id of ['shop', 'shop-staging', 'quiet'])
    await t.json('POST', '/api/projects', { body: { id } });
  const to = bucketOf(Date.now());
  const day = to - DAY_MS;
  const latest = to - 600000;
  const add = async (
    lib: string,
    os: string,
    ts = latest,
    props = {},
    event = 'opened',
    project = 'shop',
  ) => {
    const sent = await t.call('POST', '/api/import', {
      headers: { 'Content-Type': 'application/json' },
      body: {
        project,
        lib,
        events: [wire(event, { ts, props, context: { os } })],
      },
    });
    assert.equal(sent.status, 200);
  };
  await add('web/1', 'iOS', day);
  const release = { $os: 'ios', $app_build: '5', $app_version: '1.0', $app_channel: 'production' };
  await add('react-native/1', 'Other', latest, release);
  await add('react-native/1', 'iOS', latest, { ...release, $app_channel: 'testflight' });
  await add('react-native/1', 'iOS', latest, { ...release, $app_build: ' ' });
  await add('react-native/1', 'iOS', latest, { ...release, $app_channel: null });
  await add('react-native/1', 'Android', day - 1000);
  await add('react-native/1', 'Android', latest, { traffic: 'verification' });
  await add('react-native/1', 'other');
  await add('worker/api', 'Linux', latest, { surface: 'web' });
  await add('mono-browser', 'Android');
  await add('mcp', '', latest, {}, 'onboarding_verified');
  await add('web/1', 'Android', latest, {}, 'opened', 'shop-staging');
  await add('web/1', 'Android', day - DAY_MS - 1000);
  const db = t.db.sqlite;
  db.prepare(
    "INSERT INTO span_metrics (project,service,name,bucket,count,errors) VALUES ('shop','api','private',?,20,3)",
  ).run(latest);
  db.prepare(
    "INSERT INTO log_metrics (project,service,severity,bucket,count) VALUES ('shop','api','info',?,44)",
  ).run(day - 300000);
  db.prepare(
    "INSERT INTO metric_rollups (project,bucket,name,series,samples,counts,time_ns,start_ns,seen) VALUES ('shop',?,'private','{}',4,'[]','0','0','[]')",
  ).run(latest);
  const report = await t.json<Report>('GET', path, { key: READ });
  assert.equal(report.projects.length, 3);
  assert.equal(report.totals.web, 2);
  assert.equal(report.totals.android, 0);
  const p = report.projects.find((x) => x.project === 'shop')!;
  assert.deepEqual(p.stopped, ['android', 'logs']);
  const s = p.signals;
  assert.deepEqual(s.web, { count: 2, previous: 0, lastSeen: latest });
  assert.deepEqual(
    [s.ios.count, s.android.previous, s.probes.count, s.server.count, s.other.count],
    [3, 1, 2, 1, 1],
  );
  assert.equal(p.failedRequests, 3);
  assert.deepEqual([s.ios.withBuild, s.ios.productionBuild, s.testBuilds.count], [2, 1, 1]);
  assert.deepEqual([s.requests.count, s.logs.previous, s.metrics.count], [20, 44, 4]);
  assert.equal(report.projects.find((x) => x.project === 'quiet')!.signals.web.lastSeen, null);
  assert.ok(!JSON.stringify(report).includes('private'));
  const rpc = await t.json<{ result: { structuredContent: Report } }>('POST', '/mcp', {
    key: READ,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'reporting_coverage', arguments: { project: 'shop' } },
    },
  });
  assert.deepEqual(rpc.result.structuredContent.projects, [p]);
  assert.equal((await t.call('GET', path, { key: null })).status, 401);
  assert.equal((await t.call('GET', path + '?project=missing')).status, 404);
  assert.equal((await t.call('GET', path + '?from=-30d')).status, 400);
});
