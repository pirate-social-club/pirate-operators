import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

/** For a stopped return with speech enabled. A placed ledger cannot account
 * for calls after the copy. A missing ledger cannot establish zero usage. */
export function holdReturnedSpeech(operatorFiles: readonly string[], now: number) {
  assert(Number.isSafeInteger(now) && now >= 0, "community_return_speech_time_invalid");
  const day = Math.floor(now / 86400000);
  let found = false;
  for (const file of operatorFiles) {
    const db = new DatabaseSync(file);
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='speech_admission_scope'").get()) continue;
      assert(db.prepare("SELECT 1 FROM speech_admission_scope WHERE id=1").get(), "community_return_speech_missing");
      db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      db.exec("CREATE TABLE IF NOT EXISTS speech_return_hold (id INTEGER PRIMARY KEY CHECK(id=1), through_day INTEGER NOT NULL)");
      db.prepare(`INSERT INTO speech_return_hold VALUES(1,?)
        ON CONFLICT(id) DO UPDATE SET through_day=max(through_day,excluded.through_day)`).run(day);
      db.exec("COMMIT");
      found = true;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    } finally { db.close(); }
  }
  assert(found, "community_return_speech_missing");
}
