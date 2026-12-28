import { DatabaseSync } from "node:sqlite";
import { profileTextHoldKey } from "../../packages/community-profile/store.ts";

const has = (db: DatabaseSync, table: string) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table) !== undefined;

/** Copied display names and bios may have been cleared after the snapshot.
 * Keep community_profiles rows untouched for reversibility and CAS, and withhold
 * restored public text until revalidated or replaced by a fresh member save. */
export function holdReturnedProfileText(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    let held = 0;
    if (has(db, "community_profiles") && has(db, "karaoke_state")) {
      const result = db.prepare(`INSERT INTO karaoke_state(key,value)
        SELECT ${profileTextHoldKey("community_id", "account_id")},
          json_object('heldRevision',revision,'active',1)
        FROM community_profiles
        WHERE display_name IS NOT NULL OR bio IS NOT NULL
        ON CONFLICT(key) DO UPDATE SET value=json_object(
          'heldRevision',
          MAX(
            CASE WHEN json_valid(karaoke_state.value)
              THEN COALESCE(CAST(json_extract(karaoke_state.value,'$.heldRevision') AS INTEGER),0)
              ELSE 0 END,
            CAST(json_extract(excluded.value,'$.heldRevision') AS INTEGER)
          ),
          'active',
          1
        )
        WHERE CASE WHEN json_valid(karaoke_state.value)
          THEN COALESCE(json_extract(karaoke_state.value,'$.active'),0)<>1
            OR COALESCE(CAST(json_extract(karaoke_state.value,'$.heldRevision') AS INTEGER),0)<CAST(json_extract(excluded.value,'$.heldRevision') AS INTEGER)
          ELSE 1 END`).run();
      held = Number(result.changes);
    }
    db.exec("COMMIT");
    return held;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}
