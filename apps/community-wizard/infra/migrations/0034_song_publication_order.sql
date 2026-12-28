-- The order in which this site accepted a song and each later change to it.
-- The writers add the rows themselves; catalog-phase-rebuild.sql allows no trigger.
-- A song without a first row was sealed before this table and never gets one.
CREATE TABLE song_publication_order (
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  submission_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  prior TEXT,
  change TEXT,
  event TEXT NOT NULL UNIQUE,
  PRIMARY KEY (community_id, post_id, ordinal)
);
