import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createPublicClient, custom, encodeAbiParameters, encodeEventTopics } from "viem";
import type { ConfirmedTransfer, RewardChain } from "../../packages/rewards/contracts.ts";
import { readPaymentGuard } from "../../packages/rewards/guard-chain.ts";
import {
  mossGuardAbi, MOSS_GUARD_PROXY, MOSS_GUARD_IMPLEMENTATION, MOSS_GUARD_ORCHESTRATOR,
} from "../../packages/rewards/moss-guard.ts";
import { rewardHash } from "../manual-rewards-fixture.ts";

// Same captured code and simulated history as manual-rewards-guard-read.
// The mined event is fixed independently of the reader's requested nonce.
export async function minedPaymentGuard(
  transfer: ConfirmedTransfer, minedNonce: string,
): Promise<RewardChain["guard"]> {
  const code = JSON.parse(await readFile(
    new URL("./moss-6343-guard/runtime.json", import.meta.url), "utf8",
  ));
  const height = BigInt(transfer.blockNumber);
  const nonce = BigInt(minedNonce);
  const event = {
    address: transfer.sender,
    topics: encodeEventTopics({ abi: mossGuardAbi, eventName: "NonceInvalidated" }),
    data: encodeAbiParameters([{ type: "uint256" }], [nonce]),
    blockNumber: "0x" + height.toString(16), blockHash: transfer.blockHash,
    transactionHash: transfer.transactionHash, transactionIndex: "0x0", logIndex: "0x1", removed: false,
  };
  const client = createPublicClient({
    cacheTime: 0,
    transport: custom({
      request: async ({ method, params }) => {
        const args = params as unknown[];
        switch (method) {
          case "eth_getBlockByNumber": {
            const n = args[0] === "safe" ? height : BigInt(args[0] as string);
            return { number: "0x" + n.toString(16), hash: n === height ? transfer.blockHash : rewardHash(Number(n)),
              timestamp: "0x1", transactions: [], gasLimit: "0x1", gasUsed: "0x1", difficulty: "0x0", size: "0x1" };
          }
          case "eth_getCode": {
            const address = String(args[0]).toLowerCase();
            if (address === transfer.sender) return "0xef0100" + MOSS_GUARD_PROXY.slice(2);
            if (address === MOSS_GUARD_PROXY) return code.proxyCode;
            assert.equal(address, MOSS_GUARD_IMPLEMENTATION);
            return code.implementationCode;
          }
          case "eth_call": {
            const call = args[0] as { to: string; data: string };
            if (call.to.toLowerCase() === MOSS_GUARD_ORCHESTRATOR)
              return encodeAbiParameters([{ type: "address" }], [MOSS_GUARD_IMPLEMENTATION]);
            assert.equal(call.to.toLowerCase(), transfer.sender);
            assert.equal(BigInt("0x" + call.data.slice(-64)), nonce >> 64n);
            const consumed = BigInt(args[1] as string) >= height;
            return encodeAbiParameters([{ type: "uint256" }], [nonce + (consumed ? 1n : 0n)]);
          }
          case "eth_getLogs": return [event];
          case "eth_getTransactionReceipt":
            assert.equal(args[0], transfer.transactionHash);
            return { transactionHash: transfer.transactionHash, blockNumber: event.blockNumber,
              blockHash: event.blockHash, transactionIndex: "0x0", status: "0x1", logs: [event] };
          default: assert.fail("Unexpected fixture RPC " + method);
        }
      },
    }, { retryCount: 0 }),
  });
  return (profile, requested, minimum) => readPaymentGuard(client, profile, requested, minimum,
    async (_profile, hash) => hash === transfer.transactionHash ? [transfer] : null);
}
