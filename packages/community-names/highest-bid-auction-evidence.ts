// V5 highest-bid auction contract verification, calldata encoding, pinned eth_call simulation,
// 3-state safe pin checks, and canonical safe receipt & USDm balance-delta verification.
import { readFileSync } from "node:fs";
import {
  decodeErrorResult, decodeEventLog, decodeFunctionData, decodeFunctionResult, encodeFunctionData, getAddress, hexToBytes, keccak256, numberToHex, pad, parseAbi,
  stringToHex, toEventSelector, zeroAddress, type Abi, type Address, type Hex, type Log, type RpcLog, type TransactionReceipt,
} from "viem";
import { CanonicalTransactionError, type CanonicalTransactionMatch, canonicalReceiptTransaction, isBlockHash, isEarlyReceipt } from "../community/canonical-transaction.ts";
import type { BidObservation, ConfirmedHighestBidStep, ExecutedHighestBidTerms, HighestBidPin, HighestBidStepKind, StoredHighestBidIntent } from "./highest-bid-auction-store.ts";
import { checkReceiptPin } from "./receipt-pin.ts";
import { requireNonzeroAddress, requireV4 } from "./v4-codec.ts";
import { PinnedV4Reader, sharedRegistryV4Abi, type verifySharedSourceV4 } from "./v4-source.ts";

export interface OwnedHighestBidAuctionArtifact {
  readonly schema: "pirate.shared-highest-bid-auction-v5-owned-artifact/1";
  readonly provenance: { readonly repository: string; readonly commit: string; readonly tree: string; readonly note: string };
  readonly protocolVersion: 5;
  readonly build: { readonly sourceSha256: string; readonly abiSha256: string; readonly initCodeSha256: string; readonly runtimeTemplateSha256: string; readonly initCodeBytes: number; readonly runtimeBytes: number };
  readonly immutables: { readonly registryOffsets: readonly number[]; readonly paymentTokenOffsets: readonly number[]; readonly minBidIncrementOffsets: readonly number[] };
  readonly sizes: { readonly initCodeBytes: number; readonly runtimeBytes: number };
  readonly initCode: Hex; readonly runtimeTemplate: Hex; readonly abi: Abi;
}

const rawArtifact = JSON.parse(readFileSync(new URL("../../fixtures/hns-v5-highest-bid-auction-artifact.json", import.meta.url), "utf8")) as OwnedHighestBidAuctionArtifact;
export const v5HighestBidAuctionArtifact: Readonly<OwnedHighestBidAuctionArtifact> = Object.freeze(rawArtifact);
export const sharedHighestBidAuctionV5Abi: Abi = rawArtifact.abi;
export const sharedHighestBidAuctionV5InitCode: Hex = rawArtifact.initCode;
export const sharedHighestBidAuctionV5Build = Object.freeze({ ...rawArtifact.build });

export const ERC20_MIN_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)", "function balanceOf(address owner) view returns (uint256)",
  "function decimals() view returns (uint8)", "function approve(address spender, uint256 amount) returns (bool)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)", "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const MAX_SELL_PRICE = 5n * ((1n << 128n) - 1n);
export const EXTENSION_WINDOW = 600n, MAX_EXTENSION = 86_400n, SETTLE_WINDOW = 604_800n, MAX_UINT64 = (1n << 64n) - 1n, YEAR_SECONDS = 31_536_000n;
export const LOT_STATUS = { None: 0, Active: 1, Settled: 2, Cancelled: 3, Refunded: 4 } as const;
export type LotStatusCode = (typeof LOT_STATUS)[keyof typeof LOT_STATUS];
export type VerifiedV5Source = Awaited<ReturnType<typeof verifySharedSourceV4>>;
export type UnsignedAuctionCall = { readonly chainId: number; readonly from: Address; readonly to: Address; readonly data: Hex; readonly value: "0x0" };

export type OnChainHighestBidLot = {
  readonly lotId: bigint; readonly namespaceId: Hex; readonly labelHash: Hex; readonly label: string;
  readonly years: number; readonly maxRoyaltyBps: number; readonly winnerMaxRoyaltyBps: number;
  readonly status: LotStatusCode; readonly startTime: bigint; readonly originalEndTime: bigint;
  readonly endTime: bigint; readonly hardEndTime: bigint; readonly bindingRevision: bigint;
  readonly expectedGeneration: bigint; readonly bidCount: bigint; readonly authorizationHash: Hex;
  readonly lotHash: Hex; readonly highestBidder: Address; readonly highestRecipient: Address;
  readonly startPrice: bigint; readonly highestBid: bigint; readonly maxRenewalPrice: bigint; readonly winnerMaxRenewalPrice: bigint;
};
export type HighestBidLotDisplayStatus = "active" | "ended_unsettled" | "ended_refundable" | "sold" | "not_sold" | "cancelled" | "refunded";
export type ListedHighestBidLot = {
  readonly lotId: bigint; readonly lotHash: Hex; readonly tld: string; readonly namespaceId: Hex;
  readonly label: string; readonly labelHash: Hex; readonly years: number; readonly status: HighestBidLotDisplayStatus;
  readonly startPrice: bigint; readonly minBidIncrement: bigint; readonly minNextBid: bigint;
  readonly highestBid: bigint; readonly highestBidder: Address; readonly highestRecipient: Address;
  readonly bidCount: bigint; readonly startTime: bigint; readonly originalEndTime: bigint;
  readonly endTime: bigint; readonly hardEndTime: bigint; readonly settleDeadline: bigint;
  readonly maxRenewalPrice: bigint; readonly maxRoyaltyBps: number;
  readonly winnerMaxRenewalPrice: bigint; readonly winnerMaxRoyaltyBps: number;
  readonly settledPrice?: bigint; readonly settledTokenId?: bigint;
};

const COMBINED_ERROR_ABI: Abi = [...sharedHighestBidAuctionV5Abi, ...sharedRegistryV4Abi, ...ERC20_MIN_ABI];
const LOT_CREATED_SELECTOR = toEventSelector(sharedHighestBidAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotCreated") as never);
const LOT_SETTLED_SELECTOR = toEventSelector(sharedHighestBidAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotSettled") as never);
const BID_PLACED_SELECTOR = toEventSelector(sharedHighestBidAuctionV5Abi.find((i) => i.type === "event" && i.name === "BidPlaced") as never);
export const decodeUint256Result = (abi: Abi, functionName: string, data: Hex): bigint => BigInt(decodeFunctionResult({ abi, functionName, data }) as bigint);
const ERROR_NAME_MAP: Record<string, string> = {
  InvalidRegistry: "invalid_registry", InvalidPaymentToken: "invalid_payment_token", Unauthorized: "unauthorized",
  InvalidParams: "invalid_params", LotAlreadyActive: "lot_already_active", LotNotActive: "lot_not_active",
  LotMismatch: "lot_mismatch", LotInvalidated: "lot_invalidated", AuctionWindow: "auction_window",
  DeadlinePassed: "deadline_passed", InvalidRecipient: "invalid_recipient", AlreadyHighestBidder: "already_highest_bidder",
  BidTooLow: "bid_too_low", UnexpectedDeposit: "unexpected_deposit", BidsAlreadyPlaced: "bids_already_placed",
  NoBidsPlaced: "no_bids_placed", NoRefundAvailable: "no_refund_available", LotNotInvalidated: "lot_not_invalidated",
  SettlementWindowExpired: "settlement_window_expired", CapExceeded: "cap_exceeded", SellerNotApproved: "seller_not_approved",
  SalesDisabled: "sales_disabled", AuthorityUnavailable: "authority_unavailable", NamespaceMoved: "namespace_moved",
  NotReservedForAuction: "not_reserved_for_auction", LabelNotLockedForAuction: "label_not_locked_for_auction", LabelNotAvailable: "label_not_available",
};

export function computeExpectedHighestBidRuntimeCodeHash(registry: Address, paymentToken: Address, minBidIncrement: bigint): Hex {
  const bytes = new Uint8Array(hexToBytes(rawArtifact.runtimeTemplate));
  const patch = (offsets: readonly number[], value: Hex) => { const w = hexToBytes(pad(value, { size: 32 })); for (const o of offsets) bytes.set(w, o); };
  patch(rawArtifact.immutables.registryOffsets, getAddress(registry));
  patch(rawArtifact.immutables.paymentTokenOffsets, getAddress(paymentToken));
  patch(rawArtifact.immutables.minBidIncrementOffsets, numberToHex(minBidIncrement, { size: 32 }));
  return keccak256(bytes).toLowerCase() as Hex;
}

export async function verifyHighestBidAuctionContract(
  verified: { source: VerifiedV5Source["source"]; reader: Pick<PinnedV4Reader, "getCode" | "read"> }, auctionAddress: Address,
) {
  const auction = requireNonzeroAddress(auctionAddress, "invalid_auction_address"), code = await verified.reader.getCode(auction);
  requireV4(typeof code === "string" && code.length > 2 && code !== "0x", "auction_code_empty", "auction has no bytecode");
  const [boundRegistry, boundToken, minBidIncrement, paymentTokenDecimals] = (await Promise.all([
    verified.reader.read(auction, sharedHighestBidAuctionV5Abi, "registry"), verified.reader.read(auction, sharedHighestBidAuctionV5Abi, "paymentToken"),
    verified.reader.read(auction, sharedHighestBidAuctionV5Abi, "minBidIncrement"), verified.reader.read(verified.source.constructor.paymentToken, ERC20_MIN_ABI, "decimals"),
  ])) as [Address, Address, bigint, number];
  requireV4(getAddress(boundRegistry) === verified.source.registry, "auction_registry_mismatch", "auction registry mismatch");
  requireV4(getAddress(boundToken) === verified.source.constructor.paymentToken, "auction_token_mismatch", "auction paymentToken mismatch");
  const decimals = Number(paymentTokenDecimals), increment = BigInt(minBidIncrement), actualHash = keccak256(code as Hex).toLowerCase() as Hex;
  requireV4(Number.isSafeInteger(decimals) && decimals >= 0 && decimals <= 18, "invalid_payment_token_decimals", "decimals out of range");
  requireV4(increment === 5n * (10n ** BigInt(decimals)), "auction_increment_mismatch", "minBidIncrement mismatch");
  requireV4(actualHash === computeExpectedHighestBidRuntimeCodeHash(boundRegistry, boundToken, increment), "auction_bytecode_mismatch", "auction runtimeCodeHash mismatch");
  return { auction, paymentToken: verified.source.constructor.paymentToken, paymentTokenDecimals: decimals, minBidIncrement: increment, runtimeCodeHash: actualHash };
}

const mkCall = (chainId: number, from: Address, to: Address, abi: Abi, functionName: string, args: readonly unknown[]): UnsignedAuctionCall => ({
  chainId, from: getAddress(from), to: getAddress(to), value: "0x0", data: encodeFunctionData({ abi, functionName, args }),
});
export const encodeCreateLotCall = (auction: Address, chainId: number, from: Address, p: { namespaceId: Hex; label: string; years: number; startPrice: bigint; startTime: bigint; endTime: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number }) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, "createLot", [p.namespaceId, p.label, p.years, p.startPrice, p.startTime, p.endTime, p.maxRenewalPrice, p.maxRoyaltyBps]);
export const encodeCancelLotCall = (auction: Address, chainId: number, from: Address, lotId: bigint, expectedLotHash: Hex) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, "cancelLot", [lotId, expectedLotHash]);
export const encodeAllowanceCall = (paymentToken: Address, chainId: number, from: Address, auction: Address, amount: bigint) =>
  mkCall(chainId, from, paymentToken, ERC20_MIN_ABI, "approve", [getAddress(auction), amount]);
export const encodeBidCall = (auction: Address, chainId: number, from: Address, p: { lotId: bigint; expectedLotHash: Hex; recipient: Address; amount: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number; deadline: bigint }) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, "bid", [p.lotId, p.expectedLotHash, getAddress(p.recipient), p.amount, p.maxRenewalPrice, p.maxRoyaltyBps, p.deadline]);
export const encodeSettleCall = (auction: Address, chainId: number, from: Address, lotId: bigint, mode: "settle" | "settleTo", recipient: Address) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, mode, mode === "settleTo" ? [lotId, getAddress(recipient)] : [lotId]);
export const encodeRefundExpiredCall = (auction: Address, chainId: number, from: Address, lotId: bigint, mode: "refundExpired" | "refundExpiredTo", to: Address | null) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, mode, mode === "refundExpiredTo" ? [lotId, getAddress(to!)] : [lotId]);
export const encodeClaimRefundCall = (auction: Address, chainId: number, from: Address, to: Address) =>
  mkCall(chainId, from, auction, sharedHighestBidAuctionV5Abi, "claimRefund", [getAddress(to)]);

export async function readHighestBidLot(reader: Pick<PinnedV4Reader, "read">, auction: Address, lotId: bigint): Promise<OnChainHighestBidLot> {
  return decodeLot(lotId, await reader.read(auction, sharedHighestBidAuctionV5Abi, "getLot", [lotId]));
}

function decodeLot(lotId: bigint, result: unknown): OnChainHighestBidLot {
  const r = result as Record<string, unknown>;
  return {
    lotId, namespaceId: String(r.namespaceId).toLowerCase() as Hex, labelHash: String(r.labelHash).toLowerCase() as Hex, label: String(r.label),
    years: Number(r.years_), maxRoyaltyBps: Number(r.maxRoyaltyBps), winnerMaxRoyaltyBps: Number(r.winnerMaxRoyaltyBps),
    status: Number(r.status) as LotStatusCode, startTime: BigInt(r.startTime as bigint), originalEndTime: BigInt(r.originalEndTime as bigint),
    endTime: BigInt(r.endTime as bigint), hardEndTime: BigInt(r.hardEndTime as bigint), bindingRevision: BigInt(r.bindingRevision as bigint),
    expectedGeneration: BigInt(r.expectedGeneration as bigint), bidCount: BigInt(r.bidCount as bigint),
    authorizationHash: String(r.authorizationHash).toLowerCase() as Hex, lotHash: String(r.lotHash).toLowerCase() as Hex,
    highestBidder: getAddress(r.highestBidder as Address), highestRecipient: getAddress(r.highestRecipient as Address),
    startPrice: BigInt(r.startPrice as bigint), highestBid: BigInt(r.highestBid as bigint),
    maxRenewalPrice: BigInt(r.maxRenewalPrice as bigint), winnerMaxRenewalPrice: BigInt(r.winnerMaxRenewalPrice as bigint),
  };
}

async function lotAtHash(reader: PinnedV4Reader, auction: Address, lotId: bigint, blockHash: Hex) {
  requireV4(isBlockHash(blockHash), "auction_pin_changed");
  const abi = sharedHighestBidAuctionV5Abi;
  const data = encodeFunctionData({ abi, functionName: "getLot", args: [lotId] });
  const raw = await reader.client.request({ method: "eth_call", params: [
    { to: auction, data }, { blockHash, requireCanonical: true },
  ] } as never) as Hex;
  return decodeLot(lotId, decodeFunctionResult({ abi, functionName: "getLot", data: raw }));
}

async function scanAuctionLogs(reader: PinnedV4Reader, auction: Address, fromBlock: bigint, topics: readonly unknown[]) {
  const out: Array<{ topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex }> = [];
  for (let start = fromBlock; start <= reader.block.number; start += 10_000n) {
    const end = start + 9_999n < reader.block.number ? start + 9_999n : reader.block.number;
    const raw = (await reader.client.request({ method: "eth_getLogs", params: [{ address: auction, topics, fromBlock: numberToHex(start), toBlock: numberToHex(end) }] } as never)) as Array<{ removed?: boolean; topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex }>;
    for (const log of raw) if (!log.removed) out.push(log);
  }
  return out;
}

export async function findHighestBidLotSettledAtSafe(reader: PinnedV4Reader, auction: Address, fromBlock: bigint, lotId?: bigint) {
  const out = new Map<bigint, { tokenId: bigint; recipient: Address; price: bigint }>();
  if (fromBlock > reader.block.number) return out;
  const topics = lotId !== undefined ? [LOT_SETTLED_SELECTOR, pad(numberToHex(lotId), { size: 32 })] : [LOT_SETTLED_SELECTOR];
  for (const log of await scanAuctionLogs(reader, auction, fromBlock, topics)) {
    const d = decodeEventLog({ abi: sharedHighestBidAuctionV5Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
    if (d.eventName === "LotSettled") {
      const a = d.args as unknown as { lotId: bigint; tokenId: bigint; recipient: Address; price: bigint };
      out.set(BigInt(a.lotId), { tokenId: BigInt(a.tokenId), recipient: getAddress(a.recipient), price: BigInt(a.price) });
    }
  }
  return out;
}

function tryDecode(log: Log, target: Address, abi: Abi) {
  if (getAddress(log.address) !== target) return null;
  try { return decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true }); } catch { return null; }
}

function tokenMovement(logs: readonly Log[], token: Address) {
  const transfers: Array<{ from: Address; to: Address; value: bigint }> = [];
  for (const log of logs) {
    const d = tryDecode(log, token, ERC20_MIN_ABI);
    if (d?.eventName === "Transfer") {
      const t = d.args as unknown as { from: Address; to: Address; value: bigint };
      transfers.push({ from: getAddress(t.from), to: getAddress(t.to), value: t.value });
    }
  }
  const netDelta = (addr: Address) => transfers.reduce((s, t) => s + (t.to === addr ? t.value : 0n) - (t.from === addr ? t.value : 0n), 0n);
  return { transfers, netDelta };
}

// Apply the same deposit and refund checks to supplied hashes and recovered bids.
function bidPayment(logs: readonly Log[], auction: Address, { transfers, netDelta }: ReturnType<typeof tokenMovement>) {
  let bid: BidEv | undefined, refund: RefAmtEv | undefined, paid = false;
  for (const log of logs) {
    const event = tryDecode(log, auction, sharedHighestBidAuctionV5Abi);
    if (event?.eventName === "BidPlaced") {
      if (bid) return null;
      bid = event.args as unknown as BidEv;
    } else if (event?.eventName === "RefundPaid" || event?.eventName === "RefundCredited") {
      if (refund) return null;
      refund = event.args as unknown as RefAmtEv;
      paid = event.eventName === "RefundPaid";
    }
  }
  if (!bid || bid.amount <= 0n) return null;
  const bidder = getAddress(bid.bidder), amount = bid.amount;
  const paidAmount = paid && refund ? refund.amount : 0n;
  if (refund && (refund.lotId !== bid.lotId || refund.amount <= 0n || getAddress(refund.bidder) === bidder ||
    netDelta(getAddress(refund.bidder)) !== paidAmount)) return null;
  if (!transfers.some((t) => t.from === bidder && t.to === auction && t.value === amount) ||
    netDelta(bidder) !== -bid.amount || netDelta(auction) !== bid.amount - paidAmount) return null;
  return { bid: { ...bid, bidder }, refund: refund && { ...refund, bidder: getAddress(refund.bidder) }, paid };
}

type ReceiptEvidence = CanonicalTransactionMatch & { receipt: TransactionReceipt };

// A filtered log can omit the signer or even substitute another bidder while
// preserving the count. Match each event to its receipt and canonical slot.
async function verifyHistoryLog(
  reader: PinnedV4Reader, auction: Address, log: RpcLog, from: bigint, to: bigint, supplied?: ReceiptEvidence,
) {
  requireV4(!log.removed && getAddress(log.address) === auction && log.blockNumber && isBlockHash(log.blockHash) &&
    log.transactionHash && log.transactionIndex && log.logIndex, "auction_log_mismatch");
  const blockNumber = BigInt(log.blockNumber);
  requireV4(blockNumber >= from && blockNumber <= to && (!supplied || log.blockHash === supplied.receipt.blockHash), "auction_log_mismatch");
  const known = supplied?.receipt.transactionHash === log.transactionHash ? supplied : undefined;
  const receipt = known?.receipt ?? await reader.client.getTransactionReceipt({ hash: log.transactionHash });
  requireV4(receipt.status === "success" && !isEarlyReceipt(receipt) && receipt.blockNumber === blockNumber && receipt.blockHash === log.blockHash &&
    receipt.transactionIndex === Number(log.transactionIndex) && checkOrderedLogs(receipt.logs, receipt), "auction_log_mismatch");
  const { block, transaction } = known ?? await canonicalReceiptTransaction(reader.client, {
    hash: log.transactionHash, receipt, head: reader.block.number,
  });
  const event = receipt.logs.find((row) => row.logIndex === Number(log.logIndex));
  requireV4(event && getAddress(event.address) === auction && event.data === log.data &&
    event.topics.length === log.topics.length && event.topics.every((topic, i) => topic === log.topics[i]), "auction_log_mismatch");
  const decoded = decodeEventLog({ abi: sharedHighestBidAuctionV5Abi, data: event.data, topics: event.topics, strict: true });
  return { decoded, receipt, transaction, block };
}

type TxInput = {
  hash: Hex; intent: StoredHighestBidIntent;
  candidates: readonly { step: HighestBidStepKind; call: UnsignedAuctionCall; expectedAllowance?: bigint }[];
};

// Assumes the stored preview is intact and the configured reader serves
// canonical headers, receipts and state at the requested hashes. Reconcile logs
// with the count and winner even for an empty lot. A provider fabricating
// mutually consistent state and history cannot be detected by these checks.
export async function findMatchingBidTxAtSafe(
  reader: PinnedV4Reader, deployment: bigint, lot: OnChainHighestBidLot,
  intent: StoredHighestBidIntent, candidates: TxInput["candidates"],
): Promise<{ ok: true; match: CanonicalHighestBidTxResult | null } | { ok: false }> {
  const { pin, payload, scope } = intent;
  const to = reader.block.number;
  if (payload.kind !== "bid" || pin.number < deployment || pin.number > to || !isBlockHash(pin.hash)) return { ok: false };

  // Pre-upgrade rows have a real preview hash but no saved lot. Read that
  // exact state only while its numbered header is still canonical.
  const header = await reader.client.getBlock({ blockNumber: pin.number });
  if (header.number !== pin.number || !isBlockHash(header.hash)) return { ok: false };
  let observed: BidObservation | undefined;
  if (header.hash === pin.hash) {
    observed = payload.observed;
    if (!observed) {
      const legacy = await lotAtHash(reader, scope.auction, payload.lotId, pin.hash);
      if (legacy.lotHash !== payload.expectedLotHash || legacy.status !== LOT_STATUS.Active ||
        legacy.namespaceId !== scope.namespaceId || legacy.label !== payload.label) return { ok: false };
      observed = legacy;
    }
  }
  // A replaced preview requires the whole lot inside the same bounded range.
  const from = observed ? pin.number + 1n : to - deployment < 10_000n ? deployment : to - 9_999n;
  const history = await reconcileBids(reader, intent, lot, from, to, observed);
  if (!history.ok) return history;
  if (!history.match) return { ok: true, match: null };
  const { match } = history;
  return { ok: true, match: await verifyObservedTx(reader, {
    hash: match.receipt.transactionHash, intent, candidates,
  }, match, true) };
}

// Replay every bid in order from the initial leader to the closing state.
// For a supplied or saved hash this range is exactly the receipt block.
async function reconcileBids(
  reader: PinnedV4Reader, intent: StoredHighestBidIntent, lot: OnChainHighestBidLot,
  from: bigint, to: bigint, observed?: BidObservation, supplied?: ReceiptEvidence,
): Promise<{ ok: true; match?: ReceiptEvidence } | { ok: false }> {
  const { payload, scope: { auction, paymentToken: token, signerWallet } } = intent;
  if (payload.kind !== "bid" || lot.lotHash !== payload.expectedLotHash || to > reader.block.number) return { ok: false };
  const count = lot.bidCount - (observed?.bidCount ?? 0n);
  if (from > to || to - from >= 10_000n || count < 0n || count > 64n) return { ok: false };
  if (observed) {
    const empty = observed.bidCount === 0n;
    if (observed.highestBid >= payload.amount || (observed.highestBid === 0n) !== empty ||
      (observed.highestBidder === zeroAddress) !== empty || (observed.highestRecipient === zeroAddress) !== empty) return { ok: false };
  }
  const logs = await reader.client.request({ method: "eth_getLogs", params: [{
    address: auction, fromBlock: numberToHex(from), toBlock: numberToHex(to),
    topics: [observed ? BID_PLACED_SELECTOR : [LOT_CREATED_SELECTOR, BID_PLACED_SELECTOR], numberToHex(lot.lotId, { size: 32 })],
  }] } as never) as RpcLog[];
  if (!Array.isArray(logs) || BigInt(logs.length) !== count + (observed ? 0n : 1n)) return { ok: false };

  let previous = observed && observed.bidCount > 0n
    ? { amount: observed.highestBid, bidder: observed.highestBidder, endTime: observed.endTime } : undefined;
  let recipient = observed?.highestRecipient ?? zeroAddress;
  let match: ReceiptEvidence | undefined;
  for (let start = 0; start < logs.length; start += 4) {
    const events = await Promise.all(logs.slice(start, start + 4).map((log) => verifyHistoryLog(reader, auction, log, from, to, supplied)));
    for (const [offset, evidence] of events.entries()) {
      const { decoded: event, receipt, transaction } = evidence;
      const i = start + offset, log = logs[i];
      if (!observed && i === 0) {
        const created = event.args as unknown as { lotId: bigint; lotHash: Hex };
        if (event.eventName !== "LotCreated" || created.lotId !== lot.lotId || created.lotHash !== lot.lotHash) return { ok: false };
        continue;
      }
      const prior = logs[i - 1];
      if (prior) {
        const height = BigInt(prior.blockNumber!);
        if (receipt.blockNumber < height) return { ok: false };
        if (receipt.blockNumber === height && (receipt.blockHash !== prior.blockHash ||
          receipt.transactionIndex <= Number(prior.transactionIndex) || BigInt(log.logIndex!) <= BigInt(prior.logIndex!))) return { ok: false };
      }
      const proof = bidPayment(receipt.logs, auction, tokenMovement(receipt.logs, token));
      if (!proof || event.eventName !== "BidPlaced") return { ok: false };
      const { bid, refund } = proof;
      const call = decodeFunctionData({ abi: sharedHighestBidAuctionV5Abi, data: transaction.input });
      if (getAddress(transaction.from) !== bid.bidder || getAddress(receipt.from) !== bid.bidder ||
        !transaction.to || getAddress(transaction.to) !== auction || !receipt.to || getAddress(receipt.to) !== auction ||
        transaction.value !== 0n || call.functionName !== "bid" || !call.args || call.args[0] !== lot.lotId ||
        call.args[1] !== lot.lotHash || call.args[3] !== bid.amount || bid.lotId !== lot.lotId || bid.amount < lot.startPrice ||
        refund?.bidder !== previous?.bidder || refund?.amount !== previous?.amount ||
        (previous && bid.amount <= previous.amount)) return { ok: false };
      if (bid.bidder === signerWallet && bid.amount === payload.amount) match = evidence;
      recipient = getAddress(call.args[2] as Address);
      previous = bid;
    }
  }
  if ((previous?.amount ?? 0n) !== lot.highestBid || (previous?.bidder ?? zeroAddress) !== lot.highestBidder ||
    recipient !== lot.highestRecipient || (previous?.endTime ?? observed?.endTime ?? lot.originalEndTime) !== lot.endTime) return { ok: false };
  return { ok: true, match };
}

async function verifyBidBlock(reader: PinnedV4Reader, intent: StoredHighestBidIntent, supplied: ReceiptEvidence) {
  const { scope, payload } = intent;
  if (payload.kind !== "bid") return false;
  const { block, receipt } = supplied;
  const [before, after] = await Promise.all([
    lotAtHash(reader, scope.auction, payload.lotId, block.parentHash),
    lotAtHash(reader, scope.auction, payload.lotId, receipt.blockHash),
  ]);
  if (before.status !== LOT_STATUS.None && (before.lotHash !== payload.expectedLotHash || before.status !== LOT_STATUS.Active)) return false;
  const history = await reconcileBids(reader, intent, after, receipt.blockNumber, receipt.blockNumber,
    before.status === LOT_STATUS.None ? undefined : before, supplied);
  return history.ok && history.match?.receipt === receipt;
}

export function displayHighestBidLot(lot: OnChainHighestBidLot, tld: string, ts: bigint, minBidIncrement: bigint): ListedHighestBidLot {
  const settleDeadline = lot.endTime + SETTLE_WINDOW;
  const status: HighestBidLotDisplayStatus =
    lot.status === LOT_STATUS.Settled ? "sold" : lot.status === LOT_STATUS.Cancelled ? "cancelled" : lot.status === LOT_STATUS.Refunded ? "refunded"
    : ts <= lot.endTime ? "active" : lot.bidCount === 0n ? "not_sold" : ts <= settleDeadline ? "ended_unsettled" : "ended_refundable";
  return {
    lotId: lot.lotId, lotHash: lot.lotHash, tld, namespaceId: lot.namespaceId,
    label: lot.label, labelHash: lot.labelHash, years: lot.years, status, startPrice: lot.startPrice, minBidIncrement,
    minNextBid: lot.bidCount === 0n ? lot.startPrice : lot.highestBid + minBidIncrement,
    highestBid: lot.highestBid, highestBidder: lot.highestBidder, highestRecipient: lot.highestRecipient,
    bidCount: lot.bidCount, startTime: lot.startTime, originalEndTime: lot.originalEndTime, endTime: lot.endTime,
    hardEndTime: lot.hardEndTime, settleDeadline, maxRenewalPrice: lot.maxRenewalPrice, maxRoyaltyBps: lot.maxRoyaltyBps,
    winnerMaxRenewalPrice: lot.winnerMaxRenewalPrice, winnerMaxRoyaltyBps: lot.winnerMaxRoyaltyBps,
  };
}

function extractRevertHex(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  for (let cur: unknown = error; cur && typeof cur === "object" && !seen.has(cur); cur = (cur as Record<string, unknown>).cause) {
    seen.add(cur);
    const obj = cur as Record<string, unknown>;
    if (typeof obj.data === "string" && /^0x[0-9a-fA-F]{8,}$/.test(obj.data)) return obj.data as Hex;
    if (typeof obj.message === "string") { const m = /(0x[0-9a-fA-F]{8,})/.exec(obj.message); if (m) return m[1] as Hex; }
  }
  return null;
}

export async function simulateHighestBidCall(latest: PinnedV4Reader, call: UnsignedAuctionCall): Promise<{ ok: true; data: Hex } | { ok: false; code: string; detail: string }> {
  try {
    const data = (await latest.client.request({ method: "eth_call", params: [{ from: call.from, to: call.to, data: call.data, value: "0x0" }, { blockHash: latest.block.hash, requireCanonical: true }] } as never)) as Hex;
    return { ok: true, data };
  } catch (error) {
    const hex = extractRevertHex(error);
    if (hex) { try { const d = decodeErrorResult({ abi: COMBINED_ERROR_ABI, data: hex }); return { ok: false, code: ERROR_NAME_MAP[d.errorName] ?? "simulation_reverted", detail: d.errorName }; } catch {} }
    return { ok: false, code: "simulation_reverted", detail: (error as Error).message };
  }
}

function checkOrderedLogs(logs: readonly Log[], receipt: { transactionHash: Hex; transactionIndex: number; blockHash: Hex; blockNumber: bigint }): boolean {
  let prev = -1;
  for (const log of logs) {
    if (log.removed || log.transactionHash?.toLowerCase() !== receipt.transactionHash.toLowerCase() || log.transactionIndex !== receipt.transactionIndex ||
      log.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() || log.blockNumber !== receipt.blockNumber || typeof log.logIndex !== "number" || log.logIndex <= prev) return false;
    prev = log.logIndex;
  }
  return true;
}

export type CanonicalHighestBidTxResult =
  | { readonly status: "confirmed"; readonly confirmed: ConfirmedHighestBidStep; readonly executedTerms?: ExecutedHighestBidTerms }
  | { readonly status: "waiting"; readonly reason: string }
  | { readonly status: "reverted"; readonly step: HighestBidStepKind; readonly reason: string }
  | { readonly status: "mismatch"; readonly reason: string };

type BidEv = { lotId: bigint; bidder: Address; amount: bigint; endTime: bigint };
type RefAmtEv = { lotId: bigint; bidder: Address; amount: bigint };
type SettledEv = { lotId: bigint; tokenId: bigint; recipient: Address; price: bigint };
type RegEv = { namespaceId: Hex; label: string; tokenId: bigint; recipient: Address; payer: Address; expiry: bigint; annualRenewalPrice: bigint; royaltyBps: number; cost: bigint };
type LotRefEv = { lotId: bigint; bidder: Address; amount: bigint; invalidated: boolean };
type ClaimEv = { bidder: Address; to: Address; amount: bigint };

// Individually canonical headers can still arrive under reversed tags.
export function validCreationHeads(safe: HighestBidPin, latest: HighestBidPin): boolean {
  if (typeof safe?.number !== "bigint" || typeof latest?.number !== "bigint" || safe.number < 0n ||
    latest.number < safe.number || !isBlockHash(safe.hash) || !isBlockHash(latest.hash)) return false;
  const safeHash = safe.hash.toLowerCase(), latestHash = latest.hash.toLowerCase();
  if (latest.parentHash !== undefined && !isBlockHash(latest.parentHash)) return false;
  const parent = latest.parentHash?.toLowerCase();
  if (parent === latestHash) return false;
  if (safe.number === latest.number) {
    return safeHash === latestHash && (!parent || !safe.parentHash || safe.parentHash.toLowerCase() === parent);
  }
  if (safeHash === latestHash) return false;
  if (latest.number === safe.number + 1n) return !parent || parent === safeHash;
  return parent !== safeHash;
}

// Do not let an unverified parent from the latest tag prove that a surviving
// receipt was re-included. Check both numbered headers before saving the pair.
export async function verifiedCreationParent(latest: PinnedV4Reader): Promise<HighestBidPin | null> {
  const { number, hash, parentHash } = latest.block;
  if (number < 1n || !isBlockHash(parentHash)) return null;
  const [tip, parent] = await Promise.all([
    latest.client.getBlock({ blockNumber: number }),
    latest.client.getBlock({ blockNumber: number - 1n }),
  ]).catch(() => [null, null] as const);
  if (!tip || !parent || tip.number !== number || tip.hash !== hash || tip.parentHash !== parentHash ||
    parent.number !== number - 1n || parent.hash !== parentHash) return null;
  return { number: parent.number, hash: parent.hash };
}

export async function verifyCanonicalHighestBidTx(
  reader: PinnedV4Reader, input: TxInput,
): Promise<CanonicalHighestBidTxResult> {
  let receipt;
  try { receipt = await reader.client.getTransactionReceipt({ hash: input.hash }); } catch { return { status: "waiting", reason: "receipt_unconfirmed" }; }
  if (!receipt || isEarlyReceipt(receipt) || receipt.blockNumber > reader.block.number) return { status: "waiting", reason: "receipt_unconfirmed" };
  let block, tx;
  try { ({ block, transaction: tx } = await canonicalReceiptTransaction(reader.client, { hash: input.hash, receipt, head: reader.block.number })); } catch (error) {
    return { status: "waiting", reason: error instanceof CanonicalTransactionError ? error.code : "receipt_unconfirmed" };
  }
  return verifyObservedTx(reader, input, { receipt, block, transaction: tx }, false);
}

async function verifyObservedTx(
  reader: PinnedV4Reader, input: TxInput, evidence: ReceiptEvidence, checkedHistory: boolean,
): Promise<CanonicalHighestBidTxResult> {
  const { receipt, block, transaction: tx } = evidence;
  const { pin, creationSafe, creationParent } = input.intent;
  if (creationParent && (!creationSafe || !isBlockHash(creationParent.hash) || creationParent.number !== pin.number - 1n || creationParent.hash !== pin.parentHash)) {
    return { status: "waiting", reason: "heads_unsettled" };
  }
  if (creationSafe !== undefined && !validCreationHeads(creationSafe, pin)) return { status: "waiting", reason: "heads_unsettled" };
  if (receipt.blockNumber <= pin.number) {
    if (creationSafe && receipt.blockNumber < creationSafe.number) {
      const safe = await checkReceiptPin(reader.client, reader.block.number, receipt, creationSafe);
      if (safe === "waiting") return { status: "waiting", reason: "receipt_unconfirmed" };
      if (safe === "mismatch") return { status: "mismatch", reason: "receipt_at_or_before_pin" };
    }
    // Earlier rows did not check the parent independently. Never use that
    // unverified field to prove a fork through an earlier receipt.
    const boundary = creationSafe && !creationParent ? { number: pin.number, hash: pin.hash } : pin;
    const result = await checkReceiptPin(reader.client, reader.block.number, receipt, boundary, creationSafe);
    if (result === "mismatch") return { status: "mismatch", reason: "receipt_at_or_before_pin" };
    // Older creation intents have no evidence for a fork below the latest pin.
    if (result === "waiting" || (input.intent.payload.kind === "create" && !creationSafe && receipt.blockNumber < pin.number)) {
      return { status: "waiting", reason: "receipt_unconfirmed" };
    }
    if (input.intent.payload.kind === "claimRefund") return { status: "reverted", step: "claimRefund", reason: "preview_replaced" };
  }
  const matched = input.candidates.find(
    (c) => (tx.chainId === undefined || Number(tx.chainId) === c.call.chainId) && getAddress(tx.from) === c.call.from &&
      tx.to !== null && getAddress(tx.to) === c.call.to && tx.value === 0n && tx.input.toLowerCase() === c.call.data.toLowerCase(),
  );
  if (receipt.status !== "success") return matched ? { status: "reverted", step: matched.step, reason: "transaction_reverted" } : { status: "mismatch", reason: "transaction_reverted" };
  if (!matched) return { status: "mismatch", reason: "transaction_mismatch" };
  if (!checkOrderedLogs(receipt.logs, receipt)) return { status: "mismatch", reason: "logs_invalid" };

  const confirmed: ConfirmedHighestBidStep = {
    step: matched.step, txHash: input.hash.toLowerCase() as Hex, blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash.toLowerCase() as Hex, transactionIndex: receipt.transactionIndex,
    callTo: matched.call.to, callData: matched.call.data,
  };
  const { scope, payload } = input.intent;
  const execTs = BigInt(block.timestamp);
  const movement = tokenMovement(receipt.logs, scope.paymentToken);
  const { transfers, netDelta } = movement;

  if (matched.step === "resetAllowance" || matched.step === "approveAllowance") {
    const ok = receipt.logs.some((log) => {
      const d = tryDecode(log, scope.paymentToken, ERC20_MIN_ABI);
      if (d?.eventName !== "Approval") return false;
      const a = d.args as unknown as { owner: Address; spender: Address; value: bigint };
      return getAddress(a.owner) === scope.signerWallet && getAddress(a.spender) === scope.auction && a.value === matched.expectedAllowance;
    });
    return ok ? { status: "confirmed", confirmed } : { status: "mismatch", reason: "approval_log_missing" };
  }

  if (matched.step === "createLot" && payload.kind === "create") {
    const expectedLabelHash = keccak256(stringToHex(payload.label)).toLowerCase();
    for (const log of receipt.logs) {
      const d = tryDecode(log, scope.auction, sharedHighestBidAuctionV5Abi);
      if (d?.eventName !== "LotCreated") continue;
      const a = d.args as unknown as { lotId: bigint; namespaceId: Hex; labelHash: Hex; lotHash: Hex };
      if (a.namespaceId.toLowerCase() === scope.namespaceId && a.labelHash.toLowerCase() === expectedLabelHash) {
        return { status: "confirmed", confirmed, executedTerms: {
          kind: "create", lotId: BigInt(a.lotId), lotHash: a.lotHash.toLowerCase() as Hex,
          namespaceId: a.namespaceId.toLowerCase() as Hex, labelHash: a.labelHash.toLowerCase() as Hex,
          label: payload.label, years: payload.years, startPrice: payload.startPrice, startTime: payload.startTime,
          originalEndTime: payload.endTime, maxRenewalPrice: payload.maxRenewalPrice, maxRoyaltyBps: payload.maxRoyaltyBps, operator: scope.signerWallet,
        } };
      }
    }
    return { status: "mismatch", reason: "lot_created_log_missing" };
  }

  if (matched.step === "cancelLot" && payload.kind === "cancel") {
    for (const log of receipt.logs) {
      const d = tryDecode(log, scope.auction, sharedHighestBidAuctionV5Abi);
      if (d?.eventName !== "LotCancelled") continue;
      const a = d.args as unknown as { lotId: bigint; caller: Address; expired: boolean };
      if (BigInt(a.lotId) === payload.lotId && getAddress(a.caller) === scope.signerWallet && a.expired === false) {
        return { status: "confirmed", confirmed, executedTerms: { kind: "cancel", lotId: BigInt(a.lotId), caller: getAddress(a.caller), expired: false } };
      }
    }
    return { status: "mismatch", reason: "lot_cancelled_log_missing" };
  }

  if (matched.step === "bid" && payload.kind === "bid") {
    const proof = bidPayment(receipt.logs, scope.auction, movement);
    if (!proof || execTs > payload.deadline || proof.bid.lotId !== payload.lotId || proof.bid.bidder !== scope.signerWallet ||
      getAddress(receipt.from) !== scope.signerWallet || proof.bid.amount !== payload.amount || proof.bid.endTime > payload.lotHardEndTime) {
      return { status: "mismatch", reason: "bid_verification_failed" };
    }
    const { bid: bidEv, refund, paid } = proof;
    // A missing credit leaves deposit deltas unchanged. Verify displacement
    // even when the supplied receipt claims no previous bidder.
    if (!checkedHistory && !await verifyBidBlock(reader, input.intent, evidence).catch(() => false)) {
      return { status: "waiting", reason: "refund_unconfirmed" };
    }
    const endTime = BigInt(bidEv.endTime);
    return { status: "confirmed", confirmed, executedTerms: {
      kind: "bid", lotId: payload.lotId, bidder: scope.signerWallet, recipient: payload.recipient, amount: payload.amount,
      endTime, settleDeadline: endTime + SETTLE_WINDOW,
      refundedBidder: refund?.bidder ?? null, refundedAmount: refund?.amount ?? 0n,
      refundMode: paid ? "paid" : refund ? "credited" : "none",
    } };
  }

  if ((matched.step === "settle" || matched.step === "settleTo") && payload.kind === "settle") {
    let settled: SettledEv | null = null, regEv: RegEv | null = null;
    for (const log of receipt.logs) {
      const d = tryDecode(log, scope.auction, sharedHighestBidAuctionV5Abi);
      if (d?.eventName === "LotSettled") settled = d.args as unknown as SettledEv;
      const r = tryDecode(log, scope.registry, sharedRegistryV4Abi);
      if (r?.eventName === "NameRegistered") regEv = r.args as unknown as RegEv;
    }
    const expectedLabelHash = keccak256(stringToHex(payload.label)).toLowerCase();
    const price = settled ? BigInt(settled.price) : -1n;
    const hasLeg = price > 0n && transfers.some((t) => t.from === scope.auction && t.to === scope.registry && t.value === price);
    if (!settled || !regEv || BigInt(settled.lotId) !== payload.lotId || getAddress(settled.recipient) !== payload.recipient ||
      price !== payload.expectedBid || regEv.namespaceId.toLowerCase() !== payload.namespaceId ||
      keccak256(stringToHex(regEv.label)).toLowerCase() !== expectedLabelHash || BigInt(regEv.tokenId) !== BigInt(settled.tokenId) ||
      getAddress(regEv.recipient) !== payload.recipient || getAddress(regEv.payer) !== scope.auction ||
      BigInt(regEv.cost) !== price || BigInt(regEv.expiry) !== execTs + BigInt(payload.years) * YEAR_SECONDS ||
      BigInt(regEv.annualRenewalPrice) > payload.winnerMaxRenewalPrice || Number(regEv.royaltyBps) > payload.winnerMaxRoyaltyBps ||
      !hasLeg || netDelta(scope.auction) !== -price || netDelta(scope.registry) !== price) {
      return { status: "mismatch", reason: "lot_settled_verification_failed" };
    }
    return { status: "confirmed", confirmed, executedTerms: {
      kind: "settle", lotId: payload.lotId, namespaceId: payload.namespaceId, labelHash: expectedLabelHash as Hex,
      tokenId: BigInt(settled.tokenId), recipient: payload.recipient, price, years: payload.years,
      annualRenewalPrice: BigInt(regEv.annualRenewalPrice), royaltyBps: Number(regEv.royaltyBps), published: false,
    } };
  }

  if ((matched.step === "refundExpired" || matched.step === "refundExpiredTo") && payload.kind === "refundExpired") {
    let refEv: LotRefEv | null = null, claimedEv: ClaimEv | null = null, paidEv: RefAmtEv | null = null, creditedEv: RefAmtEv | null = null;
    for (const log of receipt.logs) {
      const d = tryDecode(log, scope.auction, sharedHighestBidAuctionV5Abi);
      if (d?.eventName === "LotRefunded") refEv = d.args as unknown as LotRefEv;
      else if (d?.eventName === "RefundClaimed") claimedEv = d.args as unknown as ClaimEv;
      else if (d?.eventName === "RefundPaid") paidEv = d.args as unknown as RefAmtEv;
      else if (d?.eventName === "RefundCredited") creditedEv = d.args as unknown as RefAmtEv;
    }
    if (!refEv || BigInt(refEv.lotId) !== payload.lotId || getAddress(refEv.bidder) !== payload.expectedBidder || BigInt(refEv.amount) !== payload.expectedBid || refEv.invalidated !== false) {
      return { status: "mismatch", reason: "refund_expired_verification_failed" };
    }
    if (matched.step === "refundExpiredTo") {
      const amt = claimedEv ? BigInt(claimedEv.amount) : 0n;
      if (!claimedEv || payload.to !== scope.signerWallet || getAddress(claimedEv.bidder) !== scope.signerWallet || getAddress(claimedEv.to) !== scope.signerWallet || amt < payload.expectedBid ||
        netDelta(scope.auction) !== -amt || netDelta(scope.signerWallet) !== amt) return { status: "mismatch", reason: "refund_expired_verification_failed" };
      return { status: "confirmed", confirmed, executedTerms: { kind: "refundExpired", lotId: payload.lotId, bidder: payload.expectedBidder, bidAmount: payload.expectedBid, claimedTo: scope.signerWallet, claimedAmount: amt, refundMode: "claimed" } };
    }
    const paidOk = Boolean(paidEv && BigInt(paidEv.lotId) === payload.lotId && getAddress(paidEv.bidder) === payload.expectedBidder && BigInt(paidEv.amount) === payload.expectedBid && netDelta(scope.auction) === -payload.expectedBid && netDelta(payload.expectedBidder) === payload.expectedBid);
    const credOk = Boolean(!paidEv && creditedEv && BigInt(creditedEv.lotId) === payload.lotId && getAddress(creditedEv.bidder) === payload.expectedBidder && BigInt(creditedEv.amount) === payload.expectedBid && netDelta(scope.auction) === 0n);
    if (!paidOk && !credOk) return { status: "mismatch", reason: "refund_expired_verification_failed" };
    return { status: "confirmed", confirmed, executedTerms: { kind: "refundExpired", lotId: payload.lotId, bidder: payload.expectedBidder, bidAmount: payload.expectedBid, claimedTo: paidOk ? payload.expectedBidder : null, claimedAmount: paidOk ? payload.expectedBid : 0n, refundMode: paidOk ? "paid" : "credited" } };
  }

  if (matched.step === "claimRefund" && payload.kind === "claimRefund") {
    for (const log of receipt.logs) {
      const d = tryDecode(log, scope.auction, sharedHighestBidAuctionV5Abi);
      if (d?.eventName !== "RefundClaimed") continue;
      const a = d.args as unknown as ClaimEv;
      const amt = BigInt(a.amount);
      if (payload.to === scope.signerWallet && getAddress(a.bidder) === scope.signerWallet && getAddress(a.to) === scope.signerWallet && amt > 0n &&
        netDelta(scope.auction) === -amt && netDelta(scope.signerWallet) === amt) {
        return { status: "confirmed", confirmed, executedTerms: { kind: "claimRefund", bidder: scope.signerWallet, to: scope.signerWallet, amount: amt } };
      }
    }
    return { status: "mismatch", reason: "claim_refund_verification_failed" };
  }
  return { status: "mismatch", reason: "unexpected_step" };
}
