import assert from "node:assert/strict";
import { test } from "node:test";
import { backing, reserveChange } from "../packages/rewards/group-reserve.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { manualRewardsFixture, rewardHash } from "./manual-rewards-fixture.ts";

for (const advancing of [false, true]) {
test(advancing
  ? "late funding during the next audit page forces a rescan"
  : "late funding rewinds a completed audit without substituting the balance at 89", async () => {
  const f = await manualRewardsFixture({ mode: "quicknet-6343", ticketWallet: "" });
  try {
    const profile = f.store.profile;
    f.setPosition("110");
    const fund = async (n: number) => {
      const hash = rewardHash(n);
      f.transfers.set(hash, {
        ...f.receipt(hash, profile.payoutWallet, "500"),
        blockNumber: String(n), sender: profile.operatorWallet,
      });
      await f.payments.fund("funding_" + n, hash, 2, {
        kind: "prefunding", sourceUsdcAtomic: "0", feeUsdcAtomic: "0",
        sourceTransactionHash: null,
      });
    };
    await fund(100);
    const outgoing = rewardHash(95);
    f.transfers.set(outgoing, {
      ...f.receipt(outgoing, f.principals[0].wallet, "1500"), blockNumber: "95",
    });
    let rewind = false;
    const reads: string[] = [];
    const chain = {
      ...f.chain,
      confirmedPosition: async () => {
        // Both the empty-page and advancing-page paths have read the old cursor.
        if (rewind) {
          rewind = false;
          await fund(90);
          if (advancing) f.setPosition("111");
        }
        return f.chain.confirmedPosition(profile);
      },
      balanceAt: async (_p: typeof profile, _owner: string, block: string) => {
        reads.push(block);
        return block === "89" ? "1000" : "500";
      },
    };
    const reserve = async () => {
      const checked = await backing(f.store, chain);
      await f.store.atomic(async () => ({
        value: null, statements: [await reserveChange(f.store, 500n, checked)],
      }));
    };
    await reserve();
    rewind = true;
    await assert.rejects(reserve(), /reward_unmatched_outgoing/);
    assert.deepEqual(reads, ["110"]);
    const treasury = new RewardTreasury(f.store, chain);
    assert.equal((await treasury.unmatched())[0].transaction_hash, outgoing);
    assert.equal(await f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic"), "500");
    f.setPosition("109");
    await assert.rejects(backing(f.store, f.chain), /reward_audit_head_regressed/);
  } finally {
    await f.dispose();
  }
});
}

test("a first receipt at 100 cannot back a hold at 99 or hide the outflow at 100", async () => {
  const f = await manualRewardsFixture({ mode: "quicknet-6343", ticketWallet: "" });
  try {
    const p = f.store.profile;
    const deposit = rewardHash(201), outgoing = rewardHash(202);
    f.transfers.set(deposit, {
      ...f.receipt(deposit, p.payoutWallet, "500"), sender: p.operatorWallet, blockNumber: "100",
    });
    f.transfers.set(outgoing, {
      ...f.receipt(outgoing, f.principals[0].wallet, "1000"), blockNumber: "100",
    });
    await f.payments.fund("funding_201", deposit, 2, {
      kind: "prefunding", sourceUsdcAtomic: "0", feeUsdcAtomic: "0", sourceTransactionHash: null,
    });
    const reads: string[] = [];
    const chain = {
      ...f.chain,
      balanceAt: async (_p: typeof p, _wallet: string, block: string) => {
        reads.push(block);
        return block === "99" ? "500" : "0";
      },
    };
    const hold = async () => {
      const checked = await backing(f.store, chain);
      await f.store.atomic(async () => ({
        value: null, statements: [await reserveChange(f.store, 500n, checked)],
      }));
    };
    f.setPosition("99");
    await assert.rejects(hold(), /reward_audit_head_regressed/);
    f.setPosition("100");
    await assert.rejects(hold(), /reward_unmatched_outgoing/);
    assert.deepEqual(reads, []);
    assert.equal((await new RewardTreasury(f.store, chain).unmatched())[0].transaction_hash, outgoing);
    assert.equal(await f.db.prepare("SELECT reserved_atomic FROM reward_inventory")
      .first<string>("reserved_atomic"), "0");
  } finally {
    await f.dispose();
  }
});

test("newer funding beyond the cursor and a rewind preserve both audit bounds", async () => {
  const f = await manualRewardsFixture({ mode: "quicknet-6343", ticketWallet: "" });
  try {
    const p = f.store.profile;
    const fund = async (n: number) => {
      const hash = rewardHash(n);
      f.transfers.set(hash, {
        ...f.receipt(hash, p.payoutWallet, "500"), sender: p.operatorWallet, blockNumber: String(n),
      });
      await f.payments.fund("funding_" + n, hash, 2, {
        kind: "prefunding", sourceUsdcAtomic: "0", feeUsdcAtomic: "0", sourceTransactionHash: null,
      });
    };
    const chain = { ...f.chain, balanceAt: async () => "1500" };
    await fund(90);
    await backing(f.store, chain);
    f.setPosition("120");
    await fund(120);
    await fund(95);
    f.setPosition("110");
    await assert.rejects(backing(f.store, chain), /reward_audit_head_regressed/);
    f.setPosition("130");
    const checked = await backing(f.store, chain);
    assert.equal(checked.cursor, "131");
    assert.deepEqual(await backing(f.store, chain), checked);
    await fund(91);
    f.setPosition("125");
    await assert.rejects(backing(f.store, chain), /reward_audit_head_regressed/);
    f.setPosition("130");
    assert.equal((await backing(f.store, chain)).received, "2000");
  } finally {
    await f.dispose();
  }
});
