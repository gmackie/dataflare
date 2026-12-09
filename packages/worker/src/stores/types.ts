/**
 * Event stores.
 *
 * An EventStore is where events are written and how SQL against them is run.
 * Dataflare ships two:
 *
 * - `D1Store` (default): events in the same D1 database as everything else.
 *   Free-plan friendly, real-time, simple. Good to a few million events a month.
 * - `LakeStore`: events streamed through Cloudflare Pipelines into Iceberg
 *   tables in R2, queried with Basin SQL. Unbounded history, open format,
 *   ~1-5 minutes of ingest delay.
 *
 * Both expose the same `events` / `identities` columns, so every insight
 * compiler works unchanged. To add a backend (ClickHouse, Tinybird, DuckDB…)
 * implement this interface and a `Dialect`; see docs/extending.md.
 *
 * A TelemetryStore is the same idea for spans and log records sent over OTLP:
 *
 * - `D1TelemetryStore` (default): D1 holds what it can afford to. Spans of traces that
 *   failed, were slow or fall in the sample; log records at or above a minimum severity.
 * - `LakeTelemetryStore`: every span and log record goes to a Pipelines stream and on to
 *   the Iceberg tables `spans` and `logs`, and D1 keeps the same small copy for speed.
 *
 * Either way D1 holds the 5-minute rollups (`span_metrics`, `log_metrics`).
 */

import type { StoredEvent } from '@dataflare/core/events';
import type { Row } from '@dataflare/core/insights/types';
import type { Dialect } from '@dataflare/core/sql/dialect';
import type { LogRow } from '@dataflare/core/telemetry';
import type { StoredSpan } from '../observability/otlp-parse.ts';

export interface IdentityLink {
  project: string;
  distinct_id: string;
  person_id: string;
  created_at: number;
}

export interface EventStore {
  readonly kind: string;
  readonly dialect: Dialect;
  /** Roughly how long until written events are queryable. */
  readonly freshnessSeconds: number;
  write(events: StoredEvent[]): Promise<void>;
  /** Mirror a new identity link into the store (D1 already has it). */
  writeIdentity(link: IdentityLink): Promise<void>;
  /** Table names to show people writing their own SQL. */
  readonly userTables: string;
  /** Rewrite people's own SQL for this store (the lake reads every table version). */
  userSql(sql: string): string;
  /** Run one read-only statement. */
  query(sql: string): Promise<Row[]>;
  /**
   * Delete every event of these persons/devices: 'deleted' when they are gone now, 'queued' when
   * a later job removes them (the lake: see `dataflare lake maintain`).
   */
  deletePersonEvents(project: string, ids: string[]): Promise<'deleted' | 'queued'>;
  /**
   * Remove a group from stored events (its key in `$groups` and its property snapshot in
   * `$group_props`); the events themselves stay with their people.
   */
  deleteGroupData(project: string, type: string, key: string): Promise<'deleted' | 'queued'>;
}

/** A span on its way into a telemetry store. */
export interface SpanRecord {
  project: string;
  /** The attributes of the resource that sent it, as JSON (shared by all of its spans). */
  resource: string;
  span: StoredSpan;
}

export interface TelemetryStore {
  readonly kind: 'd1' | 'lake';
  /** The dialect `query` takes. */
  readonly dialect: Dialect;
  /** Roughly how long until written rows are queryable. */
  readonly freshnessSeconds: number;
  /**
   * Store spans and count their requests in `span_metrics`. Returns the rows D1 took. Rejects
   * when the spans could not be stored, and then nothing was counted, so the sender's retry
   * counts once.
   */
  writeSpans(spans: SpanRecord[]): Promise<number>;
  /** Store log records and count them in `log_metrics`, on the same terms as `writeSpans`. */
  writeLogs(logs: LogRow[]): Promise<number>;
  /** Run one read-only statement over `spans` or `logs`. */
  query(sql: string): Promise<Row[]>;
}

/** Where each signal goes. A deployment may have the lake for one and not the other. */
export interface TelemetryStores {
  spans: TelemetryStore;
  logs: TelemetryStore;
}
