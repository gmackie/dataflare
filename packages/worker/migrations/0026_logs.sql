-- Log records sent over OTLP/HTTP (POST /otlp/v1/logs). The columns are the lake `logs` table's
-- (packages/core/src/lake.ts), so one query reads either store.
--
-- Without the telemetry lake this is where logs live: records at or above GLASS_LOG_MIN_SEVERITY
-- (info), kept GLASS_LOG_RETENTION_DAYS (7). With it, every record is in the lake and this holds
-- a copy of warn and above for GLASS_LOG_HOT_DAYS (3).
CREATE TABLE IF NOT EXISTS logs (
  project TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  observed_ms INTEGER NOT NULL,
  severity_number INTEGER NOT NULL,
  severity TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  service TEXT NOT NULL DEFAULT '',
  trace_id TEXT,
  span_id TEXT,
  attributes TEXT NOT NULL DEFAULT '{}',
  resource TEXT NOT NULL DEFAULT '{}'
);

-- Searches and retention both go by project and time.
CREATE INDEX IF NOT EXISTS logs_project_ts ON logs (project, ts_ms);

-- Every log record received, stored or not: one row per project, 5-minute bucket, service and
-- severity. The key starts with project and bucket, which is how it is read and pruned.
CREATE TABLE IF NOT EXISTS log_metrics (
  project TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  service TEXT NOT NULL,
  severity TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project, bucket, service, severity)
);
