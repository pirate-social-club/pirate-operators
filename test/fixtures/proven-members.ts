import { readFile } from "node:fs/promises";
import { runRetainedBatch } from "../community-runtime.ts";

/** The installed tables of the palm proof, and the rows a finished Join leaves. */
export async function provenMembers(db: D1Database, communityId: string) {
  const schema = await readFile(new URL("../../packages/community/song-engagement.sql", import.meta.url), "utf8");
  await runRetainedBatch(db, schema.replace(/--[^\n]*/g, "").split(";").filter((s) => s.trim()).map((s) => db.prepare(s)));
  return {
    async join(accountId: string, community = communityId) {
      const n = `join-${accountId}`;
      await runRetainedBatch(db, [
        db.prepare("INSERT OR IGNORE INTO community_accounts VALUES(?,?,?)").bind(accountId, `author-${accountId}`, 1),
        db.prepare("INSERT INTO song_participants VALUES(?,?,?)").bind(community, accountId, n),
        db.prepare("INSERT INTO song_commands VALUES(?,?,?,?)").bind(n, n, n, n),
        db.prepare("INSERT INTO song_memberships VALUES(?,?,?,?,?,?,?,1)").bind(community, accountId, n, n, n, n, n),
      ]);
    },
    end: (accountId: string) =>
      db.prepare("UPDATE song_memberships SET active=0 WHERE account_id=?").bind(accountId).run(),
  };
}
