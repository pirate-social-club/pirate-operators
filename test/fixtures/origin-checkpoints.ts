import { DatabaseSync } from "node:sqlite";
import { canonical } from "../../packages/community/common.ts";
import type {
  OriginCheckpoint,
  OriginCheckpoints,
} from "../../services/hosted-origin-ledger.ts";

// Local simulation only. The fixture database stays outside every issuer
// directory, including across the retry process. Never ship it as custody.
export function fixtureCheckpoints(path: string): OriginCheckpoints {
  function access<T>(action: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TABLE IF NOT EXISTS heads (zone TEXT PRIMARY KEY, head TEXT NOT NULL) STRICT",
      );
      return action(db);
    } finally {
      db.close();
    }
  }
  return {
    latest(zone) {
      return access((db) => {
        const row = db.prepare("SELECT head FROM heads WHERE zone=?").get(zone);
        return row ? (JSON.parse(String(row.head)) as OriginCheckpoint) : null;
      });
    },
    advance(previous, next) {
      return access((db) => {
        const result =
          previous === null
            ? db
                .prepare("INSERT OR IGNORE INTO heads VALUES (?,?)")
                .run(next.zone, canonical(next))
            : db
                .prepare("UPDATE heads SET head=? WHERE zone=? AND head=?")
                .run(canonical(next), next.zone, canonical(previous));
        return result.changes === 1;
      });
    },
  };
}
