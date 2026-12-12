import { api } from '../api.ts';
import { empty, later, pageHeader, panel, table } from '../components/ui.ts';
import { h } from '../dom.ts';
import { go, href, type Route, scope } from '../state.ts';

interface Series {
  bucket: number;
  name: string;
  kind: string;
  service: string;
  temporality: string;
  unit: string;
  labels: Record<string, string>;
  mean: number | null;
  last: number | null;
  total: number | null;
  observations: number | null;
  samples: number;
  bounds: number[];
  counts: number[];
  stream: string;
}
interface WorkerMinute {
  bucket: number;
  cpuP50Us: number;
  wallP50Us: number;
  requests: number;
  subrequests: number;
}
type Result = { summary: string; truncated?: boolean } & (
  | { source: 'workers'; service: string; points: WorkerMinute[] }
  | { source: 'rollups'; points: Series[] }
);
const stamp = (t: number) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const format = (n: number | null) =>
  n === null ? '—' : n.toLocaleString(undefined, { maximumSignificantDigits: 6 });

function filters(route: Route) {
  const fields = {
    name: 'Metric name',
    service: 'Service',
    label: 'Label name',
    value: 'Label value',
  };
  const values = Object.fromEntries(
    Object.keys(fields).flatMap((k) => (route.params.get(k) ? [[k, route.params.get(k)!]] : [])),
  );
  const form = h(
    'form',
    {
      class: 'toolbar signal-filters',
      onsubmit: (e: Event) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget as HTMLFormElement);
        go(
          'metrics',
          Object.fromEntries(Object.keys(fields).map((k) => [k, String(data.get(k) ?? '')])),
        );
      },
    },
    Object.entries(fields).map(([name, label]) =>
      h(
        'label',
        { class: 'field' },
        label,
        h('input', { name, type: 'search', value: values[name] ?? '' }),
      ),
    ),
    h('button', { type: 'submit' }, 'Apply filters'),
    h('a', { href: href('metrics') }, 'Clear'),
  );
  return { form, values };
}

function dimensions(p: Series) {
  const tags = Object.entries(p.labels)
    .map(([k, v]) => k + '=' + v)
    .join(' · ');
  return h(
    'details',
    {},
    h('summary', {}, tags || 'Series details'),
    h('p', {}, 'Stream ' + p.stream.slice(0, 12)),
    p.counts.length
      ? table(
          ['Upper bound', 'Count'],
          p.counts.map((n, i) => [String(p.bounds[i] ?? '+∞'), format(n)]),
        )
      : null,
  );
}

function measurements(data: Result) {
  if (!data.points.length)
    return empty('No measurements in this period. Check your filters and exporter.');
  if (data.source === 'workers')
    return table(
      ['Minute (UTC)', 'CPU p50 (µs)', 'Wall p50 (µs)', 'Requests', 'Subrequests'],
      data.points.map((p) => [
        stamp(p.bucket),
        format(p.cpuP50Us),
        format(p.wallP50Us),
        format(p.requests),
        format(p.subrequests),
      ]),
      { numeric: [1, 2, 3, 4] },
    );
  return table(
    ['Start (UTC)', 'Metric', 'Service', 'Type', 'Labels', 'Samples', 'Value', 'Mean'],
    data.points.map((p) => [
      stamp(p.bucket),
      h('a', { href: href('metrics', { name: p.name, service: p.service }) }, p.name),
      p.service,
      [p.kind, p.temporality, p.unit].filter(Boolean).join(' · '),
      dimensions(p),
      format(p.observations ?? p.samples),
      format(p.kind === 'gauge' ? p.last : p.total),
      format(p.mean),
    ]),
    { numeric: [5, 6, 7] },
  );
}

export function metricsPage(route: Route) {
  const workers = route.params.get('source') === 'workers';
  const { form, values } = filters(route);
  return [
    pageHeader(
      'Metrics',
      'Choose up to 24 hours. Times are UTC.',
      h(
        'a',
        { href: href('metrics', workers ? {} : { source: 'workers' }) },
        workers ? 'OTLP metrics' : 'Workers performance',
      ),
    ),
    ...(workers ? [] : [form]),
    later(
      async () => {
        const data = await api.get<Result>('/api/observability/metrics', {
          ...scope(),
          ...(workers ? { source: 'workers' } : values),
        });
        const title = data.source === 'workers' ? data.service : 'Five-minute rollups';
        return panel(
          title,
          [
            data.truncated &&
              h(
                'p',
                { class: 'muted' },
                'Showing the latest 500 rows. Narrow your filters or time range.',
              ),
            measurements(data),
          ],
          {
            subtitle:
              data.summary +
              (workers
                ? ''
                : ' Value shows the last gauge reading or the sum. Expand labels for histogram counts.'),
          },
        );
      },
      'Loading metrics',
      'table',
    ),
  ];
}
