import type { CommunityMedia } from "./community-media.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import {
  failedLimit,
  isRetryableMediaRenderError,
  MAX_ATTEMPTS,
  requireMedia,
  returnedTry,
  sha256,
  terminal,
} from "../packages/community-media/validation.ts";

// The source PUT uses this one claim until sealing. A terminal transition
// preserves it, even when the object is still invisible.
export function pendingSourceKey(service: CommunityMedia, record: MediaRecord) {
  const claim = record.claim ?? record.interruptedClaim;
  if (claim && record.sealedAt === undefined && !record.sourceKey && !record.rendition)
    return `${service.prefix(record.id)}source/${claim}`;
}

export async function confirmedSourceKey(service: CommunityMedia, record: MediaRecord) {
  const key = pendingSourceKey(service, record);
  if (!key || record.interruptedClaim) return key;
  try {
    const copy = await service.ports.bucket.get(key);
    if (copy?.size !== record.sourceBytes) return;
    const bytes = new Uint8Array(await copy.arrayBuffer());
    if (bytes.length === record.sourceBytes && await sha256(bytes) === record.recordingSha256)
      return key;
  } catch {
    // An unreadable write may still arrive. The claim stays reserved.
  }
}

// First fence the seal. A stop after deletion must be distinguishable from
// a PUT that has not arrived yet. Neither phase allows a second upload.
export async function discardReceiving(service: CommunityMedia, record: MediaRecord, error = record.error) {
  const { repository, bucket } = service.ports;
  const key = await confirmedSourceKey(service, record);
  if (!key) return record;
  if (record.claim) {
    record = await repository.save(record, {
      interruptedClaim: record.claim,
      claim: undefined,
      leaseUntil: undefined,
    });
  }
  try {
    await bucket.delete(key);
  } catch {
    return record;
  }
  return repository.save(record, { state: "uploading", interruptedClaim: undefined, error });
}

/** A rejected response is not a rollback. First recover committed state, or
 * fence the old CAS before cleanup. Unreadable/unchanged state preserves bytes.
 */
export async function reconcileMediaArtifact(
  service: CommunityMedia,
  lease: MediaRecord,
  key: string,
  kind: "source" | "rendition",
  error: unknown,
  written?: MediaRecord["rendition"],
): Promise<MediaRecord> {
  const repository = service.ports.repository;
  let current = await repository.get(lease.id); // An unavailable read must throw.
  if (kind === "source") {
    if (current.state === "receiving" && current.claim === lease.claim) {
      try {
        return await discardReceiving(service, current);
      } catch {
        // A concurrent seal or a lost cleanup response can own the key.
        current = await repository.get(lease.id);
      }
    }
    if (terminal(current)) await service.erase(current);
    return current;
  }
  if (current.state === "processing" && current.claim === lease.claim) {
    // Unknown PUTs stay with their claim in the worker. Without a written
    // copy here the worker failed before dispatch.
    const missing = !written &&
      (current.renditionKey ? !(await service.ports.bucket.head(current.renditionKey)) : current.rendition);
    const code =
      error instanceof Error && /^media_[a-z_]+$/.test(error.message)
        ? error.message
        : "media_processing_failed";
    const returned = returnedTry(current, code);
    const retryable =
      isRetryableMediaRenderError(code) &&
      (returned.attempts ?? current.attempts) < MAX_ATTEMPTS;
    const nextState = retryable ? "queued" : "failed";
    try {
      current = await repository.save(current, {
        state: nextState,
        // A delete can succeed even if its reply or the next write fails.
        ...(missing ? { renditionKey: undefined, rendition: undefined } : {}),
        ...(written ? { renditionKey: key, rendition: written } : {}),
        claim: undefined,
        leaseUntil: undefined,
        ...returned,
        ...(nextState === "failed" ? failedLimit(current, service.ports.now()) : {}),
        error: retryable ? undefined : code,
      });
    } catch {
      // Includes a lost response to the fencing write itself. Never assume it
      // lost the race with an in-flight queued/ready commit.
      current = await repository.get(lease.id);
    }
  }
  if (current.renditionKey === key && !terminal(current)) return current;
  requireMedia(
    current.revision > lease.revision,
    "media_commit_outcome_unknown",
    503,
  );
  if (terminal(current)) {
    // A reservation save may have lost its reply just before withdrawal.
    // Only the worker that never dispatched can give back this claim.
    if (!written && lease.claim && current.claim === lease.claim && current.rendition && !current.renditionKey)
      current = await repository.save(current, { claim: undefined, rendition: undefined });
    await service.erase(current);
  } else {
    // A newer canonical revision disarms the old conditional commit. Only now
    // is an unreferenced artifact known not to be committed or still pending.
    await service.ports.bucket.delete(key);
  }
  return current;
}
