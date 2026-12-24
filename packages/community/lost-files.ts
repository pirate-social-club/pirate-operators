/** Where the site asks its own pin service whether a song had a file in a bucket
 * that is recorded as gone. It names its job, or the manifest of a post that is on
 * the chain. */
export const FILES_LOST_PATH = "/v1/owner-releases/lost";

/** Posts of songs whose files are gone for good. Such a post goes on the chain
 * only to use up its nonce, and nobody can read it there. The mark is written
 * before it is sent, so the site keeps it from the song index, which would stop at it. */
const MARK = "files-lost:";
const prefix = (communityId: string) => `${MARK}${communityId}:`;
export const filesLostGuard = (communityId: string, postId: string) => prefix(communityId) + postId;

/** Set by a reader whose song index stopped at a manifest that it could not read.
 * Only then does the tick look whether that file is gone for good. */
export const indexStoppedGuard = (communityId: string) => `song-index-stopped:${communityId}`;

export async function postsWithoutFiles(db: D1Database, communityId: string): Promise<ReadonlySet<string>> {
  const start = prefix(communityId),
    { results } = await db
      .withSession("first-primary")
      .prepare("SELECT guard_id FROM transaction_guards WHERE guard_id>=? AND guard_id<?")
      .bind(start, start.slice(0, -1) + ";")
      .all<{ guard_id: string }>();
  return new Set(results.map(({ guard_id }) => guard_id.slice(start.length)));
}
