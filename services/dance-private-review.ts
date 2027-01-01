/** Private-v2 submission, blind operator queue/detail projection, withdrawal,
 * and private playback authority.
 *
 * Spec 021 §15.3–15.5 & December 2 ruling:
 * - Pre-Submit eligibility remains bounded by capture/session expiry
 *   (capture.expiresAtMs), unsubmitted media expiry, and sealedAtMs + 7 days.
 * - reviewDeadlineMs = sealedAtMs + 604800000 (7 days from server upload seal).
 * - After a timely Submit, review access uses reviewDeadlineMs; short capture
 *   expiry never terminates an otherwise valid pending review.
 * - showPubliclyIfPassed records future public video release consent only;
 *   authorized non-self operator private preview works for both true and false.
 * - Operator queue and operator detail emit only a minimal blind projection
 *   omitting participant accountId, wallet, consent, and video release choice.
 */
import { zeroHash, type Address, type Hex } from "viem";
import {
  bytes32,
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  integer,
  object,
} from "../packages/community/common.ts";
import { mediaCapacity } from "../packages/community-media/repository.ts";
import { logUnnamedError } from "../packages/community/unnamed-error-log.ts";
import { VIDEO_CONSENT } from "../packages/community-media/contracts.ts";
import { captureNativeBusiness } from "../packages/community/native-business-binding.ts";
import type {
  MediaActor,
  MediaRecord,
} from "../packages/community-media/contracts.ts";
import {
  parseDanceCaptureV2,
  type PrivateCaptureV2,
} from "../packages/dance/capture-v2.ts";
import {
  DANCE_SOURCE,
  REVIEW_WINDOW_MS,
  type DanceCanonicalEvidence,
  type DanceDecisionIntent,
  type DanceFence,
  type DanceMediaBinding,
  type DanceMediaSubmissionReceipt,
  type DanceOperatorDisclosure,
  type DanceOperatorQueue,
  type DanceOperatorReview,
  type DancePublicationChoiceStatus,
  type DancePublicVerdict,
  type DancePublicVerdictsPage,
  type DanceReceipt,
  type DanceReview,
  type DanceVerdict,
  type DecisionIntentPreimage,
  type ReviewerContext,
} from "../packages/dance/contracts.ts";
import {
  MEDIA_VERSION,
} from "../packages/community-media/contracts.ts";
import {
  MediaError,
  NO_LIMIT,
  PUBLIC_RETENTION_MS,
  SONG_CLIP_POLICY,
  sha256 as mediaSha256,
} from "../packages/community-media/validation.ts";
import {
  decisionEvidencePreimage,
  decisionIntegrityHash,
} from "../packages/dance/intent.ts";
import {
  sameDanceTarget,
  type DanceProductionTarget,
} from "../packages/dance/production.ts";
import { DANCE_DB_NOW, DanceStore } from "../packages/dance/store.ts";
import { danceId, validateFence } from "../packages/dance/validation.ts";
import { danceHold } from "./community-video-publication.ts";
import type { CommunityMedia } from "./community-media.ts";
import type { createDancePrivateCatalogue } from "./dance-private-catalogue.ts";
import {
  DancePrivateRequestSession,
  type DancePrivateActor,
} from "./dance-private-session.ts";
import type { DancePrivateVerdictPublisher } from "./dance-private-verdict-publisher.ts";
import type { DanceSource3Bindings } from "./dance-source3-bindings.ts";
import { classifyDanceGuardRefusal } from "./dance-guard-refusal.ts";

export type DancePrivateReview = DanceReview<PrivateCaptureV2>;

const UUID_RE =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function targetOfCapture(c: PrivateCaptureV2): DanceProductionTarget {
  return {
    communityId: c.communityId,
    songKey: c.songKey,
    songRevision: c.songRevision,
    audioSha256: c.audioSha256,
    reference: c.reference
      ? { id: c.reference.id, revision: c.reference.revision }
      : null,
    offerId: c.offer?.offerId ?? null,
  };
}

function checkedFences(fences: readonly DanceFence[]): DanceFence[] {
  insist(
    Array.isArray(fences) && fences.length > 0,
    "dance_private_fence_missing",
    503,
  );
  return fences.map(validateFence);
}

/** Explicit minimal blind projection for operator queue and operator detail.
 * Deliberately excludes capture.learner (accountId/wallet), learner consent
 * receipt, and receipt.showPubliclyIfPassed. Includes versioned operator
 * reviewDisclosure only when verdict publication and admitted reviewer consent
 * are configured. */
export function projectOperatorReview(
  review: DancePrivateReview,
  reviewDisclosure?: DanceOperatorDisclosure,
): DanceOperatorReview {
  return {
    version: "pirate.dance-operator-review/1",
    reviewId: review.reviewId,
    revision: review.revision,
    communityId: review.capture.communityId,
    songKey: review.capture.songKey,
    songRevision: review.capture.songRevision,
    audioSha256: review.capture.audioSha256,
    reference: review.capture.reference
      ? {
          id: review.capture.reference.id,
          revision: review.capture.reference.revision,
        }
      : null,
    offerId: review.capture.offer?.offerId ?? null,
    startSample: review.capture.startSample,
    durationSamples: review.capture.durationSamples,
    rubricText: review.capture.rubricText,
    mediaId: review.receipt.mediaId,
    reviewDeadlineMs: review.receipt.reviewDeadlineMs,
    state: "awaiting_review",
    ...(reviewDisclosure ? { reviewDisclosure } : {}),
  };
}

const DEFINITE_RELEASE_DENIAL_CODES = new Set([
  "media_account_inactive",
  "media_wrong_community",
  "media_not_found",
  "media_unavailable",
  "media_song_revision_changed",
  "media_public_posting_not_permitted",
  "derivative_video_blocked",
  "dance_private_account_changed",
  "dance_publication_changed",
  "dance_publication_quarantined",
  "dance_media_unavailable",
  "dance_release_source_unavailable",
  "dance_release_source_missing",
  "dance_release_source_corrupt",
  "review_locally_denied",
]);

function classifyReleaseError(error: unknown): {
  kind: "not_permitted" | "transient";
  code: string;
} {
  // The media service says this only of a blocked author, and a block can end.
  if (error instanceof MediaError && error.code === "media_account_inactive")
    return { kind: "transient", code: error.code };
  if (error instanceof CommunityError || error instanceof MediaError) {
    if (DEFINITE_RELEASE_DENIAL_CODES.has(error.code))
      return { kind: "not_permitted", code: error.code };
    if ([403, 404, 410].includes(error.status))
      return { kind: "not_permitted", code: error.code };
    return { kind: "transient", code: error.code };
  }
  const code =
    error instanceof Error && error.message
      ? error.message
      : "release_transient_error";
  return { kind: "transient", code };
}

type ReleaseRow = {
  review_id: string;
  release_state: DancePublicationChoiceStatus["releaseState"];
  released_media_id: string | null;
  staged_media_id: string | null;
  staged_rendition_key: string | null;
  attempt_count: number;
  reason: string | null;
};

const TERMINAL_NON_RELEASE_STATES = new Set<
  DancePublicationChoiceStatus["releaseState"]
>(["not_applicable", "private_kept", "not_permitted"]);

/** Single deterministic UUID per (communityId, reviewId, verdictCommandId) so
 * every staging generation shares one R2 prefix (`media.prefix(releasedId)`),
 * matching CommunityMedia's own prefix-list erasure model. */
function deterministicReleaseMediaId(
  communityId: string,
  reviewId: string,
  verdictCommandId: string,
): string {
  const h = hashJson({
    schema: "pirate.dance-release-media-id/1",
    communityId,
    reviewId,
    verdictCommandId,
  }).slice(2);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function stagedRenditionKey(
  prefix: string,
  generation: number,
  claim: string,
): string {
  return `${prefix}rendition/g${String(generation).padStart(12, "0")}-${claim}.mp4`;
}

function parseStagedGeneration(prefix: string, key: string): number | null {
  if (!key.startsWith(prefix)) return null;
  const match = /^rendition\/g(\d{12})-[a-f0-9-]+\.mp4$/.exec(
    key.slice(prefix.length),
  );
  return match ? Number(match[1]) : null;
}

async function resolvePrivateActor(
  db: D1Database,
  accountId: string,
): Promise<DancePrivateActor | null> {
  const row = await db
    .prepare(
      `SELECT a.account_id,a.author_id,b.binding_id,b.subject
       FROM community_accounts a
       JOIN credential_bindings b ON b.account_id=a.account_id
       WHERE a.account_id=? AND b.namespace='moss' AND b.network=6343
       ORDER BY b.created_at DESC LIMIT 1`,
    )
    .bind(accountId)
    .first<{
      account_id: string;
      author_id: Hex;
      binding_id: string;
      subject: Address;
    }>();
  if (!row) return null;
  return {
    accountId: row.account_id,
    authorId: row.author_id,
    bindingId: row.binding_id,
    wallet: row.subject,
  };
}

async function loadPrivateReview(
  store: DanceStore,
  db: D1Database,
  communityId: Hex,
  reviewId: string,
): Promise<DancePrivateReview> {
  const raw = (await store.review(reviewId)) as unknown as DanceReview<unknown>;
  const capture = parseDanceCaptureV2(raw.capture, true);
  insist(
    capture.communityId === communityId &&
      capture.publication.kind === "private" &&
      capture.canonical === null,
    "dance_not_found",
    404,
  );
  const receipt = raw.receipt;
  insist(
    receipt.submissionId === reviewId &&
      receipt.communityId === communityId &&
      receipt.accountId === capture.learner.accountId &&
      typeof receipt.sealedAtMs === "number" &&
      Number.isSafeInteger(receipt.sealedAtMs) &&
      receipt.reviewDeadlineMs === receipt.sealedAtMs + REVIEW_WINDOW_MS &&
      typeof receipt.showPubliclyIfPassed === "boolean",
    "dance_private_review_corrupt",
    503,
  );
  const [visRow, releaseRow] = await Promise.all([
    db
      .prepare(
        `SELECT show_publicly_if_passed,choice_revision
         FROM dance_private_visibility
         WHERE review_id=? AND community_id=?`,
      )
      .bind(reviewId, communityId)
      .first<{ show_publicly_if_passed: number; choice_revision: number }>(),
    db
      .prepare(
        `SELECT show_publicly_if_passed,choice_revision,release_state,released_media_id,reason
         FROM dance_private_video_releases
         WHERE review_id=? AND community_id=?`,
      )
      .bind(reviewId, communityId)
      .first<{
        show_publicly_if_passed: number;
        choice_revision: number;
        release_state: DancePublicationChoiceStatus["releaseState"];
        released_media_id: string | null;
        reason: string | null;
      }>(),
  ]);
  const closed =
    raw.state !== "awaiting_review" ||
    raw.localDenied ||
    raw.decision !== null ||
    raw.canonical !== null;
  const snapshot = raw.decision?.preimage.publicationChoiceSnapshot;
  const publicationChoice: DancePublicationChoiceStatus = {
    showPubliclyIfPassed: releaseRow
      ? releaseRow.show_publicly_if_passed === 1
      : snapshot
        ? snapshot.showPubliclyIfPassed
        : visRow
          ? visRow.show_publicly_if_passed === 1
          : Boolean(receipt.showPubliclyIfPassed),
    revision: releaseRow
      ? releaseRow.choice_revision
      : snapshot
        ? snapshot.choiceRevision
        : visRow
          ? visRow.choice_revision
          : 1,
    closed,
    releaseState: releaseRow ? releaseRow.release_state : "pending",
    releasedMediaId: releaseRow ? releaseRow.released_media_id : null,
    reason: releaseRow ? releaseRow.reason : null,
  };
  if (publicationChoice.releaseState === "released" && publicationChoice.releasedMediaId) {
    const row=await db.prepare("SELECT state FROM community_media WHERE community_id=? AND id=?")
      .bind(communityId,publicationChoice.releasedMediaId).first<{state:string}>();
    if (row?.state !== "ready") {
      publicationChoice.releaseState = row?.state === "publishing" ? "pending" : "not_permitted";
      publicationChoice.releasedMediaId = null;
    }
  }
  return {
    ...raw,
    capture: capture as PrivateCaptureV2,
    decision: raw.decision ?? null,
    canonical: raw.canonical ?? null,
    publicationChoice,
  };
}

async function reviewHold(db: D1Database, review: DancePrivateReview) {
  const { communityId, learner } = review.capture;
  const marker = await danceHold(db, communityId, review.reviewId);
  const { hold } = marker;
  if (!hold) return { ...marker, token: undefined };
  insist(hold.accountId === learner.accountId && hold.wallet === learner.wallet &&
    hold.mediaId === review.receipt.mediaId && hold.mediaRevision === review.receipt.mediaRevision &&
    hold.digest === review.media.recordingSha256 && hold.choiceRevision === review.publicationChoice?.revision,
    "community_return_dance_changed", 503);
  const token = hashJson({ key: marker.key, hold, revision: review.revision });
  return { ...marker, token };
}

function canRenewPass(review: DancePrivateReview) {
  const choice = review.publicationChoice;
  return !review.localDenied && review.canonical?.canonical && review.canonical.finality === "safe" &&
    review.canonical.verdict === "pass" && !review.canonical.removed &&
    choice?.releaseState === "pending" && choice.showPubliclyIfPassed &&
    (review.decision?.preimage.publicationChoiceSnapshot?.showPubliclyIfPassed ?? review.receipt.showPubliclyIfPassed);
}

class DanceDecisionReconciler {
  private readonly db: D1Database;
  private readonly store: DanceStore;
  private readonly catalogue: ReturnType<typeof createDancePrivateCatalogue>;
  private readonly media: CommunityMedia;
  private readonly communityId: Hex;
  private readonly now?: () => number;
  private readonly verdictPublisher?: DancePrivateVerdictPublisher;

  constructor(input: {
    db: D1Database;
    store: DanceStore;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    media: CommunityMedia;
    communityId: Hex;
    now?: () => number;
    verdictPublisher?: DancePrivateVerdictPublisher;
  }) {
    this.db = input.db;
    this.store = input.store;
    this.catalogue = input.catalogue;
    this.media = input.media;
    this.communityId = input.communityId;
    this.now = input.now;
    this.verdictPublisher = input.verdictPublisher;
  }

  async clockNow(): Promise<number> {
    return this.now ? this.now() : this.store.now();
  }

  async reconcileVerdictPublication(reviewId: string) {
    insist(this.verdictPublisher, "dance_v2_verdict_unavailable", 503);
    const review = await loadPrivateReview(
      this.store,
      this.db,
      this.communityId,
      reviewId,
    );
    if (!review.decision || review.canonical?.canonical) return;
    const now = await this.clockNow();
    const evidence = await this.verdictPublisher.publish({
      review,
      intent: review.decision,
      verdict: review.decision.preimage.verdict,
      committedAtMs: Math.max(now, review.decision.preimage.intentAcceptedAtMs),
    });
    insist(
      evidence.version === DANCE_SOURCE &&
        evidence.verification === "coordinator-validated/1" &&
        evidence.commandId === review.decision.commandId &&
        evidence.submissionId === review.reviewId &&
        evidence.intentIntegrityHash === review.decision.localIntegrityHash &&
        evidence.verdict === review.decision.preimage.verdict &&
        evidence.canonical === true &&
        evidence.removed === false,
      "dance_verdict_evidence_invalid",
      503,
    );
    await this.store.observe(review.reviewId, review.decision, evidence);
  }

  /** Idempotently and resumably reconciles the separate ordinary public-feed
   * video Post after a canonical Pass verdict with showPubliclyIfPassed === true.
   * All attempts for (reviewId, verdictCommandId) share one deterministic
   * releasedId prefix (`media.prefix(releasedId)`) with monotonically numbered
   * generation keys (`rendition/g<gen>-<claim>.mp4`):
   * - Active-state cleanup only sweeps keys with generation <= a D1-disarmed
   *   generation bound, so a delayed cleanup can never delete a newer writer's
   *   live or winning rendition.
   * - Terminal-state cleanup sweeps the entire prefix via `bucket.list` while
   *   preserving only the committed renditionKey (if any), so any late/delayed
   *   `put` from a displaced crashed writer is still discovered and removed on
   *   subsequent reconciliation without requiring that writer to resume. */
  async reconcileVideoRelease(reviewId: string): Promise<void> {
    const loadReleaseRow = () =>
      this.db
        .prepare(
          `SELECT review_id,release_state,released_media_id,staged_media_id,staged_rendition_key,attempt_count,reason
           FROM dance_private_video_releases
           WHERE review_id=? AND community_id=?`,
        )
        .bind(reviewId, this.communityId)
        .first<ReleaseRow>();

    const review = await loadPrivateReview(
      this.store,
      this.db,
      this.communityId,
      reviewId,
    );
    if (!review.decision) return;

    const verdictCommandId = review.decision.commandId;
    const snapshot = review.decision.preimage.publicationChoiceSnapshot ?? {
      showPubliclyIfPassed: Boolean(review.receipt.showPubliclyIfPassed),
      choiceRevision: 1,
    };
    const learnerActor = { accountId: review.capture.learner.accountId };
    const releaseRequestId = `dance-release:${review.reviewId}:${verdictCommandId}`;
    const releasedId = deterministicReleaseMediaId(
      this.communityId,
      review.reviewId,
      verdictCommandId,
    );
    const releasePrefix = this.media.prefix(releasedId);

    const loadReleaseSnapshot = async (): Promise<{
      release: ReleaseRow | null;
      committed: {
        id: string;
        state: string;
        body: string;
      } | null;
    }> => {
      const row = await this.db
        .prepare(
          `SELECT
             r.review_id,
             r.release_state,
             r.released_media_id,
             r.staged_media_id,
             r.staged_rendition_key,
             r.attempt_count,
             r.reason,
             m.id AS media_id,
             m.state AS media_state,
             m.body AS media_body
           FROM (SELECT 1) AS _snap
           LEFT JOIN dance_private_video_releases r
             ON r.review_id=? AND r.community_id=?
           LEFT JOIN community_media m
             ON m.community_id=? AND m.account_id=? AND m.request_id=?`,
        )
        .bind(
          reviewId,
          this.communityId,
          this.communityId,
          learnerActor.accountId,
          releaseRequestId,
        )
        .first<{
          review_id: string | null;
          release_state: DancePublicationChoiceStatus["releaseState"] | null;
          released_media_id: string | null;
          staged_media_id: string | null;
          staged_rendition_key: string | null;
          attempt_count: number | null;
          reason: string | null;
          media_id: string | null;
          media_state: string | null;
          media_body: string | null;
        }>();
      const release: ReleaseRow | null =
        row && row.review_id && row.release_state
          ? {
              review_id: row.review_id,
              release_state: row.release_state,
              released_media_id: row.released_media_id,
              staged_media_id: row.staged_media_id,
              staged_rendition_key: row.staged_rendition_key,
              attempt_count: row.attempt_count ?? 0,
              reason: row.reason,
            }
          : null;
      const committed =
        row && row.media_id && row.media_state && row.media_body
          ? {
              id: row.media_id,
              state: row.media_state,
              body: row.media_body,
            }
          : null;
      return { release, committed };
    };

    const loadLatestCanonicalPassObservation = async (
      expectedCommandId: string,
      expectedIntegrityHash: string,
    ): Promise<{
      observationId: string;
      commandId: string;
      evidenceJson: string;
    } | null> => {
      const row = await this.db
        .prepare(
          `SELECT observation_id,command_id,evidence_json
           FROM dance_chain_observations
           WHERE review_id=?
           ORDER BY rowid DESC LIMIT 1`,
        )
        .bind(review.reviewId)
        .first<{
          observation_id: string;
          command_id: string;
          evidence_json: string;
        }>();
      if (!row || row.command_id !== expectedCommandId) return null;
      let parsed: DanceCanonicalEvidence;
      try {
        parsed = JSON.parse(row.evidence_json) as DanceCanonicalEvidence;
      } catch {
        return null;
      }
      if (
        parsed.canonical !== true ||
        parsed.removed !== false ||
        parsed.verdict !== "pass" ||
        parsed.commandId !== expectedCommandId ||
        parsed.submissionId !== review.reviewId ||
        parsed.intentIntegrityHash !== expectedIntegrityHash
      )
        return null;
      return {
        observationId: row.observation_id,
        commandId: row.command_id,
        evidenceJson: row.evidence_json,
      };
    };

    /** Generation-bounded sweep for non-terminal states: deletes ONLY objects
     * under `releasePrefix` whose parsed generation is <= `maxGenerationInclusive`.
     * Because callers only invoke this after D1 has disarmed all generations
     * <= `maxGenerationInclusive`, a delayed sweep can never touch any newer
     * writer's live or winning key (generation > `maxGenerationInclusive`). */
    const sweepDisarmedPrefix = async (
      maxGenerationInclusive: number,
      bestEffort: boolean,
    ) => {
      if (maxGenerationInclusive < 1) return;
      let cursor: string | undefined;
      do {
        const page = await this.media.ports.bucket.list({
          prefix: releasePrefix,
          cursor,
        });
        const stale = page.objects
          .map((o) => o.key)
          .filter((key) => {
            const gen = parseStagedGeneration(releasePrefix, key);
            return gen !== null && gen <= maxGenerationInclusive;
          });
        if (stale.length > 0) {
          try {
            await this.media.ports.bucket.delete(stale);
          } catch (error) {
            if (!bestEffort) throw error;
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    };

    /** Sweeps `releasePrefix` while preserving a verified non-empty winning
     * rendition key. Refuses to delete anything if `winnerKey` is missing or
     * outside `releasePrefix`. */
    const sweepPrefixKeepingWinner = async (
      winnerKey: string,
      bestEffort: boolean,
    ) => {
      insist(
        typeof winnerKey === "string" &&
          winnerKey.startsWith(releasePrefix) &&
          winnerKey.length > releasePrefix.length,
        "dance_release_winner_inconsistent",
        503,
      );
      let cursor: string | undefined;
      do {
        const page = await this.media.ports.bucket.list({
          prefix: releasePrefix,
          cursor,
        });
        const orphans = page.objects
          .map((o) => o.key)
          .filter((key) => key !== winnerKey);
        if (orphans.length > 0) {
          try {
            await this.media.ports.bucket.delete(orphans);
          } catch (error) {
            if (!bestEffort) throw error;
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    };

    /** Whole-prefix deletion reserved exclusively for a confirmed terminal
     * non-release (`not_applicable`, `private_kept`, `not_permitted`) verified
     * with absent `community_media` in one atomic joined SQL snapshot. */
    const sweepConfirmedNonReleasePrefix = async (bestEffort: boolean) => {
      let cursor: string | undefined;
      do {
        const page = await this.media.ports.bucket.list({
          prefix: releasePrefix,
          cursor,
        });
        const orphans = page.objects.map((o) => o.key);
        if (orphans.length > 0) {
          try {
            await this.media.ports.bucket.delete(orphans);
          } catch (error) {
            if (!bestEffort) throw error;
          }
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    };

    /** Centralized terminal-state reconciliation over a single consistent
     * joined SQL read (`dance_private_video_releases` LEFT JOIN `community_media`).
     * - If a winning public Post exists, requires a verified renditionKey and
     *   preserves it while sweeping only other keys under `releasePrefix`.
     * - If `release_state === 'released'` with missing/inconsistent media row
     *   or missing renditionKey, fails retryably (503) WITHOUT deleting R2.
     * - Performs whole-prefix deletion ONLY on a confirmed terminal non-release
     *   (`not_applicable`, `private_kept`, `not_permitted`) with no media row. */
    const reconcileTerminalSnapshot = async (
      bestEffort: boolean,
    ): Promise<
      { terminal: true } | { terminal: false; release: ReleaseRow | null }
    > => {
      const snap = await loadReleaseSnapshot();
      if (snap.committed) {
        if (
          snap.release?.release_state === "released" &&
          snap.release.released_media_id &&
          snap.release.released_media_id !== snap.committed.id
        ) {
          throw new CommunityError("dance_release_winner_inconsistent", 503);
        }
        let parsed: MediaRecord;
        try {
          parsed = JSON.parse(snap.committed.body) as MediaRecord;
        } catch {
          throw new CommunityError("dance_release_winner_inconsistent", 503);
        }
        const now = await this.clockNow();
        if (
          snap.release?.release_state !== "released" ||
          snap.release.released_media_id !== snap.committed.id ||
          snap.release.staged_media_id !== null ||
          snap.release.staged_rendition_key !== null
        ) {
          await this.db
            .prepare(
              `INSERT INTO dance_private_video_releases
                (review_id,community_id,account_id,verdict_command_id,choice_revision,show_publicly_if_passed,release_state,released_media_id,staged_media_id,staged_rendition_key,attempt_count,reason,recorded_at_ms)
               VALUES(?,?,?,?,?,?,'released',?,NULL,NULL,1,NULL,?)
               ON CONFLICT(review_id) DO UPDATE SET
                 release_state='released',
                 released_media_id=excluded.released_media_id,
                 staged_media_id=NULL,
                 staged_rendition_key=NULL,
                 reason=NULL,
                 recorded_at_ms=excluded.recorded_at_ms`,
            )
            .bind(
              review.reviewId,
              this.communityId,
              learnerActor.accountId,
              verdictCommandId,
              snapshot.choiceRevision,
              snapshot.showPubliclyIfPassed ? 1 : 0,
              snap.committed.id,
              now,
            )
            .run();
        }
        if (["withdrawn", "revoked", "expired"].includes(parsed.state)) {
          // CommunityMedia.erase owns post-withdrawal/revocation erasure.
          return { terminal: true };
        }
        insist(
          typeof parsed.renditionKey === "string" &&
            parsed.renditionKey.startsWith(releasePrefix) &&
            parsed.renditionKey.length > releasePrefix.length,
          "dance_release_winner_inconsistent",
          503,
        );
        await sweepPrefixKeepingWinner(parsed.renditionKey, bestEffort);
        return { terminal: true };
      }
      if (snap.release?.release_state === "released") {
        // Missing/inconsistent winner: never delete R2; fail retryably.
        throw new CommunityError("dance_release_winner_missing", 503);
      }
      if (
        snap.release &&
        TERMINAL_NON_RELEASE_STATES.has(snap.release.release_state)
      ) {
        await sweepConfirmedNonReleasePrefix(bestEffort);
        return { terminal: true };
      }
      return { terminal: false, release: snap.release };
    };

    const disarmOwnSlot = async (
      generation: number,
      stagedKey: string,
      reason: string,
    ) => {
      const now = await this.clockNow();
      await this.db
        .prepare(
          `UPDATE dance_private_video_releases
           SET staged_media_id=NULL,
               staged_rendition_key=NULL,
               reason=?,
               recorded_at_ms=?
           WHERE review_id=? AND community_id=? AND release_state='pending'
             AND attempt_count=? AND staged_media_id=? AND staged_rendition_key=?`,
        )
        .bind(
          reason,
          now,
          review.reviewId,
          this.communityId,
          generation,
          releasedId,
          stagedKey,
        )
        .run();
    };

    const recordTerminalNonRelease = async (
      releaseState: "not_applicable" | "private_kept" | "not_permitted",
      reason: string,
    ) => {
      const now = await this.clockNow();
      try {
        await this.store.atomic(
          [
            {
              sql: `NOT EXISTS(SELECT 1 FROM community_media
                WHERE community_id=? AND account_id=? AND request_id=?)`,
              values: [
                this.communityId,
                learnerActor.accountId,
                releaseRequestId,
              ],
            },
            {
              sql: `NOT EXISTS(SELECT 1 FROM dance_private_video_releases
                WHERE review_id=? AND community_id=? AND release_state IN ('not_applicable','private_kept','released','not_permitted'))`,
              values: [review.reviewId, this.communityId],
            },
          ],
          [
            this.store.stmt(
              `INSERT INTO dance_private_video_releases
                (review_id,community_id,account_id,verdict_command_id,choice_revision,show_publicly_if_passed,release_state,released_media_id,staged_media_id,staged_rendition_key,attempt_count,reason,recorded_at_ms)
               VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,1,?,?)
               ON CONFLICT(review_id) DO UPDATE SET
                 release_state=excluded.release_state,
                 released_media_id=NULL,
                 staged_media_id=NULL,
                 staged_rendition_key=NULL,
                 reason=excluded.reason,
                 recorded_at_ms=excluded.recorded_at_ms
               WHERE dance_private_video_releases.release_state='pending'`,
              review.reviewId,
              this.communityId,
              learnerActor.accountId,
              verdictCommandId,
              snapshot.choiceRevision,
              snapshot.showPubliclyIfPassed ? 1 : 0,
              releaseState,
              reason,
              now,
            ),
            this.store.changed(),
          ],
        );
      } catch (error) {
        const settled = await reconcileTerminalSnapshot(true);
        if (settled.terminal) return;
        throw error;
      }
      await reconcileTerminalSnapshot(true);
    };

    const recordPendingBeforeStage = async (reason: string) => {
      const now = await this.clockNow();
      await this.db
        .prepare(
          `INSERT INTO dance_private_video_releases
            (review_id,community_id,account_id,verdict_command_id,choice_revision,show_publicly_if_passed,release_state,released_media_id,staged_media_id,staged_rendition_key,attempt_count,reason,recorded_at_ms)
           VALUES(?,?,?,?,?,?,'pending',NULL,NULL,NULL,0,?,?)
           ON CONFLICT(review_id) DO UPDATE SET
             reason=excluded.reason,
             recorded_at_ms=excluded.recorded_at_ms
           WHERE dance_private_video_releases.release_state='pending'
             AND dance_private_video_releases.staged_media_id IS NULL`,
        )
        .bind(
          review.reviewId,
          this.communityId,
          learnerActor.accountId,
          verdictCommandId,
          snapshot.choiceRevision,
          snapshot.showPubliclyIfPassed ? 1 : 0,
          reason,
          now,
        )
        .run();
    };

    /** Disarms an inspected pending row via CAS bump on superseded observation
     * before acquiring a new generation, then sweeps ONLY <= inspectedGen. */
    const disarmSupersededBeforeStage = async (inspected: ReleaseRow | null) => {
      if (!inspected) {
        await recordPendingBeforeStage("dance_observation_superseded");
        return;
      }
      if (inspected.release_state !== "pending") return;
      const now = await this.clockNow();
      const result = await this.db
        .prepare(
          `UPDATE dance_private_video_releases
           SET staged_media_id=NULL,
               staged_rendition_key=NULL,
               attempt_count=?,
               reason='dance_observation_superseded',
               recorded_at_ms=?
           WHERE review_id=? AND community_id=? AND release_state='pending'
             AND attempt_count=? AND staged_media_id IS ? AND staged_rendition_key IS ?`,
        )
        .bind(
          inspected.attempt_count + 1,
          now,
          review.reviewId,
          this.communityId,
          inspected.attempt_count,
          inspected.staged_media_id,
          inspected.staged_rendition_key,
        )
        .run();
      if (result.meta.changes === 1) {
        await sweepDisarmedPrefix(inspected.attempt_count, true);
      }
    };

    // Phase 1 & 2: Single consistent joined snapshot check for terminal state.
    const initial = await reconcileTerminalSnapshot(false);
    if (initial.terminal) return;
    const existingRelease = initial.release;

    // If the latest observation is no longer canonical (e.g., superseded by an
    // orphan observation), leave the video private and clean up disarmed keys.
    if (!review.canonical?.canonical) {
      await disarmSupersededBeforeStage(existingRelease);
      return;
    }

    // Phase 3: Non-release terminal shortcuts.
    if (review.canonical.verdict !== "pass") {
      await recordTerminalNonRelease("not_applicable", "verdict_not_passed");
      return;
    }
    if (this.media.ports.video && review.receipt.publicationConsent !== VIDEO_CONSENT) {
      await recordTerminalNonRelease("private_kept", "publication_consent_missing");
      return;
    }
    if (!snapshot.showPubliclyIfPassed) {
      await recordTerminalNonRelease("private_kept", "show_publicly_off");
      return;
    }
    if (review.localDenied) {
      await recordTerminalNonRelease("not_permitted", "review_locally_denied");
      return;
    }

    const { hold, fence: consentFence } = await reviewHold(this.db, review);
    if (hold && !hold.granted) return;

    const evaluateReleaseEligibility = async () => {
      const freshReview = await loadPrivateReview(
        this.store,
        this.db,
        this.communityId,
        reviewId,
      );
      insist(freshReview.decision, "dance_release_source_unavailable", 409);
      const latestObservation = await loadLatestCanonicalPassObservation(
        freshReview.decision.commandId,
        freshReview.decision.localIntegrityHash,
      );
      insist(latestObservation, "dance_observation_superseded", 409);
      insist(!freshReview.localDenied, "review_locally_denied", 403);
      const privateLearner = await resolvePrivateActor(
        this.db,
        learnerActor.accountId,
      );
      insist(
        privateLearner &&
          privateLearner.wallet.toLowerCase() ===
            freshReview.capture.learner.wallet.toLowerCase(),
        "media_account_inactive",
        403,
      );
      await this.media.actor(learnerActor);
      const song = await this.media.song({
        communityId: this.communityId,
        accountId: learnerActor.accountId,
        songKey: freshReview.capture.songKey,
        songRevision: freshReview.capture.songRevision,
        audioSha256: freshReview.capture.audioSha256.slice(2),
        recordingSha256: freshReview.media.recordingSha256.slice(2),
        startSample: freshReview.capture.startSample,
        durationSamples: freshReview.capture.durationSamples,
        mediaPolicyVersion: freshReview.capture.mediaPolicyVersion,
      });
      if (this.media.ports.video) {
        insist(song.publication,"media_song_publication_required",409);
        insist(latestObservation && freshReview.canonical?.finality === "safe","dance_pass_pending",503);
      }
      const cap = await this.media.capability(learnerActor, song);
      insist(
        cap.allowed,
        cap.reason || "media_public_posting_not_permitted",
        403,
      );
      const sourceFences = await this.catalogue.releaseSourceFences(
        freshReview.capture,
      );
      const accountFence = await this.catalogue.account(privateLearner);
      const now = await this.clockNow();
      const privateMediaRow = await this.db
        .prepare(
          `SELECT body,revision,state,expires_at FROM community_media
           WHERE id=? AND community_id=? AND account_id=?`,
        )
        .bind(
          freshReview.receipt.mediaId,
          this.communityId,
          learnerActor.accountId,
        )
        .first<{
          body: string;
          revision: number;
          state: string;
          expires_at: number;
        }>();
      insist(
        privateMediaRow &&
          privateMediaRow.state === "ready" &&
          privateMediaRow.revision === freshReview.receipt.mediaRevision &&
          now < privateMediaRow.expires_at,
        "dance_release_source_unavailable",
        410,
      );
      const privateMedia = JSON.parse(privateMediaRow.body) as MediaRecord;
      insist(
        privateMedia.purpose === "private-review" &&
          !privateMedia.erasePending &&
          privateMedia.submissionId === freshReview.reviewId &&
          now < privateMedia.expiresAt &&
          !!privateMedia.renditionKey &&
          !!privateMedia.rendition,
        "dance_release_source_unavailable",
        410,
      );
      return {
        review: freshReview,
        latestObservation,
        privateLearner,
        privateMedia,
        song,
        privateMediaBody: privateMediaRow.body,
        now,
        fences: [...sourceFences, accountFence],
      };
    };

    // Phase 4: Pre-copy eligibility & latest-observation check.
    let precheck: Awaited<ReturnType<typeof evaluateReleaseEligibility>>;
    try {
      precheck = await evaluateReleaseEligibility();
    } catch (error) {
      if (
        error instanceof CommunityError &&
        error.code === "dance_observation_superseded"
      ) {
        await disarmSupersededBeforeStage(await loadReleaseRow());
        return;
      }
      const classified = classifyReleaseError(error);
      if (classified.kind === "not_permitted") {
        await recordTerminalNonRelease("not_permitted", classified.code);
        return;
      }
      await recordPendingBeforeStage(classified.code);
      throw new CommunityError(classified.code, 503);
    }

    // Phase 5: Compare-and-set stage acquisition against the inspected
    // generation. Each generation owns a unique generation-tagged key under
    // `releasePrefix`, so prior-generation cleanup is bounded to <= inspectedGen.
    const preStage = await reconcileTerminalSnapshot(false);
    if (preStage.terminal) return;
    const inspectedRelease = preStage.release;

    const inspectedGen = inspectedRelease?.attempt_count ?? 0;
    const myGen = inspectedGen + 1;
    const claim = crypto.randomUUID();
    const renditionKey = stagedRenditionKey(releasePrefix, myGen, claim);
    const stageNow = await this.clockNow();

    try {
      if (!inspectedRelease) {
        await this.store.atomic(
          [
            consentFence,
            {
              sql: `NOT EXISTS(SELECT 1 FROM community_media
                WHERE community_id=? AND account_id=? AND request_id=?)`,
              values: [
                this.communityId,
                learnerActor.accountId,
                releaseRequestId,
              ],
            },
            {
              sql: `NOT EXISTS(SELECT 1 FROM dance_private_video_releases
                WHERE review_id=? AND community_id=?)`,
              values: [review.reviewId, this.communityId],
            },
          ],
          [
            this.store.stmt(
              `INSERT INTO dance_private_video_releases
                (review_id,community_id,account_id,verdict_command_id,choice_revision,show_publicly_if_passed,release_state,released_media_id,staged_media_id,staged_rendition_key,attempt_count,reason,recorded_at_ms)
               VALUES(?,?,?,?,?,?,'pending',NULL,?,?,1,'staging',?)`,
              review.reviewId,
              this.communityId,
              learnerActor.accountId,
              verdictCommandId,
              snapshot.choiceRevision,
              snapshot.showPubliclyIfPassed ? 1 : 0,
              releasedId,
              renditionKey,
              stageNow,
            ),
            this.store.changed(),
          ],
        );
      } else {
        await this.store.atomic(
          [
            consentFence,
            {
              sql: `NOT EXISTS(SELECT 1 FROM community_media
                WHERE community_id=? AND account_id=? AND request_id=?)`,
              values: [
                this.communityId,
                learnerActor.accountId,
                releaseRequestId,
              ],
            },
            {
              sql: `EXISTS(SELECT 1 FROM dance_private_video_releases
                WHERE review_id=? AND community_id=? AND release_state='pending'
                  AND attempt_count=?
                  AND staged_media_id IS ?
                  AND staged_rendition_key IS ?)`,
              values: [
                review.reviewId,
                this.communityId,
                inspectedGen,
                inspectedRelease.staged_media_id,
                inspectedRelease.staged_rendition_key,
              ],
            },
          ],
          [
            this.store.stmt(
              `UPDATE dance_private_video_releases
               SET staged_media_id=?,
                   staged_rendition_key=?,
                   attempt_count=?,
                   reason='staging',
                   recorded_at_ms=?
               WHERE review_id=? AND community_id=? AND release_state='pending'
                 AND attempt_count=?
                 AND staged_media_id IS ?
                 AND staged_rendition_key IS ?`,
              releasedId,
              renditionKey,
              myGen,
              stageNow,
              review.reviewId,
              this.communityId,
              inspectedGen,
              inspectedRelease.staged_media_id,
              inspectedRelease.staged_rendition_key,
            ),
            this.store.changed(),
          ],
        );
      }
    } catch (error) {
      const settled = await reconcileTerminalSnapshot(true);
      if (settled.terminal) return;
      if (error instanceof CommunityError && error.code === "dance_fence_changed") {
        // Another concurrent worker won the CAS for this staging generation;
        // we never touched R2, so fail retryably without clobbering their slot.
        throw new CommunityError("dance_release_retry_pending", 503);
      }
      const classified = classifyReleaseError(error);
      throw new CommunityError(classified.code, 503);
    }

    // All generations <= inspectedGen (myGen - 1) are now disarmed in D1.
    // Sweep ONLY generations <= inspectedGen so even if delayed past a newer
    // writer's commit (generation >= myGen + 1), live/winning keys are untouched.
    try {
      await sweepDisarmedPrefix(inspectedGen, false);
    } catch (error) {
      const classified = classifyReleaseError(error);
      await disarmOwnSlot(myGen, renditionKey, classified.code);
      throw new CommunityError(classified.code, 503);
    }

    // Phase 6: Copy verified private MP4 bytes to staged R2 object.
    try {
      const obj = await this.media.ports.bucket.get(
        precheck.privateMedia.renditionKey!,
      );
      insist(obj, "dance_release_source_missing", 404);
      const bytes = new Uint8Array(await obj.arrayBuffer());
      insist(
        bytes.byteLength === precheck.privateMedia.rendition!.bytes &&
          (await mediaSha256(bytes)) === precheck.privateMedia.rendition!.sha256,
        "dance_release_source_corrupt",
        409,
      );
      await this.media.ports.bucket.put(renditionKey, bytes, {
        sha256: precheck.privateMedia.rendition!.sha256,
        onlyIf: { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "video/mp4" },
      });
    } catch (error) {
      const classified = classifyReleaseError(error);
      if (classified.kind === "not_permitted") {
        await recordTerminalNonRelease("not_permitted", classified.code);
        return;
      }
      await disarmOwnSlot(myGen, renditionKey, classified.code);
      throw new CommunityError(classified.code, 503);
    }

    // Phase 7: Recheck latest observation, current eligibility, source, and
    // holds AFTER the R2 copy immediately before the atomic commit.
    let postcheck: Awaited<ReturnType<typeof evaluateReleaseEligibility>>;
    try {
      postcheck = await evaluateReleaseEligibility();
      insist(
        postcheck.privateMedia.renditionKey ===
          precheck.privateMedia.renditionKey &&
          postcheck.privateMedia.rendition!.sha256 ===
            precheck.privateMedia.rendition!.sha256,
        "dance_release_source_unavailable",
        409,
      );
    } catch (error) {
      if (
        error instanceof CommunityError &&
        error.code === "dance_observation_superseded"
      ) {
        await disarmOwnSlot(myGen, renditionKey, "dance_observation_superseded");
        await sweepDisarmedPrefix(myGen, true);
        return;
      }
      const classified = classifyReleaseError(error);
      if (classified.kind === "not_permitted") {
        await recordTerminalNonRelease("not_permitted", classified.code);
        return;
      }
      await disarmOwnSlot(myGen, renditionKey, classified.code);
      await sweepDisarmedPrefix(myGen, true);
      throw new CommunityError(classified.code, 503);
    }

    // Phase 8: Atomically commit BOTH community_media AND dance_private_video_releases
    // bound to the exact latest dance_chain_observations row, current source,
    // account, private-media, not-yet-committed, and CAS staging-slot fences.
    const commitNow = postcheck.now;
    const releasedRecord: MediaRecord = {
      version: MEDIA_VERSION,
      id: releasedId,
      requestId: releaseRequestId,
      revision: 1,
      state: this.media.ports.video ? "publishing" : "ready",
      ...(this.media.ports.video ? {
        publicationConsent: VIDEO_CONSENT,
        performance: { referenceId: postcheck.review.capture.reference?.id ?? null },
        publicSong: {...postcheck.song.publication!,durationSamples:postcheck.song.durationSamples},
      } : {}),
      purpose: "public-feed",
      publicConsent: true,
      communityId: this.communityId,
      accountId: learnerActor.accountId,
      songKey: postcheck.privateMedia.songKey,
      songRevision: postcheck.privateMedia.songRevision,
      audioSha256: postcheck.privateMedia.audioSha256,
      recordingSha256: postcheck.privateMedia.recordingSha256,
      sourceBytes: postcheck.privateMedia.sourceBytes,
      startSample: postcheck.privateMedia.startSample,
      durationSamples: postcheck.privateMedia.durationSamples,
      mediaPolicyVersion: SONG_CLIP_POLICY.version,
      // Intentionally omit danceIntent and submissionId: released videos are
      // ordinary public song-backed video Posts, never selectable routines.
      renditionKey,
      rendition: structuredClone(postcheck.privateMedia.rendition!),
      createdAt: commitNow,
      uploadExpiresAt: commitNow,
      readyAt: commitNow,
      expiresAt: this.media.ports.video ? NO_LIMIT : commitNow + PUBLIC_RETENTION_MS,
      attempts: 1,
    };

    const nativeStatements = await captureNativeBusiness(
      this.db,
      "media",
      releasedRecord.id,
      releasedRecord.accountId,
      releasedRecord.requestId,
      false,
    );
    const nowSql = this.now ? "?" : DANCE_DB_NOW;
    const nowValues = this.now ? [commitNow] : [];
    const commitFences: DanceFence[] = [
      consentFence,
      ...postcheck.fences,
      ...(this.media.ports.video ? [mediaCapacity(releasedRecord,await this.media.quota())] : []),
      {
        sql: `EXISTS(SELECT 1 FROM dance_reviews r
          JOIN dance_decision_intents i ON i.review_id=r.review_id
          WHERE r.review_id=? AND r.community_id=? AND r.local_denied=0
            AND i.command_id=?
            AND (SELECT o.observation_id FROM dance_chain_observations o
                 WHERE o.review_id=r.review_id ORDER BY o.rowid DESC LIMIT 1)=?
            AND (SELECT o.command_id FROM dance_chain_observations o
                 WHERE o.review_id=r.review_id ORDER BY o.rowid DESC LIMIT 1)=?
            AND (SELECT o.evidence_json FROM dance_chain_observations o
                 WHERE o.review_id=r.review_id ORDER BY o.rowid DESC LIMIT 1)=?)`,
        values: [
          review.reviewId,
          this.communityId,
          verdictCommandId,
          postcheck.latestObservation.observationId,
          postcheck.latestObservation.commandId,
          postcheck.latestObservation.evidenceJson,
        ],
      },
      {
        sql: `EXISTS(SELECT 1 FROM community_media
          WHERE id=? AND community_id=? AND account_id=? AND revision=?
            AND state='ready' AND purpose='private-review'
            AND body=?
            AND COALESCE(json_extract(body,'$.erasePending'),0)=0
            AND json_extract(body,'$.submissionId')=?
            AND expires_at>${nowSql})`,
        values: [
          postcheck.review.receipt.mediaId,
          this.communityId,
          learnerActor.accountId,
          postcheck.review.receipt.mediaRevision,
          postcheck.privateMediaBody,
          review.reviewId,
          ...nowValues,
        ],
      },
      {
        sql: `NOT EXISTS(SELECT 1 FROM community_media
          WHERE community_id=? AND account_id=? AND request_id=?)`,
        values: [this.communityId, learnerActor.accountId, releaseRequestId],
      },
      {
        sql: `EXISTS(SELECT 1 FROM dance_private_video_releases
          WHERE review_id=? AND community_id=? AND release_state='pending'
            AND attempt_count=? AND staged_media_id=? AND staged_rendition_key=?)`,
        values: [
          review.reviewId,
          this.communityId,
          myGen,
          releasedId,
          renditionKey,
        ],
      },
    ];
    const commitStatements = [
      this.store.stmt(
        `INSERT INTO community_media(id,community_id,account_id,request_id,revision,state,purpose,expires_at,ready_at,body)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        releasedRecord.id,
        releasedRecord.communityId,
        releasedRecord.accountId,
        releasedRecord.requestId,
        releasedRecord.revision,
        releasedRecord.state,
        releasedRecord.purpose,
        releasedRecord.expiresAt,
        releasedRecord.readyAt!,
        JSON.stringify(releasedRecord),
      ),
      this.store.changed(),
      ...nativeStatements,
      this.store.stmt(
        `UPDATE dance_private_video_releases
         SET release_state='released',
             released_media_id=?,
             staged_media_id=NULL,
             staged_rendition_key=NULL,
             reason=NULL,
             recorded_at_ms=?
         WHERE review_id=? AND community_id=? AND release_state='pending'
           AND attempt_count=? AND staged_media_id=? AND staged_rendition_key=?`,
        releasedRecord.id,
        commitNow,
        review.reviewId,
        this.communityId,
        myGen,
        releasedId,
        renditionKey,
      ),
      this.store.changed(),
    ];

    try {
      await this.store.atomic(commitFences, commitStatements);
      if (releasedRecord.state === "publishing")
        await this.media.ports.enqueue(releasedRecord.id).catch(()=>{});
      await sweepPrefixKeepingWinner(renditionKey, true);
    } catch (error) {
      // Recover committed state first via one consistent joined snapshot:
      // never delete an object that won, and fail retryably on inconsistent winner.
      let settled: Awaited<ReturnType<typeof reconcileTerminalSnapshot>>;
      try {
        settled = await reconcileTerminalSnapshot(true);
      } catch (reconcileError) {
        if (
          reconcileError instanceof CommunityError &&
          (reconcileError.code === "dance_release_winner_missing" ||
            reconcileError.code === "dance_release_winner_inconsistent")
        ) {
          throw reconcileError;
        }
        // Commit outcome is unknown (D1 readback failed); preserve staged bytes
        // for safe reconciliation on retry without deleting blindly.
        throw new CommunityError("dance_release_commit_unknown", 503);
      }
      if (settled.terminal) return;
      const current = settled.release;
      if (error instanceof CommunityError && error.code === "dance_fence_changed") {
        // Either a concurrent worker took over a newer staging generation, or
        // the latest observation / source / hold fence changed at the write.
        const stillOwner =
          current?.attempt_count === myGen &&
          current?.staged_media_id === releasedId &&
          current?.staged_rendition_key === renditionKey;
        if (stillOwner) {
          await disarmOwnSlot(myGen, renditionKey, "dance_fence_changed");
          await sweepDisarmedPrefix(myGen, true);
          try {
            await evaluateReleaseEligibility();
          } catch (recheckError) {
            if (
              recheckError instanceof CommunityError &&
              recheckError.code === "dance_observation_superseded"
            ) {
              await recordPendingBeforeStage("dance_observation_superseded");
              return;
            }
            const classified = classifyReleaseError(recheckError);
            if (classified.kind === "not_permitted") {
              await recordTerminalNonRelease("not_permitted", classified.code);
              return;
            }
          }
        } else {
          // Another generation already disarmed our slot (`attempt_count > myGen`);
          // safe to delete ONLY our own disarmed generation `<= myGen`.
          await sweepDisarmedPrefix(myGen, true);
        }
        throw new CommunityError("dance_release_retry_pending", 503);
      }
      const classified = classifyReleaseError(error);
      await disarmOwnSlot(myGen, renditionKey, classified.code);
      throw new CommunityError(classified.code, 503);
    }
  }
}

export class DancePrivateReviewService {
  private readonly store: DanceStore;
  private readonly db: D1Database;
  private readonly session: DancePrivateRequestSession;
  private readonly catalogue: ReturnType<typeof createDancePrivateCatalogue>;
  private readonly media: CommunityMedia;
  private readonly source3: DanceSource3Bindings;
  private readonly communityId: Hex;
  private readonly now?: () => number;
  private readonly verdictPublisher?: DancePrivateVerdictPublisher;
  private readonly reconciler: DanceDecisionReconciler;

  constructor(input: {
    db: D1Database;
    session: DancePrivateRequestSession;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    media: CommunityMedia;
    source3: DanceSource3Bindings;
    communityId: string;
    now?: () => number;
    verdictPublisher?: DancePrivateVerdictPublisher;
  }) {
    insist(
      input.session instanceof DancePrivateRequestSession,
      "dance_private_session_required",
      409,
    );
    this.db = input.db;
    this.store = new DanceStore(input.db);
    this.session = input.session;
    this.catalogue = input.catalogue;
    this.media = input.media;
    this.source3 = input.source3;
    this.communityId = bytes32(input.communityId);
    this.now = input.now ?? input.catalogue.now;
    this.verdictPublisher = input.verdictPublisher;
    this.reconciler = new DanceDecisionReconciler({
      db: this.db,
      store: this.store,
      catalogue: this.catalogue,
      media: this.media,
      communityId: this.communityId,
      now: this.now,
      verdictPublisher: this.verdictPublisher,
    });
  }

  private async observed<T>(operation: Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await operation;
    } catch (error) {
      await this.session.check();
      throw error;
    }
    await this.session.check();
    return result;
  }

  private operatorDisclosure(): DanceOperatorDisclosure | undefined {
    return undefined;
  }

  private async clockNow(): Promise<number> {
    return this.reconciler.clockNow();
  }

  async submit(raw: unknown): Promise<DanceReceipt> {
    const body = object(raw);
    exact(body, [
      "commandId",
      "captureId",
      "mediaId",
      "recordingSha256",
      "showPubliclyIfPassed",
      ...(body.publicationConsent === VIDEO_CONSENT ? ["publicationConsent"] : []),
    ]);
    const commandId = danceId(body.commandId);
    const captureId = bytes32(body.captureId);
    insist(
      typeof body.mediaId === "string" && UUID_RE.test(body.mediaId),
      "dance_media_invalid",
      400,
    );
    const mediaId = body.mediaId;
    const recordingSha256 = bytes32(body.recordingSha256);
    insist(
      typeof body.showPubliclyIfPassed === "boolean",
      "dance_public_choice_required",
      400,
    );
    const showPubliclyIfPassed = body.showPubliclyIfPassed;
    const consent = body.publicationConsent === VIDEO_CONSENT
      ? {publicationConsent: VIDEO_CONSENT} as const : {};
    if (this.media.ports.video && showPubliclyIfPassed)
      insist(body.publicationConsent === VIDEO_CONSENT,"dance_public_choice_required",400);

    await this.session.check();
    const actor = this.session.actor;
    const requestHash = DanceStore.request("private-submit-v2", {
      captureId,
      mediaId,
      recordingSha256,
      ...consent,
      showPubliclyIfPassed,
    });
    const privateMedia = {
      communityId: this.communityId,
      accountId: actor.accountId,
      mediaId,
    };
    let activeCapture: PrivateCaptureV2 | null = null;
    let extraExpiryMs: number[] | undefined;
    try {
    const prior = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    if (prior) {
      await this.observed(this.store.assert([...this.session.fences]));
      return prior;
    }
    if (showPubliclyIfPassed)
      insist(this.media.publishingAvailable(), "media_publishing_unavailable", 503);

    const stored = await this.observed(this.store.storedCapture(captureId));
    insist(
      stored.version === "pirate.dance/2",
      "dance_private_capture_version_unavailable",
      409,
    );
    const capture = parseDanceCaptureV2(stored, true);
    insist(
      capture.communityId === this.communityId &&
        capture.learner.accountId === actor.accountId &&
        capture.learner.wallet === actor.wallet,
      "dance_not_found",
      404,
    );
    insist(
      capture.publication.kind === "private" && capture.canonical === null,
      "dance_publication_capture_unavailable",
      503,
    );
    const privateCapture = capture as PrivateCaptureV2;
    activeCapture = privateCapture;

    const existingReview = await this.observed(
      this.db
        .prepare("SELECT review_id FROM dance_reviews WHERE review_id=?")
        .bind(captureId)
        .first<{ review_id: string }>(),
    );
    insist(!existingReview, "dance_submission_already_exists", 409);

    const mediaRow = await this.observed(
      this.db
        .prepare(
          "SELECT body,revision FROM community_media WHERE id=? AND community_id=? AND account_id=?",
        )
        .bind(mediaId, this.communityId, actor.accountId)
        .first<{ body: string; revision: number }>(),
    );
    insist(mediaRow, "dance_media_not_found", 404);
    const record = JSON.parse(mediaRow.body) as MediaRecord;
    insist(!record.submissionId, "dance_submission_already_exists", 409);
    insist(
      record.purpose === "private-review" &&
        record.state === "ready" &&
        !record.erasePending,
      "dance_media_not_ready",
      409,
    );
    insist(
      record.recordingSha256 === recordingSha256.slice(2),
      "dance_source3_media_changed",
      409,
    );

    const bindingRow = await this.observed(
      this.db
        .prepare(
          `SELECT capture_id,capture_hash,intent_json FROM dance_source3_requests
           WHERE community_id=? AND account_id=? AND request_id=?`,
        )
        .bind(this.communityId, actor.accountId, record.requestId)
        .first<{ capture_id: string; capture_hash: string; intent_json: string }>(),
    );
    insist(
      bindingRow &&
        bindingRow.capture_id === captureId &&
        bindingRow.capture_hash === privateCapture.captureHash,
      "dance_source3_original_missing",
      403,
    );

    await this.observed(
      this.source3.assertUploaderMedia(
        mediaId,
        { accountId: actor.accountId },
        recordingSha256,
      ),
    );
    const readyCheck = await this.observed(
      this.media.readyForSubmission(
        mediaId,
        {
          communityId: this.communityId,
          accountId: actor.accountId,
          songKey: privateCapture.songKey,
          songRevision: privateCapture.songRevision,
          audioSha256: privateCapture.audioSha256.slice(2),
          recordingSha256: recordingSha256.slice(2),
          startSample: privateCapture.startSample,
          durationSamples: privateCapture.durationSamples,
          mediaPolicyVersion: privateCapture.mediaPolicyVersion,
        },
        { accountId: actor.accountId },
      ),
    );
    insist(
      readyCheck.witness.revision === mediaRow.revision,
      "dance_media_changed",
      409,
    );

    const sealedAtMs = record.sealedAt;
    insist(
      typeof sealedAtMs === "number" && Number.isSafeInteger(sealedAtMs),
      "dance_media_seal_missing",
      409,
    );
    insist(
      sealedAtMs >= privateCapture.reservedAtMs &&
        sealedAtMs < privateCapture.expiresAtMs &&
        sealedAtMs < record.uploadExpiresAt,
      "dance_media_seal_invalid",
      409,
    );
    const reviewDeadlineMs = sealedAtMs + REVIEW_WINDOW_MS;
    extraExpiryMs = [reviewDeadlineMs, record.expiresAt];
    const now = await this.observed(this.clockNow());
    insist(now >= sealedAtMs, "dance_clock_unavailable", 503);
    // Spec 021 §15.4: before Submit, bounded capture/session expiry still applies,
    // alongside unsubmitted media retention and the 7-day seal deadline.
    insist(
      now < privateCapture.expiresAtMs &&
        now < reviewDeadlineMs &&
        now < record.expiresAt,
      "dance_capture_expired",
      410,
    );

    const catalogueFences = checkedFences(
      await this.observed(this.catalogue.current(actor, privateCapture)),
    );

    const bindingCommitment = hashJson({
      version: "pirate.dance-private-submission/2",
      communityId: this.communityId,
      captureId,
      captureHash: privateCapture.captureHash,
      mediaId,
      recordingSha256,
      sealedAtMs,
      ...consent,
      showPubliclyIfPassed,
    });
    const nextMediaRevision = readyCheck.witness.revision + 1;
    const danceMedia: DanceMediaBinding = {
      communityId: this.communityId,
      accountId: actor.accountId,
      songKey: privateCapture.songKey,
      songRevision: privateCapture.songRevision,
      audioSha256: privateCapture.audioSha256,
      mediaPolicyVersion: privateCapture.mediaPolicyVersion,
      recordingSha256,
      startSample: privateCapture.startSample,
      durationSamples: privateCapture.durationSamples,
    };
    const submissionReceipt: DanceMediaSubmissionReceipt = {
      submissionId: captureId,
      communityId: this.communityId,
      accountId: actor.accountId,
      mediaId,
      bindingCommitment,
      sealedAtMs,
      trustedSubmittedAtMs: now,
      reviewDeadlineMs,
      mediaRevision: nextMediaRevision,
      ...consent,
      showPubliclyIfPassed,
    };

    const nowSql = this.now ? "?" : DANCE_DB_NOW;
    const nowValues = this.now ? [now] : [];
    const fences: DanceFence[] = [
      ...this.session.fences,
      ...catalogueFences,
      {
        sql: `EXISTS(SELECT 1 FROM dance_captures c JOIN dance_consents s ON s.capture_id=c.capture_id
          WHERE c.capture_id=? AND c.community_id=? AND c.account_id=? AND c.capture_json=? AND s.consent_json=?
            AND json_extract(c.capture_json,'$.expiresAtMs')>${nowSql})`,
        values: [
          privateCapture.captureId,
          this.communityId,
          actor.accountId,
          JSON.stringify({ ...privateCapture, consent: null }),
          JSON.stringify(privateCapture.consent),
          ...nowValues,
        ],
      },
      {
        sql: `EXISTS(SELECT 1 FROM dance_source3_requests
          WHERE community_id=? AND account_id=? AND request_id=? AND capture_id=? AND capture_hash=? AND intent_json=?)`,
        values: [
          this.communityId,
          actor.accountId,
          record.requestId,
          captureId,
          privateCapture.captureHash,
          bindingRow.intent_json,
        ],
      },
      {
        sql: `EXISTS(SELECT 1 FROM community_media
          WHERE id=? AND community_id=? AND account_id=? AND request_id=? AND revision=?
            AND state='ready' AND purpose='private-review' AND body=?
            AND COALESCE(json_extract(body,'$.erasePending'),0)=0
            AND json_extract(body,'$.submissionId') IS NULL
            AND json_extract(body,'$.sealedAt')=?
            AND expires_at>${nowSql}
            AND json_extract(body,'$.sealedAt')+${REVIEW_WINDOW_MS}>${nowSql})`,
        values: [
          mediaId,
          this.communityId,
          actor.accountId,
          record.requestId,
          readyCheck.witness.revision,
          mediaRow.body,
          sealedAtMs,
          ...nowValues,
          ...nowValues,
        ],
      },
    ];

    const statements = [
      // Bind a copied capture's existing hold to the accepted rendition in
      // the same transaction. A new capture has no marker to update.
      this.store.stmt(
        `UPDATE karaoke_state SET value=json_set(value,'$.mediaId',?,'$.mediaRevision',?,'$.digest',?)
         WHERE key=?`,
        mediaId, nextMediaRevision, recordingSha256, `communityReturn:dance:${this.communityId}:${captureId}`,
      ),
      this.store.stmt(
        `UPDATE community_media SET
          revision=revision+1,
          expires_at=?,
          body=json_set(body,
            '$.revision',revision+1,
            '$.expiresAt',?,
            '$.submissionId',?,
            '$.submissionBindingCommitment',?,
            '$.trustedSubmittedAtMs',?,
            '$.reviewDeadlineMs',?,
            '$.showPubliclyIfPassed',json(?))
         WHERE id=? AND community_id=? AND account_id=? AND revision=?
           AND state='ready' AND purpose='private-review'
           AND json_extract(body,'$.submissionId') IS NULL
           AND json_extract(body,'$.sealedAt')=?
           AND json_extract(body,'$.recordingSha256')=?`,
        reviewDeadlineMs,
        reviewDeadlineMs,
        captureId,
        bindingCommitment,
        now,
        reviewDeadlineMs,
        showPubliclyIfPassed ? "true" : "false",
        mediaId,
        this.communityId,
        actor.accountId,
        readyCheck.witness.revision,
        sealedAtMs,
        recordingSha256.slice(2),
      ),
      this.store.changed(),
      this.store.stmt(
        `INSERT INTO dance_reviews(review_id,community_id,account_id,media_id,recording_digest,media_json,receipt_json,state)
         VALUES(?,?,?,?,?,?,?,'awaiting_review')`,
        captureId,
        this.communityId,
        actor.accountId,
        mediaId,
        recordingSha256,
        canonical(danceMedia),
        canonical(submissionReceipt),
      ),
      this.store.changed(),
      this.store.stmt(
        `INSERT INTO dance_private_visibility(review_id,community_id,account_id,show_publicly_if_passed,choice_revision,updated_at_ms)
         VALUES(?,?,?,?,1,?)`,
        captureId,
        this.communityId,
        actor.accountId,
        showPubliclyIfPassed ? 1 : 0,
        now,
      ),
      this.store.changed(),
      this.store.saveReceipt(
        this.communityId,
        actor.accountId,
        commandId,
        requestHash,
        captureId,
      ),
      this.store.changed(),
    ];

    try {
      await this.observed(this.store.atomic(fences, statements));
    } catch (error) {
      await this.session.check();
      const recovered = await this.observed(
        this.store.receipt(
          this.communityId,
          actor.accountId,
          commandId,
          requestHash,
        ),
      );
      if (recovered) return recovered;
      throw error;
    }
    const receipt = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    insist(receipt, "dance_outcome_unknown", 503);
    return receipt;
    } catch (error) {
      throw await classifyDanceGuardRefusal({
        db: this.db,
        store: this.store,
        communityId: this.communityId,
        accountId: actor.accountId,
        capture: activeCapture,
        captureId,
        privateMedia,
        extraExpiryMs,
        error,
        observe: () => this.session.check(),
      });
    }
  }

  /** Account-private participant detail only. Operators must use the separate
   * blind operator projection route GET /api/dance/queue/:id. */
  async get(reviewId: string): Promise<DancePrivateReview> {
    bytes32(reviewId);
    await this.session.check();
    const actor = this.session.actor;
    const review = await this.observed(
      loadPrivateReview(this.store, this.db, this.communityId, reviewId),
    );
    insist(
      actor.accountId === review.capture.learner.accountId &&
        actor.wallet === review.capture.learner.wallet,
      "dance_review_forbidden",
      403,
    );
    const authFences = [
      ...(await this.observed(this.catalogue.context())),
      await this.observed(this.catalogue.account(actor)),
    ];
    const now = await this.observed(this.clockNow());
    const expired =
      review.state === "awaiting_review" &&
      now >= review.receipt.reviewDeadlineMs;
    const choice = review.publicationChoice;
    if (choice?.releaseState === "pending") {
      const { hold, token } = await this.observed(reviewHold(this.db, review));
      if (hold && !hold.granted) {
        if (!review.localDenied && now < review.receipt.reviewDeadlineMs &&
            (!choice.closed || canRenewPass(review)) &&
            (!this.media.ports.video || review.receipt.publicationConsent === VIDEO_CONSENT))
          choice.renewalToken = token;
        choice.showPubliclyIfPassed = false;
      }
    }
    await this.observed(
      this.store.assert([...this.session.fences, ...authFences]),
    );
    return expired
      ? {
          ...review,
          state: "expired",
          publicationChoice: review.publicationChoice
            ? { ...review.publicationChoice, closed: true }
            : undefined,
        }
      : review;
  }

  /** Current authorized non-self operator detail. Enforces reviewable state,
   * expiry, media readiness, and non-self authority, and returns only the
   * minimal blind projection (no participant identity or video choice). */
  async operatorReview(reviewId: string): Promise<DanceOperatorReview> {
    bytes32(reviewId);
    await this.session.check();
    const actor = this.session.actor;
    const op = await this.observed(this.catalogue.operator(actor));
    insist(op.allowed, "dance_reviewer_forbidden", 403);

    const review = await this.observed(
      loadPrivateReview(this.store, this.db, this.communityId, reviewId),
    );
    const now = await this.observed(this.clockNow());
    insist(
      review.state === "awaiting_review" && !review.localDenied,
      "dance_review_unavailable",
      410,
    );
    insist(
      now < review.receipt.reviewDeadlineMs,
      "dance_review_expired",
      410,
    );
    // After the two above, so that this names only an own dance that still waits.
    insist(
      review.capture.learner.accountId !== actor.accountId,
      "dance_self_review_forbidden",
      403,
    );
    const mediaRow = await this.observed(
      this.db
        .prepare(
          `SELECT body,expires_at,revision,state FROM community_media
           WHERE id=? AND community_id=? AND account_id=?`,
        )
        .bind(
          review.receipt.mediaId,
          this.communityId,
          review.capture.learner.accountId,
        )
        .first<{
          body: string;
          expires_at: number;
          revision: number;
          state: string;
        }>(),
    );
    insist(
      mediaRow &&
        mediaRow.state === "ready" &&
        mediaRow.revision === review.receipt.mediaRevision &&
        now < mediaRow.expires_at,
      "dance_media_unavailable",
      410,
    );
    const parsedMedia = JSON.parse(mediaRow.body) as MediaRecord;
    insist(
      !parsedMedia.erasePending && parsedMedia.submissionId === review.reviewId,
      "dance_media_unavailable",
      410,
    );

    const nowSql = this.now ? "?" : DANCE_DB_NOW;
    const nowValues = this.now ? [now] : [];
    const finalOp = await this.observed(this.catalogue.operator(actor));
    insist(finalOp.allowed, "dance_reviewer_forbidden", 403);
    await this.observed(
      this.store.assert([
        ...this.session.fences,
        ...checkedFences(finalOp.fences),
        {
          sql: `EXISTS(SELECT 1 FROM dance_reviews
            WHERE review_id=? AND community_id=? AND revision=? AND local_denied=0 AND state='awaiting_review'
              AND json_extract(receipt_json,'$.mediaId')=?
              AND json_extract(receipt_json,'$.mediaRevision')=?
              AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql})`,
          values: [
            review.reviewId,
            this.communityId,
            review.revision,
            review.receipt.mediaId,
            review.receipt.mediaRevision,
            ...nowValues,
          ],
        },
        {
          sql: `EXISTS(SELECT 1 FROM community_media
            WHERE id=? AND community_id=? AND account_id=? AND revision=? AND state='ready'
              AND purpose='private-review' AND COALESCE(json_extract(body,'$.erasePending'),0)=0
              AND expires_at>${nowSql})`,
          values: [
            review.receipt.mediaId,
            this.communityId,
            review.capture.learner.accountId,
            review.receipt.mediaRevision,
            ...nowValues,
          ],
        },
      ]),
    );
    return projectOperatorReview(review, this.operatorDisclosure());
  }

  async latest(
    target: DanceProductionTarget,
  ): Promise<DancePrivateReview | null> {
    await this.session.check();
    const actor = this.session.actor;
    const row = await this.observed(
      this.db
        .prepare(
          `SELECT r.review_id FROM dance_reviews r
           JOIN dance_captures c ON c.capture_id=r.review_id
           WHERE r.community_id=? AND r.account_id=?
             AND json_extract(c.capture_json,'$.version')='pirate.dance/2'
             AND json_extract(c.capture_json,'$.songKey')=?
             AND json_extract(c.capture_json,'$.songRevision')=?
             AND json_extract(c.capture_json,'$.audioSha256')=?
             AND json_extract(c.capture_json,'$.reference.id') IS ?
             AND json_extract(c.capture_json,'$.reference.revision') IS ?
             AND json_extract(c.capture_json,'$.offer.offerId') IS ?
           ORDER BY json_extract(r.receipt_json,'$.trustedSubmittedAtMs') DESC, r.review_id DESC
           LIMIT 1`,
        )
        .bind(
          this.communityId,
          actor.accountId,
          target.songKey,
          target.songRevision,
          target.audioSha256,
          target.reference?.id ?? null,
          target.reference?.revision ?? null,
          target.offerId,
        )
        .first<{ review_id: string }>(),
    );
    if (!row) {
      await this.observed(
        this.store.assert([
          ...this.session.fences,
          ...(await this.observed(this.catalogue.context())),
          await this.observed(this.catalogue.account(actor)),
        ]),
      );
      return null;
    }
    const review = await this.get(row.review_id);
    insist(
      sameDanceTarget(targetOfCapture(review.capture), target),
      "dance_target_mismatch",
      409,
    );
    return review;
  }

  /** Dances that nobody judged in time keep waiting in their table for good.
   * One read names them all, so none is opened only to be left out. */
  private async expiredReviews(ids: readonly string[]): Promise<ReadonlySet<string>> {
    if (!ids.length) return new Set();
    const { results } = await this.db
      .prepare(
        `SELECT review_id FROM dance_reviews WHERE community_id=? AND state='awaiting_review' AND local_denied=0
          AND review_id IN (SELECT value FROM json_each(?)) AND json_extract(receipt_json,'$.reviewDeadlineMs')<=?`,
      )
      .bind(this.communityId, JSON.stringify(ids), await this.clockNow())
      .all<{ review_id: string }>();
    return new Set(results.map((row) => row.review_id));
  }

  async queue(
    cursor: string | null = null,
    limit = 25,
  ): Promise<DanceOperatorQueue> {
    if (cursor !== null) danceId(cursor);
    integer(limit, 1, 50);
    await this.session.check();
    const actor = this.session.actor;
    const initialOp = await this.observed(this.catalogue.operator(actor));
    insist(initialOp.allowed, "dance_reviewer_forbidden", 403);

    const items: DanceOperatorReview[] = [];
    const reasons: Record<string, number> = {};
    let skipped = 0,
      scanned = 0,
      after = cursor,
      more = true;

    while (items.length < limit && scanned < 200 && more) {
      const page = await this.observed(
        this.store.scan(this.communityId, after, Math.min(50, 200 - scanned)),
      );
      more = page.hasMore;
      const expired = await this.observed(this.expiredReviews(page.ids));
      for (let i = 0; i < page.ids.length; i++) {
        const id = page.ids[i]!;
        after = id;
        scanned++;
        try {
          insist(!expired.has(id), "dance_review_expired", 410);
          const item = await this.operatorReview(id);
          items.push(item);
        } catch (error) {
          if (!(error instanceof CommunityError)) throw error;
          skipped++;
          reasons[error.code] = (reasons[error.code] ?? 0) + 1;
        }
        if (items.length === limit || scanned === 200) {
          more = more || i < page.ids.length - 1;
          break;
        }
      }
      if (page.ids.length === 0) break;
    }

    const finalOp = await this.observed(this.catalogue.operator(actor));
    insist(finalOp.allowed, "dance_reviewer_forbidden", 403);
    await this.observed(
      this.store.assert([
        ...this.session.fences,
        ...checkedFences(finalOp.fences),
      ]),
    );
    const reviewDisclosure = this.operatorDisclosure();
    return {
      version: "pirate.dance-operator-queue/1",
      items,
      cursor: more ? after : null,
      skipped: { count: skipped, reasons },
      ...(reviewDisclosure ? { reviewDisclosure } : {}),
    };
  }

  async withdraw(
    commandId: string,
    reviewId: string,
    revision: number,
  ): Promise<DanceReceipt> {
    danceId(commandId);
    bytes32(reviewId);
    integer(revision, 1, Number.MAX_SAFE_INTEGER);
    await this.session.check();
    const actor = this.session.actor;
    const review = await this.observed(
      loadPrivateReview(this.store, this.db, this.communityId, reviewId),
    );
    insist(
      actor.accountId === review.capture.learner.accountId &&
        actor.wallet === review.capture.learner.wallet,
      "dance_withdraw_forbidden",
      403,
    );
    const requestHash = DanceStore.request("private-withdraw-v2", {
      reviewId,
      revision,
    });
    const prior = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    if (prior) {
      await this.observed(this.store.assert([...this.session.fences]));
      return prior;
    }
    insist(
      review.state === "awaiting_review" &&
        !review.decision &&
        !review.canonical &&
        !review.localDenied,
      "dance_review_closed",
      409,
    );
    insist(
      review.revision === revision && !review.localDenied,
      "dance_revision_conflict",
      409,
    );
    const fences: DanceFence[] = [
      ...this.session.fences,
      ...(await this.observed(this.catalogue.context())),
      await this.observed(this.catalogue.account(actor)),
    ];
    try {
      return await this.observed(
        this.store.stageWithdrawal({
          review: review as unknown as DanceReview,
          actor: actor.accountId,
          commandId,
          requestHash,
          fences,
        }),
      );
    } catch (error) {
      const recovered = await this.observed(
        this.store.receipt(
          this.communityId,
          actor.accountId,
          commandId,
          requestHash,
        ),
      );
      if (recovered) return recovered;
      throw error;
    }
  }

  /** Spec 021 §15.3.1: dancer-only pending visibility choice edit. Preserves
   * immutable Submit receipt bytes, bumps dance_reviews.revision so any racing
   * verdict with a stale revision must reload, and closes at verdict or expiry. */
  async updateVisibility(
    commandId: string,
    reviewId: string,
    revision: number,
    showPubliclyIfPassed: boolean,
    renewalToken?: string,
  ): Promise<DanceReceipt> {
    danceId(commandId);
    bytes32(reviewId);
    integer(revision, 1, Number.MAX_SAFE_INTEGER);
    insist(
      typeof showPubliclyIfPassed === "boolean",
      "dance_public_choice_required",
      400,
    );
    await this.session.check();
    const actor = this.session.actor;
    const review = await this.observed(
      loadPrivateReview(this.store, this.db, this.communityId, reviewId),
    );
    insist(
      actor.accountId === review.capture.learner.accountId &&
        actor.wallet === review.capture.learner.wallet,
      "dance_review_forbidden",
      403,
    );
    if (this.media.ports.video && showPubliclyIfPassed)
      insist(review.receipt.publicationConsent === VIDEO_CONSENT,"publication_choice_closed",409);
    const requestHash = DanceStore.request("private-visibility-v2", {
      reviewId,
      revision,
      showPubliclyIfPassed,
      ...(renewalToken && { renewalToken }),
    });
    const prior = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    if (prior) {
      await this.observed(this.store.assert([...this.session.fences]));
      return prior;
    }
    if (showPubliclyIfPassed)
      insist(this.media.publishingAvailable(), "media_publishing_unavailable", 503);
    const { hold, token, key, fence } = await this.observed(reviewHold(this.db, review));
    if (hold && showPubliclyIfPassed)
      insist(!hold.granted && renewalToken === token, "publication_choice_closed", 409);
    else insist(!renewalToken, "publication_choice_closed", 409);
    const renewPass = !!hold && showPubliclyIfPassed && canRenewPass(review);
    insist(renewPass || (review.state === "awaiting_review" && !review.localDenied &&
      !review.decision && !review.canonical), "publication_choice_closed", 409);
    const now = await this.observed(this.clockNow());
    insist(
      now < review.receipt.reviewDeadlineMs,
      "dance_review_expired",
      410,
    );
    insist(review.revision === revision, "dance_revision_conflict", 409);

    const nextRevision = revision + 1;
    const nowSql = this.now ? "?" : DANCE_DB_NOW;
    const nowValues = this.now ? [now] : [];
    const fences: DanceFence[] = [
      ...this.session.fences,
      ...(await this.observed(this.catalogue.context())),
      await this.observed(this.catalogue.account(actor)),
      fence,
      renewPass ? {
        sql: `EXISTS(SELECT 1 FROM dance_reviews r
          JOIN dance_decision_intents i ON i.review_id=r.review_id
          JOIN dance_chain_observations o ON o.review_id=r.review_id
          WHERE r.review_id=? AND r.community_id=? AND r.account_id=? AND r.revision=?
            AND r.local_denied=0 AND r.state='decision_pending'
            AND json_extract(r.receipt_json,'$.reviewDeadlineMs')>${nowSql}
            AND i.command_id=? AND o.command_id=i.command_id
            AND o.rowid=(SELECT MAX(rowid) FROM dance_chain_observations WHERE review_id=r.review_id)
            AND json_extract(o.evidence_json,'$.canonical')=1 AND json_extract(o.evidence_json,'$.verdict')='pass'
            AND json_extract(o.evidence_json,'$.finality')='safe' AND COALESCE(json_extract(o.evidence_json,'$.removed'),0)=0)`,
        values: [reviewId, this.communityId, actor.accountId, revision, ...nowValues, review.decision!.commandId],
      } : {
        sql: `EXISTS(SELECT 1 FROM dance_reviews
          WHERE review_id=? AND community_id=? AND account_id=? AND revision=?
            AND state='awaiting_review' AND local_denied=0
            AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql})
          AND NOT EXISTS(SELECT 1 FROM dance_decision_intents WHERE review_id=?)`,
        values: [
          reviewId,
          this.communityId,
          actor.accountId,
          revision,
          ...nowValues,
          reviewId,
        ],
      },
    ];
    if (hold && showPubliclyIfPassed) {
      fences.push({
        sql: `EXISTS(SELECT 1 FROM community_media WHERE id=? AND community_id=? AND account_id=?
          AND revision=? AND purpose='private-review' AND state='ready' AND expires_at>${nowSql}
          AND json_extract(body,'$.expiresAt')>${nowSql} AND COALESCE(json_extract(body,'$.erasePending'),0)=0
          AND json_extract(body,'$.submissionId')=? AND json_extract(body,'$.recordingSha256')=?)`,
        values: [hold.mediaId, this.communityId, actor.accountId, hold.mediaRevision,
          ...nowValues, ...nowValues, reviewId, hold.digest.slice(2)],
      });
      if (hold.releaseId) fences.push({
        sql: "EXISTS(SELECT 1 FROM community_media WHERE id=? AND account_id=? AND community_id=? AND state='publishing')",
        values: [hold.releaseId, actor.accountId, this.communityId],
      });
    }
    // A canonical verdict and its snapshot stay frozen. Only awaiting choices
    // can change the review revision or be switched back off.
    const statements = renewPass ? [] : [
      this.store.stmt(
        `UPDATE dance_reviews SET revision=revision+1
         WHERE review_id=? AND community_id=? AND account_id=? AND revision=?
           AND state='awaiting_review' AND local_denied=0
           AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql}`,
        reviewId,
        this.communityId,
        actor.accountId,
        revision,
        ...nowValues,
      ),
      this.store.changed(),
      this.store.stmt(
        `INSERT INTO dance_private_visibility(review_id,community_id,account_id,show_publicly_if_passed,choice_revision,updated_at_ms)
         VALUES(?,?,?,?,?,?)
         ON CONFLICT(review_id) DO UPDATE SET
           show_publicly_if_passed=excluded.show_publicly_if_passed,
           choice_revision=excluded.choice_revision,
           updated_at_ms=excluded.updated_at_ms`,
        reviewId,
        this.communityId,
        actor.accountId,
        showPubliclyIfPassed ? 1 : 0,
        nextRevision,
        now,
      ),
      this.store.changed(),
    ];
    if (renewPass && hold?.releaseId) statements.push(
      this.store.stmt(
        `UPDATE community_media SET body=json_remove(json_set(body,
           '$.waitingSince',json_extract(body,'$.danceWaitingSince')),'$.danceWaitingSince')
         WHERE id=? AND community_id=? AND account_id=? AND state='publishing'
           AND json_extract(body,'$.waitingSince')=? AND json_extract(body,'$.danceWaitingSince') IS NOT NULL`,
        hold.releaseId, this.communityId, actor.accountId, NO_LIMIT,
      ),
    );
    if (hold) statements.push(
      this.store.stmt("UPDATE karaoke_state SET value=? WHERE key=?", JSON.stringify({
        ...hold, granted: showPubliclyIfPassed,
        choiceRevision: renewPass ? hold.choiceRevision : nextRevision,
      }), key),
      this.store.changed(),
    );
    statements.push(
      this.store.saveReceipt(
        this.communityId,
        actor.accountId,
        commandId,
        requestHash,
        reviewId,
      ),
      this.store.changed(),
    );
    try {
      await this.observed(this.store.atomic(fences, statements));
    } catch (error) {
      const recovered = await this.observed(
        this.store.receipt(
          this.communityId,
          actor.accountId,
          commandId,
          requestHash,
        ),
      );
      if (recovered) return recovered;
      throw error;
    }
    const receipt = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    insist(receipt, "dance_outcome_unknown", 503);
    return receipt;
  }

  /** Authorized non-self operator verdict commit. Atomically binds current
   * operator authority, admitted versioned operator disclosure, exact review
   * revision, seal-based 7-day deadline, and latest accepted visibility choice,
   * publishes the wallet-linked public verdict through the configured
   * publisher, and reconciles optional separate ordinary video Post release
   * for eligible public-on passes. */
  async decide(
    commandId: string,
    reviewId: string,
    revision: number,
    verdict: DanceVerdict,
    consentVersion?: string,
  ): Promise<DanceReceipt> {
    danceId(commandId);
    bytes32(reviewId);
    integer(revision, 1, Number.MAX_SAFE_INTEGER);
    insist(
      verdict === "pass" || verdict === "not_passed",
      "dance_verdict_invalid",
      400,
    );
    insist(this.verdictPublisher, "dance_v2_verdict_unavailable", 503);

    await this.session.check();
    const actor = this.session.actor;
    const requestHash = DanceStore.request("private-verdict-v2", {
      reviewId,
      revision,
      verdict,
      consentVersion: consentVersion ?? null,
    });
    const prior = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    if (prior) {
      await this.reconcileVerdictPublication(reviewId);
      await this.reconcileVideoRelease(reviewId);
      await this.observed(this.store.assert([...this.session.fences]));
      return prior;
    }

    const op = await this.observed(this.catalogue.operator(actor));
    insist(op.allowed, "dance_reviewer_forbidden", 403);

    const review = await this.observed(
      loadPrivateReview(this.store, this.db, this.communityId, reviewId),
    );
    insist(
      review.capture.learner.accountId !== actor.accountId &&
        review.capture.learner.wallet.toLowerCase() !==
          actor.wallet.toLowerCase(),
      "dance_self_review_forbidden",
      403,
    );
    insist(
      !review.decision && !review.canonical,
      "dance_decision_already_pending",
      409,
    );
    insist(
      review.state === "awaiting_review" && !review.localDenied,
      "dance_review_unavailable",
      410,
    );
    insist(review.revision === revision, "dance_revision_conflict", 409);

    const now = await this.observed(this.clockNow());
    insist(
      now < review.receipt.reviewDeadlineMs,
      "dance_review_expired",
      410,
    );

    const mediaRow = await this.observed(
      this.db
        .prepare(
          `SELECT body,expires_at,revision,state FROM community_media
           WHERE id=? AND community_id=? AND account_id=?`,
        )
        .bind(
          review.receipt.mediaId,
          this.communityId,
          review.capture.learner.accountId,
        )
        .first<{
          body: string;
          expires_at: number;
          revision: number;
          state: string;
        }>(),
    );
    insist(
      mediaRow &&
        mediaRow.state === "ready" &&
        mediaRow.revision === review.receipt.mediaRevision &&
        now < mediaRow.expires_at,
      "dance_media_unavailable",
      410,
    );
    const parsedMedia = JSON.parse(mediaRow.body) as MediaRecord;
    insist(
      !parsedMedia.erasePending && parsedMedia.submissionId === review.reviewId,
      "dance_media_unavailable",
      410,
    );

    const visRow = await this.observed(
      this.db
        .prepare(
          `SELECT show_publicly_if_passed,choice_revision
           FROM dance_private_visibility
           WHERE review_id=? AND community_id=?`,
        )
        .bind(reviewId, this.communityId)
        .first<{ show_publicly_if_passed: number; choice_revision: number }>(),
    );
    const choiceSnapshot = visRow
      ? {
          showPubliclyIfPassed: visRow.show_publicly_if_passed === 1,
          choiceRevision: visRow.choice_revision,
        }
      : {
          showPubliclyIfPassed: Boolean(review.receipt.showPubliclyIfPassed),
          choiceRevision: 1,
        };
    insist(
      choiceSnapshot.choiceRevision === revision,
      "dance_revision_conflict",
      409,
    );

    const reviewerCommitment = hashJson({
      schema: "pirate.dance-private-reviewer/2",
      communityId: this.communityId,
      accountId: actor.accountId,
      wallet: actor.wallet.toLowerCase(),
    });
    const reviewer: ReviewerContext = {
      accountId: actor.accountId,
      wallet: actor.wallet,
      identityEpoch: 1,
      groupId: reviewerCommitment,
      groupEpoch: 1,
      authorizationId: actor.bindingId,
      knownAliases: [],
      authority: "owner",
      ownerEpoch: review.capture.expected.configurationRevision,
      roleEpoch: review.capture.expected.configurationRevision,
      accountCommitment: reviewerCommitment,
      expectedConfigurationRevision:
        review.capture.expected.configurationRevision,
      expectedRulesEpoch: review.capture.expected.rulesEpoch,
      expectedMediaEpoch: review.capture.expected.mediaEpoch,
      consentVersion: consentVersion ?? "community-terms",
      publicityPolicyHash:
        review.capture.consent?.publicityPolicyHash ?? zeroHash,
      consentAccepted: true,
    };
    const preimage: DecisionIntentPreimage = {
      version: DANCE_SOURCE,
      operation: "CommitVerdict",
      commandId,
      submissionId: review.reviewId,
      capture: review.capture as unknown as DecisionIntentPreimage["capture"],
      media: review.media,
      mediaId: review.receipt.mediaId,
      mediaGeneration: review.receipt.mediaRevision,
      mediaBindingHash: review.receipt.bindingCommitment,
      trustedSubmittedAtMs: review.receipt.trustedSubmittedAtMs,
      reviewDeadlineMs: review.receipt.reviewDeadlineMs,
      reviewer,
      verdict,
      intentAcceptedAtMs: now,
      publicationChoiceSnapshot: choiceSnapshot,
      publicationMode: this.verdictPublisher.mode,
    };
    const intent: DanceDecisionIntent = {
      intentId: commandId,
      commandId,
      preimage,
      localIntegrityHash: decisionIntegrityHash(preimage),
    };
    const preimageJson = decisionEvidencePreimage(preimage);

    const finalOp = await this.observed(this.catalogue.operator(actor));
    insist(finalOp.allowed, "dance_reviewer_forbidden", 403);
    const policyFences = await this.observed(this.catalogue.context());

    const nowSql = this.now ? "?" : DANCE_DB_NOW;
    const nowValues = this.now ? [now] : [];
    const fences: DanceFence[] = [
      ...this.session.fences,
      ...policyFences,
      ...checkedFences(finalOp.fences),
      {
        sql: `EXISTS(SELECT 1 FROM dance_reviews
          WHERE review_id=? AND community_id=? AND revision=? AND local_denied=0 AND state='awaiting_review'
            AND json_extract(receipt_json,'$.mediaId')=?
            AND json_extract(receipt_json,'$.mediaRevision')=?
            AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql})
          AND NOT EXISTS(SELECT 1 FROM dance_decision_intents WHERE review_id=?)`,
        values: [
          reviewId,
          this.communityId,
          revision,
          review.receipt.mediaId,
          review.receipt.mediaRevision,
          ...nowValues,
          reviewId,
        ],
      },
      visRow
        ? {
            sql: `EXISTS(SELECT 1 FROM dance_private_visibility
              WHERE review_id=? AND community_id=? AND choice_revision=? AND show_publicly_if_passed=?)`,
            values: [
              reviewId,
              this.communityId,
              choiceSnapshot.choiceRevision,
              choiceSnapshot.showPubliclyIfPassed ? 1 : 0,
            ],
          }
        : {
            sql: `NOT EXISTS(SELECT 1 FROM dance_private_visibility WHERE review_id=? AND community_id=?)`,
            values: [reviewId, this.communityId],
          },
      {
        sql: `EXISTS(SELECT 1 FROM community_media
          WHERE id=? AND community_id=? AND account_id=? AND revision=? AND state='ready'
            AND purpose='private-review' AND COALESCE(json_extract(body,'$.erasePending'),0)=0
            AND expires_at>${nowSql})`,
        values: [
          review.receipt.mediaId,
          this.communityId,
          review.capture.learner.accountId,
          review.receipt.mediaRevision,
          ...nowValues,
        ],
      },
    ];
    const statements = [
      this.store.stmt(
        `UPDATE dance_reviews SET state='decision_pending',revision=revision+1
         WHERE review_id=? AND community_id=? AND revision=? AND state='awaiting_review' AND local_denied=0
           AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql}`,
        reviewId,
        this.communityId,
        revision,
        ...nowValues,
      ),
      this.store.changed(),
      this.store.stmt(
        `INSERT INTO dance_decision_intents VALUES(?,?,?,?)`,
        reviewId,
        commandId,
        preimageJson,
        intent.localIntegrityHash,
      ),
      this.store.stmt(
        `INSERT INTO dance_outbox VALUES(?,?,?,'decision',?,?,'held')`,
        commandId,
        this.communityId,
        reviewId,
        preimageJson,
        intent.localIntegrityHash,
      ),
      this.store.saveReceipt(
        this.communityId,
        actor.accountId,
        commandId,
        requestHash,
        reviewId,
      ),
      this.store.changed(),
    ];

    try {
      await this.observed(this.store.atomic(fences, statements));
    } catch (error) {
      const recovered = await this.observed(
        this.store.receipt(
          this.communityId,
          actor.accountId,
          commandId,
          requestHash,
        ),
      );
      if (recovered) {
        await this.reconcileVerdictPublication(reviewId);
        await this.reconcileVideoRelease(reviewId);
        return recovered;
      }
      throw error;
    }

    await this.reconcileVerdictPublication(reviewId);
    await this.reconcileVideoRelease(reviewId);

    const receipt = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    insist(receipt, "dance_outcome_unknown", 503);
    return receipt;
  }

  private async reconcileVerdictPublication(reviewId: string) {
    return this.reconciler.reconcileVerdictPublication(reviewId);
  }

  /** Explicit resumable entrypoint for workers/reconcilers to retry a pending
   * video release after a transient permission, storage, or D1 interruption. */
  async reconcilePendingRelease(reviewId: string): Promise<void> {
    bytes32(reviewId);
    await this.reconcileVideoRelease(reviewId);
  }

  private async reconcileVideoRelease(reviewId: string): Promise<void> {
    return this.reconciler.reconcileVideoRelease(reviewId);
  }

  /** Bounded, session-free scheduled reconciler that drains persisted
   * dance_decision_intents whose latest observation is not canonical and
   * non-removed, or whose video release row is missing, pending, or failed.
   * Reuses DanceDecisionReconciler without any session state, checks current()
   * before each publication, between publication and video release, and after
   * the sweep, advances an optional afterReviewId cursor to prevent starvation
   * past stuck reviews, and isolates per-review errors. */
  static async reconcilePendingDecisions(input: {
    db: D1Database;
    communityId: string;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    media: CommunityMedia;
    verdictPublisher: DancePrivateVerdictPublisher;
    now?: () => number;
    current?: () => Promise<void>;
    /** Live authority check before mutating or publishing an individual review. */
    actionCurrent?: () => Promise<void>;
    limit?: number;
    afterReviewId?: string;
  }): Promise<{
    scanned: number;
    reconciled: number;
    failed: number;
    errors: Array<{
      reviewId: string;
      stage: "verdict" | "release";
      code: string;
    }>;
    nextAfterReviewId: string;
  }> {
    const communityId = bytes32(input.communityId);
    const rawLimit = input.limit ?? 20;
    const limit = Math.max(
      1,
      Math.min(50, Math.trunc(Number.isFinite(rawLimit) ? rawLimit : 20)),
    );
    const afterReviewId = input.afterReviewId ?? "";
    await input.current?.();
    const rows = await input.db
      .prepare(
        `SELECT r.review_id
         FROM dance_reviews r
         JOIN dance_decision_intents i ON i.review_id = r.review_id
         LEFT JOIN dance_private_video_releases v
           ON v.review_id = r.review_id AND v.community_id = r.community_id
         WHERE r.community_id = ?
           AND (? = '' OR r.review_id > ?)
           AND (
             NOT EXISTS (
               SELECT 1
               FROM dance_chain_observations o
               WHERE o.review_id = r.review_id
                 AND o.rowid = (
                   SELECT o2.rowid
                   FROM dance_chain_observations o2
                   WHERE o2.review_id = r.review_id
                   ORDER BY o2.rowid DESC
                   LIMIT 1
                 )
                 AND o.command_id = i.command_id
                 AND json_extract(o.evidence_json, '$.canonical') = 1
                 AND COALESCE(json_extract(o.evidence_json, '$.removed'), 0) = 0
             )
             OR v.review_id IS NULL
             OR v.release_state = 'pending'
           )
         ORDER BY r.review_id ASC
         LIMIT ?`,
      )
      .bind(communityId, afterReviewId, afterReviewId, limit)
      .all<{ review_id: string }>();

    const reconciler = new DanceDecisionReconciler({
      db: input.db,
      store: new DanceStore(input.db),
      catalogue: input.catalogue,
      media: input.media,
      communityId,
      now: input.now ?? input.catalogue.now,
      verdictPublisher: input.verdictPublisher,
    });

    const errorCodeOf = (error: unknown): string =>
      error instanceof CommunityError
        ? error.code
        : "dance_recovery_failed";

    // Every verdict waits some minutes for the chain. That is no fault.
    const VERDICT_WAITS = new Set(["dance_verdict_finality_pending", "dance_chain_time_pending"]);
    let reconciled = 0;
    let failed = 0;
    const errors: Array<{
      reviewId: string;
      stage: "verdict" | "release";
      code: string;
    }> = [];
    const liveCurrent = input.actionCurrent ?? input.current;
    for (const row of rows.results) {
      await liveCurrent?.();
      let verdictOk = false;
      try {
        await reconciler.reconcileVerdictPublication(row.review_id);
        verdictOk = true;
      } catch (error) {
        failed++;
        // Nobody waits for this answer, so the operator reads the reason in the log.
        if (!VERDICT_WAITS.has(errorCodeOf(error))) logUnnamedError("dance verdict", error);
        errors.push({
          reviewId: row.review_id,
          stage: "verdict",
          code: errorCodeOf(error),
        });
      }
      if (!verdictOk) continue;
      await liveCurrent?.();
      try {
        await reconciler.reconcileVideoRelease(row.review_id);
        reconciled++;
      } catch (error) {
        failed++;
        errors.push({
          reviewId: row.review_id,
          stage: "release",
          code: errorCodeOf(error),
        });
      }
    }
    await input.current?.();
    const nextAfterReviewId =
      rows.results.length === limit
        ? rows.results[rows.results.length - 1]!.review_id
        : "";
    return {
      scanned: rows.results.length,
      reconciled,
      failed,
      errors,
      nextAfterReviewId,
    };
  }

  /** Public, signed-out-readable wallet-linked verdict readback backed
   * directly by persisted D1 observations so readback survives runtime restart.
   * Omits private accountId, mediaId, consent receipts, and video choice. */
  static async publicVerdicts(input: {
    db: D1Database;
    communityId: string;
    /** The current configuration. A published verdict was given under its own
     * revision, so the present Dance policy has no say in reading it. */
    configurationFence(): Promise<DanceFence>;
    wallet?: string | null;
    songKey?: string | null;
  }): Promise<DancePublicVerdictsPage> {
    const communityId = bytes32(input.communityId);
    const store = new DanceStore(input.db);
    let walletFilter: string | null = null;
    if (input.wallet) {
      insist(/^0x[0-9a-fA-F]{40}$/.test(input.wallet), "dance_invalid_wallet", 400);
      walletFilter = input.wallet.toLowerCase();
    }
    let songFilter: string | null = null;
    if (input.songKey) {
      songFilter = bytes32(input.songKey);
    }
    // Dance has not started here, so there is nothing to list.
    const started = await input.db
      .prepare("SELECT 1 AS started FROM dance_host_context WHERE community_id=?")
      .bind(communityId)
      .first();
    if (!started)
      return {
        version: "pirate.dance-public-verdicts/1",
        communityId,
        items: [],
      };
    const rows = await input.db
      .prepare(
        `SELECT r.review_id, c.capture_json, i.preimage_json,
          (SELECT e.evidence_json FROM dance_chain_observations e
           WHERE e.review_id=r.review_id ORDER BY e.rowid DESC LIMIT 1) AS evidence_json
         FROM dance_reviews r
         JOIN dance_captures c ON c.capture_id=r.review_id
         JOIN dance_decision_intents i ON i.review_id=r.review_id
         WHERE r.community_id=?
           AND EXISTS(SELECT 1 FROM dance_chain_observations e WHERE e.review_id=r.review_id)
         ORDER BY r.review_id ASC`,
      )
      .bind(communityId)
      .all<{
        review_id: string;
        capture_json: string;
        preimage_json: string;
        evidence_json: string | null;
      }>();
    await store.assert([await input.configurationFence()]);
    const items: DancePublicVerdict[] = [];
    for (const row of rows.results) {
      if (!row.evidence_json) continue;
      const evidence = JSON.parse(row.evidence_json) as DanceCanonicalEvidence;
      if (!evidence.canonical) continue;
      const rawCapture = JSON.parse(row.capture_json) as Record<string, unknown>;
      if (rawCapture.version !== "pirate.dance/2") continue;
      const capture = parseDanceCaptureV2(rawCapture, false);
      if (capture.publication.kind !== "private") continue;
      const wallet = capture.learner.wallet.toLowerCase();
      if (walletFilter && wallet !== walletFilter) continue;
      if (songFilter && capture.songKey !== songFilter) continue;
      const preimage = JSON.parse(row.preimage_json) as DecisionIntentPreimage;
      items.push({
        version: "pirate.dance-public-verdict/1",
        communityId,
        reviewId: row.review_id,
        wallet,
        songKey: capture.songKey,
        songRevision: capture.songRevision,
        referenceId: capture.reference?.id ?? null,
        verdict: evidence.verdict,
        committedAtSeconds: evidence.committedAtSeconds,
        finality: evidence.finality,
        blockNumber: evidence.blockNumber,
        blockHash: evidence.blockHash,
        transactionHash: evidence.transactionHash,
        logIndex: evidence.logIndex,
        evidenceHash: evidence.evidenceHash,
        sourceHash: evidence.source.sourceHash,
        publicationMode:
          preimage.publicationMode ?? "local-simulated-chain/1",
      });
    }
    return {
      version: "pirate.dance-public-verdicts/1",
      communityId,
      items,
    };
  }

  static async playbackAuthority(input: {
    db: D1Database;
    communityId: string;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    source3: DanceSource3Bindings;
    actor: MediaActor;
    media: MediaRecord;
    now?: () => number;
  }): Promise<boolean> {
    const communityId = bytes32(input.communityId);
    const store = new DanceStore(input.db);
    const { actor, media } = input;
    if (!media.submissionId) {
      return input.source3.preview(actor, media);
    }
    const review = await loadPrivateReview(
      store,
      input.db,
      communityId,
      media.submissionId,
    );
    insist(
      review.receipt.mediaId === media.id &&
        review.receipt.mediaRevision === media.revision,
      "dance_media_changed",
      409,
    );
    const clock = input.now ?? input.catalogue.now;
    const now = clock ? clock() : await store.now();
    // Timely submitted review stays playable until reviewDeadlineMs (7 days
    // from server upload seal), independent of the short capture expiry.
    insist(
      !review.localDenied &&
        review.state === "awaiting_review" &&
        now < review.receipt.reviewDeadlineMs &&
        now < media.expiresAt &&
        !media.erasePending,
      "dance_media_unavailable",
      410,
    );
    const binding = await input.db
      .prepare(
        `SELECT capture_id,capture_hash FROM dance_source3_requests
         WHERE community_id=? AND account_id=? AND request_id=?`,
      )
      .bind(communityId, media.accountId, media.requestId)
      .first<{ capture_id: string; capture_hash: string }>();
    insist(
      binding &&
        binding.capture_id === review.reviewId &&
        binding.capture_hash === review.capture.captureHash,
      "dance_source3_original_missing",
      403,
    );

    const resolved = await resolvePrivateActor(input.db, actor.accountId);
    insist(resolved, "dance_private_playback_forbidden", 403);

    const nowSql = clock ? "?" : DANCE_DB_NOW;
    const nowValues = clock ? [now] : [];
    const stateFences: DanceFence[] = [
      {
        sql: `EXISTS(SELECT 1 FROM dance_reviews
          WHERE review_id=? AND community_id=? AND revision=? AND local_denied=0 AND state='awaiting_review'
            AND json_extract(receipt_json,'$.mediaId')=?
            AND json_extract(receipt_json,'$.mediaRevision')=?
            AND json_extract(receipt_json,'$.reviewDeadlineMs')>${nowSql})`,
        values: [
          review.reviewId,
          communityId,
          review.revision,
          media.id,
          media.revision,
          ...nowValues,
        ],
      },
      {
        sql: `EXISTS(SELECT 1 FROM community_media
          WHERE id=? AND community_id=? AND account_id=? AND revision=? AND state='ready'
            AND purpose='private-review' AND COALESCE(json_extract(body,'$.erasePending'),0)=0
            AND expires_at>${nowSql})`,
        values: [
          media.id,
          communityId,
          media.accountId,
          media.revision,
          ...nowValues,
        ],
      },
    ];

    if (actor.accountId === media.accountId) {
      insist(
        resolved.wallet === review.capture.learner.wallet,
        "dance_private_playback_forbidden",
        403,
      );
      await store.assert([
        ...(await input.catalogue.context()),
        await input.catalogue.account(resolved),
        ...stateFences,
      ]);
      return true;
    }

    // Current authorized non-self operator watches privately to judge regardless
    // of whether showPubliclyIfPassed is true or false.
    const op = await input.catalogue.operator(resolved);
    insist(op.allowed, "dance_private_playback_forbidden", 403);
    await store.assert([...checkedFences(op.fences), ...stateFences]);
    return true;
  }

  /** Whether this person may take a public clip of someone else down. */
  static async publicClipAuthority(input: {
    db: D1Database;
    communityId: string;
    operator: ReturnType<typeof createDancePrivateCatalogue>["publicVideoOperator"];
    actor: MediaActor;
    media: MediaRecord;
  }): Promise<boolean> {
    if (
      input.actor.accountId === input.media.accountId ||
      input.media.purpose !== "public-feed" ||
      input.media.communityId !== input.communityId
    )
      return false;
    try {
      const actor = await resolvePrivateActor(input.db, input.actor.accountId);
      if (!actor) return false;
      const authority = await input.operator(actor);
      if (!authority.allowed) return false;
      await new DanceStore(input.db).assert(checkedFences(authority.fences));
      return true;
    } catch (error) {
      if (
        error instanceof CommunityError &&
        [401, 403, 404, 409, 410].includes(error.status)
      )
        return false;
      throw error;
    }
  }

  static async reviewAuthority(input: {
    db: D1Database;
    communityId: string;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    actor: MediaActor;
    media: MediaRecord;
    now?: () => number;
  }): Promise<boolean> {
    if (input.actor.accountId === input.media.accountId) return false;
    if (
      input.media.purpose === "public-feed" &&
      input.media.communityId === input.communityId
    )
      return DancePrivateReviewService.publicClipAuthority({
        ...input,
        operator: input.catalogue.publicVideoOperator,
      });
    try {
      const communityId = bytes32(input.communityId);
      const store = new DanceStore(input.db);
      if (!input.media.submissionId) return false;
      const review = await loadPrivateReview(
        store,
        input.db,
        communityId,
        input.media.submissionId,
      );
      if (review.receipt.mediaId !== input.media.id || review.localDenied)
        return false;
      const clock = input.now ?? input.catalogue.now;
      const now = clock ? clock() : await store.now();
      if (now >= review.receipt.reviewDeadlineMs) return false;
      const resolved = await resolvePrivateActor(input.db, input.actor.accountId);
      if (!resolved) return false;
      const op = await input.catalogue.operator(resolved);
      if (!op.allowed) return false;
      await store.assert(checkedFences(op.fences));
      return true;
    } catch (error) {
      if (
        error instanceof CommunityError &&
        [401, 403, 404, 409, 410].includes(error.status)
      )
        return false;
      throw error;
    }
  }
}
