import { createPublicClient, http, numberToHex, type Hex } from "viem";
import { bytes32, hashJson, insist } from "../community/common.ts";
import type { RewardOfferInput, RewardsProfile } from "./contracts.ts";
import type { GroupSource } from "./quicknet.ts";
import { rewardAddress, rewardTime } from "./validation.ts";

export interface SealReceipt {
  transactionHash: string;
  blockNumber: string;
  blockHash: string;
  timestampMs: number;
  nonce: string;
  commitment: string;
}

export type Consumption = Omit<SealReceipt, "commitment"> & { status: string };

export function openingCommitment(profileHash: string, offer: Omit<RewardOfferInput, "purchaseHash">) {
  const { offerId, drawingId, songKey, opensAt, cutoffAt, resultSources } = offer;
  return hashJson(["pirate.group-open/1", profileHash,
    { offerId, drawingId, songKey, opensAt, cutoffAt, resultSources }]);
}

// Lab protocol. The named operator's zero-value opening and immediately
// following nonce identify the only possible seal. No signing or sending.
export function groupAnchors(
  profile: RewardsProfile, fetchFn?: typeof fetch,
): Pick<GroupSource, "admit" | "verifySeal" | "nextNonce" | "verifyMissed"> {
  const url = new URL(profile.rpcUrl);
  insist(profile.mode === "quicknet-6343" && profile.chainId === 6343 &&
    url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
    "reward_anchor_profile", 503);
  const operator = rewardAddress(profile.operatorWallet);
  const profileHash = hashJson(profile);
  const client = createPublicClient({
    cacheTime: 0,
    transport: http(profile.rpcUrl, {
      retryCount: 0, timeout: 10000, ...(fetchFn ? { fetchFn } : {}),
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });
  async function safeHead() {
    insist(await client.getChainId() === 6343, "reward_anchor_chain", 503);
    return client.getBlock({ blockTag: "safe" });
  }
  async function included(hash: Hex, safe: Awaited<ReturnType<typeof safeHead>>) {
    const tx = await client.request({ method: "eth_getTransactionByHash", params: [hash] });
    const receipt = await client.request({ method: "eth_getTransactionReceipt", params: [hash] });
    insist(tx && receipt && tx.chainId === "0x18c7" && tx.hash === hash &&
      receipt.transactionHash === hash && (receipt.status === "0x1" || receipt.status === "0x0") &&
      tx.from.toLowerCase() === operator && receipt.from.toLowerCase() === operator &&
      tx.to?.toLowerCase() === receipt.to?.toLowerCase() &&
      tx.blockNumber && tx.blockNumber === receipt.blockNumber &&
      tx.blockHash === receipt.blockHash && tx.transactionIndex != null &&
      tx.transactionIndex === receipt.transactionIndex,
      "reward_anchor_receipt", 409);
    const number = BigInt(tx.blockNumber);
    insist(number > 0n && number <= safe.number, "reward_anchor_unsafe", 409);
    const block = await client.getBlock({ blockNumber: number });
    const timestampMs = rewardTime(Number(block.timestamp * 1000n));
    const index = Number(receipt.transactionIndex);
    insist(Number.isSafeInteger(index) && index >= 0 &&
      block.number === number && block.hash === bytes32(receipt.blockHash) &&
      block.transactions[index] === hash && block.timestamp <= safe.timestamp &&
      (number !== safe.number || safe.hash === block.hash) &&
      numberToHex(BigInt(tx.nonce)) === tx.nonce,
      "reward_anchor_inclusion", 409);
    return { tx, index, proof: {
      transactionHash: hash, blockNumber: String(number), blockHash: block.hash,
      timestampMs, nonce: String(BigInt(tx.nonce)), status: receipt.status,
    } };
  }
  async function read(hash: Hex, data: Hex, fromMs: number, beforeMs: number) {
    const { tx, proof: { status, ...location } } = await included(hash, await safeHead());
    insist(status === "0x1" && tx.to?.toLowerCase() === operator &&
      tx.value === "0x0" && tx.input === data, "reward_anchor_receipt", 409);
    insist(fromMs <= location.timestampMs && location.timestampMs < beforeMs,
      "reward_anchor_inclusion", 409);
    return { ...location, commitment: data };
  }
  const opening = (offer: RewardOfferInput) =>
    read(bytes32(offer.purchaseHash), openingCommitment(profileHash, offer), 0, offer.opensAt);

  async function countAt(safe: Awaited<ReturnType<typeof safeHead>>) {
    const count = (tag: Hex | "latest" | "pending") => client.request({
      method: "eth_getTransactionCount", params: [operator as Hex, tag],
    });
    const numbered = await count(numberToHex(safe.number));
    const latest = await count("latest");
    const pending = await count("pending");
    const after = await client.getBlock({ blockNumber: safe.number });
    insist(after.number === safe.number && after.hash === bytes32(safe.hash) &&
      numbered === latest && latest === pending && numberToHex(BigInt(numbered)) === numbered,
      "reward_anchor_nonce", 409);
    return String(BigInt(numbered));
  }
  const nextNonce = async () => countAt(await safeHead());
  return {
    nextNonce,
    async verifyMissed(firstHash, secondHash, beforeMs) {
      // Both mined transactions consume a nonce even on revert. Never void a
      // possibly timely seal, including one whose confirmation was lost.
      const safe = await safeHead();
      const a = await included(bytes32(firstHash), safe);
      const b = await included(bytes32(secondHash), safe);
      const first = a.proof, second = b.proof;
      insist(second.timestampMs >= beforeMs && first.timestampMs <= second.timestampMs &&
        (BigInt(first.blockNumber) < BigInt(second.blockNumber) ||
          (first.blockHash === second.blockHash && a.index < b.index)) &&
        BigInt(second.nonce) === BigInt(first.nonce) + 1n, "reward_anchor_disposition", 409);
      for (const proof of [first, second]) {
        const block = await client.getBlock({ blockNumber: BigInt(proof.blockNumber) });
        insist(block.hash === proof.blockHash && String(block.number) === proof.blockNumber &&
          block.timestamp * 1000n === BigInt(proof.timestampMs), "reward_anchor_inclusion", 409);
      }
      const count = await countAt(safe);
      insist(BigInt(count) > BigInt(second.nonce), "reward_anchor_nonce", 409);
      return { first, second, safeNumber: String(safe.number), safeHash: bytes32(safe.hash),
        nextNonce: count };
    },
    async admit(offer, expectedProfile) {
      insist(expectedProfile === profileHash, "reward_anchor_profile", 503);
      const first = await opening(offer);
      insist(BigInt(await nextNonce()) === BigInt(first.nonce) + 1n,
        "reward_anchor_nonce", 409);
      return first;
    },
    async verifySeal(offer, commitment, beforeMs, hash) {
      const first = await opening(offer);
      const seal = await read(bytes32(hash), bytes32(commitment), offer.cutoffAt, beforeMs);
      insist(BigInt(seal.nonce) === BigInt(first.nonce) + 1n &&
        BigInt(seal.blockNumber) > BigInt(first.blockNumber), "reward_anchor_nonce", 409);
      return seal;
    },
  };
}
