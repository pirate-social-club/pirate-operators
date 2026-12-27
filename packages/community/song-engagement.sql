-- Optional additive schema for a community with account profiles.
-- Apply together, before connecting the song verification provider.
CREATE TABLE song_participants (
  community_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES community_accounts(account_id),
  subject_hash TEXT NOT NULL,
  PRIMARY KEY (community_id, account_id),
  UNIQUE (community_id, subject_hash)
);

CREATE TABLE song_commands (
  request_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  attempt TEXT NOT NULL,
  target_id TEXT NOT NULL
);

CREATE TABLE song_comments (
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES community_accounts(account_id),
  parent_id TEXT REFERENCES song_comments(id),
  root_seq INTEGER REFERENCES song_comments(seq),
  created_at INTEGER NOT NULL,
  body TEXT
);
CREATE INDEX song_thread ON song_comments(community_id, post_id, coalesce(root_seq,seq), seq);

CREATE TABLE song_votes (
  community_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES community_accounts(account_id),
  choice INTEGER NOT NULL CHECK(choice IN (-1,0,1)),
  version INTEGER NOT NULL CHECK(version > 0),
  PRIMARY KEY (community_id, post_id, target_id, account_id)
);

-- Only a confirmed enrollment command creates this row. Existing participant
-- reservations remain reserved, including while membership is inactive.
CREATE TABLE song_memberships (
  community_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  subject_hash TEXT NOT NULL,
  issuer_hash TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  request_id TEXT NOT NULL UNIQUE REFERENCES song_commands(request_id),
  attempt TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  PRIMARY KEY (community_id, account_id),
  UNIQUE (community_id, subject_hash),
  FOREIGN KEY (community_id, account_id) REFERENCES song_participants(community_id, account_id),
  FOREIGN KEY (community_id, subject_hash) REFERENCES song_participants(community_id, subject_hash)
);
