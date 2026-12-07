-- Durable service-side Swarm publication state for community live broadcasts.
CREATE TABLE IF NOT EXISTS live_swarm_publications (
  community_id TEXT NOT NULL,
  broadcast_id TEXT NOT NULL,
  feed_owner TEXT NOT NULL,
  feed_topic TEXT NOT NULL,
  gateway_url TEXT NOT NULL,
  next_sequence INTEGER NOT NULL CHECK(next_sequence >= 1),
  lease_owner TEXT,
  lease_expires_at_ms INTEGER NOT NULL DEFAULT 0,
  final_sequence INTEGER,
  final_feed_index TEXT,
  final_payload_sha256 TEXT,
  final_confirmed_at_ms INTEGER,
  final_error TEXT,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (community_id, broadcast_id)
);
CREATE TABLE IF NOT EXISTS live_swarm_publication_events (
  community_id TEXT NOT NULL,
  broadcast_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence >= 1),
  path TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('media','playlist','master')),
  status TEXT NOT NULL CHECK(status IN ('pending','uploading','confirmed','failed','skipped')),
  byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
  received_at_ms INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  reference TEXT,
  feed_index TEXT,
  payload_sha256 TEXT,
  confirmed_at_ms INTEGER,
  error TEXT,
  PRIMARY KEY (community_id, broadcast_id, sequence)
);
CREATE INDEX IF NOT EXISTS live_swarm_publication_events_pending
  ON live_swarm_publication_events(community_id, broadcast_id, status, sequence);
