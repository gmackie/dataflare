import type { coverageTotals, runCoverage } from '@dataflare/core/insights/coverage';
import {
  type ProjectReporting,
  type Signal,
  type SignalCount,
  signals,
} from '@dataflare/core/insights/reporting';
import { api } from '../api.ts';
import { later, panel, table } from '../components/ui.ts';
import { h } from '../dom.ts';
import { count, dateTime } from '../format.ts';
import { href, scope } from '../state.ts';

type Projects = Awaited<ReturnType<typeof runCoverage>>;
const actions: Record<Projects[number]['status'], string> = {
  'Marked action observed': 'Check the marked actions against the app’s main workflow.',
  'Custom events to review':
    'Review the event description and emitting code. Mark verified product actions as important or conversion.',
  'Operational probes only among custom events':
    'Exercise a product workflow and check for its success event.',
  'System events only':
    'Run a known product action and compare its event with the app’s tracking call.',
  'No observed traffic':
    'Check the selected dates and the last known successful visit before investigating the loader.',
};

export function coveragePanel(project: string | null) {
  return later(
    async () => {
      const { from, to } = scope();
      const { projects, totals } = await api.get<{
        projects: Projects;
        totals: ReturnType<typeof coverageTotals>;
      }>('/api/instrumentation', {
        project,
        from,
        to,
      });
      const app = projects[0];
      if (project && app)
        return panel('Product instrumentation', [
          h('p', {}, app.status, ' · ', actions[app.status]),
          h(
            'p',
            {},
            app.configured
              ? `${app.configured} marked product signals`
              : 'No custom product signal marked important or conversion.',
          ),
          table(
            ['Event', 'Observed', 'Evidence', 'Role', 'Description', 'Saved funnels'],
            app.events.map((e) => [
              h('a', { href: href(`events/${encodeURIComponent(e.event)}`, { project }) }, e.event),
              String(e.count),
              e.kind,
              e.role || '—',
              e.description || '—',
              e.funnels.join(', ') || '—',
            ]),
          ),
        ]);
      return panel('Product instrumentation', [
        h(
          'p',
          {},
          `${totals.registered} registered · ${totals.active} active · ${totals.custom} with custom events · ${totals.systemOnly} system only · ${totals.quiet} quiet`,
        ),
        table(
          ['Project', 'Observed evidence', 'Marked signals', 'Saved funnel steps'],
          projects.map((p) => [
            h(
              'a',
              { href: href('sites', { project: p.project, view: 'instrumentation' }) },
              p.project,
            ),
            p.status,
            String(p.configured),
            String(p.events.filter((e) => e.funnels.length > 0).length),
          ]),
        ),
      ]);
    },
    'Loading instrumentation coverage',
    'table',
  );
}

const labels: Record<Signal, string> = {
  web: 'Web',
  ios: 'iOS',
  android: 'Android',
  testBuilds: 'Test builds',
  server: 'Server',
  other: 'Other',
  probes: 'Probes',
  requests: 'Requests',
  logs: 'Logs',
  metrics: 'Metrics',
};

function signalCell({
  count: current,
  previous,
  lastSeen,
  withBuild,
  productionBuild,
}: SignalCount) {
  const title = [
    current.toLocaleString() + ' in the latest day',
    previous.toLocaleString() + ' in the preceding day',
    lastSeen ? 'Last seen ' + dateTime(lastSeen) : 'No observations',
    ...(withBuild == null
      ? []
      : [`${withBuild} with version and build · ${productionBuild} tagged production`]),
  ].join(' · ');
  return h(
    'span',
    { title, class: current ? '' : previous ? 'warn' : 'muted' },
    current ? count(current) : previous ? 'Prior only' : '—',
  );
}

function reportingTable(rows: ProjectReporting[]) {
  return table(
    ['Project', ...signals.map((s) => labels[s]), 'Failed'],
    rows.map((p) => [
      h(
        'a',
        { href: href('services', { project: p.project }), title: 'Inspect service health' },
        p.project,
      ),
      ...signals.map((s) => signalCell(p.signals[s])),
      h(
        'span',
        { class: p.failedRequests ? 'warn' : 'muted', title: 'Requests with OTLP error status' },
        p.signals.requests.count ? count(p.failedRequests) : '—',
      ),
    ]),
    { numeric: [...signals, 'failed'].map((_, i) => i + 1) },
  );
}

export function reportingPanel(project: string | null) {
  return later(
    async () => {
      const result = await api.get<{
        range: { to: number };
        projects: ProjectReporting[];
        rollupDays: number;
      }>('/api/reporting-coverage', { project });
      const rows = result.projects.sort(
        (a, b) => b.stopped.length - a.stopped.length || a.project.localeCompare(b.project),
      );
      const main = rows.filter((p) => !p.project.endsWith('-staging'));
      const staging = rows.filter((p) => p.project.endsWith('-staging'));
      const stopped = rows.filter((p) => p.stopped.length).length;
      return panel('Reporting in the last 24 hours', [
        h(
          'p',
          {},
          `Through ${dateTime(result.range.to)} · ${rows.length} projects · ${stopped} with gaps since the previous day`,
        ),
        h(
          'p',
          { class: 'muted' },
          'Web and native counts use the sending SDK. Test builds and probes are separate. Requests, failures, logs and metric samples come from OTLP. Select a project for Worker traffic.',
        ),
        h(
          'p',
          { class: 'muted' },
          'Prior only means activity on the preceding day alone. Hover for last seen, counts and self-reported native build details. Failed counts request spans with OTLP error status.',
        ),
        result.rollupDays < 2
          ? h(
              'p',
              { class: 'warn' },
              'Short rollup retention limits the previous day’s backend counts.',
            )
          : null,
        main.length ? reportingTable(main) : null,
        staging.length
          ? h(
              'details',
              { open: !!project },
              h('summary', {}, `Staging projects (${staging.length})`),
              reportingTable(staging),
            )
          : null,
      ]);
    },
    'Loading reporting coverage',
    'table',
  );
}
