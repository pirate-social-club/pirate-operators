PRAGMA foreign_keys = ON;
-- Opt-in mobile native authentication state (session:read and optional study:private).
-- Kept separate from web login_challenges, community_sessions, and learning_authorizations.

CREATE TABLE mobile_auth_transactions (
  transaction_id TEXT PRIMARY KEY,
  community_id TEXT NOT NULL,
  community_origin TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('session:read', 'session:read study:private')),
  state TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK(code_challenge_method = 'S256'),
  jkt TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('started', 'bound', 'authorized', 'redeemed', 'cancelled')),
  browser_binding_hash TEXT,
  browser_csrf_token TEXT,
  account_id TEXT REFERENCES community_accounts(account_id) ON DELETE CASCADE,
  binding_id TEXT REFERENCES credential_bindings(binding_id) ON DELETE CASCADE,
  wallet TEXT CHECK(wallet IS NULL OR wallet = lower(wallet)),
  code_hash TEXT UNIQUE,
  code_expires_at INTEGER,
  redeemed_family_id TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mobile_auth_tx_expiry ON mobile_auth_transactions(expires_at);
CREATE INDEX mobile_auth_tx_account ON mobile_auth_transactions(account_id);
CREATE INDEX mobile_auth_tx_binding ON mobile_auth_transactions(binding_id);

CREATE TABLE mobile_auth_challenges (
  challenge_id TEXT PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES mobile_auth_transactions(transaction_id) ON DELETE CASCADE,
  community_id TEXT NOT NULL,
  community_origin TEXT NOT NULL,
  subject TEXT NOT NULL CHECK(subject = lower(subject)),
  message TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0, 1))
);
CREATE INDEX mobile_auth_challenges_tx ON mobile_auth_challenges(transaction_id, consumed);
CREATE INDEX mobile_auth_challenges_expiry ON mobile_auth_challenges(expires_at);

CREATE TABLE mobile_token_families (
  family_id TEXT PRIMARY KEY,
  community_id TEXT NOT NULL,
  community_origin TEXT NOT NULL,
  client_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES community_accounts(account_id) ON DELETE CASCADE,
  binding_id TEXT NOT NULL REFERENCES credential_bindings(binding_id) ON DELETE CASCADE,
  jkt TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('session:read', 'session:read study:private')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX mobile_token_families_account ON mobile_token_families(account_id, revoked_at);
CREATE INDEX mobile_token_families_binding ON mobile_token_families(binding_id);
CREATE INDEX mobile_token_families_expiry ON mobile_token_families(expires_at);

CREATE TABLE mobile_refresh_tokens (
  refresh_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES mobile_token_families(family_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK(generation > 0),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  replaced_by_hash TEXT UNIQUE,
  UNIQUE(family_id, generation)
);
CREATE INDEX mobile_refresh_tokens_family ON mobile_refresh_tokens(family_id, consumed_at);
CREATE INDEX mobile_refresh_tokens_expiry ON mobile_refresh_tokens(expires_at);

CREATE TABLE mobile_access_tokens (
  access_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES mobile_token_families(family_id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL REFERENCES mobile_refresh_tokens(refresh_hash) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX mobile_access_tokens_family ON mobile_access_tokens(family_id);
CREATE INDEX mobile_access_tokens_expiry ON mobile_access_tokens(expires_at);

CREATE TABLE mobile_dpop_replays (
  jkt TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(jkt, jti)
);
CREATE INDEX mobile_dpop_replays_expiry ON mobile_dpop_replays(expires_at);
