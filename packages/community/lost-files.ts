/** Posts of songs whose files are gone for good. Such a post goes on the chain
 * only to use up its nonce, and nobody can read it there. The mark is written
 * before it is sent, so the song index passes over it and shows the rest. */
const MARK = "files-lost:";
const prefix = (communityId: string) => `${MARK}${communityId}:`;
export const filesLostGuard = (communityId: string, postId: string) => prefix(communityId) + postId;

export async function postsWithoutFiles(db: D1Database, communityId: string): Promise<ReadonlySet<string>> {
  const start = prefix(communityId),
    { results } = await db
      .withSession("first-primary")
      .prepare("SELECT guard_id FROM transaction_guards WHERE guard_id>=? AND guard_id<?")
      .bind(start, start.slice(0, -1) + ";")
      .all<{ guard_id: string }>();
  return new Set(results.map(({ guard_id }) => guard_id.slice(start.length)));
}
