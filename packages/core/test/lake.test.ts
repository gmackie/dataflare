import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EVENT_TABLES,
  isTelemetryTable,
  LAKE_TABLES,
  LAKE_VERSION,
  type LakeSchemaChange,
  lakeFields,
  lakeTableName,
  lakeTableSql,
  parseLakeVersions,
  streamSchemaFile,
  TELEMETRY_TABLES,
} from '../src/lake.ts';
import { basin } from '../src/sql/dialect.ts';

const V2: LakeSchemaChange[] = [
  { version: 2, table: 'events', add: [{ name: 'locale', type: 'string', required: true }] },
];

describe('lake schema versions', () => {
  it('starts every deployment on version 1 until a change is added', () => {
    assert.equal(LAKE_VERSION, 1);
    assert.deepEqual(lakeFields('events', 1), LAKE_TABLES.events.fields);
    assert.equal(lakeTableName('events', 1), 'events');
    assert.equal(lakeTableSql('glass', 'events', [1]), 'glass.events');
    assert.equal(basin('glass').table('events'), 'glass.events');
  });

  it('adds columns as optional in later versions only', () => {
    const v2 = lakeFields('events', 2, V2);
    assert.deepEqual(v2.at(-1), { name: 'locale', type: 'string', required: false });
    assert.equal(lakeFields('events', 1, V2).length, LAKE_TABLES.events.fields.length);
    assert.deepEqual(lakeFields('identities', 2, V2), LAKE_TABLES.identities.fields);
    assert.equal(lakeTableName('events', 2), 'events_v2');
    assert.deepEqual(
      streamSchemaFile('events', 2, V2)
        .fields.map((f) => f.name)
        .slice(-2),
      ['ts', 'locale'],
    );
  });

  it('reads every version through a UNION ALL, with NULL for columns older tables lack', () => {
    const sql = lakeTableSql('glass', 'events', [2, 1], V2);
    assert.match(
      sql,
      /^\(SELECT .* FROM glass\.events UNION ALL SELECT .* FROM glass\.events_v2\)$/,
    );
    assert.match(sql, /CAST\(NULL AS VARCHAR\) AS locale FROM glass\.events UNION/);
    assert.match(sql, /, locale FROM glass\.events_v2\)$/);
    // A deployment created on version 2 has only the new table.
    assert.equal(lakeTableSql('glass', 'events', [2], V2), 'glass.events_v2');
    assert.equal(basin('glass', [1, 2], V2).table('events'), sql);
  });

  it('adds the telemetry tables without a new version', () => {
    assert.equal(LAKE_VERSION, 1);
    assert.deepEqual([...EVENT_TABLES, ...TELEMETRY_TABLES], Object.keys(LAKE_TABLES));
    assert.equal(isTelemetryTable('spans'), true);
    assert.equal(isTelemetryTable('events'), false);
    assert.equal(lakeTableName('spans', 1), 'spans');
    assert.equal(basin('glass').table('logs'), 'glass.logs');
    assert.equal(basin('glass').table('spans', true), 'glass.spans');
    const columns = (table: 'spans' | 'logs') =>
      Object.fromEntries(
        streamSchemaFile(table).fields.map((f) => [f.name, `${f.type}${f.required ? '' : '?'}`]),
      );
    assert.deepEqual(columns('spans'), {
      project: 'string',
      trace_id: 'string',
      span_id: 'string',
      parent_id: 'string',
      service: 'string',
      name: 'string',
      kind: 'string',
      start_ms: 'int64',
      end_ms: 'int64',
      duration_ms: 'float64',
      status: 'string',
      status_message: 'string?',
      request: 'bool',
      http_status: 'int64?',
      attributes: 'string',
      resource: 'string',
      events: 'string',
      ts: 'timestamp',
    });
    assert.deepEqual(columns('logs'), {
      project: 'string',
      ts_ms: 'int64',
      observed_ms: 'int64',
      severity_number: 'int64',
      severity: 'string',
      body: 'string',
      service: 'string',
      trace_id: 'string?',
      span_id: 'string?',
      attributes: 'string',
      resource: 'string',
      ts: 'timestamp',
    });
  });

  it('reads the telemetry tables at their own versions', () => {
    // Opted in before the schema change: the telemetry tables follow the event tables.
    assert.match(
      basin('glass', [1, 2], V2).table('spans'),
      /^\(SELECT .* FROM glass\.spans UNION ALL SELECT .* FROM glass\.spans_v2\)$/,
    );
    // Opted in after it: there is no `spans`, only `spans_v2`, while events have both.
    const late = basin('glass', [1, 2], V2, [2]);
    assert.equal(late.table('spans'), 'glass.spans_v2');
    assert.equal(late.table('logs'), 'glass.logs_v2');
    assert.match(late.table('events'), /FROM glass\.events UNION ALL .* FROM glass\.events_v2/);
    // A change to `events` adds nothing to the telemetry tables' columns.
    assert.deepEqual(lakeFields('spans', 2, V2), LAKE_TABLES.spans.fields);
  });

  it('parses LAKE_VERSIONS', () => {
    assert.deepEqual(parseLakeVersions(undefined), [1]);
    assert.deepEqual(parseLakeVersions('1, 2'), [1, 2]);
    assert.deepEqual(parseLakeVersions('nonsense'), [1]);
  });
});
