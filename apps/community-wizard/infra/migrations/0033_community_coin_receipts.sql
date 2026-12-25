CREATE TABLE coin_completion_receipts (
  source TEXT PRIMARY KEY CHECK(length(source) BETWEEN 1 AND 128),
  community_id TEXT NOT NULL CHECK(community_id = lower(community_id) AND length(community_id) = 66),
  member TEXT NOT NULL CHECK(member = lower(member) AND length(member) = 42),
  activity TEXT NOT NULL CHECK(activity IN ('study','karaoke','dance')),
  completed_at INTEGER NOT NULL CHECK(completed_at > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','closed','fault')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK(next_attempt_at >= 0),
  created_at INTEGER NOT NULL CHECK(created_at > 0),
  updated_at INTEGER NOT NULL CHECK(updated_at > 0),
  last_error TEXT,
  result_json TEXT,
  reported_at INTEGER
);
CREATE INDEX idx_coin_completion_receipts_pending
  ON coin_completion_receipts(community_id, status, next_attempt_at, created_at);
