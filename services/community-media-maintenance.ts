import { sha256 as viemSha256 } from "viem";
import {
  forgetVerifiedLocalVideo,
  removeVideo,
  videoRemoved,
} from "./community-video-publication.ts";
import { forgetVerifiedR2Audio } from "./community-public.ts";
import type { CommunityMedia } from "./community-media.ts";
import { MEDIA_LEASE_MS } from "./community-media-jobs.ts";
import {
  clearMediaCacheRefusal,
  forgetMediaNotBefore,
  videoNotBeforeKey,
} from "./media-cache-state.ts";
import { publicIpfsCacheKey } from "./public-ipfs-cache.ts";
import { trimPublishedMediaCache } from "./published-media-cache.ts";
import { preparePin, readBoundedStream } from "../packages/community/ipfs.ts";
import {
  VIDEO_CONSENT,
  type MediaRecord,
  type VideoOperation,
} from "../packages/community-media/contracts.ts";
import {
  awaitsPosting,
  droppedReason,
  failedLimit,
  MAX_ATTEMPTS,
  MediaError,
  NO_LIMIT,
  outOfTime,
  returnedTry,
  terminal,
} from "../packages/community-media/validation.ts";

// Existing playback cache entries live outside the media prefix. Match
// publicIpfsCache's validated v1 key exactly. The cache is disposable even
// when multiple posts share a CID. Each still owns its rendition and pin.
function legacyVideoKey(record: MediaRecord) {
  const intent = record.videoPost!.video;
  return publicIpfsCacheKey(intent.uri, intent.sha256);
}

async function eraseLocalMedia(service: CommunityMedia, record: MediaRecord) {
  let cursor: string | undefined;
  if (record.renditionKey)
    forgetVerifiedLocalVideo(service.ports.bucket, record.renditionKey);
  do {
    const page = await service.ports.bucket.list({
      prefix: service.prefix(record.id),
      cursor,
    });
    if (page.objects.length) {
      const keys = page.objects.map((o) => o.key);
      for (const key of keys) forgetVerifiedLocalVideo(service.ports.bucket, key);
      await service.ports.bucket.delete(keys);
      for (const key of keys) forgetVerifiedLocalVideo(service.ports.bucket, key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  if (record.videoPost) {
    const { manifest } = record.videoPost;
    const legacy = legacyVideoKey(record);
    forgetVerifiedR2Audio(service.ports.bucket, legacy);
    await service.ports.bucket.delete([
      legacy,
      publicIpfsCacheKey(manifest.uri, manifest.sha256),
    ]);
    forgetVerifiedR2Audio(service.ports.bucket, legacy);
  }
  await clearMediaCacheRefusal(
    service.ports.repository.db,
    record.communityId,
    record.id,
  );
  await forgetMediaNotBefore(
    service.ports.repository.db,
    videoNotBeforeKey(record.communityId, record.id),
  );
}

export async function eraseCommunityMedia(
  service: CommunityMedia,
  record: MediaRecord,
) {
  if (!terminal(record)) return;
  try {
    // Re-establish accounting even after an earlier sweep succeeded. A worker
    // may have written a late object after that sweep; failed deletion must not
    // leave retained bytes outside the quota predicate.
    record = await service.ports.repository.get(record.id);
    if (!terminal(record)) return;
    // Every sweep owns a fresh CAS revision, including overlapping sweeps
    // that both observe erasePending=true. Only its own revision may clear.
    record = await service.ports.repository.save(record, {
      erasePending: true,
    });
    // A storage failure must not postpone hiding the post, or vice versa.
    // Both operations must settle before this revision can release capacity.
    const [local, publication] = await Promise.allSettled([
      eraseLocalMedia(service, record),
      removeVideo(service, record),
    ]);
    if (local.status === "rejected" || publication.status === "rejected")
      return;
    record = publication.value;
    if (record.erasePending || record.sourceKey || record.renditionKey)
      await service.ports.repository.save(record, {
        erasePending: false,
        sourceKey: undefined,
        renditionKey: undefined,
      });
  } catch {
    /* Tombstone stays inaccessible; scheduled recovery retries erasure. */
  }
}

/** A worker may write a late object after a removal, but not long after its
 * lease has ended. Until this long after this process first swept the finished
 * removal, every sweep looks for one; after that, one sweep an hour does. Each
 * look costs three synced disk writes per row, for ever. */
const LATE_OBJECT_MS = 5 * MEDIA_LEASE_MS;
const SETTLED_SWEEP_MS = 60 * 60_000;
const settledSweeps = new Map<string, { first: number; last: number }>();
function sweptEnough(service: CommunityMedia, record: MediaRecord) {
  const key = `${record.communityId}:${record.id}`,
    now = service.ports.now();
  if (record.erasePending || record.sourceKey || record.renditionKey || !videoRemoved(record)) {
    settledSweeps.delete(key);
    return false;
  }
  const seen = settledSweeps.get(key);
  // A clock that went back proves nothing.
  if (!seen || now < seen.last) {
    settledSweeps.set(key, { first: now, last: now });
    return false;
  }
  if (now - seen.first >= LATE_OBJECT_MS && now - seen.last < SETTLED_SWEEP_MS) return true;
  seen.last = now;
  return false;
}

/** Finishes removals of public clips and does nothing else: no clip is expired,
 * processed or published here. Each attempt keeps its own failure. */
export async function finishPublicRemovals(service: CommunityMedia) {
  for (const record of await service.ports.repository.unfinishedPublicRemovals(10))
    await service.erase(record);
}

// A concurrent writer owns the newer revision. Leave it for the next sweep.
async function saveRecovery(
  service: CommunityMedia,
  record: MediaRecord,
  changes: Partial<MediaRecord>,
) {
  try {
    return await service.ports.repository.save(record, changes);
  } catch (error) {
    if (
      error instanceof MediaError &&
      error.status === 409 &&
      error.code === "media_state_changed"
    )
      return null;
    throw error;
  }
}

/** Deletes the files of failed ones that are not kept for another try. Saved
 * first, so that a retry is refused before anything is gone, and what could not be
 * deleted is tried again by the next sweep. */
export async function dropFailedFiles(service: CommunityMedia) {
  for (const failed of await service.ports.repository.spareFailedFiles()) {
    const dropped = failed.filesDropped
      ? failed
      : await saveRecovery(service, failed, { filesDropped: true, error: droppedReason(failed) });
    if (!dropped) continue;
    try {
      await service.ports.bucket.delete(
        [dropped.sourceKey, dropped.renditionKey].filter((key) => key !== undefined),
      );
    } catch {
      continue;
    }
    await saveRecovery(service, dropped, { sourceKey: undefined, renditionKey: undefined });
  }
}

/** A video that may have been sent under an earlier configuration is ended by
 * its receipt (freeOutdatedNonce) and never by its deadline: it may be posted. */
async function awaitsOutdatedReceipt(service: CommunityMedia, record: MediaRecord) {
  const operation = record.videoPost?.operation as
    | (VideoOperation & { retryAt?: number | null })
    | undefined;
  if (
    record.state !== "publishing" ||
    !operation?.prepared_json ||
    operation.retryAt === null ||
    record.videoPost?.transactionHash
  )
    return false;
  const config = await service.ports.video?.currentConfiguration();
  return !!config && record.videoPost!.configurationRevision < config.configurationRevision;
}

/** Waiting videos that one sweep sends on. The next sweep takes the next ones. */
const TURNS_AT_ONCE = 20;

/** Deletes a legacy `public-ipfs/v1/` video copy directly ONLY when the clip's
 * own local rendition exists and holds the exact same verified bytes. Otherwise
 * leaves it intact so `trimPublishedMediaCache` governs it through the protected path. */
async function deleteDuplicateLegacyVideo(
  service: CommunityMedia,
  record: MediaRecord,
) {
  if (!record.videoPost || !record.renditionKey) return;
  const legacy = legacyVideoKey(record);
  const legacyHead = await service.ports.bucket.head(legacy).catch(() => null);
  if (!legacyHead) return;
  const intent = record.videoPost.video;
  if (legacyHead.size !== intent.byteLength) return;
  const renditionObj = await service.ports.bucket
    .get(record.renditionKey)
    .catch(() => null);
  if (!renditionObj) return;
  if (renditionObj.size !== intent.byteLength) {
    await renditionObj.body.cancel().catch(() => {});
    return;
  }
  let renditionBytes: Uint8Array;
  try {
    renditionBytes = await readBoundedStream(
      renditionObj.body,
      intent.byteLength,
    );
    if (
      renditionBytes.length !== intent.byteLength ||
      viemSha256(renditionBytes) !== intent.sha256
    ) {
      return;
    }
    const computed = await preparePin(renditionBytes, "video/mp4");
    if (computed.uri !== intent.uri) return;
  } catch {
    return;
  }
  const legacyObj = await service.ports.bucket.get(legacy).catch(() => null);
  if (!legacyObj) return;
  if (legacyObj.size !== intent.byteLength) {
    await legacyObj.body.cancel().catch(() => {});
    return;
  }
  let legacyBytes: Uint8Array;
  try {
    legacyBytes = await readBoundedStream(legacyObj.body, intent.byteLength);
  } catch {
    return;
  }
  if (legacyBytes.length !== renditionBytes.length) return;
  for (let i = 0; i < legacyBytes.length; i++) {
    if (legacyBytes[i] !== renditionBytes[i]) return;
  }
  forgetVerifiedR2Audio(service.ports.bucket, legacy);
  await service.ports.bucket.delete(legacy).catch(() => {});
  forgetVerifiedR2Audio(service.ports.bucket, legacy);
}

export async function recoverCommunityMedia(
  service: CommunityMedia,
  after = "",
) {
  const records = await service.ports.repository.records(100, after);
  const wakes: string[] = [];
  const legacyChecks: MediaRecord[] = [];
  for (let record of records) {
    // Nobody but freeOutdatedNonce may touch it, so it is not woken either.
    if (await awaitsOutdatedReceipt(service, record)) continue;
    if (
      !terminal(record) &&
      (outOfTime(record, service.ports.now()) ||
        (["uploading", "receiving"].includes(record.state) &&
          service.ports.now() >= record.uploadExpiresAt))
    ) {
      const saved = await saveRecovery(service, record, {
        state: "expired",
        erasePending: true,
      });
      if (!saved) continue;
      record = saved;
    }
    if (terminal(record)) {
      if (!sweptEnough(service, record)) await service.erase(record);
      continue;
    }
    // An earlier release stored a limit here, and would still act on it.
    if (record.state === "publishing" && awaitsPosting(record) && record.expiresAt !== NO_LIMIT) {
      const saved = await saveRecovery(service, record, { expiresAt: NO_LIMIT });
      if (!saved) continue;
      record = saved;
    }
    if (
      record.state === "ready" &&
      record.purpose === "public-feed" &&
      record.publicationConsent === VIDEO_CONSENT &&
      record.videoPost?.transactionHash
    ) {
      // Only remove a legacy duplicate when the clip's own local rendition is
      // present with identical verified bytes; otherwise the protected cache
      // sweep below handles it.
      legacyChecks.push(record);
    }
    if (
      ["receiving", "processing"].includes(record.state) &&
      (record.leaseUntil ?? 0) <= service.ports.now()
    ) {
      const returned =
        record.state === "processing"
          ? returnedTry(record, "media_worker_interrupted")
          : {};
      const state =
        record.state === "receiving"
          ? "uploading"
          : (returned.attempts ?? record.attempts) < MAX_ATTEMPTS
            ? "queued"
            : "failed";
      const saved = await saveRecovery(service, record, {
        ...returned,
        ...(state === "failed" ? failedLimit(record, service.ports.now()) : {}),
        state,
        claim: undefined,
        leaseUntil: undefined,
        error: "media_worker_interrupted",
      });
      if (!saved) continue;
      record = saved;
    }
    // Until its turn comes there is nothing to do for a video that waits.
    if (record.state === "publishing" && record.waitingSince !== undefined) continue;
    if (
      record.state === "queued" ||
      record.state === "publishing" ||
      (record.state === "ready" && record.videoPost?.routinePending)
    )
      wakes.push(record.id);
  }
  // Asked for by their turn and not by this page of rows, so a free place is
  // used at once, however many videos there are.
  wakes.push(...await service.ports.repository.storageTurns(
    service.ports.now(), TURNS_AT_ONCE, await service.places()));
  await dropFailedFiles(service);
  for (const record of legacyChecks) {
    await deleteDuplicateLegacyVideo(service, record);
  }
  // Retention is independent of the transport. Queued rows are already the
  // durable wake intent, so failure leaves them eligible on the next sweep.
  for (const id of wakes) {
    try {
      await service.ports.enqueue(id);
    } catch {
      // Keep the row queued and finish the cursor page.
    }
  }
  // Last, because it can take long and nothing else may wait for it.
  if (service.ports.video) {
    const video = service.ports.video;
    await trimPublishedMediaCache({
      db: service.ports.repository.db,
      bucket: service.ports.bucket,
      communityId: service.communityId,
      now: service.ports.now,
      posting: () => video.posting(),
      pin: (request) => video.pin(request),
      transport: video.reads.transport,
      repository: service.ports.repository,
      mediaPrefix: (id) => service.prefix(id),
      diskRoom: service.ports.diskRoom,
      cacheLimitBytes: service.ports.cacheLimitBytes,
      dailyTrimProbeBytes: service.ports.dailyTrimProbeBytes,
      trimClock: service.ports.trimClock,
      randomOffset: service.ports.randomOffset,
    });
  }
  return records.length === 100 ? records.at(-1)!.id : null;
}
