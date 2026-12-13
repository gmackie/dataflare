# Agents: MCP, CLI and HTTP

Dataflare agents use MCP, the CLI and HTTP. Remote onboarding and MCP Apps use the MCP endpoint.

## MCP

`dataflare init` adds this to `.mcp.json`, which Claude Code, Cursor and other MCP clients read:

```json
{ "mcpServers": { "glass": { "command": "npx", "args": ["-y", "dataflare-cli", "mcp"] } } }
```

`dataflare mcp` is a small stdio bridge that forwards to your Worker's `/mcp` endpoint with the key from `.glass/credentials.json`, so no secret goes into the config file. Clients that support remote servers can connect directly instead:

```sh
claude mcp add --transport http glass https://glass.<you>.workers.dev/mcp --header "Authorization: Bearer $GLASS_API_KEY"
```

Use the read-only key (`npx dataflare-cli key --read`) for agents that shouldn't change flags or experiments; write tools then return a clear error.

### Check fleet receipt

On the read connection to `https://observe.gmac.io/mcp`, call `reporting_coverage` with
`{}` for all registered projects or `{"project":"shop"}` for one. Use
`{"project":"shop","outcomes":"http"}` to include a span lake scan for the last day.
Omit the project for fleet HTTP results. `httpSource` is `unavailable` on D1-only stores.
Compare `signals` with the preceding day and inspect `stopped` for changes in receipt.
Use `worker_health` for Cloudflare outcomes and latency. The scoped onboarding connection
has no access to these fleet tools.

### Remote onboarding, events and MCP Apps

Connect to `https://observe.gmac.io/mcp` using Streamable HTTP. Have the host inject a
project onboarding bearer from its protected credential store. Keep credentials out of tool
arguments and the conversation. An onboarding connection can use only the following seven
tools for its assigned project and stage. Regular read and admin connections retain their
analytics tools. Read connections cannot create projects, deliver secrets or capture events.

1. Call `list_onboarding_targets` with `{}`. Choose a returned pair. For Nathan staging, the
   arguments below are `{"project":"nathan-staging","stage":"staging"}`.
2. Call `plan_trace_project` with that pair. Check the Worker, approved events and routes,
   project assignment and delivery state. Resolve a conflict with the owner. The optional
   `ensure_trace_project` creates a missing project without changing an existing one.
3. Call `onboard_trace_project` with the pair to ensure the project and request delivery.
   Only `delivery: "confirmed"` means Llavero recorded a successful delivery of the expected
   version to the approved ForgeGraph store. This does not deploy an application.
4. To probe events, call `capture_event` with the pair plus `"event":"onboarding_verified"`
   and `"id"` set to a fresh UUID. Reuse the UUID on retry. The tool accepts only listed
   event names, adds `traffic=verification`, accepts no user fields and skips outbound
   destinations. `verify_events` with the pair reports unique event counts and last-seen
   times over the past hour. Lake visibility can lag ingestion.
5. After the application owner rolls out the exporter, call `verify_trace_project` with the
   pair. Check `received`, route counts, errors (HTTP 5xx), non-errors, median and p99 in
   milliseconds. The last hour starts at a five-minute bucket boundary. A sample is a
   numeric HTTP status from the most recent retained root or null when none was sampled.
   Only OTLP request rollups for the named project and matching service count. An event
   probe or a delivery receipt alone cannot establish trace uptake.

Example request body after MCP initialization

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "plan_trace_project",
    "arguments": { "project": "nathan-staging", "stage": "staging" },
    "_meta": { "progressToken": 2 }
  }
}
```

With `Accept: application/json, text/event-stream` and a progress token, the POST returns
SSE progress notifications and a final JSON-RPC response. Omit the token for normal JSON.
MCP Apps hosts load `ui://dataflare/onboarding.html` through `resources/read` using the
tool's `_meta.ui.resourceUri`. The app displays onboarding, route and event results, including
the regular `list_events` catalog. Refresh uses read tools through the host. No credential
or network access is needed in the frame. Other clients receive text and structured results.

#### Operator setup and recovery

Enable only reviewed targets in `GLASS_OBSERVE_TARGETS` on the Worker with a configured
`GLASS_PUBLIC_URL`. The Observe profile contains the first target. Each entry binds a
unique project, Worker and app/stage pair to a variable, route labels and optional event
names. Keep the stage store variable reserved for that binding. Check for conflicting
values before approving a binding. Remove the target to revoke both restricted credentials.
Provision the host bearer inside trusted credential automation using
`observeKey(adminKey, target, 'onboard')` from `@dataflare/core/observe`. The trace bearer is
derived separately inside Observe and is valid only on `POST /otlp/v1/traces` with matching
`X-Dataflare-Project`, `service.name`, server span and approved route. Rotating the root
invalidates both credentials. Reconcile the old version before re-enabling delivery.

Use a dedicated Llavero agent identity as Worker secret `GLASS_LLAVERO_TOKEN` and, where
Access requires them, both `GLASS_LLAVERO_ACCESS_ID` and `GLASS_LLAVERO_ACCESS_SECRET`.
Llavero must register the non-retrievable credential `<app>-<stage>-dataflare-traces`
and its sole binding `<credential>-forgegraph` to the exact
`forgegraph-stage-secret:<app>/<stage>/<variable>` destination. Restrict this identity
to the approved credential and binding. Observe records the target, operation and outcome
in the audit log. D1 keeps the version reference, digest and delivery state.

- `unconfigured` or `binding_required` means the operator must finish provisioning.
- `missing` or `ready` permits onboarding. A repeat checks the stored version and receipt.
- For `unconfirmed`, run verification. For `conflict` or `reconciliation_required`, inspect
  the Llavero audit and exact receipt before recovery. A lost intake response leaves a claim
  for reconciliation. Never select an unverified latest version or blindly resend.
- Nathan staging uses `nathan-stg-auth` and `NATHAN_DATAFLARE_SERVER_KEY`. After staging
  acceptance only, separately review the production binding and enable the pair
  `{"project":"nathan","stage":"production"}` for `nathan-prod-auth` with the same
  variable name. Production is absent from the initial allowlist.

### Tools

| Tool                                                                                                                                                                             |                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `overview`                                                                                                                                                                       | Start here: headline stats vs the previous period, top pages, referrers, errors, frequent events and the events that moved most                                                                                                                  |
| `compare_sites`                                                                                                                                                                  | Every project side by side: visitors and pageviews vs the previous period and a trend per site (gaining, losing, stopped, new). With several sites, start here                                                                                   |
| `pageview_traffic`                                                                                                                                                               | Count pageviews over time and rank paths across all registered sites or one project. Pass a path for its contributing sites, then a project and path for its referrers.                                                                          |
| `traffic_breakdown`                                                                                                                                                              | Get pageviews by hour, device and visitor type, plus session counts, average duration and duration bands. Omit the project for the fleet and per-site averages.                                                                                  |
| `query_web`                                                                                                                                                                      | The full web analytics view                                                                                                                                                                                                                      |
| `query_trends`                                                                                                                                                                   | Counts, unique people (or sessions, or groups), rolling actives, sums, averages and percentiles over time, with formulas, comparisons and breakdowns                                                                                             |
| `query_funnel`                                                                                                                                                                   | Conversion through steps (in order, strict or any order) within a window, with exclusions, optional steps, breakdowns, time to convert and conversion over time                                                                                  |
| `query_funnel_correlation`                                                                                                                                                       | What goes with converting and with dropping off: other events, or property values, by odds ratio                                                                                                                                                 |
| `list_dashboards`, `get_dashboard`, `dashboard_templates`, `create_dashboard_from_template`, `save_dashboard`, `add_dashboard_tile`, `remove_dashboard_tile`, `delete_dashboard` | Dashboards: saved analyses side by side with one date range and filters; `get_dashboard` with `results: true` gives each tile's headline number                                                                                                  |
| `schedule_report`, `list_reports`, `send_report_now`, `delete_report`, `capabilities`                                                                                            | Send a dashboard or analysis to Slack, Discord, Teams, webhooks or email on a schedule, with a chart per tile                                                                                                                                    |
| `save_alert`, `list_alerts`, `get_alert`, `check_alert`, `delete_alert`                                                                                                          | Alerts on a trends series (every breakdown value) or funnel step: above, below, rises or falls by; notify on firing and resolving                                                                                                                |
| `query_paths`                                                                                                                                                                    | User paths: the most common sequences of pages and events from a start, to an end, or around a funnel step, with drop-offs and the top whole paths; `suggest_path_rules` proposes cleaning rules for paths with ids                              |
| `query_retention`                                                                                                                                                                | Cohort retention by hour, day, week or month: first-time or recurring, exact or cumulative, per breakdown value                                                                                                                                  |
| `query_revenue`                                                                                                                                                                  | Revenue, refunds, MRR and its movements, churn, ARPU and LTV, by product, source or property; top customers or accounts                                                                                                                          |
| `sql`                                                                                                                                                                            | One read-only SELECT against the event store                                                                                                                                                                                                     |
| `list_events`                                                                                                                                                                    | Event names, counts and documentation status (`undocumented` lists custom events still missing a description)                                                                                                                                    |
| `describe_event`                                                                                                                                                                 | Properties sent with an event: types, coverage, examples                                                                                                                                                                                         |
| `define_event`                                                                                                                                                                   | Document how/when an event fires and what each property means                                                                                                                                                                                    |
| `mark_event`                                                                                                                                                                     | Mark an event as a `conversion` (signup, purchase, pledge) or `important`; Reports and `overview` then show its count and rate, and conversion rates per source                                                                                  |
| `query_sources`                                                                                                                                                                  | Visitors by channel, referrer, UTM source/medium/campaign, landing page, country or device (first touch in the range), with conversions, revenue and bounce                                                                                      |
| `site_health`                                                                                                                                                                    | Errors over time by issue and the share of sessions they hit, pages where errors happen, likely 404 pages, the slowest pages by LCP, replay frustration                                                                                          |
| `usage_and_cost`                                                                                                                                                                 | What Dataflare adds to the Cloudflare bill per month, with recommendations (replay sampling, lake store, retention, noisy events) and a prompt for each                                                                                          |
| `instrument`                                                                                                                                                                     | The exact code to track an event in a framework                                                                                                                                                                                                  |
| `search_persons`, `get_person`                                                                                                                                                   | Identified people plus anonymous device counts; one person's properties, devices, groups, lifetime revenue, events and replays                                                                                                                   |
| `property_values`, `list_person_properties`                                                                                                                                      | Top values of a property (with event and people counts) and the person property names, so filters use values that exist                                                                                                                          |
| `list_actors`, `save_actors_as_cohort`                                                                                                                                           | The people (or groups) behind any number: a trends point, a funnel step's converters or drop-offs, a retention cell; as JSON or CSV, or saved as a cohort                                                                                        |
| `list_cohorts`, `save_cohort`, `count_cohort`, `cohort_members`, `edit_cohort_members`, `duplicate_cohort`, `delete_cohort`                                                      | Cohorts by behaviour (did, didn't, regularly, first time, stopped, started, sequences), properties and other cohorts, or static lists. Filter any query with `{"property":"cohort","value":"<key>"}`                                             |
| `list_group_types`, `set_group_type`, `search_groups`, `get_group`, `set_group_properties`, `delete_group`                                                                       | Companies, teams or other groups: types, search, one group's people, activity and revenue, and erasure                                                                                                                                           |
| `list_annotations`, `create_annotation`, `delete_annotation`                                                                                                                     | Notes pinned to moments, shown on every time chart                                                                                                                                                                                               |
| `list_replays`                                                                                                                                                                   | Find recorded sessions: by person, signals (`errors`, `rage_clicks`, `dead_clicks`, `console_errors`, `failed_requests`), visited `url`, `did_event` / `not_event`, event or cohort `filters`, text `search`; sort by `most_frustrated` and more |
| `summarise_replay`                                                                                                                                                               | A session as a transcript: pages, clicks with labels and CSS selectors, rage and dead clicks, errors with stack frames, failed requests, console errors, notes. Highlights link to each moment                                                   |
| `replay_snapshot`                                                                                                                                                                | What was on screen at a moment (`at: "01:24"`), as text: headings, links, buttons (and whether disabled), masked form fields, dialogs                                                                                                            |
| `analyse_replays`                                                                                                                                                                | Patterns across sessions: most rage- and dead-clicked elements, common errors, failing requests, where frustrated sessions end; each with example links                                                                                          |
| `annotate_replay`, `delete_replay_note`                                                                                                                                          | Pin a finding to a moment of a session; it shows on the player timeline and in the transcript                                                                                                                                                    |
| `list_issues`, `get_issue`, `update_issue`, `merge_issues`, `list_sourcemaps`                                                                                                    | Error tracking: issues with mapped stack traces, people and replays; resolve, suppress, assign and merge                                                                                                                                         |
| `list_flags`, `save_flag`, `delete_flag`, `evaluate_flags`                                                                                                                       | Feature flags with payloads, targeting (properties, cohorts, groups, other flags) and early access; `evaluate_flags` says which rule matched                                                                                                     |
| `flag_usage`, `flag_history`, `schedule_flag_change`, `list_flag_schedules`, `cancel_flag_schedule`                                                                              | A flag's evaluations and exposures over time, its change history, and changes scheduled for later                                                                                                                                                |
| `list_experiments`, `create_experiment`, `edit_experiment`, `experiment_results`, `update_experiment`, `duplicate_experiment`, `plan_experiment`                                 | A/B tests with several metrics, Bayesian or frequentist; start, pause, stop, ship, reset, archive; how long one needs                                                                                                                            |
| `list_holdouts`, `save_holdout`, `delete_holdout`, `holdout_results`                                                                                                             | People kept out of every experiment that uses the holdout, compared with everyone else                                                                                                                                                           |
| `list_destination_templates`, `list_destinations`, `get_destination`, `save_destination`, `delete_destination`, `test_destination`, `retry_destination`                          | (alpha) Forward events as they arrive to Slack, ad platforms, CRMs, analytics tools or webhooks                                                                                                                                                  |
| `list_transformations`, `save_transformation`, `delete_transformation`, `test_transformation`                                                                                    | (alpha) Drop, rename, set, hash or redact before events are stored                                                                                                                                                                               |
| `list_exports`, `save_export`, `delete_export`, `export_runs`, `backfill_export`                                                                                                 | (alpha) Hourly or daily exports to S3, R2, BigQuery or HTTPS                                                                                                                                                                                     |
| `connect_stripe`, `stripe_status`, `disconnect_stripe`                                                                                                                           | Revenue from Stripe webhooks, linked to people and accounts                                                                                                                                                                                      |
| `get_settings`, `update_settings`                                                                                                                                                | Time zone, internal traffic, currency and revenue events, error tracking and alerts, flag overrides                                                                                                                                              |
| `list_projects`, `create_project`                                                                                                                                                | Projects                                                                                                                                                                                                                                         |

Every result includes a `summary` sentence, the `sql` that ran, and a `dashboard` link to the same view. Tool input schemas are generated from the same zod schemas the API validates with, so the descriptions agents see are always current.

### Recipes

- **"Why is this report empty?"** Call `report_readiness` with its project and dates. It counts unfiltered pageviews and reports the latest observed event and pageview from those dates or the last 30 days. Open the returned dashboard link to inspect pageviews, see the events that were recorded, or get the install snippet.
- **"First look at this project."** `overview` → `list_events`. If `upgradeAvailable` is set (also on `/health` and in MCP initialize instructions), tell the user. With their go-ahead, run `npx dataflare-cli@latest upgrade`, which stages `.glass/` when `.github/workflows/glass.yml` exists, then commit and push so CI deploys it. Don't deploy Dataflare from a laptop. For every name in `undocumented`, find the capture site in code (or ask), then `define_event` with a how/when description and property meanings before building queries on those events.
- **"Why did X drop?"** `overview` → `query_funnel` with `breakdown: "browser"` (or `utm_source`, `device`) → `list_replays` with `did_event` (the step before) and `not_event` (the step after), `sort: "most_frustrated"` → `summarise_replay` → `replay_snapshot` at the moment it goes wrong → grep the selector in the code → `annotate_replay` with what you found.
- **"What's annoying users?"** `analyse_replays` for the period → open the top findings' example links with `summarise_replay`.
- **"Add tracking for Y."** `instrument` with the event name → add the code → deploy → `describe_event` to confirm it arrives → `define_event` with how/when it fires and what each property means → if it means success (a signup, purchase, pledge), `mark_event` with role `conversion`.
- **"Which campaigns work?"** `query_sources` with `dimension: "utm_campaign"` and `"channel"`. Filter anything to whole visits from a source with `{"property":"session.utm_source","value":"google"}`.
- **"Test Z."** `create_experiment` with a goal (and guardrail `secondary` metrics) → `plan_experiment` for how long → branch on `glass.flag(key)` in code → `update_experiment` with `start` → later `experiment_results` → `update_experiment` with `ship`.
- **"What's breaking?"** `list_issues` → `get_issue` (mapped stack, people, replays) → `summarise_replay` → fix → `update_issue` with `resolve`.
- **"Where does revenue come from?"** `query_revenue` with `breakdown: "channel"` (or `"product"`, `"person.plan"`) → `list_actors` behind a number.
- **"Which accounts are most active?"** `query_trends` with `aggregateBy: "company"` → `get_group`.

## CLI

All commands accept `--json`. In a project set up with `dataflare init` they need no configuration; elsewhere set `GLASS_HOST`, `GLASS_API_KEY` and optionally `GLASS_PROJECT`.

```sh
npx dataflare-cli query web --from -7d
npx dataflare-cli query trends --event signup_completed --math unique_persons --interval week --breakdown utm_source
npx dataflare-cli query funnel --steps '$pageview,signup_started,signup_completed' --window 1d --where 'device=mobile'
npx dataflare-cli query retention --cohort signup_completed --return '$pageview' --period week
npx dataflare-cli query paths --start /pricing --steps 5 --events
npx dataflare-cli query funnel --spec '{"steps":[{"event":"a"},{"event":"b"}],"from":"-90d"}' --sql
npx dataflare-cli sql "SELECT path, COUNT(*) AS n FROM events WHERE event = '\$pageview' GROUP BY path ORDER BY n DESC LIMIT 10"
npx dataflare-cli events signup_completed
npx dataflare-cli replays --errors --url /checkout --not purchase
npx dataflare-cli replays summary <session-id>
npx dataflare-cli replays snapshot <session-id> --at 01:24
npx dataflare-cli replays analyse --from -7d
npx dataflare-cli flags set new-checkout --variants control:50,test:50
npx dataflare-cli experiments create checkout-v2 --goal purchase_completed
```

## HTTP

`GET /api` on your Worker lists every endpoint, `GET /api/schema` returns JSON Schemas for every query spec, and `GET /llms.txt` has these instructions with your real URLs. Authenticate with `Authorization: Bearer <key>`.

```sh
curl -s https://glass.<you>.workers.dev/api/query \
  -H "Authorization: Bearer $GLASS_API_KEY" \
  -d '{"kind":"funnel","steps":[{"event":"$pageview"},{"event":"signup_completed"}],"from":"-30d","breakdown":"utm_source"}'
```

Errors are JSON with an `error` message and, where useful, a `hint` saying how to fix it.

## App-specific product questions

Call `list_product_questions` with an Observe project ID to discover its questions, counting units and available inputs. Omitting the project lists questions across registered projects. Use `get_product_question` to read the versioned definition or copy its generated `skill` into a matching skill directory. Use `run_product_question` to execute it. All three tools accept `from` and `to`. The start is inclusive and the observation cutoff is exclusive. An unavailable answer includes the missing signals.

| Project      | Question key            | What it measures                                                                                                                                                |
| ------------ | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `levelforge` | `review-intake`         | Distinct Studio tasks submitted to producer review, including counts of submissions missing identifiers. Producer decisions require the app's revision history. |
| `habitplay`  | `guest-habit-follow-up` | Guest identities with a later completed habit outside onboarding, by starter-task outcome. Entry closes 24 hours before the observation cutoff.                 |

The same operations are available with a deployment read key at `GET /api/product-questions`, `GET /api/product-questions/:key` and `GET /api/product-questions/:key/run`. Add `?project=<id>` to scope a request. Existing read credentials cover the deployment. The question's project scopes its measurement.

To export a skill from the CLI, run `dataflare question-skill review-intake --project levelforge`. The default output is the complete Markdown file. `--json` includes the input evidence. Use `dataflare mcp --read` to start a stdio connection with the deployment read key.

### Anonymous native launches

For builds approved for aggregate reporting only, use the read-only MCP tool
`mobile_launches` with a project, for example `{"project":"classcheck-app"}`.
The matching read API is `GET /api/mobile-launches?project=classcheck-app`.
These counts are separate from individual events in `reporting_coverage`.
A launch means the app runtime started. It cannot establish active users,
store installs or whether an app was distributed through TestFlight.

The deployment opts in with `GLASS_MOBILE_COUNTERS`, a comma-separated list of
`project:app:channel` entries. Observe allows only `classcheck-app:parent:store`
and `classcheck-app:driver:store`. Other deployments default to disabled.
The native client sends one unauthenticated JSON POST to `/mobile-launch`
with just `project`, `app`, `channel` and `platform` (`ios` or `android`).
Do not send keys, cookies, identifiers or URLs. Omit retries. Each accepted
report increments one counter for the current UTC day. Daily totals expire
within seven days or the project's shorter retention period. The public
endpoint does not attest client builds. Treat totals as self-reported.
Do not test with fabricated production launches.
