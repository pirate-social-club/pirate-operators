import { createHash } from "node:crypto";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function entry(name: string, i: number) {
  const sql = `SELECT ${i + 1};`;
  return { name, sql, statements: [sql], sha256: digest(sql) };
}
export const copyPlan = {
  schema: "pirate.linux-migration-plan/1", qualificationOnly: true, releaseSha256: "7".repeat(64),
  migrations: ["0001_setup.sql", "0002_first_song.sql"].map(entry),
  web2Schema: {
    schema: "pirate.linux-web2-schema/1" as const,
    overlays: ["catalog-phase-rebuild", "catalog-obligation", "native-business"].map((name, i) =>
      entry(`packages/community/${name}.sql`, i)),
  },
};
export const copyRelease = { migrationPlan: async () => copyPlan };
export const manifest = digest(JSON.stringify(copyPlan.web2Schema));
// Vary one fact at a time. The last migration can disappear without emptying the ledger.
export const changes = [
  ["matching", ""],
  ["missing last", "DELETE FROM _pirate_linux_migrations WHERE ordinal=2"],
  ["ordinal", "UPDATE _pirate_linux_migrations SET ordinal=3 WHERE ordinal=2"],
  ["name", "UPDATE _pirate_linux_migrations SET name='0002_other.sql' WHERE ordinal=2"],
  ["migration digest", `UPDATE _pirate_linux_migrations SET sha256='${"f".repeat(64)}' WHERE ordinal=2`],
  ["manifest digest", `UPDATE _pirate_web2_schema SET manifest_sha256='${"f".repeat(64)}'`],
  ["malformed manifest", "UPDATE _pirate_web2_schema SET manifest_sha256='broken'"],
  ["missing ledger", "DROP TABLE _pirate_linux_migrations"],
  ["missing manifest", "DROP TABLE _pirate_web2_schema"],
] as const;
