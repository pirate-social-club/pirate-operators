// Pure browser- and Node-safe adapter for the local falling-price $USDm auction preview.
export {
  findHoldingByShownName, formatUsdmAtomic, formatUtcDay, mapHoldingToOwnedName,
  type HoldingItemDto, type HoldingsResponseDto, type PrimaryHandleResponseDto,
} from "./member-preview-adapter.ts";
import { findHoldingByShownName, type HoldingItemDto } from "./member-preview-adapter.ts";

export type PreviewRoleId = "member" | "second-member" | "moderator";
export type AuctionLotState = "active" | "sold" | "not_sold" | "cancelled";
export type BuySettlementVerdict = "settled" | "not_settled" | "unknown";
export type PendingOp = { instanceId: string; kind: "buy" | "cancel" | "create"; intentId: string; txHash: string | null; lotId?: string; name: string };
export type AuctionPreviewSession = { readonly instanceId: string; readonly activeRoleId: PreviewRoleId; readonly communityName: string; readonly marketHref: string; readonly tlds: readonly string[] };
export type AuctionLotView = {
  readonly lotId: string; readonly lotHash: string; readonly tld: string; readonly label: string; readonly name: string; readonly lotState: AuctionLotState;
  readonly startPrice: string; readonly floorPrice: string; readonly currentPrice: string | null; readonly priceInTwoHours: string | null;
  readonly displayPrice: string; readonly startTime: number; readonly endTime: number; readonly endedAt: number;
  readonly years: number; readonly maxRenewalPrice: string; readonly maxRoyaltyBps: number; readonly annualRenewalPrice: string;
  readonly actualBuyer: string | null; readonly enrollmentEpoch: number;
};
export type AuctionPreviewState = {
  readonly chainNowSec: number; readonly role: PreviewRoleId; readonly wallet: string; readonly balanceAtomic: string;
  readonly tlds: ReadonlyArray<{ readonly tld: string; readonly enrollmentEpoch: number; readonly royaltyBps: number }>;
  readonly lots: readonly AuctionLotView[];
};
export type CheckLabelResponse = { readonly tld: string; readonly label: string; readonly normalizedLabel: string; readonly problem: string | null };

const CENT = 10_000n;
export const ceilCentsAtomic = (atomic: bigint | string): bigint => { const v = typeof atomic === "bigint" ? atomic : BigInt(atomic); return v <= 0n ? 0n : ((v + CENT - 1n) / CENT) * CENT; };
export function formatCents(atomic: bigint | string): string {
  const c = ceilCentsAtomic(atomic) / CENT, w = (c / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ","), r = c % 100n;
  return r === 0n ? `$${w}` : `$${w}.${r.toString().padStart(2, "0")}`;
}
export const computeLinearPrice = (start: bigint, floor: bigint, startTime: bigint, endTime: bigint, at: bigint): bigint =>
  at <= startTime ? start : at >= endTime ? floor : start - ((start - floor) * (at - startTime)) / (endTime - startTime);
export function formatAuctionTimeLeft(endTimeSec: number, nowSec: number): string {
  const rem = Math.max(0, endTimeSec - nowSec);
  if (rem >= 36 * 3600) return `Auction, ${Math.round(rem / 86_400)} days left`;
  if (rem < 3600) return "Auction, under 1 hour left";
  const hours = Math.max(1, Math.round(rem / 3600));
  return hours === 1 ? "Auction, 1 hour left" : `Auction, ${hours} hours left`;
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
export function persistPendingOp(storage: Pick<Storage, "setItem" | "removeItem">, key: string, value: PendingOp | null): boolean {
  try { if (value) storage.setItem(key, JSON.stringify(value)); else storage.removeItem(key); return true; } catch { return false; }
}
