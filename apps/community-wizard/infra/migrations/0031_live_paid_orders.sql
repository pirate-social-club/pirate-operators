CREATE TABLE live_paid_orders (
  community_id TEXT NOT NULL,
  setup_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  host_wallet TEXT NOT NULL,
  owner TEXT NOT NULL,
  payer TEXT NOT NULL,
  nonce TEXT NOT NULL UNIQUE,
  price_per_block TEXT NOT NULL,
  per_chunk TEXT NOT NULL,
  first_block INTEGER NOT NULL,
  last_block INTEGER NOT NULL,
  expires_ms INTEGER NOT NULL,
  tx TEXT UNIQUE,
  height INTEGER,
  block_hash TEXT,
  log_index INTEGER,
  PRIMARY KEY (community_id, setup_id),
  CHECK ((tx IS NULL AND height IS NULL AND block_hash IS NULL AND log_index IS NULL)
      OR (tx IS NOT NULL AND height IS NOT NULL AND block_hash IS NOT NULL AND log_index IS NOT NULL))
);
