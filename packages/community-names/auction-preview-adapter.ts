// Pure browser- and Node-safe adapter for the local falling-price $USDm auction preview.
export {
  findHoldingByShownName, formatUsdmAtomic, formatUtcDay, mapHoldingToOwnedName,
  type HoldingItemDto, type HoldingsResponseDto, type PrimaryHandleResponseDto,
} from "./member-preview-adapter.ts";
import { findHoldingByShownName, type HoldingItemDto } from "./member-preview-adapter.ts";

export type PreviewRoleId = "member" | "second-member" | "moderator";
export type AuctionLotState = "active" | "sold" | "not_sold" | "cancelled";
export type BuySettlementVerdict = "settled" | "not_settled" | "unknown";

export type AuctionPreviewSession = { readonly instanceId: string; readonly activeRoleId: PreviewRoleId; readonly communityName: string; readonly marketHref: string; readonly tlds: readonly string[] };
export type AuctionLotView = {
  readonly lotId: string; readonly lotHash: string; readonly tld: string; readonly label: string; readonly name: string; readonly lotState: AuctionLotState;
  readonly startPrice: string; readonly floorPrice: string; readonly currentPrice: string | null; readonly priceInTwoHours: string | null;
  readonly startTime: number; readonly endTime: number; readonly years: number; readonly maxRenewalPrice: string; readonly maxRoyaltyBps: number;
  readonly annualRenewalPrice: string; readonly actualBuyer: string | null; readonly enrollmentEpoch: number;
};
export type AuctionPreviewState = {
  readonly chainNowSec: number; readonly role: PreviewRoleId; readonly wallet: string; readonly balanceAtomic: string;
  readonly tlds: ReadonlyArray<{ readonly tld: string; readonly enrollmentEpoch: number; readonly royaltyBps: number }>;
  readonly lots: readonly AuctionLotView[];
};
export type CheckLabelResponse = { readonly tld: string; readonly label: string; readonly normalizedLabel: string; readonly problem: string | null };

const CENT_ATOMIC = 10_000n;
export const ceilCentsAtomic = (atomic: bigint | string): bigint => { const v = typeof atomic === "bigint" ? atomic : BigInt(atomic); return v <= 0n ? 0n : ((v + CENT_ATOMIC - 1n) / CENT_ATOMIC) * CENT_ATOMIC; };
export function formatCents(atomic: bigint | string): string {
  const cents = ceilCentsAtomic(atomic) / CENT_ATOMIC;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const rem = cents % 100n;
  return rem === 0n ? `$${whole}` : `$${whole}.${rem.toString().padStart(2, "0")}`;
}
export const computeLinearPrice = (start: bigint, floor: bigint, startTime: bigint, endTime: bigint, at: bigint): bigint =>
  at <= startTime ? start : at >= endTime ? floor : start - ((start - floor) * (at - startTime)) / (endTime - startTime);
export function formatAuctionTimeLeft(endTimeSec: number, nowSec: number): string {
  const rem = Math.max(0, endTimeSec - nowSec), days = Math.floor(rem / 86_400);
  if (days >= 2) return `Auction, ${days} days left`;
  if (days === 1) return "Auction, 1 day left";
  const hours = Math.ceil(rem / 3600);
  return hours >= 2 ? `Auction, ${hours} hours left` : hours === 1 ? "Auction, 1 hour left" : "Auction, under 1 hour left";
}
export const endedStatusLabel = (state: AuctionLotState): string => (state === "sold" ? "Sold" : state === "cancelled" ? "Cancelled" : "Not sold");
export const classifyAuctionBuySettlement = (holdingsRes: { readonly indexUpToDate: boolean; readonly holdings: readonly HoldingItemDto[] } | null, name: string): BuySettlementVerdict =>
  !holdingsRes || holdingsRes.indexUpToDate !== true ? "unknown" : findHoldingByShownName(holdingsRes.holdings, name) ? "settled" : "not_settled";
export function parseUsdToAtomic(input: string): bigint | null {
  const clean = input.trim().replaceAll(",", "");
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return null;
  const [w, f = ""] = clean.split(".");
  return BigInt(w!) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}
