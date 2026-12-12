import { z } from 'zod/v4';
import { HttpError } from '../http.ts';
import type { ProjectResolver } from './otlp-request.ts';

const decimal = z.string().regex(/^\d{1,20}$/);
const integer = z
  .union([decimal, z.int().nonnegative()])
  .transform(Number)
  .pipe(z.int().nonnegative());
const nanos = z.union([decimal, z.int().nonnegative()]).transform(String);
const attribute = z.object({
  key: z.string().min(1).max(128),
  value: z.union([
    z.object({ stringValue: z.string().max(500) }),
    z.object({ intValue: z.union([z.string().regex(/^-?\d{1,20}$/), z.int()]) }),
    z.object({ doubleValue: z.number() }),
    z.object({ boolValue: z.boolean() }),
  ]),
});
const attributes = z
  .array(attribute)
  .max(32)
  .default([])
  .transform((list) => {
    const pairs = list.map(({ key, value }) => [key, String(Object.values(value)[0])] as const);
    return Object.fromEntries(pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) as Record<
      string,
      string
    >;
  });
const seriesDetails = z.object({ attributes }).prefault({});
const metrics = z.object({
  dataPoints: z.array(z.unknown()).default([]),
  aggregationTemporality: z.number().optional(),
  isMonotonic: z.boolean().default(false),
});
const metric = z.object({
  name: z.string().min(1).max(255),
  unit: z.string().max(63).default(''),
  gauge: metrics.optional(),
  sum: metrics.optional(),
  histogram: metrics.optional(),
  summary: metrics.optional(),
  exponentialHistogram: metrics.optional(),
});
const envelope = z.object({
  resourceMetrics: z.array(
    z.object({
      resource: seriesDetails,
      scopeMetrics: z
        .array(
          z.object({
            scope: z
              .object({
                name: z.string().max(255).default(''),
                version: z.string().max(128).default(''),
                attributes,
              })
              .prefault({}),
            metrics: z.array(metric).default([]),
          }),
        )
        .default([]),
    }),
  ),
});
const base = z.object({
  timeUnixNano: nanos,
  startTimeUnixNano: nanos.default('0'),
  attributes,
  flags: z.literal(0).optional(),
});
const scalar = base.extend({
  asDouble: z.number().optional(),
  asInt: z.union([z.string().regex(/^-?\d{1,20}$/), z.int()]).optional(),
});
const distribution = base.extend({
  sum: z.number().optional(),
  count: integer,
  explicitBounds: z.array(z.number()).max(64).default([]),
  bucketCounts: z.array(integer).max(65).default([]),
});

type Metric = z.infer<typeof metric>;
type Kind = 'gauge' | 'sum' | 'histogram';
type Group = { project: string | null; service: string; scope: string; resource: string };
function measurement(kind: Kind, raw: unknown) {
  if (kind !== 'histogram') {
    const p = scalar.parse(raw);
    if ((p.asDouble === undefined) === (p.asInt === undefined)) return null;
    const value = p.asDouble ?? Number(p.asInt);
    if (p.asInt !== undefined && !Number.isSafeInteger(value)) return null;
    return { p, value, sample_count: null, bounds: [], counts: [] };
  }
  const p = distribution.parse(raw);
  const { explicitBounds: bounds, bucketCounts: counts } = p;
  if (bounds.some((v, i) => i > 0 && v <= bounds[i - 1]!)) return null;
  if (
    (bounds.length || counts.length) &&
    (counts.length !== bounds.length + 1 || counts.reduce((a, b) => a + b, 0) !== p.count)
  )
    return null;
  return { p, value: p.sum ?? null, sample_count: p.count, bounds, counts };
}

function point(group: Group, project: string, m: Metric, kind: Kind, raw: unknown, now: number) {
  const data = measurement(kind, raw);
  if (!data) return null;
  const { p, value, sample_count, bounds, counts } = data;
  const ns = BigInt(p.timeUnixNano);
  const ts_ms = Number(ns / 1000000n);
  if (!ts_ms || ts_ms > now + 300000 || BigInt(p.startTimeUnixNano) > ns) return null;
  const labels = JSON.stringify(p.attributes);
  const info = m[kind]!;
  const temporality =
    kind === 'gauge'
      ? 'instant'
      : ({ 1: 'delta', 2: 'cumulative' } as Record<number, string>)[
          info.aggregationTemporality ?? 0
        ];
  if (!temporality || labels.length > 1024 || Object.keys(p.attributes).length > 16) return null;
  const encoded = JSON.stringify(raw);
  if (encoded.length > 16384) return null;
  return {
    ...group,
    project,
    name: m.name,
    unit: m.unit,
    kind,
    temporality,
    monotonic: kind === 'sum' && info.isMonotonic,
    labels,
    ts_ms,
    time_ns: String(ns),
    start_ns: String(BigInt(p.startTimeUnixNano)),
    value,
    sample_count,
    bounds: JSON.stringify(bounds),
    counts: JSON.stringify(counts),
    point: encoded,
    ts: new Date(ts_ms).toISOString(),
  };
}

export type MetricPoint = NonNullable<ReturnType<typeof point>>;

function parseMetric(group: Group, project: string | null, m: Metric, now: number) {
  const kinds = (['gauge', 'sum', 'histogram', 'summary', 'exponentialHistogram'] as const).filter(
    (k) => m[k],
  );
  if (kinds.length !== 1)
    throw new HttpError(
      400,
      'Expected one metric type per instrument',
      'Send a gauge, sum or explicit histogram.',
    );
  const kind = kinds[0]!;
  const points = m[kind]!.dataPoints;
  const rows: MetricPoint[] = [];
  if (project && kind !== 'summary' && kind !== 'exponentialHistogram') {
    for (const raw of points) {
      try {
        const row = point(group, project, m, kind, raw, now);
        if (row) rows.push(row);
      } catch (err) {
        if (!(err instanceof z.ZodError)) throw err;
      }
    }
  }
  return { rows, total: points.length };
}

export function parseMetrics(body: unknown, resolve: ProjectResolver, now: number) {
  const rows: MetricPoint[] = [];
  let total = 0;
  for (const item of envelope.parse(body).resourceMetrics) {
    const attrs = item.resource.attributes;
    const source = {
      service: attrs['service.name'] ?? '',
      project: attrs['dataflare.project'] ?? null,
    };
    const resource = JSON.stringify(attrs);
    const project = resolve(source);
    for (const scope of item.scopeMetrics) {
      const group = { ...source, resource, scope: JSON.stringify(scope.scope) };
      if (resource.length + group.scope.length > 2048)
        throw new HttpError(
          413,
          'Metric resource and scope exceed 2048 characters',
          'Remove high-cardinality attributes.',
        );
      for (const m of scope.metrics) {
        const parsed = parseMetric(group, project, m, now);
        total += parsed.total;
        if (total > 500)
          throw new HttpError(
            413,
            'Too many metric points',
            'Send at most 500 points per request.',
          );
        rows.push(...parsed.rows);
      }
    }
  }
  return { rows, total };
}
