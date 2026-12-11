// Where a song's cover is kept, before and after its song is sealed.
//
// Until then it is a draft its owner may replace or take away. Sealing copies
// the draft to an address named by its hash and records that hash in the sealed
// job, in the same transaction that seals the song. No upload request writes
// that address, so one that arrives during or after sealing changes only the
// draft, which nothing shows.
import { sha256, type Hex } from "viem";
import { artworkType, MAX_ARTWORK_BYTES } from "./artwork-image.ts";
import { bytes32, insist } from "./common.ts";
import type { Submission } from "./submissions.ts";

export const draftArtworkKey = (communityId: string, postId: string) =>
  `song-artwork-draft/${communityId}/${postId}`;
const sealedArtworkKey = (communityId: string, postId: string, digest: Hex) =>
  `song-artwork/${communityId}/${postId}/${digest}`;

/** The cover an already sealed song was sealed with. */
export async function sealedArtwork(
  db: D1Database,
  submissionId: string,
): Promise<Hex | undefined> {
  const job = await db
    .prepare(
      "SELECT json_extract(authority_json,'$.artworkSha256') AS digest FROM publication_jobs WHERE submission_id=?",
    )
    .bind(submissionId)
    .first<{ digest: string | null }>();
  return job?.digest ? bytes32(job.digest) : undefined;
}

/** Fixes the cover a song is about to be sealed with. Sealing again gives the
 * cover it was sealed with, whatever has become of the draft. */
export async function fixArtwork(
  db: D1Database,
  media: R2Bucket,
  communityId: string,
  row: Pick<Submission, "submission_id" | "post_id" | "upload_state">,
): Promise<Hex | undefined> {
  if (row.upload_state === "sealed") return sealedArtwork(db, row.submission_id);
  const draft = await media.get(draftArtworkKey(communityId, row.post_id));
  if (!draft) return undefined;
  insist(draft.size <= MAX_ARTWORK_BYTES, "artwork_not_stored", 503);
  const bytes = new Uint8Array(await draft.arrayBuffer()),
    contentType = artworkType(bytes);
  insist(contentType, "artwork_not_stored", 503);
  const digest = sha256(bytes);
  insist(
    await media.put(sealedArtworkKey(communityId, row.post_id, digest), bytes, {
      httpMetadata: { contentType },
    }),
    "artwork_not_stored",
    503,
  );
  return digest;
}

/** The posts whose songs were sealed with a cover. */
export async function postsWithArtwork(
  db: D1Database,
): Promise<ReadonlySet<string>> {
  const rows = await db
    .prepare(
      "SELECT s.post_id FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id WHERE json_extract(j.authority_json,'$.artworkSha256') IS NOT NULL",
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
  const digest = row && (await sealedArtwork(db, row.submission_id));
  if (!digest) return undefined;
  const stored = await media.get(sealedArtworkKey(communityId, postId, digest));
  if (!stored) return undefined;
  const bytes = new Uint8Array(await stored.arrayBuffer()),
    contentType = artworkType(bytes);
  return contentType && sha256(bytes) === digest
    ? { bytes, contentType, digest }
    : undefined;
}
