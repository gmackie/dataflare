ALTER TABLE span_metrics ADD COLUMN slow INTEGER NOT NULL DEFAULT 0;

CREATE TABLE span_admission (
  project TEXT NOT NULL,
  service TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  reason TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  PRIMARY KEY (project, service, endpoint, bucket, reason, trace_id)
);

CREATE INDEX span_admission_bucket ON span_admission (bucket);
