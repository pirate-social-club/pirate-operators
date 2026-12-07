-- Transactional authority for private live broadcast setup and exactly-once public admission.
CREATE TABLE IF NOT EXISTS live_broadcasts (
  community_id TEXT NOT NULL,
  broadcast_id TEXT NOT NULL,
  setup_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  author_id TEXT,
  post_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  admission_state TEXT NOT NULL CHECK(admission_state IN ('preparing','live','ended','unpublished')),
  broadcast_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  admitted_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (community_id, broadcast_id),
  UNIQUE (community_id, setup_id),
  UNIQUE (community_id, post_id),
  UNIQUE (community_id, slug)
);
CREATE INDEX IF NOT EXISTS live_broadcasts_visible
  ON live_broadcasts(community_id, admission_state, created_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS live_broadcasts_one_active
  ON live_broadcasts(community_id) WHERE admission_state IN ('preparing','live');
