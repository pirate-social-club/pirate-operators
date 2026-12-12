import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export async function installDanceJournal(db: D1Database) {
  const sql = await readFile(
    new URL(
      "../../apps/community-wizard/infra/migrations/0016_dance.sql",
      import.meta.url,
    ),
    "utf8",
  );
  for (const table of ["dance_outbox", "dance_transaction_attempts"]) {
    const ddl = sql
      .split(";")
      .find((s) => s.includes("CREATE TABLE " + table + " ("));
    assert.ok(ddl);
    await db.prepare(ddl).run();
  }
}
