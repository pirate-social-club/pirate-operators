import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { keccak256, type Hex } from "viem";

type Rpc = (method: string, params: unknown[], signal: AbortSignal) => Promise<unknown>;
type Call = { id?: unknown; method?: string; params?: unknown[] };
type Reply = { id?: unknown; error?: unknown; result?: unknown };

// Only an upstream acknowledgement of these exact bytes counts. A batched
// response need not be in request order and may contain unrelated hashes.
export function acceptedSends(calls: readonly Call[], response: Reply | Reply[] | string) {
  if (typeof response === "string") {
    try {
      response = JSON.parse(response) as Reply | Reply[];
    } catch {
      return []; // Non-JSON replies must still reach the caller unchanged.
    }
  }
  const replies = Array.isArray(response) ? response : [response];
  const hashes: string[] = [];
  for (const { id, method, params } of calls) {
    if (method !== "eth_sendRawTransaction" || (typeof id !== "number" && typeof id !== "string")) continue;
    const raw = params?.[0];
    if (typeof raw !== "string" || !/^0x(?:[0-9a-f]{2})+$/i.test(raw)) continue;
    const matching = replies.filter((reply) => reply?.id === id);
    if (matching.length !== 1 || matching[0].error != null) continue;
    const hash = keccak256(raw as Hex);
    if (matching[0].result === hash) hashes.push(hash);
  }
  return hashes;
}

type Mine = {
  method?: "anvil_mine" | "evm_mine";
  params?: unknown[];
  signal?: AbortSignal;
};

// Mining as soon as Anvil returns the hash can mine the transaction itself.
// Use one deadline for the batch, the mine and every successor check.
export async function mineAfterInclusion(
  hashes: readonly string[],
  rpc: Rpc,
  { method = "evm_mine", params = [], signal = AbortSignal.timeout(5_000) }: Mine = {},
  requiredSuccess: readonly string[] = hashes,
) {
  const blocks = new Map<bigint, string>();
  for (const hash of new Set(hashes)) {
    assert(/^0x[0-9a-f]{64}$/i.test(hash), "fixture_transaction_hash_invalid");
    for (;;) {
      signal.throwIfAborted();
      const receipt = await rpc("eth_getTransactionReceipt", [hash], signal) as
        { transactionHash: string; status: string; blockNumber: string; blockHash: string } | null;
      if (receipt === null) {
        await delay(20, undefined, { signal });
        continue;
      }
      assert(
        receipt?.transactionHash === hash &&
        (receipt.status === "0x1" || (receipt.status === "0x0" && !requiredSuccess.includes(hash))) &&
        /^0x[0-9a-f]+$/i.test(receipt.blockNumber) &&
        /^0x[0-9a-f]{64}$/i.test(receipt.blockHash),
        "fixture_receipt_invalid",
      );
      const height = BigInt(receipt.blockNumber);
      assert(!blocks.has(height) || blocks.get(height) === receipt.blockHash, "fixture_receipt_invalid");
      blocks.set(height, receipt.blockHash);
      break;
    }
  }
  signal.throwIfAborted();
  await rpc(method, params, signal);
  for (const [height, parent] of blocks) {
    const number = "0x" + (height + 1n).toString(16);
    const child = await rpc("eth_getBlockByNumber", [number, false], signal) as
      { number: string; parentHash: string } | null;
    assert(child?.number === number && child.parentHash === parent, "fixture_successor_missing");
  }
}

// A proxy can discard a real reply or simulate a successful send locally.
// Remember only sends accepted upstream, before any simulated reply loss.
// Tests may mine for time alone or intentionally observe a reverted receipt.
export function pendingSends() {
  const accepted = new Set<string>();
  const pending = new Set<string>();
  return {
    observe(calls: readonly Call[], response: Reply | Reply[] | string) {
      for (const hash of acceptedSends(calls, response)) {
        accepted.add(hash);
        pending.add(hash);
      }
    },
    async mine(rpc: Rpc, options: Mine, expected: readonly string[] = []) {
      // A known positive operation must have reached Anvil, even if a
      // previous mine drained it. A simulated success has no receipt to await.
      for (const hash of expected) assert(accepted.has(hash), "fixture_send_not_accepted");
      const hashes = [...pending, ...expected];
      await mineAfterInclusion(hashes, rpc, options, expected);
      for (const hash of hashes) pending.delete(hash);
    },
  };
}
