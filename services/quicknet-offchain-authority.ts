import { hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import { studyPrivateV5Profile } from "../packages/study/private-v5.ts";
import type { KaraokeEnv } from "./karaoke-community.ts";
import { call } from "./service-call.ts";

const conflict = "web2_quicknet_publication_authority_conflict";
export const authorityPath = "/quicknet-karaoke-authority";

// The signed template predates allocation of the community. Bind those
// principals now and check the exact installed private profile on both ends.
export function quicknetOffchainSource(input: {
  operator: string; issuer: string; contract: string; token: string;
}) {
  const address = (value: string) => {
    insist(/^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value), conflict, 503);
    return value.toLowerCase();
  };
  return hashJson({
    schema: "pirate.quicknet-karaoke-operator/1", chainId: 6343,
    operator: address(input.operator), issuer: address(input.issuer),
    contract: address(input.contract), token: address(input.token),
  });
}

interface Authority {
  QUICKNET_KARAOKE_SOURCE?: string;
  STUDY_PRIVATE_V5_PROFILE?: string;
  RESULTS_V4_CONTRACT?: string;
  STUDY_RESULTS_V4_CONTRACT?: string;
}

function installedProfile(env: Authority, communityId: string) {
  const profile = studyPrivateV5Profile(JSON.parse(env.STUDY_PRIVATE_V5_PROFILE ?? "null"));
  insist(env.RESULTS_V4_CONTRACT === undefined && env.STUDY_RESULTS_V4_CONTRACT === undefined &&
    profile.communityId === communityId && profile.chainId === 6343 && profile.sourceChainId === 6343,
    conflict, 503);
  return profile;
}

interface Operator extends Authority {
  ROLE?: string; SERVICE_MODE?: string; COMMUNITY_ID?: string; COMMUNITY_ADDRESS?: string;
  OPERATOR_ADDRESS?: string; ISSUER?: string; PAYMENT_ASSET?: string;
  PAYMENT_TOKEN?: string; SIGNATURE_CHAIN_ID?: string; PAYMENT_CHAIN_ID?: string;
}

export function operatorAuthorityDigest(env: Operator) {
  insist(env.ROLE === "operator" && env.SERVICE_MODE === "internal" &&
    env.SIGNATURE_CHAIN_ID === "6343" && env.PAYMENT_CHAIN_ID === "6343" &&
    env.COMMUNITY_ID && env.COMMUNITY_ADDRESS && env.ISSUER && env.OPERATOR_ADDRESS &&
    env.ISSUER.toLowerCase() !== env.OPERATOR_ADDRESS.toLowerCase() && env.PAYMENT_ASSET &&
    (env.PAYMENT_TOKEN === undefined || env.PAYMENT_TOKEN.toLowerCase() === env.PAYMENT_ASSET.toLowerCase()),
    conflict, 503);
  const profile = installedProfile(env, env.COMMUNITY_ID);
  const source = quicknetOffchainSource({
    operator: env.OPERATOR_ADDRESS, issuer: env.ISSUER, token: env.PAYMENT_ASSET, contract: profile.contract,
  });
  insist(env.QUICKNET_KARAOKE_SOURCE === source, conflict, 503);
  return hashJson({ source, profile, community: env.COMMUNITY_ADDRESS.toLowerCase() });
}

// Internal readback only. Never echo a supplied digest, sign or read results.
export function quicknetOperatorAuthority(env: Operator): Response {
  try {
    return Response.json({ authority: operatorAuthorityDigest(env) });
  } catch {
    return Response.json({ error: conflict }, { status: 503 });
  }
}

export async function requireQuicknetAuthority(
  env: KaraokeEnv & Authority,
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
      conflict, 503);
    const source = quicknetOffchainSource({
      operator: env.KARAOKE_OPERATOR_ADDRESS, issuer: config.publisher,
      token: profile.token, contract: config.learningRecords,
    });
    const privateProfile = installedProfile(env, config.communityId);
    insist(source === profile.resultSourceHash && env.QUICKNET_KARAOKE_SOURCE === source &&
      privateProfile.contract === config.learningRecords.toLowerCase(), conflict, 503);
    const expected = hashJson({
      source, profile: privateProfile, community: env.KARAOKE_COMMUNITY_ADDRESS.toLowerCase(),
    });
    const reply = await call<{ authority?: unknown }>(env.KARAOKE_OPERATOR, authorityPath, {});
    insist(reply?.authority === expected, conflict, 503);
  } catch {
    insist(false, conflict, 503);
  }
}
