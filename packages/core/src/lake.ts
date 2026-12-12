/**
 * Lake mode table definitions: the Pipelines stream schemas that become the
 * Iceberg tables Basin SQL queries. Shared by the CLI (which creates streams)
 * and the Worker (which writes to them).
 *
 * Schemas are versioned. A Pipelines stream's schema can't change, and a sink
 * can't write to a table it didn't create, so a new column means a new table:
 * version 2 of `events` is `events_v2`, with its own stream, sink and pipeline
 * (`dataflare upgrade` creates them and points the Worker at them). Old tables
 * stay; queries read every version through a UNION ALL, with NULL for columns an
 * older version lacks (see `lakeTableSql`). To change a schema, add an entry to
 * LAKE_SCHEMA_CHANGES and bump LAKE_VERSION. Stream names are per deployment
 * (`<name>_events`, `<name>_events_v2`; see lakeResourceNames in the CLI).
 *
 * `spans` and `logs` are the telemetry tables: every span and log record sent over
 * OTLP. They are new tables, not a new version of `events`, and a deployment has them
 * only once it opts in (`dataflare upgrade --telemetry`), so LAKE_VERSION stays as it
 * is and the versions they hold data in are tracked apart from the event tables'
 * (LAKE_TELEMETRY_VERSIONS on the Worker; see `basin()` in sql/dialect.ts).
 */

import { EVENT_COLUMNS } from './events.ts';

export interface StreamField {
  name: string;
  type: 'string' | 'int64' | 'float64' | 'bool' | 'timestamp';
  required: boolean;
}

const INTEGER_COLUMNS = new Set(['ts_ms', 'received_ms']);
const OPTIONAL_COLUMNS = new Set(['user_id']);

export const LAKE_TABLES = {
  events: {
    fields: [
      ...EVENT_COLUMNS.map(
        (name): StreamField => ({
          name,
          type: INTEGER_COLUMNS.has(name) ? 'int64' : 'string',
          required: !OPTIONAL_COLUMNS.has(name),
        }),
      ),
      { name: 'ts', type: 'timestamp', required: true },
    ],
  },
  identities: {
    fields: [
      { name: 'project', type: 'string', required: true },
      { name: 'distinct_id', type: 'string', required: true },
      { name: 'person_id', type: 'string', required: true },
      { name: 'created_at', type: 'int64', required: true },
    ] satisfies StreamField[],
  },
  /** One row per OTLP span. `attributes`, `resource` and `events` are JSON text. */
  spans: {
    fields: [
      { name: 'project', type: 'string', required: true },
      { name: 'trace_id', type: 'string', required: true },
      { name: 'span_id', type: 'string', required: true },
      // Empty for a root span.
      { name: 'parent_id', type: 'string', required: true },
      { name: 'service', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true },
      { name: 'start_ms', type: 'int64', required: true },
      { name: 'end_ms', type: 'int64', required: true },
      { name: 'duration_ms', type: 'float64', required: true },
      // ok, error or unset.
      { name: 'status', type: 'string', required: true },
      { name: 'status_message', type: 'string', required: false },
      // A server span, or one without a parent: it stands for one request.
      { name: 'request', type: 'bool', required: true },
      { name: 'http_status', type: 'int64', required: false },
      { name: 'attributes', type: 'string', required: true },
      { name: 'resource', type: 'string', required: true },
      { name: 'events', type: 'string', required: true },
      { name: 'ts', type: 'timestamp', required: true },
    ] satisfies StreamField[],
  },
  /** One row per OTLP log record. `attributes` and `resource` are JSON text. */
  logs: {
    fields: [
      { name: 'project', type: 'string', required: true },
      { name: 'ts_ms', type: 'int64', required: true },
      { name: 'observed_ms', type: 'int64', required: true },
      { name: 'severity_number', type: 'int64', required: true },
      // trace, debug, info, warn, error or fatal.
      { name: 'severity', type: 'string', required: true },
      { name: 'body', type: 'string', required: true },
      { name: 'service', type: 'string', required: true },
      { name: 'trace_id', type: 'string', required: false },
      { name: 'span_id', type: 'string', required: false },
      { name: 'attributes', type: 'string', required: true },
      { name: 'resource', type: 'string', required: true },
      { name: 'ts', type: 'timestamp', required: true },
    ] satisfies StreamField[],
  },
  /** OTLP metric points. Preserve the original point alongside searchable scalar columns. */
  metric_points: {
    fields: [
      { name: 'project', type: 'string', required: true },
      { name: 'service', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'unit', type: 'string', required: true },
      { name: 'kind', type: 'string', required: true },
      { name: 'temporality', type: 'string', required: true },
      { name: 'monotonic', type: 'bool', required: true },
      { name: 'labels', type: 'string', required: true },
      { name: 'resource', type: 'string', required: true },
      { name: 'scope', type: 'string', required: true },
      { name: 'ts_ms', type: 'int64', required: true },
      { name: 'time_ns', type: 'string', required: true },
      { name: 'start_ns', type: 'string', required: true },
      { name: 'value', type: 'float64', required: false },
      { name: 'sample_count', type: 'int64', required: false },
      { name: 'bounds', type: 'string', required: true },
      { name: 'counts', type: 'string', required: true },
      { name: 'point', type: 'string', required: true },
      { name: 'ts', type: 'timestamp', required: true },
    ] satisfies StreamField[],
  },
} as const;

export type LakeTable = keyof typeof LAKE_TABLES;

/** The tables every lake deployment has. */
export const EVENT_TABLES = ['events', 'identities'] as const satisfies readonly LakeTable[];
/** The tables a lake deployment has once it opts in to telemetry. */
export const TELEMETRY_TABLES = [
  'spans',
  'logs',
  'metric_points',
] as const satisfies readonly LakeTable[];
export type TelemetryTable = (typeof TELEMETRY_TABLES)[number];

export const isTelemetryTable = (table: string): table is TelemetryTable =>
  (TELEMETRY_TABLES as readonly string[]).includes(table);

/** One schema change: the columns a table version adds (always optional, so older rows read as NULL). */
export interface LakeSchemaChange {
  version: number;
  table: LakeTable;
  add: StreamField[];
}

/** Every schema change since version 1, oldest first. Empty: all deployments are on version 1. */
export const LAKE_SCHEMA_CHANGES: readonly LakeSchemaChange[] = [];

/** The version new lake deployments are created at, and upgrades move to. */
export const LAKE_VERSION = Math.max(1, ...LAKE_SCHEMA_CHANGES.map((c) => c.version));

/** The fields of a table at a version. */
export function lakeFields(
  table: LakeTable,
  version: number,
  changes: readonly LakeSchemaChange[] = LAKE_SCHEMA_CHANGES,
): StreamField[] {
  return [
    ...LAKE_TABLES[table].fields,
    ...changes
      .filter((c) => c.table === table && c.version <= version)
      .flatMap((c) => c.add.map((f) => ({ ...f, required: false }))),
  ];
}

/** The Iceberg table holding a version: `events` for version 1, `events_v2` after. */
export function lakeTableName(table: LakeTable, version: number): string {
  return version <= 1 ? table : `${table}_v${version}`;
}

/** The JSON schema file `wrangler pipelines streams create --schema-file` expects. */
export function streamSchemaFile(
  table: LakeTable,
  version = 1,
  changes: readonly LakeSchemaChange[] = LAKE_SCHEMA_CHANGES,
): { fields: StreamField[] } {
  return { fields: lakeFields(table, version, changes) };
}

const SQL_TYPES: Record<StreamField['type'], string> = {
  string: 'VARCHAR',
  int64: 'BIGINT',
  float64: 'DOUBLE',
  bool: 'BOOLEAN',
  timestamp: 'TIMESTAMP',
};

/**
 * What queries read for a table: the table itself when one version exists, otherwise a UNION ALL
 * of every version projected to the newest schema, with NULL for the columns older versions lack.
 */
export function lakeTableSql(
  namespace: string,
  table: LakeTable,
  versions: readonly number[],
  changes: readonly LakeSchemaChange[] = LAKE_SCHEMA_CHANGES,
): string {
  const list = [...new Set(versions.length ? versions : [1])].sort((a, b) => a - b);
  if (list.length === 1) return `${namespace}.${lakeTableName(table, list[0]!)}`;
  const latest = lakeFields(table, list.at(-1)!, changes);
  const parts = list.map((v) => {
    const has = new Set(lakeFields(table, v, changes).map((f) => f.name));
    const cols = latest.map((f) =>
      has.has(f.name) ? f.name : `CAST(NULL AS ${SQL_TYPES[f.type]}) AS ${f.name}`,
    );
    return `SELECT ${cols.join(', ')} FROM ${namespace}.${lakeTableName(table, v)}`;
  });
  return `(${parts.join(' UNION ALL ')})`;
}

/** Parse the LAKE_VERSIONS Worker variable ("1,2"): the table versions queries read. */
export function parseLakeVersions(value: string | undefined): number[] {
  const list = (value ?? '')
    .split(',')
    .map((v) => Number(v.trim()))
    .filter((v) => Number.isInteger(v) && v >= 1);
  return list.length ? list : [1];
}
