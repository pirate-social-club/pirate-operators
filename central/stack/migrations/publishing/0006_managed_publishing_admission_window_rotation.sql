-- Idempotent in-place D1 table rebuild enabling explicit non-overlapping grant
-- window rotation for an existing managed_publishing_registrations original_id.
-- Keeps PRAGMA foreign_keys = ON, preserves every existing row and rowid
-- byte-for-byte, and runs cleanly both on the original launch1 schema and
-- again on an already-migrated schema. Record a D1 Time Travel bookmark before
-- applying to a live database.
CREATE TABLE managed_publishing_registrations_next (
 admission_reference TEXT PRIMARY KEY, original_id TEXT NOT NULL,
 record_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('provisioning','active','revoked','disabled','superseded'))
);
INSERT INTO managed_publishing_registrations_next(rowid,admission_reference,original_id,record_json,state)
 SELECT rowid,admission_reference,original_id,record_json,state FROM managed_publishing_registrations;
CREATE TABLE managed_publishing_admissions_next (
 original_id TEXT NOT NULL,
 admission_reference TEXT PRIMARY KEY REFERENCES managed_publishing_registrations_next(admission_reference),
 selection_digest TEXT NOT NULL UNIQUE, selection_json TEXT NOT NULL, registration_json TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('prepared','attaching','attached')), attached_at INTEGER,
 CHECK((state='attached' AND attached_at IS NOT NULL) OR (state!='attached' AND attached_at IS NULL))
);
INSERT INTO managed_publishing_admissions_next(rowid,original_id,admission_reference,selection_digest,selection_json,registration_json,state,attached_at)
 SELECT rowid,original_id,admission_reference,selection_digest,selection_json,registration_json,state,attached_at FROM managed_publishing_admissions;
DROP TABLE managed_publishing_admissions;
DROP TABLE managed_publishing_registrations;
ALTER TABLE managed_publishing_registrations_next RENAME TO managed_publishing_registrations;
ALTER TABLE managed_publishing_admissions_next RENAME TO managed_publishing_admissions;
CREATE UNIQUE INDEX IF NOT EXISTS managed_publishing_registrations_one_live_original
 ON managed_publishing_registrations(original_id) WHERE state IN ('provisioning','active');
CREATE INDEX IF NOT EXISTS managed_publishing_admissions_by_original
 ON managed_publishing_admissions(original_id);
