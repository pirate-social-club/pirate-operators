// What the owner is really asked to approve, taken apart again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, encodeFunctionData, erc20Abi, parseAbi, parseEther, type Address, type Hex } from "viem";
import { Chain } from "../packages/community-coin/chain.ts";
import { networks, rewardsAbi, starterAbi } from "../packages/community-coin/network.ts";

const router = parseAbi(["struct Out { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountOut; uint256 amountInMaximum; uint160 sqrtPriceLimitX96; }", "function exactOutputSingle(Out) payable returns (uint256)", "function unwrapWETH9(uint256,address) payable", "function multicall(bytes[]) payable returns (bytes[])"]);
const me = "0x00000000000000000000000000000000000000AA" as Address, S = "0x0000000000000000000000000000000000000051" as Address, R = "0x0000000000000000000000000000000000000052" as Address, PRICE = 1500n;
function chain(dollars: string, ether: string, owner = me) {
  const net = { ...networks.main, starters: [S] }, c = new Chain(net), asked: any[] = [];
  (c as any).read = {
    getBalance: async () => parseEther(ether), getGasPrice: async () => 1_000_000n,
    readContract: async ({ functionName }: any) => (functionName === "owner" ? owner : parseEther(dollars)),
    simulateContract: async (q: any) => { asked.push(q); if (q.functionName === "start") return { result: [R, R, 49_000_000n * 10n ** 18n] }; if (q.functionName === "add") return { result: 1_000_003n * 10n ** 18n }; const [path, amount] = q.args; return { result: [(path.toLowerCase().startsWith(net.weth.toLowerCase()) ? amount * PRICE : amount / PRICE) * 997n / 1000n] }; },
  };
  return { c, net, asked };
}
function check(net: any, calls: any[], dollars: number, has: { usdm: bigint; eth: bigint }) {
  const last = calls.findIndex((x) => x.to === S); let bought = 0n, most = 0n;
  if (last === 2) {
    const a = decodeFunctionData({ abi: erc20Abi, data: calls[0].data }) as any; assert.deepEqual([calls[0].to, a.functionName, a.args[0]], [net.usdm, "approve", net.router]); most = a.args[1];
    const m = decodeFunctionData({ abi: router, data: calls[1].data }) as any; assert.equal(calls[1].to, net.router); assert.equal(calls[1].value, "0"); assert.equal(m.args[0].length, 2);
    const o = decodeFunctionData({ abi: router, data: m.args[0][0] }) as any, u = decodeFunctionData({ abi: router, data: m.args[0][1] }) as any;
    assert.deepEqual([o.args[0].tokenIn, o.args[0].tokenOut, o.args[0].fee, o.args[0].amountInMaximum], [net.usdm, net.weth, 3000, most]);
    assert.deepEqual([u.functionName, u.args[1]], ["unwrapWETH9", me]); bought = o.args[0].amountOut; assert.equal(u.args[0], bought);
  } else assert.equal(last, 0);
  const own = BigInt(calls[last].value) - bought; assert.ok(own >= 0n && own <= has.eth && most <= has.usdm && most <= parseEther(String(dollars)));
  // Altogether never worth more than what the owner said, at the price shown.
  assert.ok(Number(most) + Number(own) * Number(PRICE) <= dollars * 1e18, "more than the owner said"); return decodeFunctionData({ abi: starterAbi, data: calls[last].data }) as any;
}
test("the launch calls spend what was said, in the owner's own wallet", async () => {
  for (const [d, e] of [["60", "0"], ["0", "0.05"], ["30", "0.02"], ["50.6", "0.0003"]]) {
    const { c, net, asked } = chain(d!, e!), attempt = `0x${"ab".repeat(32)}` as Hex, community = `0x${"cd".repeat(32)}` as Hex;
    const { calls, coins } = await c.launch({ community, attempt, owner: me, name: "Harbor", symbol: "HARBOR", signer: R, dollars: 50 });
    const s = check(net, calls, 50, { usdm: parseEther(d!), eth: parseEther(e!) }); assert.equal(coins, 49_000_000); assert.equal(calls.length, calls.findIndex((x) => x.to === S) + 1);
    assert.deepEqual(s.args[0], { owner: me, community, attempt, name: "Harbor", symbol: "HARBOR", signer: R });
    assert.equal(asked.at(-1).account, me); assert.equal(String(asked.at(-1).value), calls.at(-1)!.value);
  }
});
test("a launch keeps to the contract of the first attempt whose contract is still listed", async () => {
  const { c, net } = chain("60", "0"), old = "0x0000000000000000000000000000000000000053" as Address, ask = { community: `0x${"cd".repeat(32)}` as Hex, attempt: `0x${"ab".repeat(32)}` as Hex, owner: me, name: "Harbor", symbol: "HARBOR", signer: R, dollars: 50 };
  (net as any).starters = [S, old]; const through = async (...starters: Address[]) => { const l = await c.launch({ ...ask, starters }); assert.equal(l.calls.at(-1)!.to, l.starter); return l.starter; };
  assert.equal(await through(), S); assert.equal(await through(old), old); assert.equal(await through(R), S, "it would be paid and never found"); assert.equal(await through(R, old, S), old);
});
test("adding more keeps to a lowest amount and raises the ceiling only for the owner", async () => {
  for (const isOwner of [true, false]) {
    const { c, net } = chain("60", "0", isOwner ? me : S), { calls } = await c.addMore(me, { starter: S, rewards: R }, 50), a = check(net, calls, 50, { usdm: parseEther("60"), eth: 0n });
    assert.deepEqual(a.args, [R, 1_000_003n * 10n ** 18n * 97n / 100n]); assert.equal(calls.length, isOwner ? 4 : 3);
    if (isOwner) assert.equal(calls[3]!.data, encodeFunctionData({ abi: rewardsAbi, functionName: "raiseDailyCeiling", args: [1_000_003n * 10n ** 18n / 20n] }));
  }
});
