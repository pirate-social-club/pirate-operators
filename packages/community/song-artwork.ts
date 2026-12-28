// A song's cover picture, kept by its community.
//
// The owner may add one while uploading a song. It is the community's own
// copy: it is not pinned, and the song's signed manifest makes no claim about
// it (`coverDisplayed` stays false). Only the owner-only release policies,
// which claim no automated review of anything, accept one.
import { sha256, type Hex } from "viem";
import { artworkType, MAX_ARTWORK_BYTES } from "./artwork-image.ts";
import { isMemberAction } from "./accounts.ts";
import { insist } from "./common.ts";
import {
  CATALOG_OWNER_POLICY_VERSION,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "./owner-policy.ts";
import {
  artworkKey, chooseArtwork, cleanupLeasePrefix, editableSongDraft, type StoredArtwork,
} from "./song-artwork-version.ts";
import { ownedSubmission } from "./submissions.ts";

/** The submission, while its owner may still change its cover. */
async function openSubmission(
  db: D1Database,
  accountId: string,
  submissionId: string,
) {
  const row = await ownedSubmission(db, submissionId, accountId);
  const { acceptedPolicy } = JSON.parse(row.metadata_json) as {
    acceptedPolicy?: string;
  };
  insist(
    acceptedPolicy === CATALOG_OWNER_POLICY_VERSION ||
      acceptedPolicy === UNREGISTERED_OWNER_POLICY_VERSION,
    "artwork_not_supported",
    409,
  );
  insist(
    row.upload_state !== "sealed" && !row.upload_lease?.startsWith(cleanupLeasePrefix),
    "artwork_already_final",
    409,
  );
  return row;
}

/** Deletes a cover nothing names any more. One left behind is never shown. */
async function forget(
  media: R2Bucket,
  communityId: Hex,
  postId: string,
  artwork: StoredArtwork | undefined,
) {
  if (artwork)
    await media.delete(artworkKey(communityId, postId, artwork)).catch(() => {});
}

async function boundedArtwork(request: Request) {
  const reader = request.body?.getReader();
  insist(reader, "artwork_required");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.length;
      if (length > MAX_ARTWORK_BYTES) {
        await reader.cancel();
        insist(false, "artwork_too_large", 413);
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Keeps the cover, replacing an earlier one. Sending it again is harmless. */
export async function saveSongArtwork(
  db: D1Database,
  media: R2Bucket,
  communityId: Hex,
  accountId: string,
  submissionId: string,
  request: Request,
  expected: string | null = null,
) {
  const row = await openSubmission(db, accountId, submissionId);
  const bytes = await boundedArtwork(request);
  const contentType = artworkType(bytes);
  insist(contentType, "artwork_type_unsupported", 415);
  const digest = sha256(bytes);
  if (expected !== null || isMemberAction(request)) {
    const { draftArtwork, draftChoices } = JSON.parse(row.metadata_json);
    if (expected !== null)
      insist((draftChoices?.revision ?? "initial") === expected, "song_choices_changed", 409);
    // A lost reply may leave the same cover already selected.
    if (draftArtwork?.sha256 === digest &&
        (await media.head(artworkKey(communityId, row.post_id, draftArtwork)))?.size === bytes.length) {
      // The bucket read may have raced cleanup, a seal or another choice.
      // Confirm the exact version and revision without advancing either.
      const current = await db.withSession("first-primary").prepare(
        `SELECT 1 FROM media_submissions WHERE ${editableSongDraft} AND metadata_json=?`,
      ).bind(submissionId, accountId, row.metadata_json).first();
      insist(current, expected === null ? "artwork_already_final" : "song_choices_changed", 409);
      return { ...(expected !== null ? { revision: expected } : {}), artwork: { sha256: digest, byteLength: bytes.length } };
    }
  }
  const artwork = { sha256: digest, version: crypto.randomUUID() };
  const key = artworkKey(communityId, row.post_id, artwork);
  // Keep the exact version discoverable even if this put loses its reply.
  const saved = await media.put(key, bytes, {
    httpMetadata: { contentType }, customMetadata: { draftcover: key },
  });
  insist(saved, "artwork_not_stored", 503);
  const choice = await chooseArtwork(db, accountId, submissionId, artwork, expected);
  // A sweep may already have listed this prefix. Remove only our fresh key
  // on a definite refusal, even if the submission has since disappeared.
  if (!choice.accepted) await media.delete(key);
  insist(choice.accepted, expected === null ? "artwork_already_final" : "song_choices_changed", 409);
  await forget(media, communityId, row.post_id, choice.replaced);
  return { ...(expected !== null ? { revision: choice.revision } : {}), artwork: { sha256: artwork.sha256, byteLength: bytes.length } };
}

export async function removeSongArtwork(
  db: D1Database,
  media: R2Bucket,
  communityId: Hex,
  accountId: string,
  submissionId: string,
  expected: string | null = null,
) {
  const row = await openSubmission(db, accountId, submissionId);
  const choice = await chooseArtwork(db, accountId, submissionId, null, expected);
  insist(choice.accepted, expected === null ? "artwork_already_final" : "song_choices_changed", 409);
  await forget(media, communityId, row.post_id, choice.replaced);
  return { ...(expected !== null ? { revision: choice.revision } : {}), artwork: null };
}

export const songArtworkUrl = (postId: string) =>
  `/api/public/posts/${postId}/artwork`;
