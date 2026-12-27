import type { AcceptedIntent } from "./intent.ts";
import { sha256 } from "viem";
import { canonical, insist } from "../community/common.ts";
import { atStage, atStageSync } from "../moderation/failure-stage.ts";
import type { CanonicalAttemptObserver } from "./canonical-community.ts";
import {
  recognitionEnrollmentTimingEvent,
  reportRecognitionTiming,
  type RecognitionEnrollmentTimingEvent,
  type RecognitionTimingSink,
} from "./failure-diagnostics.ts";
import {
  exactCatalogFile,
  type CatalogFile,
  type RecognitionCatalog,
  type Recording,
  type VerifiedPublication,
} from "./model.ts";
import { isOfCommunity, markCommunity, ofCommunity, uploadOutcome, type FileFault } from "./provider-answers.ts";
import { OPERATOR_RELEASED } from "./operator-recovery.ts";
import { CHECK_REPEATED, RecognitionStore, SERVICE_FAILING, UPLOAD_REPEATED } from "./store.ts";
import {
  cancelledRecording,
  endedRecording,
  FILE_LEFT,
  noteFileLeft,
  REMOVAL_GIVEN_UP_AFTER_MS,
} from "./failed-enrollment.ts";
import type { RecognitionGateAlertSink } from "./gate-watch.ts";

/** Provisional claim lease for an enrollment advance (upload or verification),
 * sized within the store's 180-second ceiling and validated locally with
 * simulated delays; real headroom is measured separately during rehearsal. */
export const ENROLLMENT_CLAIM_LEASE_MS = 120_000;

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
export interface EnrollmentAttemptScope {
  authorizeSource?: EnrollmentDependencies["authorizeSource"];
  authorizeUpload?: EnrollmentDependencies["authorizeUpload"];
  readAudio: EnrollmentDependencies["readAudio"];
  verify: EnrollmentDependencies["verify"];
  authorizeEffect: EnrollmentDependencies["authorizeEffect"];
  verifyFreshAuthority(): Promise<void>;
}
export interface EnrollmentDependencies {
  catalog: RecognitionCatalog;
  /** Optional attempt-scoped factory reusing one opening configuration read
   * across intermediate host/signature checks and verifying fresh uncached
   * authority before dispatch commit. */
  beginAttempt?(
    publication: VerifiedPublication | AcceptedIntent,
    observer: CanonicalAttemptObserver & { onSample?(durationMs: number): void },
  ): Promise<EnrollmentAttemptScope>;
  /** Optional allowlisted timing telemetry sink for upload and verify attempts. */
  timing?: RecognitionTimingSink;
  /** Told when an ended song's file may still be at the provider. */
  gateAlerts?: RecognitionGateAlertSink;
  /** Optional claim lease override (defaults to ENROLLMENT_CLAIM_LEASE_MS). */
  leaseMs?: number;
  /** Fresh owner/private-media authority of a published source. An accepted
   * intent is proved by the owner check of its effect instead. */
  authorizeSource?(source:VerifiedPublication | AcceptedIntent):Promise<void>;
  /** Required for accepted-intent sources, whose intent it proves live.
   * Authenticate current owner eligibility for this source and return its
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
   * allowances. Lookups and deletes cost nothing. An upload or verification is
   * charged under operationId, its spending identity for this song and source,
   * so every repeat replays the same charges. A verification also reserves host authorization under it and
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
  /** Advance only if no run has been made since this one. */
  after?: number,
): Promise<EnrollmentResult> {
  const leaseMs = deps.leaseMs ?? ENROLLMENT_CLAIM_LEASE_MS;
  const attemptStarted = store.now();
  let r = await store.claim(id, leaseMs, after);
  if (!r) return "idle";
  let timedEffect: "upload" | "verify" | undefined;
  let outcome: RecognitionEnrollmentTimingEvent["outcome"] = "error";
  let failureError: unknown;
  let configReads = 0,
    configReadMs = 0,
    hostCalls = 0,
    hostCallMs = 0;
  const stages = {
    lookupMs: 0,
    audioMs: 0,
    preflightMs: 0,
    freshAuthorityMs: 0,
    providerMs: 0,
  };
  const observer: CanonicalAttemptObserver & { onSample?(durationMs: number): void } = {
    onConfigurationRead(durationMs) {
      configReads++;
      configReadMs += Math.max(0, durationMs);
    },
    onHostCall(_action, durationMs) {
      hostCalls++;
      hostCallMs += Math.max(0, durationMs);
    },
    onSample(durationMs) {
      stages.audioMs += Math.max(0, durationMs);
    },
  };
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
    scope: EnrollmentAttemptScope,
  ): EffectDispatch => {
    let operation: string | undefined,
      inside: (() => void) | undefined;
    const checkWindow = () => {
      try {
        inside?.();
      } catch (error) {
        throw markCommunity(error);
      }
    };
    // Releasing a retry undoes only this dispatch. The earlier send still
    // needs an answer, even if this attempt never reaches the transport.
    const unknown = effect === "upload" ? "upload_unknown" : "verification_unknown";
    const repeated = r!.state === unknown;
    const prior = repeated ? unknown : effect === "upload" ? "pending" : "processing";
    return {
      before: () =>
        atStage("preflight", async () => {
          const preflightStarted = store.now();
          try {
            signal.throwIfAborted();
            await store.requireClaim(r!);
            // The source charged, authorized and sent is the one whose audio was read.
            const current = await store.source(id);
            insist(current, "recognition_association_withdrawn", 409);
            insist(canonical(current) === canonical(source), "recognition_source_changed", 409);
            operation = await store.effectOperation(r!, effect, source);
            const verifyWindow = await scope.authorizeEffect(effect, r!, operation, source);
            signal.throwIfAborted();
            await store.requireClaim(r!);
            // For an accepted intent the owner check of either effect is itself a
            // live question for exactly this intent: above for a verification,
            // below for an upload.
            if (!("schema" in source)) await ofCommunity(() => scope.authorizeSource?.(source));
            if (effect === "upload") {
              if ("schema" in source) insist(scope.authorizeUpload, "recognition_upload_authorization_unconfigured", 503);
              inside = await ofCommunity(() => scope.authorizeUpload?.(source));
            } else inside = verifyWindow || undefined;
            if ("schema" in source) insist(inside, `recognition_${effect}_authorization_unconfigured`, 503);
            const freshStarted = store.now();
            try {
              await ofCommunity(() => scope.verifyFreshAuthority());
            } finally {
              stages.freshAuthorityMs += Math.max(0, store.now() - freshStarted);
            }
            // A final withdrawal after an asynchronous quota/media read cannot authorize the send.
            insist(canonical(await store.source(id)) === canonical(source), "recognition_source_changed", 409);
            await store.requireClaim(r!);
            signal.throwIfAborted();
            checkWindow();
          } finally {
            stages.preflightMs += Math.max(0, store.now() - preflightStarted);
          }
        }),
      commit: () =>
        atStage("journal_dispatch", async () => {
          // Commits only while the exact source checked above is still
          // eligible; otherwise nothing is journaled and nothing is sent.
          r = await store.transition(r!, unknown, {
            reason: effect === "upload"
              ? repeated ? UPLOAD_REPEATED : "upload_intent"
              : repeated ? CHECK_REPEATED : "verification_intent",
            attempt: r!.attempt,
            operationId: operation,
          }, undefined, source);
        }),
      handoff: () =>
        atStageSync("handoff_window", () => {
          signal.throwIfAborted();
          checkWindow();
          insist(store.leaseLive(r!), "recognition_claim_lost", 409);
        }),
      release: () =>
        atStage("journal_release", async () => {
          r = await store.releaseDispatch(r!, prior, effect, operation!);
        }),
    };
  };
  const openScope = async (
    publication: VerifiedPublication | AcceptedIntent,
  ): Promise<EnrollmentAttemptScope> =>
    deps.beginAttempt
      ? await ofCommunity(() => deps.beginAttempt!(publication, observer))
      : {
          authorizeSource: deps.authorizeSource,
          authorizeUpload: deps.authorizeUpload,
          readAudio: deps.readAudio,
          verify: deps.verify,
          authorizeEffect: deps.authorizeEffect,
          verifyFreshAuthority: async () => {},
        };
  const accept = async (file: CatalogFile, candidates: CatalogFile[] = []) => {
    insist(
      exactCatalogFile(r!, file),
      "recognition_catalog_identity_changed",
      409,
    );
    const copies = candidates.map(f => f.fileId).filter(id => id !== file.fileId);
    r = await store.transition(
      r!,
      file.state === "error" ? "failed" : "processing",
      copies.length ? { file, copies } : { file },
      file,
    );
  };
  /** The provider answers, or could be asked, but this one song cannot go on. */
  const notRight = async (fault: FileFault) => {
    if (!await store.fileFault(r!, fault)) return "waiting" as const;
    r = await store.transition(r!, "failed", { reason: "catalog_unanswered", fault });
    return "failed" as const;
  };
  const notTaken = async (outcome: "refused" | "rejected") => {
    r = outcome === "refused"
      ? await store.transition(r!, "pending", { reason: SERVICE_FAILING })
      : await store.transition(r!, "failed", { reason: "catalog_upload_rejected" });
    return outcome === "refused" ? ("waiting" as const) : ("failed" as const);
  };
  try {
    signal.throwIfAborted();
    const enrollment = await store.enrollment(id);
    const publication = await store.source(id);
    if (!publication) {
      if (r.state === "pending") {
        if (!(await store.uploadHistory(r)).outstanding) {
          r = await store.transition(r, "deleted", { reason: "withdrawn_before_upload" });
          return "deleted";
        }
        // A refused retry can leave an earlier send unanswered. Start the
        // cancellation clock once, before even the first lookup can fail.
        r = await store.transition(r, "deleting", { reason: "withdrawn_after_upload" });
      }
      if (r.provider_file_id && r.state !== "deleting")
        r = await store.transition(r, "deleting", { fileId: r.provider_file_id });
      const ended = await endedRecording(store.database, id) ?? await cancelledRecording(store.database, r);
      // The next songs wait for this removal, so it does not go on for ever.
      // The note comes first: a stop between the two repeats only the second.
      const leave = async () => {
        await noteFileLeft(store.database, r!.namespace, id, ended!, store.now(), deps.gateAlerts);
        r = await store.transition(r!, "deleted", { reason: FILE_LEFT, reservationId: ended!.reservationId });
        return "deleted" as const;
      };
      if (ended && store.now() - ended.at >= REMOVAL_GIVEN_UP_AFTER_MS)
        return await leave();
      if (!r.provider_file_id && r.state !== "deleting") {
        const found = await deps.catalog.find(r, signal, beforeSend("lookup"), enrollment);
        if (found.outcome === "exact") {
          await accept(found.file);
          return "progress";
        }
        if (ended && found.outcome === "ambiguous") {
          let left = found.files.length === 0;
          for (const file of found.files)
            if ((await deps.catalog.remove({ ...r, state: "deleting", provider_file_id: file.fileId }, signal, beforeSend("delete"))) !== "deleted")
              left = true;
          return left ? "waiting" : "progress";
        }
        if (ended && found.outcome === "none") {
          // Not listed an hour after an unclear or unanswered upload: a file may
          // still turn up. After several files were removed, there is none.
          const { outstanding } = await store.uploadHistory(r);
          if (found.unproven || ended.reason === "catalog_unclear" || (["catalog_unanswered", OPERATOR_RELEASED].includes(ended.reason) && outstanding)) return await leave();
          r = await store.transition(r, "deleted", { reason: "catalog_files_removed" });
          return "deleted";
        }
        // Absence after an unknown send is not proof that no provider object exists.
        return "waiting";
      }
      const { missing, removed } = await store.cleanupFiles(r);
      if (r.provider_file_id && !removed.has(r.provider_file_id) &&
        await deps.catalog.remove(r, signal, beforeSend("delete")) !== "deleted")
        return "waiting";
      if (ended || !r.provider_file_id) {
        // Look past the selected ID. Only complete markers for this enrollment
        // can authorize another removal. A hidden copy still needs a notice.
        const list = () => deps.catalog.find({ ...r!, provider_file_id: null }, signal, beforeSend("lookup"), enrollment);
        const found = await list();
        if (found.outcome === "retryable") return "waiting";
        const files = found.outcome === "exact" ? [found.file] : found.outcome === "ambiguous" ? found.files : [];
        // With no known ID, an empty or title-only listing may be temporary.
        if (!r.provider_file_id && !files.length) return "waiting";
        for (const file of files) {
          if (file.fileId === r.provider_file_id || removed.has(file.fileId)) return "waiting";
          if (await deps.catalog.remove({ ...r, provider_file_id: file.fileId }, signal, beforeSend("delete")) !== "deleted")
            return "waiting";
          missing.delete(file.fileId);
        }
        // An exact match can share its title with an unmarked row. Check the
        // remainder after the marked files have gone.
        const rest = files.length ? await list() : found;
        if (rest.outcome !== "none") return "waiting";
        if (rest.unproven || missing.size) return ended ? await leave() : "waiting";
      }
      r = await store.transition(r, "deleted", { fileId: r.provider_file_id });
      return "deleted";
    }
    if (r.state === "pending" && await store.uploadPaused(r)) return "waiting";
    if (r.state === "pending" || r.state === "upload_unknown") {
      // A pending retry can still have an unanswered predecessor, including
      // journals written before retries kept upload_unknown through preflight.
      const { last, outstanding } = await store.uploadHistory(r);
      if (r.state === "upload_unknown" && last?.receipt) {
        const answered = uploadOutcome(last.receipt);
        if (answered === "refused" || answered === "rejected") return await notTaken(answered);
      }
      const lookupStarted = store.now();
      const found = await deps.catalog.find(r, signal, beforeSend("lookup"), enrollment);
      stages.lookupMs += Math.max(0, store.now() - lookupStarted);
      if (found.outcome === "exact") {
        await accept(found.file);
        return found.file.state === "error" ? "failed" : "progress";
      }
      if (found.outcome === "ambiguous") {
        // An upload that was sent again can leave two files of this song. Either
        // is its own, and the other one counts as a copy of the same recording.
        const file = found.files.find((f) => f.state === "ready") ?? found.files.find((f) => f.state === "processing");
        if (file) {
          await accept(file, found.files);
          return "progress";
        }
        r = await store.transition(r, "failed", {
          reason: "ambiguous_catalog_record",
        });
        return "failed";
      }
      if (found.outcome === "retryable") return "waiting";
      if (outstanding || r.state === "upload_unknown") {
        // A title alone proves neither ownership nor absence. Keep looking
        // under the same limit as an accepted file missing from the listing.
        if (found.unproven || (outstanding?.receipt && uploadOutcome(outstanding.receipt) === "accepted"))
          return await notRight("not_listed");
        if (!outstanding || !store.uploadOver(outstanding.sentAt)) return "waiting";
      }
      // Keep any previous send unknown through audio and preflight.
      timedEffect = "upload";
      const scope = await openScope(publication);
      const audioStarted = store.now();
      const audio = await ofCommunity(() => scope.readAudio(publication, signal));
      stages.audioMs += Math.max(0, store.now() - audioStarted);
      insist(
        audio.byteLength === r.audio_bytes && sha256(audio) === r.audio_sha256,
        "recognition_audio_changed",
        409,
      );
      // The upload is journaled as unknown after every check, immediately
      // before the request. A proven pre-send failure releases it. After any
      // other failure it is sent again only when it is over and not listed.
      const providerStarted = store.now();
      const preflightBefore = stages.preflightMs;
      let result;
      try {
        result = await deps.catalog.upload(
          r,
          audio,
          signal,
          dispatchFor("upload", publication, scope),
          enrollment.current,
        );
      } finally {
        const totalUploadMs = Math.max(0, store.now() - providerStarted);
        stages.providerMs += Math.max(0, totalUploadMs - (stages.preflightMs - preflightBefore));
      }
      if (result.outcome === "unknown") {
        outcome = "waiting";
        return "waiting";
      }
      if (result.outcome !== "accepted") return (outcome = await notTaken(result.outcome));
      await accept(result.file);
      outcome = result.file.state === "error" ? "failed" : "progress";
      return outcome;
    }
    const finishVerification = async (verified: Verification) => {
      if (verified.outcome === "waiting") {
        r = await store.transition(r!, "processing", {
          reason: "known_inconclusive_verification",
        });
        return (outcome = await notRight("not_heard"));
      }
      if (verified.outcome !== "match") {
        r = await store.transition(r!, "failed", {
          reason: "catalog_verification_rejected",
        });
        outcome = "failed";
        return "failed" as const;
      }
      insist(
        verified.matchId === r!.provider_match_id &&
          /^0x[0-9a-f]{64}$/.test(verified.evidenceSha256),
        "recognition_verification_mismatch",
        409,
      );
      r = await store.transition(r!, "ready", verified);
      outcome = "ready";
      return "ready" as const;
    };
    const repeating = r.state === "verification_unknown";
    if (repeating) {
      const retained = await deps.recoverVerification(r);
      if (retained) return await finishVerification(retained);
    } else if (r.state !== "processing") return "waiting";
    const lookupStarted = store.now();
    const found = await deps.catalog.find(r, signal, beforeSend("lookup"), enrollment);
    stages.lookupMs += Math.max(0, store.now() - lookupStarted);
    if (found.outcome === "retryable") return "waiting";
    if (
      found.outcome !== "exact" ||
      found.file.fileId !== r.provider_file_id ||
      found.file.matchId !== r.provider_match_id ||
      !exactCatalogFile(r, found.file)
    )
      return await notRight("not_listed");
    if (found.file.state === "processing") return await notRight("not_finished");
    if (found.file.state === "error") {
      r = await store.transition(r, "failed", {
        reason: "catalog_processing_failed",
      });
      return "failed";
    }
    // The check only listens, so it is asked again while our file is finished.
    if (repeating && !await store.checkDue(r)) return "waiting";
    timedEffect = "verify";
    const scope = await openScope(publication);
    const verifyStarted = store.now();
    const audioBefore = stages.audioMs;
    const preflightBefore = stages.preflightMs;
    let verified: Verification;
    try {
      verified = await scope.verify(
        r,
        publication,
        signal,
        dispatchFor("verify", publication, scope),
      );
    } finally {
      const totalVerifyMs = Math.max(0, store.now() - verifyStarted);
      stages.providerMs += Math.max(
        0,
        totalVerifyMs - (stages.audioMs - audioBefore) - (stages.preflightMs - preflightBefore),
      );
    }
    return await finishVerification(verified);
  } catch (error) {
    // The song's own community is in the way, and nothing was sent. It has the
    // same looks and the same hour, so that it does not hold up the others.
    if (isOfCommunity(error) && !signal.aborted && ["pending", "upload_unknown", "processing", "verification_unknown"].includes(r.state) &&
      await notRight("community").catch(() => "waiting") === "failed")
      return (outcome = "failed");
    failureError = error;
    outcome = "error";
    throw error;
  } finally {
    if (timedEffect) {
      const finishedAt = store.now();
      reportRecognitionTiming(deps.timing, () =>
        recognitionEnrollmentTimingEvent({
          recordingId: r!.recording_id,
          attempt: r!.attempt,
          effect: timedEffect!,
          outcome,
          elapsedMs: finishedAt - attemptStarted,
          leaseMs,
          leaseHeadroomMs: r!.lease_until - finishedAt,
          configReads,
          configReadMs,
          hostCalls,
          hostCallMs,
          stages,
          ...(failureError !== undefined ? { error: failureError } : {}),
        }),
      );
    }
    await store.release(r);
  }
}
