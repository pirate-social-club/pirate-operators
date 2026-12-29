import { createPublicClient, http, numberToHex, type Hex } from "viem";
import { agreesWithReceipt, isBlockHash } from "../community/canonical-transaction.ts";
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

/** The one account whose consecutive nonces anchor this installation's draws. */
export function anchorWallet(profile: RewardsProfile): string {
  return rewardAddress(profile.drawingWallet ?? profile.operatorWallet);
}

/** Data for a seal nonce when no seal exists. Its own domain, so it can never
 * equal a seal commitment for any roster. */
export function missedMarker(profileHash: string, offerId: string, commitment: string) {
  return hashJson(["pirate.group-missed-marker/1", profileHash, offerId, commitment]);
}

export const isSealWord = (value?: string): value is string =>
  typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);

const hexBytes = (value: unknown): value is string =>
  typeof value === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(value);
const hexQuantity = (value: unknown): value is string =>
  typeof value === "string" && /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value);
const hexAddress = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);

export interface AnchorSight {
  /** foreign: the nonce is consumed on the safe chain, but not by this hash. */
  state: "absent" | "unsafe" | "safe" | "foreign";
  safeMs: number;
  proof?: Consumption;
  /** The data of a zero-value self-call, the only call that can be an anchor. */
  anchor?: string;
}

export interface SealWindow {
  cutoffAt: number;
  beforeMs: number;
  /** The one valid seal when the local roster is closed; undefined otherwise so
   * a timely 32-byte self-call on chain is never discarded after a copy return. */
  seal?: string | null;
}

/** Reads used only by the managed sender. groupAnchors supplies them. */
export interface ManagedAnchorReader {
  /** Without a hash this only reports whether the nonce is consumed. */
  sight(nonce: string, hash?: string): Promise<AnchorSight>;
  /** The safe transaction that spent this nonce, whoever sent it. Needs an RPC
   * that keeps recent account history. Null while the nonce is unspent. */
  spender(nonce: string): Promise<string | null>;
  /** Proves the transaction at the seal nonce can never verify as this draw's
   * seal, by the same rules verifySeal applies. Otherwise it refuses. */
  verifyReleased(first: string, second: string, window: SealWindow):
    ReturnType<NonNullable<GroupSource["verifyMissed"]>>;
}

// Lab protocol. The named sender's zero-value opening and immediately
// following nonce identify the only possible seal. No signing or sending.
export function groupAnchors(
  profile: RewardsProfile, fetchFn?: typeof fetch,
): Pick<GroupSource, "admit" | "verifySeal" | "nextNonce" | "verifyMissed"> & ManagedAnchorReader {
  const url = new URL(profile.rpcUrl);
  insist(profile.mode === "quicknet-6343" && profile.chainId === 6343 &&
    url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
    "reward_anchor_profile", 503);
  const operator = anchorWallet(profile);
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
    const safe = await client.getBlock({ blockTag: "safe" });
    insist(isBlockHash(safe.hash), "reward_anchor_unsafe", 503);
    return safe;
  }
  async function included(hash: Hex, safe: Awaited<ReturnType<typeof safeHead>>) {
    const tx = await client.request({ method: "eth_getTransactionByHash", params: [hash] });
    const receipt = await client.request({ method: "eth_getTransactionReceipt", params: [hash] });
    insist(tx && receipt && tx.chainId === "0x18c7" && tx.hash === hash &&
      receipt.transactionHash === hash && (receipt.status === "0x1" || receipt.status === "0x0") &&
      hexAddress(tx.from) && hexAddress(receipt.from) &&
      tx.from.toLowerCase() === operator && receipt.from.toLowerCase() === operator &&
      ((tx.to === null && receipt.to === null && hexAddress(receipt.contractAddress)) ||
        (hexAddress(tx.to) && hexAddress(receipt.to) && tx.to.toLowerCase() === receipt.to.toLowerCase())) &&
      hexQuantity(tx.value) && hexBytes(tx.input) && hexQuantity(tx.nonce) &&
      hexQuantity(tx.blockNumber) && hexQuantity(receipt.blockNumber) &&
      tx.blockNumber === receipt.blockNumber &&
      isBlockHash(tx.blockHash) && isBlockHash(receipt.blockHash) &&
      tx.blockHash === receipt.blockHash &&
      hexQuantity(tx.transactionIndex) && hexQuantity(receipt.transactionIndex) &&
      tx.transactionIndex === receipt.transactionIndex &&
      agreesWithReceipt(tx, receipt),
      "reward_anchor_receipt", 409);
    const number = BigInt(receipt.blockNumber);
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
    const anchor = tx.to?.toLowerCase() === operator && tx.value === "0x0" ? tx.input.toLowerCase() : undefined;
    return { tx, index, anchor, proof: {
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
  // Both mined transactions consume a nonce even on revert. Never void a
  // possibly timely seal, including one whose confirmation was lost.
  async function consumedPair(firstHash: string, secondHash: string, released: (second: Consumption, anchor?: string) => boolean) {
    const safe = await safeHead();
    const a = await included(bytes32(firstHash), safe);
    const b = await included(bytes32(secondHash), safe);
    const first = a.proof, second = b.proof;
    insist(released(second, b.anchor) && first.timestampMs <= second.timestampMs &&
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
  }
  /** Single proof gate for releasing a round ("other kind" and "seal late" alike). */
  function completeProof(second: Consumption, anchor: string | undefined, window: SealWindow) {
    if (second.status === "0x0") return true;
    if (second.timestampMs >= window.beforeMs || second.timestampMs < window.cutoffAt) return true;
    if (!isSealWord(anchor)) return true;
    return window.seal !== undefined && window.seal !== null && anchor !== bytes32(window.seal);
  }
  return {
    nextNonce,
    verifyMissed: (first, second, beforeMs) =>
      consumedPair(first, second, (b) => b.timestampMs >= beforeMs),
    verifyReleased: (first, second, window) =>
      consumedPair(first, second, (b, anchor) => completeProof(b, anchor, window)),
    async spender(nonce) {
      const n = BigInt(nonce), safe = await safeHead();
      const spentBy = async (block: bigint) => BigInt(await client.request({
        method: "eth_getTransactionCount", params: [operator as Hex, numberToHex(block)],
      })) > n;
      if (!await spentBy(safe.number)) return null;
      // Look back in doubling steps, then halve down to the spending block.
      let high = safe.number, low = high, step = 1n;
      while (low > 0n) {
        low = low > step ? low - step : 0n;
        if (!await spentBy(low)) break;
        high = low;
        step *= 2n;
      }
      while (high - low > 1n) {
        const middle = (high + low) / 2n;
        if (await spentBy(middle)) high = middle;
        else low = middle;
      }
      const block = await client.getBlock({ blockNumber: high, includeTransactions: true });
      const tx = block.transactions.find((x) =>
        x.from.toLowerCase() === operator && BigInt(x.nonce) === n);
      insist(tx, "reward_anchor_history", 503);
      const { proof } = await included(tx.hash, safe);
      insist(proof.nonce === nonce, "reward_anchor_nonce", 409);
      return tx.hash;
    },
    async sight(nonce, hash) {
      const safe = await safeHead();
      const safeMs = rewardTime(Number(safe.timestamp * 1000n));
      // Read the count first. A transaction mined between the two reads must
      // look like ours, never like a foreign use of the nonce.
      const count = await client.request({
        method: "eth_getTransactionCount", params: [operator as Hex, numberToHex(safe.number)],
      });
      insist(hexQuantity(count), "reward_anchor_nonce", 503);
      const consumed = BigInt(count) > BigInt(nonce);
      if (hash === undefined) {
        if (consumed) return { state: "foreign", safeMs };
        // Without a stored hash, prove the nonce is also unused on the newest
        // block so a mined-but-unsafe seal is never overwritten by close().
        const latest = await client.request({
          method: "eth_getTransactionCount", params: [operator as Hex, "latest"],
        });
        insist(hexQuantity(latest), "reward_anchor_nonce", 503);
        return { state: BigInt(latest) > BigInt(nonce) ? "unsafe" : "absent", safeMs };
      }
      const tx = await client.request({ method: "eth_getTransactionByHash", params: [bytes32(hash)] });
      // An early answer can still call a mined transaction pending. Only its
      // receipt then tells it apart from a foreign use of the nonce.
      const height = tx?.blockNumber ?? (tx && consumed ? (await client.request({
        method: "eth_getTransactionReceipt", params: [bytes32(hash)] }))?.blockNumber : null);
      if (!height) return { state: consumed ? "foreign" : "absent", safeMs };
      if (BigInt(height) > safe.number) return { state: "unsafe", safeMs };
      const { proof, anchor } = await included(bytes32(hash), safe);
      insist(proof.nonce === nonce, "reward_anchor_nonce", 409);
      return { state: "safe", safeMs, proof, anchor };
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
