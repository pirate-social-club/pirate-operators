import { hashJson, insist } from "../community/common.ts";
import { studyPrivateV5Profile } from "../study/private-v5.ts";

// Shared by the Linux release validator and the worker. Keep this independent
// of service bindings so the Wizard can verify the same operator identity.
export const quicknetAuthorityConflict = "web2_quicknet_publication_authority_conflict";

// The signed template predates allocation of the community. Bind those
// principals now and check the exact installed private profile on both ends.
export function quicknetOffchainSource(input: {
  operator: string; issuer: string; contract: string; token: string;
}) {
  const address = (value: string) => {
    insist(/^0x[0-9a-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value), quicknetAuthorityConflict, 503);
    return value.toLowerCase();
  };
  return hashJson({
    schema: "pirate.quicknet-karaoke-operator/1", chainId: 6343,
    operator: address(input.operator), issuer: address(input.issuer),
    contract: address(input.contract), token: address(input.token),
  });
}

export interface QuicknetAuthority {
  QUICKNET_KARAOKE_SOURCE?: string;
  STUDY_PRIVATE_V5_PROFILE?: string;
  RESULTS_V4_CONTRACT?: string;
  STUDY_RESULTS_V4_CONTRACT?: string;
}

export function installedQuicknetProfile(env: QuicknetAuthority, communityId: string) {
  const profile = studyPrivateV5Profile(JSON.parse(env.STUDY_PRIVATE_V5_PROFILE ?? "null"));
  insist(env.RESULTS_V4_CONTRACT === undefined && env.STUDY_RESULTS_V4_CONTRACT === undefined &&
    profile.communityId === communityId && profile.chainId === 6343 && profile.sourceChainId === 6343,
    quicknetAuthorityConflict, 503);
  return profile;
}

export interface QuicknetOperator extends QuicknetAuthority {
  ROLE?: string; SERVICE_MODE?: string; COMMUNITY_ID?: string; COMMUNITY_ADDRESS?: string;
  OPERATOR_ADDRESS?: string; ISSUER?: string; PAYMENT_ASSET?: string;
  PAYMENT_TOKEN?: string; SIGNATURE_CHAIN_ID?: string; PAYMENT_CHAIN_ID?: string;
}

export function operatorAuthorityDigest(env: QuicknetOperator) {
  insist(env.ROLE === "operator" && env.SERVICE_MODE === "internal" &&
    env.SIGNATURE_CHAIN_ID === "6343" && env.PAYMENT_CHAIN_ID === "6343" &&
    env.COMMUNITY_ID && env.COMMUNITY_ADDRESS && env.ISSUER && env.OPERATOR_ADDRESS &&
    env.ISSUER.toLowerCase() !== env.OPERATOR_ADDRESS.toLowerCase() && env.PAYMENT_ASSET &&
    (env.PAYMENT_TOKEN === undefined || env.PAYMENT_TOKEN.toLowerCase() === env.PAYMENT_ASSET.toLowerCase()),
    quicknetAuthorityConflict, 503);
  const profile = installedQuicknetProfile(env, env.COMMUNITY_ID);
  const source = quicknetOffchainSource({
    operator: env.OPERATOR_ADDRESS, issuer: env.ISSUER, token: env.PAYMENT_ASSET, contract: profile.contract,
  });
  insist(env.QUICKNET_KARAOKE_SOURCE === source, quicknetAuthorityConflict, 503);
  return hashJson({ source, profile, community: env.COMMUNITY_ADDRESS.toLowerCase() });
}
