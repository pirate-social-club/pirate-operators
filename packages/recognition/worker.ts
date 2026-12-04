import type { AcceptedIntent } from "./intent.ts";
import { sha256 } from "viem";
import { canonical, insist } from "../community/common.ts";
import { atStage, atStageSync } from "../moderation/failure-stage.ts";
import {
  exactCatalogFile,
  type CatalogFile,
  type RecognitionCatalog,
  type Recording,
  type VerifiedPublication,
} from "./model.ts";
import { RecognitionStore } from "./store.ts";

export type RecognitionEffect = "lookup" | "upload" | "verify" | "delete";
export type Verification =
  | { outcome: "match"; matchId: string; evidenceSha256: string }
  | { outcome: "waiting" | "rejected" };
/** One paid upload or verification send. before runs every eligibility
 * check, commit journals the send as unknown, handoff synchronously rechecks
 * the caller signal, the window and the claim lease immediately before the
 * deadline is armed and the transport is called, and release undoes the
 * journal only when the request provably never reached the transport. */
export interface EffectDispatch {
  before(): Promise<void>;
  commit(): Promise<void>;
  handoff(): void;
  release(): Promise<void>;
}
export interface EnrollmentDependencies {
  catalog: RecognitionCatalog;
  /** Required for accepted-intent sources; fresh owner/private-media authority. */
  authorizeSource?(source:VerifiedPublication | AcceptedIntent):Promise<void>;
  /** Authenticate current owner eligibility for this source and return its
   * synchronous final window check (verified owner record and the service's
   * own grant). Reads/status never invoke this NEW-upload capability. */
  authorizeUpload?(source:VerifiedPublication | AcceptedIntent):Promise<() => void>;
  /** Bounded server-owned object capability; no caller-selected URL. */
  readAudio(
    publication: VerifiedPublication | AcceptedIntent,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
  /** Implementations run dispatch around the one provider request. */
  verify(
    recording: Recording,
    publication: VerifiedPublication | AcceptedIntent,
    signal: AbortSignal,
    dispatch: EffectDispatch,
  ): Promise<Verification>;
  recoverVerification(recording: Recording): Promise<Verification | null>;
  /** Reserve/check service and community quotas without resetting prior
   * allowances. Lookups and deletes are charged per claim attempt. An upload
   * or verification is charged under operationId, its spending identity for
   * this source, so a retry after a proven pre-send failure replays the same
   * charges. A verification also reserves host authorization under it and
   * returns its synchronous final window check. */
  authorizeEffect(
    effect: RecognitionEffect,
    recording: Recording,
    operationId?: string,
    source?: VerifiedPublication | AcceptedIntent,
  ): Promise<(() => void) | void>;
}
export type EnrollmentResult =
  | "idle"
  | "waiting"
  | "progress"
  | "ready"
  | "deleted"
  | "failed";

/** One leased durable advance. Queues only wake this function, never authorize sends. */
export async function advanceEnrollment(
  store: RecognitionStore,
  id: string,
  deps: EnrollmentDependencies,
  signal = new AbortController().signal,
): Promise<EnrollmentResult> {
  let r = await store.claim(id);
  if (!r) return "idle";
  const beforeSend = (effect: "lookup" | "delete") => async () => {
    signal.throwIfAborted();
    await deps.authorizeEffect(effect, r!);
    signal.throwIfAborted();
    await store.requireClaim(r!);
    signal.throwIfAborted();
  };
  const dispatchFor = (
    effect: "upload" | "verify",
    source: VerifiedPublication | AcceptedIntent,
  ): EffectDispatch => {
    let operation: string | undefined, inside: (() => void) | undefined;
    return {
      before: () =>
        atStage("preflight", async () => {
          signal.throwIfAborted();
          await store.requireClaim(r!);
          // The source charged, authorized and sent is the one whose audio was read.
          const current = await store.source(id);
          insist(current, "recognition_association_withdrawn", 409);
          insist(canonical(current) === canonical(source), "recognition_source_changed", 409);
          operation = await store.effectOperation(r!, effect, source);
          const verifyWindow = await deps.authorizeEffect(effect, r!, operation, source);
          signal.throwIfAborted();
          await store.requireClaim(r!);
          if ("schema" in source) insist(deps.authorizeSource, "recognition_intent_verifier_unconfigured", 503);
          await deps.authorizeSource?.(source);
          if (effect === "upload") {
            if ("schema" in source) insist(deps.authorizeUpload, "recognition_upload_authorization_unconfigured", 503);
            inside = await deps.authorizeUpload?.(source);
          } else inside = verifyWindow || undefined;
          if ("schema" in source) insist(inside, `recognition_${effect}_authorization_unconfigured`, 503);
          // A final withdrawal after an asynchronous quota/media read cannot authorize the send.
          insist(canonical(await store.source(id)) === canonical(source), "recognition_source_changed", 409);
          await store.requireClaim(r!);
          signal.throwIfAborted();
          inside?.();
        }),
      commit: () =>
        atStage("journal_dispatch", async () => {
          // Commits only while the exact source checked above is still
          // eligible; otherwise nothing is journaled and nothing is sent.
          r = await store.transition(r!, effect === "upload" ? "upload_unknown" : "verification_unknown", {
            reason: effect === "upload" ? "upload_intent" : "verification_intent",
            attempt: r!.attempt,
            operationId: operation,
          }, undefined, source);
        }),
      handoff: () =>
        atStageSync("handoff_window", () => {
          signal.throwIfAborted();
          inside?.();
          insist(store.leaseLive(r!), "recognition_claim_lost", 409);
        }),
      release: () =>
        atStage("journal_release", async () => {
          r = await store.releaseDispatch(r!, effect === "upload" ? "pending" : "processing", effect, operation!);
        }),
    };
  };
  const accept = async (file: CatalogFile) => {
    insist(
      exactCatalogFile(r!, file),
      "recognition_catalog_identity_changed",
      409,
    );
    r = await store.transition(
      r!,
      file.state === "error" ? "failed" : "processing",
      { file },
      file,
    );
  };
  try {
    signal.throwIfAborted();
    const publication = await store.source(id);
    if (!publication) {
      if (r.state === "pending") {
        r = await store.transition(r, "deleted", {
          reason: "withdrawn_before_upload",
        });
        return "deleted";
      }
      if (!r.provider_file_id) {
        const found = await deps.catalog.find(r, signal, beforeSend("lookup"));
        if (found.outcome === "exact") {
          await accept(found.file);
          return "progress";
        }
        // Absence after an unknown send is not proof that no provider object exists.
        return "waiting";
      }
      if (r.state !== "deleting")
        r = await store.transition(r, "deleting", {
          fileId: r.provider_file_id,
        });
      const removed = await deps.catalog.remove(
        r,
        signal,
        beforeSend("delete"),
      );
      if (removed !== "deleted") return "waiting";
      r = await store.transition(r, "deleted", { fileId: r.provider_file_id });
      return "deleted";
    }
    if (r.state === "pending" || r.state === "upload_unknown") {
      const found = await deps.catalog.find(r, signal, beforeSend("lookup"));
      if (found.outcome === "exact") {
        await accept(found.file);
        return "progress";
      }
      if (found.outcome === "ambiguous") {
        r = await store.transition(r, "failed", {
          reason: "ambiguous_catalog_record",
        });
        return "failed";
      }
      if (found.outcome === "retryable" || r.state === "upload_unknown")
        return "waiting";
      const audio = await deps.readAudio(publication, signal);
      insist(
        audio.byteLength === r.audio_bytes && sha256(audio) === r.audio_sha256,
        "recognition_audio_changed",
        409,
      );
      // The upload is journaled as unknown after every check, immediately
      // before the request. A proven pre-send failure releases it; death or
      // any failure after the journal cannot authorize a duplicate.
      const result = await deps.catalog.upload(
        r,
        audio,
        signal,
        dispatchFor("upload", publication),
      );
      if (result.outcome === "unknown") return "waiting";
      if (result.outcome === "rejected") {
        r = await store.transition(r, "failed", {
          reason: "catalog_upload_rejected",
        });
        return "failed";
      }
      await accept(result.file);
      return "progress";
    }
    const finishVerification = async (verified: Verification) => {
      if (verified.outcome === "waiting") {
        r = await store.transition(r!, "processing", {
          reason: "known_inconclusive_verification",
        });
        return "waiting" as const;
      }
      if (verified.outcome !== "match") {
        r = await store.transition(r!, "failed", {
          reason: "catalog_verification_rejected",
        });
        return "failed" as const;
      }
      insist(
        verified.matchId === r!.provider_match_id &&
          /^0x[0-9a-f]{64}$/.test(verified.evidenceSha256),
        "recognition_verification_mismatch",
        409,
      );
      r = await store.transition(r!, "ready", verified);
      return "ready" as const;
    };
    if (r.state === "verification_unknown") {
      const retained = await deps.recoverVerification(r);
      if (retained) return await finishVerification(retained);
      return "waiting";
    }
    if (r.state !== "processing") return "waiting";
    const found = await deps.catalog.find(r, signal, beforeSend("lookup"));
    if (found.outcome !== "exact") return "waiting";
    insist(
      found.file.fileId === r.provider_file_id &&
        found.file.matchId === r.provider_match_id &&
        exactCatalogFile(r, found.file),
      "recognition_catalog_identity_changed",
      409,
    );
    if (found.file.state === "processing") return "waiting";
    if (found.file.state === "error") {
      r = await store.transition(r, "failed", {
        reason: "catalog_processing_failed",
      });
      return "failed";
    }
    return await finishVerification(
      await deps.verify(r, publication, signal, dispatchFor("verify", publication)),
    );
  } finally {
    await store.release(r);
  }
}
