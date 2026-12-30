// V5 falling-price auction contract verification, calldata encoding, pinned eth_call simulation,
// 3-state safe pin checks, and canonical safe receipt verification.
import { readFileSync } from "node:fs";
import {
  decodeErrorResult, decodeEventLog, encodeFunctionData, getAddress, keccak256, numberToHex, pad, parseAbi, stringToHex, toEventSelector,
  type Abi, type Address, type Hex, type Log,
} from "viem";
import { CanonicalTransactionError, canonicalReceiptTransaction, isEarlyReceipt } from "../community/canonical-transaction.ts";
import type { AuctionStepKind, ConfirmedAuctionStep, ExecutedAuctionTerms, StoredAuctionIntent } from "./falling-auction-store.ts";
import { checkReceiptPin } from "./receipt-pin.ts";
import { requireNonzeroAddress, requireV4 } from "./v4-codec.ts";
import { PinnedV4Reader, readVerifiedPaymentTokenDecimals, sharedRegistryV4Abi, type verifySharedSourceV4 } from "./v4-source.ts";

export interface OwnedFallingAuctionArtifact {
  readonly schema: "pirate.shared-falling-auction-v5-owned-artifact/1";
  readonly provenance: { readonly repository: string; readonly commit: string; readonly tree: string; readonly note: string };
  readonly protocolVersion: 5;
  readonly build: { readonly sourceSha256: string; readonly abiSha256: string; readonly initCodeSha256: string; readonly initCodeBytes: number; readonly runtimeBytes: number };
  readonly initCode: Hex;
  readonly abi: Abi;
}

const rawAuctionArtifact = JSON.parse(readFileSync(new URL("./v5-falling-auction-artifact.json", import.meta.url), "utf8")) as OwnedFallingAuctionArtifact;
export const v5FallingAuctionArtifact: Readonly<OwnedFallingAuctionArtifact> = Object.freeze(rawAuctionArtifact);
export const sharedFallingAuctionV5Abi: Abi = rawAuctionArtifact.abi;
export const sharedFallingAuctionV5InitCode: Hex = rawAuctionArtifact.initCode;
export const sharedFallingAuctionV5Build = Object.freeze({ ...rawAuctionArtifact.build });

export const ERC20_MIN_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address owner) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "event Approval(address indexed owner, address indexed spender, uint256 value)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

export const MAX_SELL_PRICE = 5n * ((1n << 128n) - 1n);
export const LOT_STATUS = { None: 0, Active: 1, Settled: 2, Cancelled: 3 } as const;
export type LotStatusCode = (typeof LOT_STATUS)[keyof typeof LOT_STATUS];
export type VerifiedV5Source = Awaited<ReturnType<typeof verifySharedSourceV4>>;
export type UnsignedAuctionCall = { readonly chainId: number; readonly from: Address; readonly to: Address; readonly data: Hex; readonly value: "0x0" };

export type OnChainLot = {
  readonly lotId: bigint; readonly namespaceId: Hex; readonly labelHash: Hex; readonly label: string;
  readonly years: number; readonly maxRoyaltyBps: number; readonly startTime: bigint; readonly endTime: bigint;
  readonly status: LotStatusCode; readonly bindingRevision: bigint; readonly expectedGeneration: bigint;
  readonly authorizationHash: Hex; readonly lotHash: Hex; readonly startPrice: bigint;
  readonly floorPrice: bigint; readonly maxRenewalPrice: bigint;
};
export type LotDisplayState = "active" | "sold" | "not_sold" | "cancelled";
export type ListedAuctionLot = OnChainLot & {
  readonly tld: string; readonly lotState: LotDisplayState; readonly actualBuyer: Address | null;
  readonly currentPrice: bigint | null; readonly createdBlockNumber: bigint; readonly createdTxHash: Hex;
};

const COMBINED_ERROR_ABI: Abi = [...sharedFallingAuctionV5Abi, ...sharedRegistryV4Abi, ...ERC20_MIN_ABI];
const LOT_CREATED_SELECTOR = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotCreated") as never);
const LOT_SETTLED_SELECTOR = toEventSelector(sharedFallingAuctionV5Abi.find((i) => i.type === "event" && i.name === "LotSettled") as never);

const ERROR_NAME_MAP: Record<string, string> = {
  LotMismatch: "lot_mismatch", BindingChanged: "binding_changed", GenerationChanged: "generation_changed",
  PriceAboveMax: "price_above_max", RenewalPriceAboveMax: "renewal_price_above_max", RoyaltyAboveMax: "royalty_above_max",
  AuctionEnded: "auction_ended", AuctionNotStarted: "auction_not_started", DeadlinePassed: "deadline_passed",
  LotNotActive: "lot_not_active", LotNotFound: "lot_not_found", LotAlreadyActive: "lot_already_active",
  Unauthorized: "unauthorized", SalesDisabled: "sales_disabled", SellerNotApproved: "seller_not_approved",
  NotReservedForAuction: "not_reserved_for_auction", LabelNotLockedForAuction: "label_not_locked_for_auction",
  LabelNotAvailable: "label_not_available", AuthorityUnavailable: "authority_unavailable", NamespaceMoved: "namespace_moved",
  EntranceLabelForbidden: "entrance_label_forbidden", InvalidLabel: "invalid_label", InvalidYears: "invalid_years",
  InvalidPriceRange: "invalid_price_range", InvalidSchedule: "invalid_schedule", InvalidRoyaltyCap: "invalid_royalty_cap",
  InvalidRecipient: "invalid_recipient",
};

export async function verifyFallingAuctionContract(verified: VerifiedV5Source, auctionAddress: Address): Promise<{ auction: Address; paymentToken: Address; paymentTokenDecimals: number }> {
  const auction = requireNonzeroAddress(auctionAddress, "invalid_auction_address");
  const code = await verified.reader.getCode(auction);
  requireV4(typeof code === "string" && code.length > 2 && code !== "0x", "auction_code_empty", "auction has no bytecode");
  const [boundRegistry, boundToken, paymentTokenDecimals] = (await Promise.all([
    verified.reader.read(auction, sharedFallingAuctionV5Abi, "registry"),
    verified.reader.read(auction, sharedFallingAuctionV5Abi, "paymentToken"),
    readVerifiedPaymentTokenDecimals(verified.reader, verified.source.constructor.paymentToken),
  ])) as [Address, Address, number];
  requireV4(getAddress(boundRegistry) === verified.source.registry, "auction_registry_mismatch", "auction registry mismatch");
  requireV4(getAddress(boundToken) === verified.source.constructor.paymentToken, "auction_token_mismatch", "auction paymentToken mismatch");
  return { auction, paymentToken: verified.source.constructor.paymentToken, paymentTokenDecimals };
}

export const encodeCreateLotCall = (
  auction: Address, chainId: number, from: Address,
  p: { namespaceId: Hex; label: string; years: number; startPrice: bigint; floorPrice: bigint; startTime: bigint; endTime: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number },
): UnsignedAuctionCall => ({
  chainId, from: getAddress(from), to: getAddress(auction), value: "0x0",
  data: encodeFunctionData({ abi: sharedFallingAuctionV5Abi, functionName: "createLot", args: [p.namespaceId, p.label, p.years, p.startPrice, p.floorPrice, p.startTime, p.endTime, p.maxRenewalPrice, p.maxRoyaltyBps] }),
});

export const encodeCancelLotCall = (auction: Address, chainId: number, from: Address, lotId: bigint, expectedLotHash: Hex): UnsignedAuctionCall => ({
  chainId, from: getAddress(from), to: getAddress(auction), value: "0x0",
  data: encodeFunctionData({ abi: sharedFallingAuctionV5Abi, functionName: "cancelLot", args: [lotId, expectedLotHash] }),
});

export const encodeAllowanceCall = (paymentToken: Address, chainId: number, from: Address, auction: Address, amount: bigint): UnsignedAuctionCall => ({
  chainId, from: getAddress(from), to: getAddress(paymentToken), value: "0x0",
  data: encodeFunctionData({ abi: ERC20_MIN_ABI, functionName: "approve", args: [getAddress(auction), amount] }),
});

export const encodeBuyCall = (
  auction: Address, chainId: number, from: Address,
  p: { lotId: bigint; expectedLotHash: Hex; recipient: Address; maxPrice: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number; deadline: bigint },
): UnsignedAuctionCall => ({
  chainId, from: getAddress(from), to: getAddress(auction), value: "0x0",
  data: encodeFunctionData({ abi: sharedFallingAuctionV5Abi, functionName: "buy", args: [p.lotId, p.expectedLotHash, getAddress(p.recipient), p.maxPrice, p.maxRenewalPrice, p.maxRoyaltyBps, p.deadline] }),
});

export async function readLotOnChain(reader: PinnedV4Reader, auction: Address, lotId: bigint): Promise<{ lot: OnChainLot; currentPrice: bigint | null }> {
  const raw = (await reader.read(auction, sharedFallingAuctionV5Abi, "getLot", [lotId])) as {
    namespaceId: Hex; labelHash: Hex; label: string; years_: number; maxRoyaltyBps: number; startTime: bigint; endTime: bigint;
    status: number; bindingRevision: bigint; expectedGeneration: bigint; authorizationHash: Hex; lotHash: Hex;
    startPrice: bigint; floorPrice: bigint; maxRenewalPrice: bigint;
  };
  const lot: OnChainLot = {
    lotId, namespaceId: raw.namespaceId.toLowerCase() as Hex, labelHash: raw.labelHash.toLowerCase() as Hex, label: raw.label,
    years: Number(raw.years_), maxRoyaltyBps: Number(raw.maxRoyaltyBps), startTime: BigInt(raw.startTime), endTime: BigInt(raw.endTime),
    status: Number(raw.status) as LotStatusCode, bindingRevision: BigInt(raw.bindingRevision), expectedGeneration: BigInt(raw.expectedGeneration),
    authorizationHash: raw.authorizationHash.toLowerCase() as Hex, lotHash: raw.lotHash.toLowerCase() as Hex,
    startPrice: BigInt(raw.startPrice), floorPrice: BigInt(raw.floorPrice), maxRenewalPrice: BigInt(raw.maxRenewalPrice),
  };
  let currentPrice: bigint | null = null;
  if (lot.status === LOT_STATUS.Active && reader.block.timestamp >= lot.startTime && reader.block.timestamp <= lot.endTime) {
    try { currentPrice = (await reader.read(auction, sharedFallingAuctionV5Abi, "currentPrice", [lotId])) as bigint; } catch {}
  }
  return { lot, currentPrice };
}

export async function listLotsAtSafe(reader: PinnedV4Reader, auction: Address, fromBlock: bigint, tldsByNamespace: ReadonlyMap<Hex, string>): Promise<ListedAuctionLot[]> {
  if (tldsByNamespace.size === 0 || fromBlock > reader.block.number) return [];
  const created = new Map<bigint, { blockNumber: bigint; txHash: Hex }>();
  const buyers = new Map<bigint, Address>();
  for (let start = fromBlock; start <= reader.block.number; start += 10_000n) {
    const end = start + 9_999n < reader.block.number ? start + 9_999n : reader.block.number;
    const rawLogs = (await reader.client.request({
      method: "eth_getLogs", params: [{ address: auction, topics: [[LOT_CREATED_SELECTOR, LOT_SETTLED_SELECTOR]], fromBlock: numberToHex(start), toBlock: numberToHex(end) }],
    } as never)) as Array<{ removed?: boolean; topics: Hex[]; data: Hex; blockNumber: Hex; transactionHash: Hex }>;
    for (const log of rawLogs) {
      if (log.removed) continue;
      const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
      if (d.eventName === "LotCreated") {
        const a = d.args as unknown as { lotId: bigint; namespaceId: Hex };
        if (tldsByNamespace.has(a.namespaceId.toLowerCase() as Hex)) created.set(BigInt(a.lotId), { blockNumber: BigInt(log.blockNumber), txHash: log.transactionHash.toLowerCase() as Hex });
      } else if (d.eventName === "LotSettled") {
        const a = d.args as unknown as { lotId: bigint; buyer: Address };
        buyers.set(BigInt(a.lotId), getAddress(a.buyer));
      }
    }
  }
  const out: ListedAuctionLot[] = [];
  for (const [lotId, meta] of [...created.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const { lot, currentPrice } = await readLotOnChain(reader, auction, lotId);
    const tld = tldsByNamespace.get(lot.namespaceId);
    if (lot.status === LOT_STATUS.None || !tld) continue;
    const liveHash = ((await reader.read(auction, sharedFallingAuctionV5Abi, "lotHash", [lotId])) as Hex).toLowerCase() as Hex;
    const lotState: LotDisplayState = lot.status === LOT_STATUS.Settled ? "sold" : lot.status === LOT_STATUS.Cancelled ? "cancelled" : reader.block.timestamp > lot.endTime ? "not_sold" : "active";
    out.push({ ...lot, lotHash: liveHash, tld, lotState, actualBuyer: lotState === "sold" ? (buyers.get(lotId) ?? null) : null, currentPrice, createdBlockNumber: meta.blockNumber, createdTxHash: meta.txHash });
  }
  return out;
}

export async function findLotSettledBuyerAtSafe(reader: PinnedV4Reader, auction: Address, fromBlock: bigint, lotId: bigint): Promise<Address | null> {
  const lotTopic = pad(numberToHex(lotId), { size: 32 });
  for (let start = fromBlock; start <= reader.block.number; start += 10_000n) {
    const end = start + 9_999n < reader.block.number ? start + 9_999n : reader.block.number;
    const rawLogs = (await reader.client.request({
      method: "eth_getLogs", params: [{ address: auction, topics: [LOT_SETTLED_SELECTOR, lotTopic], fromBlock: numberToHex(start), toBlock: numberToHex(end) }],
    } as never)) as Array<{ removed?: boolean; topics: Hex[]; data: Hex }>;
    for (const log of rawLogs) {
      if (log.removed) continue;
      const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics as [Hex, ...Hex[]], strict: true });
      if (d.eventName === "LotSettled") return getAddress((d.args as unknown as { buyer: Address }).buyer);
    }
  }
  return null;
}

function extractRevertHex(error: unknown): Hex | null {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    const obj = cur as Record<string, unknown>;
    if (typeof obj.data === "string" && /^0x[0-9a-fA-F]{8,}$/.test(obj.data)) return obj.data as Hex;
    if (typeof obj.message === "string") {
      const m = /(0x[0-9a-fA-F]{8,})/.exec(obj.message);
      if (m) return m[1] as Hex;
    }
    cur = obj.cause;
  }
  return null;
}

export async function simulateAuctionCall(latest: PinnedV4Reader, call: UnsignedAuctionCall): Promise<{ ok: true; data: Hex } | { ok: false; code: string; detail: string }> {
  try {
    const data = (await latest.client.request({
      method: "eth_call", params: [{ from: call.from, to: call.to, data: call.data, value: "0x0" }, { blockHash: latest.block.hash, requireCanonical: true }],
    } as never)) as Hex;
    return { ok: true, data };
  } catch (error) {
    const hex = extractRevertHex(error);
    if (hex) {
      try {
        const d = decodeErrorResult({ abi: COMBINED_ERROR_ABI, data: hex });
        return { ok: false, code: ERROR_NAME_MAP[d.errorName] ?? "simulation_reverted", detail: d.errorName };
      } catch {}
    }
    return { ok: false, code: "simulation_reverted", detail: (error as Error).message };
  }
}

function checkOrderedLogs(logs: readonly Log[], receipt: { transactionHash: Hex; transactionIndex: number; blockHash: Hex; blockNumber: bigint }): boolean {
  let prev = -1;
  for (const log of logs) {
    if (
      log.removed || log.transactionHash?.toLowerCase() !== receipt.transactionHash.toLowerCase() ||
      log.transactionIndex !== receipt.transactionIndex || log.blockHash?.toLowerCase() !== receipt.blockHash.toLowerCase() ||
      log.blockNumber !== receipt.blockNumber || typeof log.logIndex !== "number" || log.logIndex <= prev
    ) return false;
    prev = log.logIndex;
  }
  return true;
}

export type CanonicalTxResult =
  | { readonly status: "confirmed"; readonly confirmed: ConfirmedAuctionStep; readonly executedTerms?: ExecutedAuctionTerms; readonly actualBuyer?: Address }
  | { readonly status: "waiting"; readonly reason: string }
  | { readonly status: "reverted"; readonly step: AuctionStepKind; readonly reason: string }
  | { readonly status: "mismatch"; readonly reason: string };

export async function verifyCanonicalAuctionTx(
  reader: PinnedV4Reader,
  input: { hash: Hex; intent: StoredAuctionIntent; candidates: readonly { step: AuctionStepKind; call: UnsignedAuctionCall; expectedAllowance?: bigint }[] },
): Promise<CanonicalTxResult> {
  let receipt;
  try { receipt = await reader.client.getTransactionReceipt({ hash: input.hash }); } catch { return { status: "waiting", reason: "receipt_unconfirmed" }; }
  if (!receipt || isEarlyReceipt(receipt) || receipt.blockNumber > reader.block.number) return { status: "waiting", reason: "receipt_unconfirmed" };

  let block, tx;
  try { ({ block, transaction: tx } = await canonicalReceiptTransaction(reader.client, { hash: input.hash, receipt, head: reader.block.number })); } catch (error) {
    return { status: "waiting", reason: error instanceof CanonicalTransactionError ? error.code : "receipt_unconfirmed" };
  }
  const { pin, latestPin } = input.intent;
  if (receipt.blockNumber < pin.number) {
    const result = await checkReceiptPin(reader.client, reader.block.number, receipt, pin);
    if (result === "waiting") return { status: "waiting", reason: "receipt_unconfirmed" };
    if (result === "mismatch") return { status: "mismatch", reason: "receipt_before_pin" };
  }
  if (latestPin) {
    const result = await checkReceiptPin(reader.client, reader.block.number, receipt, latestPin, pin);
    if (result === "waiting") return { status: "waiting", reason: "receipt_unconfirmed" };
    if (result === "mismatch") return { status: "mismatch", reason: "receipt_at_or_before_pin" };
  }
  const matched = input.candidates.find(
    (c) => (tx.chainId === undefined || Number(tx.chainId) === c.call.chainId) && getAddress(tx.from) === c.call.from &&
      tx.to !== null && getAddress(tx.to) === c.call.to && tx.value === 0n && tx.input.toLowerCase() === c.call.data.toLowerCase(),
  );
  if (receipt.status !== "success") return matched ? { status: "reverted", step: matched.step, reason: "transaction_reverted" } : { status: "mismatch", reason: "transaction_reverted" };
  if (!matched) return { status: "mismatch", reason: "transaction_mismatch" };
  if (!checkOrderedLogs(receipt.logs, receipt)) return { status: "mismatch", reason: "logs_invalid" };

  const confirmed: ConfirmedAuctionStep = {
    step: matched.step, txHash: input.hash.toLowerCase() as Hex, blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash.toLowerCase() as Hex, transactionIndex: receipt.transactionIndex,
    callTo: matched.call.to, callData: matched.call.data,
  };
  const { scope, payload } = input.intent;

  if (matched.step === "resetAllowance" || matched.step === "approveAllowance") {
    const ok = receipt.logs.some((log) => {
      if (getAddress(log.address) !== scope.paymentToken) return false;
      try {
        const d = decodeEventLog({ abi: ERC20_MIN_ABI, data: log.data, topics: log.topics, strict: true });
        if (d.eventName !== "Approval") return false;
        const a = d.args as unknown as { owner: Address; spender: Address; value: bigint };
        return getAddress(a.owner) === scope.signerWallet && getAddress(a.spender) === scope.auction && a.value === matched.expectedAllowance;
      } catch { return false; }
    });
    return ok ? { status: "confirmed", confirmed } : { status: "mismatch", reason: "approval_log_missing" };
  }

  if (matched.step === "createLot" && payload.kind === "create") {
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== scope.auction) continue;
      try {
        const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics, strict: true });
        if (d.eventName !== "LotCreated") continue;
        const a = d.args as unknown as { lotId: bigint; namespaceId: Hex; labelHash: Hex; lotHash: Hex; label: string; years_: number; startPrice: bigint; floorPrice: bigint; startTime: bigint; endTime: bigint; maxRenewalPrice: bigint; maxRoyaltyBps: number; operator: Address };
        if (a.namespaceId.toLowerCase() === scope.namespaceId && a.labelHash.toLowerCase() === keccak256(stringToHex(payload.label)).toLowerCase() &&
          a.label === payload.label && Number(a.years_) === payload.years &&
          a.startPrice === payload.startPrice && a.floorPrice === payload.floorPrice && a.startTime === payload.startTime &&
          a.endTime === payload.endTime && a.maxRenewalPrice === payload.maxRenewalPrice && Number(a.maxRoyaltyBps) === payload.maxRoyaltyBps &&
          getAddress(a.operator) === scope.signerWallet) {
          return { status: "confirmed", confirmed, executedTerms: {
            kind: "create", lotId: a.lotId, lotHash: a.lotHash.toLowerCase() as Hex, namespaceId: a.namespaceId.toLowerCase() as Hex,
            labelHash: a.labelHash.toLowerCase() as Hex, label: a.label, years: Number(a.years_), startPrice: a.startPrice,
            floorPrice: a.floorPrice, startTime: a.startTime, endTime: a.endTime, maxRenewalPrice: a.maxRenewalPrice,
            maxRoyaltyBps: Number(a.maxRoyaltyBps), operator: getAddress(a.operator),
          } };
        }
      } catch {}
    }
    return { status: "mismatch", reason: "lot_created_log_missing" };
  }

  if (matched.step === "cancelLot" && payload.kind === "cancel") {
    for (const log of receipt.logs) {
      if (getAddress(log.address) !== scope.auction) continue;
      try {
        const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics, strict: true });
        if (d.eventName !== "LotCancelled") continue;
        const a = d.args as unknown as { lotId: bigint; caller: Address; expired: boolean };
        if (a.lotId === payload.lotId && getAddress(a.caller) === scope.signerWallet && a.expired === false) {
          return { status: "confirmed", confirmed, executedTerms: { kind: "cancel", lotId: a.lotId, caller: getAddress(a.caller), expired: a.expired } };
        }
      } catch {}
    }
    return { status: "mismatch", reason: "lot_cancelled_log_missing" };
  }

  if (matched.step === "buy" && payload.kind === "buy") {
    type SettledArgs = { lotId: bigint; namespaceId: Hex; labelHash: Hex; tokenId: bigint; buyer: Address; recipient: Address; price: bigint; years_: number; annualRenewalPrice: bigint; royaltyBps: number };
    let settled: SettledArgs | null = null;
    const transfers: Array<{ from: Address; to: Address; value: bigint; logIndex: number }> = [];
    for (const log of receipt.logs) {
      const addr = getAddress(log.address);
      if (addr === scope.auction) {
        try { const d = decodeEventLog({ abi: sharedFallingAuctionV5Abi, data: log.data, topics: log.topics, strict: true }); if (d.eventName === "LotSettled") settled = d.args as unknown as SettledArgs; } catch {}
      } else if (addr === scope.paymentToken) {
        try {
          const d = decodeEventLog({ abi: ERC20_MIN_ABI, data: log.data, topics: log.topics, strict: true });
          if (d.eventName === "Transfer") {
            const t = d.args as unknown as { from: Address; to: Address; value: bigint };
            transfers.push({ from: getAddress(t.from), to: getAddress(t.to), value: t.value, logIndex: Number(log.logIndex) });
          }
        } catch {}
      }
    }
    const execTs = BigInt(block.timestamp);
    const expectedPrice =
      execTs < payload.lotStartTime || execTs > payload.lotEndTime || execTs > payload.deadline ? -1n
      : execTs === payload.lotStartTime || payload.lotStartPrice === payload.lotFloorPrice ? payload.lotStartPrice
      : execTs === payload.lotEndTime ? payload.lotFloorPrice
      : payload.lotStartPrice - ((payload.lotStartPrice - payload.lotFloorPrice) * (execTs - payload.lotStartTime)) / (payload.lotEndTime - payload.lotStartTime);
    const expectedLabelHash = keccak256(stringToHex(payload.label)).toLowerCase();
    const buyerDebited = transfers.filter((t) => t.from === scope.signerWallet).reduce((s, t) => s + t.value, 0n);
    const netDelta = (addr: Address) => transfers.reduce((s, t) => s + (t.to === addr ? t.value : 0n) - (t.from === addr ? t.value : 0n), 0n);
    const leg1 = settled ? transfers.find((t) => t.from === scope.signerWallet && t.to === scope.auction && t.value === settled!.price) : undefined;
    const leg2 = settled && leg1 ? transfers.find((t) => t.from === scope.auction && t.to === scope.registry && t.value === settled!.price && t.logIndex > leg1.logIndex) : undefined;
    if (!settled || settled.lotId !== payload.lotId || settled.namespaceId.toLowerCase() !== scope.namespaceId ||
      settled.labelHash.toLowerCase() !== expectedLabelHash || Number(settled.years_) !== payload.years ||
      getAddress(settled.buyer) !== scope.signerWallet || getAddress(settled.recipient) !== payload.recipient ||
      settled.price <= 0n || settled.price !== expectedPrice || settled.price > payload.maxPrice ||
      settled.annualRenewalPrice > payload.maxRenewalPrice || settled.annualRenewalPrice > payload.lotMaxRenewalPrice ||
      Number(settled.royaltyBps) > payload.maxRoyaltyBps || Number(settled.royaltyBps) > payload.lotMaxRoyaltyBps ||
      !leg1 || !leg2 || buyerDebited !== settled.price ||
      netDelta(scope.signerWallet) !== -settled.price || netDelta(scope.auction) !== 0n || netDelta(scope.registry) !== settled.price) {
      return { status: "mismatch", reason: "lot_settled_verification_failed" };
    }
    const actualBuyer = getAddress(settled.buyer);
    return { status: "confirmed", confirmed, actualBuyer, executedTerms: {
      kind: "buy", lotId: settled.lotId, namespaceId: settled.namespaceId.toLowerCase() as Hex, labelHash: settled.labelHash.toLowerCase() as Hex,
      tokenId: settled.tokenId, buyer: actualBuyer, recipient: getAddress(settled.recipient), price: settled.price,
      years: Number(settled.years_), annualRenewalPrice: settled.annualRenewalPrice, royaltyBps: Number(settled.royaltyBps), published: false,
    } };
  }
  return { status: "mismatch", reason: "unexpected_step" };
}
