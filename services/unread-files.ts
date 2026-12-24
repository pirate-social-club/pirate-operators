// A song of a bucket that the owner has given up ends if nobody can read its
// manifest any more. The bucket may still serve it, and one failed look says
// little: every gateway can fail in the same minute. So it takes two failed looks,
// some minutes apart, with no answer between them. The first one is kept in the
// database and also counts after a restart.

/** Between the first failed look and the one that decides. */
export const SECOND_LOOK_MS = 5 * 60_000;

const range = (communityId: string, postId: string) => {
  const prefix = `files-unread:${communityId}:${postId}:`;
  return [prefix, prefix.slice(0, -1) + ";"] as const;
};
/** The lease that keeps a song's own run from sending or finishing it meanwhile. */
export const holdToken = (jobId: string) => "files-lost:" + jobId;

const firstLook = async (db: D1Database, communityId: string, postId: string) => {
  const [prefix, end] = range(communityId, postId), id = await db.withSession("first-primary")
    .prepare("SELECT min(guard_id) AS id FROM transaction_guards WHERE guard_id>=? AND guard_id<?")
    .bind(prefix, end).first<string>("id");
  return id ? Number(id.slice(prefix.length)) : null;
};

/** Whether the first look has failed and it is too early for the second. */
export async function lookedJustNow(db: D1Database, communityId: string, postId: string, now: number) {
  const first = await firstLook(db, communityId, postId);
  return first !== null && now - first < SECOND_LOOK_MS;
}

/** Notes one look at the manifest of a post whose bucket is given up. True once it
 * has failed twice. An answer starts from zero and lets the song's run go on. */
export async function filesGone(
  db: D1Database,
  { communityId, postId, jobId }: { communityId: string; postId: string; jobId?: string },
  readable: boolean,
  now: number,
) {
  const [prefix, end] = range(communityId, postId);
  if (readable) {
    await db.batch([
      db.prepare("DELETE FROM transaction_guards WHERE guard_id>=? AND guard_id<?").bind(prefix, end),
      ...(jobId ? [db.prepare("UPDATE publication_jobs SET lease_token=NULL,lease_until=0 WHERE job_id=? AND lease_token=?")
        .bind(jobId, holdToken(jobId))] : []),
    ]);
    return false;
  }
  const first = await firstLook(db, communityId, postId);
  if (first !== null && now - first >= SECOND_LOOK_MS) return true;
  await db.batch([
    ...(first === null ? [db.prepare("INSERT INTO transaction_guards(guard_id,valid) VALUES(?,1) ON CONFLICT DO NOTHING").bind(prefix + now)] : []),
    // A run that is at work keeps its lease, and the next look asks again.
    ...(jobId ? [db.prepare(
      `UPDATE publication_jobs SET lease_token=?1,lease_until=?2 WHERE job_id=?3 AND (lease_until<=?4 OR lease_token=?1)
         AND phase NOT IN ('published','failed')`,
    ).bind(holdToken(jobId), now + SECOND_LOOK_MS + 60_000, jobId, now)] : []),
  ]);
  return false;
}
