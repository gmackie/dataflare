-- The series key includes the resource and scope fingerprint. Cumulative points
-- keep their last snapshot, while deltas and gauge observations are additive.
CREATE TABLE metric_rollups (
  project TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  name TEXT NOT NULL,
  series TEXT NOT NULL,
  samples INTEGER NOT NULL,
  total REAL,
  observations INTEGER,
  counts TEXT NOT NULL,
  last_value REAL,
  time_ns TEXT NOT NULL,
  start_ns TEXT NOT NULL,
  seen TEXT NOT NULL,
  PRIMARY KEY (project, bucket, name, series)
);
CREATE INDEX metric_rollups_expiry ON metric_rollups(bucket);
CREATE INDEX metric_rollups_lookup ON metric_rollups(project, name, bucket);
