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
  type OperatorWritePreviewRequest,
  type OperatorWritePricePair,
  type OperatorWriteReservationChange,
  type OperatorWriteReview,
} from "./operator-names-client.ts";

export const MAX_WRITE_ITEMS_PER_SAVE = 16;
const MAX_TOKEN_DECIMALS = 18;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_TIERS = 10;
const ASCII_LABEL_RE = /^[a-z0-9-]{1,63}$/;
const STRICT_DECIMAL_RE = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?$/u;
const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Browser-safe RFC 3492 punycode decoder (without `node:url`) for computing canonical visual length
 * of `xn--` emoji labels in the browser. */
function decodePunycode(input: string): string | null {
  const base = 36;
  const tMin = 1;
  const tMax = 26;
  const skew = 38;
  const damp = 700;
  let n = 128;
  let bias = 72;
  let i = 0;

  const output: number[] = [];
  const delim = input.lastIndexOf("-");
  const basicEnd = delim > 0 ? delim : 0;
  for (let j = 0; j < basicEnd; j += 1) {
    const cp = input.charCodeAt(j);
    if (cp >= 0x80) return null;
    output.push(cp);
  }

  let index = delim > 0 ? delim + 1 : 0;
  while (index < input.length) {
    const oldI = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= input.length) return null;
      const code = input.charCodeAt(index);
      index += 1;
      const digit =
        code >= 48 && code <= 57
          ? code - 22
          : code >= 65 && code <= 90
            ? code - 65
            : code >= 97 && code <= 122
              ? code - 97
              : base;
      if (digit >= base) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
      if (!Number.isSafeInteger(w) || !Number.isSafeInteger(i)) return null;
    }

    const outLen = output.length + 1;
    let delta = oldI === 0 ? Math.floor((i - oldI) / damp) : (i - oldI) >> 1;
    delta += Math.floor(delta / outLen);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    bias = Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) return null;
    output.splice(i, 0, n);
    i += 1;
  }

  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

/** Canonicalize a user-supplied or wire label (ASCII, uppercase, Unicode emoji, or `xn--` punycode)
 * to its lowercase DNS ASCII wire label using WHATWG URL / IDNA parsing. */
export function canonicalLabelAscii(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed || /[\s./\\@:?#%\x00-\x1f\x7f]/.test(trimmed)) return null;
  let host: string;
  try {
    const parsed = new URL(`https://${trimmed}.harbor`);
    if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    host = parsed.hostname;
  } catch {
    return null;
  }
  if (!host.endsWith(".harbor")) return null;
  const ascii = host.slice(0, -".harbor".length);
  if (!ASCII_LABEL_RE.test(ascii) || ascii.startsWith("-") || ascii.endsWith("-")) return null;
  if (ascii.slice(2, 4) === "--" && (!ascii.startsWith("xn--") || ascii.length <= 4)) return null;
  return ascii;
}

/** Compute canonical visual grapheme length for any label (ASCII, Unicode emoji, or `xn--` punycode).
 * Never uses raw ASCII byte length for punycode emoji labels. */
export function canonicalLabelVisualLength(rawInput: string): number | null {
  const ascii = canonicalLabelAscii(rawInput);
  if (!ascii) return null;
  if (!ascii.startsWith("xn--")) {
    return ascii.length;
  }
  const decoded = decodePunycode(ascii.slice(4));
  if (!decoded) return null;
  const graphemes = Array.from(graphemeSegmenter.segment(decoded), (seg) => seg.segment);
  return graphemes.length > 0 ? graphemes.length : null;
}

/** Convert a decimal token amount string (e.g. "25.5", "1,000", "Free") to an atomic integer string
 * using BigInt only. Rejects malformed comma grouping such as "1,5" (never turns it into 15). */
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
  const text = decimal.trim();
  if (!text || /^free$/iu.test(text)) {
    return "0";
  }
  if (!STRICT_DECIMAL_RE.test(text)) {
    return null;
  }
  const normalized = text.replaceAll(",", "");
  const [whole, rawFrac = ""] = normalized.split(".");
  if (!whole) return null;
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

/** True when PricePage's fixed 8-row editor can faithfully represent and save this policy's tiers.
 * Non-standard free thresholds (`minFreeLabelLength !== 8`) or `distinctLongRenewals: true` stay read-only. */
export function isPricePolicyEditable(policy: OperatorPolicyResponse | null | undefined): boolean {
  return Boolean(
    policy &&
      !policy.retired &&
      policy.paymentTokenDecimals !== null &&
      policy.lengthPrices !== null &&
      policy.lengthPrices.length > 0 &&
      policy.minFreeLabelLength === 8 &&
      policy.distinctLongRenewals !== true,
  );
}

/** Build C2 `changes` for PricePage (`tiers` and/or `royaltyBps`), omitting unchanged fields.
 * Retains all existing tiers in wire order; when `lengthPrices.length > 8` with uniform `8+` renewals
 * (`distinctLongRenewals !== true`), editing `8+` updates all tiers >= 8 uniformly; preserves shorter
 * repeating `lengthPrices` arrays untouched when no length price changed. */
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
  let effectivePriceChanged = false;
  const uniformLongRenewals = policy.distinctLongRenewals !== true && existing.length > 8;
  let uniformEightPlusRenewal: string | null = null;

  for (let len = 1; len <= tierCount; len += 1) {
    const prev = tierForLength(existing, len);
    if (len > 8) {
      if (!prev) return { changes: null, error: "missing_existing_tier" };
      if (uniformLongRenewals && uniformEightPlusRenewal !== null) {
        const pair: OperatorWritePricePair = {
          primary: prev.primaryPrice,
          renewal: uniformEightPlusRenewal,
        };
        nextTiers.push(pair);
        if (pair.renewal !== prev.annualRenewalPrice) {
          effectivePriceChanged = true;
        }
      } else {
        nextTiers.push({ primary: prev.primaryPrice, renewal: prev.annualRenewalPrice });
      }
      continue;
    }

    const screenIndex = 8 - len;
    const screenPrice = nextPrices[screenIndex];
    let pair: OperatorWritePricePair;
    if (!screenPrice || screenPrice.varies) {
      if (!prev) return { changes: null, error: "missing_existing_tier" };
      pair = { primary: prev.primaryPrice, renewal: prev.annualRenewalPrice };
    } else if (len >= minFree) {
      const renewal = parseTokenAmountToAtomic(screenPrice.after ?? "0", decimals);
      if (renewal === null) return { changes: null, error: "invalid_renewal_price" };
      const primary =
        prev && prev.primaryPrice !== "0" ? prev.primaryPrice : "not_for_sale";
      pair = { primary, renewal };
      if (len === 8) {
        uniformEightPlusRenewal = renewal;
      }
    } else if (screenPrice.off) {
      pair = {
        primary: "not_for_sale",
        renewal: prev?.annualRenewalPrice ?? "0",
      };
    } else {
      const primary = parseTokenAmountToAtomic(screenPrice.first, decimals);
      if (primary === null || BigInt(primary) <= 0n) {
        return { changes: null, error: "invalid_primary_price" };
      }
      const renewal = parseTokenAmountToAtomic(screenPrice.after ?? screenPrice.first, decimals);
      if (renewal === null) return { changes: null, error: "invalid_renewal_price" };
      pair = { primary, renewal };
    }

    nextTiers.push(pair);
    if (!prev || pair.primary !== prev.primaryPrice || pair.renewal !== prev.annualRenewalPrice) {
      effectivePriceChanged = true;
    }
  }

  const nextRoyaltyBps = parseRoyaltyPercentToBps(nextPercents.royalty);
  if (nextRoyaltyBps === null) {
    return { changes: null, error: "invalid_royalty" };
  }
  const royaltyChanged = policy.royaltyBps === null || nextRoyaltyBps !== policy.royaltyBps;

  if (!effectivePriceChanged && !royaltyChanged) {
    return { changes: null };
  }

  return {
    changes: {
      ...(effectivePriceChanged ? { tiers: nextTiers } : {}),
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

function isOwnOperatorReservation(
  item: OperatorOverrideItem,
  operator: string | null | undefined,
  sellerSet: ReadonlySet<string>,
): boolean {
  if (item.reservedFor === null || !operator) return false;
  const claimant = item.reservedFor.toLowerCase();
  return claimant === operator.toLowerCase() && !sellerSet.has(claimant);
}

function canonicalItemKey(item: OperatorOverrideItem): string {
  return canonicalLabelAscii(item.label) ?? item.label.toLowerCase();
}

/** Build C2 `changes.premiums` diff for PremiumNamesPage (up to 16 changed names per save).
 * Matches existing overrides and protected holds by canonical ASCII wire label. */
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
  const byWire = new Map<string, OperatorOverrideItem>();
  const baselinePriced = new Map<
    string,
    { readonly wireLabel: string; readonly primary: string; readonly renewal: string }
  >();

  for (const item of baseline.overrides) {
    const wire = canonicalItemKey(item);
    byWire.set(wire, item);
    if (
      item.primaryPrice !== null &&
      item.primaryPrice !== "not_for_sale" &&
      item.primaryPrice !== "0"
    ) {
      baselinePriced.set(wire, {
        wireLabel: item.label,
        primary: item.primaryPrice,
        renewal: item.annualRenewalPrice ?? item.primaryPrice,
      });
    }
  }

  const entranceWire = (() => {
    const raw = policy.entranceLabel ?? baseline.entranceLabel;
    return raw ? canonicalLabelAscii(raw) ?? raw.toLowerCase() : null;
  })();

  const nextByWire = new Map<string, { readonly rawLabel: string; readonly price: PremiumName["price"] }>();
  for (const item of nextNames) {
    const trimmed = item.label.trim();
    if (!trimmed) continue;
    const wire = canonicalLabelAscii(trimmed);
    if (!wire) {
      return { changes: null, error: "invalid_label" };
    }
    if (nextByWire.has(wire)) {
      return { changes: null, error: "duplicate_label" };
    }
    nextByWire.set(wire, { rawLabel: trimmed, price: item.price });
  }

  const changes: OperatorWritePremiumChange[] = [];

  for (const [wire, entry] of nextByWire) {
    const existingItem = byWire.get(wire);
    const primary = parseTokenAmountToAtomic(entry.price.first, decimals);
    if (primary === null || BigInt(primary) <= 0n) {
      return { changes: null, error: "invalid_primary_price" };
    }
    const renewal = parseTokenAmountToAtomic(entry.price.after ?? entry.price.first, decimals);
    if (renewal === null) {
      return { changes: null, error: "invalid_renewal_price" };
    }
    const prev = baselinePriced.get(wire);
    const changed = !prev || prev.primary !== primary || prev.renewal !== renewal;
    if (!changed) continue;

    if (existingItem?.isCommunityEntrance || (entranceWire && wire === entranceWire)) {
      return { changes: null, error: "protected_entrance" };
    }
    if (existingItem && isProtectedHold(existingItem, policy.operator, sellerSet)) {
      return { changes: null, error: "protected_hold" };
    }
    changes.push({
      label: existingItem?.label ?? wire,
      price: { primary, renewal },
    });
  }

  for (const [wire, prev] of baselinePriced) {
    if (nextByWire.has(wire)) continue;
    const existingItem = byWire.get(wire);
    if (existingItem?.isCommunityEntrance || (entranceWire && wire === entranceWire)) {
      return { changes: null, error: "protected_entrance" };
    }
    if (existingItem && isProtectedHold(existingItem, policy.operator, sellerSet)) {
      return { changes: null, error: "protected_hold" };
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

function tierRenewalForVisualLength(
  visualLength: number | null,
  policy: OperatorPolicyResponse,
): string {
  if (policy.lengthPrices && visualLength !== null && visualLength >= 1) {
    const tier = tierForLength(policy.lengthPrices, visualLength);
    if (tier) return tier.annualRenewalPrice;
  }
  return "0";
}

/** Build C2 `changes` for ReservedNamesPage (up to 16 changed names per save).
 * Blocks added names via `premiums: { primary: "not_for_sale", renewal }`, clears removed
 * operator blocks via `premiums: null`, and releases ONLY operator-held non-seller reservations
 * via `reservations: { label, claimant: null }` without wiping unrelated paid prices.
 * Matches all labels by canonical ASCII wire label and fails closed on protected holds/entrance. */
export function buildReservedChanges(
  nextNames: readonly string[],
  baseline: OperatorOverridesResponse,
  policy: OperatorPolicyResponse,
): { readonly changes: OperatorWriteChanges | null; readonly error?: string } {
  const sellerSet = new Set((baseline.sellers ?? []).map((addr) => addr.toLowerCase()));
  const entranceWire = (() => {
    const raw = policy.entranceLabel ?? baseline.entranceLabel;
    return raw ? canonicalLabelAscii(raw) ?? raw.toLowerCase() : null;
  })();

  const byWire = new Map<string, OperatorOverrideItem>();
  const baselineReserved = new Map<string, OperatorOverrideItem>();

  for (const item of baseline.overrides) {
    const wire = canonicalItemKey(item);
    byWire.set(wire, item);
    if (item.isCommunityEntrance || (entranceWire && wire === entranceWire)) {
      continue;
    }
    if (isOwnOperatorReservation(item, policy.operator, sellerSet)) {
      baselineReserved.set(wire, item);
    } else if (item.reservedFor === null && item.isBlocked) {
      baselineReserved.set(wire, item);
    }
  }

  const nextWires = new Set<string>();
  for (const raw of nextNames) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const wire = canonicalLabelAscii(trimmed);
    if (!wire) {
      return { changes: null, error: "invalid_label" };
    }
    if (nextWires.has(wire)) {
      return { changes: null, error: "duplicate_label" };
    }
    nextWires.add(wire);
  }

  const premiums: OperatorWritePremiumChange[] = [];
  const reservations: OperatorWriteReservationChange[] = [];

  for (const wire of nextWires) {
    if (baselineReserved.has(wire)) continue;
    const existing = byWire.get(wire);
    if (existing?.isCommunityEntrance || (entranceWire && wire === entranceWire)) {
      return { changes: null, error: "protected_entrance" };
    }
    if (existing && isProtectedHold(existing, policy.operator, sellerSet)) {
      return { changes: null, error: "protected_hold" };
    }
    const visualLen = existing?.visibleLength ?? canonicalLabelVisualLength(wire);
    const renewal =
      existing?.annualRenewalPrice !== null && existing?.annualRenewalPrice !== undefined
        ? existing.annualRenewalPrice
        : tierRenewalForVisualLength(visualLen, policy);
    premiums.push({
      label: existing?.label ?? wire,
      price: { primary: "not_for_sale", renewal },
    });
  }

  for (const [wire, item] of baselineReserved) {
    if (nextWires.has(wire)) continue;
    if (item.isCommunityEntrance || (entranceWire && wire === entranceWire)) {
      return { changes: null, error: "protected_entrance" };
    }
    if (isProtectedHold(item, policy.operator, sellerSet)) {
      return { changes: null, error: "protected_hold" };
    }
    const ownHold = isOwnOperatorReservation(item, policy.operator, sellerSet);
    if (ownHold) {
      reservations.push({ label: item.label, claimant: null });
      // Only clear the premium price if it was a block (`not_for_sale`); preserve unrelated paid prices!
      if (item.isBlocked) {
        premiums.push({ label: item.label, price: null });
      }
    } else if (item.isBlocked) {
      premiums.push({ label: item.label, price: null });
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
 * Sends the entrance label as a premium with `primary: "not_for_sale"` and the renewal of its
 * canonical visual length's current tier (never raw wire byte length or a stale paid override renewal). */
export function buildEntranceRepairChanges(
  policy: OperatorPolicyResponse,
  overrides?: OperatorOverridesResponse | null,
): OperatorWriteChanges | null {
  const entranceLabel = policy.entranceLabel ?? overrides?.entranceLabel;
  if (!entranceLabel) return null;
  const entranceWire = canonicalLabelAscii(entranceLabel) ?? entranceLabel.toLowerCase();
  const existing = overrides?.overrides.find(
    (item) => item.isCommunityEntrance || canonicalItemKey(item) === entranceWire,
  );
  const visualLen = canonicalLabelVisualLength(entranceWire) ?? existing?.visibleLength ?? null;
  const renewal = tierRenewalForVisualLength(visualLen, policy);
  return {
    premiums: [
      {
        label: existing?.label ?? entranceWire,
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

/** Verify whether a complete, newer safe snapshot of the SAME binding matches EVERY requested
 * change in `request`. Used by `SaveSheet` `phase: "unsure"` (`onCheck`) to confirm full completion
 * without ever unlocking the next step of an old multi-step plan. */
export function doesSafeSnapshotMatchRequest(
  request: OperatorWritePreviewRequest,
  policy: OperatorPolicyResponse | null | undefined,
  overrides: OperatorOverridesResponse | null | undefined,
): boolean {
  if (!policy || policy.retired) return false;
  if (
    typeof policy.operator !== "string" ||
    policy.operator.toLowerCase() !== request.review.operator.toLowerCase() ||
    policy.enrollmentEpoch !== request.review.enrollmentEpoch ||
    policy.safeBlockNumber === null ||
    policy.safeBlockHash === null
  ) {
    return false;
  }
  // Must be a strictly newer safe block (never accept a different hash at the same block height).
  try {
    const curBlock = BigInt(policy.safeBlockNumber);
    const reqBlock = BigInt(request.review.safeBlockNumber);
    if (curBlock <= reqBlock) return false;
  } catch {
    return false;
  }

  return snapshotContainsChanges(request.changes, policy, overrides);
}

/** Compare values only. A confirmed save can refresh its form without proving completion again. */
export function snapshotContainsChanges(
  changes: OperatorWriteChanges,
  policy: OperatorPolicyResponse,
  overrides: OperatorOverridesResponse | null | undefined,
): boolean {
  if (changes.salesEnabled !== undefined && policy.salesEnabled !== changes.salesEnabled) {
    return false;
  }
  if (changes.royaltyBps !== undefined && policy.royaltyBps !== changes.royaltyBps) {
    return false;
  }
  if (changes.tiers !== undefined) {
    if (!policy.lengthPrices || policy.lengthPrices.length !== changes.tiers.length) {
      return false;
    }
    for (let i = 0; i < changes.tiers.length; i += 1) {
      const want = changes.tiers[i]!;
      const got = policy.lengthPrices[i]!;
      if (got.primaryPrice !== want.primary || got.annualRenewalPrice !== want.renewal) {
        return false;
      }
    }
  }

  const needsOverrides =
    (changes.premiums !== undefined && changes.premiums.length > 0) ||
    (changes.reservations !== undefined && changes.reservations.length > 0);
  if (needsOverrides) {
    if (
      !overrides ||
      overrides.retired ||
      !overrides.snapshotReady ||
      overrides.safeBlockHash !== policy.safeBlockHash ||
      overrides.safeBlockNumber !== policy.safeBlockNumber ||
      overrides.enrollmentEpoch !== policy.enrollmentEpoch
    ) {
      return false;
    }
    const byWire = new Map<string, OperatorOverrideItem>();
    for (const item of overrides.overrides) {
      byWire.set(canonicalItemKey(item), item);
    }
    for (const p of changes.premiums ?? []) {
      const wire = canonicalLabelAscii(p.label) ?? p.label.toLowerCase();
      const got = byWire.get(wire);
      if (p.price === null) {
        if (got && (got.hasPremiumPrice || got.isBlocked || got.primaryPrice !== null)) return false;
      } else {
        if (!got?.hasPremiumPrice || got.isBlocked !== (p.price.primary === "not_for_sale") ||
            got.primaryPrice !== p.price.primary || got.annualRenewalPrice !== p.price.renewal) {
          return false;
        }
      }
    }
    for (const r of changes.reservations ?? []) {
      const wire = canonicalLabelAscii(r.label) ?? r.label.toLowerCase();
      const got = byWire.get(wire);
      if (r.claimant === null) {
        if (got && got.reservedFor !== null) return false;
      } else {
        if (!got || !got.reservedFor || got.reservedFor.toLowerCase() !== r.claimant.toLowerCase()) {
          return false;
        }
      }
    }
  }

  return true;
}
