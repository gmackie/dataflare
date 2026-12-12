import type { Dialect } from './sql/dialect.ts';

interface Window {
  project: string;
  from: number;
  to: number;
}

export interface Dependency {
  caller: string;
  callee: string | null;
  evidence: 'server' | 'peer' | 'database' | 'host' | 'unknown';
  calls: number;
  failed: number;
  meanMs: number;
  traceId: string;
}

/** A server child outranks a declared peer. Never use raw URLs or DB statements as peers.
 * Group by the client span identity first, so retries and multiple children cannot inflate counts. */
export function dependencySql(d: Dialect, range: Window) {
  const kind = d.jsonText('attributes', ['span.kind']);
  const attribute = (key: string) => `NULLIF(${d.jsonString('attributes', [key])}, '')`;
  const peer = `COALESCE(${attribute('service.peer.name')}, ${attribute('peer.service')})`;
  const database = `COALESCE(${attribute('db.system.name')}, ${attribute('db.system')})`;
  return `WITH scoped AS (
 SELECT trace_id, span_id, parent_id, service, status, duration_ms, ${kind} AS span_kind, ${peer} AS peer_name,
   ${database} AS db_name, ${attribute('server.address')} AS server_address
 FROM ${d.table('spans')}
 WHERE project = ${d.str(range.project)} AND start_ms >= ${d.num(range.from)} AND start_ms < ${d.num(range.to)}
), calls AS (
 SELECT c.trace_id, c.span_id, MIN(c.service) AS caller, MIN(NULLIF(s.service, '')) AS remote_service,
   MIN(c.peer_name) AS declared_peer, MIN(c.db_name) AS db_type, MIN(c.server_address) AS address, MAX(c.duration_ms) AS elapsed,
   MAX(CASE WHEN c.status = 'error' OR s.status = 'error' THEN 1 ELSE 0 END) AS failed
 FROM scoped c LEFT JOIN scoped s
   ON s.trace_id = c.trace_id AND s.parent_id = c.span_id AND s.span_kind = 'server'
 WHERE c.span_kind = 'client'
 GROUP BY c.trace_id, c.span_id
), edges AS (
 SELECT caller, COALESCE(remote_service, declared_peer, db_type, address) AS callee,
   CASE WHEN remote_service IS NOT NULL THEN 'server' WHEN declared_peer IS NOT NULL THEN 'peer' WHEN db_type IS NOT NULL THEN 'database' WHEN address IS NOT NULL THEN 'host' ELSE 'unknown' END AS evidence,
   elapsed, failed, trace_id FROM calls
)
SELECT caller, callee, evidence, COUNT(*) AS requests, SUM(failed) AS failures,
 AVG(elapsed) AS mean_ms, MIN(trace_id) AS example_trace
FROM edges GROUP BY caller, callee, evidence
ORDER BY requests DESC, caller, callee, evidence LIMIT 101`;
}

export interface EventLink {
  time: number;
  event: string;
  session: string;
  traceId: string | null;
  issue: string | null;
  release: string | null;
  replay: string | null;
}

/** Return only correlation fields. Never ship event payloads or user identifiers to the trace view. */
export function eventLinksSql(d: Dialect, q: Window & { trace_id?: string; session_id?: string }) {
  const trace = d.jsonString('props', ['$trace_id']);
  const match = q.trace_id
    ? `${trace} = ${d.str(q.trace_id)}`
    : `session_id = ${d.str(q.session_id!)}`;
  return `SELECT DISTINCT id, ts_ms, session_id, event, ${trace} AS trace_id,
  CASE WHEN event = '$exception' THEN ${d.jsonString('props', ['$issue_id'])} END AS issue_id,
  ${d.jsonString('props', ['$release'])} AS release_name
FROM ${d.table('events')}
WHERE project = ${d.str(q.project)} AND ts_ms >= ${d.num(q.from)} AND ts_ms < ${d.num(q.to)} AND ${match}
ORDER BY ts_ms DESC, id DESC LIMIT 101`;
}
