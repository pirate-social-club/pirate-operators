-- Only a trusted verifier review can supply the installation pin.
CREATE TABLE trusted_primary (
  enrollment_id TEXT PRIMARY KEY NOT NULL,
  record TEXT NOT NULL
);

CREATE TABLE communities (
  community_id TEXT PRIMARY KEY NOT NULL,
  installation_id TEXT NOT NULL UNIQUE,
  enrollment_id TEXT NOT NULL UNIQUE,
  registration_tx TEXT NOT NULL UNIQUE,
  settings TEXT NOT NULL,
  daily_limit INTEGER NOT NULL CHECK (daily_limit > 0),
  day INTEGER NOT NULL DEFAULT 0,
  reads INTEGER NOT NULL DEFAULT 0 CHECK (reads BETWEEN 0 AND daily_limit)
);
