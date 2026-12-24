/** How an offer could still become one that nobody can close, written before the
 * change:
 * 1. An offer opens although its results would span more blocks than are read.
 * 2. The refusal does not say how long is allowed, or names a time that is refused.
 * 3. The longest allowed offer opens but cannot be read after all.
 * 4. A refused offer leaves something behind, so the shorter one cannot open.
 * 5. An offer opened before this rule is refused or no longer closes.
 * 6. A results contract that was just deployed stops every offer for some minutes.
 * 7. Offers whose results are not read from blocks are limited too.
 * 8. A V4 contract's policies are checked for 32 days, and a longer offer opens.
 * 9. That limit also shortens offers that pin no V4 contract.
 * Attachment, closing and their database are the real ones. The chain is a stand-in. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import type { Hex, PublicClient } from "viem";
import { CommunityError, hashJson } from "../packages/community/common.ts";
import type { RewardOfferInput, RewardSources } from "../packages/rewards/contracts.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { rehearsalTerms } from "../packages/rewards/rehearsal.ts";
import { RECORDS_EPOCH_START } from "../packages/protocol/records.ts";
import { categoricalRewardSources, liveRewardSources, rewardResultSources, type CategoricalRewardReader } from "../services/reward-sources.ts";
import { web2SimulatedSongRewardSources } from "../services/web2-song-rewards.ts";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

const DAY = 86_400_000, NOW = 1_794_070_800_000, START = 40_000_000n;
const dance = rewardHash(700), karaoke = rewardHash(701);
const scored = (n: number) => ({ contract: `0x${String(n).repeat(40)}`, codeHash: rewardHash(710 + n), fromBlock: String(START),
  grader: `0x${"29".repeat(20)}`, karaokePolicy: rewardHash(720), studyPolicy: rewardHash(721) });
const v3 = { schema: "pirate.reward-result-source/1" as const, ...scored(3) };
const v4 = { schema: "pirate.reward-result-source/2" as const, version: 4 as const, ...scored(4) };

/** A chain with one block every `blockSeconds`, its newest block at the clock. */
async function site(t: TestContext, route: "megapot" | "web2" | "v3" | "v4", blockSeconds = 1n, contractAge = 10_000_000n) {
  const offerId = "offer_window_01";
  const f = await manualRewardsFixture(route !== "web2"
    ? { mode: "live-testnet", resultSourceHash: route === "megapot" ? dance : hashJson(v3),
        rehearsal: { schema: "pirate.reward-rehearsal/1", offerId, prizeUsdcAtomic: "30000" } }
    : { mode: "simulated", resultSourceHash: karaoke });
  t.after(() => f.dispose());
  await f.db.prepare(await readFile("apps/community-wizard/infra/migrations/0014_reward_closure_snapshots.sql", "utf8")).run();
  let now = NOW;
  const birth = BigInt(NOW / 1000) - 10_000_000n;
  const block = (number: bigint) => ({ number, timestamp: birth + (number - START) * blockSeconds,
    hash: `0x${number.toString(16).padStart(64, "0")}` as Hex });
  const client = {
    getChainId: async () => 6343,
    getBlock: async (at: { blockTag?: string; blockNumber?: bigint }) =>
      block(at.blockNumber ?? START + (BigInt(Math.floor(now / 1000)) - birth) / blockSeconds),
    // As the V4 contract counts its days.
    readContract: async ({ functionName, args }: { functionName: string; args: bigint[] }) =>
      functionName === "periodOf" ? (args[0]! - BigInt(RECORDS_EPOCH_START)) / 86_400n : rewardHash(0),
  } as unknown as PublicClient;
  const reader: CategoricalRewardReader = { fromBlock: START + 10_000_000n / blockSeconds - contractAge, verifyAt: async () => rewardHash(702) as Hex, read: async () => [] };
  const sources: RewardSources = route === "v3" || route === "v4"
    ? liveRewardSources({ db: f.db, profile: f.store.profile, sources: rewardResultSources(v3, route === "v4" ? JSON.stringify([v4]) : undefined),
        config: { communityId: rewardHash(7), learningRecords: (route === "v4" ? v4 : v3).contract } as never,
        reads: { client, profile: {} } as never, readResults: async () => [] })
    : route === "megapot"
    ? categoricalRewardSources({ profile: f.store.profile, reads: { client }, categorical: new Map([[dance, reader]]),
        current: dance, defaults: [dance] })
    : web2SimulatedSongRewardSources({ db: f.db, profile: f.store.profile, prizeUsdcAtomic: "30000", signatureChainId: 6343,
        config: { chainId: 6343, communityId: rewardHash(7) } as never, operatorAddress: `0x${"28".repeat(20)}`,
        dance: { sourceHash: dance as Hex, reader, reads: { client } } });
  const terms = rehearsalTerms(f.store.profile) ?? { drawingId: "11", purchaseHash: rewardHash(703), ticketIds: ["11"] };
  const offer = (length: number, resultSources?: string[]): RewardOfferInput => ({ offerId, songKey: rewardHash(500),
    drawingId: terms.drawingId, purchaseHash: terms.purchaseHash, ticketIds: terms.ticketIds,
    opensAt: NOW + 60_000, cutoffAt: NOW + 60_000 + length, ...(resultSources ? { resultSources } : {}) });
  return {
    offer, sources,
    offers: (from = sources) => new RewardOffers(f.store, from, () => now),
    stored: async () => (await f.db.prepare("SELECT COUNT(*) AS n FROM reward_offers").first<number>("n")),
    until: (at: number) => { now = at; },
  };
}
/** The time that a refusal names. */
async function refused(opening: Promise<unknown>) {
  let longest = 0;
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof CommunityError);
    assert.equal(error.code, "reward_window_too_long");
    longest = error.details!.longestWindowMs as number;
    return true;
  });
  return longest;
}

for (const route of ["megapot", "web2"] as const)
  test(`${route}: an offer too long to read is refused, and the longest one named opens and closes`, async (t) => {
    const s = await site(t, route);
    const longest = await refused(s.offers().attach(s.offer(60 * DAY)));
    assert.ok(longest > 50 * DAY && longest < 58 * DAY, String(longest / DAY));
    assert.equal(await refused(s.offers().attach(s.offer(longest + 1))), longest);
    assert.equal(await s.stored(), 0);
    const input = s.offer(longest);
    assert.equal((await s.offers().attach(input)).state, "open");
    s.until(input.cutoffAt + 60_000);
    assert.equal((await s.offers().close(input.offerId)).state, "closed");
  });

test("an offer that pins a V4 contract is open for at most 31 days, and then closes", async (t) => {
  const s = await site(t, "v4");
  assert.equal(await refused(s.offers().attach(s.offer(40 * DAY))), 31 * DAY);
  assert.equal(await refused(s.offers().attach(s.offer(31 * DAY + 1))), 31 * DAY);
  assert.equal(await s.stored(), 0);
  const input = s.offer(31 * DAY);
  assert.equal((await s.offers().attach(input)).state, "open");
  s.until(input.cutoffAt + 60_000);
  assert.equal((await s.offers().close(input.offerId)).state, "closed");
});

test("the 31 days do not bind an offer without a V4 contract", async (t) => {
  const s = await site(t, "v3");
  const input = s.offer(40 * DAY);
  assert.equal((await s.offers().attach(input)).state, "open");
  s.until(input.cutoffAt + 60_000);
  assert.equal((await s.offers().close(input.offerId)).state, "closed");
});

test("the longest time follows the speed of the chain", async (t) => {
  const s = await site(t, "megapot", 2n);
  const longest = await refused(s.offers().attach(s.offer(120 * DAY)));
  assert.ok(longest > 100 * DAY && longest < 116 * DAY, String(longest / DAY));
});

test("a results contract from the newest block does not stop an offer", async (t) => {
  const s = await site(t, "megapot", 1n, 0n);
  assert.equal((await s.offers().attach(s.offer(DAY))).state, "open");
});

test("an offer that was already open stays readable", async (t) => {
  const s = await site(t, "megapot");
  // Longer than a new one may be, and still inside what is read.
  const input = s.offer(56 * DAY, [dance]);
  const { longestWindow: _rule, ...before } = s.sources;
  await s.offers(before).attach(input);
  assert.equal((await s.offers().attach(input)).state, "open", "asking again returns the open offer");
  s.until(input.cutoffAt + 60_000);
  assert.equal((await s.offers().close(input.offerId)).state, "closed");
});

test("an offer without results from blocks has no longest time", async (t) => {
  const s = await site(t, "web2");
  assert.equal((await s.offers().attach(s.offer(200 * DAY, [karaoke]))).state, "open");
});
