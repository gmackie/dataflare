/**
 * OTLP/HTTP JSON trace exports, read into spans grouped by the resource (service) that sent
 * them. Exception events and the status message are kept as attributes: that's where Effect
 * puts a failure's type, message, stack and cause.
 *
 * Sizes are bounded (TELEMETRY_CAPS in core/telemetry.ts): string values are cut to 500
 * characters, 3,000 for a stack or a status message.
 */

import type { Span, SpanEvent, SpanStatus } from '@dataflare/core/observability';
import {
  type Attributes,
  LONG_VALUE_KEYS,
  normaliseSeverity,
  type Severity,
  TELEMETRY_CAPS,
} from '@dataflare/core/telemetry';

type AnyValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
  bytesValue?: string;
};
type KeyValue = { key: string; value?: AnyValue };

interface OtlpEvent {
  name?: string;
  timeUnixNano?: string | number;
  attributes?: KeyValue[];
}

interface OtlpSpan {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: number | string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  status?: { code?: number | string; message?: string };
  attributes?: KeyValue[];
  events?: OtlpEvent[];
}

interface OtlpRequest {
  resourceSpans?: {
    resource?: { attributes?: KeyValue[] };
    scopeSpans?: { spans?: OtlpSpan[] }[];
  }[];
}

export interface StoredSpan extends Span {
  traceId: string;
  /** A server span, or one without a parent: it stands for one request. */
  request: boolean;
  /** server, client, internal, producer, consumer or unspecified. */
  kind: string;
  /** End, in epoch milliseconds. */
  end: number;
  /** The duration to a fraction of a millisecond (`durationMs` is in whole ones). */
  preciseMs: number;
  /** The OTLP status message, where a failure says why. */
  statusMessage: string | null;
  /** `http.response.status_code`, or the older `http.status_code`. */
  httpStatus: number | null;
  /** Every span event (the first exception is also in `attributes`). */
  events: SpanEvent[];
  /**
   * Attributes that aren't a string, number or boolean (lists, maps, bytes), as JSON text. The
   * lake keeps them with the rest; the D1 copy leaves them out, as it always has.
   */
  extra: Attributes | null;
}

/** What every OTLP resource carries, whatever the signal. */
export interface OtlpSource {
  service: string;
  /** `dataflare.project`, when the resource names its project. */
  project: string | null;
}

export interface OtlpResource extends OtlpSource {
  /** Every resource attribute, for the lake. */
  attributes: Attributes;
  spans: StoredSpan[];
}

const SPAN_KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'];
/** How deep a list or map value may nest before the rest is left out. */
const MAX_VALUE_DEPTH = 8;

function value(v: AnyValue | undefined): string | number | boolean | undefined {
  if (!v) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  return undefined;
}

/** Any OTLP value as plain JSON: lists and maps nest, bytes stay base64 text. */
function plainValue(v: AnyValue | undefined, depth = 0): unknown {
  const simple = value(v);
  if (simple !== undefined || !v) return simple;
  if (v.bytesValue !== undefined) return v.bytesValue;
  if (depth >= MAX_VALUE_DEPTH) return undefined;
  if (v.arrayValue)
    return (v.arrayValue.values ?? []).map((item) => plainValue(item, depth + 1) ?? null);
  if (v.kvlistValue)
    return Object.fromEntries(
      (v.kvlistValue.values ?? []).map((kv) => [kv.key, plainValue(kv.value, depth + 1) ?? null]),
    );
  return undefined;
}

const cut = (key: string, text: string) =>
  text.slice(0, LONG_VALUE_KEYS.has(key) ? TELEMETRY_CAPS.longValue : TELEMETRY_CAPS.value);

/**
 * Attributes as a flat object of strings, numbers and booleans. Lists, maps and bytes go to
 * `complex` as JSON text when one is given, and are left out otherwise.
 */
function attributes(
  list: KeyValue[] | undefined,
  into: Attributes = {},
  complex?: Attributes,
): Attributes {
  for (const kv of list ?? []) {
    const v = value(kv.value);
    if (v !== undefined) into[kv.key] = typeof v === 'string' ? cut(kv.key, v) : v;
    else if (complex) {
      const nested = plainValue(kv.value);
      if (nested !== undefined)
        complex[kv.key] = JSON.stringify(nested).slice(0, TELEMETRY_CAPS.value);
    }
  }
  return into;
}

/** Nanoseconds since the epoch as OTLP writes them (a decimal string), 0 when unusable. */
function nanos(n: unknown): bigint {
  try {
    return typeof n === 'string' || typeof n === 'number' ? BigInt(n) : 0n;
  } catch {
    return 0n;
  }
}

const nanosToMs = (n: unknown) => Number(nanos(n) / 1_000_000n);

/** OTLP status codes: 1 OK, 2 ERROR, anything else unset. */
function status(code: number | string | undefined): SpanStatus {
  if (code === 2 || code === 'STATUS_CODE_ERROR') return 'error';
  if (code === 1 || code === 'STATUS_CODE_OK') return 'ok';
  return 'unset';
}

function kindName(kind: number | string | undefined): string {
  if (typeof kind === 'number') return SPAN_KINDS[kind] ?? 'unspecified';
  return String(kind ?? 'SPAN_KIND_UNSPECIFIED')
    .replace(/^SPAN_KIND_/, '')
    .toLowerCase();
}

const hexId = (id: string | undefined, length: number) =>
  typeof id === 'string' && new RegExp(`^[0-9a-f]{${length}}$`, 'i').test(id)
    ? id.toLowerCase()
    : null;

/** The service and project of a resource, with all of its attributes. */
function resourceOf(list: KeyValue[] | undefined): OtlpSource & { attributes: Attributes } {
  const all: Attributes = {};
  attributes(list, all, all);
  const project = all['dataflare.project'];
  return {
    service: String(all['service.name'] ?? ''),
    project: typeof project === 'string' ? project : null,
    attributes: all,
  };
}

function spanEvents(list: OtlpEvent[] | undefined): SpanEvent[] {
  return (list ?? []).slice(0, TELEMETRY_CAPS.events).map((e) => {
    const attrs: Attributes = {};
    attributes(e.attributes, attrs, attrs);
    return {
      name: String(e.name ?? '').slice(0, TELEMETRY_CAPS.name),
      ts_ms: nanosToMs(e.timeUnixNano),
      attributes: attrs,
    };
  });
}

function httpStatus(attrs: Attributes): number | null {
  const code = Number(attrs['http.response.status_code'] ?? attrs['http.status_code']);
  return Number.isInteger(code) && code >= 100 && code <= 999 ? code : null;
}

/**
 * The span's attributes, its kind, status message and its first exception event. Its own lists
 * and maps go to `complex`.
 */
function spanAttributes(s: OtlpSpan, kind: string, complex: Attributes): Span['attributes'] {
  const attrs = attributes(s.attributes, {}, complex);
  attrs['span.kind'] = kind;
  if (s.status?.message)
    attrs['otel.status_message'] = s.status.message.slice(0, TELEMETRY_CAPS.longValue);
  const exception = s.events?.find((e) => e.name === 'exception');
  if (exception) attributes(exception.attributes, attrs);
  return attrs;
}

/** One OTLP span, or null without a valid trace and span id. */
function toStoredSpan(s: OtlpSpan, service: string): StoredSpan | null {
  const traceId = hexId(s.traceId, 32);
  const spanId = hexId(s.spanId, 16);
  if (!traceId || !spanId) return null;
  const start = nanosToMs(s.startTimeUnixNano);
  const end = nanosToMs(s.endTimeUnixNano);
  const parentId = hexId(s.parentSpanId, 16);
  const kind = kindName(s.kind);
  const complex: Attributes = {};
  const attrs = spanAttributes(s, kind, complex);
  const failed = status(s.status?.code) === 'error' || 'exception.type' in attrs;
  return {
    traceId,
    spanId,
    parentId,
    name: String(s.name ?? 'span').slice(0, TELEMETRY_CAPS.name),
    service,
    start,
    durationMs: Math.max(0, end - start),
    status: failed ? 'error' : status(s.status?.code),
    attributes: attrs,
    request: kind === 'server' || parentId === null,
    kind,
    end: Math.max(start, end),
    preciseMs: Math.max(
      0,
      Number(nanos(s.endTimeUnixNano) - nanos(s.startTimeUnixNano)) / 1_000_000,
    ),
    statusMessage: s.status?.message ? s.status.message.slice(0, TELEMETRY_CAPS.longValue) : null,
    httpStatus: httpStatus(attrs),
    events: spanEvents(s.events),
    extra: Object.keys(complex).length > 0 ? complex : null,
  };
}

/** The resources of an OTLP JSON export, each with its service and spans. */
export function parseOtlp(body: unknown): OtlpResource[] {
  const resources: OtlpResource[] = [];
  for (const rs of ((body ?? {}) as OtlpRequest).resourceSpans ?? []) {
    const resource = resourceOf(rs.resource?.attributes);
    const raw = (rs.scopeSpans ?? []).flatMap((scope) => scope.spans ?? []);
    const spans: StoredSpan[] = [];
    for (const span of raw.map((s) => toStoredSpan(s, resource.service)))
      if (span) spans.push(span);
    resources.push({ ...resource, spans });
  }
  return resources;
}

interface OtlpLogRecord {
  timeUnixNano?: string | number;
  observedTimeUnixNano?: string | number;
  severityNumber?: number | string;
  severityText?: string;
  body?: AnyValue;
  attributes?: KeyValue[];
  traceId?: string;
  spanId?: string;
  eventName?: string;
}

interface OtlpLogsRequest {
  resourceLogs?: {
    resource?: { attributes?: KeyValue[] };
    scopeLogs?: { logRecords?: OtlpLogRecord[] }[];
  }[];
}

interface ParsedLog {
  /** When it happened, in epoch milliseconds. */
  ts: number;
  /** When the SDK or collector saw it. */
  observed: number;
  severity: Severity;
  severityNumber: number;
  body: string;
  traceId: string | null;
  spanId: string | null;
  attributes: Attributes;
}

export interface OtlpLogResource extends OtlpSource {
  attributes: Attributes;
  logs: ParsedLog[];
}

/** A log body as text: a string as it is, anything else (a number, a list, a map) as JSON. */
function bodyText(body: AnyValue | undefined): string {
  const plain = plainValue(body);
  if (plain === undefined) return '';
  return (typeof plain === 'string' ? plain : JSON.stringify(plain)).slice(0, TELEMETRY_CAPS.body);
}

/** A trace or span id, or null when the record has none (which senders also write as zeros). */
const linkId = (id: string | undefined, length: number) => {
  const hex = hexId(id, length);
  return hex && !/^0+$/.test(hex) ? hex : null;
};

function toParsedLog(r: OtlpLogRecord, now: number): ParsedLog {
  const observed = nanosToMs(r.observedTimeUnixNano);
  // Without a time of its own a record happened when it was observed, or failing that, now.
  const ts = nanosToMs(r.timeUnixNano) || observed || now;
  const attrs: Attributes = {};
  attributes(r.attributes, attrs, attrs);
  if (r.eventName && attrs['event.name'] === undefined)
    attrs['event.name'] = String(r.eventName).slice(0, TELEMETRY_CAPS.value);
  const { severity, severity_number } = normaliseSeverity(r.severityNumber, r.severityText);
  return {
    ts,
    observed: observed || ts,
    severity,
    severityNumber: severity_number,
    body: bodyText(r.body),
    traceId: linkId(r.traceId, 32),
    spanId: linkId(r.spanId, 16),
    attributes: attrs,
  };
}

/** The resources of an OTLP JSON logs export, each with its service and log records. */
export function parseOtlpLogs(body: unknown, now: number): OtlpLogResource[] {
  return (((body ?? {}) as OtlpLogsRequest).resourceLogs ?? []).map((rl) => ({
    ...resourceOf(rl.resource?.attributes),
    logs: (rl.scopeLogs ?? [])
      .flatMap((scope) => scope.logRecords ?? [])
      .map((r) => toParsedLog(r, now)),
  }));
}
