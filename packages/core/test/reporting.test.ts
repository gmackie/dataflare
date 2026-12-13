import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpOutcomesSql } from '../src/insights/reporting.ts';
import { sqlite } from '../src/sql/dialect.ts';
import { createDb } from './helpers.ts';

test('counts HTTP outcomes once per project, trace and request span with a valid code', () => {
  const db = createDb();
  db.exec(`CREATE TABLE spans(project TEXT, trace_id TEXT, span_id TEXT, request INTEGER, start_ms INTEGER, http_status INTEGER);
    INSERT INTO spans VALUES
      ('a','t','1',1,10,503), ('a','t','1',1,10,503), ('a','t','2',1,15,500),
      ('a','t','3',1,15,404), ('a','t','4',1,15,200), ('a','u','1',1,15,599),
      ('a','t','5',0,15,503), ('a','t','6',1,15,NULL), ('a','t','7',1,15,600),
      ('a','t','8',1,9,503), ('a','t','9',1,20,503), ('b','t','1',1,10,503)`);
  const read = (project?: string) =>
    db
      .prepare(httpOutcomesSql(sqlite, { from: 10, to: 20 }, project))
      .all()
      .map((r) => ({ ...r }));
  assert.deepEqual(read('a'), [{ project: 'a', observed: 5, failures: 3, unavailable: 1 }]);
  assert.equal(read().length, 2);
  db.close();
});
