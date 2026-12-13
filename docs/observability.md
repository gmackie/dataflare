# Worker observability

Dataflare can show the health of the service behind each site next to its analytics: requests,
failures by outcome, median and p99 latency, and recent traces with every span.

- API: `GET /api/observability?project=<id>&from=-24h` and
  `GET /api/observability/traces/<trace id>?project=<id>`
- MCP: `worker_health` and `get_trace`
- iPhone app: the **Worker** tab of a site

Dataflare reads Cloudflare first and falls back to OTLP spans.

If a discovered or configured Worker reports zero requests while the project has
OTLP requests, automatic health readings use the application totals. The response
identifies the source. An explicit Worker query keeps its zero count, as does an
alert pinned to Cloudflare. Never sum the two views of traffic.

## Fleet reporting

`GET /api/reporting-coverage` covers the latest complete 24 hours of five-minute
buckets and the preceding day. Add `?project=shop` to narrow the query. The result
includes quiet registrations. Events count distinct IDs per signal and day. The
emitter takes precedence over the OS, so mobile browsers count as web. Verification
and known test builds are separate. Untagged native events remain visible with
their platform. `withBuild` requires both version and build. `productionBuild` also
requires the app to declare production distribution. Neither proves a store release.

Backend totals use D1 request, log and metric rollups. Last seen is the bucket
start for those signals. Retention can trim the previous day and lake writes can
lag. A gap can reflect low usage. `failedRequests` counts request spans marked
as errors, including exceptions. It differs from Cloudflare Worker exceptions.
Add `outcomes=http` to scan the full span lake for HTTP status codes. The
`http.observed` denominator counts distinct request spans carrying 100–599,
`failures` counts 5xx and `unavailable` counts 503. This scan deduplicates
project, trace and span IDs. Only `httpSource=lake` supplies HTTP totals.
The sampled D1 trace store cannot supply complete HTTP totals.

## Cloudflare Workers (primary)

Dataflare finds the Worker serving a site from the site's domains: the hosts its pageviews come
from, or its allowed origins before it has any. It matches them against Workers custom domains and
`<script>.<subdomain>.workers.dev`. Pass `service=<script>`, or set the project's `worker` setting, to name a Worker yourself.

1. Turn on traces in the site Worker's wrangler config:

   ```jsonc
   "observability": { "enabled": true, "traces": { "enabled": true } }
   ```

2. Create an account API token with **Workers Observability: Edit** (Cloudflare's telemetry query
   is a POST) and **Workers Scripts: Read**, for every account whose Workers serve your sites.
3. Set it on the Dataflare Worker, with those accounts:

   ```sh
   wrangler secret put CF_OBSERVABILITY_TOKEN
   # vars: CF_OBSERVABILITY_ACCOUNTS = "<account id>,<account id>"
   ```

   Without these, Dataflare tries `CF_API_TOKEN` and `CF_ACCOUNT_ID`.

Workers Observability keeps events for 7 days, so longer ranges are cut to the last week.

## OTLP and Effect

Effect apps (and any OpenTelemetry service) send OTLP/HTTP traces with JSON encoding to the
Dataflare Worker using the server key (`dataflare key --server`). Send them directly:

```sh
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://<dataflare>/otlp/v1/traces
OTEL_EXPORTER_OTLP_PROTOCOL=http/json
OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <server key>,X-Dataflare-Project=<project>"
```

For Effect 4 on the server, install a JSON OTLP tracer layer in the application
runtime. This example sends a single span and flushes it when the layer closes.

```ts
import { Effect, Layer } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { OtlpSerialization, OtlpTracer } from 'effect/observability';

const key = process.env.DATAFLARE_SERVER_KEY;
if (!key) throw new Error('Set DATAFLARE_SERVER_KEY in the server environment');

const telemetry = OtlpTracer.layer({
  url: 'https://<dataflare>/otlp/v1/traces',
  resource: { serviceName: 'checkout' },
  headers: {
    Authorization: `Bearer ${key}`,
    'X-Dataflare-Project': 'checkout',
  },
  maxBatchSize: 1000,
}).pipe(Layer.provide(OtlpSerialization.layerJson), Layer.provide(FetchHttpClient.layer));

await Effect.runPromise(
  Effect.void.pipe(Effect.withSpan('checkout.example'), Effect.provide(telemetry)),
);
```

Use a stable layer for a long-running service. For logs, use
`OtlpLogger.layer` with the same JSON and HTTP layers, and point it at
`/otlp/v1/logs`. Keep the server key in the server environment.

Alternatively, forward signals from a collector by adding an exporter to its
pipeline:

```yaml
exporters:
  otlphttp/dataflare:
    traces_endpoint: https://<dataflare>/otlp/v1/traces
    encoding: json
    headers: { Authorization: "Bearer ${env:DATAFLARE_SERVER_KEY}" }
```

A collector batch carries many services. Each service's spans go to a project: the
`X-Dataflare-Project` header (which applies to the whole request), else the `dataflare.project`
resource attribute, else a project whose `services` setting lists the `service.name`, else the
project whose id is the service name, with or without a `-web`, `-api`, `-app`, `-worker`,
`-onebox`, `-server` or `-console` suffix. Previews (`-beta`, `-staging`, `-preview`, `-pr-N`)
and services that match no project are dropped, and the response's `partialSuccess.rejectedSpans`
counts them.

What's kept:

- **Every request** (a server span, or a span without a parent) counts towards per-endpoint
  metrics: requests, failures and a latency histogram per root span name, in 5-minute buckets.
  Ids in names (`/orders/123`) fold to `:id`.
- **Whole traces** are stored when any span failed, a request took at least `GLASS_SPAN_SLOW_MS`
  (default 1000), or the trace id falls in the `GLASS_SPAN_SAMPLE_RATE` sample (default 1 without a span lake and 0.01 with it;
  observe.gmac.io keeps 1%). The same traces are sampled in every batch.
- **Failures:** the span status message and the first `exception` event (`exception.type`,
  `exception.message`, `exception.stacktrace`, up to 3,000 characters). That's where Effect records
  a failure's `Cause`.

Both are kept for 14 days (`GLASS_SPAN_RETENTION_DAYS`). The response's `app` holds the OTLP view
(services, totals, top endpoints and stored traces). When a site has no Cloudflare Worker, the
OTLP numbers are the site's numbers. Requests carry at most 5,000 spans, plain or gzipped. Protobuf isn't
supported: the endpoint answers 415.

A lake deployment can opt in to Iceberg storage for OTLP spans, logs and metric points with
`dataflare init --lake --telemetry-lake`. This provisions separate streams for
each signal and preserves the bindings on later runs. The daily lake
maintenance job applies the configured lake retention to these tables.

`GLASS_SPAN_KEEP_PER_ENDPOINT` caps the additional D1 traces kept for each
project, service, endpoint and five-minute bucket. Slow and failed traces have
separate budgets, and randomly sampled traces are retained independently. The
default is 20 when the span stream is bound. Observe keeps two slow and two
failed traces per endpoint and bucket, treats requests of at least five seconds
as slow, and keeps D1 spans and rollups for five days. The lake retains the
full span stream.
Every request still counts in the D1 rollups, including slow requests.

## Browser events and traces

If your site already uses OpenTelemetry, give the Dataflare SDK a callback that
reads the active span when an event is captured.

```ts
import { trace } from '@opentelemetry/api';
import { glass } from '@gmacko/dataflare-web';

glass.init({
  host: '/_glass',
  project: 'checkout',
  traceContext: () => trace.getActiveSpan()?.spanContext(),
});
```

Dataflare stores the IDs as event properties `$trace_id` and `$span_id` on
events with a session. Cookieless capture omits them. Use the trace ID and
event time to look up the span via
`GET /api/observability/traces/{trace_id}?project=checkout&from=…&to=…`.
The app's OpenTelemetry instrumentation controls span export and propagation
to the app's own backend. Dataflare's browser capture does not send OTLP or
attach a server credential.

## Metrics

Send OTLP/HTTP JSON to `POST /otlp/v1/metrics` with the server key. Use the
same project routing as traces. A collector can add `metrics_endpoint` to the
exporter above and use that exporter in its metrics pipeline. Start with a
small set of instruments. Avoid personal data or unbounded IDs in attributes
and exemplars. Keep existing exporters active during the pilot.

In **Observability → Metrics**, filter by metric name, service or one exact
label pair. The read API and the `query_metrics` MCP tool take the same inputs.

```sh
curl -G "$DATAFLARE_URL/api/observability/metrics" \
  -H "Authorization: Bearer $DATAFLARE_READ_KEY" \
  --data-urlencode project=shop --data-urlencode from=-1h \
  --data-urlencode name=queue.depth --data-urlencode label=region \
  --data-urlencode value=east
```

| Source              | Resolution and limits                                                                                                                                                                                                                                                 |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rollups` (default) | Five-minute UTC buckets overlapping the requested range. D1 retains 48 hours. Read at most 24 hours and 500 rows per query. Check `truncated` and narrow the filters if needed.                                                                                       |
| `lake`              | Latest 100 matching points from `glass.metric_points` over up to seven days. Allow about two minutes for ingestion. Requires `METRIC_POINTS_STREAM`.                                                                                                                  |
| `workers`           | Minute-level request and subrequest counts and median CPU and wall time in microseconds for up to 24 hours. Uses Cloudflare Analytics and requires Account Analytics Read. Set the project’s Worker script or configure its allowed origins and Workers Scripts Read. |

**Rollup semantics.** Each series includes project, service, instrument,
unit, kind, temporality, monotonicity, labels, histogram bounds and a resource
and instrumentation scope fingerprint. Gauges report the latest value and
arithmetic mean. Delta sums add. Delta histograms combine counts by explicit
bucket and compute the mean from total sum and count when available.
Cumulative sums and histograms keep the latest snapshot in each bucket,
including the start timestamp. A restart replaces the previous value.
Do not add cumulative buckets or calculate a rate across a reset.

**Limits and retries.** Send up to 500 points per request with scalar
attributes. Use at most 16 point labels, 1,024 characters of labels and 64
explicit bounds. Unsupported summaries, exponential histograms and invalid
points count toward OTLP partial rejection. Check `partialSuccess` for
rejected points and skipped D1 updates. D1 accepts 100 series per project per
five-minute bucket and up to 300 unique gauge or delta timestamps per series
per bucket. Repeated series timestamps do not increase the D1 total. The lake
receives accepted points first, including points outside D1 limits. Delivery
is at least once, so deduplicate exact retries in raw exports. Without the
stream only recent rollups are retained.

## Observe span archive

Observe's cold archive is the private `dataflare-observe-span-archive` bucket
on NewNAS MinIO. The target is 30 days queryable in Iceberg and 365 days
total for spans. Keep the existing 365-day Iceberg retention during the
shadow archive. Logs continue to use their existing Iceberg retention.

Dataflare’s `lake-maintain` workflow runs the Observe archive every day at
03:17 UTC. It exports the UTC day two days before the run date. It also
re-exports days seven and 28 days before the run date to capture late spans.
The first archived date is 2026-12-09. Each pass pins one Iceberg snapshot
and starts a fresh process for each hour. It publishes a daily manifest
only after all 24 hours pass readback. Run the same workflow
with `workflow_dispatch` to retry that day.

For a manual backfill, run a bounded export with the Basin Catalog account ID and bucket in
`CF_ACCOUNT_ID` and `CF_LAKE_BUCKET`, the catalog token in `CF_API_TOKEN`,
and the archive writer's scoped S3 credentials through the AWS credential
chain. Run on NewNAS or access MinIO through an SSH tunnel.

```sh
uv run --no-project --python 3.13 --with 'pyiceberg[pyarrow]==0.12.0' --with boto3 \
  python packages/cli/lake/archive_spans.py \
  --start-ms "$START_MS" --end-ms "$END_MS" \
  --bucket dataflare-observe-span-archive --endpoint http://127.0.0.1:9010
```

For a full day, pass `--day` with UTC midnight boundaries exactly one day
apart. Use `--snapshot` to repeat a particular Iceberg snapshot while it
remains available. A missing snapshot or empty hour fails the run. Each
hourly object lives under `spans/<start>-<end>/<sha256>.parquet`. The job
checks the downloaded checksum and row count and compares all rows for
a sampled trace. Identical content reuses the object across snapshots.

Daily manifests live under `spans/manifests/<start>-<end>/` using the
source snapshot timestamp, snapshot ID and manifest SHA-256. Each includes
the table, coverage, snapshot, 24 object keys, checksums, bytes, rows and
trace restore counts. Keep the workflow's manifest key and digest. For a
restore, select the newest verified snapshot by timestamp for that UTC day,
verify the JSON digest, and use only its listed objects. Verify hourly
checksums before filtering on `trace_id`. Never concatenate revisions or
include orphaned objects from an interrupted pass. Older archives with
snapshot-prefixed Parquet filenames remain readable.

The final scheduled pass is a checkpoint. It cannot detect arrivals after
that pass. Repeat affected days manually after delayed upstream replays
and reconcile against the live source before any retention change.

Enable automated expiration and shorten Iceberg span retention only after
the archive has verified coverage, including late arrivals, and the
production restore has been exercised.

## Investigating a failure

Open **Reports → Service health** for a project. Services shows the Worker
source separately from OTLP services and the 20 busiest endpoints. Service
totals include requests outside that list. Rates are averages over the
displayed period, with five-minute OTLP rollups limited to retained history.
Use **Find failed spans** to search the configured span store. Cloudflare
traces without an OTLP copy are available through the recent Worker list.

With a read key, search for a trace without knowing its ID first.

```sh
curl -fsSG "$DATAFLARE_HOST/api/observability/traces" \
  -H "Authorization: Bearer $DATAFLARE_READ_KEY" \
  --data-urlencode project=shop --data-urlencode service=checkout \
  --data-urlencode status=error --data-urlencode min_ms=200 \
  --data-urlencode from=-1h --data-urlencode limit=50
```

The MCP tool is `search_traces`. A trace qualifies if one span matches all
filters. `endpoint` matches part of a recorded span name, ignoring case.
`status` accepts `ok`, `error` or `unset`. `attribute` and `value` compare
a literal key (including dots) to its text value. The example name, counts,
earliest start and longest duration describe matching spans only. Open the
waterfall with `get_trace` or `GET /api/observability/traces/<id>`.
A retained D1 copy can be incomplete. Inspect storage and freshness before
concluding a span is missing.

Use **Trace logs** or pass the 32-character `trace_id` to `search_logs`
or `GET /api/logs`. Filter by service, minimum severity, message text
(`q`) or the same attribute pair. Select **±1 min** to remove the trace
and message filters and see the surrounding service logs. `tail_logs`
returns a five-minute snapshot per MCP call. Repeated snapshots overlap.
Lake writes can take about two minutes to appear.

Both search endpoints default to one hour and accept up to 31 days, with
100 results by default and 200 at most. If `truncated` is true, reuse the
returned absolute `range.from` and `range.to` and increase `offset` by
the page size. Results can shift as late data arrives. Narrow the time
window before going beyond offset 10,000.

For read-only SQL, use the table names returned in `tables`. D1 exposes
`spans` and `logs`. In a lake event store, use the configured namespace
(e.g. `glass.spans`, `glass.logs`) for each enabled telemetry stream.
Filter by project and time (`start_ms` for spans, `ts_ms` for logs).
Deployment read keys can access multiple projects. Only share them with
operators trusted for the whole deployment.

## Service dependencies and linked events

Open **Services → Service map** for the last hour. Use up to 24 hours with
`GET /api/observability/dependencies?project=shop&from=-1h` or MCP
`service_map`. Each stored client span counts once. A direct server child in
the same project and trace identifies the destination. Otherwise the map
labels the available hint (declared peer, database type or server address).
A database type can cover several instances. Missing children, sampling and
time boundaries can leave peers unresolved. Failure counts include either
end of the call. The map shows the 100 busiest edges and an example trace
for each. D1 counts reflect its retained sample.

Open **Linked events** from a trace, or **Session activity** from a replay.
Issue occurrences and recent events on a person also link to session activity.
The read API `GET /api/observability/events` and MCP `telemetry_events`
require one of `trace_id` and `session_id`. Supply the project and a time
range of up to 31 days (default one hour). Results include the newest 100
events and a truncation flag. Narrow the window to inspect older activity.

The browser must supply trace context for these joins. A session can link
many traces. Trace events can link to a release, exception issue or recorded
replay when available. The query uses exact identifiers within one project.
It never infers matches by timestamp, person or URL. Deployment-wide read
keys still require trusted operators. These filters do not grant tenant-level
access to a shared deployment.
