/**
 * The telemetry lake: every span and log record goes through a Pipelines stream into the
 * Iceberg tables `spans` and `logs`, and is read back with Basin SQL.
 *
 * D1 keeps its small copy next to it (`hot`), so a recent failure opens at once: the lake takes
 * a minute or two to show a row and a second or more to answer.
 *
 * Order matters. The stream is sent to first, then D1 gets its rows and, last, its counts. If
 * the send fails the request fails with nothing in D1, so the sender's retry is counted once.
 * If D1 fails after the send, the retry sends the same rows to the stream again: the lake is
 * written at least once, and readers drop a span that arrived twice (by span id). A log record
 * has no id, so a record written twice is read twice.
 */

import type { Row } from '@dataflare/core/insights/types';
import {
  LAKE_SCHEMA_CHANGES,
  type LakeSchemaChange,
  parseLakeVersions,
} from '@dataflare/core/lake';
import { basin, type Dialect } from '@dataflare/core/sql/dialect';
import {
  boundedJson,
  eventsJson,
  type LogRow,
  type SpanRow,
  TELEMETRY_CAPS,
} from '@dataflare/core/telemetry';
import type { Env, PipelineStream } from '../env.ts';
import { HttpError } from '../http.ts';
import { LakeStore } from './lake.ts';
import type { SpanRecord, TelemetryStore } from './types.ts';

/** Pipelines takes at most 5 MB per send. Characters, not bytes, so this leaves room for both. */
const SEND_MAX_CHARS = 750_000;
const SEND_MAX_ROWS = 1000;

/** Iceberg gets a real timestamp column for people and partitioning; queries use the integers. */
function timestamp(ms: number): string {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

/** A span as its lake row: everything the D1 copy has, plus its lists and maps and its events. */
export function spanRow({ project, resource, span: s }: SpanRecord): SpanRow & { ts: string } {
  return {
    project,
    trace_id: s.traceId,
    span_id: s.spanId,
    parent_id: s.parentId ?? '',
    service: s.service,
    name: s.name,
    kind: s.kind,
    start_ms: s.start,
    end_ms: s.end,
    duration_ms: s.preciseMs,
    status: s.status,
    status_message: s.statusMessage,
    request: s.request,
    http_status: s.httpStatus,
    attributes: boundedJson(
      s.extra ? { ...s.attributes, ...s.extra } : s.attributes,
      TELEMETRY_CAPS.attributes,
    ),
    resource,
    events: eventsJson(s.events),
    ts: timestamp(s.start),
  };
}

/** Roughly how many characters a row is as JSON. */
const rowChars = (row: object) =>
  Object.values(row).reduce<number>((n, v) => n + (typeof v === 'string' ? v.length : 8) + 24, 2);

/** Send rows in batches Pipelines accepts. A failed send rejects, and the rest is not sent. */
export async function sendAll(stream: PipelineStream | undefined, binding: string, rows: object[]) {
  // Pipelines rejects an empty array (CF_PIPELINE_INVALID_DATA).
  if (rows.length === 0) return;
  if (!stream)
    throw new HttpError(
      503,
      `${binding} binding is missing`,
      'Run `dataflare upgrade --telemetry` again.',
    );
  // 503 is what an OTLP sender retries; it drops an export answered with 500.
  const send = (batch: object[]) =>
    stream.send(batch).catch((err: unknown) => {
      throw new HttpError(
        503,
        `The ${binding} stream did not take the export: ${err instanceof Error ? err.message : String(err)}`,
        'Send it again. Nothing was counted.',
      );
    });
  let batch: object[] = [];
  let chars = 0;
  for (const row of rows) {
    const size = rowChars(row);
    if (batch.length >= SEND_MAX_ROWS || (batch.length > 0 && chars + size > SEND_MAX_CHARS)) {
      await send(batch);
      batch = [];
      chars = 0;
    }
    batch.push(row);
    chars += size;
  }
  await send(batch);
}

export class LakeTelemetryStore implements TelemetryStore {
  readonly kind = 'lake';
  readonly dialect: Dialect;
  /** Pipelines sinks roll files every 60s at the minimum setting. */
  readonly freshnessSeconds = 120;
  private readonly env: Env;
  private readonly hot: TelemetryStore;
  private readonly lake: LakeStore;

  constructor(
    env: Env,
    /** The D1 copy, written after the stream. */
    hot: TelemetryStore,
    fetcher?: typeof fetch,
    changes: readonly LakeSchemaChange[] = LAKE_SCHEMA_CHANGES,
  ) {
    this.env = env;
    this.hot = hot;
    this.lake = new LakeStore(env, fetcher, changes);
    const versions = parseLakeVersions(env.LAKE_VERSIONS);
    this.dialect = basin(
      env.LAKE_NAMESPACE ?? 'glass',
      versions,
      changes,
      env.LAKE_TELEMETRY_VERSIONS ? parseLakeVersions(env.LAKE_TELEMETRY_VERSIONS) : versions,
    );
  }

  async writeSpans(records: SpanRecord[]): Promise<number> {
    await sendAll(this.env.SPANS_STREAM, 'SPANS_STREAM', records.map(spanRow));
    return this.hot.writeSpans(records);
  }

  async writeLogs(rows: LogRow[]): Promise<number> {
    await sendAll(
      this.env.LOGS_STREAM,
      'LOGS_STREAM',
      rows.map((row) => ({ ...row, ts: timestamp(row.ts_ms) })),
    );
    return this.hot.writeLogs(rows);
  }

  query(sql: string): Promise<Row[]> {
    return this.lake.query(sql);
  }
}
