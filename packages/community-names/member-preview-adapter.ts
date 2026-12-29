// Pure browser- and Node-safe adapter between the Delivery 1 + Delivery 2
// pirate-names backend contracts and the approved SolidJS member screens
// (`ChooseHandleOnTld`, `HandlesList`, `NameSite`, `NameSiteEmpty`).
// Zero `node:*` imports so the Vite browser bundle can import this directly.

export type PreviewMemberId = "new-member" | "existing-member";

export interface PreviewMemberSummary {
  readonly id: PreviewMemberId;
  readonly label: string;
  readonly bio: string;
}

export interface PreviewSessionResponse {
  readonly instanceId: string;
  readonly activeMemberId: PreviewMemberId;
  readonly communityName: string;
  readonly communityHref: string;
  readonly marketHref: string;
  readonly members: readonly PreviewMemberSummary[];
}

export type PreviewAnswerKind =
  | "empty"
  | "available"
  | "priced"
  | "taken"
  | "reserved"
  | "emoji"
  | "invalid"
  | "used";

export interface PreviewTldQuoteEntry {
  readonly tld: string;
  readonly claimsEnabled: boolean;
  readonly kind: PreviewAnswerKind;
  readonly price?: string;
  readonly priceAtomic?: string;
  readonly renewal: string;
  readonly annualRenewalPriceAtomic?: string;
  readonly renewalToken?: string;
  readonly royaltyBps?: number;
  readonly shownName?: string;
  readonly reason?: string;
}

export type PreviewWalletResponse = { wallet: string; balanceAtomic: string; chainNowSec: number; yearSeconds: number; renewalPrices: Record<string, string> };
export type PreviewRenewChoice = { years: number; price: string; priceAtomic: string; expires: string; enough: boolean };

export interface PreviewQuoteResponse {
  readonly label: string;
  readonly normalizedLabel: string;
  readonly tlds: readonly string[];
  readonly answers: Record<string, PreviewTldQuoteEntry>;
}

export interface HoldingItemDto {
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly generation: string;
  readonly owner: string;
  readonly recordVersion: string;
  readonly status: "active" | "grace";
  readonly expiresAt: string;
  readonly graceEndsAt: string;
  readonly renewable: true;
  readonly selectable: boolean;
  readonly mintedKind: "free" | "paid" | "gift";
  readonly isChosen: boolean;
}

export interface PrimarySelectionDto {
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly generation: string;
  readonly expectedRecordVersion: string;
  readonly chosenWallet: string;
  readonly selectionRevision: number;
  readonly chosenAtMs: number;
}

export interface HoldingsResponseDto {
  readonly schema: "pirate.v5-member-holdings/1";
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
  readonly wallets: readonly string[];
  readonly selectionRevision: number;
  readonly primary: PrimarySelectionDto | null;
  readonly holdings: readonly HoldingItemDto[];
}

export interface ReceivedItemDto {
  readonly periodId: string;
  readonly message: "You received a name";
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly tokenId: string;
  readonly owner: string;
  readonly status: "active" | "grace";
  readonly receivedKind: "transfer" | "gift" | "paid_for_you";
  readonly from: string;
  readonly blockNumber: string;
  readonly receivedAtMs: number;
  readonly isChosen: boolean;
}

export interface ReceivedResponseDto {
  readonly schema: "pirate.v5-member-received/1";
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
  readonly wallets: readonly string[];
  readonly items: readonly ReceivedItemDto[];
}

export interface PrimaryHandleResponseDto {
  readonly schema: "pirate.v5-primary-handle/1";
  readonly indexUpToDate?: boolean;
  readonly indexedBlockNumber?: string | null;
  readonly selectionRevision: number;
  readonly primary: PrimarySelectionDto | null;
}

export interface TldsResponseDto {
  readonly schema: "pirate.v4-name-tlds/1";
  readonly tlds: ReadonlyArray<{
    readonly tld: string;
    readonly claimsEnabled: boolean;
    readonly order: number;
  }>;
}

export interface MineResponseDto {
  readonly schema: "pirate.v4-name-mine/1";
  readonly tld: string;
  readonly claim: {
    readonly state: "pending" | "consumed" | "expired-unconsumed";
    readonly tld: string;
    readonly label: string;
    readonly name: string;
    readonly shownName: string;
  } | null;
  readonly tlds?: ReadonlyArray<{
    readonly tld: string;
    readonly claimsEnabled: boolean;
    readonly claim: {
      readonly state: "pending" | "consumed" | "expired-unconsumed";
      readonly tld: string;
      readonly label: string;
      readonly name: string;
      readonly shownName: string;
    } | null;
  }>;
}

export interface ClaimResponseDto {
  readonly schema: "pirate.v4-name-claim/1";
  readonly requestId: string;
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly state: "pending" | "consumed" | "expired-unconsumed";
}

/** Structural match for `OwnedName` in `apps/web/src/shell/names/names-model.ts`. */
export interface PreviewOwnedName {
  readonly name: string;
  readonly expires: string;
  readonly days: number;
  readonly renewBy: string;
}

/** Structural match for `NameAnswer` in `apps/web/src/shell/names/claim-names.tsx`. */
export type PreviewNameAnswer =
  | { readonly kind: "empty" | "available" | "taken" | "reserved" | "emoji" | "invalid" | "used" }
  | { readonly kind: "priced"; readonly price: string };

const USD_DECIMALS = 6n;
const USD_SCALE = 10n ** USD_DECIMALS;

/** Format 6-decimal atomic USDm into a plain dollar string without a leading `$`
 * (matching `dollars()` in `names-model.ts`, e.g. `"0"`, `"1"`, `"25"`, `"1,000"`, `"1.5"`). */
export function formatUsdmAtomic(atomic: bigint | string): string {
  const value = typeof atomic === "bigint" ? atomic : BigInt(atomic);
  if (value <= 0n) return "0";
  const whole = value / USD_SCALE;
  const frac = value % USD_SCALE;
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (frac === 0n) return wholeFormatted;
  const fracStr = frac.toString().padStart(6, "0").replace(/0+$/, "");
  return `${wholeFormatted}.${fracStr}`;
}

export function mapQuoteStateToAnswer(input: {
  readonly empty: boolean;
  readonly invalidEmoji?: boolean;
  readonly invalidLabel?: boolean;
  readonly hasUsedFreeOnTld?: boolean;
  readonly eligible?: boolean;
  readonly reason?: string;
  readonly paidPriceAtomic?: string | null;
  readonly salesEnabled?: boolean;
  readonly claimsEnabled?: boolean;
}): { readonly kind: PreviewAnswerKind; readonly price?: string } {
  if (input.empty) return { kind: "empty" };
  if (input.invalidEmoji) return { kind: "emoji" };
  if (input.invalidLabel) return { kind: "invalid" };
  if (input.reason === "name_taken") return { kind: "taken" };
  if (input.reason === "name_reserved" || input.reason === "name_unavailable") {
    return { kind: "reserved" };
  }
  if (input.paidPriceAtomic !== undefined && input.paidPriceAtomic !== null && input.salesEnabled !== false) {
    return { kind: "priced", price: formatUsdmAtomic(input.paidPriceAtomic) };
  }
  if (input.hasUsedFreeOnTld) return { kind: "used" };
  if (input.eligible && input.claimsEnabled !== false) return { kind: "available" };
  return { kind: "reserved" };
}

export function toNameAnswer(entry: PreviewTldQuoteEntry | undefined): PreviewNameAnswer {
  if (!entry) return { kind: "empty" };
  if (entry.kind === "priced") {
    return { kind: "priced", price: entry.price ?? "0" };
  }
  return { kind: entry.kind };
}

export function canClaimOrBuy(entry: PreviewTldQuoteEntry | undefined): boolean {
  return entry?.kind === "available" || entry?.kind === "priced";
}

/** Pick the best TLD when the user types a label so a taken/used TLD never blocks an available one. */
export function pickPreferredTld(
  tlds: readonly string[],
  currentTld: string,
  answers: Record<string, PreviewTldQuoteEntry>,
): string {
  if (tlds.length === 0) return currentTld;
  if (tlds.includes(currentTld) && canClaimOrBuy(answers[currentTld])) {
    return currentTld;
  }
  const usable = tlds.find((tld) => canClaimOrBuy(answers[tld]));
  if (usable) return usable;
  const unused = tlds.find((tld) => answers[tld]?.kind !== "used");
  if (unused) return unused;
  return tlds.includes(currentTld) ? currentTld : tlds[0]!;
}

const UTC_DAY_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const UTC_DAY_NO_YEAR_FORMAT = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

export function formatUtcDay(epochSeconds: number | string): string {
  const sec = typeof epochSeconds === "number" ? epochSeconds : Number(epochSeconds);
  return UTC_DAY_FORMAT.format(sec * 1000);
}

export function formatUtcDayNoYear(epochSeconds: number | string): string {
  const sec = typeof epochSeconds === "number" ? epochSeconds : Number(epochSeconds);
  return UTC_DAY_NO_YEAR_FORMAT.format(sec * 1000);
}

export function mapHoldingToOwnedName(
  holding: HoldingItemDto,
  nowSec = Math.floor(Date.now() / 1000),
): PreviewOwnedName {
  const expiresAtSec = Number(holding.expiresAt);
  const graceEndsAtSec = Number(holding.graceEndsAt);
  const days = Math.floor((expiresAtSec - nowSec) / 86_400);
  return {
    name: holding.shownName,
    expires: formatUtcDay(expiresAtSec),
    days,
    renewBy: formatUtcDayNoYear(graceEndsAtSec),
  };
}

export function findHoldingByShownName(
  holdings: readonly HoldingItemDto[],
  shownName: string,
): HoldingItemDto | undefined {
  return holdings.find((item) => item.shownName === shownName || item.name === shownName);
}

export function usedFreeTldsFromMine(mine: MineResponseDto | null): Set<string> {
  const used = new Set<string>();
  if (!mine) return used;
  if (mine.tlds && mine.tlds.length > 0) {
    for (const entry of mine.tlds) {
      if (entry.claim && entry.claim.state !== "expired-unconsumed") {
        used.add(entry.tld);
      }
    }
    return used;
  }
  if (mine.claim && mine.claim.state !== "expired-unconsumed") {
    used.add(mine.tld);
  }
  return used;
}

export function formatUsdWorth(atomic: bigint | string): string {
  const v = typeof atomic === "bigint" ? atomic : BigInt(atomic);
  const c = v <= 0n ? 0n : v / 10_000n;
  return `$${(c / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${(c % 100n).toString().padStart(2, "0")}`;
}

export function buildRenewChoices(input: { currentExpirySec: number; yearSeconds: number; annualRenewalPriceAtomic: string; balanceAtomic: string }): PreviewRenewChoice[] {
  const annual = BigInt(input.annualRenewalPriceAtomic);
  const balance = BigInt(input.balanceAtomic);
  return [1, 2, 5].map((years) => {
    const cost = annual * BigInt(years);
    return { years, price: formatUsdmAtomic(cost), priceAtomic: cost.toString(), expires: formatUtcDay(input.currentExpirySec + years * input.yearSeconds), enough: balance >= cost };
  });
}

export type HoldingsSettlementVerdict = "settled" | "not_settled" | "unknown";

export function classifyHoldingsSettlement(
  holdingsRes: { readonly indexUpToDate: boolean; readonly holdings: readonly HoldingItemDto[] } | null,
  pending: { readonly action: "buy" | "renew"; readonly name: string; readonly years: number; readonly expectedExpiry?: string; readonly yearSeconds?: number },
): HoldingsSettlementVerdict {
  if (!holdingsRes || holdingsRes.indexUpToDate !== true) return "unknown";
  const match = findHoldingByShownName(holdingsRes.holdings, pending.name);
  if (pending.action === "buy") return match ? "settled" : "not_settled";
  if (!pending.expectedExpiry || !pending.yearSeconds) return "unknown";
  const needed = BigInt(pending.expectedExpiry) + BigInt(pending.years) * BigInt(pending.yearSeconds);
  return match && BigInt(match.expiresAt) >= needed ? "settled" : "not_settled";
}

export async function completeSettledPayment(opts: {
  readonly isBuy: boolean;
  readonly refresh: () => Promise<boolean>;
  readonly setPrimary: () => Promise<void>;
  readonly isConflict: (err: unknown) => boolean;
}): Promise<"done" | "retry"> {
  try {
    if (!(await opts.refresh())) return "retry";
    if (opts.isBuy) {
      try { await opts.setPrimary(); } catch (err) { if (!opts.isConflict(err)) return "retry"; }
      if (!(await opts.refresh())) return "retry";
    }
    return "done";
  } catch {
    return "retry";
  }
}

export function buildClaimRequestBody(input: {
  readonly tld: string;
  readonly label: string;
  readonly quote: PreviewTldQuoteEntry;
  readonly idempotencyKey: string;
  readonly selectAsPrimary?: boolean;
}): Record<string, unknown> {
  return {
    idempotencyKey: input.idempotencyKey,
    tld: input.tld,
    label: input.label,
    ...(input.quote.annualRenewalPriceAtomic !== undefined
      ? { maxAnnualRenewalPriceAtomic: input.quote.annualRenewalPriceAtomic }
      : {}),
    ...(input.quote.renewalToken !== undefined ? { renewalToken: input.quote.renewalToken } : {}),
    ...(input.quote.royaltyBps !== undefined ? { maxRoyaltyBps: input.quote.royaltyBps } : {}),
    selectAsPrimary: input.selectAsPrimary ?? true,
  };
}
