import { decodeFunctionResult, encodeFunctionData, parseAbi, type Hex } from "viem";
import { batchCall, type Order } from "./community-live-receipt.ts";

type Rpc = (method: "eth_call" | "eth_getBlockByNumber", params: readonly unknown[]) => Promise<unknown>;
export type BatchKey = Pick<Order, "order" | "payer">;

// Multicall3. Its code on Gnosis was compared with the one on Ethereum on
// 2026-12-24 at two providers: 0xd5c15df687b16f2ff992fc8d767b4216323184a2bbc6ee2f9c398c318e770891.
const multicall = "0xca11bde05977b3631167028862be2a173976ca11";
const abi = parseAbi([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) view returns ((bool success, bytes returnData)[])",
  "function getChainId() view returns (uint256)",
  "function getBlockNumber() view returns (uint256)",
]);
const ORDERS_AT_ONCE = 200;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid_batch_bundle");
}
async function header(rpc: Rpc, tag: string) {
  const value = await rpc("eth_getBlockByNumber", [tag, false]);
  check(value && typeof value === "object");
  const { number, hash } = value as Record<string, unknown>;
  check(typeof number === "string" && /^0x[1-9a-f][0-9a-f]{0,12}$/.test(number) && (tag === "safe" || number === tag));
  check(typeof hash === "string" && /^0x(?!0{64}$)[0-9a-f]{64}$/.test(hash));
  return { height: Number(number), hash };
}
/** Whether the contract holds no batch for each order, as of one block. */
async function ask(rpc: Rpc, orders: readonly BatchKey[], tag: string) {
  const own = (functionName: "getChainId" | "getBlockNumber") =>
    ({ target: multicall as Hex, callData: encodeFunctionData({ abi, functionName }) });
  const calls = [own("getChainId"), own("getBlockNumber"), ...orders.map((order) => {
    const { to, data } = batchCall(order);
    return { target: to as Hex, callData: data as Hex };
  })].map((call) => ({ ...call, allowFailure: false }));
  const data = await rpc("eth_call", [{ to: multicall,
    data: encodeFunctionData({ abi, functionName: "aggregate3", args: [calls] }) }, tag]);
  check(typeof data === "string" && /^0x(?:[0-9a-f]{2})+$/.test(data));
  const answers = decodeFunctionResult({ abi, functionName: "aggregate3", data: data as Hex });
  check(answers.length === calls.length && answers.every((one) => one.success));
  const [chain, block, ...batches] = answers.map((one) => one.returnData);
  // The contract itself says where and when it answered.
  check(/^0x[0-9a-f]{64}$/.test(chain!) && BigInt(chain!) === 100n && /^0x[0-9a-f]{64}$/.test(block!));
  check(batches.every((batch) => /^0x[0-9a-f]{384}$/.test(batch)));
  return { height: Number(BigInt(block!)), empty: batches.map((batch) => BigInt(batch) === 0n) };
}

/**
 * Adds the orders that nobody has paid, asked about in few requests however
 * many there are. Both providers must hold no batch at a safe block they agree
 * on, and none at their newest one, where a payment shows first. Any other
 * answer leaves the order out: that means unknown, and never unpaid.
 */
export async function findEmptyBatches(rpcs: readonly [Rpc, Rpc], orders: readonly BatchKey[], found: Set<string>) {
  check(rpcs[0] !== rpcs[1]);
  const heads = await Promise.all(rpcs.map((rpc) => header(rpc, "safe")));
  const height = Math.min(...heads.map((head) => head.height)), tag = "0x" + height.toString(16);
  const [a, b] = await Promise.all(rpcs.map((rpc, i) => heads[i]!.height === height ? heads[i]! : header(rpc, tag)));
  check(a!.hash === b!.hash);
  for (let at = 0; at < orders.length; at += ORDERS_AT_ONCE) {
    const group = orders.slice(at, at + ORDERS_AT_ONCE);
    const views = await Promise.all(rpcs.flatMap((rpc) => [
      ask(rpc, group, tag).then((view) => { check(view.height === height); return view; }),
      ask(rpc, group, "latest").then((view) => { check(view.height >= height); return view; }),
    ]));
    group.forEach(({ order }, i) => { if (views.every((view) => view.empty[i])) found.add(order); });
  }
}
