CREATE TABLE reward_drawing_intents (
  sender TEXT NOT NULL,
  nonce TEXT NOT NULL,
  program_id TEXT NOT NULL REFERENCES reward_programs(program_id),
  offer_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('open','seal','miss')),
  commitment TEXT NOT NULL,
  terms_json TEXT,
  hash TEXT NOT NULL UNIQUE,
  raw TEXT NOT NULL,
  prepared_at INTEGER NOT NULL,
  PRIMARY KEY(sender, nonce),
  UNIQUE(program_id, offer_id, kind),
  CHECK((kind = 'open') = (terms_json IS NOT NULL))
);
