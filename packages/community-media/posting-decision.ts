import type { Address, Hex } from "viem";
import { bytes32, exact, integer, insist, object, text } from "../community/common.ts";
import { address } from "../community/manifest-core.ts";
import type { CommunityConfig } from "../community/config-manifest.ts";

export const COMMUNITY_PUBLIC_VIDEO_PURPOSE = "community-public-video" as const;
export interface CommunityMediaPostingDecision {
  schema: "pirate.community-media-posting-decision/1";
  purpose: typeof COMMUNITY_PUBLIC_VIDEO_PURPOSE;
  communityId: Hex;
  origin: string;
  accountId: string;
  wallet: Address;
  validFrom: number;
  expiresAt: number;
}
export interface SignedCommunityMediaPostingDecision {
  decision: CommunityMediaPostingDecision;
  signature: Hex;
}
/** Strict wire parser for the separately purposed public-video owner selection. */
export function communityMediaPostingDecisionRecord(value: unknown): SignedCommunityMediaPostingDecision {
  const signed = object(value);
  exact(signed, ["decision", "signature"]);
  const d = object(signed.decision);
  exact(d, ["schema", "purpose", "communityId", "origin", "accountId", "wallet", "validFrom", "expiresAt"]);
  const decision: CommunityMediaPostingDecision = {
    schema: d.schema as CommunityMediaPostingDecision["schema"],
    purpose: d.purpose as typeof COMMUNITY_PUBLIC_VIDEO_PURPOSE,
    communityId: bytes32(d.communityId),
    origin: text(d.origin, 2048),
    accountId: text(d.accountId, 128),
    wallet: address(d.wallet),
    validFrom: integer(d.validFrom, 1, Number.MAX_SAFE_INTEGER),
    expiresAt: integer(d.expiresAt, 1, Number.MAX_SAFE_INTEGER),
  };
  insist(decision.schema === "pirate.community-media-posting-decision/1" &&
    decision.purpose === COMMUNITY_PUBLIC_VIDEO_PURPOSE &&
    decision.validFrom < decision.expiresAt, "media_posting_decision_scope_mismatch", 409);
  insist(typeof signed.signature === "string" && /^0x(?:[0-9a-fA-F]{2}){1,16384}(?![\s\S])/.test(signed.signature),
    "invalid_media_posting_decision_signature");
  return { decision, signature: signed.signature as Hex };
}
export function communityMediaPostingDecisionTypedData(
  decision: CommunityMediaPostingDecision,
  config: Pick<CommunityConfig, "schema" | "chainId" | "directory" | "communityId" | "app">,
) {
  insist(config.schema === "pirate.community-config/4" &&
    decision.communityId === config.communityId &&
    decision.origin === config.app.origin &&
    (config.chainId === 6343 || config.chainId === 31337),
    "media_posting_decision_scope_mismatch", 409);
  return {
    domain: {
      name: "Pirate Community Media Posting",
      version: "1",
      chainId: config.chainId,
      verifyingContract: config.directory as Address,
    },
    primaryType: "CommunityMediaPostingDecision" as const,
    types: {
      CommunityMediaPostingDecision: [
        { name: "schema", type: "string" },
        { name: "purpose", type: "string" },
        { name: "communityId", type: "bytes32" },
        { name: "origin", type: "string" },
        { name: "accountId", type: "string" },
        { name: "wallet", type: "address" },
        { name: "validFrom", type: "uint64" },
        { name: "expiresAt", type: "uint64" },
      ],
    },
    message: {
      schema: decision.schema,
      purpose: decision.purpose,
      communityId: decision.communityId,
      origin: decision.origin,
      accountId: decision.accountId,
      wallet: decision.wallet,
      validFrom: BigInt(decision.validFrom),
      expiresAt: BigInt(decision.expiresAt),
    },
  };
}
