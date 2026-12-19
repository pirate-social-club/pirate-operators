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

export async function requireQuicknetAuthority(
  env: KaraokeEnv & QuicknetAuthority,
  config: Pick<CommunityConfig, "communityId" | "chainId" | "publisher" | "learningRecords">,
  profile: RewardsProfile,
) {
  try {
    insist(profile.mode === "quicknet-6343" && config.chainId === 6343 &&
      env.KARAOKE_SERVICE_MODE === "internal" && env.KARAOKE_OPERATOR_ADDRESS &&
      typeof env.KARAOKE_OPERATOR?.fetch === "function" &&
      env.KARAOKE_PAYMENT_CHAIN_ID === "6343" && env.KARAOKE_SIGNATURE_CHAIN_ID === "6343" &&
      env.KARAOKE_COMMUNITY_ADDRESS && env.KARAOKE_PAYMENT_ASSET?.toLowerCase() === profile.token &&
      (env.KARAOKE_PAYMENT_TOKEN === undefined || env.KARAOKE_PAYMENT_TOKEN.toLowerCase() === profile.token),
      quicknetAuthorityConflict, 503);
    const source = quicknetOffchainSource({
      operator: env.KARAOKE_OPERATOR_ADDRESS, issuer: config.publisher,
      token: profile.token, contract: config.learningRecords,
    });
    const privateProfile = installedQuicknetProfile(env, config.communityId);
    insist(source === profile.resultSourceHash && env.QUICKNET_KARAOKE_SOURCE === source &&
      privateProfile.contract === config.learningRecords.toLowerCase(), quicknetAuthorityConflict, 503);
    const expected = hashJson({
      source, profile: privateProfile, community: env.KARAOKE_COMMUNITY_ADDRESS.toLowerCase(),
    });
    const reply = await call<{ authority?: unknown }>(env.KARAOKE_OPERATOR, authorityPath, {});
    insist(reply?.authority === expected, quicknetAuthorityConflict, 503);
  } catch {
    insist(false, quicknetAuthorityConflict, 503);
  }
}
