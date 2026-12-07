import type { Address, Hex } from "viem";
import {
  bytes32,
  canonical,
  hashJson,
  insist,
} from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest, verify, type Signed } from "../packages/protocol/index.ts";
import {
  rewardScore,
  type KaraokeResultBody,
} from "../packages/protocol/payments.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type {
  QualificationEntry,
  RewardOfferInput,
  RewardSources,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { rewardAddress, rewardAmount } from "../packages/rewards/validation.ts";
import { resolveRewardQualifiers } from "./reward-sources.ts";

const VALID_KARAOKE_STATUSES = new Set([
  "completed",
  "abandoned",
  "expired",
  "payment_missing",
]);
const SCAN_BATCH_SIZE = 200;
const MAX_SCAN_BATCHES = 100;

export interface Web2SimulatedSongRewardSourcesInput {
  db: D1Database;
  config: CommunityConfig;
  profile: RewardsProfile;
  operatorAddress: Address;
  signatureChainId: number;
  prizeUsdcAtomic: string;
}

/**
 * Offline simulated Web2 song-reward source:
 * - Models one ticket per song and drawing (enforced at attachment).
 * - Qualifies singers from operator-signed Karaoke results in `karaoke_state`
 *   matching community, song key, offer window, and >= 70% score with >= 90%
 *   measured lines (resolved to accounts via `credential_bindings`).
 * - Uses simulated purchase and settlement evidence only; no live network,
 *   private key, or real financial operation occurs here.
 */
export function web2SimulatedSongRewardSources(
  input: Web2SimulatedSongRewardSourcesInput,
): RewardSources {
  const profile = structuredClone(input.profile);
  insist(profile.mode === "simulated", "web2_simulated_rewards_required", 503);
  const prizeUsdcAtomic = rewardAmount(input.prizeUsdcAtomic).toString();
  const operatorAddress = rewardAddress(input.operatorAddress) as Address;
  const communityLower = input.config.communityId.toLowerCase();

  return {
    mode: "simulated",
    async purchase(offer: RewardOfferInput, current: RewardsProfile) {
      insist(
        canonical(current) === canonical(profile) &&
          current.mode === "simulated",
        "reward_purchase_mode_mismatch",
        503,
      );
      insist(
        offer.ticketIds.length === 1,
        "web2_reward_single_ticket_required",
        409,
      );
      return {
        mode: "simulated",
        receiptHash: hashJson({
          schema: "pirate.web2-simulated-purchase/1",
          programId: profile.programId,
          offerId: offer.offerId,
          drawingId: offer.drawingId,
          songKey: offer.songKey,
          purchaseHash: offer.purchaseHash,
          ticketIds: offer.ticketIds,
        }),
      };
    },
    async qualifiers(offer: RewardOfferInput): Promise<QualificationEntry[]> {
      const prefix = "publicKaraokeResult:";
      const upperBound = prefix + "\uffff";
      const candidates: Omit<QualificationEntry, "accountId">[] = [];
      let cursorKey: string | null = null;

      type KaraokeStateRow = { key: string; value: string };
      for (let batch = 0; batch < MAX_SCAN_BATCHES; batch++) {
        const rows: KaraokeStateRow[] = (
          await input.db
            .prepare(
              `SELECT key, value
               FROM karaoke_state
               WHERE key >= ?
                 AND key < ?
                 AND (? IS NULL OR key > ?)
                 AND json_valid(value)
                 AND lower(json_extract(value, '$.result.body.communityId')) = ?
               ORDER BY key ASC
               LIMIT ?`,
            )
            .bind(
              prefix,
              upperBound,
              cursorKey,
              cursorKey,
              communityLower,
              SCAN_BATCH_SIZE,
            )
            .all<KaraokeStateRow>()
        ).results;
        if (rows.length === 0) break;
        cursorKey = rows[rows.length - 1]!.key;

        for (const row of rows) {
          let parsed: { postId?: string; result?: Signed<KaraokeResultBody> };
          try {
            parsed = JSON.parse(row.value);
          } catch {
            continue;
          }
          if (
            typeof parsed.postId !== "string" ||
            !/^0x[0-9a-fA-F]{64}$/.test(parsed.postId) ||
            !parsed.result
          ) {
            continue;
          }
          const postId = bytes32(parsed.postId.toLowerCase()) as Hex;
          const expectedSongKey = songKeyOf({
            chainId: input.config.chainId,
            posts: input.config.postsContract,
            communityId: input.config.communityId,
            postId,
          });
          if (expectedSongKey !== offer.songKey) continue;

          let body: KaraokeResultBody;
          try {
            body = await verify(
              parsed.result,
              "result",
              operatorAddress,
              input.signatureChainId,
            );
          } catch {
            continue;
          }
          if (
            body.communityId.toLowerCase() !== communityLower ||
            body.songHash.toLowerCase() !== offer.songKey.toLowerCase()
          ) {
            continue;
          }
          const completedAt = body.endedAt * 1000;
          if (
            !Number.isSafeInteger(completedAt) ||
            completedAt < offer.opensAt ||
            completedAt >= offer.cutoffAt
          ) {
            continue;
          }
          if (
            body.mode !== "performance" ||
            !VALID_KARAOKE_STATUSES.has(body.status) ||
            body.linesHash !== digest(body.lines)
          ) {
            continue;
          }
          const score = rewardScore(body.lines);
          if (
            body.linesTotal !== score.linesTotal ||
            body.unmeasuredCount !== score.unmeasuredCount ||
            body.rewardScoreBps !== score.rewardScoreBps ||
            score.rewardScoreBps === null ||
            score.rewardScoreBps < 7000 ||
            score.linesTotal <= 0 ||
            score.unmeasuredCount * 10000 > 1000 * score.linesTotal
          ) {
            continue;
          }
          candidates.push({
            wallet: rewardAddress(body.participant),
            completedAt,
            evidenceHash: hashJson({
              schema: "pirate.web2-karaoke-qualifier/1",
              communityId: input.config.communityId,
              postId,
              ticketId: body.ticketId,
              signature: parsed.result.signature,
            }),
          });
        }
        if (rows.length < SCAN_BATCH_SIZE) break;
      }

      return resolveRewardQualifiers(input.db, candidates);
    },
    async winnings(
      offer: RewardOfferInput,
      current: RewardsProfile,
      claimHash?: string,
    ) {
      insist(
        canonical(current) === canonical(profile) &&
          current.mode === "simulated",
        "reward_settlement_mode_mismatch",
        503,
      );
      insist(
        claimHash === undefined,
        "web2_simulated_settlement_has_no_collection_transaction",
        409,
      );
      return {
        mode: "simulated",
        usdcAtomic: prizeUsdcAtomic,
        receiptHash: hashJson({
          schema: "pirate.web2-simulated-settlement/1",
          programId: profile.programId,
          offerId: offer.offerId,
          drawingId: offer.drawingId,
          ticketIds: offer.ticketIds,
          usdcAtomic: prizeUsdcAtomic,
        }),
      };
    },
  };
}
