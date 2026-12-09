# Worker observability

Dataflare can show the health of the service behind each site next to its analytics: requests,
failures by outcome, median and p99 latency, and recent traces with every span.

- API: `GET /api/observability?project=<id>&from=-24h` and
  `GET /api/observability/traces/<trace id>?project=<id>`
- MCP: `worker_health` and `get_trace`
- iPhone app: the **Worker** tab of a site

Dataflare reads Cloudflare first and falls back to OTLP spans.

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

or forward them from a collector, with one more exporter in its traces pipeline:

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

A lake deployment can opt in to Iceberg storage for OTLP spans and logs with
`dataflare init --lake --telemetry-lake`. This provisions separate streams for
both signals and preserves the bindings on later runs. The daily lake
maintenance job applies the configured lake retention to these tables.

`GLASS_SPAN_KEEP_PER_ENDPOINT` caps the additional D1 traces kept for each
project, service, endpoint and five-minute bucket. Slow and failed traces have
separate budgets, and randomly sampled traces are retained independently. The
default is 20 when the span stream is bound, and Observe sets 20 explicitly.
Every request still counts in the D1 rollups, including slow requests.
