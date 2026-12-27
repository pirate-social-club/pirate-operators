import { bytes32, exact, object } from "../packages/community/common.ts";
import { rewardProgramScope, web2RewardProfile } from "../packages/rewards/validation.ts";
import { rewardVeryProvider } from "../packages/rewards/very-provider.ts";
import type { CommunityEnv } from "./community-application.ts";
import type { SongVerification } from "./song-engagement.ts";
import { songEngagementScope, songVerification } from "./song-verification.ts";

/** Process-local injection only. No default network transport. */
export type SongEngagementVery = Readonly<Parameters<typeof songVerification>[0] & {
  fetcher: typeof fetch;
  /** Required alongside a setup request. Neither check comes from the application database. */
  registration?: { revocationsCurrent: () => boolean; restoreClear: () => boolean };
}>;

type Connection = {
  binding: SongEngagementVery;
  rewards?: string;
  profile?: string;
  verify: SongVerification;
};

// A returned database can contain the same sessions and participant digests.
// Never carry pending challenges or confirmed commands across database handles.
const connections = new WeakMap<D1Database, Connection>();

// A retired registration needs a new host admission, even on the same store.
const registrations = new WeakMap<SongEngagementVery, D1Database>();

export function songEngagementProvider(env: CommunityEnv & { SONG_ENGAGEMENT_PROFILE_JSON?: string }, now: () => number) {
  const { DB: db, SONG_ENGAGEMENT_VERY: binding, REWARDS_PROFILE_JSON: rewards } = env;
  const installed = "SONG_ENGAGEMENT_PROFILE_JSON" in env;
  const profile = env.SONG_ENGAGEMENT_PROFILE_JSON;
  if (!binding || env.SONG_ENGAGEMENT || typeof binding.fetcher !== "function" || typeof binding.enabled !== "function" ||
      installed !== (binding.registration !== undefined) || (installed && typeof profile !== "string")) {
    connections.delete(db);
    return installed || binding ? undefined : env.SONG_ENGAGEMENT;
  }
  const prior = connections.get(db);
  if (prior && prior.binding === binding && prior.rewards === rewards && prior.profile === profile) return prior.verify;
  connections.delete(db);
  const admitted = registrations.get(binding);
  if (admitted) {
    if (connections.get(admitted)?.binding === binding) connections.delete(admitted);
    return;
  }
  const { communityId, purpose, appId, scope, fetcher, enabled, membership, registration } = binding;
  const revocations = registration?.revocationsCurrent, restore = registration?.restoreClear;
  try {
    const prize = rewards === undefined ? undefined : web2RewardProfile(rewards);
    if (profile !== undefined) {
      if (!membership || typeof revocations !== "function" || typeof restore !== "function") return;
      const row = object(JSON.parse(profile));
      exact(row, ["schema", "requested", "purpose", "communityId", "appId", "scope", "rewardsAppId", "rewardsScope"]);
      const prizeScope = prize ? rewardProgramScope(prize.programId).externalNullifier : null;
      if (row.schema !== "pirate.song-engagement/1" || row.requested !== true ||
          row.purpose !== "song-engagement" || row.purpose !== purpose || bytes32(row.communityId) !== communityId ||
          row.appId !== appId || row.scope !== scope || scope !== songEngagementScope(communityId) ||
          row.rewardsAppId !== (prize?.veryAppId ?? null) || row.rewardsScope !== prizeScope || scope === prizeScope) return;
    } else if (prize && prize.veryAppId === appId) return;
  } catch {
    return;
  }
  const custody = membership?.current;
  if (membership !== undefined && (membership?.database !== db || typeof custody !== "function")) return;
  // Retire even an in-flight reply if the connection or its policy changes.
  const current = (): boolean => connections.get(db)?.verify === verify && env.DB === db &&
    ("SONG_ENGAGEMENT_PROFILE_JSON" in env) === installed && env.SONG_ENGAGEMENT_PROFILE_JSON === profile &&
    env.SONG_ENGAGEMENT_VERY === binding && binding.registration === registration &&
    !env.SONG_ENGAGEMENT && env.REWARDS_PROFILE_JSON === rewards && binding.membership === membership &&
    binding.communityId === communityId && binding.purpose === purpose && binding.appId === appId &&
    binding.scope === scope && binding.fetcher === fetcher && binding.enabled === enabled;
  const verify = songVerification({
    communityId, purpose, appId, scope,
    enabled: () => current() && binding.enabled(),
    // Snapshot both the handle and the attestation. A change or failed
    // attestation retires this verifier, including any outstanding proof.
    ...(membership && custody ? { membership: {
      database: db,
      current: () => current() && membership.database === db && membership.current === custody && custody.call(membership) === true &&
        (!registration || (registration.revocationsCurrent === revocations && registration.restoreClear === restore &&
          registration.revocationsCurrent() === true && registration.restoreClear() === true)),
    } } : {}),
  }, rewardVeryProvider(fetcher), now);
  if (installed) registrations.set(binding, db);
  connections.set(db, { binding, rewards, profile, verify });
  return verify;
}
