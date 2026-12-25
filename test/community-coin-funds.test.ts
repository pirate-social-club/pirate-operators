// How a wallet pays: dollars first, then ETH, and what is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEther, type Address } from "viem";
import { Chain, GAS } from "../packages/community-coin/chain.ts";
import { networks } from "../packages/community-coin/network.ts";

/** A pool where an ETH costs $1,500 and every exchange loses 0.3%. */
const PRICE = 1500, FEE_DOLLARS = Number(GAS.launch) * 1e6 / 1e18 * PRICE, me = "0x00000000000000000000000000000000000000aa" as Address;
function wallet(dollars: number, ethWorth: number) {
  const chain = new Chain(networks.test), eth = parseEther(String(ethWorth / PRICE));
  (chain as any).read = {
    readContract: async () => parseEther(String(dollars)), getBalance: async () => eth, getGasPrice: async () => 1_000_000n,
    simulateContract: async ({ args: [path, amount] }: any) => ({ result: [(path.toLowerCase().startsWith(networks.test.weth.toLowerCase()) ? amount * BigInt(PRICE) : amount / BigInt(PRICE)) * 997n / 1000n] }),
  };
  return { eth, ask: (want: number) => chain.funds(me, want, GAS.launch) };
}
const dollars = (x: bigint) => Number(x) / 1e18, near = (a: number, b: number, by = 0.02) => assert.ok(Math.abs(a - b) <= by, `${a} is not ${b}`);

test("an empty wallet needs the amount and the fee, in whole dollars", async () => {
  const f = await wallet(0, 0).ask(50);
  assert.equal(f.pay, null); assert.equal(f.has, 0); assert.equal(f.missing, 51); assert.equal(f.most, 0); near(f.fee, FEE_DOLLARS);
});
test("exactly the amount is not enough, because of the fee", async () => {
  const f = await wallet(50, 0).ask(50);
  assert.equal(f.pay, null); assert.equal(f.missing, 1); assert.equal(f.most, 49);
});
test("dollars alone, ETH alone, or both together", async () => {
  const a = await wallet(51, 0).ask(50); assert.equal(a.missing, 0); assert.equal(dollars(a.pay!.part), 50); assert.equal(a.pay!.own, 0n);
  const b = await wallet(0, 52).ask(50); assert.equal(b.missing, 0); assert.equal(b.pay!.part, 0n); near(dollars(b.pay!.own) * PRICE, 50 * 0.997 * 0.99);
  const c = await wallet(30, 22).ask(50); assert.equal(c.missing, 0); assert.equal(dollars(c.pay!.part), 30); near(dollars(c.pay!.own) * PRICE, 20 * 0.997 * 0.99);
});
test("the fee may come out of both kinds", async () => {
  const f = await wallet(50.5, 0.4).ask(50);
  assert.equal(f.missing, 0); assert.ok(dollars(f.pay!.part) < 50); assert.ok(f.pay!.own > 0n);
});
test("what it asks for is always enough, and it never spends what is not there", async () => {
  for (const want of [1, 19.99, 50, 333.33]) for (const d of [0, 0.004, 0.7, 12.34, 49.99, 50.2, 400]) for (const e of [0, 0.003, 0.3, 9, 60]) {
    const w = wallet(d, e), f = await w.ask(want), at = `$${want} from $${d} and ETH for $${e}`;
    if (f.pay) {
      assert.ok(dollars(f.pay.part) <= Math.min(d, want) + 1e-9, at); assert.ok(f.pay.own <= w.eth, at);
      const left = d - dollars(f.pay.part) + dollars(w.eth - f.pay.own) * PRICE; assert.ok(left >= FEE_DOLLARS, `${at}: ${left} left for the fee`);
      if (f.pay.part) assert.ok(dollars(f.pay.part) >= 0.01, at);
    } else {
      assert.ok(f.missing >= 1, at);
      assert.equal((await wallet(d + f.missing, e).ask(want)).missing, 0, `${at}, after adding $${f.missing}`);
      if (f.most >= 1) assert.equal((await w.ask(f.most)).missing, 0, `${at}, using $${f.most} instead`);
    }
  }
});

test("whatever is in the wallet, it is only enough if the fee can be paid as well", async () => {
  // The fee comes out of one of the two, so what is left of one has to cover it.
  for (const want of [5, 50]) for (const usd of [0, 0.005, 0.2, 0.4, 0.7, 0.8, 3, want, want + 0.5, want + 1]) for (let eth = 0; eth <= want + 2; eth += 0.05) {
    const w = wallet(usd, eth), f = await w.ask(want), fee = FEE_DOLLARS * 1.5 * 0.99;
    if (!f.pay) { assert.ok(f.missing >= 1, `${usd} ${eth}`); continue; }
    const usdLeft = usd - dollars(f.pay.part), ethLeft = eth - dollars(f.pay.own) * PRICE;
    assert.ok(usdLeft >= -1e-9 && ethLeft >= -1e-9, `more than there is: ${usd} ${eth}`);
    assert.ok(usdLeft >= fee || ethLeft >= fee, `$${want} from $${usd} and $${eth.toFixed(2)} in ETH leaves $${usdLeft.toFixed(2)} and $${ethLeft.toFixed(2)}`);
  }
});

test("a coin is found at the launch contract it went through, also behind a newer one", async (t) => {
  const at = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address, none = at(0);
  const chain = new Chain({ ...networks.test, starters: [at(1), at(2)] });
  let missing = 0; const asked: any[] = [], event = { blockNumber: 70n };
  t.mock.timers.enable({ apis: ["setTimeout"] }); let isOver = false; const passing = (async () => { while (!isOver) { await new Promise((r) => setImmediate(r)); t.mock.timers.tick(500); } })();
  (chain as any).read = { getContractEvents: async (q: any) => { asked.push(q); return missing-- > 0 ? [] : [event]; }, getBlock: async ({ blockNumber }: any) => ({ timestamp: blockNumber + 1000n }), readContract: async ({ address, functionName }: any) => (functionName === "coin" ? at(9) : functionName === "started" ? (address === at(2) ? [at(5), "0xabc"] : [none, "0x0"]) : `${functionName} of ${address}`) };
  assert.deepEqual(await chain.launched(me, "0x1"), { starter: at(2), rewards: at(5), attempt: "0xabc", coin: at(9), name: `name of ${at(9)}`, symbol: `symbol of ${at(9)}`, at: 1070 });
  assert.deepEqual([asked[0].address, asked[0].eventName, asked[0].args, asked[0].fromBlock], [at(2), "Started", { rewards: at(5) }, 0n], "the time of this launch, however long ago");
  // The network finds an event only seconds after its block, or not at all.
  missing = 8; assert.equal((await chain.launched(me, "0x1"))!.at, 1070); assert.equal(asked.length, 10);
  missing = Infinity; await assert.rejects(chain.launched(me, "0x1"), /launch_time_missing/); isOver = true; await passing;
  assert.equal(await new Chain({ ...networks.test, starters: [] }).launched(me, "0x1"), null, "no launch contract yet");
});
