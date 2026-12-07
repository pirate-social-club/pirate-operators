-- Durable ingest identity for live publication events. One row per
-- (broadcast, path, ingest hash), claimed atomically; capture completion time
-- orders revisions of the same path so stale retries cannot replace newer ones.
ALTER TABLE live_swarm_publication_events ADD COLUMN ingest_sha256 TEXT;
ALTER TABLE live_swarm_publication_events ADD COLUMN capture_completed_at_ms INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS live_swarm_publication_events_ingest
  ON live_swarm_publication_events(community_id, broadcast_id, path, ingest_sha256);
