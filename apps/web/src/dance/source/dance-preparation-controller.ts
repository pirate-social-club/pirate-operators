import type { DanceJourneyEntry } from "./journey-store.ts";
import { validateDanceMedia } from "./dance-upload-controller.ts";
import type { AnyDanceReview, DanceCapture } from "../capture.ts";
// Adapted from c7 dance-preparation-controller: original prepare/start/reconcile
// and closeTerminal ownership, with V5's combined reservation/consent boundary.

import {
  DanceClientError,
  isDefiniteCaptureRefusal,
  isDefiniteRefusal,
  privateAccessLost,
} from "../client.ts";
import {
  assertCapture,
  assertCurrent,
  captureTarget,
  commandTarget,
  type DanceScope,
  type DanceSourcePorts,
  danceTargetKey,
} from "./ports.ts";
import {
  danceSession,
  type DanceSession,
  type DanceCaptureContext,
  type DanceObjectivesContext,
} from "./dance-preparation-api.ts";
import { MediaHttpError } from "../../media/client.ts";
import { assertDanceReview } from "./dance-review-api.ts";
import {
  acceptedCaptureMatches,
  assertCaptureCommand,
  commandReviewId,
  isVisibilityCommand,
  requireCommandPorts,
  DanceOriginalHeldError,
  reconcileCaptureExpiry,
} from "./command-ordering.ts";
import {
  hasDanceExpiredOutcome,
  sameOriginalCommand,
  type DanceJournalEntry,
} from "../journal.ts";

/** Identity captured from the displayed private take, never a latest lookup. */
export interface PrivateDanceCompletion {
  readonly captureId: string;
  readonly captureHash: string;
  readonly commandId: string;
  readonly mediaId: string;
  readonly recordingSha256: string;
}

export type DancePreparationView =
  | {
      readonly kind: "objectives";
      readonly session: null;
      readonly context: DanceObjectivesContext;
    }
  | {
      readonly kind: "capture_ready";
      readonly session: DanceSession;
      readonly context: DanceCaptureContext;
      readonly assertCurrent: () => void;
    }
  | {
      readonly kind: "upload_recovery" | "terminal" | "expired";
      readonly session: DanceSession;
      readonly context: null;
      /** There was a recording and nobody will review it. */
      readonly unsent?: true;
    };

/** No verdict can come any more: it is final, or the time for one is past, and
 * then the server refuses it. */
const reviewOver = (review: AnyDanceReview) =>
  review.state === "expired" ||
  (review.canonical?.canonical === true && review.canonical.finality === "safe");

export function createDancePreparationController(
  options: DanceSourcePorts & {
    /** Presentation eligibility; existing original recovery never depends on it. */
    readonly assertFreshPosting?: () => void;
    /** Takes hold of the camera of a dance, here or on another song. Null
     * while it is open somewhere. */
    readonly claimLeft?: (
      scope: DanceScope,
      captureId: string,
      signal: AbortSignal,
    ) => Promise<{
      /** A recording was saved there. */
      readonly saved: boolean;
      /** Removes that recording. */
      forget(): Promise<void>;
      release(): Promise<void>;
    } | null>;
  },
) {
  let generation = 0;
  const now = options.nowMs ?? Date.now;
  const begin = (signal: AbortSignal) => {
    assertCurrent(options, signal);
    const selected = ++generation;
    return () => {
      assertCurrent(options, signal);
      if (selected !== generation) throw Error("dance_preparation_superseded");
    };
  };
  function ready(
    capture: DanceCapture,
    guard: () => void,
  ): DancePreparationView {
    assertCapture(capture, options.scope);
    const session = danceSession(capture, options.media.maximumBytes);
    if (now() >= capture.expiresAtMs)
      return { kind: "expired", session, context: null };
    return {
      kind: "capture_ready",
      session,
      context: {
        session,
        reference: {
          canonical_song_start_ms: capture.startSample / 48,
          canonical_song_end_ms:
            (capture.startSample + capture.durationSamples) / 48,
        },
      },
      assertCurrent: () => {
        guard();
        if (now() >= capture.expiresAtMs)
          throw Error("dance_preparation_capture_expired");
      },
    };
  }
  async function retained(guard: () => void) {
    if (!options.client.retained || !options.client.observe)
      throw Error("dance_source_client_port_unavailable");
    let value = await options.client.retained();
    guard();
    if (value && isVisibilityCommand(value) && options.client.putAside) {
      await options.client.putAside(value.commandId);
      guard();
      value = await options.client.retained();
      guard();
    }
    if (
      value &&
      (value.scope.accountId !== options.scope.accountId ||
        value.scope.communityId !== options.scope.communityId)
    )
      throw Error("dance_account_changed");
    return value;
  }
  /** The server refused this upload, or never answered, before any of it was
   * sent, and the take's time is over. It cannot be sent any more. */
  const neverSent = (entry: DanceJourneyEntry) =>
    entry.upload?.mediaId === null &&
    entry.upload.put === "not_started" &&
    entry.submission === "none" &&
    !!entry.capture &&
    now() >= entry.capture.expiresAtMs;
  /** A camera on another song that nobody holds any more, because its page was
   * left or its time is over, and that recorded nothing. Put it away so it does
   * not hold this song. */
  async function putAwayUnused(guard: () => void, signal: AbortSignal) {
    const left = await requireCommandPorts(options).acceptedCapture();
    guard();
    if (!left?.receiptJson || acceptedCaptureMatches(left, options)) return;
    const old = JSON.parse(left.receiptJson) as DanceCapture;
    const scope = { ...options.scope, ...captureTarget(old) };
    const over = now() >= old.expiresAtMs;
    const claim = over ? null : await options.claimLeft?.(scope, old.captureId, signal);
    guard();
    if (!over && !claim) return;
    try {
      if (claim?.saved) return;
      const entry = await options.journal.read(scope, guard);
      guard();
      if (
        entry.capture?.captureId !== old.captureId ||
        entry.captureUnknown ||
        (entry.upload && !neverSent(entry)) ||
        entry.submission !== "none"
      )
        return;
      // Both steps check all of this again under that song's own lock.
      const left = createDancePreparationController({
        ...options,
        scope,
        currentScope: () => {
          guard();
          return scope;
        },
      });
      if (!over) await left.cancelBeforeTake(signal);
      await left.closeTerminal(signal);
      guard();
    } finally {
      await claim?.release();
    }
  }
  return {
    async prepare(
      expectedTerms: string,
      signal: AbortSignal,
    ): Promise<DancePreparationView> {
      const guard = begin(signal);
      if (expectedTerms !== options.consent.termsHash)
        throw Error("dance_preparation_objectives_changed");
      return options.journal.exclusive(options.scope, guard, async (handle) => {
        const entry = handle.read(),
          original = await retained(guard);
        if (
          entry.terminal &&
          entry.capture &&
          !entry.captureUnknown &&
          entry.submission !== "unknown"
        ) {
          assertCapture(entry.capture, options.scope);
          return {
            kind: entry.terminal === "expired" ? "expired" : "terminal",
            session: danceSession(entry.capture, options.media.maximumBytes),
            context: null,
            ...(entry.upload ? { unsent: true as const } : {}),
          };
        }
        if (entry.submission !== "none" || entry.upload) {
          if (!entry.capture) throw Error("dance_original_command_missing");
          if (neverSent(entry))
            return {
              kind: "expired",
              session: danceSession(entry.capture, options.media.maximumBytes),
              context: null,
              unsent: true,
            };
          if (entry.submission === "accepted" && options.client.observe) {
            const review = await options.client.observe(
              entry.capture.captureId,
              signal,
            );
            guard();
            assertDanceReview(review, options.scope, entry.capture);
            if (reviewOver(review))
              return {
                kind: "terminal",
                session: danceSession(
                  entry.capture,
                  options.media.maximumBytes,
                ),
                context: null,
              };
          }
          return {
            kind: "upload_recovery",
            session: danceSession(entry.capture, options.media.maximumBytes),
            context: null,
          };
        }
        // Loading never replays an unknown reservation. Explicit Retry must
        // recover the old durable client command, before any different action.
        if (
          original &&
          !original.receiptJson &&
          original.targetKey !== danceTargetKey(options.scope)
        )
          throw new DanceOriginalHeldError(original);
        // Still without an answer, as it was when the request was first sent.
        if (entry.captureUnknown || (original && !original.receiptJson))
          throw new DanceClientError("dance_response_unknown", true);
        let capture = entry.capture;
        if (!capture) {
          const accepted = await requireCommandPorts(options).acceptedCapture();
          guard();
          capture = accepted ? acceptedCaptureMatches(accepted, options) : null;
          if (capture) {
            await handle.save({ capture, captureUnknown: false });
            guard();
          }
        }
        if (capture) {
          assertCapture(capture, options.scope);
          const session = danceSession(capture, options.media.maximumBytes);
          if (entry.terminal || now() >= capture.expiresAtMs)
            return {
              kind: entry.terminal === "canceled" ? "terminal" : "expired",
              session,
              context: null,
            };
        }
        // Entering the recorder from "Do this dance" reserves the capture directly.
        return {
          kind: "objectives",
          session: null,
          context: { consent: options.consent },
        };
      });
    },
    async start(
      acceptedTermsHash: string,
      signal: AbortSignal,
    ): Promise<DancePreparationView> {
      const guard = begin(signal),
        p = options.consent;
      if (p.admission !== "admitted" || acceptedTermsHash !== p.termsHash)
        throw Error("dance_terms_admission_held");
      // Before this song's lock, so that two songs never wait for each other.
      await putAwayUnused(guard, signal);
      return options.journal.exclusive(options.scope, guard, async (handle) => {
        let entry = handle.read();
        const original = await retained(guard);
        if (
          original &&
          !original.receiptJson &&
          original.targetKey !== danceTargetKey(options.scope)
        )
          throw new DanceOriginalHeldError(original);
        if (
          entry.captureUnknown ||
          entry.upload ||
          entry.submission !== "none" ||
          entry.terminal ||
          (original && !original.receiptJson)
        )
          throw Error("dance_response_unknown");
        let capture = entry.capture;
        const client = requireCommandPorts(options);
        if (!capture) {
          const accepted = await client.acceptedCapture();
          guard();
          capture = accepted ? acceptedCaptureMatches(accepted, options) : null;
          if (capture) {
            entry = await handle.save({ capture });
            guard();
          }
        }
        if (!capture) {
          const previous = await client.acceptedCapture();
          guard();
          if (previous && !acceptedCaptureMatches(previous, options)) {
            if (!previous.receiptJson)
              throw Error("dance_other_original_pending");
            const old = JSON.parse(previous.receiptJson) as DanceCapture;
            try {
              await client.releaseCompletedCapture(
                previous.commandId,
                old.captureId,
                signal,
              );
            } catch (error) {
              guard();
              if (privateAccessLost(error)) throw error;
              throw new DanceOriginalHeldError(previous, error);
            }
            guard();
          }
          // Recheck after retained/accepted reads and safe prior retirement,
          // immediately before synchronous creation of a fresh command.
          options.assertFreshPosting?.();
          const command = await client.prepareCapture(
            danceTargetKey(options.scope),
            options.scope.songKey,
            options.scope.offerId,
            options.scope.reference?.id ?? null,
            {
              accepted: true,
              version: p.version,
              termsHash: p.termsHash,
              publicityPolicyHash: p.publicityPolicyHash,
            },
          );
          guard();
          assertCaptureCommand(command, options);
          await handle.save({
            captureUnknown: true,
            commands: { ...entry.commands, capture: command },
          });
          guard();
          try {
            capture = (await client.dispatchPrepared(
              command,
              signal,
            )) as DanceCapture;
            guard();
            assertCapture(capture, options.scope);
            entry = await handle.save({ capture, captureUnknown: false });
            guard();
            await options.client.acknowledgeRecovery(command.commandId);
            guard();
          } catch (e) {
            // A definite server expiry is distinguishable; auth/transport
            // refusal does not discard a potentially accepted reservation.
            if (isDefiniteCaptureRefusal(e)) {
              const settled = await reconcileCaptureExpiry(
                options,
                command,
                guard,
                handle,
              );
              guard();
              if (!settled) throw Error("dance_response_unknown");
            }
            throw e;
          }
        }
        assertCapture(capture, options.scope);
        if (
          capture.consent?.version !== p.version ||
          capture.consent.termsHash !== p.termsHash ||
          capture.consent.publicityPolicyHash !== p.publicityPolicyHash
        )
          throw Error("dance_preparation_objectives_changed");
        return ready(capture, guard);
      });
    },
    async recover(
      expectedTerms: string,
      signal: AbortSignal,
    ): Promise<DancePreparationView> {
      const guard = begin(signal);
      return options.journal.exclusive(options.scope, guard, async (handle) => {
        const entry = handle.read(),
          client = requireCommandPorts(options);
        let capture = entry.capture;
        if (capture && (entry.upload || entry.submission !== "none"))
          return {
            kind: "upload_recovery",
            session: danceSession(capture, options.media.maximumBytes),
            context: null,
          };
        let command: DanceJournalEntry | null = entry.commands?.capture
          ? await client.command(entry.commands.capture.commandId)
          : await retained(guard);
        guard();
        if (
          entry.commands?.capture &&
          (!command || !sameOriginalCommand(command, entry.commands.capture))
        )
          throw Error("dance_original_command_changed");
        if (!command) command = await client.acceptedCapture();
        guard();
        if (command?.path === "captures") {
          const settled = await reconcileCaptureExpiry(
            options,
            command,
            guard,
            handle,
          );
          if (settled)
            throw new DanceClientError(settled.code, false, settled.status);
        }
        if (!capture && command?.path === "captures") {
          if (command.receiptJson && !command.targetKey) {
            capture = acceptedCaptureMatches(command, options);
            if (!capture) throw Error("dance_other_original_pending");
          } else {
            assertCaptureCommand(command, options);
            await handle.save({
              captureUnknown: true,
              commands: { ...entry.commands, capture: command },
            });
            guard();
            try {
              capture = (await client.dispatchPrepared(
                command,
                signal,
              )) as DanceCapture;
              guard();
            } catch (error) {
              guard();
              if (isDefiniteCaptureRefusal(error)) {
                const settled = await reconcileCaptureExpiry(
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
          }
        }
        if (!capture) throw Error("dance_legacy_original_missing");
        assertCapture(capture, options.scope);
        await handle.save({ capture, captureUnknown: false });
        guard();
        if (
          command?.path === "captures" &&
          (command.receiptJson || command.targetKey)
        ) {
          await options.client.acknowledgeRecovery(command!.commandId);
          guard();
        }
        if (capture.termsHash !== expectedTerms)
          throw Error("dance_preparation_objectives_changed");
        return {
          kind: "objectives",
          session: null,
          context: { consent: options.consent },
        };
      });
    },
    async closeTerminal(
      signal: AbortSignal,
      displayed?: PrivateDanceCompletion,
    ): Promise<void> {
      const expected = displayed ? Object.freeze({ ...displayed }) : null;
      const guard = begin(signal);
      await options.journal.exclusive(options.scope, guard, async (handle) => {
        const sameDisplayed = () => {
          if (!expected) return;
          const value = handle.read(),
            c = value.capture,
            u = value.upload,
            command = value.commands?.capture;
          if (
            !c ||
            c.version !== "pirate.dance/2" ||
            c.publication.kind !== "private" ||
            c.captureId !== expected.captureId ||
            c.captureHash !== expected.captureHash ||
            c.consent?.receiptId !== expected.commandId ||
            command?.commandId !== expected.commandId ||
            !u ||
            u.mediaId !== expected.mediaId ||
            u.recordingSha256 !== expected.recordingSha256
          )
            throw Error("dance_private_completion_changed");
          assertCapture(c, options.scope);
          assertCaptureCommand(command, options);
        };
        // Check under the SAME lock that protects status/archive/reset. A view
        // of A cannot select B merely because B became the current journey.
        sameDisplayed();
        const entry = handle.read(),
          original = await retained(guard);
        sameDisplayed();
        if (expected) {
          const command = await requireCommandPorts(options).command(
            expected.commandId,
          );
          guard();
          sameDisplayed();
          if (
            !command?.receiptJson ||
            !entry.commands?.capture ||
            !sameOriginalCommand(command, entry.commands.capture)
          )
            throw Error("dance_original_command_changed");
          const receipt = JSON.parse(command.receiptJson) as DanceCapture;
          assertCapture(receipt, options.scope);
          if (
            receipt.version !== "pirate.dance/2" ||
            receipt.publication.kind !== "private" ||
            receipt.captureId !== expected.captureId ||
            receipt.captureHash !== expected.captureHash ||
            receipt.consent?.receiptId !== expected.commandId
          )
            throw Error("dance_original_command_changed");
        }
        if (!entry.capture)
          throw Error("dance_preparation_resolution_unproven");
        if (
          entry.captureUnknown ||
          entry.submission === "unknown" ||
          (original &&
            !original.receiptJson &&
            !hasDanceExpiredOutcome(original))
        )
          throw Error("dance_preparation_resolution_unproven");
        if (entry.submission === "accepted") {
          if (!entry.capture || !options.client.observe)
            throw Error("dance_preparation_resolution_unproven");
          const review = await options.client.observe(
            entry.capture.captureId,
            signal,
          );
          guard();
          assertDanceReview(review, options.scope, entry.capture);
          if (!reviewOver(review))
            throw Error("dance_preparation_resolution_unproven");
        } else if (
          entry.upload &&
          entry.terminal !== "expired" &&
          !neverSent(entry)
        ) {
          if (!entry.capture || !entry.upload.mediaId)
            throw Error("dance_preparation_resolution_unproven");
          const status = await options.media.status(
            entry.capture,
            entry.upload.mediaId,
            signal,
          );
          guard();
          const privateReady =
            entry.capture.version === "pirate.dance/2" &&
            entry.capture.publication.kind === "private" &&
            status.state === "ready";
          if (privateReady) {
            if (!expected) throw Error("dance_preparation_resolution_unproven");
            sameDisplayed();
            assertCapture(entry.capture, options.scope);
            validateDanceMedia(
              status,
              danceSession(entry.capture, options.media.maximumBytes),
              entry.upload.recordingSha256,
              entry.upload.mediaId,
            );
          } else if (
            status.id !== entry.upload.mediaId ||
            status.purpose !== "private-review" ||
            !["expired", "withdrawn", "revoked"].includes(status.state)
          )
            throw Error("dance_preparation_resolution_unproven");
        } else if (
          entry.capture &&
          !entry.terminal &&
          now() < entry.capture.expiresAtMs
        )
          throw Error("dance_preparation_resolution_unproven");
        sameDisplayed();
        if (entry.capture) {
          await handle.archive();
          guard();
        }
        sameDisplayed();
        await options.client.resetDefiniteCapture(entry.capture?.captureId);
        guard();
        await handle.save({
          capture: null,
          upload: null,
          terminal: null,
          submission: "none",
          commands: undefined,
        });
        guard();
      });
    },
    /**
     * Puts away the dance that is in the way: this song's own, or the one of
     * another song. The server is asked first. A dance that it has is freed
     * here and reported as sent; without an answer everything stays.
     */
    async discard(signal: AbortSignal): Promise<"discarded" | "sent"> {
      const guard = begin(signal),
        client = requireCommandPorts(options);
      const held = await retained(guard);
      const open = !!held && !held.receiptJson && !hasDanceExpiredOutcome(held);
      let refused: DanceJournalEntry | null = null;
      if (open && held.path === "captures") {
        // Whether the server has this reservation is not known. The same
        // request again says so, and never makes a second one.
        try {
          await client.dispatchPrepared(held, signal);
        } catch (error) {
          guard();
          // Nothing was recorded for it yet, so any clear no closes it.
          if (!isDefiniteRefusal(error)) throw error;
          refused = held;
        }
        guard();
      }
      if (refused) {
        if (refused.targetKey) {
          const command = refused;
          await options.journal.exclusive(
            { ...options.scope, ...commandTarget(command) },
            guard,
            async (handle) => {
              const entry = handle.read();
              if (
                entry.captureUnknown &&
                entry.commands?.capture?.commandId === command.commandId
              )
                await handle.save({ captureUnknown: false, commands: undefined });
              guard();
            },
          );
        }
        await options.client.putAside?.(refused.commandId);
        await options.client.acknowledgeRecovery(refused.commandId);
        guard();
        return "discarded";
      }
      if (open && held.subject.startsWith("withdraw:")) {
        // Asked for already and not answered: the same request again says how
        // it ended. A clear no lets go of it, and the dance stays sent.
        let ended: "discarded" | "sent" = "discarded";
        try {
          await options.client.recover(signal);
        } catch (error) {
          guard();
          if (!isDefiniteRefusal(error)) throw error;
          ended = "sent";
        }
        guard();
        await options.client.resetDefiniteCapture(commandReviewId(held)!, true);
        guard();
        return ended;
      }
      const wanted = open && held.path !== "captures" ? commandReviewId(held) : null;
      const accepted = await client.acceptedCapture();
      guard();
      const own = (await options.journal.read(options.scope, guard)).capture;
      guard();
      const old = [
        ...(open && held.path === "captures" ? [] : [own]),
        accepted?.receiptJson
          ? (JSON.parse(accepted.receiptJson) as DanceCapture)
          : null,
      ].find((capture) => capture && (!wanted || capture.captureId === wanted));
      if (!old) {
        if (open) throw Error("dance_response_unknown");
        return "discarded";
      }
      const scope = { ...options.scope, ...captureTarget(old) };
      assertCapture(old, scope);
      const claim = await options.claimLeft?.(scope, old.captureId, signal);
      guard();
      if (options.claimLeft && !claim) throw Error("dance_open_elsewhere");
      try {
        return await options.journal.exclusive(scope, guard, async (handle) => {
          const entry = handle.read();
          const here = entry.capture
            ? entry.capture.captureId === old.captureId
            : entry.captureUnknown;
          const submitted = async () => {
            if (!options.client.observe)
              throw Error("dance_source_client_port_unavailable");
            try {
              const review = await options.client.observe(old.captureId, signal);
              guard();
              assertDanceReview(review, scope, old);
              return true;
            } catch (error) {
              guard();
              if (error instanceof DanceClientError && error.code === "dance_not_found")
                return false;
              throw error;
            }
          };
          let sent = await submitted();
          const mediaId = here ? entry.upload?.mediaId : null;
          if (!sent && mediaId) {
            try {
              const status = await options.media.withdraw(old, mediaId, signal);
              guard();
              if (
                status.id !== mediaId ||
                !["expired", "withdrawn", "revoked"].includes(status.state)
              )
                throw Error("dance_preparation_resolution_unproven");
            } catch (error) {
              guard();
              const code = error instanceof MediaHttpError ? error.code : null;
              // A submission arrived in the meantime, so the server keeps it.
              if (code === "media_submitted") {
                sent = await submitted();
                if (!sent) throw error;
              }
              // The server no longer keeps it.
              else if (code !== "media_not_found") throw error;
            }
          }
          if (!sent) sent = await submitted();
          if (!sent) await claim?.forget();
          guard();
          if (here && !sent) {
            // Nothing to save when an earlier try came as far as the archive.
            if (
              !entry.capture ||
              entry.captureUnknown ||
              entry.submission !== "none"
            ) {
              await handle.save({
                capture: old,
                captureUnknown: false,
                submission: "none",
              });
              guard();
            }
            await handle.archive();
            guard();
          } else if (here && entry.submission === "unknown") {
            await handle.save({ submission: "accepted" });
            guard();
          }
          await options.client.resetDefiniteCapture(old.captureId, true);
          guard();
          if (here && !sent) {
            await handle.save({
              capture: null,
              upload: null,
              terminal: null,
              submission: "none",
              commands: undefined,
            });
            guard();
          }
          return sent ? "sent" : "discarded";
        });
      } finally {
        await claim?.release();
      }
    },
    /** Whether there was a reservation to cancel. */
    async cancelBeforeTake(signal: AbortSignal): Promise<boolean> {
      const guard = begin(signal);
      return options.journal.exclusive(options.scope, guard, async (handle) => {
        const entry = handle.read(),
          original = await retained(guard);
        if (
          entry.captureUnknown ||
          entry.upload ||
          entry.submission !== "none" ||
          (original && !original.receiptJson)
        )
          throw Error("dance_response_unknown");
        if (!entry.capture) return false;
        await handle.save({ terminal: "canceled" });
        guard();
        return true;
      });
    },
  };
}
