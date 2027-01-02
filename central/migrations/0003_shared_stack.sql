-- Bound host credential digests from verified v2 registration readbacks.
-- Note: host_installation_id is a lossy server-local hostname slug (e.g. a-b.example
-- and a.b.example share a-b-example) and MUST NOT carry a global UNIQUE constraint.
CREATE TABLE community_credentials (
  community_id TEXT PRIMARY KEY NOT NULL,
  enrollment_id TEXT NOT NULL UNIQUE,
  installation_id TEXT NOT NULL UNIQUE,
  host_installation_id TEXT NOT NULL,
  credential_sha256 TEXT NOT NULL UNIQUE,
  plan_digest TEXT NOT NULL UNIQUE,
  reviewed_valid_from INTEGER,
  reviewed_expires_at INTEGER,
  CHECK (
    (reviewed_valid_from IS NULL AND reviewed_expires_at IS NULL) OR
    (reviewed_valid_from > 0 AND reviewed_expires_at > reviewed_valid_from)
  )
);

-- Global cap on communities granted first publishing permissions on this stage.
CREATE TABLE publishing_grant_pool (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  max_communities INTEGER NOT NULL CHECK (max_communities > 0),
  used_communities INTEGER NOT NULL DEFAULT 0 CHECK (used_communities >= 0 AND used_communities <= max_communities),
  version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE publishing_grant_guards (
  guard_id TEXT PRIMARY KEY NOT NULL,
  valid INTEGER NOT NULL CHECK (valid = 1)
);

-- One capped publishing grant row per community under the single scoped service issuer.
CREATE TABLE publishing_grants (
  community_id TEXT PRIMARY KEY NOT NULL,
  enrollment_id TEXT NOT NULL UNIQUE,
  installation_id TEXT NOT NULL UNIQUE,
  host_installation_id TEXT NOT NULL,
  credential_sha256 TEXT NOT NULL UNIQUE,
  plan_digest TEXT NOT NULL UNIQUE,
  commitment TEXT NOT NULL UNIQUE,
  valid_from INTEGER NOT NULL CHECK (valid_from > 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > valid_from),
  limits_json TEXT NOT NULL,
  registration_json TEXT,
  packet_json TEXT,
  state TEXT NOT NULL CHECK (state IN ('offered', 'delivered', 'revoked'))
);

-- Durable one-time publisher test ETH top-up ledger per settled community and publisher.
CREATE TABLE publisher_topups (
  community_id TEXT PRIMARY KEY NOT NULL,
  enrollment_id TEXT NOT NULL UNIQUE,
  installation_id TEXT NOT NULL UNIQUE,
  publisher TEXT NOT NULL UNIQUE,
  operation_id TEXT NOT NULL UNIQUE,
  amount_wei TEXT NOT NULL
);

-- Authenticated controller sign-ins for POST /v1/site-evidence.
CREATE TABLE site_evidence_logins (
  request_sha256 TEXT PRIMARY KEY NOT NULL,
  origin TEXT NOT NULL,
  controller TEXT NOT NULL,
  signature TEXT NOT NULL,
  issued_at INTEGER NOT NULL CHECK (issued_at > 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1))
);

-- Issued signed site evidence records persisted for POST /v1/host-settings lookup.
CREATE TABLE site_evidence_records (
  request_sha256 TEXT PRIMARY KEY NOT NULL,
  origin TEXT NOT NULL,
  controller TEXT NOT NULL,
  hostname_mode TEXT NOT NULL,
  shipment_sha256 TEXT NOT NULL,
  issued_at INTEGER NOT NULL CHECK (issued_at > 0),
  expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
  record_json TEXT NOT NULL
);

CREATE INDEX idx_site_evidence_lookup
  ON site_evidence_records (origin, controller, hostname_mode, shipment_sha256, expires_at DESC);

-- Reviewed ten-year publishing windows issued by POST /v1/host-settings, bound to
-- the exact community, origin, controller, publisher, and host installation slug.
CREATE TABLE host_settings_windows (
  community_id TEXT PRIMARY KEY NOT NULL,
  origin TEXT NOT NULL,
  controller TEXT NOT NULL,
  publisher TEXT NOT NULL,
  host_installation_id TEXT NOT NULL,
  reviewed_valid_from INTEGER NOT NULL CHECK (reviewed_valid_from > 0),
  reviewed_expires_at INTEGER NOT NULL CHECK (reviewed_expires_at > reviewed_valid_from),
  settings_expires_at INTEGER NOT NULL CHECK (settings_expires_at > 0),
  updated_at INTEGER NOT NULL CHECK (updated_at > 0)
);
