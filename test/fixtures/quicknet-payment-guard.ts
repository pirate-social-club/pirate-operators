import assert from "node:assert/strict";
import { createPublicClient, custom, encodeAbiParameters, encodeEventTopics, type Hex } from "viem";
import { compile } from "../../harness/compile.ts";
import type { ConfirmedTransfer, RewardChain } from "../../packages/rewards/contracts.ts";
import { payOnceAbi, payOnceId, readPaymentGuard } from "../../packages/rewards/guard-chain.ts";
import { PAY_ONCE } from "../../packages/rewards/pay-once.ts";
import { rewardHash } from "../manual-rewards-fixture.ts";

// The real reader over a simulated chain that holds this source's compiled PayOnce.
// The mined event is fixed independently of the reader's requested ID.
export async function minedPaymentGuard(
  transfer: ConfirmedTransfer, minedNonce: string,
): Promise<RewardChain["guard"]> {
  const { runtime } = compile().PayOnce;
  const height = BigInt(transfer.blockNumber);
  const id = payOnceId(minedNonce);
  const event = {
    address: PAY_ONCE.address,
    topics: encodeEventTopics({ abi: payOnceAbi, eventName: "Paid",
      args: { payer: transfer.sender as Hex, id, recipient: transfer.recipient as Hex } }),
    data: encodeAbiParameters([{ type: "address" }, { type: "uint256" }],
      [transfer.token as Hex, BigInt(transfer.amountAtomic)]),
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
            assert.equal(String(args[0]).toLowerCase(), PAY_ONCE.address);
            return runtime;
          }
          case "eth_call": {
            const call = args[0] as { to: string; data: string };
            assert.equal(call.to.toLowerCase(), PAY_ONCE.address);
            assert.equal("0x" + call.data.slice(-64), id);
            const mined = BigInt(args[1] as string) >= height;
            return encodeAbiParameters([{ type: "uint256" }], [mined ? (height << 8n) | 1n : 0n]);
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
  return (profile, requested, minimum, terms) => readPaymentGuard(client, profile, requested, minimum, terms,
    async (_profile, hash) => hash === transfer.transactionHash ? [transfer] : null);
}
