-- A Llavero reference, state and one-way key digest. Never store an ingest key in D1.
CREATE TABLE IF NOT EXISTS trace_delivery (
  project TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('issuing', 'ready', 'sending', 'confirmed')),
  version_id TEXT,
  key_digest TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
