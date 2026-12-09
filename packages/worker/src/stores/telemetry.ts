/**
 * Which telemetry store each signal uses. A Worker with a SPANS_STREAM binding sends every span
 * to the lake, one with LOGS_STREAM every log record; without a binding that signal stays in
 * D1, as on every deployment before the telemetry lake.
 */

import type { Env } from '../env.ts';
import { D1TelemetryStore } from './telemetry-d1.ts';
import { LakeTelemetryStore } from './telemetry-lake.ts';
import type { TelemetryStores } from './types.ts';

export function telemetryStores(env: Env, fetcher?: typeof fetch): TelemetryStores {
  const d1 = new D1TelemetryStore(env);
  if (!env.SPANS_STREAM && !env.LOGS_STREAM) return { spans: d1, logs: d1 };
  // The lake store sends to the streams, then gives D1 its copy.
  const lake = new LakeTelemetryStore(env, d1, fetcher);
  return { spans: env.SPANS_STREAM ? lake : d1, logs: env.LOGS_STREAM ? lake : d1 };
}
