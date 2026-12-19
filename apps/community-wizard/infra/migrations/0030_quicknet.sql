ALTER TABLE reward_inventory ADD COLUMN funding_high TEXT;
ALTER TABLE reward_inventory ADD COLUMN audit_high TEXT;
CREATE TABLE reward_anchor_slots (
  sender TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES reward_programs(program_id),
  offer_id TEXT NOT NULL,
  commitment TEXT NOT NULL,
  opening_nonce TEXT NOT NULL,
  seal_nonce TEXT NOT NULL,
  opening_hash TEXT,
  seal_hash TEXT,
  CHECK(seal_hash IS NULL OR opening_hash IS NOT NULL)
);
