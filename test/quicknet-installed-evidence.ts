import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { PublicClient } from "viem";
import { hashText } from "../packages/community/common.ts";
import type { RewardChain, RewardsProfile } from "../packages/rewards/contracts.ts";

// Offline receipts bracket a real public verifier response. No signer or RPC transport.
export async function installedEvidence(profile: RewardsProfile, chain: RewardChain, cutoffAt = 1797603477000) {
  const vector = JSON.parse(await readFile(
    new URL("./fixtures/quicknet-6343-37893625.json", import.meta.url), "utf8"));
  const opensAt = cutoffAt - 300000;
  const opening = hashText("opening"), seal = hashText("seal"), deposit = hashText("deposit");
  const operator = profile.operatorWallet;
  const state = {
    now: opensAt - 60000, counts: 0, next: 7, opening: "", seal: "",
    reveals: 0, fork: false, wrongChain: false, adjacent: false,
  };
  function block(n: number) {
    return {
      number: BigInt(n),
      timestamp: BigInt(n === 90 ? opensAt / 1000 - 60 :
        cutoffAt / 1000 + n - 121 - Number(n === 121 && state.adjacent)),
      hash: hashText("block-" + n + (state.fork && n === 120 ? "-fork" : "")),
    };
  }
  const client = {
    getChainId: async () => state.wrongChain ? 1 : 6343,
    getBlock: async ({ blockNumber }: { blockNumber?: bigint }) =>
      block(Number(blockNumber ?? 123n)),
  } as unknown as PublicClient;
  const hex = (n: number) => "0x" + n.toString(16);
  const request: typeof fetch = async (url, init) => {
    if (!init?.body) {
      assert.equal(String(url), "https://api.drand.sh/52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971/public/34933571");
      state.reveals++;
      return Response.json({ round: 34933571, signature: vector.signature.slice(2) });
    }
    const { id, method, params } = JSON.parse(String(init.body));
    const first = params?.[0] === opening;
    const height = first ? 90 : 122;
    const common = {
      from: operator, to: operator, transactionIndex: "0x0",
      blockNumber: hex(height), blockHash: block(height).hash,
    };
    let result;
    switch (method) {
      case "eth_chainId": result = "0x18c7"; break;
      case "eth_getTransactionCount":
        state.counts++;
        result = hex(state.next);
        break;
      case "eth_getBlockByNumber": {
        const n = params[0] === "safe"
          ? state.now < opensAt ? 90 : state.now >= 1797604081000 ? 37893625 : 123
          : Number(params[0]);
        result = n === 37893625 ? { ...vector.block, transactions: [] } : {
          hash: block(n).hash, number: hex(n), timestamp: hex(Number(block(n).timestamp)),
          transactions: n === 90 ? [opening] : n === 122 ? [seal] : [],
        };
        break;
      }
      case "eth_getTransactionByHash":
        result = { ...common, chainId: "0x18c7", hash: first ? opening : seal, value: "0x0",
          nonce: first ? "0x7" : "0x8", input: first ? state.opening : state.seal };
        break;
      case "eth_getTransactionReceipt":
        result = { ...common, transactionHash: first ? opening : seal, status: "0x1" };
        break;
      case "eth_getCode": result = vector.code; break;
      case "eth_call":
        assert.equal(params[0].data, vector.positive.data);
        assert.equal(params[1], "0x24235f9");
        result = vector.positive.raw;
        break;
      default: assert.fail("unexpected method " + method);
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  const pool: RewardChain = {
    ...chain,
    incoming: async () => ({
      chainId: 6343, transactionHash: deposit, logIndex: 2, blockNumber: "90",
      blockHash: block(90).hash, sender: operator, recipient: profile.payoutWallet,
      amountAtomic: "500", token: profile.token,
    }),
    confirmedPosition: async () => "90",
    balanceAt: async (_p, owner, n) => {
      assert.equal(owner, profile.payoutWallet);
      assert.equal(n, "90");
      return "500";
    },
  };
  return { state, request, pool, client, opening, seal, deposit, opensAt, cutoffAt };
}
