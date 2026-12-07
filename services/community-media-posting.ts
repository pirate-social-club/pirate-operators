import { verifyAccountTypedData } from "../packages/community/account-signature-verifier.ts";
import { canonical, CommunityError, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import {
  communityMediaPostingDecisionRecord,
  communityMediaPostingDecisionTypedData,
  type SignedCommunityMediaPostingDecision,
} from "../packages/community-media/posting-decision.ts";
import type { CommunityMediaPorts } from "./community-media-ports.ts";
import type { OwnerVerification } from "../packages/community/owner-authorization-verifier.ts";

/** Verify the controller-signed, purpose-specific public-video selection at a
 * fresh canonical safe view. This uses the same account verifier and safe-block
 * reorganization checks as the existing controller authority path. */
export async function verifyCommunityMediaPostingDecision(
  record: SignedCommunityMediaPostingDecision,
  config: CommunityConfig,
  verification?: OwnerVerification,
) {
  insist(verification, "media_posting_decision_verification_unavailable", 503);
  const v = verification;
  try {
    insist((await v.client.getChainId()) === config.chainId,
      "media_posting_decision_verification_unavailable", 503);
    const safe = await v.client.getBlock({ blockTag: "safe" });
    const fresh = () => {
      const now = v.now();
      insist(Number.isSafeInteger(now) && v.maxSafeBlockAgeSeconds >= 0n &&
        safe.timestamp <= BigInt(now) && BigInt(now) - safe.timestamp <= v.maxSafeBlockAgeSeconds,
        "media_posting_decision_safe_view_unavailable", 503);
    };
    insist(safe.number !== null && safe.hash !== null,
      "media_posting_decision_safe_view_unavailable", 503);
    fresh();
    const valid = await verifyAccountTypedData(v.client, {
      data: communityMediaPostingDecisionTypedData(record.decision, config),
      address: config.controller as `0x${string}`,
      signature: record.signature,
      blockNumber: safe.number,
    });
    insist((await v.client.getBlock({ blockNumber: safe.number })).hash === safe.hash,
      "media_posting_decision_chain_reorganized", 503);
    insist(canonical(await v.currentConfiguration()) === canonical(config),
      "media_posting_decision_authority_changed", 403);
    fresh();
    insist(valid, "untrusted_media_posting_decision_signer", 403);
    const now = v.now();
    insist(now >= record.decision.validFrom && now < record.decision.expiresAt,
      "media_posting_decision_outside_window", 403);
  } catch (error) {
    if (error instanceof CommunityError) throw error;
    throw new CommunityError("media_posting_decision_verification_unavailable", 503);
  }
}

/** Media-port adapter. The decision is purpose-specific and account/wallet
 * bound; the durable binding is reread for reservation, processing, feed and
 * playback rechecks so a song grant or stale session cannot substitute. */
export function selectedCommunityMediaPosting(input: {
  db: D1Database;
  config: CommunityConfig;
  decision: unknown;
  verification?: OwnerVerification;
}): CommunityMediaPorts["publicPosting"] {
  return async (actor) => {
    try {
      const record = communityMediaPostingDecisionRecord(input.decision);
      insist(record.decision.accountId === actor.accountId,
        "media_posting_decision_account_mismatch", 403);
      const bound = await input.db.prepare(
        `SELECT count(*) AS n FROM credential_bindings
        WHERE account_id=? AND namespace='moss' AND network=6343 AND lower(subject)=lower(?)`,
      ).bind(actor.accountId, record.decision.wallet).first<{ n: number }>();
      insist(bound?.n === 1, "media_posting_decision_account_mismatch", 403);
      await verifyCommunityMediaPostingDecision(record, input.config, input.verification);
      return { allowed: true, reason: "selected owner policy" };
    } catch (error) {
      if (error instanceof CommunityError) return { allowed: false, reason: error.code };
      throw error;
    }
  };
}
