import { createHash } from "node:crypto";
import type { TestContext } from "node:test";
import { REVIEWED_APPEND_ONLY_MIGRATIONS, type ReviewedMigration } from "../../deploy/linux/web2-append-only-migrations.ts";

const statements = [
  "ALTER TABLE live_paid_orders ADD COLUMN note TEXT;",
  "\nALTER TABLE live_paid_orders ADD COLUMN tip TEXT NOT NULL DEFAULT 'none';",
  "\nCREATE TABLE made_up_notes (note_id TEXT PRIMARY KEY);",
];
const sql = statements.join("");
/** A migration that a later release could bring. It changes a table that no
 * reviewed migration has changed, and one with constraints after its columns. */
export const madeUpMigration = {
  name: "0033_made_up.sql", sql, sha256: createHash("sha256").update(sql).digest("hex"), statements,
};

/** All that a developer adds for it: one row in the list. Gone after the test. */
export function reviewMadeUpMigration(t: TestContext) {
  const list = REVIEWED_APPEND_ONLY_MIGRATIONS as ReviewedMigration[];
  list.push({
    name: madeUpMigration.name, sha256: madeUpMigration.sha256, statements: statements.length,
    alters: "live_paid_orders", adds: ["note TEXT", "tip TEXT NOT NULL DEFAULT 'none'"],
    needs: ["0031_live_paid_orders.sql"],
  });
  t.after(() => void list.pop());
}
