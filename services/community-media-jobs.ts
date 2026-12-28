import type { CommunityMedia } from "./community-media.ts";
import {
  digest,
  isRetryableMediaRenderError,
  mayBeVideo,
  MediaError,
  NO_LIMIT,
  outOfTime,
  publicSongBinding,
  requireMedia,
  sha256,
} from "../packages/community-media/validation.ts";
import { reconcileMediaArtifact } from "./community-media-reconciliation.ts";

import {
  endUnpostable,
  publishVideo,
  projectVideoRoutine,
  videoAwaitsReceipt,
} from "./community-video-publication.ts";
import { reportPostTiming, StageTimes, timingCode } from "./post-timing.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";

// A sent transaction counts one block behind the head, so the look right after
// the broadcast nearly always comes too early. Ask for these further looks, then
// leave the video to the minute sweep.
const RECEIPT_WAKE_SECONDS = [2, 3, 5, 10] as const;
// The same for a pin that was requested but is not confirmed yet. Asking again
// only reconciles the add that was already made.
const PIN_WAKE_SECONDS = [2, 3, 5, 10] as const;

/** Why the community cannot pay for a post now. Kept on the video, as on a song,
 * so that the owner's page can count what waits for it. */
const UNPAID: ReadonlySet<string | undefined> = new Set([
  "publication_publisher_balance_low",
  "publication_fee_exceeds_cap",
]);

/** Save the request before sending it, so the count holds across restarts and
 * concurrent deliveries. Returns the delay, or null when the sweep decides. */
async function pendingPublication(
  service: CommunityMedia,
  saved: MediaRecord,
  code: string,
) {
  const { repository } = service.ports;
  if (saved.state !== "publishing") return null;
  // What cannot be settled now stays as it is, and the next sweep tries again.
  if (await endUnpostable(service, saved, code).catch(() => false)) return null;
  saved = await repository.get(saved.id);
  if (saved.state !== "publishing") return null;
  // One that waits for its turn is woken by the sweep when that comes.
  const pinning = code === "video_pin_pending" && !saved.videoPost?.operation &&
    saved.waitingSince === undefined;
  const wakes = (pinning ? saved.pinWakes : saved.receiptWakes) ?? 0;
  const delay = (pinning ? PIN_WAKE_SECONDS : RECEIPT_WAKE_SECONDS)[wakes];
  // Otherwise only a transaction that was sent and is still inside its resend
  // deadline: looking again then observes it and cannot send anything.
  const look =
    delay !== undefined &&
    (pinning || videoAwaitsReceipt(saved, service.ports.now() + delay * 1000));
  // A durable publishing row is retried by the same scheduled sweep as queued
  // renders. Never re-render or replace a prepared transaction.
  const reason = UNPAID.has(code)
    ? code
    : saved.error && !UNPAID.has(saved.error)
      ? saved.error
      : "media_publication_pending";
  if (!look && saved.error === reason) return null;
  try {
    await repository.save(saved, {
      error: reason,
      ...(look ? { [pinning ? "pinWakes" : "receiptWakes"]: wakes + 1 } : {}),
    });
    if (!look) return null;
    await service.ports.enqueue(saved.id, delay);
    return delay;
  } catch {
    return null; // Another delivery moved it on, or the sweep will.
  }
}

async function publish(
  service: CommunityMedia,
  record: MediaRecord,
  times = new StageTimes(),
) {
  const { repository, postTiming } = service.ports;
  const now = () => service.ports.now();
  const waitedMs =
    record.readyAt === undefined ? null : Math.max(0, now() - record.readyAt);
  let code: string | null = null;
  let nextWakeSeconds: number | null = null;
  try {
    await publishVideo(service, record, times);
  } catch (error) {
    code = timingCode(error);
    nextWakeSeconds = await pendingPublication(
      service,
      await repository.get(record.id),
      code,
    );
  }
  const after = await repository.get(record.id).catch(() => record);
  reportPostTiming(postTiming, () => ({
    event: "community_post_timing",
    kind: "video",
    id: record.id,
    step: "publishing",
    outcome: after.state,
    code,
    revision: after.revision,
    sincePostMs:
      record.sealedAt === undefined ? null : Math.max(0, now() - record.sealedAt),
    waitedMs,
    elapsedMs: times.elapsed(),
    stages: times.stages,
    nextWakeSeconds,
  }));
}

export const MEDIA_LEASE_MS = 120_000;
export const renditionKeyForClaim = (service: CommunityMedia, id: string, claim: string) =>
  `${service.prefix(id)}rendition/${claim}.mp4`;

// Queue delivery and the sweep can overlap on this host. Never finish
// cleaning a claim while its write is still in flight.
const writing = new Set<string>();
export const writingRendition = (claim: string) => writing.has(claim);

// A conversion has facts but no confirmed key while its one
// conditional PUT is outstanding. Withdrawal preserves the same claim.
export function reservedRenditionKey(service: CommunityMedia, record: MediaRecord) {
  if (record.claim && record.rendition && !record.renditionKey &&
      (record.state === "processing" || record.erasePending))
    return renditionKeyForClaim(service, record.id, record.claim);
}

export async function intactRendition(service: CommunityMedia, record: MediaRecord, key = record.renditionKey) {
  if (!key || !record.rendition) return false;
  const copy = await service.ports.bucket.get(key);
  const bytes = copy?.size === record.rendition.bytes
    ? new Uint8Array(await copy.arrayBuffer()) : undefined;
  return bytes?.byteLength === record.rendition.bytes && await sha256(bytes) === record.rendition.sha256;
}

export const RENDITION_FENCE_METADATA_KEY = "renditionFence";

export function isRenditionFenceObject(
  object: Pick<R2Object, "size" | "customMetadata"> | null | undefined,
  claim?: string,
): boolean {
  if (!object || object.size !== 0) return false;
  const fencedClaim = object.customMetadata?.[RENDITION_FENCE_METADATA_KEY];
  return (
    typeof fencedClaim === "string" &&
    (claim === undefined ? fencedClaim.length > 0 : fencedClaim === claim)
  );
}

export type ReservedRenditionResolution = "intact" | "fenced" | "pending";

async function inspectReservedRendition(
  service: CommunityMedia,
  record: MediaRecord,
  key: string,
): Promise<"intact" | "fenced" | "absent" | "unknown"> {
  if (!record.claim || !record.rendition || record.rendition.bytes <= 0) return "unknown";
  const copy = await service.ports.bucket.get(key);
  if (!copy) return "absent";
  if (isRenditionFenceObject(copy, record.claim)) {
    if (typeof copy.body?.cancel === "function") await copy.body.cancel().catch(() => {});
    return "fenced";
  }
  if (copy.size !== record.rendition.bytes) {
    if (typeof copy.body?.cancel === "function") await copy.body.cancel().catch(() => {});
    return "unknown";
  }
  const bytes = new Uint8Array(await copy.arrayBuffer());
  return bytes.byteLength === record.rendition.bytes &&
    (await sha256(bytes)) === record.rendition.sha256
    ? "intact"
    : "unknown";
}

// Resolve a reserved rendition key after its worker may have stopped before
// or during the one conditional PUT. When allowed, atomically place a 0-byte
// conditional tombstone at the exact key so a late worker PUT cannot land.
export async function resolveReservedRendition(
  service: CommunityMedia,
  record: MediaRecord,
  key: string,
  allowFence: boolean,
): Promise<ReservedRenditionResolution> {
  if (!record.claim || !record.rendition || record.rendition.bytes <= 0) return "pending";
  try {
    const initial = await inspectReservedRendition(service, record, key);
    if (initial === "intact" || initial === "fenced") return initial;
    if (initial !== "absent" || !allowFence) return "pending";
    if (typeof service.ports.bucket.put !== "function") return "pending";
    const created = await service.ports.bucket.put(key, new Uint8Array(0), {
      onlyIf: { etagDoesNotMatch: "*" },
      customMetadata: { [RENDITION_FENCE_METADATA_KEY]: record.claim },
    });
    if (isRenditionFenceObject(created, record.claim)) return "fenced";
    const after = await inspectReservedRendition(service, record, key);
    return after === "intact" || after === "fenced" ? after : "pending";
  } catch {
    return "pending";
  }
}

export async function processCommunityMedia(
  service: CommunityMedia,
  id: string,
) {
  let record = await service.ports.repository.get(id);
  if (record.state === "publishing") return publish(service, record);
  if (record.state === "ready" && record.videoPost?.routinePending)
    return projectVideoRoutine(service, record);
  if (record.state !== "queued") return;
  const claim = crypto.randomUUID();
  try {
    record = await service.ports.repository.save(record, {
      state: "processing",
      claim,
      leaseUntil: service.ports.now() + MEDIA_LEASE_MS,
      attempts: record.attempts + 1,
      error: undefined,
    });
  } catch {
    return;
  } // Another consumer owns this generation.
  const outputKey = renditionKeyForClaim(service, id, claim);
  const times = new StageTimes();
  let input: Uint8Array | undefined;
  let written: MediaRecord["rendition"];
  try {
    const song = await service.usable(record);
    if (record.purpose === "public-feed") {
      requireMedia(
        (await service.capability({ accountId: record.accountId }, song))
          .allowed,
        "media_public_posting_not_permitted",
        403,
      );
    }
    // A queued upload can predate publication locators. Use the current
    // verified song before this attempt reaches the renderer. The revision
    // check protects the claim if the job was reclaimed or withdrawn.
    if (!record.publicSong) {
      const binding = publicSongBinding(record, song);
      if (binding.publicSong) {
        requireMedia(
          service.ports.now() < record.leaseUntil!,
          "media_processing_lease_expired",
          409,
        );
        try {
          record = await service.ports.repository.save(record, binding);
        } catch (error) {
          // D1 can commit and lose the reply. MediaRepository stores the
          // exact JSON body. Only resume our own complete next revision.
          const current = await service.ports.repository.get(id);
          const expected = {
            ...record,
            ...binding,
            revision: record.revision + 1,
          };
          if (JSON.stringify(current) !== JSON.stringify(expected)) throw error;
          record = current;
        }
        const now = service.ports.now();
        requireMedia(
          now < record.leaseUntil! && !outOfTime(record, now),
          "media_processing_lease_expired",
          409,
        );
      }
    }
    requireMedia(record.sourceKey, "media_source_missing", 422);
    const source = await service.ports.bucket.get(record.sourceKey);
    requireMedia(source, "media_source_missing", 422);
    const recording = (input = new Uint8Array(await source.arrayBuffer()));
    // It was right when it was stored, so what the author sent is lost here.
    requireMedia(
      recording.byteLength === record.sourceBytes &&
        (await sha256(recording)) === record.recordingSha256,
      "media_source_missing",
      422,
    );
    // A block can leave a committed conversion behind. Verify the bytes
    // before giving up the processing lease and entering publication.
    if (record.publicationConsent && await intactRendition(service, record)) {
      requireMedia(service.ports.now() < record.leaseUntil!, "media_processing_lease_expired", 409);
      const resumed = await service.ports.repository.save(record, {
        state: "publishing",
        expiresAt: NO_LIMIT,
        claim: undefined,
        leaseUntil: undefined,
      });
      return await publish(service, resumed, times);
    }
    requireMedia(service.ports.processor, "media_processor_unavailable", 503);
    const { processor } = service.ports;
    const rendering = record;
    const output = await times.measure("render", () =>
      processor.render(recording, rendering, song));
    requireMedia(
      output.bytes.byteLength > 0 &&
        output.bytes.byteLength <= 32 * 1024 * 1024 &&
        output.bytes.byteLength === output.facts.bytes &&
        (await sha256(output.bytes)) === digest(output.facts.sha256),
      "media_rendition_mismatch",
      422,
    );
    requireMedia(
      output.facts.videoCodec === "h264" &&
        output.facts.audioCodec === "aac" &&
        Math.abs(output.facts.durationMs - record.durationSamples / 48) <= 100,
      "media_rendition_invalid",
      422,
    );
    if (record.publicationConsent && record.videoPost) {
      // A stored intent still names the original bytes. Never replace a
      // signed post or change the bytes of a pin that may have started.
      requireMedia(
        !record.videoPost.operation && !record.videoPost.transactionHash &&
          record.videoPost.video.sha256 === "0x" + output.facts.sha256,
        "media_rendition_mismatch",
        422,
      );
    }
    const replacing = record.publicationConsent && (record.renditionKey !== undefined || record.readyAt !== undefined);
    requireMedia(service.ports.now() < record.leaseUntil!, "media_processing_lease_expired", 409);
    if (record.renditionKey && record.renditionKey !== record.sourceKey)
      await service.ports.bucket.delete(record.renditionKey);
    // Withdrawal during render or the old delete must fence this PUT.
    // Once reserved, the claim owns these exact bytes even after expiry.
    record = await service.ports.repository.save(record, {
      renditionKey: undefined,
      rendition: output.facts,
    });
    // Leave an expired post-reservation claim to recovery instead of deleting
    // a key that a concurrent sweeper may already have fenced with a tombstone.
    if (service.ports.now() >= record.leaseUntil!) return;
    writing.add(claim);
    try {
      const stored = await service.ports.bucket.put(outputKey, output.bytes, {
        sha256: output.facts.sha256,
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "video/mp4" },
      });
      if (!stored) return;
    } catch {
      // A lost reply may hide a committed write. No second PUT. An absent
      // or unreadable result leaves the claim reserved for recovery.
      if (!(await intactRendition(service, record, outputKey).catch(() => false))) return;
    } finally {
      writing.delete(claim);
    }
    written = output.facts;
    if (replacing) {
      record = await service.ports.repository.save(record, { renditionKey: outputKey });
    }
    await service.usable(record);
    if (record.purpose === "public-feed") {
      requireMedia(
        (await service.capability({ accountId: record.accountId }, song))
          .allowed,
        "media_public_posting_not_permitted",
        403,
      );
    }
    requireMedia(
      service.ports.now() < record.leaseUntil!,
      "media_processing_lease_expired",
      409,
    );
    const convertedAt = service.ports.now();
    const readyRecord = await service.ports.repository.save(record, {
      state: record.publicationConsent ? "publishing" : "ready",
      expiresAt: record.publicationConsent ? NO_LIMIT : record.expiresAt,
      renditionKey: outputKey,
      rendition: output.facts,
      readyAt: convertedAt,
      ...(record.publicationConsent ? { savingStartedAt: convertedAt } : {}),
      claim: undefined,
      leaseUntil: undefined,
    });
    if (readyRecord.state === "publishing")
      return await publish(service, readyRecord, times);
    if (
      readyRecord.purpose === "public-feed" &&
      readyRecord.danceIntent === "new_choreography"
    ) {
      requireMedia(
        service.ports.onRoutineReady,
        "dance_routine_projection_unavailable",
        503,
      );
      await service.ports.onRoutineReady(readyRecord);
    }
  } catch (error) {
    const reconciled = await reconcileMediaArtifact(
      service,
      record,
      outputKey,
      "rendition",
      error,
      written,
    );
    const code =
      error instanceof Error && /^media_[a-z_]+$/.test(error.message)
        ? error.message
        : "";
    if (reconciled.state === "queued" && isRetryableMediaRenderError(code)) {
      throw error instanceof MediaError ? error : new MediaError(code, 503);
    }
    if (reconciled.state === "failed") {
      // The sweep does the same, should this stop in the middle.
      if (code === "media_video_invalid" && input && !mayBeVideo(input))
        await service.ports.repository.save(reconciled, { filesDropped: true }).catch(() => {});
      await service.dropFailedFiles().catch(() => {});
    }
  }
}
