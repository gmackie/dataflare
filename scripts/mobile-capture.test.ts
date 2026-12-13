import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMobileUsage, stationEnvironment } from '../apps/expo/src/capture.ts';

const dsn = (stage = '') => 'https://' + 'a'.repeat(32) + '@kvwn' + stage + '.gmac.io/12/';
const worker = 'https://observe.gmac.io/';
async function launch(settings: Partial<Parameters<typeof createMobileUsage>[0]>, os = 'ios') {
  const storage: string[] = [];
  const events: {
    project: string;
    event: string;
    props: Record<string, unknown>;
    distinct_id: string;
  }[] = [];
  const { usage, flush, shutdown } = createMobileUsage(
    { dev: false, ...settings },
    {
      platform: { os },
      app: { version: '0.1.3', build: '8' },
      storage: {
        async getItem(k) {
          storage.push(k);
          return 'existing-install';
        },
        async setItem(k) {
          storage.push(k);
        },
        async removeItem(k) {
          storage.push(k);
        },
      },
      async fetch(url, init) {
        assert.equal(url, 'https://observe.gmac.io/e');
        const payload = JSON.parse(String(init.body));
        for (const e of payload.events) events.push({ ...e, project: payload.project });
        return { ok: true, status: 204 };
      },
    },
  );
  usage.open('demo');
  usage.open('live');
  usage.visit('sites', 'live', 'private-tenant');
  usage.connection('live', 'attempted');
  await flush();
  shutdown();
  return { storage, events };
}

test('KVWN and usage agree on the environment, even for an Observe build', async () => {
  for (const [suffix, project, environment] of [
    ['-staging', 'dataflare-staging', 'staging'],
    ['', 'dataflare', 'production'],
  ] as const) {
    assert.equal(stationEnvironment(dsn(suffix)), environment);
    const { events, storage } = await launch({ dsn: dsn(suffix), worker });
    assert.deepEqual(
      events.map((e) => e.event),
      ['app_opened', '$pageview', 'worker_connection'],
    );
    assert.deepEqual(storage, ['dataflare:' + project + ':distinct_id']);
    assert.ok(events.every((e) => e.project === project && e.distinct_id === 'existing-install'));
    assert.ok(!JSON.stringify(events).includes('private-tenant'));
    assert.equal(events[0]?.props.traffic, 'usage');
    assert.equal(events[0]?.props.$app_build, '8');
  }
});
test('both opt-outs, unsupported platform and malformed DSN prevent storage access and traffic', async () => {
  const none = { events: [], storage: [] };
  for (const option of [
    { analytics: 'off' },
    { collection: 'off', analytics: 'verification' },
    { dsn: dsn('-staging').replace('.io/', '.io.invalid/') },
  ])
    assert.deepEqual(await launch({ worker, dsn: dsn('-staging'), ...option }), none);
  assert.deepEqual(await launch({ worker }, 'android'), none);
  assert.deepEqual(await launch({}), none);
});
test('DSN-only opens are transient and omit connection and navigation state', async () => {
  const { storage, events } = await launch({ dsn: dsn('-staging') });
  assert.deepEqual(storage, []);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.event, 'app_opened');
  assert.equal(events[0]?.project, 'dataflare-staging');
  assert.equal(events[0]?.props.mode, undefined);
  assert.equal(events[0]?.props.screen, undefined);
});
test('reports only known distribution channels without changing the destination', async () => {
  for (const channel of ['testflight', 'production', 'internal', 'simulator', 'unknown']) {
    const { events } = await launch({ dsn: dsn('-staging'), worker, channel });
    assert.equal(events[0]?.project, 'dataflare-staging');
    assert.equal(events[0]?.props.$app_channel, channel === 'unknown' ? null : channel);
  }
});
test('development and verification traffic are excluded from usage', async () => {
  for (const build of [{ dev: true, worker }, { analytics: 'verification' }]) {
    const { events } = await launch(build);
    assert.equal(events.length, 3);
    assert.ok(events.every((e) => e.project === 'dataflare' && e.props.traffic === 'verification'));
  }
});
