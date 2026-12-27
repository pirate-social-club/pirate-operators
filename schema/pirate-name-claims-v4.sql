-- Standalone append-only durable custody schema for V4 grant-only free name claims.
-- Compatible with Cloudflare D1 / SQLite3; protects original request identity,
-- signed grants, signed EIP-1559 transactions (nonce + hash), canonical receipts,
-- slot release provenance, and monotonic gas sponsorship budgets against UPDATE,
-- DELETE, and INSERT OR REPLACE.
-- @statement
CREATE TABLE IF NOT EXISTS pirate_v4_claims (
  request_id TEXT NOT NULL PRIMARY KEY CHECK(length(request_id)=66 AND substr(request_id,1,2)='0x' AND substr(request_id,3) NOT GLOB '*[^0-9a-f]*'),
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  community_id TEXT NOT NULL CHECK(length(community_id)=66 AND substr(community_id,1,2)='0x'),
  tld TEXT NOT NULL CHECK(length(tld) BETWEEN 1 AND 63 AND tld NOT GLOB '*[^a-z0-9-]*' AND substr(tld,1,1)<>'-' AND substr(tld,-1)<>'-' AND (substr(tld,3,2)<>'--' OR substr(tld,1,4)='xn--')),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 63 AND label NOT GLOB '*[^a-z0-9-]*' AND substr(label,1,1)<>'-' AND substr(label,-1)<>'-' AND (substr(label,3,2)<>'--' OR substr(label,1,4)='xn--')),
  generation TEXT NOT NULL CHECK(length(generation) BETWEEN 1 AND 20 AND generation NOT GLOB '*[^0-9]*' AND generation<>'0'),
  recipient TEXT NOT NULL CHECK(length(recipient)=42),
  subject_id TEXT NOT NULL CHECK(length(subject_id) BETWEEN 1 AND 128),
  author_id TEXT CHECK(author_id IS NULL OR (length(author_id)=66 AND substr(author_id,1,2)='0x' AND substr(author_id,3) NOT GLOB '*[^0-9a-f]*')),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 16 AND 128 AND idempotency_key NOT GLOB '*[^a-zA-Z0-9_-]*'),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  request_hash TEXT NOT NULL UNIQUE CHECK(length(request_hash)=66 AND substr(request_hash,1,2)='0x'),
  prepared_digest TEXT NOT NULL CHECK(length(prepared_digest)=66 AND substr(prepared_digest,1,2)='0x'),
  prepared_json TEXT NOT NULL CHECK(json_valid(prepared_json) AND length(prepared_json)<=65536),
  max_gas_wei TEXT NOT NULL CHECK(length(max_gas_wei) BETWEEN 1 AND 78 AND max_gas_wei NOT GLOB '*[^0-9]*'),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  UNIQUE(namespace_id, subject_id, idempotency_key)
);
-- @statement
-- Enforces strictly one active claim reservation per (namespace_id, label).
-- Only transitions via CAS when a prior claim is positively confirmed
-- expired-unconsumed or superseded by a newer Released generation.
CREATE TABLE IF NOT EXISTS pirate_v4_active_slots (
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 63),
  request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  generation TEXT NOT NULL CHECK(length(generation) BETWEEN 1 AND 20 AND generation NOT GLOB '*[^0-9]*'),
  revision INTEGER NOT NULL CHECK(revision>=1),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
  PRIMARY KEY(namespace_id, label)
);
-- @statement
-- Append-only provenance for every explicitly released active slot; historical
-- claims, artifacts, and observations remain immutable and queryable.
CREATE TABLE IF NOT EXISTS pirate_v4_slot_releases (
  request_id TEXT NOT NULL PRIMARY KEY REFERENCES pirate_v4_claims(request_id),
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  label TEXT NOT NULL CHECK(length(label) BETWEEN 1 AND 63),
  reason TEXT NOT NULL CHECK(reason IN ('expired_unconsumed','released_generation','policy_revision_superseded')),
  superseded_by_request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=66 AND substr(evidence_digest,1,2)='0x'),
  released_at_ms INTEGER NOT NULL CHECK(released_at_ms>=0)
);
-- @statement
CREATE TABLE IF NOT EXISTS pirate_v4_claim_artifacts (
  request_id TEXT NOT NULL REFERENCES pirate_v4_claims(request_id),
  kind TEXT NOT NULL CHECK(kind IN ('grant','transaction','broadcast')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json) AND length(payload_json)<=131072),
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=66 AND substr(payload_digest,1,2)='0x'),
  chain_id INTEGER CHECK(chain_id IS NULL OR chain_id IN (31337,6343,4326)),
  sender TEXT,
  nonce TEXT,
  transaction_hash TEXT UNIQUE CHECK(transaction_hash IS NULL OR (length(transaction_hash)=66 AND substr(transaction_hash,1,2)='0x')),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  PRIMARY KEY(request_id, kind),
  CHECK((kind='transaction' AND chain_id IS NOT NULL AND sender IS NOT NULL AND length(sender)=42 AND nonce IS NOT NULL AND length(nonce) BETWEEN 1 AND 20 AND nonce NOT GLOB '*[^0-9]*' AND transaction_hash IS NOT NULL) OR
    (kind<>'transaction' AND chain_id IS NULL AND sender IS NULL AND nonce IS NULL AND transaction_hash IS NULL))
);
-- @statement
-- Enforces strictly one active transaction reservation per (chain_id, sender, nonce).
-- Only transitions via CAS when the prior holder is canonically confirmed
-- expired-unconsumed with no on-chain receipt or mempool transaction.
CREATE TABLE IF NOT EXISTS pirate_v4_active_nonces (
  chain_id INTEGER NOT NULL CHECK(chain_id IN (31337,6343,4326)),
  sender TEXT NOT NULL CHECK(length(sender)=42),
  nonce TEXT NOT NULL CHECK(length(nonce) BETWEEN 1 AND 20 AND nonce NOT GLOB '*[^0-9]*'),
  request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  transaction_hash TEXT NOT NULL UNIQUE CHECK(length(transaction_hash)=66 AND substr(transaction_hash,1,2)='0x'),
  revision INTEGER NOT NULL CHECK(revision>=1),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
  PRIMARY KEY(chain_id, sender, nonce)
);
-- @statement
-- Append-only provenance for every unbroadcast nonce safely recovered by a later claim.
CREATE TABLE IF NOT EXISTS pirate_v4_nonce_releases (
  request_id TEXT NOT NULL PRIMARY KEY REFERENCES pirate_v4_claims(request_id),
  chain_id INTEGER NOT NULL CHECK(chain_id IN (31337,6343,4326)),
  sender TEXT NOT NULL CHECK(length(sender)=42),
  nonce TEXT NOT NULL CHECK(length(nonce) BETWEEN 1 AND 20 AND nonce NOT GLOB '*[^0-9]*'),
  prior_transaction_hash TEXT NOT NULL UNIQUE CHECK(length(prior_transaction_hash)=66 AND substr(prior_transaction_hash,1,2)='0x'),
  reason TEXT NOT NULL CHECK(reason IN ('expired_unconsumed','policy_revision_superseded')),
  superseded_by_request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=66 AND substr(evidence_digest,1,2)='0x'),
  released_at_ms INTEGER NOT NULL CHECK(released_at_ms>=0)
);
-- @statement
CREATE TABLE IF NOT EXISTS pirate_v4_claim_observations (
  request_id TEXT NOT NULL REFERENCES pirate_v4_claims(request_id),
  observation_digest TEXT NOT NULL CHECK(length(observation_digest)=66 AND substr(observation_digest,1,2)='0x'),
  state TEXT NOT NULL CHECK(state IN ('pending','expired-unconsumed','consumed')),
  observation_json TEXT NOT NULL CHECK(json_valid(observation_json) AND length(observation_json)<=65536),
  created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
  PRIMARY KEY(request_id, observation_digest)
);
-- @statement
CREATE TABLE IF NOT EXISTS pirate_v4_claim_budgets (
  bucket TEXT NOT NULL PRIMARY KEY CHECK(length(bucket)=66 AND substr(bucket,1,2)='0x'),
  limit_wei TEXT NOT NULL CHECK(length(limit_wei) BETWEEN 1 AND 78 AND limit_wei NOT GLOB '*[^0-9]*'),
  reserved_wei TEXT NOT NULL CHECK(length(reserved_wei) BETWEEN 1 AND 78 AND reserved_wei NOT GLOB '*[^0-9]*'),
  revision INTEGER NOT NULL CHECK(revision>=0),
  last_request_id TEXT REFERENCES pirate_v4_claims(request_id),
  CHECK((revision=0 AND last_request_id IS NULL AND reserved_wei='0') OR (revision>0 AND last_request_id IS NOT NULL)),
  CHECK(length(reserved_wei)<length(limit_wei) OR (length(reserved_wei)=length(limit_wei) AND reserved_wei<=limit_wei))
);
-- @statement
-- Atomic batch CAS assertion table: inserting valid=0 aborts and rolls back
-- the entire D1 batch if a conditional UPDATE matched zero rows.
CREATE TABLE IF NOT EXISTS pirate_v4_transaction_guards (
  guard_id TEXT NOT NULL PRIMARY KEY,
  valid INTEGER NOT NULL CHECK(valid=1)
);
-- @statement
-- Enforces strictly one active or settled free claim per (namespace_id, subject_id).
-- Transitions via CAS only when the prior claim is canonically confirmed expired-unconsumed,
-- canonically lapsed (Released / superseded generation), or invalidated by a policy revision bump.
CREATE TABLE IF NOT EXISTS pirate_v4_subject_claims (
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  subject_id TEXT NOT NULL CHECK(length(subject_id) BETWEEN 1 AND 128),
  request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  revision INTEGER NOT NULL CHECK(revision>=1),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
  PRIMARY KEY(namespace_id, subject_id)
);
-- @statement
-- Enforces strictly one active or settled free claim per (namespace_id, recipient).
-- Transitions via CAS only when the prior claim is canonically confirmed expired-unconsumed,
-- canonically lapsed (Released / superseded generation), or invalidated by a policy revision bump.
CREATE TABLE IF NOT EXISTS pirate_v4_recipient_claims (
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  recipient TEXT NOT NULL CHECK(length(recipient)=42 AND recipient=lower(recipient)),
  request_id TEXT NOT NULL UNIQUE REFERENCES pirate_v4_claims(request_id),
  revision INTEGER NOT NULL CHECK(revision>=1),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0),
  PRIMARY KEY(namespace_id, recipient)
);
-- @statement
-- Append-only provenance for recovered subject or recipient claim slots.
CREATE TABLE IF NOT EXISTS pirate_v4_account_claim_releases (
  request_id TEXT NOT NULL REFERENCES pirate_v4_claims(request_id),
  namespace_id TEXT NOT NULL CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  kind TEXT NOT NULL CHECK(kind IN ('subject','recipient')),
  account_key TEXT NOT NULL CHECK(length(account_key) BETWEEN 1 AND 128),
  reason TEXT NOT NULL CHECK(reason IN ('expired_unconsumed','released_generation','policy_revision_superseded')),
  superseded_by_request_id TEXT NOT NULL REFERENCES pirate_v4_claims(request_id),
  evidence_digest TEXT NOT NULL CHECK(length(evidence_digest)=66 AND substr(evidence_digest,1,2)='0x'),
  released_at_ms INTEGER NOT NULL CHECK(released_at_ms>=0),
  PRIMARY KEY(request_id, kind)
);
-- @statement
-- Persistent community TLD registry: holds configured TLDs, display order, and open/closed claim state.
-- Read by the claim server, DNS zone updater, and profile host so state survives restarts.
CREATE TABLE IF NOT EXISTS pirate_v4_tlds (
  tld TEXT NOT NULL PRIMARY KEY CHECK(length(tld) BETWEEN 1 AND 63 AND tld NOT GLOB '*[^a-z0-9-]*' AND substr(tld,1,1)<>'-' AND substr(tld,-1)<>'-' AND (substr(tld,3,2)<>'--' OR substr(tld,1,4)='xn--')),
  namespace_id TEXT NOT NULL UNIQUE CHECK(length(namespace_id)=66 AND substr(namespace_id,1,2)='0x'),
  sort_order INTEGER NOT NULL CHECK(sort_order>=0),
  claims_enabled INTEGER NOT NULL CHECK(claims_enabled IN (0,1)),
  authorization_json TEXT CHECK(authorization_json IS NULL OR json_valid(authorization_json)),
  zone_policy_json TEXT CHECK(zone_policy_json IS NULL OR json_valid(zone_policy_json)),
  special_rules_json TEXT CHECK(special_rules_json IS NULL OR json_valid(special_rules_json)),
  updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms>=0)
);
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_claims_no_update BEFORE UPDATE ON pirate_v4_claims BEGIN SELECT RAISE(ABORT,'v4_claim_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_claims_no_delete BEFORE DELETE ON pirate_v4_claims BEGIN SELECT RAISE(ABORT,'v4_claim_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_claims_no_replace BEFORE INSERT ON pirate_v4_claims WHEN EXISTS(
  SELECT 1 FROM pirate_v4_claims c WHERE c.request_id=NEW.request_id OR c.request_hash=NEW.request_hash OR
    (c.namespace_id=NEW.namespace_id AND c.subject_id=NEW.subject_id AND c.idempotency_key=NEW.idempotency_key)
) BEGIN SELECT RAISE(ABORT,'v4_claim_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_slot_releases_no_update BEFORE UPDATE ON pirate_v4_slot_releases BEGIN SELECT RAISE(ABORT,'v4_slot_release_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_slot_releases_no_delete BEFORE DELETE ON pirate_v4_slot_releases BEGIN SELECT RAISE(ABORT,'v4_slot_release_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_active_slots_no_delete BEFORE DELETE ON pirate_v4_active_slots BEGIN SELECT RAISE(ABORT,'v4_active_slot_retained'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_active_slots_revision BEFORE UPDATE ON pirate_v4_active_slots WHEN NEW.namespace_id<>OLD.namespace_id OR NEW.label<>OLD.label OR NEW.revision<>OLD.revision+1 BEGIN SELECT RAISE(ABORT,'v4_active_slot_revision'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_artifacts_no_update BEFORE UPDATE ON pirate_v4_claim_artifacts BEGIN SELECT RAISE(ABORT,'v4_artifact_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_artifacts_no_delete BEFORE DELETE ON pirate_v4_claim_artifacts BEGIN SELECT RAISE(ABORT,'v4_artifact_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_artifacts_no_replace BEFORE INSERT ON pirate_v4_claim_artifacts WHEN EXISTS(
  SELECT 1 FROM pirate_v4_claim_artifacts a WHERE (a.request_id=NEW.request_id AND a.kind=NEW.kind) OR
    a.transaction_hash=NEW.transaction_hash
) BEGIN SELECT RAISE(ABORT,'v4_artifact_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_active_nonces_no_delete BEFORE DELETE ON pirate_v4_active_nonces BEGIN SELECT RAISE(ABORT,'v4_active_nonce_retained'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_active_nonces_revision BEFORE UPDATE ON pirate_v4_active_nonces WHEN NEW.chain_id<>OLD.chain_id OR NEW.sender<>OLD.sender OR NEW.nonce<>OLD.nonce OR NEW.revision<>OLD.revision+1 BEGIN SELECT RAISE(ABORT,'v4_active_nonce_revision'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_nonce_releases_no_update BEFORE UPDATE ON pirate_v4_nonce_releases BEGIN SELECT RAISE(ABORT,'v4_nonce_release_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_nonce_releases_no_delete BEFORE DELETE ON pirate_v4_nonce_releases BEGIN SELECT RAISE(ABORT,'v4_nonce_release_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_obs_no_update BEFORE UPDATE ON pirate_v4_claim_observations BEGIN SELECT RAISE(ABORT,'v4_observation_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_obs_no_delete BEFORE DELETE ON pirate_v4_claim_observations BEGIN SELECT RAISE(ABORT,'v4_observation_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_budgets_no_delete BEFORE DELETE ON pirate_v4_claim_budgets BEGIN SELECT RAISE(ABORT,'v4_budget_retained'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_budgets_revision BEFORE UPDATE ON pirate_v4_claim_budgets WHEN NEW.bucket<>OLD.bucket OR NEW.limit_wei<>OLD.limit_wei OR NEW.revision<>OLD.revision+1 OR NEW.last_request_id IS NULL OR
  length(NEW.reserved_wei)<length(OLD.reserved_wei) OR (length(NEW.reserved_wei)=length(OLD.reserved_wei) AND NEW.reserved_wei<OLD.reserved_wei)
  BEGIN SELECT RAISE(ABORT,'v4_budget_revision'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_subject_claims_no_delete BEFORE DELETE ON pirate_v4_subject_claims BEGIN SELECT RAISE(ABORT,'v4_subject_claim_retained'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_subject_claims_revision BEFORE UPDATE ON pirate_v4_subject_claims WHEN NEW.namespace_id<>OLD.namespace_id OR NEW.subject_id<>OLD.subject_id OR NEW.revision<>OLD.revision+1 BEGIN SELECT RAISE(ABORT,'v4_subject_claim_revision'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_recipient_claims_no_delete BEFORE DELETE ON pirate_v4_recipient_claims BEGIN SELECT RAISE(ABORT,'v4_recipient_claim_retained'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_recipient_claims_revision BEFORE UPDATE ON pirate_v4_recipient_claims WHEN NEW.namespace_id<>OLD.namespace_id OR NEW.recipient<>OLD.recipient OR NEW.revision<>OLD.revision+1 BEGIN SELECT RAISE(ABORT,'v4_recipient_claim_revision'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_account_claim_releases_no_update BEFORE UPDATE ON pirate_v4_account_claim_releases BEGIN SELECT RAISE(ABORT,'v4_account_claim_release_immutable'); END;
-- @statement
CREATE TRIGGER IF NOT EXISTS pirate_v4_account_claim_releases_no_delete BEFORE DELETE ON pirate_v4_account_claim_releases BEGIN SELECT RAISE(ABORT,'v4_account_claim_release_immutable'); END;
