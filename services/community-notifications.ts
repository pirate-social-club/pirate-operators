import { accountSession, type AuthContext } from "../packages/community/accounts.ts";
import type { CommunityNotification, CommunityNotifications } from "../apps/web/src/api-contract.ts";
import { insist } from "../packages/community/common.ts";
import { reviewedDances } from "../packages/dance/store.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { RewardStore } from "../packages/rewards/store.ts";

const LIMIT = 50;

/** What a member has to look at, read from the records that already hold it, so
 * a restart or an upgrade loses nothing and a claimed prize leaves by itself.
 * A feature the community does not run lists nothing: its page would not open. */
export async function communityNotificationsApi(
  request: Request,
  ports: {
    db: D1Database;
    context: AuthContext;
    rewards: RewardsProfile | null;
    dance: boolean;
    now?: () => number;
  },
): Promise<Response> {
  insist(request.method === "GET", "method_not_allowed", 405);
  insist(!new URL(request.url).search, "invalid_request", 400);
  const { db, context } = ports,
    session = await accountSession(request, db, context),
    wallet = session.wallet.toLowerCase(),
    now = (ports.now ?? Date.now)();
  const [prizes, dances] = await Promise.all([
    ports.rewards
      ? new RewardStore(db, ports.rewards).claimable(session.account_id, wallet, now, LIMIT)
      : [],
    ports.dance
      ? reviewedDances(db, context.communityId, session.account_id, wallet, LIMIT)
      : [],
  ]);
  // The kinds are the ones Telegram notices already use.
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
  ].sort((a, b) => b.at - a.at);
  const value: CommunityNotifications = {
    schema: "pirate.community-notifications/1",
    communityId: context.communityId,
    items,
  };
  return Response.json(value);
}
