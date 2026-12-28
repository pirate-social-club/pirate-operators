import {
  clearVideoTrim,
  deferVideoTrim,
  forgetVerifiedLocalVideo,
  PINNED_RETRY_MS,
  removeVideo,
  storageHolds,
  videoRemoved,
  videoTrimAt,
} from "./community-video-publication.ts";
import { forgetVerifiedR2Audio } from "./community-public.ts";
import type { CommunityMedia } from "./community-media.ts";
import {
  intactRendition,
  isRenditionFenceObject,
  MEDIA_LEASE_MS,
  renditionKeyForClaim,
  reservedRenditionKey,
  resolveReservedRendition,
  writingRendition,
} from "./community-media-jobs.ts";
import {
  discardReceiving,
  isSourceFenceObject,
  pendingSourceKey,
  settleSource,
} from "./community-media-reconciliation.ts";
import { publicIpfsCacheKey } from "./public-ipfs-cache.ts";
import { fetchPublicIpfs } from "../packages/community/ipfs.ts";
import { CommunityError } from "../packages/community/common.ts";
import { POST_ROOM_LOW } from "../packages/community-media/room.ts";
import {
  VIDEO_CONSENT,
  type MediaRecord,
  type VideoOperation,
} from "../packages/community-media/contracts.ts";
import {
  awaitsPosting,
  failedFileUntil,
  failedLimit,
  MAX_ATTEMPTS,
  MediaError,
  NO_LIMIT,
  outOfTime,
  PUBLIC_RETENTION_MS,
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

async function isRetainedFence(
  service: CommunityMedia,
  object: R2Object,
) {
  if (object.size !== 0) return false;
  if (isRenditionFenceObject(object) || isSourceFenceObject(object)) return true;
  if (object.customMetadata !== undefined) return false;
  const head = await service.ports.bucket.head(object.key);
  return isRenditionFenceObject(head) || isSourceFenceObject(head);
}

async function eraseLocalMedia(service: CommunityMedia, record: MediaRecord) {
  const reserved = pendingSourceKey(service, record) ?? reservedRenditionKey(service, record);
  const prefix = service.prefix(record.id);
  const known = new Set([record.sourceKey, record.renditionKey]
    .filter((key): key is string => !!key && key.startsWith(prefix)));
  let cursor: string | undefined;
  if (record.renditionKey)
    forgetVerifiedLocalVideo(service.ports.bucket, record.renditionKey);
  do {
    const page = await service.ports.bucket.list({
      prefix,
      cursor,
      include: ["customMetadata"],
    });
    // A write can arrive between verification and this list. Leave
    // it for the sweep that durably confirms it before erasing it.
    // Never delete a 0-byte source or rendition fence tombstone: dropping it
    // would re-open that claim's conditional PUT key to a stalled worker.
    const keys: string[] = [];
    for (const object of page.objects) {
      if (object.key === reserved || await isRetainedFence(service, object))
        continue;
      keys.push(object.key);
    }
    if (keys.length) {
      for (const key of keys) {
        known.delete(key);
        forgetVerifiedLocalVideo(service.ports.bucket, key);
      }
      await service.ports.bucket.delete(keys);
      for (const key of keys) forgetVerifiedLocalVideo(service.ports.bucket, key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  // A listing alone cannot discharge a known key.
  if (known.size) await service.ports.bucket.delete([...known]);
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
  clearVideoTrim(record.id);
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
    const source = await settleSource(service, record);
    const reserved = reservedRenditionKey(service, record);
    const allowFence = !!reserved &&
      !!record.claim &&
      !writingRendition(record.claim) &&
      (record.leaseUntil ?? 0) <= service.ports.now();
    const resolution = reserved
      ? await resolveReservedRendition(service, record, reserved, allowFence)
      : undefined;
    const confirmed = resolution === "intact";
    const fenced = resolution === "fenced";
    // Every sweep owns a fresh CAS revision, including overlapping sweeps
    // that both observe erasePending=true. Only its own revision may clear.
    record = await service.ports.repository.save(record, {
      erasePending: true,
      ...(source === "stored"
        ? { sourceKey: pendingSourceKey(service, record), claim: undefined, interruptedClaim: undefined }
        : {}),
      ...(source === "fenced" ? { claim: undefined } : {}),
      ...(confirmed ? { renditionKey: reserved, claim: undefined } : {}),
      ...(fenced ? { claim: undefined, interruptedClaim: undefined, rendition: undefined } : {}),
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
    if (pendingSourceKey(service, record)) return;
    if (reservedRenditionKey(service, record)) {
      if (record.sourceKey) await service.ports.repository.save(record, { sourceKey: undefined });
      return;
    }
    if (record.erasePending || record.sourceKey || record.renditionKey)
      await service.ports.repository.save(record, {
        erasePending: false,
        claim: undefined,
        interruptedClaim: undefined,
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
  for (const failed of await service.ports.repository.failedFiles()) {
    if (!failed.filesDropped && service.ports.now() < failedFileUntil(failed)) {
      // Recheck room after each deletion. No host reading means keep the file.
      if (!(service.ports.diskRoom ?? service.ports.room) || await hasRoomToKeep(service)) break;
    }
    // Keep the failure reason. Eviction proves nothing about publication.
    const dropped = failed.filesDropped
      ? failed
      : await saveRecovery(service, failed, { filesDropped: true });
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

/** Once the local copy is gone the pinned one is the only one. So the owner's
 * storage must say that it has the file, because a gateway can still answer for
 * one that is gone there, and then the file is read back and compared. The
 * storage is asked again after that, because it can be changed meanwhile, and the
 * copy is deleted at once. A sweep does this for one video. Both questions and
 * the reading share one limit, well inside the scheduler's 30 seconds. */
const TRIM_MS = 15_000;
const STORAGE_ASK_MS = 5_000;
const triedAt = (record: MediaRecord) => videoTrimAt(record.id);

/** Whether the disk still has room for uploads without trimming old copies.
 * When a host reports room, nothing leaves at 30 days while at least
 * POST_ROOM_LOW stays free; if reading room fails, stay cautious and keep it. */
async function hasRoomToKeep(service: CommunityMedia) {
  const probe = service.ports.diskRoom ?? service.ports.room;
  if (!probe) return false;
  try {
    const free = await probe();
    return free === undefined || free >= POST_ROOM_LOW;
  } catch {
    return true;
  }
}

/** Ends the wait after this time, also when the work does not heed its signal. A
 * signal alone is not enough: Node may discard one made of others before it fires. */
async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("video_trim_time_over");
      stop.abort(error);
      reject(error);
    }, Math.max(0, ms));
  });
  try {
    return await Promise.race([work(stop.signal), ended]);
  } finally {
    clearTimeout(timer);
  }
}

async function inStorage(service: CommunityMedia, record: MediaRecord, end: number) {
  const storage = await within(
    Math.min(STORAGE_ASK_MS, end - performance.now()),
    (signal) => storageHolds(service, record.videoPost!, signal),
  ).catch(() => "unavailable" as const);
  if (storage === "held") return true;
  console.warn(
    JSON.stringify({
      event: storage === "missing" ? "video_missing_in_storage" : "video_storage_unconfirmed",
      mediaId: record.id,
      uri: record.videoPost!.video.uri,
    }),
  );
  return false;
}
async function pinnedCopyReads(service: CommunityMedia, record: MediaRecord, end: number) {
  const { uri, sha256, byteLength } = record.videoPost!.video;
  try {
    const { transport } = service.ports.video!.reads;
    await within(end - performance.now(), (limit) =>
      fetchPublicIpfs(uri, sha256, byteLength, (request) => {
        const bounded = new Request(request, {
          signal: AbortSignal.any([request.signal, limit]),
        });
        return transport ? transport(bounded) : fetch(bounded);
      }));
    return true;
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "video_pinned_copy_unreadable",
        mediaId: record.id,
        uri,
        code: error instanceof CommunityError ? error.code : "unknown",
      }),
    );
    return false;
  }
}

/** Deletes the local copy of one of these videos. One that was tried goes behind
 * the others, so those that stay for good never keep another from its turn. */
async function trimOne(service: CommunityMedia, due: MediaRecord[]) {
  const [record] = due.sort((a, b) => triedAt(a) - triedAt(b));
  if (!record) return;
  deferVideoTrim(record.id, service.ports.now() + PINNED_RETRY_MS);
  const end = performance.now() + TRIM_MS;
  const local = !!(await service.ports.bucket.head(record.renditionKey!));
  // Also when the index lost the local file, confirm storage and read it back
  // before clearing the backup warning.
  if (!(await inStorage(service, record, end))) return;
  // A member may have withdrawn or changed the video while other rows or storage ran.
  const current = await service.ports.repository.get(record.id).catch(() => null);
  if (
    !current ||
    current.revision !== record.revision ||
    current.state !== "ready" ||
    current.renditionTrimmed ||
    current.renditionKey !== record.renditionKey
  ) {
    clearVideoTrim(record.id);
    return;
  }
  if (
    !(await pinnedCopyReads(service, record, end)) ||
    !(await inStorage(service, record, end))
  )
    return;
  if (local) {
    forgetVerifiedLocalVideo(service.ports.bucket, record.renditionKey!);
    try {
      await service.ports.bucket.delete(record.renditionKey!);
    } catch {
      // Like any other failed try: again in a day, behind the others.
      console.warn(
        JSON.stringify({
          event: "video_local_copy_not_deleted",
          mediaId: record.id,
          uri: record.videoPost!.video.uri,
        }),
      );
      return;
    }
    forgetVerifiedLocalVideo(service.ports.bucket, record.renditionKey!);
  } else {
    forgetVerifiedLocalVideo(service.ports.bucket, record.renditionKey!);
  }
  clearVideoTrim(record.id);
  // Until then its bytes count as stored.
  await service.ports.repository.noteTrimmed(record);
}

/** Waiting videos that one sweep sends on. The next sweep takes the next ones. */
const TURNS_AT_ONCE = 20;

export async function recoverCommunityMedia(
  service: CommunityMedia,
  after = "",
) {
  const records = await service.ports.repository.records(100, after);
  const wakes: string[] = [];
  const disposable = new Set<string>();
  const due: MediaRecord[] = [];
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
        // Expiry can erase the source before the first failed-file sweep.
        ...(record.state === "failed" && record.purpose === "public-feed" ? { filesDropped: true } : {}),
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
      // The publication and its immutable rendition facts outlive local
      // storage. Keep routine dependencies and never change their revisions.
      disposable.add(legacyVideoKey(record));
      if (
        record.danceIntent !== "new_choreography" &&
        !record.videoPost.routinePending &&
        record.readyAt !== undefined &&
        service.ports.now() - record.readyAt >= PUBLIC_RETENTION_MS &&
        !record.renditionTrimmed &&
        record.renditionKey?.startsWith(service.prefix(record.id)) &&
        triedAt(record) <= service.ports.now()
      )
        due.push(record);
    }
    if (record.state === "receiving" && (record.leaseUntil ?? 0) <= service.ports.now()) {
      try {
        await discardReceiving(service, record, "media_worker_interrupted");
      } catch (error) {
        if (!(error instanceof MediaError && error.status === 409 && error.code === "media_state_changed"))
          throw error;
      }
      continue;
    }
    if (record.state === "processing" && (record.leaseUntil ?? 0) <= service.ports.now()) {
      let clearRendition = false;
      let fencedClaim: string | undefined;
      if (record.publicationConsent || record.rendition || record.interruptedClaim) {
        if (record.claim && writingRendition(record.claim)) continue;
        // Fence the expired worker before deleting anything. Keep its claim
        // durable until deletion succeeds, even if this sweep stops too.
        if (record.claim) {
          const reserved = reservedRenditionKey(service, record);
          if (reserved) {
            const resolution = await resolveReservedRendition(service, record, reserved, true);
            if (resolution === "pending") continue;
            if (resolution === "fenced") {
              // The 0-byte conditional tombstone permanently blocks this claim's
              // one PUT. Never delete it; clear the claim and reserved facts.
              fencedClaim = record.claim;
              clearRendition = true;
            } else {
              const fenced = await saveRecovery(service, record, {
                renditionKey: reserved,
                interruptedClaim: record.claim,
                claim: undefined,
              });
              if (!fenced) continue;
              record = fenced;
            }
          } else {
            const fenced = await saveRecovery(service, record, {
              interruptedClaim: record.claim,
              claim: undefined,
            });
            if (!fenced) continue;
            record = fenced;
          }
        }
        if (record.interruptedClaim && record.interruptedClaim !== fencedClaim) {
          const key = renditionKeyForClaim(service, record.id, record.interruptedClaim);
          try {
            // This claim's output can already be charged while still processing.
            if (key !== record.sourceKey) await service.ports.bucket.delete(key);
            clearRendition = clearRendition || key === record.renditionKey;
            // The old delete may still be pending. Only a verified earlier
            // copy can be handed to a new claim.
            if (!clearRendition && record.renditionKey && record.renditionKey !== record.sourceKey &&
              !(await intactRendition(service, record))) {
              await service.ports.bucket.delete(record.renditionKey);
              clearRendition = true;
            }
          } catch {
            continue;
          }
        }
      }
      const returned = returnedTry(record, "media_worker_interrupted");
      const state = (returned.attempts ?? record.attempts) < MAX_ATTEMPTS ? "queued" : "failed";
      const saved = await saveRecovery(service, record, {
        ...returned,
        ...(clearRendition ? { renditionKey: undefined, rendition: undefined } : {}),
        ...(state === "failed" ? failedLimit(record, service.ports.now()) : {}),
        state,
        claim: undefined,
        interruptedClaim: undefined,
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
  // One key per row. A failed deletion remains eligible next sweep.
  if (disposable.size) {
    for (const key of disposable) forgetVerifiedR2Audio(service.ports.bucket, key);
    await service.ports.bucket.delete([...disposable]).catch(() => {});
    for (const key of disposable) forgetVerifiedR2Audio(service.ports.bucket, key);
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
  if (due.length && !(await hasRoomToKeep(service))) await trimOne(service, due);
  return records.length === 100 ? records.at(-1)!.id : null;
}
