/**
 * End to end: a real browser browses the demo site with the real SDK, the real
 * Worker ingests it (on Node, via the dev server), and we check the results
 * through the API and the dashboard.
 *
 * Run with `pnpm test:e2e` (builds first). Screenshots go to test-results/.
 */

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { type Browser, type BrowserContext, chromium } from 'playwright';
import { sha256Hex } from '../packages/core/src/hash.ts';
import type { Dataflare } from '../packages/web/src/client.ts';
import { wire } from '../packages/worker/test/harness.ts';
import { type DevServer, startDevServer } from '../packages/worker/test/server.ts';
import { assertRendersFrames } from './render-check.ts';

// Headless Chromium says "HeadlessChrome", which Dataflare filters as a bot; look like a real browser.
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SHOTS = new URL('../test-results/', import.meta.url).pathname;

let server: DevServer;
let browser: Browser;
let context: BrowserContext;

async function api<T = Record<string, unknown>>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(`${server.glassUrl}${path}`, {
    method,
    headers: { Authorization: 'Bearer dev-admin-key', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${JSON.stringify(data)}`);
  return data as T;
}

async function eventually<T>(
  fn: () => Promise<T>,
  check: (v: T) => boolean,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const start = Date.now();
  let last: T;
  do {
    last = await fn();
    if (check(last)) return last;
    await new Promise((r) => setTimeout(r, 250));
  } while (Date.now() - start < timeoutMs);
  throw new Error(`Timed out waiting for ${label}: ${JSON.stringify(last).slice(0, 500)}`);
}

describe('Dataflare end to end', { timeout: 120_000 }, () => {
  before(async () => {
    mkdirSync(SHOTS, { recursive: true });
    server = await startDevServer({ port: 0, demoPort: 0, memory: true });
    // Set the UA for the whole browser: context overrides don't apply to sendBeacon requests.
    browser = await chromium.launch({ args: [`--user-agent=${UA}`] });
    context = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 860 } });
    // Every click below waits for animation frames: stop here, with the fix, if there are none.
    const probe = await context.newPage();
    await assertRendersFrames(probe);
    await probe.close();
    // A 50/50 flag on the home page call to action.
    await api('PUT', '/api/flags/new-cta', {
      project: 'demo',
      rollout: 100,
      variants: [
        { key: 'control', weight: 50 },
        { key: 'test', weight: 50 },
      ],
    });
  });

  after(async () => {
    await browser?.close();
    await server?.close();
  });

  it('captures a real browsing session', async () => {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(`${server.demoUrl}/?utm_source=e2e&utm_campaign=launch`);
    await page.waitForFunction(
      () => (window as unknown as { glass?: { flags(): object } }).glass?.flags !== undefined,
    );
    await page.waitForTimeout(500); // flags load, exposure is logged
    await page.click('#cta a');
    await page.waitForURL('**/pricing');
    await page.click('text=Choose Team');
    await page.waitForURL('**/signup?plan=team');
    await page.fill('#email', 'ada@example.com');
    await page.click('button[type=submit]');
    await page.waitForURL('**/app');
    await page.waitForTimeout(300);
    await page.click('#pay');
    await page.click('#pay');
    await page.click('#pay');
    await page.waitForTimeout(300);
    // Leave the way a visitor does: pagehide sends the last events and replay chunk.
    // (Closing the tab outright can tear the page down before its handlers run.)
    await page.goto('about:blank');
    await page.close();
    assert.ok(
      errors.some((e) => e.includes('number')),
      'the demo button throws, as designed',
    );

    const events = await eventually(
      () => api<{ events: { event: string; count: number }[] }>('GET', '/api/events?project=demo'),
      (r) =>
        ['signup_completed', 'plan_selected', '$exception', '$pageview'].every((name) =>
          r.events.some((e) => e.event === name),
        ),
      'events',
    );
    const count = (name: string) => events.events.find((e) => e.event === name)?.count ?? 0;
    assert.equal(count('$pageview'), 4);
    assert.equal(count('signup_completed'), 1);
    assert.ok(count('$exception') >= 1);
  });

  it('answers questions about it through the API', async () => {
    const web = await api<{
      totals: { visitors: number; pageviews: number; sessions: number };
      breakdowns: { utm_source: { value: string }[] };
    }>('POST', '/api/query', { kind: 'web', project: 'demo', from: '-1h' });
    assert.equal(web.totals.visitors, 1);
    assert.equal(web.totals.pageviews, 4);
    assert.equal(web.totals.sessions, 1);
    assert.equal(web.breakdowns.utm_source[0]!.value, 'e2e');

    const funnel = await api<{ steps: { count: number }[] }>('POST', '/api/query', {
      kind: 'funnel',
      project: 'demo',
      from: '-1h',
      steps: [
        { event: '$pageview', filters: [{ property: 'path', value: '/pricing' }] },
        { event: 'plan_selected', filters: [{ property: 'plan', value: 'team' }] },
        { event: 'signup_completed' },
      ],
    });
    assert.deepEqual(
      funnel.steps.map((s) => s.count),
      [1, 1, 1],
    );

    const person = await api<{
      identified: boolean;
      properties: { plan: string };
      recentEvents: unknown[];
    }>('GET', '/api/persons/user-ada?project=demo');
    assert.equal(person.identified, true);
    assert.equal(person.properties.plan, 'team');
    assert.ok(person.recentEvents.length >= 6, 'events before signup are attributed to the person');

    const sql = await api<{ rows: { n: number }[] }>('POST', '/api/sql', {
      project: 'demo',
      query: "SELECT COUNT(*) AS n FROM events WHERE event = '$exposure'",
    });
    assert.ok(sql.rows[0]!.n >= 1, 'reading the flag recorded an exposure');
  });

  it('records the session and summarises it as text', async () => {
    const list = await eventually(
      () =>
        api<{ replays: { session: string; errors: number; clicks: number }[] }>(
          'GET',
          '/api/replays?project=demo',
        ),
      (r) => r.replays.length > 0 && r.replays[0]!.errors > 0,
      'replay with errors',
    );
    const session = list.replays[0]!.session;
    const recording = await eventually(
      () =>
        api<{ events: { type: number }[] }>('GET', `/api/replays/${session}/events?project=demo`),
      (r) => r.events.filter((e) => e.type === 4).length >= 4,
      'one recorded page per page load',
    );
    assert.ok(recording.events.length > 10);
    const summary = await eventually(
      () =>
        api<{
          transcript: string;
          stats: {
            clicks: number;
            errors: number;
            pages: number;
            failedRequests: number;
            consoleErrors: number;
          };
        }>('GET', `/api/replays/${session}/summary?project=demo`),
      (r) => r.stats.failedRequests > 0 && r.stats.consoleErrors > 0,
      'the failed billing request and its console error',
    );
    assert.match(summary.transcript, /Viewed \/pricing/);
    // Every click is labelled from the page it happened on, including the ones that navigate away,
    // and including the call to action the flag rewrites after load (rrweb records it as a mutation).
    const clicks = summary.transcript
      .split('\n')
      .map((l) => l.slice(6).replace(/ · .*$/, ''))
      .filter((l) => /^(Rage-)?[Cc]licked /.test(l));
    assert.match(clicks[0] ?? '', /^Clicked "(See pricing|Start your free trial)" \(link\)$/); // the new-cta flag picks the text
    assert.deepEqual(clicks.slice(1), [
      'Clicked "Choose Team" (button)',
      'Clicked "Create account" (button)',
      'Rage-clicked "Upgrade now" (button) ×3',
    ]);
    assert.match(
      summary.transcript,
      /Rage-clicked "Upgrade now" \(button\) ×3 · #pay \[.*an error followed\]/,
    );
    assert.match(summary.transcript, /ERROR TypeError/);
    assert.match(summary.transcript, /Request failed: POST http:\/\/[^ ]+\/api\/billing → 404/);
    assert.doesNotMatch(summary.transcript, /plan=pro/, 'query strings are not recorded');
    assert.match(summary.transcript, /Console error: Billing request failed: 404/);
    assert.match(summary.transcript, /Event signup_completed \(plan="team"\)/);

    const shot = await api<{ screen: string }>(
      'GET',
      `/api/replays/${session}/snapshot?project=demo&at=00:00`,
    );
    assert.match(shot.screen, /# Inkwell/);
    const found = await api<{ replays: { session: string }[] }>(
      'GET',
      '/api/replays?project=demo&has=rage_clicks,failed_requests&url=/app',
    );
    assert.deepEqual(
      found.replays.map((r) => r.session),
      [session],
    );
  });

  it('shows it in the dashboard', async () => {
    const page = await context.newPage();
    await page.goto(`${server.glassUrl}/app`);
    await page.fill('input[type=password]', 'dev-admin-key');
    await page.click('text=Open dashboard');
    await page.waitForSelector('.kpis');
    const visitors = await page.textContent('.kpi:first-child dd');
    assert.match(visitors ?? '', /^1/);
    await page.screenshot({ path: `${SHOTS}dashboard-web.png`, fullPage: true });

    await page.keyboard.press('s'); // Show SQL
    await page.waitForSelector('.sql-pane', { state: 'visible' });
    await page.screenshot({ path: `${SHOTS}dashboard-web-sql.png` });
    await page.keyboard.press('s');

    await page.goto(
      `${server.glassUrl}/app#/insights/funnel?project=demo&from=-1h&spec=${encodeURIComponent(JSON.stringify({ steps: [{ event: '$pageview' }, { event: 'plan_selected' }, { event: 'signup_completed' }], window: '1d' }))}`,
    );
    await page.waitForSelector('.funnel');
    await page.screenshot({ path: `${SHOTS}dashboard-funnel.png`, fullPage: true });

    await page.goto(`${server.glassUrl}/app#/replays?project=demo`);
    await page.click('table a.replay-link >> nth=0');
    await page.waitForSelector('.activity-item');
    await page.waitForSelector('.scrub-markers .marker.error');
    assert.match((await page.textContent('.activity-list')) ?? '', /Upgrade now/);
    await page.keyboard.press('Space');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${SHOTS}dashboard-replay.png`, fullPage: true });

    await page.goto(`${server.glassUrl}/app#/flags?project=demo`);
    await page.waitForSelector('text=new-cta');
    await page.goto(`${server.glassUrl}/app#/events?project=demo`);
    await page.waitForSelector('text=signup_completed');
    await page.screenshot({ path: `${SHOTS}dashboard-events.png`, fullPage: true });
    await page.close();
  });

  it('configures activation from project events and opens the same cohort in Funnels', async () => {
    const page = await context.newPage();
    await page.goto(server.glassUrl + '/app#/insights?project=demo&from=-1d');
    const activation = page
      .locator('section.panel')
      .filter({ has: page.getByRole('heading', { name: 'Signup to activation', exact: true }) });
    await activation.getByText('Activation mapping unavailable.', { exact: false }).waitFor();
    await activation.getByText('Configure activation steps').click();
    await activation.getByLabel('Completed signup').selectOption('signup_completed');
    await activation.getByLabel('First value-producing action').selectOption('plan_selected');
    await activation.getByRole('button', { name: 'Save mapping' }).click();
    await activation.getByText('No activations observed', { exact: false }).waitFor();
    await activation.getByRole('link', { name: 'Inspect underlying funnel' }).click();
    await page.locator('.funnel').waitFor();
    assert.equal(
      new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('project'),
      'demo',
    );
    await page.goto(server.glassUrl + '/app#/insights?project=demo&from=2020-01-01&to=2020-01-02');
    await activation.getByText('No signups in this cohort.', { exact: false }).waitFor();
    await page.close();
  });

  it('signs in from a #key= link and wipes the key from the URL', async () => {
    const fresh = await browser.newContext({ userAgent: UA });
    const page = await fresh.newPage();
    await page.goto(`${server.glassUrl}/app#key=dev-admin-key`);
    await page.waitForSelector('.kpis');
    assert.doesNotMatch(page.url(), /dev-admin-key/);
    assert.equal(await page.evaluate(() => localStorage.getItem('glass:key')), 'dev-admin-key');
    await fresh.close();
  });

  it('dogfoods a real dashboard report with anonymous, bounded usage events', async (t) => {
    const worker = await startDevServer({ port: 0, demoPort: 0, memory: true });
    t.after(() => worker.close());
    // In this isolated Worker the registered demo project also receives dashboard usage.
    worker.env.GLASS_DASHBOARD_ANALYTICS_PROJECT = 'demo';
    const fresh = await browser.newContext({ userAgent: UA });
    t.after(() => fresh.close());
    await fresh.addInitScript(() => {
      localStorage.setItem('glass:key', 'dev-admin-key');
      localStorage.setItem('glass:demo:groups', JSON.stringify({ company: 'private-company' }));
    });
    const page = await fresh.newPage();
    const collected: {
      event: string;
      url?: string;
      user_id?: string;
      title?: string;
      referrer?: string;
      props: Record<string, unknown>;
    }[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/_glass/e')
        collected.push(...request.postDataJSON().events);
    });
    await page.goto(worker.glassUrl + '/_glass/app#/reports?project=demo&query=secret-query');
    await eventually(
      async () => collected,
      (r) => r.some((e) => e.event === 'report_viewed'),
      'report view',
    );
    assert.deepEqual(
      collected.map((e) => e.event),
      ['app_opened', '$pageview', 'report_viewed'],
    );
    assert.deepEqual(collected[2]?.props, {
      surface: 'web',
      mode: 'live',
      traffic: 'verification',
      screen: 'overview',
      report: 'overview',
      has_data: false,
    });
    assert.equal(new URL(collected[1]!.url!).pathname, '/_glass/app/overview');
    assert.doesNotMatch(
      JSON.stringify(collected),
      /secret-query|dev-admin-key|private-company|project=demo|referrer|user_id|"title"/,
    );
    // Changing a filter on the same report must not inflate the number of visits.
    await page.evaluate(() => {
      location.hash = '/reports?project=demo&from=-14d';
    });
    const imported = await page.request.post(worker.glassUrl + '/api/import', {
      headers: { Authorization: 'Bearer dev-admin-key' },
      data: {
        project: 'demo',
        events: ['/start', '/finish'].map((path, index) =>
          wire('$pageview', { url: 'https://example.test' + path, ts: Date.now() - 2000 + index }),
        ),
      },
    });
    assert.ok(imported.ok());
    await page.goto(worker.glassUrl + '/_glass/app#/insights/paths?project=demo');
    const step = page.locator('.sankey-node:not(.other)').first();
    await step.waitFor();
    await eventually(
      async () => collected,
      (r) => r.some((e) => e.props.report === 'paths'),
      'paths view',
    );
    const details = () => collected.filter((e) => e.event === 'path_detail_opened');
    const flush = () => page.evaluate(() => (window.glass as Dataflare).flush());
    await flush();
    assert.equal(details().length, 0);
    await step.click();
    await page.getByRole('menuitem', { name: 'Start paths here' }).waitFor();
    await flush();
    assert.deepEqual(
      details().map((e) => e.props.target),
      ['step'],
    );
    await page.keyboard.press('Escape');
    await page.locator('.sankey-link').first().click();
    await flush();
    assert.deepEqual(
      details().map((e) => e.props.target),
      ['step', 'transition'],
    );
    assert.equal(collected.filter((e) => e.props.report === 'overview').length, 1);
    assert.equal(collected.filter((e) => e.event === 'app_opened').length, 1);
  });

  it('opens and renews an Access dashboard deep link without storing or sending a key', async (t) => {
    const identity = { aud: 'observe', getIdentity: async () => ({ email: 'owner@example.test' }) };
    const observe = await startDevServer({
      port: 0,
      demoPort: 0,
      memory: true,
      access: () => identity,
    });
    t.after(() => observe.close());
    observe.env.GLASS_ACCESS_AUD = identity.aud;
    observe.env.GLASS_ACCESS_ADMIN_EMAIL_SHA256 = await sha256Hex('owner@example.test');
    const fresh = await browser.newContext({ userAgent: UA });
    t.after(() => fresh.close());
    const page = await fresh.newPage();
    const requests: { path: string; bearer?: string }[] = [];
    page.on('request', (req) =>
      requests.push({ path: new URL(req.url()).pathname, bearer: req.headers().authorization }),
    );
    const base = observe.glassUrl + '/_glass/app';
    await page.goto(base + '#/settings?from=-7d');
    const signOut = page.getByRole('link', { name: 'Sign out of Cloudflare Access' });
    await signOut.waitFor();
    assert.equal(await signOut.getAttribute('href'), '/cdn-cgi/access/logout');
    assert.match(page.url(), /#\/settings\?from=-7d&project=demo$/);
    assert.equal(await page.getByLabel('API key', { exact: true }).count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem('glass:key')), null);
    await page.evaluate(() => localStorage.setItem('glass:key', 'old-installed-key'));
    await page.reload();
    await signOut.waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('glass:key')), null);
    await page.keyboard.press('/');
    await page.getByRole('dialog', { name: 'Command palette' }).waitFor();
    await page.keyboard.press('Escape');
    const created = await page.evaluate(async () => {
      const response = await fetch('/_glass/app/api/cohorts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          project: 'demo',
          key: 'qa',
          name: 'QA',
          static: true,
          ids: ['tester'],
        }),
      });
      return response.status;
    });
    assert.equal(created, 201);
    await page.goto(base + '#/users?project=demo&tab=cohorts');
    await page.getByRole('button', { name: 'People', exact: true }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download CSV' }).click();
    assert.equal((await download).suggestedFilename(), 'cohort-qa.csv');
    await page.getByRole('button', { name: 'Done' }).click();
    // Access intercepts the next API fetch with a redirect to its login page.
    await page.route(
      '**/app/api/flags?**',
      (route) => route.fulfill({ status: 302, headers: { Location: '/cdn-cgi/access/login' } }),
      { times: 1 },
    );
    await page.goto(base + '#/flags?project=demo&from=-7d');
    await page.getByRole('button', { name: 'Sign in with Cloudflare Access' }).click();
    await page.locator('.shell.page-flags').waitFor();
    assert.match(page.url(), /#\/flags\?project=demo&from=-7d$/);
    assert.ok(requests.some((r) => r.path === '/_glass/app/api/projects'));
    assert.ok(requests.some((r) => r.path === '/_glass/app/api/cohorts/qa/members'));
    assert.ok(requests.every((r) => !r.bearer && !r.path.startsWith('/_glass/api')));
    await page.goto(base + '#key=obsolete-key');
    await page.waitForURL((url) => !url.hash.includes('obsolete-key'));
    assert.doesNotMatch(page.url(), /obsolete-key/);
    assert.equal(await page.evaluate(() => localStorage.getItem('glass:key')), null);
  });

  it('records a short visit to a page bigger than a beacon', async () => {
    // Most real pages' DOM snapshots are bigger than the 64 KB a page can send as it closes.
    const visitor = await browser.newContext({ userAgent: UA });
    const page = await visitor.newPage();
    await page.goto(`${server.demoUrl}/changelog`);
    await page.waitForTimeout(300);
    await page.goto('about:blank');
    await visitor.close();

    const list = await eventually(
      () =>
        api<{ replays: { session: string; url: string }[] }>('GET', '/api/replays?project=demo'),
      (r) => r.replays.some((x) => x.url.endsWith('/changelog')),
      'a replay of the changelog page',
    );
    const session = list.replays.find((x) => x.url.endsWith('/changelog'))!.session;
    const { events } = await api<{ events: { type: number }[] }>(
      'GET',
      `/api/replays/${session}/events?project=demo`,
    );
    const snapshot = events.find((e) => e.type === 2);
    assert.ok(
      snapshot && JSON.stringify(snapshot).length > 64_000,
      'the full snapshot, bigger than a beacon, was stored',
    );
  });
  it('records cookieless visits without storing anything', async () => {
    const visitor = await browser.newContext({ userAgent: UA });
    const page = await visitor.newPage();
    // The pricing page, with Dataflare loaded the way a site without consent loads it.
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        const tag = document.querySelector<HTMLScriptElement>('script[src$="/s.js"]');
        if (!tag) return;
        tag.dataset.persistence = 'cookieless';
        tag.dataset.replayCookieless = 'true';
        observer.disconnect();
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(`${server.demoUrl}/pricing`);
    await page.waitForTimeout(500);
    const stored = await page.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.startsWith('glass')),
    );
    assert.deepEqual(stored, [], 'nothing is stored on the device');
    await page.goto('about:blank');
    await visitor.close();

    const list = await eventually(
      () =>
        api<{ replays: { session: string; url: string }[] }>('GET', '/api/replays?project=demo'),
      (r) => r.replays.some((x) => x.url.endsWith('/pricing') && x.session.startsWith('cs_')),
      'a cookieless replay of the pricing page',
    );
    const replay = list.replays.find((x) => x.session.startsWith('cs_'))!;
    const sql = await api<{ rows: { n: number }[] }>('POST', '/api/sql', {
      project: 'demo',
      query: `SELECT COUNT(*) AS n FROM events WHERE event = '$pageview' AND session_id = '${replay.session}'`,
    });
    assert.ok(sql.rows[0]!.n >= 1, "the replay joins the visit's events");
  });
  it('follows a service failure through its trace, log and surrounding context', async () => {
    const project = 'telemetry-test';
    await api('POST', '/api/projects', { id: project });
    const resource = { attributes: [{ key: 'service.name', value: { stringValue: project } }] };
    const traceId = 'ab'.repeat(16),
      spanId = 'cd'.repeat(8);
    const now = Date.now() - 360000;
    const nanos = (n: number) => String(BigInt(n) * 1000000n);
    await api('POST', '/otlp/v1/traces', {
      resourceSpans: [
        {
          resource,
          scopeSpans: [
            {
              spans: [
                {
                  traceId,
                  spanId,
                  name: 'Checkout.confirm',
                  attributes: [{ key: 'peer.service', value: { stringValue: 'PaymentGateway' } }],
                  kind: 3,
                  startTimeUnixNano: nanos(now),
                  endTimeUnixNano: nanos(now + 700),
                  status: { code: 2, message: 'Card unavailable' },
                },
              ],
            },
          ],
        },
      ],
    });
    await api('POST', '/otlp/v1/metrics', {
      resourceMetrics: [
        {
          resource,
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'queue.depth',
                  gauge: { dataPoints: [{ timeUnixNano: nanos(now), asInt: '72' }] },
                },
              ],
            },
          ],
        },
      ],
    });
    await api('POST', '/otlp/v1/logs', {
      resourceLogs: [
        {
          resource,
          scopeLogs: [
            {
              logRecords: [
                {
                  traceId,
                  spanId,
                  timeUnixNano: nanos(now),
                  severityNumber: 17,
                  body: { stringValue: 'Retry checkout' },
                },
                {
                  timeUnixNano: nanos(now - 1000),
                  severityNumber: 9,
                  body: { stringValue: 'Started payment' },
                },
              ],
            },
          ],
        },
      ],
    });
    await api('POST', '/api/import', {
      project,
      events: [
        {
          id: 'visit-checkout',
          event: 'checkout_started',
          ts: now,
          distinct_id: 'shopper',
          session_id: 'shop-session',
          props: { $trace_id: traceId },
        },
      ],
    });
    const page = await context.newPage();
    try {
      await page.goto(`${server.glassUrl}/app#key=dev-admin-key`);
      await page.locator('.shell').waitFor();
      await page.goto(`${server.glassUrl}/app#/services?project=${project}&from=-1h`);
      const rule = await api<{ id: string }>('POST', '/api/worker-alerts', {
        project,
        name: 'Checkout retries',
        metric: 'log_rate',
        log: { minSeverity: 'error', contains: 'Retry checkout' },
        service: project,
        threshold: 0,
        windowMinutes: 15,
        enabled: false,
        shadow: true,
        channels: {},
      });
      const checked = await api<{ state: string; context: { from: number; to: number } }>(
        'POST',
        '/api/worker-alerts/' + rule.id + '/check',
        { project },
      );
      assert.equal(checked.state, 'firing');
      await page.getByRole('link', { name: 'Alerts', exact: true }).click();
      await page.getByRole('link', { name: 'Checkout retries' }).click();
      await page.getByRole('link', { name: 'View logs' }).click();
      await page.getByText('Retry checkout', { exact: true }).waitFor();
      const params = new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
      assert.deepEqual(Object.fromEntries(params), {
        project,
        service: project,
        from: String(checked.context.from),
        to: String(checked.context.to),
        severity: 'error',
        q: 'Retry checkout',
      });
      await page.goto(`${server.glassUrl}/app#/services?project=${project}&from=-1h`);
      await page.getByRole('link', { name: 'Metrics', exact: true }).click();
      await page.getByRole('link', { name: 'queue.depth' }).waitFor();
      await page.getByLabel('Metric name').fill('unknown.metric');
      await page.getByRole('button', { name: 'Apply filters' }).click();
      await page.getByText(/No measurements in this period/).waitFor();
      await page.getByRole('link', { name: 'Services', exact: true }).click();
      await page.getByRole('link', { name: 'Service map · last hour' }).click();
      await page.getByText('PaymentGateway', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Service health' }).click();
      await page.getByRole('link', { name: 'Find failed spans' }).click();
      await page.getByLabel('Minimum ms').fill('600');
      await page.locator('.signal-filters button').click();
      await page.getByRole('link', { name: 'Checkout.confirm' }).click();
      await page.getByText('Card unavailable', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Linked events' }).click();
      await page.getByText('checkout_started', { exact: true }).waitFor();
      await page.getByRole('link', { name: 'Activity', exact: true }).click();
      await page.getByRole('cell', { name: 'shop-session', exact: true }).waitFor();
      await page.getByRole('link', { name: 'Trace', exact: true }).click();
      await page.getByRole('link', { name: 'Trace logs' }).click();
      await page.getByText('Retry checkout', { exact: true }).waitFor();
      assert.equal(await page.getByText('Started payment').count(), 0);
      await page.getByRole('link', { name: '±1 min' }).click();
      await page.getByText('Started payment', { exact: true }).waitFor();
      assert.equal(
        new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('project'),
        project,
      );
    } finally {
      await page.close();
    }
  });

  it('shows unconfigured and measured-zero product actions and links their details', async () => {
    await api('POST', '/api/projects', { id: 'product-test' });
    const page = await context.newPage();
    await page.goto(`${server.glassUrl}/app#/product?project=product-test&from=-7d`);
    await page.getByText('No marked custom actions.', { exact: false }).waitFor();
    await api('PUT', '/api/events/play/role', { project: 'product-test', role: 'important' });
    await page.reload();
    const row = page.getByRole('row').filter({ hasText: 'play' });
    await row.waitFor();
    assert.deepEqual(await row.locator('td').allTextContents(), [
      'play',
      'important',
      '0',
      '0',
      '—',
      '0',
      '—',
    ]);
    await row.getByRole('link').click();
    assert.match(page.url(), /events\/play.*project=product-test.*from=-7d/);
    await page.close();
  });
  it('drills from fleet pageviews into one path and site while retaining the date range', async () => {
    await api('POST', '/api/projects', { id: 'quiet-site' });
    await api('POST', '/api/projects', { id: 'help-center' });
    const paths = [
      '/pricing',
      '/guides',
      '/releases',
      '/integrations',
      '/about',
      '/status',
      '/support',
      '/docs',
      '/roadmap',
      '/customers',
      '/features',
    ];
    for (const project of ['demo', 'help-center']) {
      const events = paths.flatMap((path, i) =>
        Array.from({ length: paths.length - i }, (_, j) => {
          const ts = Date.now() - (1 + ((i + j) % 6)) * 86400000 - ((i * 3 + j) % 14) * 3600000;
          const visit = {
            url: `https://example.test${path}`,
            distinct_id: `reader-${j}`,
            session_id: `visit-${i}-${j}`,
            context: { device: ['desktop', 'mobile', 'tablet'][j % 3] },
          };
          return [
            wire('$pageview', { ...visit, ts, referrer: 'https://search.example/' }),
            wire('$pageleave', { ...visit, ts: ts + (j % 5) * 85000 }),
          ];
        }).flat(),
      );
      await api('POST', '/api/import', { project, events });
    }
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: 'light' });
    await page.goto(`${server.glassUrl}/app#/sites?from=-7d`);
    await page.locator('.sites-table a', { hasText: 'quiet-site' }).waitFor();
    await page.getByRole('link', { name: 'Product instrumentation' }).click();
    await page.getByRole('heading', { name: 'Fleet instrumentation' }).waitFor();
    await page.getByRole('heading', { name: 'Reporting in the last 24 hours' }).waitFor();
    await page.getByRole('columnheader', { name: 'Android', exact: true }).waitFor();
    await page
      .getByRole('link', { name: 'quiet-site', exact: true })
      .and(page.locator('a[href*="view=instrumentation"]'))
      .click();
    await page.getByRole('heading', { name: 'quiet-site', exact: true }).waitFor();
    await page.getByText(/No observed traffic/).waitFor();
    await page.getByRole('link', { name: 'Fleet coverage' }).click();
    await page.getByRole('link', { name: 'All sites', exact: true }).last().click();
    const total = await api<{ pageviews: number }>('GET', '/api/traffic?from=-7d');
    assert.equal(
      await page.locator('.traffic-total').innerText(),
      total.pageviews.toLocaleString(),
    );
    const breakdown = page.locator('.traffic-breakdown');
    await breakdown.getByRole('heading', { name: 'Pageviews by hour' }).waitFor();
    assert.equal(await breakdown.locator('.pie-chart').count(), 2);
    const heatmap = breakdown.getByRole('table', { name: 'Pageviews by weekday and hour' });
    assert.equal(await heatmap.locator('tbody tr').count(), 7);
    assert.equal(await heatmap.locator('tbody td').count(), 168);
    assert.equal(
      (await heatmap.locator('tbody td').allTextContents()).reduce(
        (sum, value) => sum + Number(value.replaceAll(',', '')),
        0,
      ),
      total.pageviews,
    );
    const share = page.locator('.panel').filter({
      has: page.getByRole('heading', { name: 'Pageview share by site', exact: true }),
    });
    assert.equal(await share.locator('.pie-total').textContent(), total.pageviews.toLocaleString());
    assert.match(
      (await share.getByRole('link', { name: 'help-center' }).getAttribute('href'))!,
      /project=help-center/,
    );
    await breakdown.getByText('Hourly counts', { exact: true }).click();
    const counts = breakdown
      .getByRole('table')
      .getByRole('row')
      .filter({ hasText: /\d\d:00/ });
    assert.equal(await counts.count(), 24);
    const hourly = await counts.locator('td:last-child').allTextContents();
    assert.equal(
      hourly.reduce((sum, value) => sum + Number(value.replaceAll(',', '')), 0),
      total.pageviews,
    );
    await breakdown.getByText('Hourly counts', { exact: true }).click();
    await breakdown.getByText('Compare sessions by site').click();
    await breakdown.getByRole('link', { name: 'help-center', exact: true }).click();
    await page.getByRole('heading', { name: 'help-center', exact: true }).waitFor();
    await breakdown.getByRole('heading', { name: 'Human and bot traffic' }).waitFor();
    assert.equal(await breakdown.getByRole('img', { name: /Unclassified 100%/ }).count(), 1);
    assert.equal(await breakdown.getByText('Compare sessions by site').count(), 0);
    assert.ok((await breakdown.locator('.session-average').innerText()).includes('session'));
    await page.locator('.page-actions').getByRole('link', { name: 'All sites' }).click();
    await page.getByRole('heading', { name: 'All sites', exact: true }).waitFor();
    await breakdown.getByText('Compare sessions by site').waitFor();
    await breakdown.getByRole('heading', { name: 'Devices' }).waitFor();
    await breakdown.screenshot({
      path: SHOTS + 'dashboard-traffic-breakdown.png',
      animations: 'disabled',
    });
    await page.getByRole('heading', { name: 'All sites', exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: SHOTS + 'dashboard-traffic.png', animations: 'disabled' });
    await page.getByRole('link', { name: 'Next', exact: true }).click();
    await page.locator('.traffic-ranking td').filter({ hasText: /^11$/ }).first().waitFor();
    await page.getByRole('link', { name: 'Previous', exact: true }).click();
    await page
      .locator('.traffic-ranking')
      .getByRole('link', { name: '/pricing', exact: true })
      .click();
    await page.getByRole('heading', { name: 'Contributing sites' }).waitFor();
    assert.equal(await breakdown.count(), 0);
    await page.locator('.traffic-ranking').getByRole('link', { name: 'demo', exact: true }).click();
    await page.getByRole('heading', { name: 'Referrers' }).waitFor();
    const getParams = () => new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
    assert.equal(getParams().get('from'), '-7d');
    assert.equal(getParams().get('path'), '/pricing');
    assert.equal(getParams().get('project'), 'demo');
    const sessions = page.getByRole('link', { name: 'Explore sessions' });
    assert.match((await sessions.getAttribute('href'))!, /reports\/segment/);
    await page.reload();
    await page.getByRole('heading', { name: 'Referrers' }).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('.topbar .project-switch').click();
    await page.getByRole('option', { name: 'quiet-site' }).click();
    await page.getByText('No referrer data in this period.').waitFor();
    assert.equal(await page.locator('.traffic-total').innerText(), '0');
    assert.equal(getParams().get('path'), '/pricing');
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.getByRole('link', { name: 'Site dashboards' }).click();
    await page.getByText('Website overview', { exact: true }).first().waitFor();
    await page.locator('.dashboard-card').filter({ hasText: 'Website overview' }).click();
    await page.getByRole('heading', { name: 'Website overview' }).waitFor();
    await page.goBack();
    await page.getByRole('link', { name: 'Traffic overview' }).click();
    await page.getByRole('heading', { name: 'Most viewed paths' }).waitFor();
    assert.equal(getParams().get('project'), 'quiet-site');
    await breakdown.getByText('No sessions with a pageview in this period.').waitFor();
    await breakdown.getByText('No device data in this period.').waitFor();
    await page.locator('.page-actions').getByRole('link', { name: 'All sites' }).click();
    await page.locator('.sites-table').waitFor();
    assert.equal(getParams().get('project'), null);
    await page.locator('.traffic-total').waitFor();
    await breakdown.locator('.pie-chart').first().waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.screenshot({ path: SHOTS + 'dashboard-traffic-mobile.png', animations: 'disabled' });
    await page.close();
  });

  it('opens a populated project from the fleet and helps recover an empty report', async () => {
    const project = 'report-readiness';
    await api('POST', '/api/projects', { id: project });
    await api('POST', '/api/projects', { id: 'event-only' });
    await api('POST', '/api/projects', { id: 'empty-report' });
    const pageview = Date.now() - 4 * 86400000;
    const eventAt = Date.now() - 45 * 86400000;
    await api('POST', '/api/import', {
      project,
      events: [wire('$pageview', { url: 'https://example.test/first', ts: pageview })],
    });
    await api('POST', '/api/import', {
      project: 'event-only',
      events: [wire('export_completed', { ts: eventAt })],
    });

    const page = await context.newPage();
    await page.addInitScript((preferred) => {
      localStorage.setItem('glass:key', 'dev-admin-key');
      localStorage.setItem('glass:project', preferred);
    }, project);
    const getParams = () => new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
    let checks = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.endsWith('/api/report-readiness')) checks++;
    });

    const base = server.glassUrl + '/app#/';
    await page.goto(base + 'sites?from=-7d');
    await page.getByRole('link', { name: `Open ${project} report`, exact: true }).click();
    await page.locator('.kpis').waitFor();
    assert.equal(getParams().get('from'), '-7d');
    assert.equal(getParams().get('project'), project);
    assert.equal(checks, 0);

    await page.goto(base + `reports?project=${project}&from=-7d&f=path%3A%2Fmissing`);
    await page.getByText(/Pageviews exist for these dates/).waitFor();
    await page.getByRole('link', { name: 'Clear report filters' }).click();
    await page.locator('.kpis').waitFor();
    assert.equal(getParams().has('f'), false);
    assert.equal(getParams().get('from'), '-7d');

    await page.goto(base + `sites?project=${project}&from=-2d&to=-1d`);
    await page.getByRole('link', { name: 'Open dates with pageviews' }).click();
    await page.locator('.kpis').waitFor();
    assert.equal(getParams().get('to'), new Date(pageview + 1).toISOString());

    await page.goto(base + 'reports?project=event-only&from=-46d&to=-44d');
    await page.getByRole('link', { name: 'View received events' }).click();
    await page.getByRole('link', { name: 'export_completed', exact: true }).waitFor();
    assert.equal(getParams().get('project'), 'event-only');
    assert.equal(getParams().get('to'), new Date(eventAt + 1).toISOString());
    await page.goto(base + 'reports?project=empty-report&from=-7d');
    await page.getByRole('link', { name: 'Show the install snippet' }).waitFor();
    await page.close();
  });

  it('opens fleet and project defaults, and shows selectable charts at narrow widths', async () => {
    const project = 'dashboard-starters';
    await api('POST', '/api/projects', { id: project });
    await api('PATCH', '/api/settings', { project, settings: { timezone: 'Pacific/Auckland' } });
    const paths = ['/start', '/finish'];
    await api('POST', '/api/import', {
      project,
      events: paths.map((path, i) =>
        wire('$pageview', {
          url: `https://example.test${path}?utm_campaign=spring`,
          ts: Date.now() - 3600000 + i * 1000,
          referrer: 'https://example.org/',
          context: { device: 'mobile' },
        }),
      ),
    });
    const page = await context.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => localStorage.setItem('glass:key', 'dev-admin-key'));
    await page.goto(`${server.glassUrl}/app#/dashboards/fleet?from=-7d`);
    await page.getByRole('heading', { name: 'Fleet dashboards' }).waitFor();
    assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('project'), null);
    const presets = page.locator('.dashboard-list');
    assert.equal(await presets.getByRole('link').count(), 3);
    await presets.getByRole('link', { name: /Traffic patterns/ }).click();
    const heatmap = page.getByRole('table', { name: 'Pageviews by weekday and hour' });
    await heatmap.waitFor();
    const showCounts = page.getByRole('checkbox', { name: 'Show counts' });
    await showCounts.press('Space');
    assert.ok(await showCounts.isChecked());
    assert.equal(
      await heatmap
        .locator('td span')
        .first()
        .evaluate((el) => getComputedStyle(el).opacity),
      '1',
    );
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );

    await page.locator('.topbar .project-switch').click();
    await page.getByRole('option', { name: project }).click();
    await heatmap.waitFor();
    await page.getByText(/Total pageviews in the selected period · Pacific\/Auckland/).waitFor();
    assert.match(page.url(), /from=-7d.*view=traffic|view=traffic.*from=-7d/);
    await page.goto(`${server.glassUrl}/app#/dashboards?project=${project}&from=-7d`);
    const saved = page.locator('.dashboard-list');
    await saved.getByRole('link', { name: /Website overview/ }).waitFor();
    await saved.getByRole('link', { name: /Acquisition/ }).click();
    await page.getByRole('heading', { name: 'Acquisition', exact: true }).waitFor();
    await page.locator('.tile .pie-chart').waitFor();
    await page.locator('.tile .world-map').waitFor();
    await page.locator('.tile-funnel-label').getByText('spring', { exact: true }).waitFor();
    await page.goBack();
    await saved.getByRole('link', { name: /Engagement/ }).click();
    await page.getByRole('heading', { name: 'Engagement', exact: true }).waitFor();
    await page.locator('.tile .pie-chart').waitFor();
    await page.locator('.tile-paths li').getByText('/start → /finish', { exact: true }).waitFor();
    const board = new URL(page.url()).hash.split('?')[0]!.replace('#', '/api');
    const { tiles } = await api<{ tiles: { id: string }[] }>('GET', `${board}?project=${project}`);
    await api('PUT', `${board}/tiles/${tiles[0]!.id}`, {
      project,
      overrides: { display: 'table' },
    });
    await page.reload();
    await page.locator('.tile-table .values-table').waitFor();
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true,
    );
    await page.close();
  });
});
