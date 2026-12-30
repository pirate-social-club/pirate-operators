// Pure browser- and Node-safe adapter for the local highest-bid $USDm auction preview.
export {
  findHoldingByShownName, formatUtcDay, mapHoldingToOwnedName,
  type HoldingItemDto, type HoldingsResponseDto, type PrimaryHandleResponseDto,
} from "../../../../../packages/community-names/member-preview-adapter.ts";
import { findHoldingByShownName, type HoldingItemDto } from "../../../../../packages/community-names/member-preview-adapter.ts";

export type PreviewRoleId = "member" | "second-member" | "moderator";
export type HighestBidStatus = "active" | "ended_unsettled" | "ended_refundable" | "sold" | "not_sold" | "cancelled" | "refunded";
export type HighestBidOpKind = "bid" | "settle" | "refundExpired" | "claimRefund" | "create" | "cancel";
export type SettleHoldingsVerdict = "settled" | "not_settled" | "unknown";
export interface KeyValueStore { setItem(key: string, value: string): void; removeItem(key: string): void; }
export type PendingHighestBidOp = {
  instanceId: string; kind: HighestBidOpKind; intentId: string; txHash: string | null;
  lotId?: string; tld?: string; label?: string; expectedPending?: string; name: string; signState: "signing" | "unknown" | "sent";
};
export type HighestBidPreviewSession = { readonly instanceId: string; readonly activeRoleId: PreviewRoleId; readonly communityName: string; readonly marketHref: string; readonly tlds: readonly string[] };
export type HighestBidLotView = {
  readonly lotId: string; readonly lotHash: string; readonly tld: string; readonly label: string; readonly name: string; readonly status: HighestBidStatus;
  readonly startPrice: string; readonly minBidIncrement: string; readonly minNextBid: string; readonly highestBid: string; readonly highestBidder: string;
  readonly highestRecipient: string; readonly bidCount: number; readonly startTime: number; readonly originalEndTime: number; readonly endTime: number;
  readonly hardEndTime: number; readonly settleDeadline: number; readonly completedAtSec?: number; readonly years: number; readonly maxRenewalPrice: string;
  readonly maxRoyaltyBps: number; readonly annualRenewalPrice: string; readonly settledPrice?: string; readonly enrollmentEpoch: number;
  readonly outbidPaidAmount?: string; readonly hasCreditedRefundForUser: boolean;
};
export type HighestBidPreviewState = {
  readonly chainNowSec: number; readonly role: PreviewRoleId; readonly wallet: string; readonly balanceAtomic: string;
  readonly paymentTokenDecimals: number; readonly minBidIncrement: string; readonly pendingRefund: string;
  readonly tlds: ReadonlyArray<{ readonly tld: string; readonly enrollmentEpoch: number; readonly royaltyBps: number }>;
  readonly lots: readonly HighestBidLotView[];
};
export type CheckLabelResponse = { readonly tld: string; readonly label: string; readonly normalizedLabel: string; readonly problem: string | null };

function toCentsCeil(atomic: bigint | string, decimals: number): bigint {
  const v = typeof atomic === "bigint" ? atomic : BigInt(atomic);
  if (v <= 0n) return 0n;
  if (decimals >= 2) { const step = 10n ** BigInt(decimals - 2); return (v + step - 1n) / step; }
  return v * (10n ** BigInt(2 - decimals));
}
export function formatUsdm(atomic: bigint | string, decimals: number): string {
  const cents = toCentsCeil(atomic, decimals);
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ","), rem = cents % 100n;
  return rem === 0n ? `$${whole}` : `$${whole}.${rem.toString().padStart(2, "0")}`;
}
export const atomicToBidFloor = (atomic: bigint | string, decimals: number): number => Number(toCentsCeil(atomic, decimals)) / 100;
export function atomicToBalanceFloor(atomic: bigint | string, decimals: number): number {
  const v = typeof atomic === "bigint" ? atomic : BigInt(atomic);
  if (v <= 0n) return 0;
  return decimals >= 2 ? Number(v / (10n ** BigInt(decimals - 2))) / 100 : Number(v * (10n ** BigInt(2 - decimals))) / 100;
}
export function parseUsdToAtomic(input: string, decimals: number): bigint | null {
  const clean = input.trim().replaceAll(",", "");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [w, f = ""] = clean.split(".");
  if (decimals >= 2) return BigInt(w!) * (10n ** BigInt(decimals)) + BigInt(f.padEnd(2, "0")) * (10n ** BigInt(decimals - 2));
  return f.length > decimals ? null : BigInt(w!) * (10n ** BigInt(decimals)) + BigInt(f.padEnd(decimals, "0"));
}
export function formatEndsIn(endTimeSec: number, nowSec: number): string {
  const rem = Math.max(0, endTimeSec - nowSec);
  if (rem >= 36 * 3600) return `${Math.round(rem / 86_400)} days`;
  if (rem < 60) return "under 1 minute";
  if (rem < 3600) { const m = Math.max(1, Math.ceil(rem / 60)); return m === 1 ? "1 minute" : `${m} minutes`; }
  const h = Math.max(1, Math.round(rem / 3600));
  return h === 1 ? "1 hour" : `${h} hours`;
}
export const formatAuctionTimeLeft = (endTimeSec: number, nowSec: number): string => `Auction, ${formatEndsIn(endTimeSec, nowSec)} left`;
export const highestBidStatusLabel = (s: HighestBidStatus): string =>
  s === "sold" ? "Sold" : s === "cancelled" ? "Cancelled" : s === "refunded" ? "Refunded" : s === "ended_unsettled" ? "Ended" : "Not sold";
export const classifySettleHoldings = (holdingsRes: { readonly indexUpToDate: boolean; readonly holdings: readonly HoldingItemDto[] } | null, name: string): SettleHoldingsVerdict =>
  !holdingsRes || holdingsRes.indexUpToDate !== true ? "unknown" : findHoldingByShownName(holdingsRes.holdings, name) ? "settled" : "not_settled";
export function persistPendingOp(storage: KeyValueStore, key: string, value: PendingHighestBidOp | null): boolean {
  try { if (value) storage.setItem(key, JSON.stringify(value)); else storage.removeItem(key); return true; } catch { return false; }
}
