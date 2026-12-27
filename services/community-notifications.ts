import { accountSession, isMemberAction, namedSignInEnd, sessionOrigin, type AuthContext } from "../packages/community/accounts.ts";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../apps/web/src/api-contract.ts";
import { insist } from "../packages/community/common.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { dancesToReview, reviewedDances } from "../packages/dance/store.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { RewardStore } from "../packages/rewards/store.ts";

const LIMIT = 50;
/** Taking a video out of storage and off the chain, or waiting on funds for a
 * post, takes a few runs of the schedule at most. After this long the operator
 * is told. */
const WAIT_LATE_MS = 10 * 60_000;
/** A song's recognition check normally finishes in minutes. After an hour the
 * operator is told so they can ask the server operator to check it. */
export const SONG_CHECK_LATE_MS = 60 * 60_000;
/** Posts waiting on unreachable or refusing Filebase storage notify the owner
 * after half an hour and clear automatically once they move on. */
export const STORAGE_WAIT_LATE_MS = 30 * 60_000;
/** The operator is told a second time when a dance has less than this left. */
const DANCE_ENDS_SOON_MS = 2 * 86_400_000;

const earliest = (...values: (number | null)[]) => {
  const times = values.filter((value): value is number => value !== null);
  return times.length ? Math.min(...times) : null;
};

/** Queries by the phase where `publication_publisher_balance_low` is written so
 * SQLite uses `due_publication_jobs(phase)` and tests `error_code` before JSON. */
export const SONGS_WAITING_FOR_FUNDS_SQL = `SELECT MIN(created_at) AS at FROM publication_jobs
  WHERE phase='publication'
    AND error_code='publication_publisher_balance_low'
    AND created_at<=?
    AND lower(json_extract(authority_json,'$.communityId'))=?`;

/** Queries by the phases where a song waits for its recognition check so SQLite
 * uses `due_publication_jobs(phase)` and tests `created_at` and `error_code` before JSON. */
export const SONGS_WAITING_FOR_CHECK_SQL = `SELECT MIN(created_at) AS at FROM publication_jobs
  WHERE phase IN ('catalog_reserve','uncertain')
    AND created_at<?
    AND COALESCE(error_code,'') NOT IN ('publication_permission_ended','publication_upload_unclear')
    AND (phase='catalog_reserve' OR json_extract(progress_json,'$.resumePhase')='catalog_reserve')
    AND lower(json_extract(authority_json,'$.communityId'))=?`;

async function songsWaitingForFunds(
  db: D1Database,
  communityId: string,
  before: number,
): Promise<number | null> {
  const row = await db
    .prepare(SONGS_WAITING_FOR_FUNDS_SQL)
    .bind(before, communityId.toLowerCase())
    .first<{ at: number | null }>();
  return typeof row?.at === "number" ? row.at : null;
}

async function songsWaitingForCheck(
  db: D1Database,
  communityId: string,
  before: number,
): Promise<number | null> {
  const row = await db
    .prepare(SONGS_WAITING_FOR_CHECK_SQL)
    .bind(before, communityId.toLowerCase())
    .first<{ at: number | null }>();
  return typeof row?.at === "number" ? row.at : null;
}

/** What a member has to look at, read from the records that already hold it, so
 * a restart or an upgrade loses nothing and a claimed prize leaves by itself.
 * A feature the community does not run lists nothing: its page would not open. */
export async function communityNotificationsApi(
  request: Request,
  ports: {
    db: D1Database;
    context: AuthContext;
    rewards: RewardsProfile | null;
    /** Also the host of the community's videos. */
    dance: boolean;
    /** Work in the background that keeps failing. Only the controller sees it. */
    failing?: () => { job: MaintenanceJob; since: number; code?: string }[];
    /** When the speech service began being refused, if no later call succeeded. */
    speechRefused?: () => Promise<number | null>;
    /** When Filebase began returning HTTP 402 while posts still wait. */
    storagePlanFull?: () => Promise<number | null>;
    /** Earliest time posts began waiting on unreachable or refusing storage. */
    storageWaiting?: () => Promise<number | null>;
    controller?: () => Promise<string>;
    /** The mounted service must still authorize the exact named page at delivery. */
    recheckNamed?: (scope: string) => Promise<void>;
    now?: () => number;
  },
): Promise<Response> {
  insist(request.method === "GET", "method_not_allowed", 405);
  insist(!new URL(request.url).search, "invalid_request", 400);
  const { db, context } = ports,
    // A winner has 30 days for the claim, also while the account is blocked.
    session = await accountSession(request, db, context, undefined, { evenBlocked: true }),
    wallet = session.wallet.toLowerCase(),
    now = (ports.now ?? Date.now)(),
    late = now - WAIT_LATE_MS,
    checkLate = now - SONG_CHECK_LATE_MS,
    storageLate = now - STORAGE_WAIT_LATE_MS,
    media = ports.dance ? new MediaRepository(db, context.communityId) : null,
    rewardStore = ports.rewards ? new RewardStore(db, ports.rewards) : null,
    ordinary = !isMemberAction(request),
    rewardsOperator = ordinary && ports.rewards !== null && wallet === ports.rewards.operatorWallet.toLowerCase();
  const [prizes, claimedPrizes, dances, videos, removals, waiting, songFunds, videoFunds, speechAt, storageFullAt, rawStorageWaitAt, songCheckAt] =
    await Promise.all([
      rewardStore ? rewardStore.claimable(session.account_id, wallet, now, LIMIT) : [],
      rewardStore && rewardsOperator ? rewardStore.claimedUnpaid(LIMIT) : [],
      ports.dance
        ? reviewedDances(db, context.communityId, session.account_id, wallet, LIMIT)
        : [],
      media ? media.failedVideos(session.account_id, LIMIT) : [],
      media ? media.lateRemovals(late, LIMIT) : [],
      ports.dance ? dancesToReview(db, context.communityId, session.account_id, now, DANCE_ENDS_SOON_MS) : null,
      songsWaitingForFunds(db, context.communityId, late),
      media ? media.waitingForFunds(late) : null,
      ports.speechRefused ? ports.speechRefused().catch(() => null) : null,
      ports.storagePlanFull ? ports.storagePlanFull().catch(() => null) : null,
      ports.storageWaiting ? ports.storageWaiting().catch(() => null) : null,
      songsWaitingForCheck(db, context.communityId, checkLate),
    ]);
  const storageWaitAt =
    rawStorageWaitAt !== null && rawStorageWaitAt < storageLate
      ? rawStorageWaitAt
      : null;
  const fundsAt = earliest(songFunds, videoFunds),
    failing = ports.failing?.() ?? [],
    operator = ordinary && (failing.length + removals.length > 0 || waiting !== null ||
      fundsAt !== null || speechAt !== null || storageFullAt !== null ||
      storageWaitAt !== null || songCheckAt !== null) &&
      (await ports.controller?.().catch(() => undefined))?.toLowerCase() === wallet;
  // The first two kinds are the ones Telegram notices already use.
  const items: CommunityNotification[] = [
    ...prizes.map((prize) => ({
      kind: "claim_ready" as const,
      id: prize.credit_id,
      at: prize.ready_at,
      amountAtomic: prize.amount_atomic,
      tokenDecimals: ports.rewards!.decimals,
    })),
    ...claimedPrizes.map((prize) => ({
      kind: "prize_claimed" as const,
      id: prize.credit_id,
      at: prize.ready_at,
      amountAtomic: prize.amount_atomic,
      tokenDecimals: ports.rewards!.decimals,
    })),
    ...dances.map((dance) => ({
      kind: "dance_reviewed" as const,
      id: dance.review_id,
      at: dance.reviewed_at,
      verdict: dance.verdict,
    })),
    // When it failed is not kept. A second try keeps the id, so it is told once.
    ...videos.map((video) => ({
      kind: "video_failed" as const,
      id: video.id,
      at: video.sealedAt ?? video.createdAt,
      ...(video.error ? { reason: video.error } : {}),
    })),
    ...(operator ? failing : []).map(({ job, since, code }) => ({
      kind: "site_job_failing" as const,
      id: code ? `${job}:${since}:${code}` : `${job}:${since}`,
      at: since,
      job,
      ...(code ? { reason: code } : {}),
    })),
    ...(operator ? removals : []).map(({ id, at }) => ({
      kind: "removal_unfinished" as const,
      id,
      at,
    })),
    ...(operator && waiting ? [{
      kind: "dances_waiting" as const,
      id: String(waiting.toldAt),
      at: waiting.newestAt,
      count: waiting.count,
      firstEndsAt: waiting.firstEndsAt,
    }] : []),
    ...(operator && fundsAt !== null ? [{
      kind: "posting_funds_low" as const,
      id: String(fundsAt),
      at: fundsAt,
    }] : []),
    ...(operator && speechAt !== null ? [{
      kind: "speech_refused" as const,
      id: String(speechAt),
      at: speechAt,
    }] : []),
    ...(operator && storageFullAt !== null ? [{
      kind: "storage_plan_full" as const,
      id: String(storageFullAt),
      at: storageFullAt,
    }] : []),
    ...(operator && storageWaitAt !== null ? [{
      kind: "storage_waiting" as const,
      id: String(storageWaitAt),
      at: storageWaitAt,
    }] : []),
    ...(operator && songCheckAt !== null ? [{
      kind: "song_check_waiting" as const,
      id: String(songCheckAt),
      at: songCheckAt,
    }] : []),
  ].sort((a, b) => b.at - a.at);
  const value: CommunityNotifications = {
    schema: "pirate.community-notifications/1",
    communityId: context.communityId,
    items,
  };
  const scope = sessionOrigin(request, context);
  if (!ordinary) await ports.recheckNamed?.(scope);
  // Named actions carry a session snapshot. Check the original row for both
  // routes after the last asynchronous lookup, even for a blocked winner.
  const expiresAt = await db.prepare(
    `SELECT s.expires_at FROM community_sessions s
     JOIN community_accounts a ON a.account_id=s.account_id
     JOIN credential_bindings c ON c.account_id=s.account_id AND c.binding_id=s.binding_id
     WHERE s.session_hash=? AND s.community_id=? AND s.community_origin=?
       AND s.account_id=? AND s.binding_id=? AND s.csrf_token=? AND a.author_id=?
       AND c.namespace='moss' AND c.network=6343 AND c.subject=?`,
  ).bind(session.session_hash, context.communityId, scope,
    session.account_id, session.binding_id, session.csrf_token, session.author_id, session.wallet)
    .first<number>("expires_at");
  const delivery = Date.now();
  insist(expiresAt !== null && expiresAt > delivery && session.expires_at > delivery &&
    (ordinary || namedSignInEnd(session) > delivery), "session_required", 401);
  return Response.json(value);
}
