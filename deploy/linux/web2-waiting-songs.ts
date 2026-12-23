/** How many songs of one community wait because the publisher's balance is too
 * low. Reads a private copy of the site's tables, never the tables themselves. */
import {
  LOW_BALANCE_CODE,
  LOW_BALANCE_JOBS_SQL,
  listSqliteFiles,
  withPrivateSqliteSnapshot,
} from "./web2-host-inspect.ts";

export async function songsWaitingForFunds(databaseDirectory: string, communityId: string): Promise<number> {
  let tables = 0, songs = 0;
  for (const file of await listSqliteFiles(databaseDirectory, "database", "stateRoots.database"))
    await withPrivateSqliteSnapshot(file, "database", "stateRoots.database", (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='publication_jobs'").get()) return;
      tables++;
      for (const row of db.prepare(LOW_BALANCE_JOBS_SQL).all(LOW_BALANCE_CODE) as Array<{ authority_json: string }>) {
        const community = (JSON.parse(row.authority_json) as { communityId?: unknown }).communityId;
        if (typeof community === "string" && community.toLowerCase() === communityId.toLowerCase()) songs++;
      }
    });
  // No table to read is unknown, which is not the same as none.
  if (tables === 0) throw new Error("publication_jobs_unavailable");
  return songs;
}
