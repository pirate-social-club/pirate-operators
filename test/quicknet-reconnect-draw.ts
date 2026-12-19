import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Address, Hex } from "viem";
import { digest } from "../packages/protocol/index.ts";
import { repairKaraokeRewardResults } from "../services/karaoke-reward-repair.ts";
import { installedEvidence } from "./quicknet-installed-evidence.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { groupAnchors } from "../packages/rewards/group-anchors.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { RewardPayments } from "../packages/rewards/payments.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { groupTerms } from "../packages/rewards/quicknet.ts";
import { quicknetKaraokeClosure } from "../services/web2-song-rewards.ts";

// Same offer and repair path as quicknet-karaoke-repair, with the mounted
// community clock and its issuer database instead of pre-seeded tickets.
export async function reconnectDraw(ports: Parameters<typeof repairKaraokeRewardResults>[0],
  songKey: Hex, cutoffAt: number) {
  const { db, config, env } = ports;
  for (const name of ["0014_reward_closure_snapshots.sql", "0024_reward_claim_expiry.sql", "0030_quicknet.sql"]) {
    const sql = readFileSync(new URL("../apps/community-wizard/infra/migrations/" + name, import.meta.url), "utf8");
    await db.batch(sql.replace(/^--.*$/gm, "").split(";").map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));
  }
  const profile = {
    ...rewardTestProfile, mode: "quicknet-6343" as const, ticketWallet: "",
    quicknet: { numerator: "1", denominator: "2", prizeAtomic: "500",
      delayMs: 600000, sealMarginMs: 60000, verifierCodeHash: digest("verifier") },
  };
  const unavailable = async (): Promise<never> => assert.fail("unexpected provider call");
  const e = await installedEvidence(profile, {
    guard: unavailable, balance: unavailable, position: unavailable, confirmedPosition: unavailable,
    transfer: unavailable, incoming: unavailable, outgoing: async () => [],
  }, cutoffAt);
  const now = () => e.state.now;
  const store = new RewardStore(db, profile);
  const block = (number: bigint) => ({ number, hash: digest(["block", String(number)]),
    timestamp: BigInt(e.cutoffAt / 1000) + number - 100n });
  const closure = quicknetKaraokeClosure({
    db, config, profile, operatorAddress: env.KARAOKE_OPERATOR_ADDRESS as Address, signatureChainId: 6343,
  }, {
    safe: async () => ({ chainId: 6343, ...block(100n + BigInt(Math.floor((now() - e.cutoffAt) / 1000))) }),
    numbered: async n => block(n), publishedAt: unavailable,
    offchain: offer => repairKaraokeRewardResults(ports, offer),
  });
  const offers = new RewardOffers(store, {
    mode: profile.mode, closure, qualifiers: unavailable, purchase: unavailable, winnings: unavailable,
    resultSources: { accepted: [profile.resultSourceHash], current: profile.resultSourceHash },
    quicknet: { chain: e.pool, ...groupAnchors(profile, e.request), verifyRound: unavailable },
  }, now);
  const terms = { offerId: "reconnect", songKey,
    drawingId: String(1 + Math.ceil((cutoffAt + profile.quicknet.delayMs - 1692803367000) / 3000)),
    opensAt: e.opensAt, cutoffAt: e.cutoffAt, ticketIds: [], resultSources: [profile.resultSourceHash] };
  const id = terms.offerId;
  e.state.opening = (await offers.reserveOpening(terms)).commitment;
  e.state.next = 8;
  await new RewardPayments(store, e.pool, now).fund("timing_funding", e.deposit, 2, {
    kind: "prefunding", sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0",
  });
  await offers.attach({ ...terms, purchaseHash: e.opening });

  const snapshots = () => db.prepare("SELECT COUNT(*) AS n FROM reward_closure_snapshots").first("n");
  return {
    async blocked() {
      const open = await store.offer(id);
      assert.equal(open.state, "open");
      const held = () => db.prepare("SELECT reserved_atomic FROM reward_inventory").first("reserved_atomic");
      assert.equal(await held(), "500");
      await assert.rejects(offers.close(id));
      assert.deepEqual(await store.offer(id), open);
      assert.equal(await held(), "500");
      assert.equal(await snapshots(), 0);
    },
    async close(at: number) {
      assert.ok(at >= cutoffAt && at < groupTerms(profile, terms).beforeMs);
      e.state.now = at;
      const closed = await offers.close(id);
      assert.equal(closed.state, "closed");
      assert.deepEqual((await offers.close(id)).entries, closed.entries);
      assert.equal(await snapshots(), 1);
      return closed.entries?.map(entry => entry.wallet);
    },
    atCutoff() { e.state.now = cutoffAt; },
  };
}
