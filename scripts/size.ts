/**
 * Size budgets for what we ship, checked after `pnpm build` (CI runs it on every PR).
 *
 * The SDK budgets are the tight ones: every visitor of every site that installs Dataflare
 * downloads them (AGENTS.md rule 5). If a change needs more, raise the budget in the same PR
 * and say why; reviewers see the number move.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const root = join(import.meta.dirname, '..');

/** Gzipped size limits in KB. */
const BUDGETS: Record<string, number> = {
  // The SDKs grew with groups, flag payloads, bootstrap, overrides, early access,
  // captureException and web experiments (deepen-coverage: 4.5 → 5.9 KB script tag).
  // npm SDK. 9.4: flag overrides moved to a Map (CodeQL: remote property injection), +0.11 KB.
  'packages/web/dist/index.js': 9.4,
  'packages/web/dist/glass.js': 6.25, // script-tag SDK
  'packages/web/dist/replay.js': 65, // replay recorder, loaded on demand
  // Admin-only: the Errors, Revenue, Groups and Pipelines pages, the cohort editor
  // and the world map's country outlines (about 12 KB). Raised to 210 for the JSON and
  // formula editors (with their checkers from core), the measure picker and the insight
  // starters: about 4 KB, and the rest of the headroom is for user paths next.
  // 225: dashboards (grid, tiles, templates), the report and alert dialogs, notification channels.
  // First-party report and Paths instrumentation adds about 0.9 KB when bundled.
  // The fleet shortcut and empty-report guidance add about 0.5 KB.
  // Services, trace waterfalls and log exploration add 2.3 KB to the admin dashboard.
  // Service map and session links add 0.8 KB.
  // Metric series, histogram details and Workers performance add about 0.9 KB.
  // Signal alert list, paged check history and investigation links (231.2 KB total).
  // Fleet receipt table with day comparisons and mobile build attribution.
  'packages/dashboard/dist/app.js': 232.25,
  // 19: the code field, fold and chip styles shared by the new editors.
  // The weekday and hour heatmap adds its scroll and count styles.
  'packages/dashboard/dist/app.css': 19.25,
  // Destinations, exports, issues, revenue and group analytics (Workers allow 3 MB on Free).
  // 620: user paths (the compiler, the dashboard's Sankey and rail), +5 KB.
  // 670: dashboards, scheduled reports and alerts (the PNG renderer and its Inter glyph atlas,
  // about 12 KB; notices, email, schedules) and the larger dashboard it serves.
  // Includes the embedded signup-to-activation and instrumentation coverage views.
  // App-specific product question definitions, input checks and generated MCP skills (about 3.7 KB).
  // Includes the optional self-instrumented dashboard and its same-origin SDK bootstrap.
  // Adds Acquisition and Engagement templates and the embedded fleet dashboard views.
  // Report readiness, date-scoped events and the embedded dashboard add about 1.8 KB.
  // Worker observability: the Cloudflare telemetry client and OTLP ingest add about 6.7 KB.
  // Effect traces: collector routing, per-endpoint metrics and sampling add about 2.3 KB.
  // Worker alerts with Alertmanager and PagerDuty delivery add about 6.4 KB.
  // The telemetry lake and log ingest brought main to 706.5 KB. Search, service
  // rollups and the embedded observability pages add about 4.2 KB.
  // Scoped onboarding, Llavero receipts, event streams and the MCP App add about 7 KB.
  // Project-scoped dependency and event queries plus their dashboard views add 2.8 KB.
  // OTLP metric validation, queries, downsampling and the embedded dashboard add about 6 KB.
  // Log and metric evaluators, two-window SLOs, check snapshots and embedded Alerts (730.7 KB total).
  // Fleet reporting, SDK classification, HTTP outcomes and the embedded table.
  // Anonymous launch counters, scoped aggregate reads and retention (+1.1 KB).
  'packages/worker/dist/worker.js': 735.25,
  'packages/cli/dist/glass.js': 42, // import, sourcemaps and stripe commands
};

const rows: string[] = [];
const over: string[] = [];
for (const [file, budget] of Object.entries(BUDGETS)) {
  const path = join(root, file);
  if (!existsSync(path)) {
    console.error(`${file} is missing: run \`pnpm build\` first.`);
    process.exit(1);
  }
  const kb = gzipSync(readFileSync(path)).length / 1024;
  const ok = kb <= budget;
  if (!ok) over.push(`${file} is ${kb.toFixed(1)} KB gzipped, over its ${budget} KB budget.`);
  const used = `${Math.round((kb / budget) * 100)}%`;
  rows.push(`| \`${file}\` | ${kb.toFixed(1)} KB | ${budget} KB | ${used} | ${ok ? '✅' : '❌'} |`);
  console.log(
    `${ok ? '✓' : '✗'} ${file.padEnd(34)} ${kb.toFixed(1).padStart(6)} KB / ${budget} KB`,
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const table = [
    '### Bundle sizes (gzip)',
    '',
    '| File | Size | Budget | Used | |',
    '| --- | ---: | ---: | ---: | --- |',
    ...rows,
  ];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table.join('\n')}\n`);
}
if (over.length) {
  console.error(
    `\n${over.join('\n')}\nShrink the change, or raise the budget in scripts/size.ts and say why in the PR.`,
  );
  process.exit(1);
}
