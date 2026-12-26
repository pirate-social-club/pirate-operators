// One delivery, when the network answers late, not at all, or in riddles.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { ContractFunctionZeroDataError, BaseError, ContractFunctionRevertedError, zeroAddress, type Address, type Hex } from "viem";
import { Chain, serverWallet, wei } from "../packages/community-coin/chain.ts";
import { networks, rewardsAbi } from "../packages/community-coin/network.ts";

const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address, send = { id: "0x01" as Hex, epoch: 0, n: 0, member: at(10), to: at(11), coins: 5, maxSigned: 5, state: "open" as const };
/** Sending fails with `error`; the payment shows from the look number `shows` on. */
async function delivery(t: TestContext, { error = new Error("Nonce too low. Expected >= 17, got 16"), shows = Infinity, ether = 10n ** 18n, refuses = false, stops = Infinity } = {}) {
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ["setTimeout"] });
  const chain = new Chain(networks.test), seen = { looks: 0, signed: 0, sent: 0, waited: 0 }; let asked = 0;
  (chain as any).read = {
    readContract: async () => [0n, [++seen.looks >= shows ? { to: send.to, amount: wei(5) } : { to: zeroAddress, amount: 0n }]], getBalance: async () => ether, getGasPrice: async () => 1_000_000n,
    simulateContract: async () => { if (refuses) throw new BaseError("no", { cause: new ContractFunctionRevertedError({ abi: rewardsAbi, functionName: "send" }) }); },
  };
  const server = { account: { address: at(1) }, chain: { id: 6343 }, signTypedData: async () => { seen.signed++; return "0x"; }, writeContract: async () => { seen.sent++; throw error; } };
  let end: { error?: any } | null = null; chain.deliver(server as any, at(2), send, async () => { if (++asked >= stops) throw new Error("stopped"); }).then(() => (end = {}), (e) => (end = { error: e }));
  while (!end) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(100); seen.waited += 100; }
  return { ...seen, error: String((end as { error?: any }).error?.message ?? "") };
}
test("only the answer got lost: the payment is found while it is still on its way", async (t) => {
  const d = await delivery(t, { shows: 5 }); assert.deepEqual([d.error, d.sent], ["", 1]); assert.ok(d.waited < 3000);
});
test("a payment that never shows fails with what the network said", async (t) => assert.match((await delivery(t)).error, /Nonce too low/));
test("without money for the fee it says so, whatever the network calls it", async (t) => {
  const error = new Error("The amount of gas provided for the transaction is too low.");
  assert.equal((await delivery(t, { error, ether: 0n })).error, "fee_account_empty"); assert.match((await delivery(t, { error })).error, /too low/);
});
test("a refusal of the contract is final, and nobody waits for it", async (t) => {
  const d = await delivery(t, { refuses: true, ether: 0n }); assert.match(d.error, /^no/); assert.deepEqual([d.sent, d.looks], [0, 2]);
});
test("it asks before it signs and before it sends, and whoever stops does not wait", async (t) => {
  const pick = ({ signed, sent, error, waited }: Awaited<ReturnType<typeof delivery>>) => [signed, sent, error, waited < 300];
  assert.deepEqual(pick(await delivery(t, { stops: 1 })), [0, 0, "stopped", true]); assert.deepEqual(pick(await delivery(t, { stops: 2 })), [1, 0, "stopped", true]);
  // Sent, no answer, and then the stop: it stays open instead of waiting for it.
  assert.deepEqual(pick(await delivery(t, { stops: 3 })), [1, 1, "stopped", true]);
});
test("a stop ends the waiting for a block, for a payment and for the fees", async (t) => {
  for (const what of ["payment", "fees"]) {
    t.mock.timers.reset(); t.mock.timers.enable({ apis: ["setTimeout"] });
    const chain = new Chain(networks.test); let isStopped = false, waited = 0, looks = 0, end = ""; const seen: string[] = [];
    (chain as any).read = { readContract: async () => { looks++; return [0n, [{ to: zeroAddress, amount: 0n }]]; }, simulateContract: async () => ({ result: [wei(1000), 0n] }), waitForTransactionReceipt: () => { seen.push("waits"); return new Promise(() => {}); } };
    const server = { account: { address: at(1) }, chain: { id: 6343 }, signTypedData: async () => "0x", writeContract: async () => { seen.push("sent"); return "0xab"; } } as any, mayPay = async () => { if (isStopped) throw new Error("stopped"); };
    (what === "payment" ? chain.deliver(server, at(2), send, mayPay) : chain.collect(server, { starter: at(3), rewards: at(2) }, mayPay)).then(() => (end = "done"), (e) => (end = e.message));
    while (!end && waited < 40_000) { await new Promise((r) => setImmediate(r)); if (waited === 5000) { assert.deepEqual(seen, ["sent", "waits"]); isStopped = true; } t.mock.timers.tick(100); waited += 100; }
    assert.equal(end, "stopped"); assert.ok(waited <= 5600, `${waited} ms`); assert.equal(looks, what === "payment" ? 1 : 0, "nobody looks after the stop");
  }
});
test("chain, signer and delivery refuse every network but the test network", async () => {
  const account = privateKeyToAccount(`0x${"01".repeat(32)}`), other = { ...networks.test, chainId: 1 };
  for (const net of [networks.main, other]) { assert.throws(() => new Chain(net), /coin_mainnet_refused/); assert.throws(() => serverWallet(net, account), /coin_mainnet_refused/); }
  const chain = new Chain(networks.test); (chain as any).read = new Proxy({}, { get: () => assert.fail("asked the chain") });
  for (const id of [4326, undefined]) { const server = { account, chain: id && { id }, signTypedData: () => assert.fail("signed") } as any; await assert.rejects(chain.deliver(server, at(2), send), /coin_mainnet_refused/); await assert.rejects(chain.collect(server, { starter: at(3), rewards: at(2) }), /coin_mainnet_refused/); }
});
test("more numbers than fit into one request are all looked up in the same block", async () => {
  const chain = new Chain(networks.test), asked: any[] = []; let block = 70n;
  (chain as any).read = { getBlockNumber: async () => block++, readContract: async (q: any) => { asked.push([q.blockNumber, q.args[1].length]); return [wei(9), q.args[1].map((id: Hex) => ({ to: at(11), amount: wei(Number(id)) }))]; } };
  const ids = Array.from({ length: 4500 }, (_, i) => `0x${(i + 1).toString(16)}` as Hex), all = await chain.look(at(2), at(2), ids);
  assert.deepEqual(asked, [[70n, 2000], [70n, 2000], [70n, 500]]); assert.equal(all.there, 9); assert.deepEqual(all.was.map((p) => p!.coins), ids.map(Number));
  asked.length = 0; await chain.look(at(2), at(2), ids.slice(0, 2000)); assert.deepEqual(asked, [[undefined, 2000]], "one request is one moment by itself");
});
test("a computer that does not know the contract yet is no empty purse", async () => {
  // Shortly after a launch. As an empty purse it would cost members their day.
  const chain = new Chain(networks.test); (chain as any).read = { readContract: async () => { throw new BaseError("nothing there", { cause: new ContractFunctionZeroDataError({ functionName: "look" }) }); } };
  await assert.rejects(chain.look(at(2), at(2), ["0x01"]), /nothing there/); await assert.rejects(chain.paid(at(2), "0x01"), /nothing there/);
  assert.deepEqual(await chain.look(at(2), at(2), ["0x01"], 5n), { there: 0, was: [null] }, "an older block may well be from before the launch");
});
test("trading fees are collected when it is worth it, and never after a stop", async () => {
  const chain = new Chain(networks.test), launched = { starter: at(3), rewards: at(2) }; let sent = 0, coins = 1000;
  (chain as any).read = { simulateContract: async () => ({ result: [wei(coins), 0n] }), waitForTransactionReceipt: async () => ({ status: "success" }) };
  const server = { account: { address: at(1) }, chain: { id: 6343 }, writeContract: async () => { sent++; return "0xab"; } } as any;
  await assert.rejects(chain.collect(server, launched, () => { throw new Error("stopped"); }), /stopped/); assert.equal(sent, 0);
  assert.equal(await chain.collect(server, launched), true); assert.equal(sent, 1);
  coins = 999; assert.equal(await chain.collect(server, launched), false); assert.equal(sent, 1);
});
test("a lost answer costs seconds, not half a minute", () => {
  const net = networks.test, account = privateKeyToAccount(`0x${"01".repeat(32)}`);
  for (const c of [new Chain(net).read, serverWallet(net, account)]) { const t = c.transport as any; assert.ok(t.timeout <= 5000 && t.retryCount >= 3); }
  assert.equal(serverWallet(net, account).chain.id, net.chainId);
});
