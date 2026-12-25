/** Where the site asks its own pin service whether a song had a file in a bucket
 * that is recorded as gone. It names its job, or the manifest of a post that is on
 * the chain. */
export const FILES_LOST_PATH = "/v1/owner-releases/lost";

/** Posts of songs whose files are gone for good. Such a post goes on the chain
 * only to use up its nonce, and nobody can read it there. The mark is written
 * before a resend, so the site can skip further manifest reads. */
const MARK = "files-lost:";
const prefix = (communityId: string) => `${MARK}${communityId}:`;
export const filesLostGuard = (communityId: string, postId: string) => prefix(communityId) + postId;

export const unreadPrefix = (communityId: string) => `files-unread:${communityId}:`;

/** Older installations left this mark instead of saving an unreadable event. */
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

/** This key cannot be a chain community ID. Older readers see neither the
 * missing revision nor any earlier version of the same song. */
export const unresolvedKey = (communityId: string) => "unresolved:" + communityId;
