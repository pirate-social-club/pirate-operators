import {
  BaseError,
  createPublicClient,
  decodeFunctionResult,
  encodeFunctionData,
  http,
  keccak256,
  parseAbi,
  RpcRequestError,
  type Hex,
} from "viem";
import { bytes32, hashJson, insist } from "../community/common.ts";
import type { RewardOfferInput, RewardsProfile } from "./contracts.ts";
import { REWARD_CLAIM_EXPIRY_MS, rewardAmount, rewardTime, quicknetRuntimePin as runtimePin } from "./validation.ts";

export interface GroupPolicy {
  numerator: string;
  denominator: string;
  prizeAtomic: string;
  delayMs: number;
  sealMarginMs?: number;
  verifierCodeHash: string;
}
interface VerifiedRound {
  chainId: number;
  round: string;
  signature: string;
  blockNumber: string;
  blockHash: string;
  timestampMs: number;
  verifierCodeHash: string;
  verified: boolean;
  chainOutput: string;
  witness?: {
    verifier: string;
    quicknetHash: string;
    calldata: string;
    returnData: string;
  };
}
export interface GroupSource {
  chain: import("./contracts.ts").RewardChain;
  /** Present only when the profile names a service-held drawing wallet. */
  drawingSender?: import("./drawing-contracts.ts").DrawingSender;
  nextNonce(): Promise<string>;
  verifyMissed?(first: string, second: string, beforeMs: number): Promise<{
    first: import("./group-anchors.ts").Consumption;
    second: import("./group-anchors.ts").Consumption;
    safeNumber: string;
    safeHash: string;
    nextNonce: string;
  }>;
  admit(input: RewardOfferInput, profileHash: string): Promise<{
    transactionHash: string; nonce: string;
  }>;
  verifySeal(input: RewardOfferInput, commitment: string, beforeMs: number,
    hash: string): Promise<import("./group-anchors.ts").SealReceipt>;
  /** Trusted read-only adapter. Never deserialize this result from the operator. */
  verifyRound(round: string, prior?: VerifiedRound): Promise<VerifiedRound>;
}

export const verifier = "0x4e1673dcaa38136b5032f27ef93423162af977cc";
export const quicknetHash = "52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971";

// A verifier codec belongs to the reviewed adapter, never to the request.
// The only untrusted relay input is the compressed signature.
export interface NormalizedCodec {
  encode(round: bigint, signature: Hex): Hex;
  decode(data: Hex): { verified: boolean; chainOutput: Hex };
}

const abi = parseAbi([
  "function verifyNormalized(uint64 round, bytes sig) view returns (bool verified, bytes32 normalizedRoundHash, bytes32 chainScopedHash)",
]);

export const quicknetCodec: NormalizedCodec = Object.freeze({
  encode(round: bigint, signature: Hex) {
    insist(round > 0n && round < (1n << 64n) && /^0x[0-9a-f]{96}$/.test(signature),
      "reward_bad_quicknet_input", 503);
    return encodeFunctionData({ abi, functionName: "verifyNormalized", args: [round, signature] });
  },
  decode(data: Hex) {
    // Exactly three ABI words with a canonical boolean in the first word.
    insist(/^0x0{63}[01][0-9a-fA-F]{128}$/.test(data), "reward_bad_quicknet_result", 503);
    const [verified, , chainOutput] = decodeFunctionResult({
      abi, functionName: "verifyNormalized", data,
    });
    return { verified, chainOutput };
  },
});

/** Finds a signature. `verifies` asks the pinned verifier about one candidate,
 * so a source with a wrong value can be passed over. The reader checks the
 * returned value again itself. */
export type SignatureSource = (chain: string, round: string,
  verifies: (signature: Hex) => Promise<boolean>) => Promise<Hex>;

export function quicknetReader(
  profile: RewardsProfile,
  signatureFor: SignatureSource,
  fetchFn?: typeof fetch,
): GroupSource["verifyRound"] {
  insist(profile.quicknet?.verifierCodeHash === runtimePin, "reward_verifier_changed", 503);
  return roundReader(profile, signatureFor, quicknetCodec, fetchFn);
}

export function roundReader(
  profile: RewardsProfile,
  signatureFor: SignatureSource,
  codec: NormalizedCodec,
  fetchFn?: typeof fetch,
): GroupSource["verifyRound"] {
  insist(profile.mode === "quicknet-6343" && profile.chainId === 6343 &&
    profile.quicknet, "reward_quicknet_profile", 503);
  const pin = bytes32(profile.quicknet.verifierCodeHash);
  const url = new URL(profile.rpcUrl);
  insist(url.protocol === "https:" && !url.username && !url.password &&
    !url.hash && !url.search, "reward_bad_rpc", 503);
  const client = createPublicClient({
    cacheTime: 0,
    transport: http(profile.rpcUrl, {
      retryCount: 0, timeout: 10000,
      ...(fetchFn ? { fetchFn } : {}),
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });

  return async (round, prior) => {
    const n = rewardAmount(round);
    insist(n > 0n && n < (1n << 64n), "reward_bad_round", 503);
    const reveal = 1692803367n + 3n * (n - 1n);
    if (prior) {
      insist(prior.round === round && prior.chainId === 6343 &&
        prior.verified === true && prior.verifierCodeHash === pin,
        "reward_round_changed", 503);
      bytes32(prior.blockHash);
    }
    // Raw eth_call cannot perform an off-chain lookup on a revert.
    insist(await client.request({ method: "eth_chainId" }) === "0x18c7",
      "wrong_reward_chain", 503);
    const safe = await client.getBlock({ blockTag: "safe" });
    const number = prior ? rewardAmount(prior.blockNumber) : safe.number;
    insist(typeof safe.number === "bigint" && number > 0n &&
      number <= safe.number && safe.timestamp >= reveal,
      "reward_unsafe_round", 503);
    const blockHash = bytes32(prior ? prior.blockHash : safe.hash);
    const block = await client.getBlock({ blockNumber: number });
    insist(block.number === number && block.hash === blockHash &&
      block.timestamp >= reveal && block.timestamp <= safe.timestamp &&
      (number !== safe.number || (blockHash === safe.hash &&
        block.timestamp === safe.timestamp)), "reward_round_reorg", 503);
    const timestampMs = rewardTime(Number(block.timestamp * 1000n));
    const code = await client.getCode({ address: verifier, blockNumber: number });
    insist(code && code !== "0x" && keccak256(code) === pin,
      "reward_verifier_changed", 503);
    const verifies = async (candidate: Hex) => {
      let result: Hex;
      try {
        result = await client.request({
          method: "eth_call",
          params: [{ to: verifier, data: codec.encode(n, candidate) }, `0x${number.toString(16)}`],
        });
      } catch (error) {
        // The chain answered and refused this value. Without an answer from the
        // chain no source is at fault, so asking the next one cannot help.
        if (error instanceof BaseError && error.walk((e) => e instanceof RpcRequestError)) return false;
        throw error;
      }
      try { return codec.decode(result).verified === true; } catch { return false; }
    };
    const signature = prior ? prior.signature : await signatureFor(quicknetHash, round, verifies);
    insist(typeof signature === "string" && /^0x[0-9a-f]{96}$/.test(signature),
      "reward_bad_signature", 503);
    const data = codec.encode(n, signature as Hex);
    const result = await client.request({
      method: "eth_call",
      params: [{ to: verifier, data }, `0x${number.toString(16)}`],
    });
    insist(result && result !== "0x", "reward_round_missing", 503);
    const decoded = codec.decode(result);
    insist(decoded.verified === true, "reward_round_unverified", 503);
    const chainOutput = bytes32(decoded.chainOutput);
    const after = await client.getBlock({ blockNumber: number });
    insist(after.number === number && after.hash === blockHash &&
      after.timestamp === block.timestamp, "reward_round_reorg", 503);
    const receipt: VerifiedRound = {
      chainId: 6343, round, signature, blockNumber: String(number), blockHash,
      timestampMs, verifierCodeHash: pin, verified: true, chainOutput,
      witness: { verifier, quicknetHash, calldata: data, returnData: result },
    };
    insist(!prior || hashJson(prior) === hashJson(receipt), "reward_round_changed", 503);
    return receipt;
  };
}

export function groupTerms(profile: RewardsProfile, input: Omit<RewardOfferInput, "purchaseHash">) {
  const policy = profile.quicknet;
  insist(profile.mode === "quicknet-6343" && profile.chainId === 6343 &&
    policy && !profile.rehearsal && !profile.rehearsalHistory &&
    profile.ticketWallet === "" && input.ticketIds.length === 0 &&
    input.resultSources?.length === 1 && input.resultSources[0] === profile.resultSourceHash,
    "reward_quicknet_profile", 503);
  const p = rewardAmount(policy.numerator), q = rewardAmount(policy.denominator);
  const prize = rewardAmount(policy.prizeAtomic);
  insist(p > 0n && p < q && prize >= 500n && rewardTime(policy.delayMs) > 0,
    "reward_group_terms", 503);
  const target = BigInt(rewardTime(input.cutoffAt + policy.delayMs));
  const round = 1n + (target - 1692803367000n + 2999n) / 3000n;
  const reveal = rewardTime(Number(1692803367000n + 3000n * (round - 1n)));
  insist(round > 0n && String(round) === input.drawingId && reveal >= Number(target),
    "reward_wrong_round", 409);
  // Claims expire from the singing cutoff. Rounding up can consume the remaining interval.
  const claimDeadline = rewardTime(input.cutoffAt + REWARD_CLAIM_EXPIRY_MS);
  insist(reveal < claimDeadline, "reward_draw_outside_claim_window", 409);
  const margin = rewardTime(policy.sealMarginMs);
  insist(margin > 0 && margin < policy.delayMs, "reward_seal_margin", 503);
  const beforeMs = reveal - margin;
  // The seal block timestamp is in whole seconds, with cutoff inclusive and deadline exclusive.
  const firstSealMs = (BigInt(rewardTime(input.cutoffAt)) + 999n) / 1000n * 1000n;
  insist(firstSealMs < BigInt(beforeMs), "reward_seal_window_unreachable", 409);
  return { p, q, prize, reveal, beforeMs, pin: bytes32(policy.verifierCodeHash) };
}

export function sealCommitment(profile: RewardsProfile, input: RewardOfferInput,
  entriesJson: string, snapshotHash: string) {
  return hashJson(["pirate.group-seal/1", hashJson(profile),
    hashJson(input), hashJson(JSON.parse(entriesJson)), bytes32(snapshotHash)]);
}

export async function groupOutcome(
  profile: RewardsProfile, input: RewardOfferInput, entriesJson: string,
  source: GroupSource | undefined, now: number | undefined, stored: string | null,
) {
  const { p, q, prize, reveal, beforeMs, pin } = groupTerms(profile, input);
  insist(source && (now === undefined || now >= reveal), "reward_round_unavailable", 409);
  insist(stored, "reward_seal_missing", 409);
  const prior = JSON.parse(stored);
  const snapshotHash = bytes32(prior.snapshotHash);
  const commitment = sealCommitment(profile, input, entriesJson, snapshotHash);
  insist(prior.commitment === commitment && prior.seal &&
    (now === undefined ? prior.proof : !prior.proof), "reward_draw_changed", 503);
  const seal = await source.verifySeal(input, commitment, beforeMs, prior.seal.transactionHash);
  insist(hashJson(seal) === hashJson(prior.seal), "reward_seal_changed", 503);
  const proof = await source.verifyRound(input.drawingId, prior?.proof);
  insist(proof.chainId === 6343 && proof.verified === true &&
    proof.round === input.drawingId && proof.verifierCodeHash === pin &&
    /^0x[0-9a-f]{96}$/.test(proof.signature) &&
    rewardTime(proof.timestampMs) >= reveal, "reward_round_unverified", 503);
  bytes32(proof.blockHash);
  rewardAmount(proof.blockNumber);
  const output = bytes32(proof.chainOutput);
  // No operator-selected ID, receipt, roster, proof encoding or settlement time
  // affects the one sample for this program, song and fixed round.
  const threshold = (1n << 256n) % q;
  for (let counter = 0; ; counter++) {
    const digest = hashJson(["pirate.quicknet-group/1", 6343, profile.programId,
      input.songKey, input.drawingId, output, counter]);
    if (BigInt(digest) < threshold) continue;
    const hit = BigInt(digest) % q < p;
    const evidence = { mode: profile.mode, snapshotHash, commitment, seal, proof, digest, counter, hit };
    insist(now !== undefined || hashJson(prior) === hashJson(evidence), "reward_draw_changed", 503);
    return { evidence, payout: hit ? prize : 0n };
  }
}
