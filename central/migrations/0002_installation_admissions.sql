-- Keep the first verified placement. Later approvals use the existing
-- compare-and-append hosted_primary journal in the registrar database.
CREATE TABLE installation_admissions (
  enrollment_id TEXT PRIMARY KEY NOT NULL,
  installation_id TEXT NOT NULL UNIQUE,
  community_id TEXT NOT NULL UNIQUE,
  binding TEXT NOT NULL,
  challenge_nonce TEXT NOT NULL UNIQUE,
  observation TEXT NOT NULL
);
