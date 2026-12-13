-- Aggregate-only. No event ID, request metadata, instance ID or exact time.
CREATE TABLE mobile_launch_counts (
  project TEXT NOT NULL,
  app TEXT NOT NULL,
  platform TEXT NOT NULL CHECK(platform IN ('ios', 'android')),
  channel TEXT NOT NULL CHECK(channel IN ('store', 'beta', 'internal')),
  day_ms INTEGER NOT NULL,
  launches INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (project, day_ms, app, platform, channel)
);
CREATE INDEX mobile_launch_expiry ON mobile_launch_counts(day_ms);
