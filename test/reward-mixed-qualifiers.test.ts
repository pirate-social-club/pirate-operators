// A repeated account must not exhaust the combined limit, conceal malformed
// or conflicting evidence, inherit another result's capture, or displace an
// earlier finisher. A failed close must leave the same pins available to retry.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { Hex, PublicClient } from "viem";
import { hashJson } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest } from "../packages/protocol/index.ts";
import { songKeyOf } from "../packages/protocol/records.ts";
import { RewardOffers, offerInput } from "../packages/rewards/offers.ts";
import { web2SimulatedSongRewardSources } from "../services/web2-song-rewards.ts";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

const communityId = rewardHash(711) as Hex, postId = rewardHash(712) as Hex;
const posts = `0x${"77".repeat(20)}` as Hex;
const songKey = songKeyOf({ chainId: 6343, posts, communityId, postId });

// Fixed public verification fixture. No signing key is needed.
const signer = "0xAEf161CAe915140Ce322837ef549C9a044b0ae88";
const signature = `0x${"1".padStart(64, "0").repeat(2)}1b`;
const ticketId = rewardHash(713);
const lines = [{ lineId: "line1", lineVersion: 1, status: "assessed", scoreBps: 9000 }];
const summary = { scoreBps: 9000, coverageBps: 10000, scoringVersion: 5 };
const endedAt = 1794070808;
const body = {
  serviceMode: "internal", attemptId: digest(ticketId), ticketId, communityId,
  participant: `0x${"55".repeat(20)}`, songHash: songKey, manifestSha256: rewardHash(714),
  quoteId: rewardHash(715), community: posts, mode: "performance", status: "completed",
  finality: "final", revision: 1, startedAt: endedAt - 5, lastAudioAt: endedAt - 1,
  performanceEndedAt: endedAt - 1, endedAt, closedAtBlock: 1, summary, summaryHash: digest(summary),
  lines, billing: [], linesHash: digest(lines), billingHash: digest([]), linesTotal: 1,
  unmeasuredCount: 0, rewardScoreBps: 9000, paidCount: 0, paidAmount: "0",
};

test("Web2 closes 20,001 Karaoke and Dance results for 20,000 accounts exactly once", async (t) => {
  const f = await manualRewardsFixture();
  t.after(() => f.dispose());
  await f.db.prepare(await readFile(
    "apps/community-wizard/infra/migrations/0014_reward_closure_snapshots.sql", "utf8",
  )).run();
  await f.db.prepare("INSERT INTO karaoke_state(key,value) VALUES(?,?)").bind(
    `publicKaraokeResult:${body.participant}:${postId}:${ticketId}`,
    JSON.stringify({ postId, result: { kind: "result", body, signer, signature } }),
  ).run();

  const opensAt = f.now() + 1000, cutoffAt = f.now() + 10000;
  const dance = rewardHash(716) as Hex;
  const karaoke = f.store.profile.resultSourceHash;
  const member = f.principals[0];
  const take = {
    ...member, completedAt: endedAt * 1000,
    evidenceHash: hashJson({
      schema: "pirate.web2-karaoke-qualifier/1", communityId, postId, ticketId, signature,
    }),
  };
  // Only the Dance reader and block provider are simulated. These dancers
  // have retained captures but no current binding in the database.
  const dancers = Array.from({ length: 19999 }, (_, i) => ({
    accountId: `dancer_${String(i).padStart(5, "0")}`,
    wallet: `0x${(i + 1).toString(16).padStart(40, "0")}`,
    completedAt: opensAt + 4000,
    evidenceHash: rewardHash(i + 1),
  }));
  const repeat = { ...member, completedAt: opensAt, evidenceHash: rewardHash(20000) };
  const birth = BigInt(f.now() / 1000) - 100n;
  let changed = false, replaceHead = false;
  const client = {
    getChainId: async () => 6343,
    getBlock: async ({ blockNumber = BigInt(f.now() / 1000) - birth }) =>
      ({ number: blockNumber, timestamp: birth + blockNumber, hash: rewardHash(Number(blockNumber) + (changed ? 2 : 1)) }),
  } as unknown as PublicClient;
  const sources = web2SimulatedSongRewardSources({
    db: f.db, profile: f.store.profile, prizeUsdcAtomic: "0",
    config: { chainId: 6343, communityId, postsContract: posts } as CommunityConfig,
    operatorAddress: signer,
    dance: {
      sourceHash: dance, reads: { client },
      reader: {
        fromBlock: 1n, verifyAt: async () => rewardHash(717) as Hex,
        read: async () => {
          changed = replaceHead;
          return [...dancers, repeat];
        },
      },
    },
  });
  const offers = new RewardOffers(f.store, sources, f.now);
  const offer = await offers.attach({
    offerId: "mixed_offer", drawingId: "11", purchaseHash: rewardHash(718),
    ticketIds: ["11"], songKey, opensAt, cutoffAt,
  });
  assert.deepEqual(offer.resultSources, [karaoke, dance]);
  f.setNow(cutoffAt);
  assert.deepEqual(await sources.qualifiers({ ...offer, resultSources: [karaoke] }), [take]);
  const input = offerInput(offer);
  const scan = () => sources.closure!.scan(input, hashJson(input));
  const close = () => offers.close(offer.offerId);

  // The last source supplies an earlier result, even after 19,999 tied accounts.
  const first = await scan();
  assert.equal(first.entries.length, 20000);
  assert.deepEqual(first.entries[0], repeat);
  assert.ok(first.captured.has(hashJson(repeat)));
  assert.ok(!first.captured.has(hashJson(take)));

  repeat.completedAt = take.completedAt;
  repeat.evidenceHash = `0x${"ff".repeat(32)}`;
  const tied = await scan();
  assert.deepEqual(tied.entries.at(-1), take);
  assert.ok(!tied.captured.has(hashJson(take)));
  repeat.evidenceHash = rewardHash(1);
  assert.deepEqual((await sources.qualifiers(input)).at(-1), repeat);

  repeat.completedAt = cutoffAt;
  await assert.rejects(close(), /reward_evidence_outside_window/);
  repeat.completedAt = cutoffAt - 1000;
  repeat.evidenceHash = "invalid";
  await assert.rejects(close(), /invalid_bytes32/);
  repeat.evidenceHash = rewardHash(20000);
  repeat.wallet = f.principals[1].wallet;
  await assert.rejects(close(), /reward_qualifier_wallet_changed/);
  repeat.accountId = f.principals[1].accountId;
  await assert.rejects(close(), /reward_entry_limit/);
  assert.equal((await f.store.offer(offer.offerId)).state, "open");

  Object.assign(repeat, member, { completedAt: opensAt });
  replaceHead = true;
  await assert.rejects(close(), /reward_results_head_changed/);
  changed = replaceHead = false;
  const expected = [...dancers.slice(0, 499), { ...repeat }];
  dancers.reverse();
  assert.deepEqual((await close()).entries, expected);
  repeat.completedAt = cutoffAt;
  assert.deepEqual((await close()).entries, expected);
  const saved = await f.db.prepare("SELECT snapshot_json FROM reward_closure_snapshots")
    .first<string>("snapshot_json");
  assert.equal(JSON.parse(saved!).entriesHash, hashJson(expected));
});
