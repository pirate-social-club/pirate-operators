import { accountSession, type AuthContext } from "../packages/community/accounts.ts";
import type { CommunityNotification, CommunityNotifications, MaintenanceJob } from "../apps/web/src/api-contract.ts";
import { insist } from "../packages/community/common.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import { dancesToReview, reviewedDances } from "../packages/dance/store.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { RewardStore } from "../packages/rewards/store.ts";

const LIMIT = 50;
/** Taking a video out of storage and off the chain takes a few runs of the
 * schedule at most. After this long the operator is told. */
const REMOVAL_LATE_MS = 10 * 60_000;
/** The operator is told a second time when a dance has less than this left. */
const DANCE_ENDS_SOON_MS = 2 * 86_400_000;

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
    controller?: () => Promise<string>;
    now?: () => number;
  },
): Promise<Response> {
  insist(request.method === "GET", "method_not_allowed", 405);
  insist(!new URL(request.url).search, "invalid_request", 400);
  const { db, context } = ports,
    // A winner has 30 days for the claim, also while the account is blocked.
    session = await accountSession(request, db, context, undefined, { evenBlocked: true }),
    wallet = session.wallet.toLowerCase(),
    now = (ports.now ?? Date.now)();
  const [prizes, dances, videos, removals, waiting] = await Promise.all([
    ports.rewards
      ? new RewardStore(db, ports.rewards).claimable(session.account_id, wallet, now, LIMIT)
      : [],
    ports.dance
      ? reviewedDances(db, context.communityId, session.account_id, wallet, LIMIT)
      : [],
    ports.dance
      ? new MediaRepository(db, context.communityId).failedVideos(session.account_id, LIMIT)
      : [],
    ports.dance
      ? new MediaRepository(db, context.communityId).lateRemovals(now - REMOVAL_LATE_MS, LIMIT)
      : [],
    ports.dance ? dancesToReview(db, context.communityId, session.account_id, now, DANCE_ENDS_SOON_MS) : null,
  ]);
  const failing = ports.failing?.() ?? [],
    operator = (failing.length + removals.length > 0 || waiting !== null) &&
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
      id: `${job}:${since}`,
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
  ].sort((a, b) => b.at - a.at);
  const value: CommunityNotifications = {
    schema: "pirate.community-notifications/1",
    communityId: context.communityId,
    items,
  };
  return Response.json(value);
}
