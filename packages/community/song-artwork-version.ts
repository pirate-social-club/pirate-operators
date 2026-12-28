// Which cover a song has, before and after it is sealed.
//
// Every cover sent is stored at an address of its own. Until the song is
// sealed, its submission names the chosen one. Choosing, removing and sealing
// are each one transaction on that submission: sealing succeeds only with the
// cover named at that moment, and after it nothing can be chosen or removed.
// So a change that was accepted is the one the song is sealed with.
import { sha256, type Hex } from "viem";
import { artworkType } from "./artwork-image.ts";

/** A stored cover. No two share a `version`, even for the same picture. */
export interface StoredArtwork {
  sha256: Hex;
  version: string;
}

export const artworkKey = (
  communityId: string,
  postId: string,
  { version }: StoredArtwork,
) => `song-artwork/${communityId}/${postId}/${version}`;

const parsed = (value: string | null | undefined) =>
  value ? (JSON.parse(value) as StoredArtwork) : undefined;

// A sweep takes an uploading lease of its own. Ordinary audio leases still
// permit edits, even while a file is being sent.
export const cleanupLeasePrefix = "cleanup:";
export const editableSongDraft = `submission_id=? AND account_id=? AND upload_state<>'sealed'
  AND COALESCE(substr(upload_lease,1,${cleanupLeasePrefix.length}),'')<>'${cleanupLeasePrefix}'`;

// Both optional choices advance the same revision on the upload. The seal
// compares the entire metadata row, so an intervening artist edit counts too.
export const sameSongRevision = `(? IS NULL OR
  COALESCE(json_extract(metadata_json,'$.draftChoices.revision'),'initial')=?)`;

/** Choose or remove a cover until sealing or cleanup takes the upload.
 * On success, `replaced` is the cover no longer named. */
export async function chooseArtwork(
  db: D1Database,
  accountId: string,
  submissionId: string,
  artwork: StoredArtwork | null,
  expected: string | null = null,
) {
  const revision = crypto.randomUUID();
  const open = `WHERE ${editableSongDraft}`;
  const [before, update] = await db.batch<{ draft: string | null }>([
    db
      .prepare(
        `SELECT json_extract(metadata_json,'$.draftArtwork') AS draft FROM media_submissions ${open}`,
      )
      .bind(submissionId, accountId),
    db.prepare(
      `UPDATE media_submissions SET metadata_json=json_set(
        ${artwork ? "json_set(metadata_json,'$.draftArtwork',json(?))" : "json_remove(metadata_json,'$.draftArtwork')"},
        '$.draftChoices.revision',?,'$.draftChoices.artworkRemoved',?)
        ${open} AND ${sameSongRevision}`,
    ).bind(...(artwork ? [JSON.stringify(artwork)] : []), revision, artwork ? 0 : 1,
      submissionId, accountId, expected, expected),
  ]);
  return {
    revision,
    accepted: update!.meta.changes === 1,
    replaced: parsed(before!.results[0]?.draft),
  };
}

/** The cover an already sealed song was sealed with. */
export async function sealedArtwork(
  db: D1Database,
  submissionId: string,
): Promise<StoredArtwork | undefined> {
  const job = await db
    .prepare(
      "SELECT json_extract(authority_json,'$.artwork') AS artwork FROM publication_jobs WHERE submission_id=?",
    )
    .bind(submissionId)
    .first<{ artwork: string | null }>();
  return parsed(job?.artwork);
}

/** The posts whose songs were sealed with a cover. */
export async function postsWithArtwork(
  db: D1Database,
): Promise<ReadonlySet<string>> {
  const rows = await db
    .prepare(
      "SELECT s.post_id FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id WHERE json_extract(j.authority_json,'$.artwork') IS NOT NULL",
    )
    .all<{ post_id: string }>();
  return new Set(rows.results.map((row) => row.post_id));
}

/** The cover a song was sealed with, exactly as it was. */
export async function postArtwork(
  db: D1Database,
  media: R2Bucket,
  communityId: string,
  postId: string,
) {
  const row = await db
    .prepare("SELECT submission_id FROM media_submissions WHERE post_id=?")
    .bind(postId)
    .first<{ submission_id: string }>();
  const artwork = row && (await sealedArtwork(db, row.submission_id));
  if (!artwork) return undefined;
  const stored = await media.get(artworkKey(communityId, postId, artwork));
  if (!stored) return undefined;
  const bytes = new Uint8Array(await stored.arrayBuffer()),
    contentType = artworkType(bytes);
  return contentType && sha256(bytes) === artwork.sha256
    ? { bytes, contentType, digest: artwork.sha256 }
    : undefined;
}
