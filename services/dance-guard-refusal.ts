import { CommunityError } from "../packages/community/common.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import type { DanceStore } from "../packages/dance/store.ts";

export interface PrivateMediaRetentionLookup {
  communityId: string;
  accountId: string;
  mediaId: string;
}

type CaptureRefusalInfo = Pick<PrivateCaptureV2, "expiresAtMs" | "offer">;

async function loadCaptureInfo(
  db: D1Database,
  communityId: string,
  accountId: string,
  captureId: string,
): Promise<CaptureRefusalInfo | null> {
  const row = await db
    .prepare(
      "SELECT capture_json FROM dance_captures WHERE capture_id=? AND community_id=? AND account_id=? LIMIT 1",
    )
    .bind(captureId, communityId, accountId)
    .first<{ capture_json: string }>();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.capture_json) as Partial<PrivateCaptureV2>;
    if (
      parsed.version === "pirate.dance/2" &&
      typeof parsed.expiresAtMs === "number"
    ) {
      return {
        expiresAtMs: parsed.expiresAtMs,
        offer: parsed.offer ?? null,
      };
    }
  } catch {
    return null;
  }
  return null;
}

async function loadCaptureIdForMedia(
  db: D1Database,
  media: PrivateMediaRetentionLookup,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT r.capture_id FROM community_media m
       JOIN dance_source3_requests r
         ON r.community_id=m.community_id AND r.account_id=m.account_id AND r.request_id=m.request_id
       WHERE m.id=? AND m.community_id=? AND m.account_id=? LIMIT 1`,
    )
    .bind(media.mediaId, media.communityId, media.accountId)
    .first<{ capture_id: string }>();
  return row?.capture_id ?? null;
}

async function isOfferClosedAt(
  db: D1Database,
  offer: PrivateCaptureV2["offer"],
  offerId: string | null | undefined,
  dbNow: number,
): Promise<boolean> {
  if (offer) {
    if (dbNow >= offer.cutoffAtMs) return true;
    const row = await db
      .prepare(
        "SELECT state, cutoff_at FROM reward_offers WHERE offer_id=? AND input_hash=? LIMIT 1",
      )
      .bind(offer.offerId, offer.inputHash)
      .first<{ state: string; cutoff_at: number }>();
    return Boolean(row && (row.state !== "open" || row.cutoff_at <= dbNow));
  }
  if (!offerId) return false;
  const row = await db
    .prepare(
      "SELECT state, cutoff_at FROM reward_offers WHERE offer_id=? LIMIT 1",
    )
    .bind(offerId)
    .first<{ state: string; cutoff_at: number }>();
  return Boolean(row && (row.state !== "open" || row.cutoff_at <= dbNow));
}

async function readPrivateMediaStateAt(
  db: D1Database,
  media: PrivateMediaRetentionLookup,
  dbNow: number,
): Promise<{ keptPrivately: boolean; mediaExpired: boolean }> {
  const row = await db
    .prepare(
      `SELECT state,
              expires_at,
              COALESCE(json_extract(body,'$.erasePending'),0) AS erase_pending,
              json_extract(body,'$.submissionId') AS submission_id
       FROM community_media
       WHERE id=? AND community_id=? AND account_id=?
         AND purpose='private-review'
       LIMIT 1`,
    )
    .bind(media.mediaId, media.communityId, media.accountId)
    .first<{
      state: string;
      expires_at: number;
      erase_pending: number;
      submission_id: string | null;
    }>();
  if (!row) return { keptPrivately: false, mediaExpired: false };
  const mediaExpired = row.expires_at <= dbNow;
  const keptPrivately =
    row.state === "ready" &&
    row.erase_pending === 0 &&
    row.submission_id === null &&
    !mediaExpired;
  return { keptPrivately, mediaExpired };
}

/** Single shared post-guard-refusal classifier on the SQLite DB clock (`store.now()`).
 * Only translates already-existing guard/expiry refusals (`dance_fence_changed`,
 * `dance_offer_changed`, `dance_capture_expired`); never alters an accepted outcome.
 * Capture lookups are strictly scoped to `(community_id, account_id, capture_id)`.
 * If translation itself fails, retains the original error unless `observe()` (session check) fails. */
export async function classifyDanceGuardRefusal(input: {
  db: D1Database;
  store: DanceStore;
  communityId: string;
  accountId?: string | null;
  error: unknown;
  capture?: CaptureRefusalInfo | null;
  captureId?: string | null;
  offerId?: string | null;
  privateMedia?: PrivateMediaRetentionLookup | null;
  extraExpiryMs?: readonly number[];
  observe?: () => Promise<void>;
}): Promise<unknown> {
  const { error } = input;
  if (
    !(error instanceof CommunityError) ||
    (error.code !== "dance_fence_changed" &&
      error.code !== "dance_offer_changed" &&
      error.code !== "dance_capture_expired")
  ) {
    return error;
  }
  const runDb = async <T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
    try {
      return { ok: true, value: await fn() };
    } catch {
      return { ok: false };
    }
  };
  const nowRes = await runDb(() => input.store.now());
  if (!nowRes.ok) return error;
  const dbNow = nowRes.value;
  await input.observe?.();

  let mediaState = { keptPrivately: false, mediaExpired: false };
  if (input.privateMedia) {
    const mediaRes = await runDb(() =>
      readPrivateMediaStateAt(input.db, input.privateMedia!, dbNow),
    );
    if (!mediaRes.ok) return error;
    mediaState = mediaRes.value;
  }
  const { keptPrivately } = mediaState;
  await input.observe?.();

  let capture = input.capture ?? null;
  if (!capture && input.accountId) {
    let captureId = input.captureId ?? null;
    if (!captureId && input.privateMedia) {
      const capIdRes = await runDb(() =>
        loadCaptureIdForMedia(input.db, input.privateMedia!),
      );
      if (!capIdRes.ok) return error;
      captureId = capIdRes.value;
    }
    if (captureId) {
      const capRes = await runDb(() =>
        loadCaptureInfo(input.db, input.communityId, input.accountId!, captureId!),
      );
      if (!capRes.ok) return error;
      capture = capRes.value;
      await input.observe?.();
    }
  }
  if (!capture && !input.offerId && !input.privateMedia) return error;

  const closedRes = await runDb(() =>
    isOfferClosedAt(input.db, capture?.offer ?? null, input.offerId, dbNow),
  );
  if (!closedRes.ok) return error;
  if (closedRes.value) {
    await input.observe?.();
    return new CommunityError("dance_offer_closed", 409, { keptPrivately });
  }

  const expired =
    error.code === "dance_capture_expired" ||
    mediaState.mediaExpired ||
    (capture !== null && dbNow >= capture.expiresAtMs) ||
    (input.extraExpiryMs?.some((deadline) => dbNow >= deadline) ?? false);
  if (expired) {
    return new CommunityError("dance_capture_expired", 410, { keptPrivately });
  }
  return new CommunityError(error.code, error.status, { keptPrivately });
}
