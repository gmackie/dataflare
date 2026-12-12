import { api } from '../api.ts';
import { empty, later, pageHeader, panel, table } from '../components/ui.ts';
import { h } from '../dom.ts';
import { href, type Route, scope } from '../state.ts';

type Spec = { metric: string; shadow?: boolean; service?: string; endpoint?: string };
interface Alert {
  id: string;
  name: string;
  spec: Spec;
  watches: string;
  enabled: boolean;
  state: string;
  lastCheckedAt: number | null;
  lastValue: number | null;
  error: string | null;
}
type Burn = { from: number; to: number; bad: number; requests: number; rate: number | null };
interface Check {
  at: number;
  value: number | null;
  requests: number | null;
  error: string | null;
  fired: boolean;
  context: {
    from: number;
    to: number;
    spec: Spec;
    transition: string | null;
    burn?: { short: Burn; long: Burn };
  } | null;
  links: Record<string, string> | null;
}
const limit = 50;
const path = '/api/worker-alerts';
const stamp = (at: number) => new Date(at).toISOString().slice(0, 19).replace('T', ' ');
const number = (n: number | null) => (n === null ? '—' : String(Number(n.toPrecision(6))));
const detail = (id: string) => 'signal-alerts/' + encodeURIComponent(id);

function status(a: Alert) {
  return h(
    'div',
    {},
    h(
      'span',
      { class: a.state === 'ok' ? 'badge' : 'badge bad' },
      a.lastCheckedAt === null ? 'Unchecked' : a.state,
    ),
    a.spec.shadow && ' · Shadow',
    !a.enabled && ' · Disabled',
    a.error && h('p', {}, a.error),
  );
}
async function alerts(project?: string) {
  const { alerts } = await api.get<{ alerts: Alert[] }>(path, { project });
  if (!alerts.length)
    return empty(
      'No signal alerts. Use save_worker_alert or POST /api/worker-alerts to create one.',
    );
  return panel(
    'Signal alerts',
    table(
      ['Alert', 'State', 'Condition', 'Last value', 'Checked (UTC)'],
      alerts.map((a) => [
        h('a', { href: href(detail(a.id)) }, a.name),
        status(a),
        [a.spec.service, a.watches].filter(Boolean).join(' · '),
        number(a.lastValue),
        a.lastCheckedAt === null ? '—' : stamp(a.lastCheckedAt),
      ]),
    ),
  );
}
function burn(b: Burn) {
  const rate = b.rate === null ? 'Insufficient traffic' : number(b.rate) + '×';
  return h(
    'div',
    {},
    (b.to - b.from) / 60000,
    ' min · ',
    rate,
    ' · ',
    b.bad,
    ' / ',
    b.requests,
    ' bad',
  );
}
function windowDetails(c: Check) {
  const ctx = c.context;
  if (!ctx) return 'Window unavailable';
  return h(
    'div',
    {},
    stamp(ctx.from),
    ' – ',
    stamp(ctx.to),
    ctx.burn && [burn(ctx.burn.short), burn(ctx.burn.long)],
    h(
      'details',
      {},
      h('summary', {}, ctx.spec.metric, ctx.spec.shadow ? ' · Shadow' : ''),
      h('pre', {}, JSON.stringify(ctx.spec, null, 2)),
    ),
  );
}
function result(c: Check) {
  const state = c.fired ? 'Firing' : c.error ? 'Errored' : 'OK';
  return h('div', {}, c.context?.transition ?? state, c.error && h('p', {}, c.error));
}
async function history(id: string, offset: number, project?: string) {
  const a = await api.get<Alert & { history: Check[]; hasMore: boolean }>(
    path + '/' + encodeURIComponent(id),
    { project, limit, offset },
  );
  const page = (n: number, label: string) =>
    h('a', { href: href(detail(id), { offset: String(n) }) }, label);
  return panel(
    a.name,
    [
      status(a),
      a.history.length
        ? table(
            ['Checked (UTC)', 'Result', 'Value', 'Count', 'Window (UTC) and rule', 'Investigate'],
            a.history.reverse().map((c) => [
              stamp(c.at),
              result(c),
              number(c.value),
              number(c.requests),
              windowDetails(c),
              h(
                'div',
                { class: 'toolbar' },
                Object.entries(c.links ?? {}).map(([label, url]) =>
                  h('a', { href: url }, 'View ' + label),
                ),
              ),
            ]),
          )
        : empty('No checks on this page.'),
      h(
        'div',
        { class: 'toolbar' },
        offset > 0 && page(Math.max(0, offset - limit), 'Newer'),
        a.hasMore && page(offset + limit, 'Older'),
      ),
    ],
    { subtitle: [a.spec.service, a.watches].filter(Boolean).join(' · ') },
  );
}
export function signalAlertsPage(route: Route) {
  const id = route.rest[0];
  const { project } = scope();
  const offset = Number(route.params.get('offset') ?? 0);
  return [
    pageHeader(
      id ? 'Check history' : 'Alerts',
      'Worker and OTLP alerts · Last seven days',
      id ? h('a', { href: href('signal-alerts') }, 'All alerts') : undefined,
    ),
    later(() => (id ? history(id, offset, project) : alerts(project)), 'Loading alerts', 'table'),
  ];
}
