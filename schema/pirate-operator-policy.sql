-- Local catch-up worker only. Never install in the claims database.
CREATE TABLE policy_scope (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  community_id TEXT NOT NULL,
  chain_id INTEGER NOT NULL,
  registry TEXT NOT NULL,
  deployment_block TEXT NOT NULL
) STRICT;
CREATE TRIGGER policy_scope_no_update BEFORE UPDATE ON policy_scope
BEGIN SELECT RAISE(ABORT, 'indexer_scope_mismatch'); END;
CREATE TRIGGER policy_scope_no_delete BEFORE DELETE ON policy_scope
BEGIN SELECT RAISE(ABORT, 'indexer_scope_mismatch'); END;
CREATE TRIGGER policy_scope_no_replace BEFORE INSERT ON policy_scope WHEN EXISTS (SELECT 1 FROM policy_scope)
BEGIN SELECT RAISE(ABORT, 'indexer_scope_mismatch'); END;

-- While catching up, only discovery keys are durable. Values and counts are
-- published together with ready=1 after safe-block getter verification.
CREATE TABLE policy_tip (
  namespace_id TEXT PRIMARY KEY,
  enrollment_epoch INTEGER NOT NULL,
  block_number TEXT NOT NULL,
  block_hash TEXT NOT NULL,
  override_epoch TEXT NOT NULL,
  opened INTEGER NOT NULL,
  ready INTEGER NOT NULL
) STRICT;

CREATE TABLE policy_override (
  namespace_id TEXT NOT NULL REFERENCES policy_tip ON DELETE CASCADE,
  label TEXT NOT NULL,
  primary_price TEXT,
  renewal_price TEXT,
  reserved_for TEXT,
  PRIMARY KEY (namespace_id, label)
) STRICT;

CREATE TABLE policy_seller (
  namespace_id TEXT NOT NULL REFERENCES policy_tip ON DELETE CASCADE,
  seller TEXT NOT NULL,
  PRIMARY KEY (namespace_id, seller)
) STRICT;
