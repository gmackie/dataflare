/**
 * Retention of telemetry in D1: spans, log records and their rollups past their days are
 * deleted by the five-minute task `spanRetention`. (Lake rows are deleted by the lake
 * maintenance job; the Worker can't delete from the lake.)
 */

import { DAY_MS } from '@dataflare/core/time';
import type { Env } from '../env.ts';
import { d1LogPolicy, spanRetentionDays } from '../stores/telemetry-d1.ts';

/** Rows one statement deletes. */
const SLICE = 5000;
/** Bound the work per tick while allowing the span backlog to drain. */
const MAX_SPAN_SLICES = 4;

/** Delete a slice of the rows of `table` older than `cutoff`. */
function prune(env: Env, table: string, column: string, cutoff: number) {
  return env.DB.prepare(
    `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} < ? LIMIT ${SLICE})`,
  ).bind(cutoff);
}

/** Delete expired telemetry with a bounded number of statements per tick. */
export async function expireTelemetry(env: Env, now: number): Promise<number> {
  const rollups = now - spanRetentionDays(env) * DAY_MS;
  const results = await env.DB.batch([
    prune(env, 'spans', 'start_ms', rollups),
    prune(env, 'span_metrics', 'bucket', rollups),
    prune(env, 'span_admission', 'bucket', rollups),
    prune(env, 'logs', 'ts_ms', now - d1LogPolicy(env).days * DAY_MS),
    prune(env, 'log_metrics', 'bucket', rollups),
    prune(
      env,
      'mobile_launch_counts',
      'day_ms',
      now - Math.min(7, Number(env.GLASS_RETENTION_DAYS) || 7) * DAY_MS,
    ),
    prune(env, 'metric_rollups', 'bucket', now - 2 * DAY_MS),
  ]);
  let deleted = results.reduce((n, r) => n + Number(r.meta.changes ?? 0), 0);
  let spans = Number(results[0]?.meta.changes ?? 0);
  for (let slice = 1; slice < MAX_SPAN_SLICES && spans === SLICE; slice++) {
    const result = await prune(env, 'spans', 'start_ms', rollups).run();
    spans = Number(result.meta.changes ?? 0);
    deleted += spans;
  }
  return deleted;
}
