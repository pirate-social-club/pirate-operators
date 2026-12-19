import type { Address, Hex } from "viem";
import { bytes32, hashJson, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest, type Signed } from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import type { KaraokeResultBody } from "../packages/protocol/payments.ts";
import type { RewardsProfile } from "../packages/rewards/contracts.ts";
import type { PublicReadPorts } from "./community-public.ts";
import type { quicknetKaraokeClosure } from "./web2-song-rewards.ts";

interface Source {
  db: D1Database;
  config: CommunityConfig;
  operatorAddress: Address;
  signatureChainId: number;
}

function prefix(body: KaraokeResultBody) {
  return `karaokePublication6343:${body.songHash}:${Math.floor(body.endedAt / 3600)}:`;
}

function key(input: Source, body: KaraokeResultBody, signature: string) {
  return (
    prefix(body) +
    hashJson([
      input.config.communityId,
      input.config.postsContract,
      input.operatorAddress.toLowerCase(),
      body.ticketId,
      body.revision,
      digest(body),
      signature,
    ])
  );
}

// Called only after boundResult verifies the ticket, manifest, quote and
// operator signature. The server's first confirmed observation is conservative:
// a late reload cannot backdate an unseen publication to the end of singing.
export async function rememberKaraokePublication(
  input: Source & {
    result: Signed<KaraokeResultBody>;
    accountId: string;
    postId: Hex;
    observedAt: number;
    record: {
      attemptId?: Hex;
      consented: boolean;
      publication: {
        state: string;
        revision?: number;
        confirmed?: boolean;
      } | null;
    };
  },
) {
  const { record, result, config, observedAt } = input;
  const { body } = result;
  const pub = record.publication;
  if (
    config.chainId !== 6343 ||
    input.signatureChainId !== 6343 ||
    record.consented !== true ||
    pub?.state !== "published" ||
    pub.revision !== body.revision ||
    body.attemptId !== digest(body.ticketId) ||
    (record.attemptId !== undefined && record.attemptId !== body.attemptId) ||
    (pub.confirmed !== true &&
      !(pub.confirmed === undefined && record.attemptId === body.attemptId)) ||
    body.communityId.toLowerCase() !== config.communityId.toLowerCase() ||
    body.songHash !==
      songKeyOf({
        chainId: 6343,
        posts: config.postsContract,
        communityId: bytes32(config.communityId),
        postId: input.postId,
      }) ||
    !Number.isSafeInteger(observedAt) ||
    observedAt < body.endedAt * 1000
  )
    return;
  await input.db
    .prepare(
      "INSERT INTO karaoke_state(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING",
    )
    .bind(
      key(input, body, result.signature),
      JSON.stringify({
        observedAt,
        wallet: body.participant.toLowerCase(),
        accountId: input.accountId,
        postId: input.postId,
      }),
    )
    .run();
}

export function quicknetKaraokeReads(
  input: Source & {
    profile: RewardsProfile;
    reads: PublicReadPorts;
  },
): Parameters<typeof quicknetKaraokeClosure>[1] {
  insist(
    input.config.chainId === 6343 &&
      input.profile.chainId === 6343 &&
      input.profile.mode === "quicknet-6343" &&
      input.signatureChainId === 6343,
    "reward_karaoke_only",
    503,
  );
  const { client } = input.reads;
  // One cache per scan. Page a song-hour at a time rather than querying D1
  // once for every take. Only the exact signed candidate consumes its row.
  type Row = { key: string; value: string; bound: string | null };
  const pages = new Map<string, Map<string, Row>>();
  async function page(bucket: string) {
    const cached = pages.get(bucket);
    if (cached) return cached;
    const byKey = new Map<string, Row>();
    let cursor = bucket;
    for (;;) {
      const { results } = await input.db
        .prepare(
          `SELECT k.key, k.value, b.account_id AS bound
         FROM karaoke_state k LEFT JOIN credential_bindings b
           ON b.namespace='moss' AND b.network=6343
           AND b.subject=json_extract(k.value,'$.wallet')
         WHERE k.key > ? AND k.key < ? ORDER BY k.key LIMIT 200`,
        )
        .bind(cursor, bucket + "\uffff")
        .all<Row>();
      for (const row of results) byKey.set(row.key, row);
      if (results.length < 200) break;
      cursor = results[results.length - 1]!.key;
    }
    pages.set(bucket, byKey);
    return byKey;
  }
  return {
    async safe() {
      pages.clear();
      const chainId = await client.getChainId();
      insist(chainId === 6343, "reward_cutoff_chain", 503);
      const { number, timestamp, hash } = await client.getBlock({
        blockTag: "safe",
      });
      return { chainId, number, timestamp, hash };
    },
    async numbered(blockNumber) {
      const { number, timestamp, hash } = await client.getBlock({
        blockNumber,
      });
      insist(number === blockNumber, "reward_cutoff_changed", 503);
      return { number, timestamp, hash };
    },
    async publishedAt(body, _cutoff, signature) {
      const row = (await page(prefix(body))).get(key(input, body, signature));
      if (!row) return null;
      const witness = JSON.parse(row.value);
      insist(
        Number.isSafeInteger(witness.observedAt) &&
          typeof witness.accountId === "string" &&
          witness.wallet === body.participant.toLowerCase() &&
          songKeyOf({
            chainId: 6343,
            posts: input.config.postsContract,
            communityId: bytes32(input.config.communityId),
            postId: bytes32(witness.postId),
          }) === body.songHash,
        "reward_publication_corrupt",
        503,
      );
      insist(
        row.bound === witness.accountId,
        "reward_qualifier_wallet_changed",
        409,
      );
      return witness.observedAt;
    },
  };
}
