// A song's cover picture, kept and served by its community.
//
// The owner may add one while uploading a song. It is the community's own
// copy: it is not pinned, and the song's signed manifest makes no claim about
// it (`coverDisplayed` stays false). Only the owner-only release policies,
// which claim no automated review of anything, accept one.
import { sha256, type Hex } from "viem";
import {
  artworkType,
  MAX_ARTWORK_BYTES,
  type ArtworkType,
} from "./artwork-image.ts";
import { insist } from "./common.ts";
import {
  CATALOG_OWNER_POLICY_VERSION,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "./owner-policy.ts";
import { ownedSubmission } from "./submissions.ts";

const prefix = (communityId: string) => `song-artwork/${communityId}/`;
const key = (communityId: string, postId: string) =>
  prefix(communityId) + postId;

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
  insist(row.upload_state !== "sealed", "artwork_already_final", 409);
  return row;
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
) {
  const row = await openSubmission(db, accountId, submissionId);
  const bytes = await boundedArtwork(request);
  const contentType = artworkType(bytes);
  insist(contentType, "artwork_type_unsupported", 415);
  const digest = sha256(bytes);
  const saved = await media.put(key(communityId, row.post_id), bytes, {
    httpMetadata: { contentType },
    customMetadata: { sha256: digest },
  });
  insist(saved, "artwork_not_stored", 503);
  return { artwork: { sha256: digest, byteLength: bytes.length } };
}

export async function removeSongArtwork(
  db: D1Database,
  media: R2Bucket,
  communityId: Hex,
  accountId: string,
  submissionId: string,
) {
  const row = await openSubmission(db, accountId, submissionId);
  await media.delete(key(communityId, row.post_id));
  return { artwork: null };
}

export const songArtworkUrl = (postId: string) =>
  `/api/public/posts/${postId}/artwork`;

/** Which of the community's posts have a cover. */
export async function postsWithArtwork(
  media: Pick<R2Bucket, "list">,
  communityId: string,
): Promise<ReadonlySet<string>> {
  const posts = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: Awaited<ReturnType<typeof media.list>> = await media.list({
      prefix: prefix(communityId),
      cursor,
    });
    for (const object of page.objects)
      posts.add(object.key.slice(prefix(communityId).length));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return posts;
}

/** A published song's cover. Anything else, an unpublished song's cover
 * included, is not there. */
export async function publicSongArtwork(
  request: Request,
  db: D1Database,
  media: R2Bucket,
  communityId: string,
): Promise<Response | null> {
  const url = new URL(request.url),
    match = /^\/api\/public\/posts\/(0x[0-9a-f]{64})\/artwork$/.exec(
      url.pathname,
    );
  if (!match) return null;
  insist(
    (request.method === "GET" || request.method === "HEAD") && !url.search,
    "method_not_allowed",
    405,
  );
  const postId = match[1]!;
  const published = await db
    .prepare(
      "SELECT 1 FROM publication_jobs j JOIN media_submissions s ON s.submission_id=j.submission_id WHERE s.post_id=? AND j.phase='published'",
    )
    .bind(postId)
    .first();
  insist(published, "artwork_not_found", 404);
  const stored = await media.get(key(communityId, postId));
  insist(stored, "artwork_not_found", 404);
  const bytes = new Uint8Array(await stored.arrayBuffer());
  const contentType: ArtworkType | undefined = artworkType(bytes);
  insist(contentType, "artwork_not_found", 404);
  return new Response(request.method === "HEAD" ? null : bytes, {
    headers: {
      // A published song's cover never changes.
      "cache-control": "public, max-age=86400",
      "content-type": contentType,
      "content-length": String(bytes.length),
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      etag: stored.httpEtag,
    },
  });
}
