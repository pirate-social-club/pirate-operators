-- Additive cookie-free guest Study bearer admission state. Rows are keyed only
-- by the bearer hash; no cookie, account credential, or private session is
-- created. Operator policy decides whether the route is enabled at all.
CREATE TABLE guest_study_bearers (
  bearer_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  wallet TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  CHECK (length(bearer_hash) = 66),
  CHECK (length(account_id) = 36),
  CHECK (length(wallet) = 42),
  CHECK (created_at >= 0),
  CHECK (expires_at > created_at)
);
CREATE INDEX guest_study_bearers_expiry ON guest_study_bearers(expires_at);

INSERT INTO setup_schema(version) VALUES(23);
