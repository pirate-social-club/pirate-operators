import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeAbiParameters, encodeEventTopics, erc20Abi } from "viem";
import type { ConfirmedTransfer } from "../packages/rewards/contracts.ts";
import { rewardChain } from "../packages/rewards/chain.ts";
import { RewardPayments } from "../packages/rewards/payments.ts";
import { RewardTreasury } from "../packages/rewards/treasury.ts";
import { manualRewardsFixture, rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";

const hex = (n: number | bigint) => `0x${n.toString(16)}` as const;

/** Serves the token's transfers to the real chain reader, and nothing else. */
function serve(transfers: () => ConfirmedTransfer[], safe: () => string) {
  const original = globalThis.fetch;
  const log = (t: ConfirmedTransfer) => ({
    address: t.token, blockHash: t.blockHash, blockNumber: hex(BigInt(t.blockNumber)),
    transactionHash: t.transactionHash, transactionIndex: "0x0", logIndex: hex(t.logIndex), removed: false,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer",
      args: { from: t.sender as `0x${string}`, to: t.recipient as `0x${string}` } }),
    data: encodeAbiParameters([{ type: "uint256" }], [BigInt(t.amountAtomic)]),
  });
  globalThis.fetch = async (input, init) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== rewardTestProfile.rpcUrl)
      return original(input, init);
    const rpc = JSON.parse(String(init?.body));
    const answer = (): unknown => {
      switch (rpc.method) {
        case "eth_chainId": return "0x18c7";
        case "eth_call": return encodeAbiParameters([{ type: "uint8" }], [rewardTestProfile.decimals]);
        case "eth_getBlockByNumber":
          return { number: hex(BigInt(rpc.params[0] === "safe" ? safe() : rpc.params[0])),
            hash: rewardHash(999), timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x1",
            size: "0x1", difficulty: "0x0", totalDifficulty: "0x0", baseFeePerGas: "0x1" };
        case "eth_getLogs": {
          const { fromBlock, toBlock } = rpc.params[0];
          return transfers().filter((t) => t.sender === rewardTestProfile.payoutWallet &&
            BigInt(t.blockNumber) >= BigInt(fromBlock) && BigInt(t.blockNumber) <= BigInt(toBlock)).map(log);
        }
        case "eth_getTransactionReceipt": {
          const own = transfers().filter((t) => t.transactionHash === rpc.params[0]);
          return { transactionHash: rpc.params[0], transactionIndex: "0x0", from: own[0]!.sender,
            to: own[0]!.token, blockNumber: hex(BigInt(own[0]!.blockNumber)), blockHash: own[0]!.blockHash,
            cumulativeGasUsed: "0x1", gasUsed: "0x1", effectiveGasPrice: "0x1", contractAddress: null,
            logs: own.map(log), logsBloom: `0x${"00".repeat(256)}`, status: "0x1", type: "0x2" };
        }
        default: throw Error(`unexpected RPC ${rpc.method}`);
      }
    };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result: answer() });
  };
  return () => { globalThis.fetch = original; };
}

for (const paid of [50, 51]) {
  test(`${paid} payouts behind a deposit recorded late: the owner can go on paying`, async () => {
    const f = await manualRewardsFixture();
    const restore = serve(() => [...f.transfers.values()], () => position);
    let position = "1000";
    const move = (block: number) => f.setPosition(position = String(block));
    try {
      const payments = new RewardPayments(f.store, { ...f.chain, outgoing: rewardChain().outgoing }, f.now);
      const deposit = async (n: number, block: number) => {
        const hash = rewardHash(n);
        f.transfers.set(hash, { ...f.receipt(hash, rewardTestProfile.payoutWallet, "9000000"),
          blockNumber: String(block), sender: `0x${"77".repeat(20)}` });
        await payments.fund(`funding_late_${n}`, hash, 2, { kind: "prefunding",
          sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" });
      };
      await f.settle("offer_late_01", "41");
      await f.db.batch(Array.from({ length: paid + 1 }, (_, i) => [
        f.db.prepare("INSERT INTO community_accounts(account_id,author_id,created_at) VALUES(?,?,1)")
          .bind(`winner_${i + 100}`, rewardHash(3000 + i)),
        f.db.prepare(`INSERT INTO reward_credits(credit_id,program_id,offer_id,account_id,wallet,amount_atomic,paid_atomic,claim_state)
          VALUES(?,?,'offer_late_01',?,?,'100000','0','accepted')`)
          .bind(`credit_late_${i + 100}`, f.store.program, `winner_${i + 100}`,
            `0x${(i + 0x1000).toString(16).padStart(40, "0")}`),
      ]).flat());
      await deposit(400, 900);
      const pay = async (i: number) => {
        const block = 2001 + i * 100, hash = rewardHash(7000 + i);
        const payment = await payments.prepare(`payment_late_${i + 100}`, `winner_${i + 100}`);
        await payments.dispatch(payment.paymentId, "pay", `attempt_late_${i + 100}`);
        const row = { ...f.receipt(hash, payment.recipient, payment.amountAtomic), blockNumber: String(block) };
        Object.assign(f.guard(payment, hash, [row]), { blockNumber: String(block) });
        move(block + 10);
        await payments.attach(payment.paymentId, hash, `attempt_late_${i + 100}`);
        assert.equal((await payments.reconcile(payment.paymentId)).state, "confirmed");
      };
      // One payout goes the whole way. The others are written as it left them.
      await pay(0);
      await f.db.batch(Array.from({ length: paid - 1 }, (_, i) => i + 1).flatMap((i) => {
        const id = `payment_late_${i + 100}`, hash = rewardHash(7000 + i);
        const row = { ...f.receipt(hash, `0x${(i + 0x1000).toString(16).padStart(40, "0")}`, "100000"),
          blockNumber: String(2001 + i * 100) };
        f.transfers.set(hash, row);
        return [
          f.db.prepare(`INSERT INTO reward_payments SELECT ?,program_id,?,sender,?,amount_atomic,state,?,transfer_log_index,
            ?,minimum_block,prepared_at,dispatch_at,?,guard_log_index,latest_attempt_id
            FROM reward_payments WHERE payment_id='payment_late_100'`)
            .bind(id, `winner_${i + 100}`, row.recipient, hash, JSON.stringify(row), id),
          f.db.prepare("UPDATE reward_credits SET payment_id=?,paid_atomic='100000' WHERE credit_id=?")
            .bind(id, `credit_late_${i + 100}`),
        ];
      }));
      await f.db.prepare("UPDATE reward_inventory SET paid_atomic=?").bind(String(paid * 100000)).run();
      const treasury = new RewardTreasury(f.store, { ...f.chain, outgoing: rewardChain().outgoing });
      // The clock audits every minute, so each of these readings held one payout.
      for (let i = 1; i < paid; i++) {
        move(2011 + i * 100);
        assert.equal((await treasury.audit()).complete, true);
      }
      const books = () => f.db.prepare(
        "SELECT received_atomic,reserved_atomic,paid_atomic,cost_atomic FROM reward_inventory").first();
      const seen = () => f.db.prepare("SELECT COUNT(*) AS n FROM reward_outgoing").first<number>("n");
      assert.equal(await seen(), paid);

      // The second deposit arrived before all of them. The audit starts over from it.
      await deposit(401, 2000);
      const before = await books();
      let parts = 1;
      while (!(await treasury.audit()).complete) parts++;
      assert.equal(parts, paid > 50 ? 2 : 1);
      assert.deepEqual(await books(), before);
      assert.equal(await seen(), paid);
      await pay(paid);
      assert.equal(await f.db.prepare("SELECT paid_atomic FROM reward_inventory").first<string>("paid_atomic"),
        String((paid + 1) * 100000));
    } finally {
      restore();
      await f.dispose();
    }
  });
}

test("a reading with more than 100 transfers in a few payouts is split as well", async () => {
  const f = await manualRewardsFixture();
  try {
    const deposit = rewardHash(400);
    f.transfers.set(deposit, { ...f.receipt(deposit, rewardTestProfile.payoutWallet, "9000000"),
      blockNumber: "100", sender: `0x${"77".repeat(20)}` });
    await f.payments.fund("funding_events", deposit, 2, { kind: "prefunding",
      sourceUsdcAtomic: "0", sourceTransactionHash: null, feeUsdcAtomic: "0" });
    f.setPosition("300");
    const rows = Array.from({ length: 101 }, (_, i) => ({
      ...f.receipt(rewardHash(i < 60 ? 501 : 502), f.principals[0]!.wallet, "1"),
      blockNumber: i < 60 ? "110" : "290", logIndex: i,
    }));
    const treasury = new RewardTreasury(f.store, { ...f.chain, outgoing: async (_p, from, to) =>
      rows.filter((row) => +row.blockNumber >= +from && +row.blockNumber <= +to) });
    assert.equal((await treasury.audit()).complete, false);
    assert.equal((await treasury.audit()).complete, true);
    assert.equal(await f.db.prepare("SELECT COUNT(*) AS n FROM reward_outgoing").first<number>("n"), 101);

    // A single block cannot be split. It is refused, and its place is not passed.
    const crowded = new RewardTreasury(f.store, { ...f.chain, outgoing: async (_p, from, to) =>
      +from <= 350 && +to >= 350 ? Array.from({ length: 101 }, (_, i) =>
        ({ ...rows[0]!, blockNumber: "350", logIndex: i })) : [] });
    f.setPosition("400");
    let last;
    for (let i = 0; i < 20 && !last; i++) last = await crowded.audit().then(() => undefined, (error) => error);
    assert.match(String(last), /reward_audit_event_limit/);
    assert.equal(await f.db.prepare("SELECT audit_cursor FROM reward_inventory").first<string>("audit_cursor"), "350");
  } finally {
    await f.dispose();
  }
});
