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
  RewardClosureEvidence,
  RewardOfferInput,
  RewardSources,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import { MAX_QUALIFIER_RESULTS, offerInput } from "../packages/rewards/offers.ts";
import { rewardAddress, rewardAmount } from "../packages/rewards/validation.ts";
import type { PublicReadPorts } from "./community-public.ts";
import {
  resolveRewardQualifiers,
  rewardOfferBlocks,
  type CategoricalRewardReader,
} from "./reward-sources.ts";

const VALID_KARAOKE_STATUSES = new Set([
  "completed",
  "abandoned",
  "expired",
  "payment_missing",
]);
const SCAN_BATCH_SIZE = 200;

export interface Web2SimulatedSongRewardSourcesInput {
  db: D1Database;
  config: CommunityConfig;
  profile: RewardsProfile;
  operatorAddress?: Address;
  signatureChainId?: number;
  /** Optional canonical DanceVerdictsV2 categorical reward reader. Only offers
   * whose pinned resultSources include dance.sourceHash admit Dance verdicts. */
  dance?: {
    sourceHash: Hex;
    reader: CategoricalRewardReader;
    reads: Pick<PublicReadPorts, "client">;
  };
  prizeUsdcAtomic: string;
}

type Cutoff = { number: bigint; timestamp: bigint; hash: Hex };

function deduplicateQualifiers(
  entries: readonly QualificationEntry[],
): QualificationEntry[] {
  const earliest = new Map<string, QualificationEntry>();
  for (const entry of entries) {
    const wallet = rewardAddress(entry.wallet);
    const prior = earliest.get(entry.accountId);
    insist(
      !prior || prior.wallet === wallet,
      "reward_qualifier_wallet_changed",
      409,
    );
    if (
      !prior ||
      entry.completedAt < prior.completedAt ||
      (entry.completedAt === prior.completedAt &&
        entry.evidenceHash < prior.evidenceHash)
    ) {
      earliest.set(entry.accountId, { ...entry, wallet });
    }
  }
  return [...earliest.values()].sort(
    (a, b) =>
      a.completedAt - b.completedAt || a.accountId.localeCompare(b.accountId),
  );
}

/**
 * Offline simulated Web2 song-reward source:
 * - Models one ticket per song and drawing (enforced at attachment).
 * - Implements the owner ruling that anyone who genuinely sings earns an equal
 *   share: qualifies operator-signed Karaoke results in `karaoke_state` matching
 *   community, song key, and `[opensAt, cutoffAt)` with actual singing audio and
 *   at least one assessed line (no minimum score or measured-line cutoff), while
 *   excluding forged, unattempted/empty, and out-of-window rows and deduplicating
 *   repeated takes per account.
 * - Pushes community, song-key, and offer-window filtering into SQL so unrelated
 *   history never consumes scan budget or hides an in-window singer, and fails
 *   closed rather than silently truncating if matching results exceed the bound.
 * - Uses simulated purchase and settlement evidence only; no live network,
 *   private key, or real financial operation occurs here.
 */
export function web2SimulatedSongRewardSources(
  input: Web2SimulatedSongRewardSourcesInput,
): RewardSources {
  const profile = structuredClone(input.profile);
  insist(profile.mode === "simulated", "web2_simulated_rewards_required", 503);
  const prizeUsdcAtomic = rewardAmount(input.prizeUsdcAtomic).toString();
  const hasKaraoke = input.operatorAddress !== undefined;
  const operatorAddress = hasKaraoke
    ? (rewardAddress(input.operatorAddress!) as Address)
    : null;
  const signatureChainId = input.signatureChainId ?? input.config.chainId;
  const dance = input.dance;
  insist(
    hasKaraoke || dance !== undefined,
    "web2_reward_result_source_required",
    503,
  );
  const karaokeSourceHash = hasKaraoke
    ? bytes32(profile.resultSourceHash)
    : null;
  const danceSourceHash = dance ? bytes32(dance.sourceHash) : null;
  if (karaokeSourceHash && danceSourceHash) {
    insist(
      karaokeSourceHash !== danceSourceHash,
      "reward_result_source_overlap",
      503,
    );
  }
  const acceptedSources = [
    ...(karaokeSourceHash ? [karaokeSourceHash] : []),
    ...(danceSourceHash ? [danceSourceHash] : []),
  ];
  const communityLower = input.config.communityId.toLowerCase();

  const pinnedFor = (offer: RewardOfferInput): string[] => {
    if (offer.resultSources === undefined) {
      // Legacy / pre-Dance offers without explicit pins never retroactively
      // admit Dance; they accept Karaoke alone when configured.
      insist(karaokeSourceHash !== null, "reward_result_source_unavailable", 503);
      return [karaokeSourceHash];
    }
    const pins = offer.resultSources.map((hash) => bytes32(hash));
    insist(
      pins.length > 0 && new Set(pins).size === pins.length,
      "reward_offer_sources_invalid",
      503,
    );
    for (const pin of pins) {
      insist(
        acceptedSources.includes(pin),
        "reward_result_source_unavailable",
        503,
      );
    }
    return pins;
  };

  async function qualifyKaraoke(
    offer: RewardOfferInput,
  ): Promise<QualificationEntry[]> {
    insist(operatorAddress !== null, "reward_result_source_unavailable", 503);
    const prefix = "publicKaraokeResult:";
    const upperBound = prefix + "\uffff";
    const songLower = bytes32(offer.songKey).toLowerCase();
    const candidates: Omit<QualificationEntry, "accountId">[] = [];
    let cursorKey: string | null = null;

    type KaraokeStateRow = { key: string; value: string };
    for (;;) {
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
               AND lower(json_extract(value, '$.result.body.songHash')) = ?
               AND json_type(value, '$.result.body.endedAt') IN ('integer', 'real')
               AND CAST(json_extract(value, '$.result.body.endedAt') AS INTEGER) * 1000 >= ?
               AND CAST(json_extract(value, '$.result.body.endedAt') AS INTEGER) * 1000 < ?
             ORDER BY key ASC
             LIMIT ?`,
          )
          .bind(
            prefix,
            upperBound,
            cursorKey,
            cursorKey,
            communityLower,
            songLower,
            offer.opensAt,
            offer.cutoffAt,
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
            signatureChainId,
          );
        } catch {
          continue;
        }
        if (
          body.communityId.toLowerCase() !== communityLower ||
          body.songHash.toLowerCase() !== songLower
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
        const hasAssessedLine = body.lines.some(
          (line) => line.status === "assessed",
        );
        if (
          body.linesTotal !== score.linesTotal ||
          body.unmeasuredCount !== score.unmeasuredCount ||
          body.rewardScoreBps !== score.rewardScoreBps ||
          score.linesTotal <= 0 ||
          body.lastAudioAt === null ||
          !hasAssessedLine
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
        insist(
          candidates.length <= MAX_QUALIFIER_RESULTS,
          "reward_entry_limit",
          409,
        );
      }
      if (rows.length < SCAN_BATCH_SIZE) break;
    }

    return resolveRewardQualifiers(input.db, candidates);
  }

  const readBlock = async (number: bigint): Promise<Cutoff> => {
    insist(dance !== undefined, "reward_closure_unavailable", 503);
    const b = await dance.reads.client.getBlock({ blockNumber: number });
    return { number: b.number, timestamp: b.timestamp, hash: b.hash };
  };

  const requiresClosure = (offer: RewardOfferInput): boolean =>
    danceSourceHash !== null && pinnedFor(offer).includes(danceSourceHash);

  const snapshot = async (
    offer: RewardOfferInput,
    head: Cutoff,
  ): Promise<RewardClosureEvidence> => {
    insist(dance !== undefined && danceSourceHash !== null, "reward_closure_unavailable", 503);
    const evidence: RewardClosureEvidence["sources"] = [];
    for (const hash of pinnedFor(offer)) {
      if (hash === danceSourceHash) {
        evidence.push({
          sourceHash: hash,
          policyEvidenceHash: await dance.reader.verifyAt(head),
        });
      } else if (hash === karaokeSourceHash) {
        evidence.push({
          sourceHash: hash,
          policyEvidenceHash: hashJson({
            schema: "pirate.web2-karaoke-reward-policy-evidence/1",
            communityId: input.config.communityId,
            operatorAddress,
            signatureChainId,
          }),
        });
      } else {
        insist(false, "reward_result_source_unavailable", 503);
      }
    }
    const after = await readBlock(head.number);
    insist(
      after.number === head.number &&
        after.hash === head.hash &&
        after.timestamp === head.timestamp,
      "reward_results_head_changed",
      503,
    );
    return {
      chainId: 6343,
      cutoffNumber: head.number.toString(),
      cutoffHash: head.hash,
      cutoffTimestampSeconds: head.timestamp.toString(),
      sources: evidence,
    };
  };

  const collectWithDance = async (offer: RewardOfferInput, inputHash: string) => {
    insist(dance !== undefined && danceSourceHash !== null, "reward_closure_unavailable", 503);
    const pins = pinnedFor(offer);
    insist(pins.includes(danceSourceHash), "reward_closure_unavailable", 503);
    const confirmed = await dance.reads.client.getBlock({ blockTag: "safe" });
    const range = await rewardOfferBlocks(
      dance.reader.fromBlock,
      confirmed,
      offer,
      readBlock,
    );
    const head = range.head;
    const danceEntries = await dance.reader.read(
      offer,
      inputHash,
      range.fromBlock,
      head,
    );
    const karaokeEntries =
      karaokeSourceHash !== null && pins.includes(karaokeSourceHash)
        ? await qualifyKaraoke(offer)
        : [];
    insist(
      danceEntries.length + karaokeEntries.length <= MAX_QUALIFIER_RESULTS,
      "reward_entry_limit",
      409,
    );
    insist(
      (await readBlock(head.number)).hash === head.hash,
      "reward_results_head_changed",
      503,
    );
    return {
      head,
      entries: [...karaokeEntries, ...danceEntries],
      captured: new Set(danceEntries.map(hashJson)),
    };
  };

  return {
    mode: "simulated",
    ...(danceSourceHash !== null
      ? {
          resultSources: {
            accepted: acceptedSources,
            current: karaokeSourceHash ?? danceSourceHash,
            defaults: acceptedSources,
          },
        }
      : {}),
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
      const pins = pinnedFor(offer);
      if (danceSourceHash !== null && pins.includes(danceSourceHash)) {
        const result = await collectWithDance(
          offer,
          hashJson(offerInput(offer)),
        );
        return deduplicateQualifiers(result.entries);
      }
      return qualifyKaraoke(offer);
    },
    ...(dance !== undefined && danceSourceHash !== null
      ? {
          closure: {
            requires: requiresClosure,
            async admit(offer: RewardOfferInput) {
              insist(
                requiresClosure(offer) &&
                  (await dance.reads.client.getChainId()) === 6343,
                "reward_closure_unavailable",
                503,
              );
              const safe = await dance.reads.client.getBlock({
                blockTag: "safe",
              });
              const head: Cutoff = {
                number: safe.number,
                timestamp: safe.timestamp,
                hash: safe.hash,
              };
              const start = dance.reader.fromBlock;
              insist(start <= head.number, "reward_result_source_unavailable", 503);
              const first = await readBlock(start);
              insist(
                first.number === start &&
                  first.timestamp * 1000n <= BigInt(offer.opensAt),
                "reward_history_starts_after_offer",
                409,
              );
              await snapshot(offer, head);
            },
            async scan(offer: RewardOfferInput, inputHash: string) {
              insist(
                requiresClosure(offer) &&
                  (await dance.reads.client.getChainId()) === 6343,
                "reward_closure_unavailable",
                503,
              );
              const { head, entries, captured } = await collectWithDance(
                offer,
                inputHash,
              );
              return { entries, captured, evidence: await snapshot(offer, head) };
            },
            async verify(
              offer: RewardOfferInput,
              expected: RewardClosureEvidence,
            ) {
              insist(
                requiresClosure(offer) &&
                  (await dance.reads.client.getChainId()) === 6343,
                "reward_closure_unavailable",
                503,
              );
              const n = rewardAmount(expected.cutoffNumber);
              const [head, next, safe] = await Promise.all([
                readBlock(n),
                readBlock(n + 1n),
                dance.reads.client.getBlock({ blockTag: "safe" }),
              ]);
              insist(
                head.number === n &&
                  next.number === n + 1n &&
                  next.number <= safe.number &&
                  head.hash === expected.cutoffHash &&
                  head.timestamp.toString() ===
                    expected.cutoffTimestampSeconds &&
                  head.timestamp * 1000n < BigInt(offer.cutoffAt) &&
                  next.timestamp * 1000n >= BigInt(offer.cutoffAt),
                "reward_results_head_changed",
                503,
              );
              insist(
                hashJson(await snapshot(offer, head)) === hashJson(expected),
                "reward_closure_sources_changed",
                503,
              );
            },
          },
        }
      : {}),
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
