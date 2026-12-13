import type { Dialect } from '../sql/dialect.ts';
import type { TimeRange } from '../time.ts';

export const signals = [
  'web',
  'ios',
  'android',
  'testBuilds',
  'server',
  'other',
  'probes',
  'requests',
  'logs',
  'metrics',
] as const;
export type Signal = (typeof signals)[number];

export interface SignalCount {
  count: number;
  previous: number;
  lastSeen: number | null;
  /** Current native events carrying both version and build, including production-tagged ones. */
  withBuild?: number;
  productionBuild?: number;
}

export interface ProjectReporting {
  project: string;
  signals: Record<Signal, SignalCount>;
  stopped: Signal[];
  failedRequests: number;
  http?: { observed: number; failures: number; unavailable: number };
}

/** Attribute by emitter first. A browser on an iPhone is still a browser.
 * Group only by a bounded set of labels. No event names, URLs, or properties leave storage.
 */
export function reportingSql(d: Dialect, range: TimeRange, project?: string) {
  const traffic = d.jsonString('props', ['traffic']);
  const channel = d.jsonString('props', ['$app_channel']);
  const os = d.jsonString('props', ['$os']);
  const build = d.jsonString('props', ['$app_build']);
  const version = d.jsonString('props', ['$app_version']);
  const source = `CASE
    WHEN ${traffic} = 'verification' OR event IN ('journey_verified','deployment_verified','onboarding_verified')
      OR lib IN ('mcp','verify') OR lib LIKE 'forgegraph-smoke/%' THEN 'probes'
    WHEN lib LIKE 'react-native/%' AND ${channel} IN ('testflight','internal','simulator') THEN 'testBuilds'
    WHEN lib LIKE 'react-native/%' THEN CASE LOWER(COALESCE(${os}, os))
      WHEN 'ios' THEN 'ios' WHEN 'android' THEN 'android' ELSE 'other' END
    WHEN lib LIKE 'node/%' OR lib LIKE 'worker/%' OR lib LIKE '%/worker'
      OR lib LIKE '%-server/%' OR lib = 'forgegraph-delivery-exporter' THEN 'server'
    WHEN lib LIKE 'web/%' OR lib LIKE '%-browser' OR ${d.jsonString('props', ['surface'])} = 'web' THEN 'web'
    ELSE 'other' END`;
  return `SELECT project, signal, COUNT(DISTINCT CASE WHEN ts_ms >= ${d.num(range.from)} THEN id END) AS recent,
    COUNT(DISTINCT CASE WHEN ts_ms < ${d.num(range.from)} THEN id END) AS prior,
    COUNT(DISTINCT CASE WHEN ts_ms >= ${d.num(range.from)} AND has_build = 1 THEN id END) AS built,
    COUNT(DISTINCT CASE WHEN ts_ms >= ${d.num(range.from)} AND has_build = 1 AND channel = 'production' THEN id END) AS released,
    MAX(ts_ms) AS latest FROM (
      SELECT project, id, ts_ms, ${source} AS signal, ${channel} AS channel,
        CASE WHEN TRIM(${build}) <> '' AND TRIM(${version}) <> '' THEN 1 ELSE 0 END AS has_build
      FROM ${d.table('events')}
      WHERE ts_ms >= ${d.num(range.from - (range.to - range.from))} AND ts_ms < ${d.num(range.to)}
      ${project ? 'AND project = ' + d.str(project) : ''}
    ) AS classified GROUP BY project, signal`;
}

/** Opt-in full span lake scan. D1's retained sample cannot supply a denominator. */
export function httpOutcomesSql(d: Dialect, range: TimeRange, project?: string) {
  return `SELECT project, COUNT(*) AS observed,
    SUM(CASE WHEN code BETWEEN 500 AND 599 THEN 1 ELSE 0 END) AS failures,
    SUM(CASE WHEN code = 503 THEN 1 ELSE 0 END) AS unavailable
    FROM (SELECT project, trace_id, span_id, MAX(http_status) AS code FROM ${d.table('spans')}
      WHERE start_ms >= ${d.num(range.from)} AND start_ms < ${d.num(range.to)}
        AND request = ${d.bool(true)} AND http_status BETWEEN 100 AND 599
        ${project ? 'AND project = ' + d.str(project) : ''}
      GROUP BY project, trace_id, span_id) AS requests GROUP BY project`;
}
