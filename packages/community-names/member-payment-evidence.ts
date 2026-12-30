// Small C3 calldata encoders, eth_call simulation, error decoding, and canonical
// safe-block receipt verification against the pinned SharedNameRegistryV5 ABI.
import {
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
} from "viem";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
  isBlockHash,
  isEarlyReceipt,
} from "../community/canonical-transaction.ts";
import { checkReceiptPin, type ReceiptPin } from "./receipt-pin.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "./v4-codec.ts";
import { sharedRegistryV4Abi } from "./v4-source.ts";

export const MEMBER_PAYMENT_V5_ABI: Abi = sharedRegistryV4Abi;

export const HOLDER_BINDING_DISCLOSURE =
  "V5 renew verifies holder and recordVersion pre-sign only, not on-chain; an in-flight renewal can succeed if the name transfers before execution.";

export const BUY_PUBLICATION_DISCLOSURE =
  "A payment receipt alone never publishes a name; primary-handle selection remains a separate explicit action.";

export const ERC20_PAYMENT_ABI = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint8" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
  { type: "event", name: "Approval", anonymous: false, inputs: [{ name: "owner", type: "address", indexed: true }, { name: "spender", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false }] },
  { type: "event", name: "Transfer", anonymous: false, inputs: [{ name: "from", type: "address", indexed: true }, { name: "to", type: "address", indexed: true }, { name: "value", type: "uint256", indexed: false }] },
] as const satisfies Abi;

export type MemberPaymentAction = "buy" | "renew";
export type PaymentStepKind = "reset" | "approve" | "register" | "renew";

export interface BuyChoiceMetadata {
  readonly mode: "keep_current" | "select_after_confirm";
  readonly selectionRevision: number;
}

export interface MemberPaymentIntentRecord {
  readonly quoteId: Hex;
  readonly subject: string;
  readonly signerWallet: Address;
  readonly chainId: number;
  readonly registry: Address;
  readonly usdmAsset: Address;
  readonly communityId: Hex;
  readonly tld: string;
  readonly namespaceId: Hex;
  readonly enrollmentEpoch: number;
  readonly entranceLabel: string | null;
  readonly label: string;
  readonly action: MemberPaymentAction;
  readonly tokenId: bigint;
  readonly generation: bigint;
  readonly holder: Address | null;
  readonly recordVersion: bigint | null;
  readonly holderBindingDisclosure: string | null;
  readonly pinnedBlockNumber: bigint;
  readonly pinnedBlockHash: Hex;
  readonly latestPin?: ReceiptPin; // Absent on older quotes.
  readonly expectedExpiry: bigint | null;
  readonly years: number;
  readonly proposedExpiry: bigint;
  readonly yearSeconds: bigint;
  readonly firstYearPrice: bigint | null;
  readonly annualRenewalPrice: bigint;
  readonly totalCost: bigint;
  readonly maxCost: bigint;
  readonly maxRenewalPrice: bigint | null;
  readonly royaltyBps: number;
  readonly maxRoyaltyBps: number | null;
  readonly deadline: bigint;
  readonly choice: BuyChoiceMetadata | null;
}

export interface UnsignedPaymentStep {
  readonly kind: PaymentStepKind;
  readonly chainId: number;
  readonly from: Address;
  readonly to: Address;
  readonly data: Hex;
  readonly value: "0x0";
  readonly expectedAllowance?: bigint;
  readonly amount?: bigint;
}

export interface ConfirmedPaymentStepProof {
  readonly stepKind: PaymentStepKind;
  readonly blockNumber: bigint;
  readonly blockHash: Hex;
  readonly transactionIndex: number;
  readonly txHash: Hex;
  readonly reverted: boolean;
  readonly newExpiry?: bigint;
  readonly tokenId?: bigint;
  readonly executedCost?: bigint;
  readonly executedPrimaryPrice?: bigint;
  readonly executedAnnualRenewalPrice?: bigint;
  readonly executedRoyaltyBps?: number;
}

export function encodeResetStep(
  chainId: number, signerWallet: Address, usdmAsset: Address, registry: Address, currentAllowance: bigint,
): UnsignedPaymentStep {
  return {
    kind: "reset", chainId, from: getAddress(signerWallet), to: getAddress(usdmAsset),
    data: encodeFunctionData({ abi: ERC20_PAYMENT_ABI, functionName: "approve", args: [getAddress(registry), 0n] }),
    value: "0x0", expectedAllowance: currentAllowance, amount: 0n,
  };
}

export function encodeApproveStep(
  chainId: number, signerWallet: Address, usdmAsset: Address, registry: Address, amount: bigint, currentAllowance: bigint,
): UnsignedPaymentStep {
  return {
    kind: "approve", chainId, from: getAddress(signerWallet), to: getAddress(usdmAsset),
    data: encodeFunctionData({ abi: ERC20_PAYMENT_ABI, functionName: "approve", args: [getAddress(registry), amount] }),
    value: "0x0", expectedAllowance: currentAllowance, amount,
  };
}

export function encodeRegisterStep(intent: MemberPaymentIntentRecord): UnsignedPaymentStep {
  if (intent.action !== "buy" || intent.maxRenewalPrice === null || intent.maxRoyaltyBps === null) {
    throw new Error("invalid_buy_intent");
  }
  return {
    kind: "register", chainId: intent.chainId, from: getAddress(intent.signerWallet), to: getAddress(intent.registry),
    data: encodeFunctionData({
      abi: MEMBER_PAYMENT_V5_ABI, functionName: "register",
      args: [intent.namespaceId, intent.label, intent.years, getAddress(intent.signerWallet),
        intent.maxCost, intent.maxRenewalPrice, intent.maxRoyaltyBps, intent.deadline],
    }),
    value: "0x0", amount: intent.totalCost,
  };
}

export function encodeRenewStep(intent: MemberPaymentIntentRecord): UnsignedPaymentStep {
  if (intent.action !== "renew" || intent.expectedExpiry === null) throw new Error("invalid_renew_intent");
  return {
    kind: "renew", chainId: intent.chainId, from: getAddress(intent.signerWallet), to: getAddress(intent.registry),
    data: encodeFunctionData({
      abi: MEMBER_PAYMENT_V5_ABI, functionName: "renew",
      args: [intent.tokenId, intent.years, intent.expectedExpiry, intent.maxCost, intent.deadline],
    }),
    value: "0x0", amount: intent.totalCost,
  };
}

export type DecodedSimulationFailure =
  | { kind: "expiry_mismatch"; currentExpiry: bigint; expectedExpiry: bigint }
  | { kind: "unavailable" }
  | { kind: "reserved" }
  | { kind: "deadline_expired" }
  | { kind: "terms_changed"; errorName: string }
  | { kind: "not_renewable"; status: number }
  | { kind: "term_too_long" }
  | { kind: "namespace_moved"; successor: Address }
  | { kind: "reverted"; errorName: string };

function extractRevertHex(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const obj = cur as { data?: unknown; cause?: unknown };
    if (typeof obj.data === "string" && /^0x[0-9a-fA-F]{8,}$/.test(obj.data)) return obj.data as Hex;
    if (obj.data && typeof obj.data === "object" && "data" in obj.data) {
      const nested = (obj.data as { data?: unknown }).data;
      if (typeof nested === "string" && /^0x[0-9a-fA-F]{8,}$/.test(nested)) return nested as Hex;
    }
    cur = obj.cause;
  }
  return null;
}

export function decodeSimulationFailure(error: unknown): DecodedSimulationFailure | null {
  const hex = extractRevertHex(error);
  if (!hex) return null;
  try {
    const decoded = decodeErrorResult({ abi: MEMBER_PAYMENT_V5_ABI, data: hex });
    const args = (decoded.args ?? []) as readonly unknown[];
    switch (decoded.errorName) {
      case "ExpiryMismatch": return { kind: "expiry_mismatch", currentExpiry: args[0] as bigint, expectedExpiry: args[1] as bigint };
      case "Unavailable": return { kind: "unavailable" };
      case "Reserved": return { kind: "reserved" };
      case "DeadlinePassed": return { kind: "deadline_expired" };
      case "CostAboveMax":
      case "RenewalPriceAboveMax":
      case "RoyaltyAboveMax": return { kind: "terms_changed", errorName: decoded.errorName };
      case "NotRenewable": return { kind: "not_renewable", status: Number(args[0]) };
      case "TermTooLong":
      case "InvalidYears": return { kind: "term_too_long" };
      case "NamespaceMoved": return { kind: "namespace_moved", successor: getAddress(args[0] as Address) };
      default: return { kind: "reverted", errorName: decoded.errorName };
    }
  } catch {
    return { kind: "reverted", errorName: "unknown_revert" };
  }
}

export async function simulateUnsignedStep(
  latestClient: PublicClient, latestBlockHash: Hex, intent: MemberPaymentIntentRecord, step: UnsignedPaymentStep,
): Promise<{ ok: true } | { ok: false; failure: DecodedSimulationFailure }> {
  try {
    const result = (await latestClient.request({
      method: "eth_call",
      params: [{ from: step.from, to: step.to, data: step.data, value: "0x0" }, { blockHash: latestBlockHash, requireCanonical: true }],
    } as never)) as Hex;
    if (step.kind === "register") {
      const tokenId = decodeFunctionResult({ abi: MEMBER_PAYMENT_V5_ABI, functionName: "register", data: result }) as bigint;
      const expected = sharedTokenIdFor(sharedNameKeyFor(intent.namespaceId, intent.label), intent.generation);
      return tokenId === expected && tokenId === intent.tokenId
        ? { ok: true }
        : { ok: false, failure: { kind: "terms_changed", errorName: "token_id_mismatch" } };
    }
    if (step.kind === "renew") {
      return result === "0x" ? { ok: true } : { ok: false, failure: { kind: "reverted", errorName: "unexpected_return_data" } };
    }
    if (result === "0x") return { ok: true };
    const approved = decodeFunctionResult({ abi: ERC20_PAYMENT_ABI, functionName: "approve", data: result });
    return approved ? { ok: true } : { ok: false, failure: { kind: "reverted", errorName: "approve_returned_false" } };
  } catch (error) {
    const decoded = decodeSimulationFailure(error);
    if (decoded) return { ok: false, failure: decoded };
    throw error;
  }
}

export type CanonicalReceiptOutcome =
  | { state: "waiting"; reason: "receipt_unconfirmed" }
  | { state: "mismatch"; reason: "transaction_mismatch" }
  | { state: "reverted"; proof: ConfirmedPaymentStepProof }
  | { state: "confirmed"; proof: ConfirmedPaymentStepProof };

function verifyOrderedLogs(receipt: TransactionReceipt): boolean {
  let prev = -1;
  for (const log of receipt.logs) {
    if (log.removed || log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
        log.transactionIndex !== receipt.transactionIndex || log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
        log.blockNumber !== receipt.blockNumber || log.logIndex <= prev) return false;
    prev = log.logIndex;
  }
  return true;
}

function sumUsdmDebits(receipt: TransactionReceipt, usdmAsset: Address, payer: Address, registry: Address): bigint {
  const asset = getAddress(usdmAsset), sender = getAddress(payer), recipient = getAddress(registry);
  let total = 0n;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== asset) continue;
    try {
      const decoded = decodeEventLog({ abi: ERC20_PAYMENT_ABI, data: log.data, topics: log.topics, strict: true });
      if (decoded.eventName === "Transfer" && getAddress(decoded.args.from) === sender && getAddress(decoded.args.to) === recipient) {
        total += decoded.args.value;
      }
    } catch { /* Ignore unrelated ERC-20 logs such as Approval. */ }
  }
  return total;
}

export async function verifyCanonicalStepReceipt(
  safeClient: PublicClient, safeHeadNumber: bigint, intent: MemberPaymentIntentRecord,
  expectedStep: UnsignedPaymentStep, txHash: Hex,
): Promise<CanonicalReceiptOutcome> {
  return verifyIssuedStepReceipt(safeClient, safeHeadNumber, [{ intent, step: expectedStep }], txHash);
}

// Read the transaction once and compare it only with calls already issued
// when the hash arrived. Never choose between indistinguishable handouts.
export async function verifyIssuedStepReceipt(
  safeClient: PublicClient, safeHeadNumber: bigint,
  issued: readonly { intent: MemberPaymentIntentRecord; step: UnsignedPaymentStep }[], txHash: Hex,
): Promise<CanonicalReceiptOutcome & { issuedIndex?: number; unrelated?: boolean }> {
  const waiting = { state: "waiting", reason: "receipt_unconfirmed" } as const;
  let receipt: TransactionReceipt | null = null;
  try { receipt = await safeClient.getTransactionReceipt({ hash: txHash }); } catch { return waiting; }
  if (!receipt || isEarlyReceipt(receipt) || receipt.blockNumber > safeHeadNumber) return waiting;

  let matched: Awaited<ReturnType<typeof canonicalReceiptTransaction>>;
  try {
    matched = await canonicalReceiptTransaction(safeClient, { hash: txHash, receipt, head: safeHeadNumber });
  } catch (error) {
    if (error instanceof CanonicalTransactionError) return waiting;
    throw error;
  }

  const { transaction: tx } = matched;
  if (tx.to === undefined || typeof tx.value !== "bigint" || typeof tx.input !== "string") return waiting;
  const txTo = tx.to ? getAddress(tx.to) : zeroAddress;
  let issuedIndex = -1;
  let sameCall = false;
  for (const [index, { intent, step }] of issued.entries()) {
    if ((tx.chainId !== undefined && tx.chainId !== step.chainId) || getAddress(tx.from) !== getAddress(step.from) ||
        txTo !== getAddress(step.to) || tx.value !== 0n || tx.input.toLowerCase() !== step.data.toLowerCase()) continue;
    // Only a different transaction body rules out this hash permanently.
    // A fork can change the inclusion block and the receipt's events.
    sameCall = true;
    if (receipt.blockNumber < intent.pinnedBlockNumber) continue;
    if ((step.kind === "reset" || step.kind === "approve") &&
        (!intent.latestPin || !isBlockHash(intent.latestPin.hash) || !isBlockHash(intent.pinnedBlockHash) ||
         intent.latestPin.number < intent.pinnedBlockNumber)) return waiting;
    if (intent.latestPin) {
      const result = await checkReceiptPin(safeClient, safeHeadNumber, receipt, intent.latestPin, {
        number: intent.pinnedBlockNumber, hash: intent.pinnedBlockHash,
      });
      if (result === "waiting") return waiting;
      if (result === "mismatch") continue;
    }
    if (issuedIndex !== -1) return waiting;
    issuedIndex = index;
  }
  if (issuedIndex === -1) return { state: "mismatch", reason: "transaction_mismatch", unrelated: !sameCall };
  const { intent, step: expectedStep } = issued[issuedIndex]!;

  const baseProof = {
    stepKind: expectedStep.kind, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash,
    transactionIndex: receipt.transactionIndex, txHash,
  };
  if (receipt.status === "reverted") return { state: "reverted", proof: { ...baseProof, reverted: true } };
  if (receipt.status !== "success") return waiting;

  const signer = getAddress(intent.signerWallet);
  const registry = getAddress(intent.registry);
  if (expectedStep.kind === "reset" || expectedStep.kind === "approve") {
    // A matching token call with incomplete or contradictory event
    // evidence is unresolved, even if another candidate succeeded.
    if (!verifyOrderedLogs(receipt)) return waiting;
    const want = expectedStep.kind === "reset" ? 0n : (expectedStep.amount ?? intent.totalCost);
    const asset = getAddress(intent.usdmAsset);
    let sawApproval = false;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== asset) continue;
      try {
        const d = decodeEventLog({ abi: ERC20_PAYMENT_ABI, data: log.data, topics: log.topics, strict: true });
        if (d.eventName !== "Approval" || sawApproval || getAddress(d.args.owner) !== signer ||
            getAddress(d.args.spender) !== registry || d.args.value !== want) {
          return waiting;
        }
        sawApproval = true;
      } catch { return waiting; }
    }
    return sawApproval ? { state: "confirmed", issuedIndex, proof: { ...baseProof, reverted: false } } : waiting;
  }

  if (!verifyOrderedLogs(receipt)) return { state: "mismatch", issuedIndex, reason: "transaction_mismatch" };
  if (expectedStep.kind === "register") {
    const expectedNameKey = sharedNameKeyFor(intent.namespaceId, intent.label);
    const expectedTokenId = sharedTokenIdFor(expectedNameKey, intent.generation);
    let reg: { expiry: bigint; tokenId: bigint; cost: bigint; primaryPrice: bigint; annualRenewalPrice: bigint; royaltyBps: number } | null = null;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== registry) continue;
      try {
        const d = decodeEventLog({ abi: MEMBER_PAYMENT_V5_ABI, data: log.data, topics: log.topics, strict: true });
        if (d.eventName !== "NameRegistered") continue;
        const a = d.args as unknown as {
          namespaceId: Hex; nameKey: Hex; label: string; tokenId: bigint; generation: bigint;
          recipient: Address; payer: Address; expiry: bigint; primaryPrice: bigint;
          annualRenewalPrice: bigint; royaltyBps: number; cost: bigint;
        };
        const royalty = Number(a.royaltyBps);
        const ok = a.namespaceId.toLowerCase() === intent.namespaceId.toLowerCase() &&
          a.nameKey.toLowerCase() === expectedNameKey.toLowerCase() && a.label === intent.label &&
          a.tokenId === expectedTokenId && a.tokenId === intent.tokenId && a.generation === intent.generation &&
          getAddress(a.recipient) === signer && getAddress(a.payer) === signer && a.cost <= intent.maxCost &&
          (intent.maxRenewalPrice === null || a.annualRenewalPrice <= intent.maxRenewalPrice) &&
          (intent.maxRoyaltyBps === null || royalty <= intent.maxRoyaltyBps);
        if (!ok || reg !== null) return { state: "mismatch", issuedIndex, reason: "transaction_mismatch" };
        reg = { expiry: a.expiry, tokenId: a.tokenId, cost: a.cost, primaryPrice: a.primaryPrice, annualRenewalPrice: a.annualRenewalPrice, royaltyBps: royalty };
      } catch { /* Ignore other registry events such as ERC-721 Transfer. */ }
    }
    if (!reg || sumUsdmDebits(receipt, intent.usdmAsset, signer, registry) !== reg.cost) {
      return { state: "mismatch", issuedIndex, reason: "transaction_mismatch" };
    }
    return {
      state: "confirmed",
      proof: {
        ...baseProof, reverted: false, newExpiry: reg.expiry, tokenId: reg.tokenId,
        executedCost: reg.cost, executedPrimaryPrice: reg.primaryPrice,
        executedAnnualRenewalPrice: reg.annualRenewalPrice, executedRoyaltyBps: reg.royaltyBps,
      },
    };
  }

  let ren: { expiry: bigint; cost: bigint } | null = null;
  const expectedNewExpiry = intent.expectedExpiry !== null ? intent.expectedExpiry + BigInt(intent.years) * intent.yearSeconds : intent.proposedExpiry;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== registry) continue;
    try {
      const d = decodeEventLog({ abi: MEMBER_PAYMENT_V5_ABI, data: log.data, topics: log.topics, strict: true });
      if (d.eventName !== "Renewed") continue;
      const a = d.args as unknown as { tokenId: bigint; expiry: bigint; payer: Address; cost: bigint };
      const ok = a.tokenId === intent.tokenId && getAddress(a.payer) === signer &&
        a.cost === intent.totalCost && a.cost <= intent.maxCost && a.expiry === expectedNewExpiry;
      if (!ok || ren !== null) return { state: "mismatch", issuedIndex, reason: "transaction_mismatch" };
      ren = { expiry: a.expiry, cost: a.cost };
    } catch { /* Ignore unrelated registry events. */ }
  }
  if (!ren || sumUsdmDebits(receipt, intent.usdmAsset, signer, registry) !== ren.cost) {
    return { state: "mismatch", issuedIndex, reason: "transaction_mismatch" };
  }
  return {
    state: "confirmed",
    proof: {
      ...baseProof, reverted: false, newExpiry: ren.expiry, tokenId: intent.tokenId,
      executedCost: ren.cost, executedAnnualRenewalPrice: intent.annualRenewalPrice, executedRoyaltyBps: intent.royaltyBps,
    },
  };
}
