// Small C3 on-chain ABI fragments, calldata encoders, eth_call simulation,
// error decoding, and canonical safe-block receipt verification.
// Encodes against the settled 5-argument SharedNameRegistryV5.renew signature
// (`renew(tokenId, years_, expectedExpiry, maxCost, deadline)`) where the
// contract enforces single renewal execution via `ExpiryMismatch`.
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
  isEarlyReceipt,
} from "../community/canonical-transaction.ts";
import { sharedNameKeyFor, sharedTokenIdFor } from "./v4-codec.ts";

export const HOLDER_BINDING_DISCLOSURE =
  "V5 renew verifies holder and recordVersion pre-sign only, not on-chain; an in-flight renewal can succeed if the name transfers before execution.";

export const BUY_PUBLICATION_DISCLOSURE =
  "A payment receipt alone never publishes a name; primary-handle selection remains a separate explicit action.";

export const MEMBER_PAYMENT_V5_ABI = [
  {
    type: "function",
    name: "register",
    stateMutability: "nonpayable",
    inputs: [
      { name: "namespaceId", type: "bytes32" },
      { name: "label", type: "string" },
      { name: "years_", type: "uint8" },
      { name: "recipient", type: "address" },
      { name: "maxCost", type: "uint256" },
      { name: "maxAnnualRenewalPrice", type: "uint256" },
      { name: "maxRoyaltyBps", type: "uint16" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [{ name: "tokenId", type: "uint256" }],
  },
  {
    type: "function",
    name: "renew",
    stateMutability: "nonpayable",
    inputs: [
      { name: "tokenId", type: "uint256" },
      { name: "years_", type: "uint8" },
      { name: "expectedExpiry", type: "uint64" },
      { name: "maxCost", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
    outputs: [],
  },
  {
    type: "function",
    name: "quotePaid",
    stateMutability: "view",
    inputs: [
      { name: "namespaceId", type: "bytes32" },
      { name: "label", type: "string" },
      { name: "years_", type: "uint8" },
    ],
    outputs: [
      {
        name: "q",
        type: "tuple",
        components: [
          { name: "generation", type: "uint64" },
          { name: "status", type: "uint8" },
          { name: "reservedFor", type: "address" },
          { name: "paymentToken", type: "address" },
          { name: "primaryPrice", type: "uint256" },
          { name: "annualRenewalPrice", type: "uint256" },
          { name: "totalCost", type: "uint256" },
          { name: "pirateFeeBps", type: "uint16" },
          { name: "royaltyBps", type: "uint16" },
          { name: "payee", type: "address" },
          { name: "authorityValidUntil", type: "uint64" },
          { name: "purchasable", type: "bool" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "reservedFor",
    stateMutability: "view",
    inputs: [
      { name: "namespaceId", type: "bytes32" },
      { name: "label", type: "string" },
    ],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "currentToken",
    stateMutability: "view",
    inputs: [
      { name: "namespaceId", type: "bytes32" },
      { name: "label", type: "string" },
    ],
    outputs: [
      { name: "tokenId", type: "uint256" },
      { name: "generation", type: "uint64" },
      { name: "status_", type: "uint8" },
    ],
  },
  {
    type: "function",
    name: "registrant",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "effectiveOwner",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "expiresAt",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "uint64" }],
  },
  {
    type: "function",
    name: "recordVersion",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "uint64" }],
  },
  {
    type: "function",
    name: "lockedRenewalPrice",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "lockedRoyaltyBps",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "uint16" }],
  },
  {
    type: "function",
    name: "namespaceOf",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "bytes32" }],
  },
  {
    type: "function",
    name: "paymentToken",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "address" }],
  },
  {
    type: "function",
    name: "YEAR",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "GRACE",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_REMAINING",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_PURCHASE_YEARS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "MAX_RENEWAL_YEARS",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "saleConfig",
    stateMutability: "view",
    inputs: [{ name: "namespaceId", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "operator", type: "address" },
          { name: "payee", type: "address" },
          { name: "pirateFeeBps", type: "uint16" },
          { name: "salesEnabled", type: "bool" },
          { name: "royaltyBps", type: "uint16" },
        ],
      },
    ],
  },
  {
    type: "function",
    name: "successor",
    stateMutability: "view",
    inputs: [{ name: "namespaceId", type: "bytes32" }],
    outputs: [
      {
        name: "",
        type: "tuple",
        components: [
          { name: "active", type: "address" },
          { name: "pending", type: "address" },
          { name: "activateAfter", type: "uint64" },
        ],
      },
    ],
  },
  {
    type: "event",
    name: "NameRegistered",
    anonymous: false,
    inputs: [
      { name: "namespaceId", type: "bytes32", indexed: true },
      { name: "nameKey", type: "bytes32", indexed: true },
      { name: "label", type: "string", indexed: false },
      { name: "tokenId", type: "uint256", indexed: true },
      { name: "generation", type: "uint64", indexed: false },
      { name: "recipient", type: "address", indexed: false },
      { name: "payer", type: "address", indexed: false },
      { name: "expiry", type: "uint64", indexed: false },
      { name: "primaryPrice", type: "uint256", indexed: false },
      { name: "annualRenewalPrice", type: "uint256", indexed: false },
      { name: "royaltyBps", type: "uint16", indexed: false },
      { name: "cost", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Renewed",
    anonymous: false,
    inputs: [
      { name: "tokenId", type: "uint256", indexed: true },
      { name: "expiry", type: "uint64", indexed: false },
      { name: "payer", type: "address", indexed: true },
      { name: "cost", type: "uint256", indexed: false },
    ],
  },
  {
    type: "error",
    name: "ExpiryMismatch",
    inputs: [
      { name: "current", type: "uint64" },
      { name: "expected", type: "uint64" },
    ],
  },
  { type: "error", name: "Unavailable", inputs: [] },
  { type: "error", name: "Reserved", inputs: [{ name: "recipient", type: "address" }] },
  {
    type: "error",
    name: "CostAboveMax",
    inputs: [
      { name: "cost", type: "uint256" },
      { name: "maxCost", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "RenewalPriceAboveMax",
    inputs: [
      { name: "annualRenewalPrice", type: "uint256" },
      { name: "maxAnnualRenewalPrice", type: "uint256" },
    ],
  },
  {
    type: "error",
    name: "RoyaltyAboveMax",
    inputs: [
      { name: "royaltyBps", type: "uint16" },
      { name: "maxRoyaltyBps", type: "uint16" },
    ],
  },
  { type: "error", name: "DeadlinePassed", inputs: [] },
  { type: "error", name: "NotRenewable", inputs: [{ name: "status", type: "uint8" }] },
  { type: "error", name: "TermTooLong", inputs: [] },
  { type: "error", name: "InvalidYears", inputs: [] },
  { type: "error", name: "SalesDisabled", inputs: [] },
  { type: "error", name: "NotForSale", inputs: [] },
  { type: "error", name: "AuthorityUnavailable", inputs: [] },
  { type: "error", name: "NamespaceMoved", inputs: [{ name: "successor", type: "address" }] },
  { type: "error", name: "SafeERC20FailedOperation", inputs: [{ name: "token", type: "address" }] },
] as const satisfies Abi;

export const ERC20_PAYMENT_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "event",
    name: "Approval",
    anonymous: false,
    inputs: [
      { name: "owner", type: "address", indexed: true },
      { name: "spender", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Transfer",
    anonymous: false,
    inputs: [
      { name: "from", type: "address", indexed: true },
      { name: "to", type: "address", indexed: true },
      { name: "value", type: "uint256", indexed: false },
    ],
  },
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
}

export function encodeResetStep(
  chainId: number,
  signerWallet: Address,
  usdmAsset: Address,
  registry: Address,
  currentAllowance: bigint,
): UnsignedPaymentStep {
  return {
    kind: "reset",
    chainId,
    from: getAddress(signerWallet),
    to: getAddress(usdmAsset),
    data: encodeFunctionData({
      abi: ERC20_PAYMENT_ABI,
      functionName: "approve",
      args: [getAddress(registry), 0n],
    }),
    value: "0x0",
    expectedAllowance: currentAllowance,
    amount: 0n,
  };
}

export function encodeApproveStep(
  chainId: number,
  signerWallet: Address,
  usdmAsset: Address,
  registry: Address,
  amount: bigint,
  currentAllowance: bigint,
): UnsignedPaymentStep {
  return {
    kind: "approve",
    chainId,
    from: getAddress(signerWallet),
    to: getAddress(usdmAsset),
    data: encodeFunctionData({
      abi: ERC20_PAYMENT_ABI,
      functionName: "approve",
      args: [getAddress(registry), amount],
    }),
    value: "0x0",
    expectedAllowance: currentAllowance,
    amount,
  };
}

export function encodeRegisterStep(intent: MemberPaymentIntentRecord): UnsignedPaymentStep {
  if (intent.action !== "buy" || intent.maxRenewalPrice === null || intent.maxRoyaltyBps === null) {
    throw new Error("invalid_buy_intent");
  }
  return {
    kind: "register",
    chainId: intent.chainId,
    from: getAddress(intent.signerWallet),
    to: getAddress(intent.registry),
    data: encodeFunctionData({
      abi: MEMBER_PAYMENT_V5_ABI,
      functionName: "register",
      args: [
        intent.namespaceId,
        intent.label,
        intent.years,
        getAddress(intent.signerWallet),
        intent.maxCost,
        intent.maxRenewalPrice,
        intent.maxRoyaltyBps,
        intent.deadline,
      ],
    }),
    value: "0x0",
    amount: intent.totalCost,
  };
}

export function encodeRenewStep(intent: MemberPaymentIntentRecord): UnsignedPaymentStep {
  if (intent.action !== "renew" || intent.expectedExpiry === null) {
    throw new Error("invalid_renew_intent");
  }
  return {
    kind: "renew",
    chainId: intent.chainId,
    from: getAddress(intent.signerWallet),
    to: getAddress(intent.registry),
    data: encodeFunctionData({
      abi: MEMBER_PAYMENT_V5_ABI,
      functionName: "renew",
      args: [
        intent.tokenId,
        intent.years,
        intent.expectedExpiry,
        intent.maxCost,
        intent.deadline,
      ],
    }),
    value: "0x0",
    amount: intent.totalCost,
  };
}

export type DecodedSimulationFailure =
  | { kind: "expiry_mismatch"; currentExpiry: bigint; expectedExpiry: bigint }
  | { kind: "unavailable" }
  | { kind: "reserved"; reservedFor: Address }
  | { kind: "deadline_expired" }
  | { kind: "terms_changed"; errorName: string }
  | { kind: "not_renewable"; status: number }
  | { kind: "term_too_long" }
  | { kind: "namespace_moved"; successor: Address }
  | { kind: "reverted"; errorName: string };

function extractRevertHex(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object") {
      const obj = current as { data?: unknown; cause?: unknown };
      if (typeof obj.data === "string" && /^0x[0-9a-fA-F]{8,}$/.test(obj.data)) {
        return obj.data as Hex;
      }
      if (obj.data && typeof obj.data === "object" && "data" in obj.data) {
        const nested = (obj.data as { data?: unknown }).data;
        if (typeof nested === "string" && /^0x[0-9a-fA-F]{8,}$/.test(nested)) {
          return nested as Hex;
        }
      }
      current = obj.cause;
      continue;
    }
    break;
  }
  return null;
}

export function decodeSimulationFailure(error: unknown): DecodedSimulationFailure | null {
  const hex = extractRevertHex(error);
  if (!hex) return null;
  try {
    const decoded = decodeErrorResult({ abi: MEMBER_PAYMENT_V5_ABI, data: hex });
    switch (decoded.errorName) {
      case "ExpiryMismatch": {
        const [currentExpiry, expectedExpiry] = decoded.args as readonly [bigint, bigint];
        return { kind: "expiry_mismatch", currentExpiry, expectedExpiry };
      }
      case "Unavailable":
        return { kind: "unavailable" };
      case "Reserved": {
        const [reservedFor] = decoded.args as readonly [Address];
        return { kind: "reserved", reservedFor: getAddress(reservedFor) };
      }
      case "DeadlinePassed":
        return { kind: "deadline_expired" };
      case "CostAboveMax":
      case "RenewalPriceAboveMax":
      case "RoyaltyAboveMax":
        return { kind: "terms_changed", errorName: decoded.errorName };
      case "NotRenewable": {
        const [status] = decoded.args as readonly [number];
        return { kind: "not_renewable", status };
      }
      case "TermTooLong":
      case "InvalidYears":
        return { kind: "term_too_long" };
      case "NamespaceMoved": {
        const [successor] = decoded.args as readonly [Address];
        return { kind: "namespace_moved", successor: getAddress(successor) };
      }
      default:
        return { kind: "reverted", errorName: decoded.errorName };
    }
  } catch {
    return { kind: "reverted", errorName: "unknown_revert" };
  }
}

export async function simulateUnsignedStep(
  latestClient: PublicClient,
  latestBlockHash: Hex,
  intent: MemberPaymentIntentRecord,
  step: UnsignedPaymentStep,
): Promise<{ ok: true } | { ok: false; failure: DecodedSimulationFailure }> {
  try {
    const result = (await latestClient.request({
      method: "eth_call",
      params: [
        { from: step.from, to: step.to, data: step.data, value: "0x0" },
        { blockHash: latestBlockHash, requireCanonical: true },
      ],
    } as never)) as Hex;

    if (step.kind === "register") {
      const tokenId = decodeFunctionResult({
        abi: MEMBER_PAYMENT_V5_ABI,
        functionName: "register",
        data: result,
      });
      const expectedTokenId = sharedTokenIdFor(
        sharedNameKeyFor(intent.namespaceId, intent.label),
        intent.generation,
      );
      if (tokenId !== expectedTokenId || tokenId !== intent.tokenId) {
        return { ok: false, failure: { kind: "terms_changed", errorName: "token_id_mismatch" } };
      }
      return { ok: true };
    }

    if (step.kind === "renew") {
      if (result !== "0x") {
        return { ok: false, failure: { kind: "reverted", errorName: "unexpected_return_data" } };
      }
      return { ok: true };
    }

    // ERC-20 approve may return empty `0x` (non-standard) or ABI-encoded `true`.
    if (result === "0x") return { ok: true };
    const approved = decodeFunctionResult({
      abi: ERC20_PAYMENT_ABI,
      functionName: "approve",
      data: result,
    });
    if (!approved) {
      return { ok: false, failure: { kind: "reverted", errorName: "approve_returned_false" } };
    }
    return { ok: true };
  } catch (error) {
    const decoded = decodeSimulationFailure(error);
    if (decoded) return { ok: false, failure: decoded };
    throw error;
  }
}

export async function isPinCanonicalAtSafe(
  safeClient: PublicClient,
  safeHeadNumber: bigint,
  blockNumber: bigint,
  blockHash: Hex,
): Promise<boolean> {
  if (blockNumber > safeHeadNumber) return false;
  try {
    const block = await safeClient.getBlock({ blockNumber });
    return block.number === blockNumber && block.hash.toLowerCase() === blockHash.toLowerCase();
  } catch {
    return false;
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
    if (
      log.removed ||
      log.transactionHash.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      log.transactionIndex !== receipt.transactionIndex ||
      log.blockHash.toLowerCase() !== receipt.blockHash.toLowerCase() ||
      log.blockNumber !== receipt.blockNumber ||
      log.logIndex <= prev
    ) {
      return false;
    }
    prev = log.logIndex;
  }
  return true;
}

function sumUsdmDebits(
  receipt: TransactionReceipt,
  usdmAsset: Address,
  payer: Address,
  registry: Address,
): bigint {
  const asset = getAddress(usdmAsset);
  const sender = getAddress(payer);
  const recipient = getAddress(registry);
  let total = 0n;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== asset) continue;
    try {
      const decoded = decodeEventLog({
        abi: ERC20_PAYMENT_ABI,
        data: log.data,
        topics: log.topics,
        strict: true,
      });
      if (
        decoded.eventName === "Transfer" &&
        getAddress(decoded.args.from) === sender &&
        getAddress(decoded.args.to) === recipient
      ) {
        total += decoded.args.value;
      }
    } catch {
      // Ignore unrelated ERC-20 logs (e.g., Approval) when summing Transfer debits.
    }
  }
  return total;
}

export async function verifyCanonicalStepReceipt(
  safeClient: PublicClient,
  safeHeadNumber: bigint,
  intent: MemberPaymentIntentRecord,
  expectedStep: UnsignedPaymentStep,
  txHash: Hex,
): Promise<CanonicalReceiptOutcome> {
  let receipt: TransactionReceipt | null = null;
  try {
    receipt = await safeClient.getTransactionReceipt({ hash: txHash });
  } catch {
    return { state: "waiting", reason: "receipt_unconfirmed" };
  }
  if (!receipt || isEarlyReceipt(receipt) || receipt.blockNumber > safeHeadNumber) {
    return { state: "waiting", reason: "receipt_unconfirmed" };
  }

  let matched: Awaited<ReturnType<typeof canonicalReceiptTransaction>>;
  try {
    matched = await canonicalReceiptTransaction(safeClient, {
      hash: txHash,
      receipt,
      head: safeHeadNumber,
    });
  } catch (error) {
    if (error instanceof CanonicalTransactionError) {
      return { state: "waiting", reason: "receipt_unconfirmed" };
    }
    throw error;
  }

  const { transaction: tx } = matched;
  const txTo = tx.to ? getAddress(tx.to) : zeroAddress;
  const txFrom = getAddress(tx.from);
  const chainMatches = tx.chainId === undefined || tx.chainId === expectedStep.chainId;
  if (
    !chainMatches ||
    txFrom !== getAddress(expectedStep.from) ||
    txTo !== getAddress(expectedStep.to) ||
    tx.value !== 0n ||
    tx.input.toLowerCase() !== expectedStep.data.toLowerCase()
  ) {
    return { state: "mismatch", reason: "transaction_mismatch" };
  }

  if (receipt.status !== "success") {
    return {
      state: "reverted",
      proof: {
        stepKind: expectedStep.kind,
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        transactionIndex: receipt.transactionIndex,
        txHash,
        reverted: true,
      },
    };
  }

  if (!verifyOrderedLogs(receipt)) {
    return { state: "mismatch", reason: "transaction_mismatch" };
  }

  if (expectedStep.kind === "reset" || expectedStep.kind === "approve") {
    const wantAmount = expectedStep.kind === "reset" ? 0n : (expectedStep.amount ?? intent.totalCost);
    const asset = getAddress(intent.usdmAsset);
    let sawApproval = false;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== asset) continue;
      try {
        const decoded = decodeEventLog({
          abi: ERC20_PAYMENT_ABI,
          data: log.data,
          topics: log.topics,
          strict: true,
        });
        if (
          decoded.eventName === "Approval" &&
          getAddress(decoded.args.owner) === getAddress(intent.signerWallet) &&
          getAddress(decoded.args.spender) === getAddress(intent.registry) &&
          decoded.args.value === wantAmount
        ) {
          sawApproval = true;
        }
      } catch {
        return { state: "mismatch", reason: "transaction_mismatch" };
      }
    }
    if (!sawApproval) {
      return { state: "mismatch", reason: "transaction_mismatch" };
    }
    return {
      state: "confirmed",
      proof: {
        stepKind: expectedStep.kind,
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        transactionIndex: receipt.transactionIndex,
        txHash,
        reverted: false,
      },
    };
  }

  const registry = getAddress(intent.registry);
  if (expectedStep.kind === "register") {
    const expectedNameKey = sharedNameKeyFor(intent.namespaceId, intent.label);
    const expectedTokenId = sharedTokenIdFor(expectedNameKey, intent.generation);
    let matchedReg: { expiry: bigint; tokenId: bigint; cost: bigint } | null = null;
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== registry) continue;
      try {
        const decoded = decodeEventLog({
          abi: MEMBER_PAYMENT_V5_ABI,
          data: log.data,
          topics: log.topics,
          strict: true,
        });
        if (decoded.eventName === "NameRegistered") {
          const a = decoded.args;
          const ok =
            a.namespaceId.toLowerCase() === intent.namespaceId.toLowerCase() &&
            a.nameKey.toLowerCase() === expectedNameKey.toLowerCase() &&
            a.label === intent.label &&
            a.tokenId === expectedTokenId &&
            a.tokenId === intent.tokenId &&
            a.generation === intent.generation &&
            getAddress(a.recipient) === getAddress(intent.signerWallet) &&
            getAddress(a.payer) === getAddress(intent.signerWallet) &&
            a.cost <= intent.maxCost &&
            (intent.maxRenewalPrice === null || a.annualRenewalPrice <= intent.maxRenewalPrice) &&
            (intent.maxRoyaltyBps === null || a.royaltyBps <= intent.maxRoyaltyBps);
          if (!ok || matchedReg !== null) {
            return { state: "mismatch", reason: "transaction_mismatch" };
          }
          matchedReg = { expiry: a.expiry, tokenId: a.tokenId, cost: a.cost };
        }
      } catch {
        // Ignore other registry events such as ERC-721 Transfer.
      }
    }
    if (!matchedReg) {
      return { state: "mismatch", reason: "transaction_mismatch" };
    }
    const debited = sumUsdmDebits(receipt, intent.usdmAsset, intent.signerWallet, intent.registry);
    if (debited !== matchedReg.cost) {
      return { state: "mismatch", reason: "transaction_mismatch" };
    }
    return {
      state: "confirmed",
      proof: {
        stepKind: "register",
        blockNumber: receipt.blockNumber,
        blockHash: receipt.blockHash,
        transactionIndex: receipt.transactionIndex,
        txHash,
        reverted: false,
        newExpiry: matchedReg.expiry,
        tokenId: matchedReg.tokenId,
      },
    };
  }

  // Renew receipt verification: use the Renewed event's `expiry` for this executed step
  // even if another valid term follows later in the same or a subsequent block.
  let matchedRenew: { expiry: bigint; cost: bigint } | null = null;
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== registry) continue;
    try {
      const decoded = decodeEventLog({
        abi: MEMBER_PAYMENT_V5_ABI,
        data: log.data,
        topics: log.topics,
        strict: true,
      });
      if (decoded.eventName === "Renewed") {
        const a = decoded.args;
        const expectedNewExpiry =
          intent.expectedExpiry !== null
            ? intent.expectedExpiry + BigInt(intent.years) * intent.yearSeconds
            : intent.proposedExpiry;
        const ok =
          a.tokenId === intent.tokenId &&
          getAddress(a.payer) === getAddress(intent.signerWallet) &&
          a.cost === intent.totalCost &&
          a.cost <= intent.maxCost &&
          a.expiry === expectedNewExpiry;
        if (!ok || matchedRenew !== null) {
          return { state: "mismatch", reason: "transaction_mismatch" };
        }
        matchedRenew = { expiry: a.expiry, cost: a.cost };
      }
    } catch {
      // Ignore unrelated registry events.
    }
  }
  if (!matchedRenew) {
    return { state: "mismatch", reason: "transaction_mismatch" };
  }
  const debited = sumUsdmDebits(receipt, intent.usdmAsset, intent.signerWallet, intent.registry);
  if (debited !== matchedRenew.cost) {
    return { state: "mismatch", reason: "transaction_mismatch" };
  }
  return {
    state: "confirmed",
    proof: {
      stepKind: "renew",
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      transactionIndex: receipt.transactionIndex,
      txHash,
      reverted: false,
      newExpiry: matchedRenew.expiry,
      tokenId: intent.tokenId,
    },
  };
}
