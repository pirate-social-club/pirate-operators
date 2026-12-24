/** How many songs and videos of one community wait because the publisher's balance is too
 * low, or because the network's fees are above the site's limit. Reads a private copy of the site's tables, never the tables themselves. */
import {
  LOW_BALANCE_CODE,
  STOPPED_JOBS_SQL,
  listSqliteFiles,
  withPrivateSqliteSnapshot,
} from "./web2-host-inspect.ts";

const CODES = { funds: LOW_BALANCE_CODE, fees: "publication_fee_exceeds_cap" } as const;

export async function songsWaitingToPost(databaseDirectory: string, communityId: string): Promise<{ funds: number; fees: number }> {
  let tables = 0;
  const songs = { funds: 0, fees: 0 };
  for (const file of await listSqliteFiles(databaseDirectory, "database", "stateRoots.database"))
    await withPrivateSqliteSnapshot(file, "database", "stateRoots.database", (db) => {
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='publication_jobs'").get()) return;
      tables++;
      for (const reason of ["funds", "fees"] as const)
        for (const row of db.prepare(STOPPED_JOBS_SQL).all(CODES[reason]) as Array<{ authority_json: string }>) {
          const community = (JSON.parse(row.authority_json) as { communityId?: unknown }).communityId;
          if (typeof community === "string" && community.toLowerCase() === communityId.toLowerCase()) songs[reason]++;
        }
      // The same wallet pays for videos. A site without them may have no table.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='community_media'").get()) return;
      for (const reason of ["funds", "fees"] as const)
        songs[reason] += (db.prepare(
          `SELECT count(*) AS n FROM community_media
           WHERE state='publishing' AND lower(community_id)=? AND json_extract(body,'$.error')=?`,
        ).get(communityId.toLowerCase(), CODES[reason]) as { n: number }).n;
    });
  // No table to read is unknown, which is not the same as none.
  if (tables === 0) throw new Error("publication_jobs_unavailable");
  return songs;
}
