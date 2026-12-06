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
import type { Address, Hex } from "viem";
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
import type {
  MediaActor,
  MediaRecord,
} from "../packages/community-media/contracts.ts";
import {
  parseDanceCaptureV2,
  type PrivateCaptureV2,
} from "../packages/dance/capture-v2.ts";
import {
  REVIEW_WINDOW_MS,
  type DanceFence,
  type DanceMediaBinding,
  type DanceMediaSubmissionReceipt,
  type DanceOperatorQueue,
  type DanceOperatorReview,
  type DanceReceipt,
  type DanceReview,
} from "../packages/dance/contracts.ts";
import {
  sameDanceTarget,
  type DanceProductionTarget,
} from "../packages/dance/production.ts";
import { DANCE_DB_NOW, DanceStore } from "../packages/dance/store.ts";
import { danceId, validateFence } from "../packages/dance/validation.ts";
import type { CommunityMedia } from "./community-media.ts";
import type { createDancePrivateCatalogue } from "./dance-private-catalogue.ts";
import {
  DancePrivateRequestSession,
  type DancePrivateActor,
} from "./dance-private-session.ts";
import type { DanceSource3Bindings } from "./dance-source3-bindings.ts";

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
 * Deliberately excludes capture.learner (accountId/wallet), consent receipt,
 * and receipt.showPubliclyIfPassed. */
export function projectOperatorReview(
  review: DancePrivateReview,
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
    startSample: review.capture.startSample,
    durationSamples: review.capture.durationSamples,
    rubricText: review.capture.rubricText,
    mediaId: review.receipt.mediaId,
    reviewDeadlineMs: review.receipt.reviewDeadlineMs,
    state: "awaiting_review",
  };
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
  return {
    ...raw,
    capture: capture as PrivateCaptureV2,
    decision: null,
    canonical: null,
  };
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

  constructor(input: {
    db: D1Database;
    session: DancePrivateRequestSession;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    media: CommunityMedia;
    source3: DanceSource3Bindings;
    communityId: string;
    now?: () => number;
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

  private async clockNow(): Promise<number> {
    return this.now ? this.now() : this.store.now();
  }

  async submit(raw: unknown): Promise<DanceReceipt> {
    const body = object(raw);
    exact(body, [
      "commandId",
      "captureId",
      "mediaId",
      "recordingSha256",
      "showPubliclyIfPassed",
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

    await this.session.check();
    const actor = this.session.actor;
    const requestHash = DanceStore.request("private-submit-v2", {
      captureId,
      mediaId,
      recordingSha256,
      showPubliclyIfPassed,
    });
    const prior = await this.observed(
      this.store.receipt(this.communityId, actor.accountId, commandId, requestHash),
    );
    if (prior) {
      await this.observed(this.store.assert([...this.session.fences]));
      return prior;
    }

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
  }

  /** Account-private participant detail only. Operators must use the separate
   * blind operator projection route GET /api/dance/queue/:id. */
  async get(reviewId: string): Promise<DancePrivateReview> {
    bytes32(reviewId);
    await this.session.check();
    const actor = this.session.actor;
    const review = await this.observed(
      loadPrivateReview(this.store, this.communityId, reviewId),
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
    await this.observed(
      this.store.assert([...this.session.fences, ...authFences]),
    );
    return expired ? { ...review, state: "expired" } : review;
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
      loadPrivateReview(this.store, this.communityId, reviewId),
    );
    insist(
      review.capture.learner.accountId !== actor.accountId,
      "dance_self_review_forbidden",
      403,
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
    return projectOperatorReview(review);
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
      for (let i = 0; i < page.ids.length; i++) {
        const id = page.ids[i]!;
        after = id;
        scanned++;
        try {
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
    return {
      version: "pirate.dance-operator-queue/1",
      items,
      cursor: more ? after : null,
      skipped: { count: skipped, reasons },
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
      loadPrivateReview(this.store, this.communityId, reviewId),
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
    const review = await loadPrivateReview(store, communityId, media.submissionId);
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

  static async reviewAuthority(input: {
    db: D1Database;
    communityId: string;
    catalogue: ReturnType<typeof createDancePrivateCatalogue>;
    actor: MediaActor;
    media: MediaRecord;
    now?: () => number;
  }): Promise<boolean> {
    if (!input.media.submissionId || input.actor.accountId === input.media.accountId)
      return false;
    try {
      const communityId = bytes32(input.communityId);
      const store = new DanceStore(input.db);
      const review = await loadPrivateReview(
        store,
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
