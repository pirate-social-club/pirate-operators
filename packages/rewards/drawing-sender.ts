import {
  createPublicClient, http, keccak256, numberToHex, parseAbi, parseTransaction,
  recoverTransactionAddress, serializeTransaction, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { amount, bytes32, CommunityError, hashJson, insist } from "../community/common.ts";
import type { RewardsProfile } from "./contracts.ts";
import { openingCommitment } from "./group-anchors.ts";
import { offerInput, offerView } from "./offers.ts";
import { groupTerms, sealCommitment } from "./quicknet.ts";
import { RewardStore, type OfferRow } from "./store.ts";
import { rewardAddress, rewardAmount, rewardId, rewardTime } from "./validation.ts";

import type { DrawingIntent, DrawingSender } from "./drawing-contracts.ts";
export type { DrawingIntent, DrawingSender } from "./drawing-contracts.ts";

/** Every fee field is fixed. Preparing one intent twice gives the same bytes,
 * never a second transaction that competes for its nonce. */
// Signed RLP in reward_drawing_intents stores these fields with every intent.
// Keep old policies readable when adding a new policy for fresh signatures.
const feesV1 = { gas: 150_000n, maxFeePerGas: 30_000_000n, maxPriorityFeePerGas: 0n } as const;
// Ten times the usual cap, only to outbid a stored transaction that the base
// fee has passed. The tip is one wei because some nodes refuse an equal tip.
const replacementFees = { gas: 150_000n, maxFeePerGas: 300_000_000n, maxPriorityFeePerGas: 1n } as const;
interface Fees { gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
const currentFees = feesV1;
const acceptedFees: readonly Fees[] = [feesV1, replacementFees];
export const DRAWING_GAS = currentFees.gas;
export const DRAWING_MAX_FEE_PER_GAS = currentFees.maxFeePerGas;
export const DRAWING_REPLACEMENT_MAX_FEE_PER_GAS = replacementFees.maxFeePerGas;
const feeOracle = "0x420000000000000000000000000000000000000F";
const feeAbi = parseAbi([
  "function getL1Fee(bytes data) view returns (uint256)",
  "function getL1FeeUpperBound(uint256 size) view returns (uint256)",
  "function getOperatorFee(uint256 gas) view returns (uint256)",
]);

const drawingTransaction = (wallet: Hex, nonce: number, data: Hex, fees: Fees = currentFees) => ({
  type: "eip1559" as const, chainId: 6343, nonce, to: wallet, value: 0n, data,
  gas: fees.gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
});
const feesOf = (tx: Partial<Fees>) => acceptedFees.find(p => tx.gas === p.gas &&
  tx.maxFeePerGas === p.maxFeePerGas && (tx.maxPriorityFeePerGas ?? 0n) === p.maxPriorityFeePerGas);
type DrawingTransaction = ReturnType<typeof drawingTransaction>;

/** Accepts only a zero-value self-call of one word that this wallet signed. */
async function checkRaw(wallet: Hex, hash: string, raw: string) {
  try {
    insist(/^0x02[0-9a-f]{2,1024}$/.test(raw), "drawing_transaction_refused", 409);
    const tx = parseTransaction(raw as Hex);
    insist(tx.type === "eip1559" && tx.r && tx.s && (tx.yParity === 0 || tx.yParity === 1),
      "drawing_transaction_refused", 409);
    const fees = feesOf(tx);
    insist(fees, "drawing_transaction_refused", 409);
    const expected = serializeTransaction(
      drawingTransaction(wallet, tx.nonce ?? 0, bytes32(tx.data), fees),
      { r: tx.r, s: tx.s, yParity: tx.yParity },
    );
    insist(expected === raw && keccak256(expected) === hash &&
      (await recoverTransactionAddress({ serializedTransaction: expected })).toLowerCase() === wallet,
      "drawing_transaction_refused", 409);
    return { raw: expected, hash: hash as Hex, fees };
  } catch {
    // Parser errors quote their input.
    throw new CommunityError("drawing_transaction_refused", 409);
  }
}

// Published development accounts. The key is also checked against the profile.
const DEVELOPMENT_ACCOUNTS: ReadonlySet<string> = new Set([
  "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8",
  "0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc", "0x90f79bf6eb2c4f870365e785982e1f101e93b906",
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65", "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc",
  "0x976ea74026e726554db657fa54763abd0c3a0aa9", "0x14dc79964da2c08b23698b3d3cc7ca32193d9955",
  "0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f", "0xa0ee7a142d267c1f36714e4a8f75612f20a79720",
]);
/** Decode the key only to sign, and never repeat any part of it. */
export function drawingSigner(wallet: string, secret: () => string | undefined) {
  return async (tx: DrawingTransaction): Promise<Hex> => {
    insist(tx?.type === "eip1559" && tx.chainId === 6343 && tx.to === wallet && tx.value === 0n &&
      Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 && typeof tx.data === "string" &&
      /^0x[0-9a-f]{64}$/.test(tx.data) && typeof tx.maxPriorityFeePerGas === "bigint",
      "drawing_transaction_refused", 409);
    const fees = feesOf(tx);
    insist(fees, "drawing_transaction_refused", 409);
    const canonical = drawingTransaction(wallet as Hex, tx.nonce, tx.data, fees);
    insist(Object.keys(tx).length === Object.keys(canonical).length, "drawing_transaction_refused", 409);
    const key = secret();
    insist(typeof key === "string" && /^0x[0-9a-fA-F]{64}$/.test(key) && key.length === 66,
      "drawing_key_unavailable", 503);
    insist(BigInt(key) > 1024n && !/^0x([0-9a-f]{2})\1{31}$/i.test(key), "public_fixture_key_forbidden", 503);
    let account: ReturnType<typeof privateKeyToAccount>;
    try { account = privateKeyToAccount(key.toLowerCase() as Hex); }
    catch { throw new CommunityError("drawing_key_unavailable", 503); }
    const address = account.address.toLowerCase();
    insist(!DEVELOPMENT_ACCOUNTS.has(address), "public_fixture_key_forbidden", 503);
    insist(address === wallet, "drawing_key_mismatch", 503);
    try { return await account.signTransaction(canonical); }
    catch { throw new CommunityError("drawing_signing_failed", 503); }
  };
}

/** Every kind has one bound, and prepare always checks it. */
type Bounds =
  /** Useless from this time on. */
  | { beforeMs: number }
  /** The clock and a safe block must both have reached this time. */
  | { afterMs: number };
/** Same bytes as missedMarker in the service lane's group-anchors.ts. */
export const drawingMissMarker = (profileHash: string, offerId: string, opening: string) =>
  hashJson(["pirate.group-missed-marker/1", profileHash, offerId, opening]);
type Slot = {
  program_id: string; offer_id: string; commitment: string;
  opening_nonce: string; seal_nonce: string; opening_hash: string | null; seal_hash: string | null;
};
/**
 * Derives what may be signed from the reserved pair and the frozen offer, so
 * neither an operator request nor a route can choose the calldata. Read-only.
 */
export function drawingAuthority(db: D1Database, profile: RewardsProfile) {
  const store = new RewardStore(db, profile);
  const wallet = rewardAddress(profile.drawingWallet);
  const profileHash = hashJson(profile);
  return async (intent: DrawingIntent): Promise<Bounds> => {
    const program = await store.statement(
      "SELECT profile_hash FROM reward_programs WHERE program_id=?", store.program,
    ).first<{ profile_hash: string }>();
    insist(intent.programId === store.program && program?.profile_hash === profileHash,
      "reward_program_configuration_changed", 503);
    insist(intent.terms?.offerId === intent.offerId, "drawing_terms_required", 409);
    const { terms } = intent;
    rewardId(terms.offerId);
    rewardAmount(terms.drawingId);
    bytes32(terms.songKey);
    rewardTime(terms.opensAt);
    rewardTime(terms.cutoffAt);
    const opening = openingCommitment(profileHash, terms);
    const { beforeMs } = groupTerms(profile, terms);
    insist(terms.opensAt < terms.cutoffAt, "drawing_terms_required", 409);
    // A dropped send can disappear from the pending nonce. Only the durable
    // bytes may be sent if the nonce already belongs to an intent, unless this
    // is the same call again at a higher fee.
    const signed = await store.statement(
      "SELECT hash,kind,commitment FROM reward_drawing_intents WHERE sender=? AND nonce=?", wallet, intent.nonce,
    ).first<{ hash: string; kind: string; commitment: string }>();
    insist(intent.replaces === undefined ? !signed : signed &&
      signed.hash === intent.replaces && signed.kind === intent.kind && signed.commitment === intent.commitment,
      "drawing_intent_stored", 409);
    const slot = await store.statement(
      "SELECT * FROM reward_anchor_slots WHERE sender=?", wallet,
    ).first<Slot>();
    const row = await store.statement(
      "SELECT * FROM reward_offers WHERE program_id=? AND offer_id=?", store.program, intent.offerId,
    ).first<OfferRow>();

    if (intent.kind === "open") {
      insist(!row, "drawing_offer_state", 409);
      insist(intent.commitment === opening, "drawing_commitment", 409);
      // The pair and these bytes are stored in one batch, so the slot is either
      // not there yet or already this pair. A live pair is never signed over.
      if (slot?.offer_id === intent.offerId && slot.program_id === store.program) {
        insist(!slot.opening_hash && !slot.seal_hash && slot.commitment === opening, "drawing_slot", 409);
        insist(intent.nonce === slot.opening_nonce, "drawing_nonce", 409);
      } else if (slot) {
        insist(slot.seal_hash || await store.statement(
          `SELECT 1 FROM reward_offers WHERE program_id=? AND offer_id=? AND state='no_prize'
           AND json_extract(settlement_evidence,'$.schema')='pirate.group-missed/1'
           AND json_extract(settlement_evidence,'$.commitment')=?`,
          slot.program_id, slot.offer_id, slot.commitment,
        ).first(), "drawing_slot", 409);
        insist(amount(intent.nonce) > amount(slot.seal_nonce), "drawing_nonce", 409);
      }
      // An opening already stored must spend its nonce even after opensAt.
      return intent.replaces === undefined ? { beforeMs: terms.opensAt } : { afterMs: 0 };
    }

    insist(slot && slot.program_id === store.program && slot.offer_id === intent.offerId &&
      !slot.seal_hash, "drawing_slot", 409);
    insist(slot.commitment === opening, "drawing_commitment", 409);
    insist(intent.nonce === slot.seal_nonce, "drawing_nonce", 409);
    const attached = row ? offerInput(offerView(row)) : undefined;
    insist(!row || ((row.state === "open" || row.state === "closed") && !row.settlement_evidence &&
      hashJson(attached) === row.input_hash && slot.opening_hash === row.purchase_hash &&
      openingCommitment(profileHash, attached!) === opening), "drawing_offer_state", 409);
    // The stored bytes passed their own bound and may still be mined at any time.
    // One that lands late is judged by its receipt, so this one may be late too.
    if (intent.replaces !== undefined) return { afterMs: 0 };
    if (intent.kind === "seal") {
      insist(row?.state === "closed" && row.entries_json && attached, "drawing_offer_state", 409);
      const snapshot = await store.statement(
        "SELECT snapshot_hash FROM reward_closure_snapshots WHERE program_id=? AND offer_id=?",
        store.program, intent.offerId,
      ).first<{ snapshot_hash: string }>();
      insist(snapshot && intent.commitment ===
        sealCommitment(profile, attached, row.entries_json, snapshot.snapshot_hash), "drawing_commitment", 409);
      return { beforeMs };
    }
    insist(intent.commitment === drawingMissMarker(profileHash, intent.offerId, opening),
      "drawing_commitment", 409);
    // verifyMissed uses this same bound even when the opening never attached.
    return { afterMs: beforeMs };
  };
}

export function drawingSender(
  profile: RewardsProfile,
  ports: {
    authorize(intent: DrawingIntent): Promise<Bounds>;
    sign(tx: DrawingTransaction): Promise<Hex>;
    now?: () => number;
  },
  fetchFn?: typeof fetch,
): DrawingSender {
  const url = new URL(profile.rpcUrl);
  insist(profile.mode === "quicknet-6343" && profile.chainId === 6343 && profile.drawingWallet &&
    url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash,
    "drawing_profile", 503);
  const wallet = rewardAddress(profile.drawingWallet) as Hex;
  insist(wallet !== rewardAddress(profile.operatorWallet) && wallet !== rewardAddress(profile.payoutWallet),
    "drawing_profile", 503);
  const now = ports.now ?? Date.now;
  const client = createPublicClient({
    cacheTime: 0,
    transport: http(profile.rpcUrl, {
      retryCount: 0, timeout: 10000, ...(fetchFn ? { fetchFn } : {}),
      fetchOptions: { credentials: "omit", redirect: "manual" },
    }),
  });
  // Client errors quote the request, which can hold signed bytes.
  const chain = async <T>(read: () => Promise<T>): Promise<T> => {
    try { return await read(); }
    catch (error) {
      if (error instanceof CommunityError) throw error;
      throw new CommunityError("drawing_chain_unavailable", 503);
    }
  };
  const requireChain = async () =>
    insist(await client.request({ method: "eth_chainId" }) === "0x18c7", "drawing_chain", 503);

  async function budget(tx: DrawingTransaction, blockNumber: bigint) {
    const unsigned = serializeTransaction(tx);
    const quote = { address: feeOracle, abi: feeAbi, blockNumber } as const;
    const [data, upper, operator, balance] = await Promise.all([
      client.readContract({ ...quote, functionName: "getL1Fee", args: [unsigned] }),
      // The size bound covers any nonce and any 32-byte commitment in this policy.
      client.readContract({ ...quote, functionName: "getL1FeeUpperBound", args: [256n] }),
      client.readContract({ ...quote, functionName: "getOperatorFee", args: [tx.gas] }),
      client.getBalance({ address: wallet, blockNumber }),
    ]);
    const cost = tx.gas * tx.maxFeePerGas + (data > upper ? data : upper) + operator;
    return { balance, cost };
  }

  return {
    async drawingBudget() {
      return chain(async () => {
        await requireChain();
        const latest = await client.getBlock({ blockTag: "latest" });
        const sample = drawingTransaction(wallet, Number.MAX_SAFE_INTEGER - 1, `0x${"ff".repeat(32)}`);
        const { balance, cost } = await budget(sample, latest.number);
        return { balance, unitCost: 3n * cost };
      });
    },
    async remainingDrawings() {
      return chain(async () => {
        await requireChain();
        const latest = await client.getBlock({ blockTag: "latest" });
        const sample = drawingTransaction(wallet, Number.MAX_SAFE_INTEGER - 1, `0x${"ff".repeat(32)}`);
        const { balance, cost } = await budget(sample, latest.number);
        const remaining = balance / (3n * cost);
        return Number(remaining > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : remaining);
      });
    },
    async outpriced(input) {
      const { fees } = await checkRaw(wallet, input.hash, input.raw);
      const { baseFeePerGas } = await chain(async () => {
        await requireChain();
        return client.getBlock({ blockTag: "latest" });
      });
      if (typeof baseFeePerGas !== "bigint" || baseFeePerGas <= fees.maxFeePerGas) return false;
      insist(fees.maxFeePerGas < replacementFees.maxFeePerGas &&
        baseFeePerGas <= replacementFees.maxFeePerGas, "drawing_fee_ceiling", 503);
      return true;
    },
    async prepare(input) {
      const nonce = amount(input.nonce);
      insist(nonce < BigInt(Number.MAX_SAFE_INTEGER), "drawing_nonce", 409);
      insist(input.kind === "open" || input.kind === "seal" || input.kind === "miss", "drawing_kind");
      rewardId(input.offerId);
      bytes32(input.programId);
      const replacing = input.replaces !== undefined;
      const mayRaise = replacing || input.kind === "seal" || input.kind === "miss";
      const seen = await chain(async () => {
        await requireChain();
        const safe = await client.getBlock({ blockTag: "safe" });
        const latest = await client.getBlock({ blockTag: "latest" });
        insist(latest.number >= safe.number && latest.timestamp >= safe.timestamp &&
          (latest.number !== safe.number || latest.hash === safe.hash), "drawing_chain_lag", 503);
        // The transaction being outbid may itself still be pending.
        const tags = [numberToHex(safe.number), "latest", ...(replacing ? [] : ["pending" as const])] as const;
        for (const tag of tags)
          insist(await client.request({ method: "eth_getTransactionCount", params: [wallet, tag] }) ===
            numberToHex(nonce), "drawing_nonce", 409);
        // Delegated or deployed code would run on a self-call.
        const code = await client.request({ method: "eth_getCode", params: [wallet, "latest"] });
        insist(code === "0x", "drawing_wallet_has_code", 503);
        insist(typeof latest.baseFeePerGas === "bigint", "drawing_fee_ceiling", 503);
        const fees = replacing || (mayRaise && latest.baseFeePerGas > currentFees.maxFeePerGas)
          ? replacementFees : currentFees;
        insist(latest.baseFeePerGas <= fees.maxFeePerGas, "drawing_fee_ceiling", 503);
        const tx = drawingTransaction(wallet, Number(nonce), bytes32(input.commitment), fees);
        const { balance, cost } = await budget(tx, latest.number);
        insist(balance >= (input.kind === "open" && !replacing ? 3n : 1n) * cost,
          "drawing_balance_low", 503);
        const estimate = BigInt(await client.request({ method: "eth_estimateGas",
          params: [{ from: wallet, to: wallet, value: "0x0", data: tx.data }] }));
        insist(estimate > 0n && estimate <= DRAWING_GAS, "drawing_gas_ceiling", 503);
        const again = await client.getBlock({ blockNumber: safe.number });
        insist(again.hash === bytes32(safe.hash), "drawing_chain_reorganized", 503);
        return { safeMs: Number(safe.timestamp) * 1000, latestMs: Number(latest.timestamp) * 1000, tx };
      });
      // Last, so the stored state is as close to the signature as possible.
      const bounds = await ports.authorize(input);
      if ("beforeMs" in bounds)
        insist(now() < bounds.beforeMs && seen.latestMs < bounds.beforeMs, "drawing_late", 409);
      // Safe time only advances. Past the deadline with this nonce still unused,
      // no timely seal exists or can be mined, so a marker cannot void one.
      else insist(now() >= bounds.afterMs && seen.safeMs >= bounds.afterMs, "drawing_miss_early", 409);
      const raw = await ports.sign(seen.tx);
      const hash = keccak256(raw);
      await checkRaw(wallet, hash, raw);
      return { hash, raw };
    },
    async submit(input) {
      const { raw, hash } = await checkRaw(wallet, input.hash, input.raw);
      await chain(requireChain);
      try {
        if (await client.request({ method: "eth_sendRawTransaction", params: [raw] }) === hash) return;
      } catch { /* A lost reply and a repeated send look alike. Look for the hash. */ }
      const known = await chain(() => client.request({ method: "eth_getTransactionByHash", params: [hash] }));
      insist(known?.hash === hash, "drawing_submission_unknown", 503);
    },
  };
}
