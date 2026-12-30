import { getAddress } from "viem";
import { accountSession, isMemberAction, type AuthContext } from "../packages/community/accounts.ts";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../apps/web/src/api-contract.ts";
import { isBlocked } from "../packages/community/blocks.ts";
import { insist } from "../packages/community/common.ts";
import { failedFileUntil, mayRetry } from "../packages/community-media/validation.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import type { ProgramRestartNotice } from "../packages/community-media/room.ts";
import { dancesToReview, reviewedDances } from "../packages/dance/store.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import type { StoredMedia } from "./community-media.ts";
import { lateWithdrawnSongPinRemovals } from "./early-pin-removal.ts";
import { readFeeWatchState, type FeeWatchState } from "./owner-fee-watch.ts";
import { songChangeKey } from "./song-changes.ts";
import { discussionHoldKey } from "./song-thread.ts";

const LIMIT = 50;
const CLAIMED_UNPAID_LIMIT = 500;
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

/** Rows that need an action stand above newer rows that only tell something. */
const WARNINGS: ReadonlySet<CommunityNotification["kind"]> = new Set([
  "claim_ready", "video_failed",
  "prize_claimed", "prize_claimed_at_site", "site_job_failing",
  "dances_waiting", "dances_waiting_at_site", "posting_funds_low", "speech_refused",
  "storage_plan_full", "storage_waiting", "song_check_waiting", "phone_certificate_late",
  "song_removal_impossible", "fee_balance_low", "program_restarting",
]);

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SAFE_CODE = /^[a-z0-9_]+$/;

function validAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || !ADDRESS.test(value)) return undefined;
  try {
    return getAddress(value.toLowerCase());
  } catch {
    return undefined;
  }
}

const safeCode = (value: string | undefined) =>
  value && SAFE_CODE.test(value) ? value : undefined;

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

/** Replies and comments are looked for among this many of the newest comments. */
const RECENT_COMMENTS = 1000;

/** Replies to the member's comments and comments on their songs, one row for each
 * comment or song. No index leads from a member to replies. So this reads the newest
 * comments by row order, which the plus sign keeps, and finds what each one answers
 * by its id: a long history costs nothing, and an old reply leaves the list. */
async function commentNotices(
  db: D1Database,
  communityId: string,
  member: { account_id: string; author_id: string },
): Promise<CommunityNotification[]> {
  // An older community can still be without the comment tables.
  if (!await db.prepare("SELECT 1 AS yes FROM sqlite_master WHERE type='table' AND name='song_comments'").first())
    return [];
  const { results } = await db.prepare(`SELECT n.* FROM (
      SELECT c.community_id AS community, c.post_id AS postId, c.parent_id AS parentId,
        count(*) AS count, max(c.created_at) AS at
      FROM (SELECT * FROM song_comments WHERE +community_id=? ORDER BY seq DESC LIMIT ${RECENT_COMMENTS}) c
      LEFT JOIN song_comments mine ON mine.id=c.parent_id
      WHERE c.body IS NOT NULL AND c.account_id<>? AND NOT ${isBlocked("c.account_id")}
        AND CASE WHEN c.parent_id IS NULL
          THEN EXISTS(SELECT 1 FROM public_post_revisions r
            WHERE r.community_id=c.community_id AND r.post_id=c.post_id AND r.author_id=?)
          ELSE mine.account_id=? AND mine.body IS NOT NULL END
      GROUP BY c.post_id, c.parent_id) n
    WHERE (SELECT r.quarantined FROM public_post_revisions r
        WHERE r.community_id=n.community AND r.post_id=n.postId ORDER BY r.revision DESC LIMIT 1)=0
      AND NOT EXISTS(SELECT 1 FROM karaoke_state s WHERE s.key=${songChangeKey("n.community", "n.postId")}
        AND json_extract(s.value,'$.withdrawnAt') IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM karaoke_state s WHERE s.key=${discussionHoldKey("n.community", "n.postId")})
    ORDER BY n.at DESC LIMIT ${LIMIT}`)
    .bind(communityId, member.account_id, member.author_id, member.account_id)
    .all<{ postId: string; parentId: string | null; count: number; at: number }>();
  return results.map(({ postId, parentId, count, at }) => ({
    kind: parentId === null ? "song_comment" : "comment_reply",
    // A later reply is new again.
    id: `${parentId ?? postId}:${at}`,
    at,
    count,
    postId,
  }));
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
    /** Whether members can read comments now. Absent when the site has none. */
    comments?: () => Promise<boolean>;
    /** Work in the background that keeps failing. Only the controller sees it. */
    failing?: () => { job: MaintenanceJob; since: number; code?: string }[];
    /** When the speech service began being refused, if no later call succeeded. */
    speechRefused?: () => Promise<number | null>;
    /** When Filebase began returning HTTP 402 while posts still wait. */
    storagePlanFull?: () => Promise<number | null>;
    /** Earliest time posts began waiting on unreachable or refusing storage. */
    storageWaiting?: () => Promise<number | null>;
    /** Since when the host's certificate for phones should have been renewed. */
    phoneCertificateLate?: () => Promise<number | null>;
    /** Host programs that restarted several times within an hour. */
    programRestarts?: () => Promise<readonly ProgramRestartNotice[]>;
    /** Controller already known without a chain call. When it returns an address
     * other than this viewer, `controller` and owner-only checks are skipped. */
    knownController?: () => string | undefined;
    controller?: () => Promise<string>;
    /** The account that pays for posts now, from the running configuration. */
    publisher?: () => Promise<string | undefined>;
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
    named = isMemberAction(request),
    known = ports.knownController?.(),
    maybeOwner = !session.blocked && ports.controller !== undefined &&
      (known === undefined || known.toLowerCase() === wallet),
    operator = maybeOwner &&
      (await ports.controller!().catch(() => undefined))?.toLowerCase() === wallet,
    rewardsOperator =
      !session.blocked &&
      ports.rewards !== null &&
      wallet === ports.rewards.operatorWallet.toLowerCase() &&
      (!named || operator);
  const [prizes, claimedPrizes, dances, videos, removals, songRemovals, waiting, songFunds, videoFunds, speechAt, storageFullAt, rawStorageWaitAt, songCheckAt, phoneLateAt, feeWatch, programRestarts, comments] =
    await Promise.all([
      rewardStore ? rewardStore.claimable(session.account_id, wallet, now, LIMIT) : [],
      rewardStore && rewardsOperator ? rewardStore.claimedUnpaid(CLAIMED_UNPAID_LIMIT) : [],
      ports.dance
        ? reviewedDances(db, context.communityId, session.account_id, wallet, LIMIT)
        : [],
      media ? media.failedVideos(session.account_id, LIMIT) : [],
      operator && media ? media.lateRemovals(late, LIMIT) : [],
      operator ? lateWithdrawnSongPinRemovals(db, context.communityId, late, LIMIT) : [],
      operator && ports.dance ? dancesToReview(db, context.communityId, session.account_id, now, DANCE_ENDS_SOON_MS) : null,
      operator ? songsWaitingForFunds(db, context.communityId, late) : null,
      operator && media ? media.waitingForFunds(late) : null,
      operator && ports.speechRefused ? ports.speechRefused().catch(() => null) : null,
      operator && ports.storagePlanFull ? ports.storagePlanFull().catch(() => null) : null,
      operator && ports.storageWaiting ? ports.storageWaiting().catch(() => null) : null,
      operator ? songsWaitingForCheck(db, context.communityId, checkLate) : null,
      operator && ports.phoneCertificateLate ? ports.phoneCertificateLate().catch(() => null) : null,
      operator ? readFeeWatchState(db, context.communityId).catch((): FeeWatchState => ({})) : ({} as FeeWatchState),
      operator && ports.programRestarts ? ports.programRestarts().catch(() => []) : [],
      // A blocked member's own comments are not shown to anyone.
      !session.blocked && ports.comments
        ? ports.comments().then((open) => open ? commentNotices(db, context.communityId, session) : [])
        : [],
    ]);
  const storageWaitAt =
    rawStorageWaitAt !== null && rawStorageWaitAt < storageLate
      ? rawStorageWaitAt
      : null;
  const fundsAt = earliest(songFunds, videoFunds),
    failing = operator ? (ports.failing?.() ?? []) : [],
    postingFeeWaiting = failing.some(({ job, code }) => job === "lost_posts" && code === "publication_nonce_fee_too_low"),
    drawingEmpty = failing.some(({ job, code }) => job === "drawing" && code === "drawing_balance_low"),
    postingAccount = operator && (fundsAt !== null || (feeWatch.posting !== undefined && !postingFeeWaiting))
      ? validAddress(await ports.publisher?.().catch(() => undefined))
      : undefined,
    drawingAccount = operator ? validAddress(ports.rewards?.drawingWallet) : undefined;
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
      kind: (named ? "prize_claimed_at_site" : "prize_claimed") as "prize_claimed" | "prize_claimed_at_site",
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
    ...comments,
    // A second try keeps the id, so it is told once.
    ...videos.map((video: StoredMedia) => ({
      kind: "video_failed" as const,
      id: video.id,
      at: video.failedAt ?? video.sealedAt ?? video.createdAt,
      ...(!video.returnError && video.sourceKey && mayRetry(video) && video.error !== "media_source_missing" &&
        video.error !== "song_withdrawn" && now < failedFileUntil(video)
        ? {
            retryUntil: failedFileUntil(video),
            uploadedAt: video.sealedAt ?? video.createdAt,
            songTitle: video.songTitle,
          } : {}),
      reason: video.returnError ?? video.error,
    })),
    ...(operator ? failing : []).map(({ job, since, code }) => {
      const reason = safeCode(code);
      return {
        kind: "site_job_failing" as const,
        id: reason ? `${job}:${since}:${reason}` : `${job}:${since}`,
        at: since,
        job,
        ...(reason ? { reason } : {}),
        ...(job === "drawing" && reason === "drawing_balance_low" && drawingAccount
          ? { account: drawingAccount }
          : {}),
      };
    }),
    ...(operator ? removals : []).map(({ id, at }) => ({
      kind: "removal_unfinished" as const,
      id,
      at,
    })),
    ...(operator ? songRemovals : []).map(({ id, at, state }) => ({
      kind: (state === "impossible" ? "song_removal_impossible" : "song_removal_unfinished") as
        "song_removal_impossible" | "song_removal_unfinished",
      id,
      at,
    })),
    ...(operator && waiting ? [{
      kind: (named ? "dances_waiting_at_site" : "dances_waiting") as "dances_waiting" | "dances_waiting_at_site",
      id: String(waiting.toldAt),
      at: waiting.newestAt,
      count: waiting.count,
      firstEndsAt: waiting.firstEndsAt,
    }] : []),
    ...(operator && fundsAt !== null ? [{
      kind: "posting_funds_low" as const,
      id: String(fundsAt),
      at: fundsAt,
      ...(postingAccount ? { account: postingAccount } : {}),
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
    ...(operator && phoneLateAt !== null ? [{
      kind: "phone_certificate_late" as const,
      id: String(phoneLateAt),
      at: phoneLateAt,
    }] : []),
    ...(operator && feeWatch.posting && fundsAt === null && !postingFeeWaiting ? [{
      kind: "fee_balance_low" as const,
      id: `posting:${feeWatch.posting.since}`,
      at: feeWatch.posting.since,
      role: "posting" as const,
      remaining: feeWatch.posting.remaining,
      ...(postingAccount ? { account: postingAccount } : {}),
    }] : []),
    ...(operator && feeWatch.drawing && !drawingEmpty ? [{
      kind: "fee_balance_low" as const,
      id: `drawing:${feeWatch.drawing.since}`,
      at: feeWatch.drawing.since,
      role: "drawing" as const,
      remaining: feeWatch.drawing.remaining,
      ...(drawingAccount ? { account: drawingAccount } : {}),
    }] : []),
    ...(operator ? programRestarts : []).map(({ program, since, day }) => ({
      kind: "program_restarting" as const,
      id: `${program}:${day}`,
      at: since,
      program,
    })),
  ].sort((a, b) => Number(WARNINGS.has(b.kind)) - Number(WARNINGS.has(a.kind)) || b.at - a.at);
  const value: CommunityNotifications = {
    schema: "pirate.community-notifications/1",
    communityId: context.communityId,
    viewerAuthorId: session.author_id,
    items,
  };
  return Response.json(value);
}
