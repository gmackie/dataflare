# Alerts

An alert watches a saved analysis and tells your channels when a number crosses a line, and again when it comes back.

## What an alert watches

- **Trends:** one series (A, B…). With a breakdown, every value is checked and any of them can fire ("Chrome is above 1,000").
- **Funnels:** conversion from the first step to a step (default: the last).

Paths and retention can't be alerted on.

## Conditions

- **is above / is below** a value: `{ "type": "value", "above": 1000 }`. For funnels the value is a rate: `{ "type": "value", "below": 0.05 }` is 5%.
- **rises by / falls by** an amount, or a percentage, compared with the bucket before: `{ "type": "decrease", "by": 20, "unit": "percent" }`.

By default the last complete bucket (yesterday, last hour) is checked. **Check the period still filling up** (`ongoing`) checks today, or this hour, as it stands.

## When it checks

Hourly (at a minute), daily, weekly or monthly, like [reports](dashboards.md#scheduled-reports). **Quiet hours** (up to five windows, which may cross midnight) and **skip weekends** skip the check, in the project's time zone.

## What it sends

A message when it **starts firing** (with the values that crossed the line) and when it **resolves**. Checks in between send nothing. Alerts go to up to five channels: Slack, Discord, Teams, webhooks, email, Alertmanager and PagerDuty.

Every check is kept for 90 days (`get_alert` / `GET /api/alerts/:id`), and the dialog draws them. An alert whose analysis is deleted, or turned into a kind that can't be alerted on, turns itself off and shows why.

## For agents

`save_alert`, `list_alerts`, `get_alert`, `check_alert`, `delete_alert`. For example: _"Alert #growth in Slack when daily signups fall by 30% or more"_:

```json
{
  "name": "Signups dropped",
  "insightKey": "signups-per-day",
  "condition": { "type": "decrease", "by": 30, "unit": "percent" },
  "schedule": { "frequency": "daily", "time": "08:00" },
  "channels": { "destinations": ["<id from list_destinations>"] }
}
```

## Worker alerts

A Worker alert watches the service behind a site, the same numbers as the iPhone app's Worker tab and `worker_health`:

- **metric:** `error_rate` (failed / all requests, as a fraction: `0.02` is 2%), `p99_ms`, `median_ms`, `requests` or `errors`;
- **op** `above` or `below` a **threshold**, over the last **windowMinutes** (5 to 1,440, default 15);
- **source:** `auto` (the Cloudflare Worker serving the site's domains, else its OTLP service), `cloudflare` or `otlp`; or one OTLP **endpoint** (a root span name from `worker_health`'s `app.endpoints`, e.g. `OrdersApi.get`);
- **minRequests** (default 20): rates and latencies don't fire on less traffic than this; counts always count;
- **severity:** `critical`, `error` (default), `warning` or `info`.

Worker alerts are checked every five minutes. Like other alerts they tell their channels when they start firing and when they resolve. A check that fails (for example, Cloudflare refusing the token) records an error and notifies no one. An open alert stays firing until a valid recovery. Otherwise the state becomes `errored`. Every check is kept for a week.

`save_worker_alert`, `list_worker_alerts`, `check_worker_alert`, `delete_worker_alert`, or `/api/worker-alerts`. For example, _"Page me when shop's checkout fails more than 5% of the time"_:

```json
{
  "name": "Checkout failing",
  "metric": "error_rate",
  "threshold": 0.05,
  "endpoint": "CheckoutApi.pay",
  "severity": "critical",
  "channels": { "destinations": ["<pagerduty destination id>"] }
}
```

## Log, metric and SLO alerts

Use `save_worker_alert` or `POST /api/worker-alerts` with an admin key. These examples record checks without sending messages. Set `enabled: false` as well to run only on demand with `check_worker_alert` or `POST /api/worker-alerts/:id/check` and the project. To start delivery, update the full rule with `shadow: false` and one to five existing channels. An edit resets the current state and preserves previous checks.

These rules use OTLP data for the named project. Omit `service` for the whole project. The window spans 5 to 1,440 minutes in five-minute steps and ends at the latest complete UTC bucket. Comparisons are strict. The scheduler handles up to ten due rules per tick across projects.

### Log rate

```json
{
  "project": "shop",
  "name": "Checkout retries",
  "service": "checkout",
  "metric": "log_rate",
  "log": { "minSeverity": "error", "contains": "Retry checkout" },
  "windowMinutes": 15,
  "threshold": 2,
  "shadow": true,
  "channels": {}
}
```

This fires above 30 matching messages in 15 minutes. The severity floor defaults to `info` and accepts `trace`, `debug`, `info`, `warn`, `error` or `fatal`. Omit `contains` to count all ingested logs at or above the floor from the rollups. With `contains`, the check searches stored message bodies for a case-insensitive literal substring and allows for the lake's ingestion delay before rounding the end time down. A D1-only installation must store the requested levels. Zero matches gives a rate of zero, including when the exporter is silent.

### Metric value or missing samples

```json
{
  "project": "shop",
  "name": "Queue depth",
  "metric": "metric_value",
  "service": "checkout",
  "series": { "name": "queue.depth", "label": "region", "value": "east", "aggregate": "mean" },
  "threshold": 40,
  "shadow": true,
  "channels": {}
}
```

Select one series by exact name, optionally with a label and value together. Use `last` (default), `sum` or a weighted `mean` across five-minute rollups. Histograms use the exported sum and observation count for the mean. Cumulative snapshots only support `last`. Ambiguous value selectors, truncated queries and missing values produce an error. A measured zero is valid.

To detect a silent collector, use `"metric": "metric_samples", "op": "below", "threshold": 1` and omit `aggregate`. This counts retained data points across matching series, including zero when none arrived. A cumulative series keeps its latest snapshot per bucket. Ingestion caps and rejections can affect the count.

### Multi-window burn

```json
{
  "project": "shop",
  "name": "Checkout latency",
  "service": "checkout",
  "endpoint": "POST /order",
  "metric": "slo_burn",
  "slo": { "target": 0.99, "shortMinutes": 5, "latencyMs": 500 },
  "windowMinutes": 60,
  "minRequests": 20,
  "threshold": 2,
  "shadow": true,
  "channels": {}
}
```

Burn equals the fraction of bad requests divided by `1 - target`. Here more than 2% must exceed 500 ms in **both** the last five minutes and the last hour. Each window needs at least 20 requests. The reported value is the smaller burn rate. The short window must be shorter than the main window. Both use the same end time and unsampled request rollups. The optional endpoint matches a rollup name exactly.

Omit `latencyMs` to measure availability using failed requests. Latency thresholds are inclusive histogram upper bounds of 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000 or 30000 ms. Insufficient traffic or a missing metric value records an error without resolving an open alert. A failed evaluation sends no refresh, so an external receiver may time out independently.

### Investigating checks

Open **Observability → Alerts** or use `get_worker_alert` or `GET /api/worker-alerts/:id?project=shop&limit=50&offset=0`. History covers seven days. Offset counts from the newest check and each API page is chronological. Omit the limit for the entire week. Checks include the rule at evaluation time, the inclusive start and exclusive end in milliseconds, transitions, both burn windows for SLOs, and links to traces, logs and applicable metrics. Earlier checks without a recorded window remain readable. Linked raw records may have expired or been sampled. Metric rollups expire after 48 hours.

## Alertmanager and PagerDuty

Both are destinations that take alerts, not events. Both work with Worker alerts and with alerts on analyses.

- **Alertmanager** (`alertmanager`): the base URL, optional bearer token or basic auth, and extra labels (`team=web, env=prod`). Each alert is posted to `/api/v2/alerts` with labels `alertname`, `severity`, `project`, `dataflare_alert` (the alert's key) plus `metric`, `service` and `endpoint` where they apply, and a `summary` annotation. Every successful firing check refreshes `endsAt` for another 15 minutes. When it resolves, `endsAt` is now. Routes, grouping, silences and inhibitions then work as for any Prometheus alert. The Worker must be able to reach Alertmanager over HTTPS.
- **PagerDuty** (`pagerduty`): an Events API v2 integration (routing) key, and optionally a severity and source to override. Firing sends `trigger`, resolving sends `resolve`, both with the alert's key as `dedup_key`, so one alert is one incident.

"Send a test" on either sends a test alert that fires and resolves right away.
