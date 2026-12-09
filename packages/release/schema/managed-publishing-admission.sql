-- Unnumbered source only. Integrator selects an ordinal and qualifies the
-- Alchemy migration ledger. Requires existing owner budgets; never auto-applied.
CREATE TABLE managed_publishing_installation (
 origin TEXT PRIMARY KEY, epoch TEXT NOT NULL, restore_anchor_sha256 TEXT NOT NULL
);
CREATE TABLE managed_publishing_registrations (
 admission_reference TEXT PRIMARY KEY, original_id TEXT NOT NULL,
 record_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('provisioning','active','revoked','disabled','superseded'))
);
CREATE UNIQUE INDEX managed_publishing_registrations_one_live_original
 ON managed_publishing_registrations(original_id) WHERE state IN ('provisioning','active');
CREATE TABLE managed_publishing_admissions (
 original_id TEXT NOT NULL,
 admission_reference TEXT PRIMARY KEY REFERENCES managed_publishing_registrations(admission_reference),
 selection_digest TEXT NOT NULL UNIQUE, selection_json TEXT NOT NULL, registration_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('prepared','attaching','attached')), attached_at INTEGER,
 CHECK((state='attached' AND attached_at IS NOT NULL) OR (state!='attached' AND attached_at IS NULL))
);
CREATE INDEX managed_publishing_admissions_by_original
 ON managed_publishing_admissions(original_id);
