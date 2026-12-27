import { web2RewardProfile } from "../packages/rewards/validation.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import type { CommunityEnv } from "./community-application.ts";
import type { SongVerification } from "./song-engagement.ts";
import { songVerification } from "./song-verification.ts";

/** Process-local injection only. No installed binding or default network transport. */
export type SongEngagementVery = Readonly<Parameters<typeof songVerification>[0] & { fetcher: typeof fetch }>;

type Connection = {
  binding: SongEngagementVery;
  rewards?: string;
  verify: SongVerification;
};

// A returned database can contain the same sessions and participant digests.
// Never carry pending challenges or confirmed commands across database handles.
const connections = new WeakMap<D1Database, Connection>();

export function songEngagementProvider(env: CommunityEnv, now: () => number) {
  const { DB: db, SONG_ENGAGEMENT_VERY: binding, REWARDS_PROFILE_JSON: rewards } = env;
  if (!binding || env.SONG_ENGAGEMENT || typeof binding.fetcher !== "function") {
    connections.delete(db);
    return binding ? undefined : env.SONG_ENGAGEMENT;
  }
  const prior = connections.get(db);
  if (prior && prior.binding === binding && prior.rewards === rewards) return prior.verify;
  connections.delete(db);
  try {
    if (rewards !== undefined && web2RewardProfile(rewards).veryAppId === binding.appId) return;
  } catch {
    return;
  }
  const { communityId, purpose, appId, scope, fetcher, enabled } = binding;
  // Retire even an in-flight reply if the connection or its policy changes.
  const current = (): boolean => connections.get(db)?.verify === verify && env.DB === db &&
    env.SONG_ENGAGEMENT_VERY === binding && !env.SONG_ENGAGEMENT && env.REWARDS_PROFILE_JSON === rewards &&
    binding.communityId === communityId && binding.purpose === purpose && binding.appId === appId &&
    binding.scope === scope && binding.fetcher === fetcher && binding.enabled === enabled;
  const verify = songVerification({
    communityId, purpose, appId, scope,
    enabled: () => current() && binding.enabled(),
  }, rewardVeryProvider(fetcher), now);
  connections.set(db, { binding, rewards, verify });
  return verify;
}
