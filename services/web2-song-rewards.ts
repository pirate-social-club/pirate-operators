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
import {
  STUDY_V5_RESULT_SIGNING_KIND,
  STUDY_V5_REWARD_RESULT_PREFIX,
  qualifiesStudyV5Outcomes,
  studyV5RewardResultKey,
  validateStudyPrivateV5ResultBody,
  type StudyPrivateV5ResultBody,
} from "../packages/study/private-v5.ts";
import { STUDY_OPEN_LESSON_MAX_MS } from "../packages/study/lesson.ts";
import { studyId } from "../packages/study/operator-contract.ts";
import type {
  QualificationEntry,
  RewardClosureEvidence,
  RewardOfferInput,
  RewardSources,
  RewardsProfile,
} from "../packages/rewards/contracts.ts";
import {
  MEGAPOT_DEFAULT_RPC_URL,
  megapotPurchase,
  megapotWinnings,
} from "../packages/rewards/megapot.ts";
import { groupTerms } from "../packages/rewards/quicknet.ts";
import { MAX_QUALIFIER_RESULTS, offerInput } from "../packages/rewards/offers.ts";
import { rewardAddress, rewardAmount } from "../packages/rewards/validation.ts";
import { longestResultWindow } from "../packages/rewards/window.ts";
import type { PublicReadPorts } from "./community-public.ts";
import {
  isEarlierResult,
  resolveRewardQualifiers,
  rewardCutoffBlock,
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
/** Clock-skew slack around [opensAt, cutoffAt) when scanning study_lessons for
 * completed v5 lessons missing a studyV5RewardResult: row (community completedAt
 * vs operator assessedAt). */
const STUDY_REPAIR_WINDOW_SKEW_MS = 300_000;
export const SCHEDULED_STUDY_REPAIR_BATCH_LIMIT = 50;
const STUDY_V5_REWARD_REPAIR_REFUSED_PREFIX = "studyV5RewardRepairRefused:";
const PERMANENT_STUDY_RESULT_REFUSALS = new Set([
  "study_lesson_not_bound",
  "study_lesson_incomplete",
  "study_grader_revision_unsupported",
]);

export interface RepairScheduledStudyRewardResultsInput {
  db: D1Database;
  config: Pick<CommunityConfig, "chainId" | "postsContract" | "communityId">;
  profileHash: Hex;
  operatorAddress: Address;
  signatureChainId: number;
  fetchResult: (lessonId: string) => Promise<Signed<StudyPrivateV5ResultBody>>;
  now?: () => number;
  limit?: number;
}

/**
 * Scheduled maintenance sweep: repairs up to `limit` (default 50) oldest
 * completed private v5 Study lessons missing a `studyV5RewardResult:` row in
 * `karaoke_state`, whether or not a reward offer currently exists. Ensures
 * every completed lesson receives its operator-signed result long before the
 * operator's 30-day speech-job retention expires. Records permanent refusals
 * under `studyV5RewardRepairRefused:` so unrepairable rows never starve newer
 * lessons in the oldest-first batch. Logs transient or permanent failures
 * (lessonId and error code only) and never fails the scheduled tick.
 */
export async function repairScheduledStudyRewardResults(
  input: RepairScheduledStudyRewardResultsInput,
): Promise<{ repaired: number; skipped: number; failed: number }> {
  const communityLower = input.config.communityId.toLowerCase();
  const postsContractLower = input.config.postsContract.toLowerCase();
  const profileHashLower = bytes32(input.profileHash).toLowerCase();
  const operatorAddress = rewardAddress(input.operatorAddress) as Address;
  const batchLimit = Math.max(
    1,
    Math.min(
      SCHEDULED_STUDY_REPAIR_BATCH_LIMIT,
      input.limit ?? SCHEDULED_STUDY_REPAIR_BATCH_LIMIT,
    ),
  );
  const nowMs = input.now?.() ?? Date.now();
  const minCompletedAtMs = Math.max(0, nowMs - 2 * STUDY_OPEN_LESSON_MAX_MS);

  type MissingScheduledRow = {
    lesson_id: string;
    account_id: string;
    post_id: string | null;
    song_chain_id: number | null;
    song_posts_contract: string | null;
    song_community_id: string | null;
    learner_wallet: string | null;
  };
  const rows: MissingScheduledRow[] = (
    await input.db
      .prepare(
        `SELECT l.lesson_id,
                l.account_id,
                lower(json_extract(l.song_json, '$.postId')) AS post_id,
                json_extract(l.song_json, '$.chainId') AS song_chain_id,
                lower(json_extract(l.song_json, '$.postsContract')) AS song_posts_contract,
                lower(json_extract(l.song_json, '$.communityId')) AS song_community_id,
                lower(json_extract(l.state_json, '$.privateV5.learner')) AS learner_wallet
         FROM study_lessons l
         WHERE l.community_id = ?
           AND l.history_deleted_at IS NULL
           AND json_extract(l.state_json, '$.telegram') IS NULL
           AND json_extract(l.state_json, '$.status') = 'completed'
           AND json_extract(l.state_json, '$.privateV5.schema') = 'pirate.study-private-entry/5'
           AND json_extract(l.state_json, '$.privateV5.version') = 5
           AND json_extract(l.state_json, '$.privateV5.publication.kind') = 'private'
           AND lower(json_extract(l.state_json, '$.privateV5.profileHash')) = ?
           AND json_extract(l.state_json, '$.privateV5.learner') IS NOT NULL
           AND json_extract(l.song_json, '$.chainId') = ?
           AND lower(json_extract(l.song_json, '$.postsContract')) = ?
           AND lower(json_extract(l.song_json, '$.communityId')) = ?
           AND json_extract(l.song_json, '$.postId') IS NOT NULL
           AND json_type(l.state_json, '$.completedAt') IN ('integer', 'real')
           AND CAST(json_extract(l.state_json, '$.completedAt') AS INTEGER) >= ?
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state ks
             WHERE ks.key = ? || lower(json_extract(l.state_json, '$.privateV5.learner'))
               || ':' || lower(json_extract(l.song_json, '$.postId'))
               || ':' || l.lesson_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM karaoke_state ks_refused
             WHERE ks_refused.key = ? || l.lesson_id
           )
         ORDER BY CAST(json_extract(l.state_json, '$.completedAt') AS INTEGER) ASC,
                  l.lesson_id ASC
         LIMIT ?`,
      )
      .bind(
        input.config.communityId,
        profileHashLower,
        input.config.chainId,
        postsContractLower,
        communityLower,
        minCompletedAtMs,
        STUDY_V5_REWARD_RESULT_PREFIX,
        STUDY_V5_REWARD_REPAIR_REFUSED_PREFIX,
        batchLimit,
      )
      .all<MissingScheduledRow>()
  ).results;

  let repaired = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of rows) {
    if (
      !studyId(row.lesson_id) ||
      typeof row.post_id !== "string" ||
      !/^0x[0-9a-f]{64}$/.test(row.post_id) ||
      typeof row.learner_wallet !== "string" ||
      !/^0x[0-9a-f]{40}$/.test(row.learner_wallet) ||
      typeof row.song_chain_id !== "number" ||
      row.song_chain_id !== input.config.chainId ||
      typeof row.song_posts_contract !== "string" ||
      row.song_posts_contract !== postsContractLower ||
      typeof row.song_community_id !== "string" ||
      row.song_community_id !== communityLower
    ) {
      continue;
    }
    const postId = row.post_id as Hex;
    const expectedSongKey = songKeyOf({
      chainId: input.config.chainId,
      posts: input.config.postsContract,
      communityId: input.config.communityId,
      postId,
    }).toLowerCase();

    let signed: Signed<StudyPrivateV5ResultBody>;
    try {
      signed = await input.fetchResult(row.lesson_id);
    } catch (error) {
      const code =
        error instanceof Error && error.message
          ? error.message
          : "study_reward_repair_unavailable";
      if (PERMANENT_STUDY_RESULT_REFUSALS.has(code)) {
        skipped += 1;
        console.warn(
          JSON.stringify({
            event: "study_reward_result_repair_skipped",
            scope: "scheduled",
            lessonId: row.lesson_id,
            code,
          }),
        );
        try {
          await input.db
            .prepare(
              "INSERT OR IGNORE INTO karaoke_state(key, value) VALUES(?, ?)",
            )
            .bind(
              STUDY_V5_REWARD_REPAIR_REFUSED_PREFIX + row.lesson_id,
              JSON.stringify({
                lessonId: row.lesson_id,
                code,
                refusedAt: nowMs,
              }),
            )
            .run();
        } catch {
          // Best-effort marker so permanently refused rows do not starve newer lessons.
        }
      } else {
        failed += 1;
        console.warn(
          JSON.stringify({
            event: "study_reward_result_repair_failed",
            scope: "scheduled",
            lessonId: row.lesson_id,
            code,
          }),
        );
      }
      continue;
    }

    let body: StudyPrivateV5ResultBody;
    try {
      const verified = await verify(
        signed,
        STUDY_V5_RESULT_SIGNING_KIND,
        operatorAddress,
        input.signatureChainId,
      );
      ({ body } = validateStudyPrivateV5ResultBody(verified));
    } catch {
      failed += 1;
      console.warn(
        JSON.stringify({
          event: "study_reward_result_repair_failed",
          scope: "scheduled",
          lessonId: row.lesson_id,
          code: "study_reward_result_invalid",
        }),
      );
      continue;
    }

    if (
      body.lessonId !== row.lesson_id ||
      body.accountId !== row.account_id ||
      body.learner.toLowerCase() !== row.learner_wallet ||
      body.communityId.toLowerCase() !== communityLower ||
      body.postId.toLowerCase() !== postId ||
      body.songKey.toLowerCase() !== expectedSongKey ||
      body.profileHash.toLowerCase() !== profileHashLower
    ) {
      failed += 1;
      console.warn(
        JSON.stringify({
          event: "study_reward_result_repair_failed",
          scope: "scheduled",
          lessonId: row.lesson_id,
          code: "study_reward_result_mismatch",
        }),
      );
      continue;
    }

    try {
      const key = studyV5RewardResultKey(
        row.learner_wallet,
        postId,
        row.lesson_id,
      );
      await input.db
        .prepare(
          "INSERT OR IGNORE INTO karaoke_state(key, value) VALUES(?, ?)",
        )
        .bind(
          key,
          JSON.stringify({ postId, lessonId: row.lesson_id, result: signed }),
        )
        .run();
      repaired += 1;
    } catch {
      failed += 1;
      console.warn(
        JSON.stringify({
          event: "study_reward_result_repair_failed",
          scope: "scheduled",
          lessonId: row.lesson_id,
          code: "study_reward_result_write_failed",
        }),
      );
    }
  }
  return { repaired, skipped, failed };
}

export function web2StudyRewardSourceHash(input: {
  communityId: string;
  profileHash: string;
  operatorAddress: string;
  signatureChainId: number;
}): Hex {
  return hashJson({
    schema: "pirate.web2-study-reward-source/1",
    communityId: bytes32(input.communityId).toLowerCase(),
    profileHash: bytes32(input.profileHash).toLowerCase(),
    operatorAddress: rewardAddress(input.operatorAddress),
    signatureChainId: input.signatureChainId,
  }) as Hex;
}

export function assertPublicHttpsRewardsUrl(
  raw: unknown,
  code: string,
  status = 409,
): URL {
  insist(typeof raw === "string" && raw.length > 0, code, status);
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    insist(false, code, status);
  }
  const host = parsed!.hostname.toLowerCase();
  const bareHost = host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bareHost);
  const isPrivateIpv4 =
    ipv4 !== null &&
    (() => {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168)
      );
    })();
  const isPrivateIpv6 =
    bareHost === "::1" ||
    bareHost === "::" ||
    bareHost.startsWith("fc") ||
    bareHost.startsWith("fd") ||
    bareHost.startsWith("fe80:");
  const isLocalOrTest =
    isPrivateIpv4 ||
    isPrivateIpv6 ||
    bareHost === "localhost" ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost.endsWith(".example") ||
    bareHost.endsWith(".test") ||
    bareHost.endsWith(".invalid");
  insist(
    parsed!.protocol === "https:" &&
      !parsed!.username &&
      !parsed!.password &&
      !isLocalOrTest,
    code,
    status,
  );
  return parsed!;
}

export interface Web2SongRewardSourcesBaseInput {
  db: D1Database;
  config: CommunityConfig;
  profile: RewardsProfile;
  operatorAddress?: Address;
  signatureChainId?: number;
  /** Optional private v5 Study operator-signed reward source. Only offers
   * whose pinned resultSources include study.sourceHash admit Study results. */
  study?: {
    sourceHash: Hex;
    profileHash: Hex;
    operatorAddress: Address;
    signatureChainId: number;
    /** Community-level operator fetch to repair completed v5 lessons in
     * study_lessons that are missing a studyV5RewardResult: row in
     * karaoke_state (e.g. if /result failed at completion and the learner
     * never returned). */
    fetchResult?: (
      lessonId: string,
    ) => Promise<Signed<StudyPrivateV5ResultBody>>;
  };
  /** Optional canonical DanceVerdictsV2 categorical reward reader. Only offers
   * whose pinned resultSources include dance.sourceHash admit Dance verdicts. */
  dance?: {
    sourceHash: Hex;
    reader: CategoricalRewardReader;
    reads: Pick<PublicReadPorts, "client">;
  };
}

export interface Web2SimulatedSongRewardSourcesInput
  extends Web2SongRewardSourcesBaseInput {
  prizeUsdcAtomic: string;
}

export interface Web2LiveTestnetSongRewardSourcesInput
  extends Web2SongRewardSourcesBaseInput {
  /** Base mainnet (8453) HTTPS RPC URL for Megapot receipt verification. */
  megapotRpcUrl?: string;
  /** Optional transport override for offline CI tests only. */
  megapotFetch?: typeof fetch;
}

type Cutoff = { number: bigint; timestamp: bigint; hash: Hex };

// Server-only ports. The public result index is a candidate list, not a
// publication timestamp. Return null for a private or unpublished take and
// throw on unavailable evidence so an outage cannot silently remove entrants.
type SignedTake = { postId: Hex; result: Signed<KaraokeResultBody>; accountId: string };
type RecoveredTake = SignedTake & { publishedAt: number };
interface KaraokeCutoffReads {
  offchain?(offer: RewardOfferInput): Promise<SignedTake[]>;
  recover?(offer: RewardOfferInput, cutoff: Cutoff): Promise<RecoveredTake[]>;
  safe(): Promise<Cutoff & { chainId: number }>;
  numbered(number: bigint): Promise<Cutoff>;
  publishedAt(result: KaraokeResultBody, cutoff: Cutoff, signature: string): Promise<number | null>;
}

export function quicknetKaraokeClosure(
  input: Web2SongRewardSourcesBaseInput,
  reads: KaraokeCutoffReads,
): NonNullable<RewardSources["closure"]> {
  insist(input.profile.mode === "quicknet-6343" && input.config.chainId === 6343 &&
    (input.signatureChainId ?? 6343) === 6343 && input.operatorAddress &&
    !input.dance && !input.study, "reward_karaoke_only", 503);
  const { profile, qualifyKaraoke } = web2SongRewardQualifierBase(input);
  const sourceHash = bytes32(profile.resultSourceHash);
  const policyEvidenceHash = hashJson({
    schema: reads.offchain ? "pirate.quicknet-karaoke-offchain/1" : "pirate.quicknet-karaoke/1",
    ...(reads.offchain ? { issuer: rewardAddress(input.config.publisher) } : {}),
    communityId: input.config.communityId,
    posts: input.config.postsContract, operator: rewardAddress(input.operatorAddress),
    signatureChainId: 6343, sourceHash,
  });
  const evidence = (cutoff: Cutoff): RewardClosureEvidence => ({
    chainId: 6343, cutoffNumber: String(cutoff.number), cutoffHash: bytes32(cutoff.hash),
    cutoffTimestampSeconds: String(cutoff.timestamp), sources: [{ sourceHash, policyEvidenceHash }],
  });
  async function safe() {
    const head = await reads.safe();
    insist(head.chainId === 6343 && head.number > 0n, "reward_cutoff_chain", 503);
    const block = await reads.numbered(head.number);
    insist(block.number === head.number && block.hash === bytes32(head.hash) &&
      block.timestamp === head.timestamp, "reward_cutoff_changed", 503);
    return head;
  }
  async function verify(offer: RewardOfferInput, saved: RewardClosureEvidence) {
    groupTerms(profile, offer);
    const n = rewardAmount(saved.cutoffNumber);
    const head = await safe();
    insist(head.number > n, "reward_cutoff_not_confirmed", 409);
    const last = await reads.numbered(n), next = await reads.numbered(n + 1n);
    insist(last.number === n && next.number === n + 1n &&
      last.timestamp * 1000n < BigInt(offer.cutoffAt) &&
      next.timestamp * 1000n >= BigInt(offer.cutoffAt) && next.timestamp <= head.timestamp &&
      hashJson(evidence(last)) === hashJson(saved), "reward_cutoff_changed", 503);
  }
  return {
    requires: () => true,
    async scan(offer, inputHash) {
      const { beforeMs } = groupTerms(profile, offer);
      insist(hashJson(offer) === inputHash, "reward_offer_input_changed", 503);
      const head = await safe();
      insist(head.timestamp * 1000n < BigInt(beforeMs), "reward_group_close_late", 409);
      const cutoff = await rewardCutoffBlock(0n, head, offer.cutoffAt, n => reads.numbered(n));
      // The block brackets the offer cutoff. It cannot attest when an
      // off-chain performance ended or when its result became available.
      let entries: QualificationEntry[];
      if (reads.offchain) {
        const takes = await reads.offchain(offer);
        insist(Array.isArray(takes), "reward_karaoke_repair_incomplete", 503);
        entries = await qualifyKaraoke(offer, undefined, takes);
      } else {
        const recovered = await reads.recover?.(offer, cutoff);
        entries = await qualifyKaraoke(offer,
          (result, signature) => reads.publishedAt(result, cutoff, signature), recovered);
      }
      const saved = evidence(cutoff);
      await verify(offer, saved);
      return { entries, captured: new Set<string>(), evidence: saved };
    },
    verify,
  };
}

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
 * Shared Web2 song-reward qualifier and closure reader used by both offline
 * simulated rehearsals and Scope 1 real manual-pilot installs (Karaoke,
 * private v5 Study with close-time repair, and canonical DanceVerdictsV2).
 */
function web2SongRewardQualifierBase(input: Web2SongRewardSourcesBaseInput) {
  const profile = structuredClone(input.profile);
  const hasKaraoke = input.operatorAddress !== undefined;
  const operatorAddress = hasKaraoke
    ? (rewardAddress(input.operatorAddress!) as Address)
    : null;
  const signatureChainId = input.signatureChainId ?? input.config.chainId;
  const study = input.study
    ? {
        sourceHash: bytes32(input.study.sourceHash),
        profileHash: bytes32(input.study.profileHash),
        operatorAddress: rewardAddress(input.study.operatorAddress) as Address,
        signatureChainId: input.study.signatureChainId,
        fetchResult: input.study.fetchResult,
      }
    : undefined;
  const dance = input.dance;
  insist(
    hasKaraoke || study !== undefined || dance !== undefined,
    "web2_reward_result_source_required",
    503,
  );
  const karaokeSourceHash = hasKaraoke
    ? bytes32(profile.resultSourceHash)
    : null;
  const studySourceHash = study ? study.sourceHash : null;
  const danceSourceHash = dance ? bytes32(dance.sourceHash) : null;
  const acceptedSources = [
    ...(karaokeSourceHash ? [karaokeSourceHash] : []),
    ...(studySourceHash ? [studySourceHash] : []),
    ...(danceSourceHash ? [danceSourceHash] : []),
  ];
  insist(
    new Set(acceptedSources).size === acceptedSources.length,
    "reward_result_source_overlap",
    503,
  );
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
    publication?: (result: KaraokeResultBody, signature: string) => Promise<number | null>,
    recovered?: (SignedTake & { publishedAt?: number })[],
  ): Promise<QualificationEntry[]> {
    insist(operatorAddress !== null, "reward_result_source_unavailable", 503);
    const prefix = "publicKaraokeResult:";
    const upperBound = prefix + "\uffff";
    const songLower = bytes32(offer.songKey).toLowerCase();
    // One wallet enters once, so only its earliest result is kept and counted.
    const candidates = new Map<string, Omit<QualificationEntry, "accountId">>();
    let cursorKey: string | null = null;

    // An installed recovery reader supplies the entire authoritative
    // set. Never merge it with a browser index, even when the set is empty.
    let offset = 0;
    const owners = new Map<string, string>();
    const offchain = recovered !== undefined && !publication;
    type KaraokeStateRow = { key: string; value?: string; take?: SignedTake & { publishedAt?: number } };
    for (;;) {
      const rows: KaraokeStateRow[] = recovered
        ? recovered.slice(offset, offset + SCAN_BATCH_SIZE)
            .map(take => ({ key: take.result.body.ticketId, take }))
        : (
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
      offset += rows.length;
      cursorKey = rows[rows.length - 1]!.key;

      for (const row of rows) {
        let parsed: { postId?: string; result?: Signed<KaraokeResultBody> };
        try {
          parsed = row.take ?? JSON.parse(row.value!);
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
        if (expectedSongKey.toLowerCase() !== songLower) continue;

        let body: KaraokeResultBody;
        try {
          body = await verify(
            parsed.result,
            "result",
            operatorAddress,
            signatureChainId,
          );
        } catch {
          insist(!offchain, "reward_karaoke_signature_invalid", 503);
          continue;
        }
        if (offchain) {
          insist(body.serviceMode === "internal" && body.finality === "final" &&
            body.attemptId === digest(body.ticketId) && Number.isSafeInteger(body.endedAt),
            "reward_karaoke_result_invalid", 503);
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
        let publishedAt: number | null = null;
        if ((publication || offchain) && (body.status !== "completed" || body.finality !== "final")) continue;
        if (publication) {
          publishedAt = row.take?.publishedAt ?? await publication(body, parsed.result.signature);
          if (publishedAt === null || !Number.isSafeInteger(publishedAt) ||
            publishedAt < completedAt || publishedAt >= offer.cutoffAt) continue;
        }
        const wallet = rewardAddress(body.participant);
        if (row.take) {
          const original = row.take.accountId;
          insist(original && (!owners.has(wallet) || owners.get(wallet) === original),
            "reward_qualifier_wallet_changed", 409);
          owners.set(wallet, original);
        }
        const candidate = {
          wallet,
          completedAt,
          evidenceHash: hashJson({
            schema: offchain ? "pirate.web2-karaoke-offchain/1" : "pirate.web2-karaoke-qualifier/1",
            ...(publication ? { publishedAt } : {}),
            ...(row.take && publication ? { publicationV4: input.config.learningRecords.toLowerCase() } : {}),
            communityId: input.config.communityId,
            postId,
            ticketId: body.ticketId,
            signature: parsed.result.signature,
          }),
        };
        if (isEarlierResult(candidate, candidates.get(wallet)))
          candidates.set(wallet, candidate);
        insist(
          candidates.size <= MAX_QUALIFIER_RESULTS,
          "reward_entry_limit",
          409,
        );
      }
      if (rows.length < SCAN_BATCH_SIZE) break;
    }

    const resolved = await resolveRewardQualifiers(input.db, [...candidates.values()]);
    if (recovered) insist(resolved.length === candidates.size &&
      resolved.every(e => owners.get(e.wallet) === e.accountId), "reward_qualifier_wallet_changed", 409);
    return resolved;
  }

  async function repairMissingStudyRewardResults(
    offer: RewardOfferInput,
  ): Promise<void> {
    insist(study !== undefined, "reward_result_source_unavailable", 503);
    const songLower = bytes32(offer.songKey).toLowerCase();
    const profileHashLower = study.profileHash.toLowerCase();
    const windowStart = Math.max(0, offer.opensAt - STUDY_REPAIR_WINDOW_SKEW_MS);
    const windowEnd = offer.cutoffAt + STUDY_REPAIR_WINDOW_SKEW_MS;
    let cursorLessonId: string | null = null;
    let repairedCount = 0;

    type MissingStudyLessonRow = {
      lesson_id: string;
      account_id: string;
      post_id: string | null;
      song_chain_id: number | null;
      song_posts_contract: string | null;
      song_community_id: string | null;
      learner_wallet: string | null;
    };
    for (;;) {
      const rows: MissingStudyLessonRow[] = (
        await input.db
          .prepare(
            `SELECT l.lesson_id,
                    l.account_id,
                    lower(json_extract(l.song_json, '$.postId')) AS post_id,
                    json_extract(l.song_json, '$.chainId') AS song_chain_id,
                    lower(json_extract(l.song_json, '$.postsContract')) AS song_posts_contract,
                    lower(json_extract(l.song_json, '$.communityId')) AS song_community_id,
                    lower(json_extract(l.state_json, '$.privateV5.learner')) AS learner_wallet
             FROM study_lessons l
             WHERE l.community_id = ?
               AND l.history_deleted_at IS NULL
               AND (? IS NULL OR l.lesson_id > ?)
               AND json_extract(l.state_json, '$.telegram') IS NULL
               AND json_extract(l.state_json, '$.status') = 'completed'
               AND json_extract(l.state_json, '$.privateV5.schema') = 'pirate.study-private-entry/5'
               AND json_extract(l.state_json, '$.privateV5.version') = 5
               AND json_extract(l.state_json, '$.privateV5.publication.kind') = 'private'
               AND lower(json_extract(l.state_json, '$.privateV5.profileHash')) = ?
               AND json_extract(l.state_json, '$.privateV5.learner') IS NOT NULL
               AND json_type(l.state_json, '$.completedAt') IN ('integer', 'real')
               AND CAST(json_extract(l.state_json, '$.completedAt') AS INTEGER) >= ?
               AND CAST(json_extract(l.state_json, '$.completedAt') AS INTEGER) < ?
               AND NOT EXISTS (
                 SELECT 1 FROM karaoke_state ks
                 WHERE ks.key = ? || lower(json_extract(l.state_json, '$.privateV5.learner'))
                   || ':' || lower(json_extract(l.song_json, '$.postId'))
                   || ':' || l.lesson_id
               )
             ORDER BY l.lesson_id ASC
             LIMIT ?`,
          )
          .bind(
            input.config.communityId,
            cursorLessonId,
            cursorLessonId,
            profileHashLower,
            windowStart,
            windowEnd,
            STUDY_V5_REWARD_RESULT_PREFIX,
            SCAN_BATCH_SIZE,
          )
          .all<MissingStudyLessonRow>()
      ).results;
      if (rows.length === 0) break;
      cursorLessonId = rows[rows.length - 1]!.lesson_id;

      for (const row of rows) {
        if (
          !studyId(row.lesson_id) ||
          typeof row.post_id !== "string" ||
          !/^0x[0-9a-f]{64}$/.test(row.post_id) ||
          typeof row.learner_wallet !== "string" ||
          !/^0x[0-9a-f]{40}$/.test(row.learner_wallet) ||
          typeof row.song_chain_id !== "number" ||
          row.song_chain_id !== input.config.chainId ||
          typeof row.song_posts_contract !== "string" ||
          row.song_posts_contract !== input.config.postsContract.toLowerCase() ||
          typeof row.song_community_id !== "string" ||
          row.song_community_id !== communityLower
        ) {
          continue;
        }
        const postId = row.post_id as Hex;
        const expectedSongKey = songKeyOf({
          chainId: input.config.chainId,
          posts: input.config.postsContract,
          communityId: input.config.communityId,
          postId,
        });
        if (expectedSongKey.toLowerCase() !== songLower) continue;

        repairedCount += 1;
        insist(
          repairedCount <= MAX_QUALIFIER_RESULTS,
          "reward_entry_limit",
          409,
        );
        insist(
          study.fetchResult !== undefined,
          "study_reward_repair_unavailable",
          503,
        );
        let signed: Signed<StudyPrivateV5ResultBody>;
        try {
          signed = await study.fetchResult(row.lesson_id);
        } catch (error) {
          if (
            error instanceof Error &&
            PERMANENT_STUDY_RESULT_REFUSALS.has(error.message)
          ) {
            console.warn(
              JSON.stringify({
                event: "study_reward_result_repair_skipped",
                scope: "close",
                lessonId: row.lesson_id,
                code: error.message,
              }),
            );
            continue;
          }
          insist(false, "study_reward_repair_unavailable", 503);
        }
        let body: StudyPrivateV5ResultBody;
        try {
          const verified = await verify(
            signed,
            STUDY_V5_RESULT_SIGNING_KIND,
            study.operatorAddress,
            study.signatureChainId,
          );
          ({ body } = validateStudyPrivateV5ResultBody(verified));
        } catch {
          insist(false, "study_reward_repair_unavailable", 503);
        }
        insist(
          body.lessonId === row.lesson_id &&
            body.accountId === row.account_id &&
            body.learner.toLowerCase() === row.learner_wallet &&
            body.communityId.toLowerCase() === communityLower &&
            body.postId.toLowerCase() === postId &&
            body.songKey.toLowerCase() === songLower &&
            body.profileHash.toLowerCase() === profileHashLower,
          "study_reward_repair_unavailable",
          503,
        );
        const key = studyV5RewardResultKey(
          row.learner_wallet,
          postId,
          row.lesson_id,
        );
        await input.db
          .prepare(
            "INSERT OR IGNORE INTO karaoke_state(key, value) VALUES(?, ?)",
          )
          .bind(
            key,
            JSON.stringify({ postId, lessonId: row.lesson_id, result: signed }),
          )
          .run();
      }
      if (rows.length < SCAN_BATCH_SIZE) break;
    }
  }

  async function qualifyStudy(
    offer: RewardOfferInput,
  ): Promise<QualificationEntry[]> {
    insist(study !== undefined, "reward_result_source_unavailable", 503);
    await repairMissingStudyRewardResults(offer);
    const prefix = STUDY_V5_REWARD_RESULT_PREFIX;
    const upperBound = prefix + "\uffff";
    const songLower = bytes32(offer.songKey).toLowerCase();
    const profileHashLower = study.profileHash.toLowerCase();
    const candidates: QualificationEntry[] = [];
    let cursorKey: string | null = null;

    type StudyStateRow = { key: string; value: string };
    for (;;) {
      const rows: StudyStateRow[] = (
        await input.db
          .prepare(
            `SELECT key, value
             FROM karaoke_state
             WHERE key >= ?
               AND key < ?
               AND (? IS NULL OR key > ?)
               AND json_valid(value)
               AND lower(json_extract(value, '$.result.body.communityId')) = ?
               AND lower(json_extract(value, '$.result.body.songKey')) = ?
               AND lower(json_extract(value, '$.result.body.profileHash')) = ?
               AND json_extract(value, '$.result.body.status') = 'completed'
               AND json_type(value, '$.result.body.completedAt') IN ('integer', 'real')
               AND CAST(json_extract(value, '$.result.body.completedAt') AS INTEGER) * 1000 >= ?
               AND CAST(json_extract(value, '$.result.body.completedAt') AS INTEGER) * 1000 < ?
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
            profileHashLower,
            offer.opensAt,
            offer.cutoffAt,
            SCAN_BATCH_SIZE,
          )
          .all<StudyStateRow>()
      ).results;
      if (rows.length === 0) break;
      cursorKey = rows[rows.length - 1]!.key;

      for (const row of rows) {
        let parsed: {
          postId?: string;
          lessonId?: string;
          result?: Signed<StudyPrivateV5ResultBody>;
        };
        try {
          parsed = JSON.parse(row.value);
        } catch {
          continue;
        }
        if (
          typeof parsed.postId !== "string" ||
          !/^0x[0-9a-fA-F]{64}$/.test(parsed.postId) ||
          typeof parsed.lessonId !== "string" ||
          !studyId(parsed.lessonId) ||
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
        if (expectedSongKey.toLowerCase() !== songLower) continue;

        let verified: StudyPrivateV5ResultBody;
        try {
          verified = await verify(
            parsed.result,
            STUDY_V5_RESULT_SIGNING_KIND,
            study.operatorAddress,
            study.signatureChainId,
          );
        } catch {
          continue;
        }
        let body: StudyPrivateV5ResultBody;
        let outcomes: ReturnType<typeof validateStudyPrivateV5ResultBody>["outcomes"];
        try {
          ({ body, outcomes } = validateStudyPrivateV5ResultBody(verified));
        } catch {
          continue;
        }
        if (
          body.communityId.toLowerCase() !== communityLower ||
          body.postId.toLowerCase() !== postId.toLowerCase() ||
          body.songKey.toLowerCase() !== songLower ||
          body.lessonId !== parsed.lessonId ||
          body.profileHash.toLowerCase() !== profileHashLower ||
          row.key !==
            studyV5RewardResultKey(body.learner, body.postId, body.lessonId)
        ) {
          continue;
        }
        const completedAt = body.completedAt * 1000;
        if (
          !Number.isSafeInteger(completedAt) ||
          completedAt < offer.opensAt ||
          completedAt >= offer.cutoffAt
        ) {
          continue;
        }
        if (!qualifiesStudyV5Outcomes(outcomes)) {
          continue;
        }
        candidates.push({
          accountId: body.accountId,
          wallet: rewardAddress(body.learner),
          completedAt,
          evidenceHash: hashJson({
            schema: "pirate.web2-study-qualifier/1",
            communityId: input.config.communityId,
            postId,
            lessonId: body.lessonId,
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

    if (candidates.length === 0) return [];
    const wallets = [...new Set(candidates.map((c) => c.wallet))];
    const boundAccounts = new Map<string, string>();
    for (let i = 0; i < wallets.length; i += 90) {
      const chunk = wallets.slice(i, i + 90);
      const owners = await input.db
        .prepare(
          `SELECT account_id, subject FROM credential_bindings WHERE namespace='moss' AND network=6343 AND subject IN (${chunk.map(() => "?").join(",")})`,
        )
        .bind(...chunk)
        .all<{ account_id: string; subject: string }>();
      for (const owner of owners.results) {
        boundAccounts.set(owner.subject.toLowerCase(), owner.account_id);
      }
    }
    const matched = candidates.filter(
      (candidate) => boundAccounts.get(candidate.wallet) === candidate.accountId,
    );
    return deduplicateQualifiers(matched);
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
      } else if (hash === studySourceHash && study !== undefined) {
        evidence.push({
          sourceHash: hash,
          policyEvidenceHash: hashJson({
            schema: "pirate.web2-study-reward-policy-evidence/1",
            communityId: input.config.communityId,
            profileHash: study.profileHash,
            operatorAddress: study.operatorAddress,
            signatureChainId: study.signatureChainId,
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
    const studyEntries =
      studySourceHash !== null && pins.includes(studySourceHash)
        ? await qualifyStudy(offer)
        : [];
    insist(
      danceEntries.length + karaokeEntries.length + studyEntries.length <=
        MAX_QUALIFIER_RESULTS,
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
      entries: [...karaokeEntries, ...studyEntries, ...danceEntries],
      captured: new Set(danceEntries.map(hashJson)),
    };
  };

  return {
    profile,
    qualifyKaraoke,
    // Only Dance is read block by block; the others come from the database.
    longestWindow: async (offer: RewardOfferInput) =>
      dance !== undefined && requiresClosure(offer)
        ? longestResultWindow(dance.reads.client, dance.reader.fromBlock)
        : undefined,
    ...(studySourceHash !== null || danceSourceHash !== null
      ? {
          resultSources: {
            accepted: acceptedSources,
            current: karaokeSourceHash ?? studySourceHash ?? danceSourceHash!,
            defaults: acceptedSources,
          },
        }
      : {}),
    async qualifiers(offer: RewardOfferInput): Promise<QualificationEntry[]> {
      const pins = pinnedFor(offer);
      if (danceSourceHash !== null && pins.includes(danceSourceHash)) {
        const result = await collectWithDance(
          offer,
          hashJson(offerInput(offer)),
        );
        return deduplicateQualifiers(result.entries);
      }
      const entries: QualificationEntry[] = [];
      if (karaokeSourceHash !== null && pins.includes(karaokeSourceHash)) {
        entries.push(...(await qualifyKaraoke(offer)));
      }
      if (studySourceHash !== null && pins.includes(studySourceHash)) {
        entries.push(...(await qualifyStudy(offer)));
      }
      insist(entries.length <= MAX_QUALIFIER_RESULTS, "reward_entry_limit", 409);
      return deduplicateQualifiers(entries);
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
  };
}

/**
 * Offline simulated Web2 song-reward source:
 * - Models one ticket per song and drawing (enforced at attachment).
 * - Reuses the shared Karaoke, Study, and canonical Dance V2 qualifier readers.
 * - Uses simulated purchase and settlement evidence only; no live network,
 *   private key, or real financial operation occurs here.
 */
export function web2SimulatedSongRewardSources(
  input: Web2SimulatedSongRewardSourcesInput,
): RewardSources {
  insist(
    input.profile.mode === "simulated",
    "web2_simulated_rewards_required",
    503,
  );
  const prizeUsdcAtomic = rewardAmount(input.prizeUsdcAtomic).toString();
  const { profile, resultSources, qualifiers, longestWindow, closure } =
    web2SongRewardQualifierBase(input);

  return {
    mode: "simulated",
    ...(resultSources ? { resultSources } : {}),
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
    qualifiers,
    longestWindow,
    ...(closure ? { closure } : {}),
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

/**
 * Scope 1 real manual-pilot Web2 song-reward source (D11):
 * - Reuses the shared Web2 Karaoke, Study (with close-time repair), and
 *   canonical Dance V2 qualifier/closure readers.
 * - Verifies real Base mainnet (8453) Megapot v2 ticket purchase and winnings
 *   collection receipts through `megapotPurchase` / `megapotWinnings`.
 * - Caps real-money exposure per offer at one 1 USDC ticket (`ticketIds.length === 1`).
 * - Refuses simulated `rehearsal` / `rehearsalHistory` profiles so no simulated
 *   offer can ever be attached in this mode (D5, D11).
 */
export function web2LiveTestnetSongRewardSources(
  input: Web2LiveTestnetSongRewardSourcesInput,
): RewardSources {
  insist(
    input.profile.mode === "live-testnet",
    "web2_live_rewards_required",
    503,
  );
  insist(
    input.profile.rehearsal === undefined &&
      input.profile.rehearsalHistory === undefined,
    "web2_live_rewards_rehearsal_refused",
    503,
  );
  const rpcUrl = input.megapotRpcUrl ?? MEGAPOT_DEFAULT_RPC_URL;
  assertPublicHttpsRewardsUrl(rpcUrl, "web2_live_rewards_megapot_rpc_invalid", 503);
  const megapotOptions = {
    rpcUrl,
    ...(input.megapotFetch ? { fetchFn: input.megapotFetch } : {}),
  };
  const { profile, resultSources, qualifiers, longestWindow, closure } =
    web2SongRewardQualifierBase(input);

  return {
    mode: "live-testnet",
    ...(resultSources ? { resultSources } : {}),
    async purchase(offer: RewardOfferInput, current: RewardsProfile) {
      insist(
        canonical(current) === canonical(profile) &&
          current.mode === "live-testnet",
        "reward_purchase_mode_mismatch",
        503,
      );
      insist(
        current.rehearsal === undefined &&
          current.rehearsalHistory === undefined,
        "web2_live_rewards_rehearsal_refused",
        503,
      );
      insist(
        offer.ticketIds.length === 1,
        "web2_reward_single_ticket_required",
        409,
      );
      return {
        mode: "live-testnet",
        ...(await megapotPurchase(offer, current, megapotOptions)),
      };
    },
    qualifiers,
    longestWindow,
    ...(closure ? { closure } : {}),
    async winnings(
      offer: RewardOfferInput,
      current: RewardsProfile,
      claimHash?: string,
    ) {
      insist(
        canonical(current) === canonical(profile) &&
          current.mode === "live-testnet",
        "reward_settlement_mode_mismatch",
        503,
      );
      insist(
        current.rehearsal === undefined &&
          current.rehearsalHistory === undefined,
        "web2_live_rewards_rehearsal_refused",
        503,
      );
      return {
        mode: "live-testnet",
        ...(await megapotWinnings(offer, current, claimHash, megapotOptions)),
      };
    },
  };
}
