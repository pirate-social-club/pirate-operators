import { createHash } from "node:crypto";
import { REVIEWED_APPEND_ONLY_MIGRATIONS, type ReviewedMigration } from "../../deploy/linux/web2-append-only-migrations.ts";

/** A migration that a later release could bring. It adds a table, and columns to
 * one that has constraints after its columns. */
export function makeUpMigration(table: string) {
  const adds = ["note TEXT", "tip TEXT NOT NULL DEFAULT 'none'"];
  const statements = [
    ...adds.map((column, i) => `${i ? "\n" : ""}ALTER TABLE ${table} ADD COLUMN ${column};`),
    "\nCREATE TABLE made_up_notes (note_id TEXT PRIMARY KEY);",
  ];
  const sql = statements.join(""), name = "0034_made_up.sql";
  const migration = { name, sql, sha256: createHash("sha256").update(sql).digest("hex"), statements };
  /** All that a developer adds for it: one row in the list. Returns what takes it out. */
  const review = () => {
    const list = REVIEWED_APPEND_ONLY_MIGRATIONS as ReviewedMigration[];
    const row = { name, sha256: migration.sha256, statements: statements.length, alters: table, adds, needs: ["0031_live_paid_orders.sql"] };
    list.push(row);
    return () => { if (list.includes(row)) list.splice(list.indexOf(row), 1); };
  };
  return { migration, review };
}
