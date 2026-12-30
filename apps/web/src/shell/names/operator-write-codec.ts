// Pure BigInt/integer wire-payload builders and error mappers for C2 operator writes (Track Q2c-1).
// Wire shapes match packages/community-names/operator-write-intent.ts and
// services/pirate-operator-write-api.ts. Never uses floating-point arithmetic for money or royalty.
import type { NamePercents } from "./manage-names.tsx";
import { LENGTHS, dollars, type LengthPrices, type PremiumName } from "./names-model.ts";
import {
  formatTokenAmount,
  type OperatorLengthPrice,
  type OperatorOverrideItem,
  type OperatorOverridesResponse,
  type OperatorPolicyResponse,
  type OperatorTldSummary,
  type OperatorWriteBlockedPrice,
  type OperatorWriteChanges,
  type OperatorWritePremiumChange,
  type OperatorWritePricePair,
  type OperatorWriteReservationChange,
  type OperatorWriteReview,
} from "./operator-names-client.ts";

export const MAX_WRITE_ITEMS_PER_SAVE = 16;
const MAX_TOKEN_DECIMALS = 18;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_TIERS = 10;

/** Convert a decimal token amount string (e.g. "25.5", "1,000", "Free") to an atomic integer string
 * using BigInt only. Returns null if decimals, format, precision, or uint128 bounds fail. */
export function parseTokenAmountToAtomic(decimal: string, decimals: number | null): string | null {
  if (
    decimals === null ||
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > MAX_TOKEN_DECIMALS
  ) {
    return null;
  }
  const text = decimal.trim().replaceAll(",", "");
  if (!text || /^free$/iu.test(text)) {
    return "0";
  }
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(text);
  if (!match) {
    return null;
  }
  const whole = match[1]!;
  const rawFrac = match[2] ?? "";
  const trimmedFrac = rawFrac.replace(/0+$/u, "");
  if (trimmedFrac.length > decimals) {
    return null;
  }
  const scale = 10n ** BigInt(decimals);
  const paddedFrac = decimals > 0 ? trimmedFrac.padEnd(decimals, "0") : "";
  const atomic = BigInt(whole) * scale + (paddedFrac ? BigInt(paddedFrac) : 0n);
  if (atomic < 0n || atomic > MAX_UINT128) {
    return null;
  }
  return atomic.toString();
}

/** Convert a royalty percent string (e.g. "2.5", "0", "100") to integer basis points (0..10000)
 * using integer arithmetic only. */
export function parseRoyaltyPercentToBps(percent: string): number | null {
  const text = percent.trim();
  if (!text) return 0;
  const match = /^(\d{1,3})(?:\.(\d+))?$/u.exec(text);
  if (!match) return null;
  const whole = Number.parseInt(match[1]!, 10);
  const trimmedFrac = (match[2] ?? "").replace(/0+$/u, "");
  if (trimmedFrac.length > 2) return null;
  const frac = trimmedFrac ? Number.parseInt(trimmedFrac.padEnd(2, "0"), 10) : 0;
  const bps = whole * 100 + frac;
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) return null;
  return bps;
}

/** Extract exact C2 review metadata from the plain applied policy snapshot. */
export function buildWriteReview(
  policy: OperatorPolicyResponse | null | undefined,
  summary?: OperatorTldSummary | null,
): OperatorWriteReview | null {
  if (!policy || policy.retired) return null;
  const operator = policy.operator;
  const enrollmentEpoch = policy.enrollmentEpoch ?? summary?.enrollmentEpoch;
  if (
    typeof operator !== "string" ||
    !operator ||
    typeof enrollmentEpoch !== "number" ||
    !Number.isSafeInteger(enrollmentEpoch) ||
    enrollmentEpoch < 0 ||
    typeof policy.safeBlockNumber !== "string" ||
    !policy.safeBlockNumber ||
    typeof policy.safeBlockHash !== "string" ||
    !policy.safeBlockHash
  ) {
    return null;
  }
  return {
    operator,
    enrollmentEpoch,
    safeBlockNumber: policy.safeBlockNumber,
    safeBlockHash: policy.safeBlockHash,
  };
}

function tierForLength(
  lengthPrices: readonly OperatorLengthPrice[],
  length: number,
): OperatorLengthPrice | undefined {
  const direct = lengthPrices.find((item) => item.length === length);
  if (direct) return direct;
  const finalTier = lengthPrices.at(-1);
  if (finalTier?.repeats && length > finalTier.length) {
    return finalTier;
  }
  return undefined;
}

/** Build C2 `changes` for PricePage (`tiers` and/or `royaltyBps`), omitting unchanged fields.
 * Retains all existing tiers in wire order (including distinct renewals beyond 8 characters).
 * Returns `{ changes: null }` when nothing changed, or `{ error }` when inputs cannot be encoded. */
export function buildPriceChanges(
  nextPrices: LengthPrices,
  nextPercents: NamePercents,
  policy: OperatorPolicyResponse,
): { readonly changes: OperatorWriteChanges | null; readonly error?: string } {
  if (
    policy.paymentTokenDecimals === null ||
    policy.lengthPrices === null ||
    policy.lengthPrices.length === 0 ||
    policy.minFreeLabelLength === null
  ) {
    return { changes: null, error: "policy_incomplete" };
  }

  const decimals = policy.paymentTokenDecimals;
  const existing = policy.lengthPrices;
  const minFree = policy.minFreeLabelLength;
  const tierCount = Math.min(Math.max(8, existing.length), MAX_TIERS);
  const nextTiers: OperatorWritePricePair[] = [];

  for (let len = 1; len <= tierCount; len += 1) {
    const prev = tierForLength(existing, len);
    if (len > 8) {
      if (!prev) return { changes: null, error: "missing_existing_tier" };
      nextTiers.push({ primary: prev.primaryPrice, renewal: prev.annualRenewalPrice });
      continue;
    }

    const screenIndex = 8 - len;
    const screenPrice = nextPrices[screenIndex];
    if (!screenPrice || screenPrice.varies) {
      if (!prev) return { changes: null, error: "missing_existing_tier" };
      nextTiers.push({ primary: prev.primaryPrice, renewal: prev.annualRenewalPrice });
      continue;
    }

    if (len >= minFree) {
      const renewal = parseTokenAmountToAtomic(screenPrice.after ?? "0", decimals);
      if (renewal === null) return { changes: null, error: "invalid_renewal_price" };
      const primary =
        prev && prev.primaryPrice !== "0" ? prev.primaryPrice : "not_for_sale";
      nextTiers.push({ primary, renewal });
      continue;
    }

    if (screenPrice.off) {
      nextTiers.push({
        primary: "not_for_sale",
        renewal: prev?.annualRenewalPrice ?? "0",
      });
      continue;
    }

    const primary = parseTokenAmountToAtomic(screenPrice.first, decimals);
    if (primary === null || BigInt(primary) <= 0n) {
      return { changes: null, error: "invalid_primary_price" };
    }
    const renewal = parseTokenAmountToAtomic(screenPrice.after ?? screenPrice.first, decimals);
    if (renewal === null) {
      return { changes: null, error: "invalid_renewal_price" };
    }
    nextTiers.push({ primary, renewal });
  }

  const tiersChanged =
    nextTiers.length !== existing.length ||
    nextTiers.some(
      (tier, idx) =>
        tier.primary !== existing[idx]?.primaryPrice ||
        tier.renewal !== existing[idx]?.annualRenewalPrice,
    );

  const nextRoyaltyBps = parseRoyaltyPercentToBps(nextPercents.royalty);
  if (nextRoyaltyBps === null) {
    return { changes: null, error: "invalid_royalty" };
  }
  const royaltyChanged = policy.royaltyBps === null || nextRoyaltyBps !== policy.royaltyBps;

  if (!tiersChanged && !royaltyChanged) {
    return { changes: null };
  }

  return {
    changes: {
      ...(tiersChanged ? { tiers: nextTiers } : {}),
      ...(royaltyChanged ? { royaltyBps: nextRoyaltyBps } : {}),
    },
  };
}

function isProtectedHold(
  item: OperatorOverrideItem,
  operator: string | null | undefined,
  sellerSet: ReadonlySet<string>,
): boolean {
  if (item.reservedFor === null) return false;
  const claimant = item.reservedFor.toLowerCase();
  if (sellerSet.has(claimant)) return true;
  if (!operator) return true;
  return claimant !== operator.toLowerCase();
}

/** Build C2 `changes.premiums` diff for PremiumNamesPage (up to 16 changed names per save). */
export function buildPremiumChanges(
  nextNames: readonly PremiumName[],
  baseline: OperatorOverridesResponse,
  policy: OperatorPolicyResponse,
): { readonly changes: OperatorWriteChanges | null; readonly error?: string } {
  const decimals = policy.paymentTokenDecimals ?? baseline.paymentTokenDecimals;
  if (decimals === null) {
    return { changes: null, error: "missing_decimals" };
  }

  const sellerSet = new Set((baseline.sellers ?? []).map((addr) => addr.toLowerCase()));
  const byDisplay = new Map<string, OperatorOverrideItem>();
  const baselinePriced = new Map<string, { readonly wireLabel: string; readonly primary: string; readonly renewal: string }>();

  for (const item of baseline.overrides) {
    byDisplay.set(item.displayLabel, item);
    if (
      item.primaryPrice !== null &&
      item.primaryPrice !== "not_for_sale" &&
      item.primaryPrice !== "0"
    ) {
      baselinePriced.set(item.displayLabel, {
        wireLabel: item.label,
        primary: item.primaryPrice,
        renewal: item.annualRenewalPrice ?? item.primaryPrice,
      });
    }
  }

  const nextByDisplay = new Map<string, PremiumName>();
  for (const item of nextNames) {
    const label = item.label.trim();
    if (!label) continue;
    nextByDisplay.set(label, { label, price: item.price });
  }

  const changes: OperatorWritePremiumChange[] = [];

  for (const [displayLabel, entry] of nextByDisplay) {
    const existingItem = byDisplay.get(displayLabel);
    if (existingItem && isProtectedHold(existingItem, policy.operator, sellerSet)) {
      // Never modify a label held for another wallet or an auction.
      continue;
    }
    const primary = parseTokenAmountToAtomic(entry.price.first, decimals);
    if (primary === null || BigInt(primary) <= 0n) {
      return { changes: null, error: "invalid_primary_price" };
    }
    const renewal = parseTokenAmountToAtomic(entry.price.after ?? entry.price.first, decimals);
    if (renewal === null) {
      return { changes: null, error: "invalid_renewal_price" };
    }
    const prev = baselinePriced.get(displayLabel);
    if (!prev || prev.primary !== primary || prev.renewal !== renewal) {
      changes.push({
        label: existingItem?.label ?? displayLabel,
        price: { primary, renewal },
      });
    }
  }

  for (const [displayLabel, prev] of baselinePriced) {
    if (nextByDisplay.has(displayLabel)) continue;
    const existingItem = byDisplay.get(displayLabel);
    if (existingItem && isProtectedHold(existingItem, policy.operator, sellerSet)) {
      continue;
    }
    changes.push({ label: prev.wireLabel, price: null });
  }

  if (changes.length === 0) {
    return { changes: null };
  }
  if (changes.length > MAX_WRITE_ITEMS_PER_SAVE) {
    return { changes: null, error: "too_many_changes" };
  }

  return { changes: { premiums: changes } };
}

function defaultRenewalForLabel(
  label: string,
  policy: OperatorPolicyResponse,
  existing?: OperatorOverrideItem,
): string {
  if (existing?.annualRenewalPrice !== null && existing?.annualRenewalPrice !== undefined) {
    return existing.annualRenewalPrice;
  }
  const visibleLen = existing?.visibleLength ?? [...label].length;
  if (policy.lengthPrices && visibleLen >= 1) {
    const tier = tierForLength(policy.lengthPrices, visibleLen);
    if (tier) return tier.annualRenewalPrice;
  }
  return "0";
}

/** Build C2 `changes` for ReservedNamesPage (up to 16 changed names per save).
 * Blocks added names via `premiums: { primary: "not_for_sale", renewal }`, clears removed
 * operator blocks via `premiums: null`, and releases ONLY operator-held reservations.
 * NEVER sends the community entrance label or names held for other wallets/auctions. */
export function buildReservedChanges(
  nextNames: readonly string[],
  baseline: OperatorOverridesResponse,
  policy: OperatorPolicyResponse,
): { readonly changes: OperatorWriteChanges | null; readonly error?: string } {
  const sellerSet = new Set((baseline.sellers ?? []).map((addr) => addr.toLowerCase()));
  const operatorLower = policy.operator?.toLowerCase() ?? null;
  const entranceWire = policy.entranceLabel ?? baseline.entranceLabel;

  const byDisplay = new Map<string, OperatorOverrideItem>();
  const baselineReserved = new Map<string, OperatorOverrideItem>();

  for (const item of baseline.overrides) {
    byDisplay.set(item.displayLabel, item);
    if (item.isCommunityEntrance || (entranceWire && item.label === entranceWire)) {
      continue;
    }
    if (item.reservedFor !== null) {
      continue;
    }
    if (item.isBlocked) {
      baselineReserved.set(item.displayLabel, item);
    }
  }

  const nextSet = new Set<string>();
  for (const raw of nextNames) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    nextSet.add(trimmed);
  }

  const premiums: OperatorWritePremiumChange[] = [];
  const reservations: OperatorWriteReservationChange[] = [];

  for (const displayLabel of nextSet) {
    if (baselineReserved.has(displayLabel)) continue;
    const existing = byDisplay.get(displayLabel);
    if (existing?.isCommunityEntrance || (entranceWire && (existing?.label === entranceWire || displayLabel === entranceWire))) {
      continue;
    }
    if (existing && isProtectedHold(existing, policy.operator, sellerSet)) {
      continue;
    }
    const wireLabel = existing?.label ?? displayLabel;
    const renewal = defaultRenewalForLabel(displayLabel, policy, existing);
    premiums.push({
      label: wireLabel,
      price: { primary: "not_for_sale", renewal },
    });
  }

  for (const [displayLabel, item] of baselineReserved) {
    if (nextSet.has(displayLabel)) continue;
    if (item.isCommunityEntrance || (entranceWire && item.label === entranceWire)) {
      continue;
    }
    if (isProtectedHold(item, policy.operator, sellerSet)) {
      continue;
    }
    premiums.push({ label: item.label, price: null });
    if (
      item.reservedFor !== null &&
      operatorLower !== null &&
      item.reservedFor.toLowerCase() === operatorLower &&
      !sellerSet.has(operatorLower)
    ) {
      reservations.push({ label: item.label, claimant: null });
    }
  }

  if (premiums.length === 0 && reservations.length === 0) {
    return { changes: null };
  }
  if (premiums.length > MAX_WRITE_ITEMS_PER_SAVE || reservations.length > MAX_WRITE_ITEMS_PER_SAVE) {
    return { changes: null, error: "too_many_changes" };
  }

  return {
    changes: {
      ...(premiums.length > 0 ? { premiums } : {}),
      ...(reservations.length > 0 ? { reservations } : {}),
    },
  };
}

/** Build C2 `changes` to repair an unprotected community address (`entranceProtectionDrift === true`).
 * Sends the entrance label as a premium with `primary: "not_for_sale"` and its current length's
 * renewal price — NEVER as a reservation (which C2 rejects with `protected_entrance`). */
export function buildEntranceRepairChanges(
  policy: OperatorPolicyResponse,
  overrides?: OperatorOverridesResponse | null,
): OperatorWriteChanges | null {
  const entranceLabel = policy.entranceLabel ?? overrides?.entranceLabel;
  if (!entranceLabel) return null;
  const existing = overrides?.overrides.find(
    (item) => item.isCommunityEntrance || item.label === entranceLabel,
  );
  const renewal = defaultRenewalForLabel(entranceLabel, policy, existing);
  return {
    premiums: [
      {
        label: entranceLabel,
        price: { primary: "not_for_sale", renewal },
      },
    ],
  };
}

export interface BlockedPriceRoute {
  readonly lengthLabel: string;
  readonly formattedPrice: string;
  readonly message: string;
}

/** Map a C2 409 `blockedPrice` conflict to the specific length row it names using BigInt +
 * verified `paymentTokenDecimals` (never floats). */
export function mapBlockedPriceToLengthRow(
  blockedPrice: OperatorWriteBlockedPrice,
  paymentTokenDecimals: number | null,
  submittedTiers?: readonly OperatorWritePricePair[] | null,
  policyTiers?: readonly OperatorLengthPrice[] | null,
): BlockedPriceRoute {
  let matchedLength: number | null = null;
  if (submittedTiers && submittedTiers.length > 0) {
    const idx = submittedTiers.findIndex(
      (tier) =>
        tier.primary === blockedPrice.primary &&
        (blockedPrice.renewal === null || tier.renewal === blockedPrice.renewal),
    );
    if (idx >= 0) matchedLength = idx + 1;
  }
  if (matchedLength === null && policyTiers && policyTiers.length > 0) {
    const matched = policyTiers.find(
      (tier) =>
        tier.primaryPrice === blockedPrice.primary &&
        (blockedPrice.renewal === null || tier.annualRenewalPrice === blockedPrice.renewal),
    );
    if (matched) matchedLength = matched.length;
  }

  const lengthLabel =
    matchedLength === null
      ? "Length price"
      : matchedLength <= 8
        ? LENGTHS[8 - matchedLength]!
        : `${matchedLength} characters`;

  let formattedPrice: string;
  if (blockedPrice.primary === "not_for_sale") {
    formattedPrice = "Off";
  } else {
    const formatted = formatTokenAmount(blockedPrice.primary, paymentTokenDecimals);
    formattedPrice = formatted !== null ? dollars(formatted) : blockedPrice.primary;
  }

  return {
    lengthLabel,
    formattedPrice,
    message: `${lengthLabel}: ${formattedPrice} can’t be saved right now.`,
  };
}
