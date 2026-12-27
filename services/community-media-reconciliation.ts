import type { CommunityMedia } from "./community-media.ts";
import type { MediaRecord } from "../packages/community-media/contracts.ts";
import {
  failedLimit,
  isRetryableMediaRenderError,
  MAX_ATTEMPTS,
  requireMedia,
  returnedTry,
  terminal,
} from "../packages/community-media/validation.ts";

/** A rejected response is not a rollback. First recover committed state, or
 * fence the old CAS before cleanup. Unreadable/unchanged state preserves bytes.
 */
export async function reconcileMediaArtifact(
  service: CommunityMedia,
  lease: MediaRecord,
  key: string,
  kind: "source" | "rendition",
  error: unknown,
  replacement?: MediaRecord["rendition"],
): Promise<MediaRecord> {
  const repository = service.ports.repository;
  let current = await repository.get(lease.id); // An unavailable read must throw.
  const referenced = () =>
    kind === "source"
      ? current.sourceKey === key
      : current.renditionKey === key;
  // An acknowledged replacement can already be charged to this processing
  // claim. It still needs the ordinary failure and claim release below.
  if (!replacement && referenced() && !terminal(current)) return current;
  const expectedState = kind === "source" ? "receiving" : "processing";
  if (current.state === expectedState && current.claim === lease.claim) {
    // Unknown replacement PUTs stay with their claim in the worker. A
    // reservation reaching this path without a copy failed before dispatch
    // (for example the reservation save itself lost its response).
    const missing = kind === "rendition" && current.publicationConsent && !replacement &&
      (current.renditionKey ? !(await service.ports.bucket.head(current.renditionKey)) : current.rendition);
    const code =
      error instanceof Error && /^media_[a-z_]+$/.test(error.message)
        ? error.message
        : "media_processing_failed";
    const returned = kind === "rendition" ? returnedTry(current, code) : {};
    const retryable =
      kind === "rendition" &&
      isRetryableMediaRenderError(code) &&
      (returned.attempts ?? current.attempts) < MAX_ATTEMPTS;
    const nextState =
      kind === "source" ? "uploading" : retryable ? "queued" : "failed";
    try {
      current = await repository.save(current, {
        state: nextState,
        // A delete can succeed even if its reply or the next write fails.
        ...(missing ? { renditionKey: undefined, rendition: undefined } : {}),
        ...(replacement ? { renditionKey: key, rendition: replacement } : {}),
        claim: undefined,
        leaseUntil: undefined,
        ...returned,
        ...(nextState === "failed" ? failedLimit(current, service.ports.now()) : {}),
        ...(kind === "rendition"
          ? { error: retryable ? undefined : code }
          : {}),
      });
    } catch {
      // Includes a lost response to the fencing write itself. Never assume it
      // lost the race with an in-flight queued/ready commit.
      current = await repository.get(lease.id);
    }
  }
  if (referenced() && !terminal(current)) return current;
  requireMedia(
    current.revision > lease.revision,
    "media_commit_outcome_unknown",
    503,
  );
  if (terminal(current)) {
    // The eraser persists erasePending before touching even a late object.
    await service.erase(current);
  } else {
    // A newer canonical revision disarms the old conditional commit. Only now
    // is an unreferenced artifact known not to be committed or still pending.
    await service.ports.bucket.delete(key);
  }
  return current;
}
