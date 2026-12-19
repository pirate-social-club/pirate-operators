import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { hashJson } from "../packages/community/common.ts";
import { rewardChain } from "../packages/rewards/chain.ts";
import { RewardStore } from "../packages/rewards/store.ts";
import { MemorySqliteD1 } from "./dance-sqlite-fixture.ts";
import { RewardOffers } from "../packages/rewards/offers.ts";
import { web2RewardProfile } from "../packages/rewards/validation.ts";
import { manualRewardsFixture, rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";

const windowMs = 30 * 86_400_000;
const profile = (delayMs: number, sealMarginMs = 60_000) => web2RewardProfile(JSON.stringify({
  ...rewardTestProfile, mode: "quicknet-6343", ticketWallet: "",
  quicknet: {
    numerator: "1", denominator: "2", prizeAtomic: "500", delayMs, sealMarginMs,
    verifierCodeHash: "0x3c6fe6443c7bf40a02dbfa9a57140534799d086df5869fdfd2cfce82beac2bca",
  },
}));

test("a Web2 draw delay must leave time to claim from the singing cutoff", () => {
  for (const delay of [windowMs, windowMs + 1]) {
    assert.throws(() => profile(delay), /reward_quicknet_profile/);
  }
  assert.equal(profile(windowMs - 1).quicknet?.delayMs, windowMs - 1);
});

test("the rounded Quicknet reveal must precede expiry before reserving a sender pair", async () => {
  // Round 34619832 reveals at 1796662860000, one millisecond before the last cutoff's expiry.
  await checkSchedule(profile(windowMs - 2), "34619832", [1794070860000, 1794070859999],
    /reward_draw_outside_claim_window/, 1794070860001);
});

test("Quicknet rejects a one-millisecond seal window between block timestamps", async () => {
  // Round 33755833 reveals at 1794070863000. The only allowed ms would be 1794070860001.
  // Moving the cutoff back one ms admits the aligned timestamp 1794070860000.
  await checkSchedule(profile(2999, 2998), "33755833", [1794070860001],
    /reward_seal_window_unreachable/, 1794070860000);
});

test("the first whole second at the exclusive seal deadline is too late", async () => {
  // The next possible block is at 1794070861000, exactly the deadline.
  await checkSchedule(profile(2999, 2000), "33755833", [1794070860001],
    /reward_seal_window_unreachable/, 1794070859999);
});

async function checkSchedule(
  selected: ReturnType<typeof profile>, drawingId: string, invalidCutoffs: number[],
  reason: RegExp, validCutoff: number,
) {
  const f = await manualRewardsFixture(selected);
  try {
    await f.db.prepare(await readFile(new URL("./fixtures/quicknet-slots.sql", import.meta.url), "utf8")).run();
    const pin = f.store.profile.resultSourceHash;
    let nonceReads = 0;
    const offers = new RewardOffers(f.store, {
      ...f.sources, resultSources: { accepted: [pin], current: pin },
      closure: {
        requires: () => true, admit: async () => assert.fail("invalid schedule reached closure admission"),
        scan: async () => assert.fail(), verify: async () => assert.fail(),
      },
      quicknet: {
        chain: f.chain,
        nextNonce: async () => { nonceReads++; return "7"; },
        admit: async () => assert.fail("invalid schedule reached the opening provider"),
        verifySeal: async () => assert.fail(), verifyRound: async () => assert.fail(),
      },
    }, f.now);
    const inventory = () => f.db.prepare("SELECT * FROM reward_inventory WHERE program_id=?")
      .bind(f.store.program).first();
    const before = await inventory();
    assert.ok(before);
    const terms = {
      offerId: "claim_window_01", songKey: rewardHash(500), drawingId,
      opensAt: 1794070801000, ticketIds: [],
    };
    for (const cutoffAt of invalidCutoffs) {
      await assert.rejects(offers.reserveOpening({ ...terms, cutoffAt }), reason);
      await assert.rejects(offers.attach({ ...terms, cutoffAt, purchaseHash: rewardHash(300) }),
        reason);
    }
    assert.equal(nonceReads, 0);
    assert.equal(await f.db.prepare("SELECT count(*) AS n FROM reward_anchor_slots").first<number>("n"), 0);
    assert.deepEqual(await inventory(), before);
    assert.equal(await f.db.prepare("SELECT count(*) AS n FROM reward_offers").first<number>("n"), 0);
    const plan = await offers.reserveOpening({ ...terms, cutoffAt: validCutoff });
    assert.equal(plan.openingNonce, "7");
    assert.equal(plan.sealNonce, "8");
    assert.equal(nonceReads, 1);
  } finally {
    await f.dispose();
  }
}

for (const boundary of ["verification", "snapshot", "last millisecond"] as const) {
  test("Quicknet close checks the exclusive deadline at " + boundary, async t => {
    // Round 33755832 reveals at 1794070860000 with a 60-second seal margin.
    const beforeMs = 1794070800000;
    t.mock.timers.enable({ apis: ["Date"], now: beforeMs - 1 });
    const memory = new MemorySqliteD1();
    t.after(() => memory.close());
    const sql = memory.sqlite;
    for (const file of ["0001_setup.sql", "0002_first_song.sql", "0011_manual_rewards.sql",
      "0014_reward_closure_snapshots.sql", "0024_reward_claim_expiry.sql"]) {
      sql.exec(await readFile(new URL("../apps/community-wizard/infra/migrations/" + file, import.meta.url), "utf8"));
    }
    const selected = profile(600000);
    const store = new RewardStore(memory.asD1(), selected);
    await store.init();
    const input = {
      offerId: "deadline_01", drawingId: "33755832", songKey: rewardHash(500),
      opensAt: 1794068460000, cutoffAt: 1794070260000, purchaseHash: rewardHash(300),
      ticketIds: [], resultSources: [selected.resultSourceHash],
    };
    sql.prepare(`INSERT INTO reward_offers(program_id,offer_id,drawing_id,song_key,opens_at,cutoff_at,
      purchase_hash,ticket_ids_json,input_hash,purchase_evidence,state) VALUES(?,?,?,?,?,?,?,'[]',?,?,'open')`)
      .run(store.program, input.offerId, input.drawingId, input.songKey, input.opensAt, input.cutoffAt,
        input.purchaseHash, hashJson(input), JSON.stringify({
          mode: selected.mode, resultSources: input.resultSources, closureVersion: 1,
        }));
    sql.exec("UPDATE reward_inventory SET received_atomic='500',reserved_atomic='500'");

    // Advance only the database clock during the real transaction. The Worker
    // still sees one millisecond left, even after the SQL snapshot insert.
    let dbMs = beforeMs - 1;
    sql.function("unixepoch", (_modifier) => dbMs / 1000);
    sql.function("snapshot_clock", () => {
      if (boundary === "snapshot") dbMs = beforeMs;
      return dbMs;
    });
    sql.exec(`CREATE TEMP TRIGGER snapshot_delay AFTER INSERT ON reward_closure_snapshots
      BEGIN SELECT snapshot_clock(); END`);
    const unexpected = async (): Promise<never> => assert.fail("unexpected external operation");
    const offers = new RewardOffers(store, {
      mode: selected.mode, purchase: unexpected, qualifiers: unexpected, winnings: unexpected,
      quicknet: { chain: rewardChain(), nextNonce: unexpected, admit: unexpected,
        verifySeal: unexpected, verifyRound: unexpected },
      closure: {
        requires: () => true,
        scan: async () => ({ entries: [], captured: new Set<string>(), evidence: {
          chainId: 6343, cutoffNumber: "120", cutoffHash: rewardHash(51),
          cutoffTimestampSeconds: "1794070259",
          sources: [{ sourceHash: selected.resultSourceHash, policyEvidenceHash: rewardHash(1) }],
        } }),
        async verify() {
          await Promise.resolve();
          if (boundary === "verification") t.mock.timers.setTime(beforeMs);
        },
      },
    });
    const close = () => offers.close(input.offerId);
    if (boundary === "last millisecond") {
      assert.equal((await close()).state, "closed");
      dbMs = beforeMs;
      t.mock.timers.setTime(beforeMs);
      assert.equal((await close()).state, "closed");
      assert.equal(memory.count("reward_closure_snapshots"), 1);
    } else {
      await assert.rejects(close(), { code: "reward_group_close_late", status: 409 });
      const row = await store.offer(input.offerId);
      assert.equal(row.state, "open");
      assert.equal(row.entries_json, null);
      assert.equal(row.settlement_evidence, null);
      assert.equal(memory.count("reward_closure_snapshots"), 0);
      assert.equal(sql.prepare("SELECT revision FROM reward_programs").get()?.revision, 0);
      assert.equal(sql.prepare("SELECT reserved_atomic FROM reward_inventory").get()?.reserved_atomic, "500");
      await assert.rejects(offers.sealPlan(input.offerId), /reward_seal_not_closed/);
    }
    assert.equal(memory.count("transaction_guards"), 0);
  });
}
