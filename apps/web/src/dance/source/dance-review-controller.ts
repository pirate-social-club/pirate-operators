import {
  createDancePreparationController,
  type PrivateDanceCompletion,
} from "./dance-preparation-controller.ts";
// c7 review controller's original outstanding-command/observe/act separation.
// Commands are delegated to the already admitted durable Dance client journal;
// visibility/publication is deliberately absent while owner policy is held.
import type { DanceReceipt } from "../../../../../packages/dance/contracts.ts";
import { DanceClientError, isDefiniteCaptureRefusal } from "../client.ts";
import {
  hasDanceExpiredOutcome,
  sameOriginalCommand,
  type DanceJournalEntry,
} from "../journal.ts";
import { verdictDigest } from "./digests.ts";
import {
  assertCurrent,
  danceTargetKey,
  type DanceSourcePorts,
} from "./ports.ts";
import {
  assertCommandTarget,
  assertRequestedReview,
  commandReviewId,
  isVisibilityCommand,
  requireCommandPorts,
  resultReviewId,
  DanceOriginalHeldError,
  reconcileSubmissionExpiry,
} from "./command-ordering.ts";
import { createDanceRecordingController } from "./dance-recording.ts";
import { createBrowserDanceRecordingStorage } from "./dance-recording-storage.ts";
import { danceSession } from "./dance-preparation-api.ts";
import { validateDanceMedia } from "./dance-upload-controller.ts";
import {
  assertDanceReview,
  danceReviewEditable,
  type DanceResult,
} from "./dance-review-api.ts";

export interface DanceReviewView {
  readonly result: DanceResult;
  readonly receipt: DanceReceipt | null;
}
export type DanceReviewIntent =
  | { readonly operation: "submit"; readonly showPubliclyIfPassed?: boolean }
  | { readonly operation: "withdraw" }
  | {
      readonly operation: "visibility";
      readonly renewalToken?: string;
      readonly showPubliclyIfPassed: boolean;
    };
export function createDanceReviewController(
  options: DanceSourcePorts & {
    readonly reviewId?: string;
    /** Live presentation eligibility for a genuinely new command only. */
    readonly assertFreshPosting?: () => void;
  },
) {
  let disposed = false;
  let localCaptureId: string | undefined;
  let displayedPrivate: Readonly<PrivateDanceCompletion> | null = null;
  let observedSubmission = Boolean(options.reviewId);
  const guardFor = (signal: AbortSignal) => () => {
    assertCurrent(options, signal);
    if (disposed) throw Error("dance_review_scope_changed");
  };
  /** `own` is the review that this page is about. */
  const peek = async (guard: () => void, own: string | undefined) => {
    if (!options.client.retained || !options.client.observe)
      throw Error("dance_source_client_port_unavailable");
    const value = await options.client.retained();
    guard();
    if (
      value &&
      isVisibilityCommand(value) &&
      commandReviewId(value) !== own &&
      options.client.putAside
    ) {
      await options.client.putAside(value.commandId);
      guard();
      const next = await options.client.retained();
      guard();
      return next;
    }
    return value;
  };
  const terminalRefusal = (entry: {
    readonly terminal: null | "canceled" | "expired";
    readonly commands?: { readonly submit?: DanceJournalEntry };
  }) => {
    const submitCmd = entry.commands?.submit;
    if (submitCmd && hasDanceExpiredOutcome(submitCmd)) {
      // Persisted command history stores no fresh server retention proof;
      // omit keptPrivately so remount uses neutral closure copy.
      return new DanceClientError(
        submitCmd.outcome.code,
        false,
        submitCmd.outcome.status,
      );
    }
    return Error("dance_review_closed");
  };
  const bindLocalPrivate = (
    entry: Awaited<ReturnType<typeof options.journal.read>>,
  ) => {
    const capture = entry.capture,
      upload = entry.upload;
    if (!capture || !upload?.mediaId)
      throw Error("dance_original_command_missing");
    const mediaId = upload.mediaId;
    if (localCaptureId && localCaptureId !== capture.captureId)
      throw Error("dance_local_attempt_changed");
    localCaptureId = capture.captureId;
    observedSubmission = false;
    if (
      capture.version === "pirate.dance/2" &&
      capture.publication.kind === "private"
    ) {
      const commandId = entry.commands?.capture?.commandId;
      if (!commandId || capture.consent?.receiptId !== commandId)
        throw Error("dance_original_command_changed");
      const displayed = Object.freeze({
        captureId: capture.captureId,
        captureHash: capture.captureHash,
        commandId,
        mediaId,
        recordingSha256: upload.recordingSha256,
      });
      if (
        displayedPrivate &&
        JSON.stringify(displayedPrivate) !== JSON.stringify(displayed)
      )
        throw Error("dance_private_completion_changed");
      displayedPrivate ??= displayed;
    }
    return { mediaId, recordingSha256: upload.recordingSha256 };
  };
  const rebindSettledLocal = async (guard: () => void) => {
    const settledEntry = await options.journal.read(options.scope, guard);
    guard();
    if (
      settledEntry.submission !== "none" ||
      settledEntry.terminal !== "expired"
    )
      throw Error("dance_original_command_changed");
    bindLocalPrivate(settledEntry);
  };
  const read = async (signal: AbortSignal): Promise<DanceReviewView> => {
    const guard = guardFor(signal);
    guard();
    const entry = await options.journal.read(options.scope, guard);
    guard();
    const capture = entry.capture;
    if (options.reviewId) {
      if (!options.reviewId || !options.client.observe)
        throw Error("dance_original_command_missing");
      const review = await options.client.observe(options.reviewId, signal);
      guard();
      assertDanceReview(review, options.scope);
      if (review.reviewId !== options.reviewId)
        throw Error("dance_result_target_mismatch");
      return {
        result: { kind: "review", state: review.state, review },
        receipt: null,
      };
    }
    if (!capture) throw Error("dance_original_command_missing");
    if (localCaptureId && localCaptureId !== capture.captureId)
      throw Error("dance_local_attempt_changed");
    localCaptureId = capture.captureId;
    if (entry.submission === "none") {
      const { mediaId, recordingSha256 } = bindLocalPrivate(entry);
      if (entry.terminal === "expired") {
        throw terminalRefusal(entry);
      }
      await options.captureAccess(capture, signal);
      guard();
      const status = await options.media.status(capture, mediaId, signal);
      guard();
      validateDanceMedia(
        status,
        danceSession(capture, options.media.maximumBytes),
        recordingSha256,
        mediaId,
      );
      if (!status.ready || status.state !== "ready")
        throw Error("dance_recording_not_ready");
      return {
        result: {
          kind: "local_recording",
          state: "uploaded",
          capture,
          media: status.ready,
        },
        receipt: null,
      };
    }
    observedSubmission = true;
    if (!options.client.observe)
      throw Error("dance_source_client_port_unavailable");
    const review = await options.client.observe(capture.captureId, signal);
    guard();
    assertDanceReview(review, options.scope, capture);
    if (review.reviewId !== capture.captureId)
      throw Error("dance_review_route_mismatch");
    return {
      result: { kind: "review", state: review.state, review },
      receipt: null,
    };
  };
  const recover = async (signal: AbortSignal): Promise<DanceReviewView> => {
    const guard = guardFor(signal);
    guard();
    const client = requireCommandPorts(options),
      entry = await options.journal.read(options.scope, guard);
    guard();
    const desired =
        options.reviewId ?? localCaptureId ?? entry.capture?.captureId,
      global = await peek(guard, desired);
    if (!desired) throw Error("dance_original_command_missing");
    if (global && !global.receiptJson && commandReviewId(global) !== desired)
      throw new DanceOriginalHeldError(global);
    let recovered: DanceJournalEntry | null = null;
    const saved =
      entry.capture?.captureId === desired ? entry.commands?.submit : undefined;
    const recorded = saved ? await client.command(saved.commandId) : null;
    guard();
    if (saved && (!recorded || !sameOriginalCommand(recorded, saved)))
      throw Error("dance_original_command_changed");
    const command =
      global && commandReviewId(global) === desired && global.path !== "reviews"
        ? global
        : (recorded ?? global);
    if (
      entry.capture?.captureId === desired &&
      entry.submission === "unknown" &&
      (!command ||
        command.path !== "reviews" ||
        commandReviewId(command) !== desired)
    )
      throw Error("dance_legacy_original_missing");
    if (command && commandReviewId(command) === desired) {
      if (command.targetKey) assertCommandTarget(command, options);
      if (command.path === "reviews") {
        const settled = await reconcileSubmissionExpiry(options, command, guard);
        if (settled) {
          await rebindSettledLocal(guard);
          throw new DanceClientError(settled.code, false, settled.status);
        }
      }
      if (
        command.path === "reviews" &&
        entry.capture?.captureId === desired &&
        entry.upload
      ) {
        const b = JSON.parse(command.bodyJson);
        if (
          b.captureId !== desired ||
          b.mediaId !== entry.upload.mediaId ||
          b.recordingSha256 !== verdictDigest(entry.upload.recordingSha256)
        )
          throw Error("dance_original_command_changed");
        if (command.targetKey)
          await options.journal.exclusive(options.scope, guard, async (h) => {
            await h.save({
              submission: "unknown",
              commands: { ...h.read().commands, submit: command! },
            });
          });
      }
      guard();
      try {
        if (command.targetKey) {
          await client.dispatchPrepared(command, signal);
          guard();
          recovered = await client.command(command.commandId);
          guard();
        } else {
          recovered = await options.client.recover(signal);
          guard();
        }
      } catch (error) {
        guard();
        if (isDefiniteCaptureRefusal(error) && command.path === "reviews") {
          const settled = await reconcileSubmissionExpiry(
            options,
            command,
            guard,
          );
          guard();
          if (!settled) throw Error("dance_response_unknown");
          await rebindSettledLocal(guard);
        }
        throw error;
      }
    }
    if (recovered?.subject.startsWith("withdraw:") && recovered.receiptJson) {
      const receipt = JSON.parse(recovered.receiptJson) as DanceReceipt;
      if (
        receipt.reviewId !== desired ||
        receipt.commandId !== recovered.commandId
      )
        throw Error("dance_review_route_mismatch");
      return {
        result: { kind: "receipt", state: receipt.state, receipt },
        receipt,
      };
    }
    const view = await read(signal);
    guard();
    assertRequestedReview(view.result, desired);
    if (recovered?.path === "reviews") {
      const receipt = recovered.receiptJson
        ? (JSON.parse(recovered.receiptJson) as DanceReceipt)
        : null;
      if (
        !receipt ||
        receipt.commandId !== recovered.commandId ||
        receipt.reviewId !== desired ||
        view.result.kind !== "review" ||
        view.result.review.receipt.mediaId !==
          JSON.parse(recovered.bodyJson).mediaId ||
        view.result.review.media.recordingSha256 !==
          JSON.parse(recovered.bodyJson).recordingSha256
      )
        throw Error("dance_response_unknown");
    }
    if (view.result.kind === "review")
      await options.journal.exclusive(options.scope, guard, async (h) => {
        if (
          h.read().capture?.captureId === desired &&
          h.read().submission === "unknown"
        )
          await h.save({ submission: "accepted" });
      });
    guard();
    if (recovered?.path === "reviews") {
      await options.client.acknowledgeRecovery(recovered.commandId);
      guard();
    }
    return view;
  };
  return {
    hasExistingSubmission(): boolean {
      return observedSubmission;
    },
    canFinishPrivate(): boolean {
      return Boolean(
        !options.reviewId &&
          displayedPrivate &&
          localCaptureId === displayedPrivate.captureId,
      );
    },
    async finishPrivate(signal: AbortSignal): Promise<void> {
      const guard = guardFor(signal);
      guard();
      if (options.reviewId) throw Error("dance_review_route_mismatch");
      if (!displayedPrivate || localCaptureId !== displayedPrivate.captureId)
        throw Error("dance_private_completion_unavailable");
      // Frozen by the actual read that produced the displayed view. Never
      // reselect the current take before entering the completion lock.
      await createDancePreparationController(options).closeTerminal(
        signal,
        displayedPrivate,
      );
      guard();
    },
    async localPreview(signal: AbortSignal) {
      const guard = guardFor(signal),
        view = await read(signal);
      guard();
      if (view.result.kind !== "local_recording")
        throw Error("dance_local_preview_unavailable");
      const capture = view.result.capture;
      const recordings = createDanceRecordingController({
        ...options,
        storage:
          options.recordingStorage ??
          createBrowserDanceRecordingStorage(options.scope.accountId),
      });
      const original = await recordings.restore(capture.captureId, signal);
      guard();
      if (
        !original ||
        original.metadata.sha256 !== view.result.media.recordingSha256 ||
        original.metadata.captureHash !== capture.captureHash
      )
        throw Error("dance_local_preview_unavailable");
      await options.captureAccess(capture, signal);
      guard();
      const expiresAtMs = Math.min(
        original.metadata.expiresAtMs,
        capture.expiresAtMs,
      );
      if ((options.nowMs ?? Date.now)() >= expiresAtMs)
        throw Error("dance_local_preview_unavailable");
      return { blob: original.blob, expiresAtMs };
    },
    hasOutstanding: async (signal: AbortSignal) => {
      const guard = guardFor(signal);
      guard();
      const p = await peek(guard, options.reviewId ?? localCaptureId);
      if (
        p &&
        !p.receiptJson &&
        commandReviewId(p) !== (options.reviewId ?? localCaptureId)
      )
        throw new DanceOriginalHeldError(p);
      const entry = await options.journal.read(options.scope, guard);
      guard();
      return !!(p && !p.receiptJson) || entry.submission === "unknown";
    },
    observe: read,
    load: recover,
    async act(
      expected: DanceResult,
      intent: DanceReviewIntent,
      signal: AbortSignal,
    ): Promise<DanceReviewView> {
      const guard = guardFor(signal);
      guard();
      assertRequestedReview(expected, options.reviewId ?? localCaptureId);
      // Original intent recovery always precedes a different/opposite action.
      const outstanding = await peek(guard, resultReviewId(expected));
      if (outstanding && !outstanding.receiptJson) {
        if (commandReviewId(outstanding) !== resultReviewId(expected))
          throw new DanceOriginalHeldError(outstanding);
        return recover(signal);
      }
      return options.journal.exclusive(options.scope, guard, async (handle) => {
        const entry = handle.read();
        if (entry.submission === "unknown")
          throw Error("dance_response_unknown");
        const view = await read(signal);
        guard();
        assertRequestedReview(view.result, options.reviewId ?? localCaptureId);
        const renewingPass = intent.operation === "visibility" && intent.showPubliclyIfPassed &&
          !!intent.renewalToken && view.result.kind === "review" &&
          view.result.review.publicationChoice?.renewalToken === intent.renewalToken &&
          view.result.review.canonical?.canonical && view.result.review.canonical.verdict === "pass" &&
          view.result.review.canonical.finality === "safe";
        if (
          (!danceReviewEditable(view.result) && !renewingPass) ||
          JSON.stringify(view.result) !== JSON.stringify(expected)
        )
          throw Error("dance_review_changed");
        if (intent.operation === "submit") {
          if (options.reviewId) throw Error("dance_review_route_mismatch");
          if (
            view.result.kind !== "local_recording" ||
            !entry.upload ||
            !entry.capture
          )
            throw Error("dance_review_closed");
          const isPrivateV2 =
            entry.capture.version === "pirate.dance/2" &&
            entry.capture.publication.kind === "private";
          if (entry.terminal === "expired") throw terminalRefusal(entry);
          if (isPrivateV2 && typeof intent.showPubliclyIfPassed !== "boolean")
            throw Error("dance_private_recording_not_public");
          const client = requireCommandPorts(options);
          // The retained/read/access awaits above may outlive the phone view.
          // Once created, this immutable command must still settle/recover.
          options.assertFreshPosting?.();
          const command = await client.prepareSubmission(
            danceTargetKey(options.scope),
            entry.capture.captureId,
            view.result.media.id,
            verdictDigest(entry.upload.recordingSha256),
            isPrivateV2
              ? { showPubliclyIfPassed: intent.showPubliclyIfPassed }
              : undefined,
          );
          guard();
          assertCommandTarget(command, options);
          await handle.save({
            submission: "unknown",
            commands: { ...entry.commands, submit: command },
          });
          guard();
          let receipt: DanceReceipt;
          try {
            receipt = (await client.dispatchPrepared(
              command,
              signal,
            )) as DanceReceipt;
            guard();
          } catch (error) {
            guard();
            if (isDefiniteCaptureRefusal(error)) {
              const settled = await reconcileSubmissionExpiry(
                options,
                command,
                guard,
                handle,
              );
              guard();
              if (!settled) throw Error("dance_response_unknown");
            }
            throw error;
          }
          const current = await read(signal);
          guard();
          if (
            current.result.kind !== "review" ||
            receipt.commandId !== command.commandId ||
            receipt.reviewId !== entry.capture.captureId ||
            receipt.reviewId !== current.result.review.reviewId ||
            current.result.review.receipt.mediaId !== entry.upload.mediaId ||
            current.result.review.media.recordingSha256 !==
              verdictDigest(entry.upload.recordingSha256)
          )
            throw Error("dance_response_unknown");
          await handle.save({ submission: "accepted" });
          guard();
          await options.client.acknowledgeRecovery(command.commandId);
          guard();
          return { ...current, receipt };
        }
        if (view.result.kind !== "review") throw Error("dance_review_closed");
        if (intent.operation === "visibility") {
          if (
            (view.result.state !== "awaiting_review" && !renewingPass) ||
            (intent.showPubliclyIfPassed && intent.renewalToken !== view.result.review.publicationChoice?.renewalToken) ||
            view.result.review.localDenied ||
            !options.client.updateVisibility
          )
            throw Error("publication_choice_closed");
          const receipt = await options.client.updateVisibility(
            view.result.review.reviewId,
            view.result.review.revision,
            intent.showPubliclyIfPassed,
            signal,
            intent.renewalToken,
          );
          guard();
          if (receipt.reviewId !== view.result.review.reviewId)
            throw Error("dance_review_route_mismatch");
          const updated = await read(signal);
          guard();
          return { ...updated, receipt };
        }
        const receipt = await options.client.withdraw(
          view.result.review.reviewId,
          view.result.review.revision,
          signal,
        );
        guard();
        if (receipt.reviewId !== view.result.review.reviewId)
          throw Error("dance_review_route_mismatch");
        // A real immutable receipt is retained separately from canonical truth.
        // No follow-up private read is required after the local access denial.
        return {
          result: { kind: "receipt", state: receipt.state, receipt },
          receipt,
        };
      });
    },
    dispose: () => {
      disposed = true;
    },
  };
}
