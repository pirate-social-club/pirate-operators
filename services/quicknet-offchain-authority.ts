import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import {
  installedQuicknetProfile,
  operatorAuthorityDigest,
  quicknetAuthorityConflict,
  quicknetOffchainSource,
  type QuicknetAuthority,
  type QuicknetOperator,
} from "../packages/rewards/quicknet-authority.ts";
import type { KaraokeEnv } from "./karaoke-community.ts";
import { call } from "./service-call.ts";

export const authorityPath = "/quicknet-karaoke-authority";

// Internal readback only. Never echo a supplied digest, sign or read results.
export function quicknetOperatorAuthority(env: QuicknetOperator): Response {
  try {
    return Response.json({ authority: operatorAuthorityDigest(env) });
  } catch {
    return Response.json({ error: quicknetAuthorityConflict }, { status: 503 });
  }
}

type Identity = Pick<CommunityConfig, "communityId" | "chainId" | "publisher" | "learningRecords">;

// The installed values that name the signer. They hold for every publisher.
function installedSource(env: KaraokeEnv & QuicknetAuthority, config: Identity, profile: RewardsProfile) {
  insist(profile.mode === "quicknet-6343" && config.chainId === 6343 &&
    env.KARAOKE_SERVICE_MODE === "internal" && env.KARAOKE_OPERATOR_ADDRESS &&
    typeof env.KARAOKE_OPERATOR?.fetch === "function" &&
    env.KARAOKE_PAYMENT_CHAIN_ID === "6343" && env.KARAOKE_SIGNATURE_CHAIN_ID === "6343" &&
    env.KARAOKE_COMMUNITY_ADDRESS && env.KARAOKE_PAYMENT_ASSET?.toLowerCase() === profile.token &&
    (env.KARAOKE_PAYMENT_TOKEN === undefined || env.KARAOKE_PAYMENT_TOKEN.toLowerCase() === profile.token),
    quicknetAuthorityConflict, 503);
  const operator = env.KARAOKE_OPERATOR_ADDRESS;
  const privateProfile = installedQuicknetProfile(env, config.communityId);
  insist(privateProfile.contract === config.learningRecords.toLowerCase(), quicknetAuthorityConflict, 503);
  return {
    privateProfile,
    source: (issuer: string) => quicknetOffchainSource({
      operator, issuer, token: profile.token, contract: config.learningRecords,
    }),
  };
}

export async function requireQuicknetAuthority(
  env: KaraokeEnv & QuicknetAuthority,
  config: Identity,
  profile: RewardsProfile,
) {
  try {
    const installed = installedSource(env, config, profile);
    const source = installed.source(config.publisher);
    insist(source === profile.resultSourceHash && env.QUICKNET_KARAOKE_SOURCE === source,
      quicknetAuthorityConflict, 503);
    const expected = hashJson({
      source, profile: installed.privateProfile, community: env.KARAOKE_COMMUNITY_ADDRESS!.toLowerCase(),
    });
    const reply = await call<{ authority?: unknown }>(env.KARAOKE_OPERATOR!, authorityPath, {});
    insist(reply?.authority === expected, quicknetAuthorityConflict, 503);
  } catch {
    insist(false, quicknetAuthorityConflict, 503);
  }
}

/** The publisher that the rewards program was signed with, when the community
 * has changed it since. Undefined while the program matches the current one.
 * It can only check what was already settled, never open or settle more. */
export async function earlierQuicknetPublisher(
  env: KaraokeEnv & QuicknetAuthority,
  config: Identity,
  profile: RewardsProfile,
  history: () => Promise<readonly Pick<CommunityConfig, "communityId" | "publisher">[]>,
): Promise<CommunityConfig["publisher"] | undefined> {
  const { source } = installedSource(env, config, profile);
  if (source(config.publisher) === profile.resultSourceHash) return undefined;
  return (await history()).find(entry => entry.communityId === config.communityId &&
    source(entry.publisher) === profile.resultSourceHash)?.publisher;
}
