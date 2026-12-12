import type { ObservabilityResult, TraceResult } from '@dataflare/core/observability';
import type { LogsResult, TraceSearchResult } from '@dataflare/core/telemetry';
import { api } from '../api.ts';
import { empty, later, pageHeader, panel, table } from '../components/ui.ts';
import { h } from '../dom.ts';
import { go, href, type Route, scope } from '../state.ts';

const pageSize = 50;
const ms = (n: number | null) => (n === null ? '—' : `${n.toLocaleString()} ms`);
const percent = (n: number) => `${(100 * n).toFixed(2)}%`;
const stamp = (ts: number) => new Date(ts).toISOString().replace('T', ' ').replace('Z', ' UTC');
const traceLink = (id: string, label = id) =>
  h('a', { href: href('traces/' + encodeURIComponent(id)) }, label);
const logLink = (id: string) => h('a', { href: href('logs', { trace_id: id }) }, 'Trace logs');
const badge = (value: string, bad: boolean) =>
  h('span', { class: bad ? 'badge bad' : 'badge' }, value);

function services(r: ObservabilityResult) {
  const endpoints = r.app?.endpoints ?? [];
  const start = r.app?.rollupFrom ?? Date.parse(r.range.from);
  const end = r.app?.rollupTo ?? Date.parse(r.range.to);
  const appMinutes = (end - start) / 60000;
  const minutes = (Date.parse(r.range.to) - Date.parse(r.range.from)) / 60000;
  return [
    panel(
      r.service ?? 'Service health',
      [
        h('p', {}, r.summary),
        r.warning && h('p', { class: 'muted' }, r.warning),
        r.setup && h('p', {}, r.setup),
        r.source &&
          table(
            ['Source', 'Requests', 'Req/min', 'Failures', 'Error rate', 'Median', 'p99'],
            [
              [
                r.source,
                r.requests.toLocaleString(),
                (r.requests / minutes).toFixed(2),
                r.errors.toLocaleString(),
                percent(r.errorRate),
                ms(r.latency.median),
                ms(r.latency.p99),
              ],
            ],
          ),
      ],
      {
        subtitle: r.hosts.join(' · '),
        actions: h('a', { href: href('logs') }, `Logs (${r.logs?.total ?? 0})`),
      },
    ),
    r.app?.byService?.length
      ? panel(
          'Application services',
          table(
            ['Service', 'Requests', 'Req/min', 'Failed', 'Error rate', 'Median', 'p99'],
            r.app.byService.map((e) => [
              h('a', { href: href('traces', { service: e.service }) }, e.service),
              e.requests.toLocaleString(),
              (e.requests / appMinutes).toFixed(2),
              String(e.errors),
              percent(e.errorRate),
              ms(e.latency.median),
              ms(e.latency.p99),
            ]),
            { numeric: [1, 2, 3, 4, 5, 6] },
          ),
          { subtitle: `OTLP rollups · ${stamp(start)} to ${stamp(end)}` },
        )
      : null,
    panel(
      'OTLP endpoints',
      endpoints.length
        ? table(
            ['Service', 'Endpoint', 'Requests', 'Req/min', 'Failed', 'Error rate', 'Median', 'p99'],
            endpoints.map((e) => [
              h('a', { href: href('traces', { service: e.service }) }, e.service),
              e.name,
              e.requests.toLocaleString(),
              (e.requests / appMinutes).toFixed(2),
              String(e.errors),
              percent(e.errorRate),
              ms(e.latency.median),
              ms(e.latency.p99),
            ]),
            { numeric: [2, 3, 4, 5, 6, 7] },
          )
        : empty('No endpoint rollups in this period.'),
      {
        subtitle:
          'Up to 20 busiest endpoints from retained five-minute rollups. Choose a service to find its traces.',
        actions: h('a', { href: href('traces', { status: 'error' }) }, 'Find failed spans'),
      },
    ),
    panel(
      'Recent traces',
      r.traces.length
        ? table(
            ['Operation', 'Start', 'Duration', 'Spans', 'Errors'],
            r.traces.map((t) => [
              traceLink(t.traceId, t.name),
              stamp(t.start),
              ms(t.durationMs),
              String(t.spans),
              String(t.errors),
            ]),
          )
        : empty('No recent traces for this source.'),
      { actions: h('a', { href: href('traces') }, 'Search OTLP traces') },
    ),
  ];
}

export function servicesPage() {
  return [
    pageHeader('Services', 'Worker and application health for this project.'),
    later(
      async () => services(await api.get<ObservabilityResult>('/api/observability', scope())),
      'Loading service health',
      'table',
    ),
  ];
}

type Query = Record<string, string>;
const common = ['service', 'attribute', 'value'];
function filters(route: Route) {
  const logs = route.page === 'logs';
  const names = logs
    ? [...common, 'severity', 'trace_id', 'q']
    : [...common, 'status', 'endpoint', 'min_ms'];
  const values: Query = Object.fromEntries(
    names.map((name) => [name, route.params.get(name) ?? '']),
  );
  const input = (name: string, label: string, options?: string[]) =>
    h(
      'label',
      { class: 'field' },
      label,
      options
        ? h(
            'select',
            { name },
            ['', ...options].map((v) =>
              h('option', { value: v, selected: values[name] === v }, v || 'All'),
            ),
          )
        : h('input', {
            name,
            value: values[name],
            type: name === 'min_ms' ? 'number' : 'search',
            min: 0,
            step: 'any',
            maxlength: name === 'value' ? 500 : 200,
          }),
    );
  const form = h(
    'form',
    {
      class: 'toolbar signal-filters',
      onsubmit: (event: Event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget as HTMLFormElement);
        go(route.page, Object.fromEntries(names.map((k) => [k, String(data.get(k) ?? '')])));
      },
    },
    input('service', 'Service'),
    logs ? input('q', 'Message contains') : input('endpoint', 'Span name contains'),
    logs
      ? input('severity', 'Minimum severity', ['trace', 'debug', 'info', 'warn', 'error', 'fatal'])
      : input('status', 'Span status', ['ok', 'error', 'unset']),
    logs ? input('trace_id', 'Trace ID') : input('min_ms', 'Minimum ms'),
    input('attribute', 'Attribute key'),
    input('value', 'Exact value'),
    h('button', { class: 'primary', type: 'submit' }, 'Search'),
    h('a', { href: href(route.page) }, 'Clear filters'),
  );
  return { values, form };
}

function traceRows(r: TraceSearchResult) {
  if (!r.traces.length) return empty('No matching traces. Try a longer period or fewer filters.');
  return table(
    ['First match', 'Example span', 'Longest match', 'Matching spans', 'Failed', 'Trace ID'],
    r.traces.map((t) => [
      stamp(t.start),
      traceLink(t.traceId, t.example),
      ms(t.longestMs),
      String(t.matches),
      badge(String(t.errors), t.errors > 0),
      traceLink(t.traceId),
    ]),
  );
}

function logRows(r: LogsResult) {
  if (!r.logs.length) return empty('No matching logs. Check the time range and minimum severity.');
  return table(
    ['Time', 'Level', 'Service', 'Message', 'Related'],
    r.logs.map((l) => [
      stamp(l.ts),
      badge(l.severity, l.severityNumber >= 17),
      l.service,
      h(
        'details',
        {},
        h('summary', { class: 'signal-message' }, l.body || '(empty body)'),
        h(
          'pre',
          {},
          JSON.stringify(
            { attributes: l.attributes, resource: l.resource, span: l.spanId },
            null,
            2,
          ),
        ),
      ),
      h(
        'div',
        { class: 'signal-links' },
        l.traceId && traceLink(l.traceId, 'Trace'),
        h(
          'a',
          {
            href: href('logs', {
              service: l.service,
              from: String(l.ts - 60000),
              to: String(l.ts + 60001),
            }),
          },
          '±1 min',
        ),
      ),
    ]),
  );
}

function searchPage(route: Route) {
  const { form, values } = filters(route);
  const logs = route.page === 'logs';
  const offset = Number(route.params.get('offset') ?? 0);
  const query = { ...scope(), ...values, offset, limit: pageSize };
  return [
    pageHeader(
      logs ? 'Logs' : 'Traces',
      logs
        ? 'Expand a message for attributes or open nearby logs.'
        : 'Search stored OTLP spans. All filters must match the same span.',
    ),
    form,
    later(
      async () => {
        const data = logs
          ? await api.get<LogsResult & { sql: string[] }>('/api/logs', query)
          : await api.get<TraceSearchResult>('/api/observability/traces', query);
        const link = (n: number, title: string) =>
          h(
            'a',
            { href: href(route.page, { ...values, ...data.range, offset: String(n) }) },
            title,
          );
        return panel(
          data.store === 'lake' ? 'Telemetry lake' : 'D1 retention window',
          [
            h('p', {}, data.summary),
            data.kind === 'logs' ? logRows(data) : traceRows(data),
            h(
              'div',
              { class: 'signal-links' },
              offset > 0 && link(Math.max(0, offset - pageSize), 'Newer'),
              data.truncated &&
                (offset < 10000
                  ? link(offset + pageSize, 'Older')
                  : 'Narrow the time range for more results.'),
            ),
          ],
          {
            sql: data.sql,
            subtitle:
              data.kind === 'logs'
                ? data.freshness
                : 'Counts and durations describe matching spans only.',
          },
        );
      },
      'Searching telemetry',
      'table',
    ),
  ];
}

function waterfall(trace: TraceResult) {
  const scale = 100 / Math.max(1, trace.durationMs);
  return panel(
    'Span waterfall',
    [
      h(
        'p',
        {},
        stamp(trace.start),
        ' · ',
        ms(trace.durationMs),
        ' · ',
        trace.spans.length,
        ' spans',
      ),
      table(
        ['Span and attributes', 'Service', 'Timeline', 'Duration', 'Status'],
        trace.spans.map((s) => {
          const left = Math.max(0, Math.min(100, (s.start - trace.start) * scale));
          const width = Math.min(100 - left, s.durationMs * scale);
          const failure = s.attributes['exception.message'] ?? s.attributes['otel.status_message'];
          return [
            h(
              'details',
              { style: `padding-left:${Math.min(s.depth, 10) * 12}px`, open: s.status === 'error' },
              h('summary', {}, s.name),
              failure && h('p', {}, String(failure)),
              h(
                'pre',
                {},
                JSON.stringify(
                  { spanId: s.spanId, attributes: s.attributes, events: s.events },
                  null,
                  2,
                ),
              ),
            ),
            s.service,
            h(
              'div',
              { class: 'signal-track' },
              h('div', {
                class: s.status === 'error' ? 'failed' : '',
                style: `margin-left:${left}%;width:${width}%`,
              }),
            ),
            ms(s.durationMs),
            badge(s.status, s.status === 'error'),
          ];
        }),
      ),
    ],
    {
      subtitle: `Read from ${trace.store ?? trace.source}. A retained trace can be incomplete.`,
      actions: trace.traceId.length === 32 ? logLink(trace.traceId) : null,
    },
  );
}

export function tracesPage(route: Route) {
  const id = route.rest[0];
  if (!id) return searchPage(route);
  return [
    pageHeader('Trace detail', id, h('a', { href: href('traces') }, 'Search traces')),
    later(
      async () =>
        waterfall(
          await api.get<TraceResult>(
            '/api/observability/traces/' + encodeURIComponent(id),
            scope(),
          ),
        ),
      'Loading trace',
      'table',
    ),
  ];
}
export const logsPage = searchPage;
