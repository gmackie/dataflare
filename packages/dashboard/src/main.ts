/**
 * Dashboard shell: sidebar navigation, project switcher, date range, the
 * "Show SQL" switch, the ⌘K command palette, and hash routing to pages.
 * Each page is a function from the route to DOM.
 */

import './styles.css';
import type { Stage } from '@dataflare/core/stages';
import { api } from './api.ts';
import { dashboardUsage, startUsage, visitDashboard } from './app-usage.ts';
import { dateRangeControl } from './components/date-range.ts';
import { type IconName, icon } from './components/icons.ts';
import { closePopover, listKeys, selectMenu, toggle } from './components/menu.ts';
import { stagePill } from './components/ui.ts';
import { h, mount } from './dom.ts';
import { dashboardsPage } from './pages/dashboards.ts';
import { eventsPage, sqlPage } from './pages/data.ts';
import { errorsPage } from './pages/errors.ts';
import { experimentsPage } from './pages/experiments.ts';
import { flagsPage } from './pages/flags.ts';
import { groupsPage } from './pages/groups.ts';
import { insightsPage } from './pages/insights.ts';
import { metricsPage } from './pages/metrics.ts';
import { logsPage, servicesPage, tracesPage } from './pages/observability.ts';
import { peoplePage } from './pages/people.ts';
import { pipelinesPage } from './pages/pipelines.ts';
import { productPage } from './pages/product.ts';
import { replaysPage } from './pages/replays.ts';
import { revenuePage } from './pages/revenue.ts';
import { accessSignIn, keyScreen, settingsPage } from './pages/settings.ts';
import { signalAlertsPage } from './pages/signal-alerts.ts';
import { sitesPage } from './pages/sites.ts';
import { usagePage } from './pages/usage.ts';
import { webPage } from './pages/web.ts';
import { config, currentRoute, go, href, prefs, type Route, takeKeyFromLink } from './state.ts';

interface PageDef {
  label: string;
  icon: IconName;
  /** Shown as a pill next to the page's name while the feature isn't stable. */
  stage?: Exclude<Stage, 'stable'>;
  render: (route: Route) => Node[];
}

const PAGES: Record<string, PageDef> = {
  services: { label: 'Services', icon: 'gauge', render: servicesPage },
  'signal-alerts': { label: 'Alerts', icon: 'alert', render: signalAlertsPage },
  metrics: { label: 'Metrics', icon: 'insights', render: metricsPage },
  traces: { label: 'Traces', icon: 'paths', render: tracesPage },
  logs: { label: 'Logs', icon: 'events', render: logsPage },
  reports: { label: 'Reports', icon: 'reports', render: webPage },
  sites: { label: 'All sites', icon: 'layers', render: sitesPage },
  // Old #/web bookmarks land on Reports.
  web: { label: 'Reports', icon: 'reports', render: webPage },
  dashboards: { label: 'Dashboards', icon: 'dashboard', render: dashboardsPage },
  product: { label: 'Product analytics', icon: 'insights', render: productPage },
  insights: { label: 'Insights', icon: 'insights', render: insightsPage },
  users: { label: 'People', icon: 'users', render: peoplePage },
  groups: { label: 'Groups', icon: 'layers', render: groupsPage },
  replays: { label: 'Replays', icon: 'replay', render: replaysPage },
  errors: { label: 'Errors', icon: 'alert', render: errorsPage },
  revenue: { label: 'Revenue', icon: 'dollar', render: revenuePage },
  flags: { label: 'Flags', icon: 'flag', render: flagsPage },
  experiments: { label: 'Experiments', icon: 'flask', render: experimentsPage },
  events: { label: 'Events', icon: 'events', render: eventsPage },
  pipelines: { label: 'Pipelines', icon: 'zap', render: pipelinesPage, stage: 'alpha' },
  sql: { label: 'SQL', icon: 'database', render: sqlPage },
  usage: { label: 'Usage & cost', icon: 'dollar', render: usagePage },
  settings: { label: 'Settings', icon: 'settings', render: settingsPage },
};

const GROUPS: { label: string; pages: string[] }[] = [
  {
    label: 'Analytics',
    pages: [
      'sites',
      'dashboards',
      'reports',
      'product',
      'insights',
      'revenue',
      'users',
      'groups',
      'replays',
      'errors',
    ],
  },
  { label: 'Observability', pages: ['services', 'traces', 'logs', 'metrics', 'signal-alerts'] },
  { label: 'Release', pages: ['flags', 'experiments'] },
  { label: 'Data', pages: ['events', 'pipelines', 'sql', 'usage'] },
];

const root = document.getElementById('app')!;
let projects: string[] = [];
let version = '';
let signedIn = false;
let upgradeBanner: { version: string; latest: string; command: string } | null = null;

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

function projectMark(id: string): HTMLElement {
  return h('span', { class: 'project-mark', 'aria-hidden': 'true' }, (id[0] ?? '?').toUpperCase());
}

/** Switcher value for the All sites page; not a valid project id, so it can't clash. */
const ALL_SITES = '*all';

function isFleetDashboard(route: Route): boolean {
  return route.page === 'dashboards' && route.rest[0] === 'fleet';
}

function isFleetView(route: Route): boolean {
  return isFleetDashboard(route) || (route.page === 'sites' && !route.params.has('project'));
}

function projectSwitcher(route: Route): HTMLElement {
  const project = route.params.get('project') ?? prefs.project ?? projects[0] ?? '';
  const all = isFleetView(route);
  if (!all && projects.length <= 1) {
    return h(
      'div',
      { class: 'project-switch static', title: project, 'aria-label': `Project ${project}` },
      projectMark(project),
      h('span', { class: 'project-text' }, h('span', { class: 'project-name' }, project)),
    );
  }
  const trigger = selectMenu({
    value: all ? ALL_SITES : project,
    label: 'Project',
    options: [
      { value: ALL_SITES, label: 'All sites' },
      ...projects.map((p) => ({ value: p, label: p })),
    ],
    width: 220,
    onChange: (value) => {
      if (value === ALL_SITES) {
        const target = route.page === 'dashboards' ? 'dashboards/fleet' : 'sites';
        go(target, { project: null, path: route.params.get('path') });
        return;
      }
      prefs.project = value;
      go(route.page, {
        project: value,
        path: route.page === 'sites' ? route.params.get('path') : null,
        view: route.page === 'sites' ? route.params.get('view') : null,
      });
    },
    class: 'project-switch',
  });
  trigger.prepend(
    all
      ? h('span', { class: 'project-mark all', 'aria-hidden': 'true' }, icon('layers', 13))
      : projectMark(project),
  );
  return trigger;
}

const THEMES: { value: 'system' | 'light' | 'dark'; label: string; icon: IconName }[] = [
  { value: 'system', label: 'System theme', icon: 'monitor' },
  { value: 'light', label: 'Light theme', icon: 'sun' },
  { value: 'dark', label: 'Dark theme', icon: 'moon' },
];

function navLink(key: string, route: Route): HTMLElement {
  const page = PAGES[key]!;
  const active = key === route.page || (key === 'reports' && route.page === 'web');
  const fleet = key === 'dashboards' && isFleetView(route);
  return h(
    'li',
    {},
    h(
      'a',
      {
        // All sites has no project in its URL; the other pages need one.
        href: href(fleet ? 'dashboards/fleet' : key, {
          ...(['services', 'traces', 'logs', 'metrics'].includes(key) && !route.params.has('from')
            ? { from: '-1h' }
            : {}),
          project:
            key === 'sites' || fleet
              ? null
              : (route.params.get('project') ?? prefs.project ?? projects[0]),
        }),
        class: active ? 'active' : '',
        'aria-current': active ? 'page' : null,
        title: page.label,
      },
      icon(page.icon, 17),
      h('span', { class: 'nav-label' }, page.label, page.stage ? stagePill(page.stage) : null),
    ),
  );
}

function sidebar(route: Route): HTMLElement {
  const theme = THEMES.find((t) => t.value === prefs.theme) ?? THEMES[0]!;
  return h(
    'nav',
    { class: 'sidebar', 'aria-label': 'Sections' },
    h(
      'div',
      { class: 'sidebar-top' },
      h(
        'a',
        {
          class: 'brand',
          href: projects.length > 1 ? href('sites', { project: null }) : href('reports'),
        },
        h('span', { class: 'mark', 'aria-hidden': 'true' }),
        h('span', { class: 'brand-name' }, 'Dataflare'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'icon-button collapse-button',
          'aria-label': prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
          title: prefs.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
          onclick: () => {
            prefs.sidebarCollapsed = !prefs.sidebarCollapsed;
            render();
          },
        },
        icon('panel', 16),
      ),
    ),
    projectSwitcher(route),
    h(
      'button',
      {
        type: 'button',
        class: 'cmdk-trigger',
        onclick: () => openPalette(),
        title: 'Search and jump (⌘K)',
      },
      icon('search', 15),
      h('span', { class: 'nav-label' }, 'Search'),
      h('kbd', {}, isMac ? '⌘K' : 'Ctrl K'),
    ),
    h(
      'div',
      { class: 'nav-groups' },
      GROUPS.map((g) =>
        h(
          'div',
          { class: 'nav-group' },
          h('div', { class: 'nav-group-label' }, g.label),
          h(
            'ul',
            {},
            g.pages.map((p) => navLink(p, route)),
          ),
        ),
      ),
    ),
    h(
      'div',
      { class: 'sidebar-foot' },
      h('ul', {}, navLink('settings', route)),
      h(
        'button',
        {
          type: 'button',
          class: 'theme-button',
          title: `${theme.label} (click to change)`,
          onclick: () => {
            const i = THEMES.findIndex((t) => t.value === prefs.theme);
            prefs.theme = THEMES[(i + 1) % THEMES.length]!.value;
            render();
          },
        },
        icon(theme.icon, 16),
        h('span', { class: 'nav-label' }, theme.label),
      ),
      version ? h('div', { class: 'sidebar-version nav-label' }, `Dataflare ${version}`) : null,
    ),
  );
}

/** The second crumb: a tab name, "New analysis", or the item open (a group, a holdout…). */
function crumbLabel(route: Route, sub: string): string {
  if (route.page === 'insights' && sub === 'new') return 'New analysis';
  if (isFleetDashboard(route)) return 'All sites';
  if (route.page === 'dashboards') return 'Dashboard';
  if (route.page === 'reports' || route.page === 'pipelines')
    return sub[0]!.toUpperCase() + sub.slice(1);
  const nested = route.page === 'groups' || (route.page === 'experiments' && sub === 'holdouts');
  return nested && route.rest[1] ? route.rest[1] : sub;
}

function crumbs(route: Route): HTMLElement {
  const page = PAGES[route.page] ?? PAGES.reports!;
  const sub = route.rest[0];
  const subLabel = sub ? crumbLabel(route, sub) : null;
  return h(
    'div',
    { class: 'crumbs' },
    h('span', { class: 'crumb-icon' }, icon(page.icon, 16)),
    sub
      ? h('a', { href: href(route.page === 'web' ? 'reports' : route.page) }, page.label)
      : h('span', { class: 'crumb-current' }, page.label),
    subLabel
      ? [icon('chevronRight', 14), h('span', { class: 'crumb-current', title: subLabel }, subLabel)]
      : null,
  );
}

function topBar(route: Route): HTMLElement {
  const sql = toggle({
    checked: prefs.showSql,
    label: 'SQL',
    title: 'Show the SQL behind every panel (press s)',
    class: 'sql-switch',
    onChange: (v) => {
      prefs.showSql = v;
    },
  });
  return h(
    'div',
    { class: 'topbar' },
    crumbs(route),
    projects.length > 1 ? h('div', { class: 'mobile-project' }, projectSwitcher(route)) : null,
    h('div', { class: 'topbar-actions' }, dateRangeControl(route, render), sql),
  );
}

function upgradeNotice(): HTMLElement | null {
  if (config.demo)
    return h(
      'div',
      { class: 'upgrade-banner demo-banner', role: 'status' },
      icon('eye', 16),
      h(
        'p',
        {},
        'A read-only demo with sample data from a made-up writing app. Your own Dataflare runs in your Cloudflare account: ',
        h('code', {}, 'npx @gmacko/dataflare-cli init'),
      ),
      h(
        'a',
        { class: 'button small', href: '/docs/getting-started/', target: '_top' },
        'Get started',
      ),
    );
  if (!upgradeBanner) return null;
  const dismissedKey = `upgrade-dismissed:${upgradeBanner.latest}`;
  try {
    if (localStorage.getItem(`glass:${dismissedKey}`) === '1') return null;
  } catch {
    // ignore
  }
  const info = upgradeBanner;
  return h(
    'div',
    { class: 'upgrade-banner', role: 'status' },
    icon('zap', 16),
    h(
      'p',
      {},
      `Dataflare ${info.latest} is available (this deployment is ${info.version}). Run `,
      h('code', {}, info.command),
      ` in your project to upgrade.`,
    ),
    h(
      'button',
      {
        type: 'button',
        class: 'ghost small',
        onclick: () => {
          try {
            localStorage.setItem(`glass:${dismissedKey}`, '1');
          } catch {
            // ignore
          }
          upgradeBanner = null;
          render();
        },
      },
      'Dismiss',
    ),
  );
}

// ── Command palette ─────────────────────────────────────

interface Command {
  label: string;
  group: string;
  icon: IconName;
  hint?: string;
  run: () => void;
}

function baseCommands(): Command[] {
  const pages = Object.entries(PAGES)
    .filter(([key]) => key !== 'web')
    .map(([key, p]) => ({
      label: p.label,
      group: 'Go to',
      icon: p.icon,
      run: () => (key === 'sites' ? go(key, { project: null }) : go(key)),
    }));
  return [
    ...pages,
    {
      label: 'New trends analysis',
      group: 'Create',
      icon: 'lineChart',
      run: () => go('insights/new/trends', { spec: null }),
    },
    {
      label: 'New funnel',
      group: 'Create',
      icon: 'funnel',
      run: () => go('insights/new/funnel', { spec: null }),
    },
    {
      label: 'New retention analysis',
      group: 'Create',
      icon: 'retention',
      run: () => go('insights/new/retention', { spec: null }),
    },
    {
      label: 'New paths analysis',
      group: 'Create',
      icon: 'paths',
      run: () => go('insights/new/paths', { spec: null }),
    },
    { label: 'New feature flag', group: 'Create', icon: 'flag', run: () => go('flags/new') },
    { label: 'New experiment', group: 'Create', icon: 'flask', run: () => go('experiments/new') },
    {
      label: prefs.showSql ? 'Hide SQL' : 'Show SQL',
      group: 'Preferences',
      icon: 'code',
      hint: 'S',
      run: () => {
        prefs.showSql = !prefs.showSql;
        render();
      },
    },
    {
      label: prefs.compare ? 'Stop comparing to previous period' : 'Compare to previous period',
      group: 'Preferences',
      icon: 'trendingUp',
      run: () => {
        prefs.compare = !prefs.compare;
        render();
      },
    },
    ...THEMES.map((t) => ({
      label: t.label,
      group: 'Preferences',
      icon: t.icon,
      run: () => {
        prefs.theme = t.value;
        render();
      },
    })),
  ];
}

let paletteOpen = false;

function openPalette(): void {
  if (paletteOpen) return;
  paletteOpen = true;
  let commands = baseCommands();
  let active = 0;
  const input = h('input', {
    type: 'text',
    class: 'palette-input',
    placeholder: 'Search pages, saved analyses and actions…',
    'aria-label': 'Command',
    autocomplete: 'off',
    spellcheck: false,
  });
  const list = h('div', { class: 'palette-list', role: 'listbox' });
  const overlay = h(
    'div',
    { class: 'modal-overlay palette-overlay' },
    h(
      'div',
      { class: 'palette', role: 'dialog', 'aria-label': 'Command palette' },
      h('div', { class: 'palette-search' }, icon('search', 18), input, h('kbd', {}, 'Esc')),
      list,
    ),
  );
  const close = () => {
    overlay.remove();
    paletteOpen = false;
    window.removeEventListener('glass:unauthorized', close);
    document.removeEventListener('keydown', onKey, true);
  };
  const matches = () => {
    const q = input.value.trim().toLowerCase();
    return q ? commands.filter((c) => `${c.label} ${c.group}`.toLowerCase().includes(q)) : commands;
  };
  const paint = () => {
    const found = matches();
    active = Math.min(active, Math.max(0, found.length - 1));
    list.replaceChildren();
    if (!found.length) {
      list.append(h('p', { class: 'palette-empty muted' }, 'No matches.'));
      return;
    }
    let group = '';
    found.forEach((c, i) => {
      if (c.group !== group) {
        group = c.group;
        list.append(h('div', { class: 'palette-group' }, group));
      }
      list.append(
        h(
          'button',
          {
            type: 'button',
            role: 'option',
            class: `menu-item ${i === active ? 'active' : ''}`,
            'aria-selected': String(i === active),
            onmousemove: () => {
              if (active !== i) {
                active = i;
                paint();
              }
            },
            onclick: () => {
              close();
              c.run();
            },
          },
          icon(c.icon, 16),
          h('span', { class: 'menu-label' }, c.label),
          c.hint ? h('kbd', {}, c.hint) : null,
        ),
      );
    });
    list.querySelector('.menu-item.active')?.scrollIntoView({ block: 'nearest' });
  };
  const onKey = (e: KeyboardEvent) => {
    const found = matches();
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active =
        (active + (e.key === 'ArrowDown' ? 1 : -1) + found.length) % Math.max(1, found.length);
      paint();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const c = found[active];
      if (c) {
        close();
        c.run();
      }
    }
  };
  input.addEventListener('input', () => {
    active = 0;
    paint();
  });
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('glass:unauthorized', close);
  listKeys(list);
  document.body.appendChild(overlay);
  paint();
  input.focus();
  const project = currentRoute().params.get('project') ?? prefs.project ?? undefined;
  void api
    .get<{ insights: { key: string; name: string; kind: string }[] }>('/api/insights', { project })
    .then((r) => {
      if (!paletteOpen) return;
      const kindIcon: Record<string, IconName> = {
        trends: 'lineChart',
        funnel: 'funnel',
        retention: 'retention',
        paths: 'paths',
      };
      commands = [
        ...commands,
        ...r.insights.map((i) => ({
          label: i.name,
          group: 'Saved analyses',
          icon: kindIcon[i.kind] ?? 'insights',
          run: () => go(`insights/${i.key}`),
        })),
      ];
      paint();
    })
    .catch(() => undefined);
}

// ── Render ──────────────────────────────────────────────

function render(): void {
  const route = currentRoute();
  const selected = route.params.get('project');
  if (selected && projects.includes(selected) && selected !== prefs.project)
    prefs.project = selected;
  const page = PAGES[route.page] ?? PAGES.reports!;
  const content = h('main', { class: 'content', id: 'content' });
  mount(
    root,
    h(
      'div',
      { class: `shell ${prefs.sidebarCollapsed ? 'collapsed' : ''} page-${route.page}` },
      sidebar(route),
      h('div', { class: 'main' }, upgradeNotice(), topBar(route), content),
    ),
  );
  visitDashboard(route);
  mount(content, page.render(route));
  document.title = `${page.label} · Dataflare`;
}

function showSignIn(): void {
  dashboardUsage.leave();
  signedIn = false;
  closePopover();
  mount(root, config.access ? accessSignIn() : keyScreen(() => void start()));
}

async function start(): Promise<void> {
  // Re-assigning runs the setters, which apply the stored preferences to the page.
  // oxlint-disable-next-line no-self-assign -- the setters have side effects
  prefs.showSql = prefs.showSql;
  // oxlint-disable-next-line no-self-assign -- the setters have side effects
  prefs.theme = prefs.theme;
  if (config.access) prefs.key = null;
  takeKeyFromLink();
  if (!config.access && !prefs.key) return showSignIn();
  signedIn = true;
  try {
    const [r, health] = await Promise.all([
      api.get<{ projects: { id: string }[] }>('/api/projects'),
      api.get<{
        version: string;
        latest?: string | null;
        upgradeAvailable?: boolean;
        upgradeCommand?: string;
      }>('/health'),
    ]);
    if (signedIn) startUsage();
    projects = r.projects.map((p) => p.id);
    version = health.version;
    upgradeBanner =
      health.upgradeAvailable && health.latest
        ? {
            version: health.version,
            latest: health.latest,
            command: health.upgradeCommand ?? 'npx @gmacko/dataflare-cli@latest upgrade',
          }
        : null;
  } catch {
    // Page requests can display their own errors. An expired session already shows sign-in.
  }
  if (signedIn) renderInitialRoute();
}

function renderInitialRoute(): void {
  // With several sites, an empty URL lands on All sites; one site goes straight to its reports.
  if (projects.length > 1 && /^#?\/?$/.test(location.hash)) {
    go('sites', {}, false);
    return;
  }
  const route = currentRoute();
  if (
    route.page !== 'sites' &&
    !isFleetDashboard(route) &&
    !route.params.get('project') &&
    projects[0]
  ) {
    const preferred =
      prefs.project && projects.includes(prefs.project) ? prefs.project : projects[0];
    route.params.set('project', preferred);
    const path = [route.page, ...route.rest].map(encodeURIComponent).join('/');
    history.replaceState(null, '', `#/${path}?${route.params}`);
  }
  render();
}

window.addEventListener('hashchange', () => {
  if (config.access) takeKeyFromLink();
  if (signedIn) render();
});
window.addEventListener('glass:unauthorized', () => {
  prefs.key = null;
  showSignIn();
});
window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  const typing =
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable;
  if ((e.key === 'k' || e.key === 'K') && (e.metaKey || e.ctrlKey) && signedIn) {
    e.preventDefault();
    openPalette();
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/' && signedIn) {
    e.preventDefault();
    openPalette();
  } else if (e.key === 's') {
    prefs.showSql = !prefs.showSql;
    const sqlToggle = document.querySelector<HTMLInputElement>('.sql-switch input');
    if (sqlToggle) sqlToggle.checked = prefs.showSql;
  }
});

void start();
