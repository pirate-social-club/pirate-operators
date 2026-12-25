// One delivery, when the network answers late, not at all, or in riddles.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { BaseError, ContractFunctionRevertedError, zeroAddress, type Address, type Hex } from "viem";
import { Chain, serverWallet, wei } from "../packages/community-coin/chain.ts";
import { networks, rewardsAbi } from "../packages/community-coin/network.ts";

const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address, send = { id: "0x01" as Hex, n: 0, member: "a", to: at(11), coins: 5, state: "open" as const };
/** Sending fails with `error`; the payment shows from the look number `shows` on. */
async function delivery(t: TestContext, { error = new Error("Nonce too low. Expected >= 17, got 16"), shows = Infinity, ether = 10n ** 18n, refuses = false } = {}) {
  t.mock.timers.reset(); t.mock.timers.enable({ apis: ["setTimeout"] });
  const chain = new Chain(networks.test), seen = { looks: 0, sent: 0, waited: 0 };
  (chain as any).read = {
    readContract: async () => (++seen.looks >= shows ? [send.to, wei(5)] : [zeroAddress, 0n]), getBalance: async () => ether, getGasPrice: async () => 1_000_000n,
    simulateContract: async () => { if (refuses) throw new BaseError("no", { cause: new ContractFunctionRevertedError({ abi: rewardsAbi, functionName: "send" }) }); },
  };
  const server = { account: { address: at(1) }, signTypedData: async () => "0x", writeContract: async () => { seen.sent++; throw error; } };
  let end: { error?: any } | null = null; chain.deliver(server as any, at(2), send).then(() => (end = {}), (e) => (end = { error: e }));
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
test("a lost answer costs seconds, not half a minute", () => {
  const net = networks.test, account = privateKeyToAccount(`0x${"01".repeat(32)}`);
  for (const c of [new Chain(net).read, serverWallet(net, account)]) { const t = c.transport as any; assert.ok(t.timeout <= 5000 && t.retryCount >= 3); }
  assert.equal(serverWallet(net, account).chain.id, net.chainId);
});
