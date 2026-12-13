import type { CommunityMedia } from "./community-media.ts";
import {
  digest,
  isRetryableMediaRenderError,
  MediaError,
  publicSongBinding,
  requireMedia,
  sha256,
} from "../packages/community-media/validation.ts";
import { reconcileMediaArtifact } from "./community-media-reconciliation.ts";

import {
  publishVideo,
  projectVideoRoutine,
} from "./community-video-publication.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";

async function publish(service: CommunityMedia, record: MediaRecord) {
  try {
    await publishVideo(service, record);
  } catch {
    // A durable publishing row is retried by the same scheduled sweep as
    // queued renders. Never re-render or replace a prepared transaction.
    const saved = await service.ports.repository.get(record.id);
    if (saved.state === "publishing" && !saved.error)
      await service.ports.repository
        .save(saved, { error: "media_publication_pending" })
        .catch(() => {});
  }
}

export const MEDIA_LEASE_MS = 120_000;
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
  const outputKey = `${service.prefix(id)}rendition/${claim}.mp4`;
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
          now < record.leaseUntil! && now < record.expiresAt,
          "media_processing_lease_expired",
          409,
        );
      }
    }
    requireMedia(service.ports.processor, "media_processor_unavailable", 503);
    requireMedia(record.sourceKey, "media_source_missing", 422);
    const source = await service.ports.bucket.get(record.sourceKey);
    requireMedia(source, "media_source_missing", 422);
    const input = new Uint8Array(await source.arrayBuffer());
    requireMedia(
      input.byteLength === record.sourceBytes &&
        (await sha256(input)) === record.recordingSha256,
      "media_recording_mismatch",
      422,
    );
    const output = await service.ports.processor.render(input, record, song);
    requireMedia(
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
    await service.ports.bucket.put(outputKey, output.bytes, {
      sha256: output.facts.sha256,
      onlyIf: { etagDoesNotMatch: "*" },
      httpMetadata: { contentType: "video/mp4" },
    });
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
    const readyRecord = await service.ports.repository.save(record, {
      state: record.publicationConsent ? "publishing" : "ready",
      renditionKey: outputKey,
      rendition: output.facts,
      readyAt: service.ports.now(),
      claim: undefined,
      leaseUntil: undefined,
    });
    if (readyRecord.state === "publishing")
      return await publish(service, readyRecord);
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
    );
    const code =
      error instanceof Error && /^media_[a-z_]+$/.test(error.message)
        ? error.message
        : "";
    if (reconciled.state === "queued" && isRetryableMediaRenderError(code)) {
      throw error instanceof MediaError ? error : new MediaError(code, 503);
    }
  }
}
