// Pure adapter mapping C1a, C1b, and C2 operator HTTP JSON responses to the
// view models used by ManageNames and UsernamesSetup, plus C2 write-intent builders.
// No SolidJS, DOM, or server runtime dependencies.

export type PreviewTldState = "working" | "confirming" | "not-working" | "unknown";
export type PreviewRecordStatus = "ok" | "wrong" | "missing" | "unknown";
export type PreviewRecordType = "TXT" | "NS" | "GLUE4" | "GLUE6" | "DS";

export interface OperatorTldSummaryJson {
  readonly tld: string;
  readonly displayTld: string;
  readonly namespaceId: string;
  readonly claimsEnabled: boolean;
  readonly retired: boolean;
  readonly authorityStatus: string;
  readonly authorityValidUntil: string | null;
  readonly issuanceEnabled: boolean | null;
  readonly salesEnabled: boolean | null;
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
  readonly backfilledBlock: string | null;
  readonly countsKnown: boolean;
  readonly activeCount: number | null;
  readonly graceCount: number | null;
  readonly recordsStatus: PreviewRecordStatus;
  readonly needsSwitch: boolean | null;
  readonly confirmations: number | null;
}

export interface OperatorRecordCheckJson {
  readonly type: PreviewRecordType;
  readonly expected: string | null;
  readonly found: readonly string[] | null;
  readonly status: PreviewRecordStatus;
}

export interface OperatorTldRecordsJson {
  readonly tld: string;
  readonly displayTld: string;
  readonly records: readonly OperatorRecordCheckJson[];
  readonly recordsStatus: PreviewRecordStatus;
  readonly needsSwitch: boolean | null;
  readonly confirmations: number | null;
}

export interface OperatorLengthTierJson {
  readonly length: number;
  readonly repeats: boolean;
  readonly primaryPrice: string;
  readonly annualRenewalPrice: string;
}

export interface OperatorPolicyJson {
  readonly tld: string;
  readonly displayTld: string;
  readonly namespaceId: string;
  readonly enrollmentEpoch: number;
  readonly claimsEnabled: boolean;
  readonly retired: boolean;
  readonly entranceLabel: string | null;
  readonly safeBlockNumber: string | null;
  readonly safeBlockHash: string | null;
  readonly authorityStatus: string;
  readonly authorityValidUntil: string | null;
  readonly controller: string | null;
  readonly operator: string | null;
  readonly payee: string | null;
  readonly paymentToken: string | null;
  readonly issuanceEnabled: boolean | null;
  readonly salesEnabled: boolean | null;
  readonly royaltyBps: number | null;
  readonly pirateFeeBps: number | null;
  readonly policyRevision: string | null;
  readonly minFreeLabelLength: number | null;
  readonly configured: boolean | null;
  readonly lengthPrices: readonly OperatorLengthTierJson[] | null;
  readonly hasExtraTiers: boolean | null;
  readonly distinctLongRenewals: boolean | null;
  readonly entranceProtectionDrift: boolean | null;
}

export interface OperatorOverrideItemJson {
  readonly label: string;
  readonly displayLabel: string;
  readonly visibleLength: number | null;
  readonly hasPremiumPrice: boolean;
  readonly primaryPrice: string | null;
  readonly annualRenewalPrice: string | null;
  readonly isBlocked: boolean;
  readonly reservedFor: string | null;
  readonly isCommunityEntrance: boolean;
}

export interface OperatorOverridesJson {
  readonly tld: string;
  readonly displayTld: string;
  readonly entranceLabel: string | null;
  readonly safeBlockNumber: string | null;
  readonly safeBlockHash: string | null;
  readonly indexUpToDate: boolean;
  readonly snapshotReady: boolean;
  readonly countsKnown: boolean;
  readonly totalOverrides: number | null;
  readonly pricedCount: number | null;
  readonly blockedCount: number | null;
  readonly claimantReservedCount: number | null;
  readonly reservedCount: number | null;
  readonly sellers: readonly string[] | null;
  readonly overrides: readonly OperatorOverrideItemJson[];
  readonly nextCursor: string | null;
}

export interface OperatorGiftRecipientJson {
  readonly status: "found" | "not_found" | "invalid" | "unsettled" | "unavailable";
  readonly wallet?: string;
  readonly displayName?: string | null;
}

export interface OperatorUnsignedCallJson {
  readonly chainId: number;
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly method: string;
  readonly args: readonly unknown[];
  readonly data: string;
}

export interface OperatorWriteEffectJson {
  readonly method: string;
  readonly before: unknown;
  readonly after: unknown;
  readonly policyRevision: string;
}

export interface OperatorWritePreviewResponseJson {
  readonly status?: "ready" | "noop" | "complete" | "blocked" | "waiting" | "conflict" | "error";
  readonly planId?: string;
  readonly expectedSigner?: string;
  readonly ownerApprovalRequired?: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly warning?: string;
  readonly paymentToken?: string;
  readonly policyRevision?: string;
  readonly effects?: readonly OperatorWriteEffectJson[];
  readonly completed?: number;
  readonly confirmed?: readonly {
    readonly number: string;
    readonly hash: string;
    readonly hashTx: string;
    readonly transactionIndex: number;
  }[];
  readonly drift?: boolean | null;
  readonly call?: OperatorUnsignedCallJson;
}

export interface PreviewNamePrice {
  readonly first: string;
  readonly after?: string;
  readonly off?: boolean;
}

export interface PreviewUsernameTld {
  readonly name: string;
  readonly wireTld: string;
  readonly state: PreviewTldState;
  readonly claims: boolean;
  readonly claimed?: number;
  readonly claimsEnabled: boolean;
  readonly issuanceEnabled: boolean | null;
  readonly salesEnabled: boolean | null;
  readonly authorityStatus: string;
  readonly recordsStatus: PreviewRecordStatus;
  readonly confirmations: number | null;
  readonly needsSwitch: boolean | null;
  readonly countsKnown: boolean;
  readonly graceCount: number | null;
}

export interface PreviewSetupTld {
  readonly name: string;
  readonly wireTld: string;
  readonly state: PreviewTldState;
  readonly needsSwitch: boolean | null;
  readonly confirmations: number | null;
}

export interface PreviewTldRecord {
  readonly type: PreviewRecordType;
  readonly value?: string;
  readonly found?: string;
  readonly state: PreviewRecordStatus;
}

export interface PreviewHandshakeConnectRecord {
  readonly type: "TXT" | "NS" | "GLUE4" | "AAAA" | "DS";
  readonly value: string;
  readonly status?: "matched" | "unconfirmed" | "not-found" | "mismatch" | "remove";
}

export interface PreviewPremiumName {
  readonly label: string;
  readonly wireLabel: string;
  readonly price: PreviewNamePrice;
}

export interface PreviewRecipient {
  readonly name?: string;
  readonly wallet: string;
}

export type PreviewRecipientResult = PreviewRecipient | "checking" | "unavailable" | null | undefined;

export interface C2ReviewPin {
  readonly operator: string;
  readonly enrollmentEpoch: number;
  readonly safeBlockHash: string;
  readonly safeBlockNumber: string;
}

export interface C2PricePair {
  readonly primary: string;
  readonly renewal: string;
}

export interface C2WriteChanges {
  readonly tiers?: readonly C2PricePair[];
  readonly premiums?: readonly { readonly label: string; readonly price: C2PricePair | null }[];
  readonly reservations?: readonly { readonly label: string; readonly claimant: string | null }[];
  readonly sellers?: readonly { readonly address: string; readonly allowed: boolean }[];
  readonly salesEnabled?: boolean;
  readonly royaltyBps?: number;
  readonly gift?: { readonly label: string; readonly recipient: string };
}

const USDM_DECIMALS = 6;
const USDM_SCALE = 10n ** BigInt(USDM_DECIMALS);
const MIN_CONFIRMATIONS = 6;

/** Format USDm base units (6 decimals) into a clean decimal string for UI inputs. */
export function formatUsdmUnits(units: string | bigint, decimals = USDM_DECIMALS): string {
  const value = typeof units === "bigint" ? units : BigInt(units);
  if (value === 0n) return "0";
  const scale = decimals === USDM_DECIMALS ? USDM_SCALE : 10n ** BigInt(decimals);
  const whole = value / scale;
  const frac = value % scale;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/u, "");
  return `${whole.toString()}.${fracStr}`;
}

/** Parse a user-entered USDm dollar string into exact base units (6 decimals). */
export function parseUsdmToUnits(display: string, decimals = USDM_DECIMALS): string {
  const cleaned = display.trim().replaceAll(",", "").replace(/^\$/u, "");
  if (!cleaned || /^free$/iu.test(cleaned)) return "0";
  const match = /^(\d+)(?:\.(\d+))?$/u.exec(cleaned);
  if (!match) throw new Error(`invalid_usdm_amount: ${display}`);
  const whole = BigInt(match[1]!);
  const rawFrac = match[2] ?? "";
  if (rawFrac.length > decimals && /[1-9]/u.test(rawFrac.slice(decimals))) {
    throw new Error(`too_many_usdm_decimals: ${display}`);
  }
  const paddedFrac = rawFrac.slice(0, decimals).padEnd(decimals, "0");
  const scale = decimals === USDM_DECIMALS ? USDM_SCALE : 10n ** BigInt(decimals);
  return (whole * scale + BigInt(paddedFrac || "0")).toString();
}

/** Derive visual TLD health strictly separately from the claims/sales toggle. */
export function deriveTldState(
  summary: Pick<OperatorTldSummaryJson, "recordsStatus" | "authorityStatus" | "confirmations">,
  minConfirmations = MIN_CONFIRMATIONS,
): PreviewTldState {
  if (summary.recordsStatus === "wrong" || summary.recordsStatus === "missing") {
    return "not-working";
  }
  if (summary.recordsStatus === "unknown" || summary.authorityStatus === "unknown") {
    return "unknown";
  }
  if (summary.authorityStatus === "paused" || summary.authorityStatus === "expired") {
    return "not-working";
  }
  if (
    summary.authorityStatus === "unopened" ||
    (summary.confirmations !== null && summary.confirmations < minConfirmations)
  ) {
    return "confirming";
  }
  return "working";
}

/** Map a C1a TLD summary into the ManageNames view model.
 * Unknown counts stay undefined (never 0), and `claims` reflects `claimsEnabled` alone. */
export function mapOperatorTldToManage(summary: OperatorTldSummaryJson): PreviewUsernameTld {
  const state = deriveTldState(summary);
  const claimed =
    summary.countsKnown && typeof summary.activeCount === "number" ? summary.activeCount : undefined;
  return {
    name: summary.displayTld,
    wireTld: summary.tld,
    state,
    claims: summary.claimsEnabled,
    claimed,
    claimsEnabled: summary.claimsEnabled,
    issuanceEnabled: summary.issuanceEnabled,
    salesEnabled: summary.salesEnabled,
    authorityStatus: summary.authorityStatus,
    recordsStatus: summary.recordsStatus,
    confirmations: summary.confirmations,
    needsSwitch: summary.needsSwitch,
    countsKnown: summary.countsKnown,
    graceCount: summary.countsKnown ? summary.graceCount : null,
  };
}

/** Map a C1a TLD summary into the Setup view model. */
export function mapOperatorTldToSetup(summary: OperatorTldSummaryJson): PreviewSetupTld {
  return {
    name: summary.displayTld,
    wireTld: summary.tld,
    state: deriveTldState(summary),
    needsSwitch: summary.needsSwitch,
    confirmations: summary.confirmations,
  };
}

/** Map C1a record inspection rows to ManageNames RecordsPage rows.
 * Joins C1a's `found` string array into a single display line, and always places
 * `expected` into `value` so Copy always copies the expected record. */
export function mapOperatorRecordsToManage(response: OperatorTldRecordsJson): PreviewTldRecord[] {
  return response.records.map((row) => {
    const joinedFound = row.found && row.found.length > 0 ? row.found.join(", ") : undefined;
    return {
      type: row.type,
      value: row.expected ?? undefined,
      found: joinedFound,
      state: row.status,
    };
  });
}

/** Map C1a record inspection rows to Setup ConnectUsernameTldPage rows.
 * Excludes removal-only rows (`expected === null`) so Setup's Copy buttons never copy a legacy record to remove. */
export function mapOperatorRecordsToSetup(response: OperatorTldRecordsJson): PreviewHandshakeConnectRecord[] {
  const mapped: PreviewHandshakeConnectRecord[] = [];
  for (const row of response.records) {
    if (!row.expected) continue;
    const status =
      row.status === "ok"
        ? "matched"
        : row.status === "missing"
          ? "not-found"
          : row.status === "wrong"
            ? "mismatch"
            : "unconfirmed";
    const connectType: PreviewHandshakeConnectRecord["type"] =
      row.type === "GLUE6" ? "AAAA" : row.type;
    mapped.push({ type: connectType, value: row.expected, status });
  }
  return mapped;
}

/** Map C1b length tiers (on-chain 1..8+) to UI LengthPrices (8+..1).
 * 8+ characters is always first-year Free ("0") with its annual renewal in `after`. */
export function mapPolicyToLengthPrices(policy: OperatorPolicyJson): PreviewNamePrice[] {
  const tiers = policy.lengthPrices;
  if (!tiers || tiers.length === 0) {
    return Array.from({ length: 8 }, (_, index) =>
      index === 0 ? { first: "0", after: "0" } : { first: "", off: true },
    );
  }
  const byLength = new Map<number, OperatorLengthTierJson>();
  for (const tier of tiers) byLength.set(tier.length, tier);

  // UI order: index 0 = 8+ chars, index 1 = 7 chars, ..., index 7 = 1 char.
  const uiLengths = [8, 7, 6, 5, 4, 3, 2, 1];
  return uiLengths.map((length) => {
    const tier = byLength.get(length) ?? tiers[tiers.length - 1]!;
    const renewal = formatUsdmUnits(tier.annualRenewalPrice);
    if (length === 8) {
      return renewal === "0" ? { first: "0" } : { first: "0", after: renewal };
    }
    if (tier.primaryPrice === "not_for_sale") {
      return { first: "", off: true };
    }
    const first = formatUsdmUnits(tier.primaryPrice);
    return renewal === first ? { first } : { first, after: renewal };
  });
}

/** Convert UI LengthPrices (8+..1) back to C2 `tiers` (1..8+).
 * Preserves any extra tiers beyond 8 (including distinct 9/10-char renewals when 8+ renewal is unchanged)
 * and keeps length >= minFreeLabelLength at primary="not_for_sale" as required by V5. */
export function mapLengthPricesToC2Tiers(
  uiPrices: readonly PreviewNamePrice[],
  policy: Pick<OperatorPolicyJson, "lengthPrices" | "minFreeLabelLength">,
): C2PricePair[] {
  const minFree = policy.minFreeLabelLength ?? 8;
  const existing = policy.lengthPrices ?? [];
  const totalCount = Math.max(8, existing.length);
  const priorTier8Renewal = existing[7]?.annualRenewalPrice;
  const ui8Renewal = parseUsdmToUnits(uiPrices[0]?.after ?? "0");
  const unchangedLongRenewal = priorTier8Renewal !== undefined && ui8Renewal === priorTier8Renewal;
  const result: C2PricePair[] = [];

  for (let length = 1; length <= totalCount; length++) {
    const uiIndex = length >= 8 ? 0 : 8 - length;
    const uiPrice = uiPrices[uiIndex] ?? { first: "", off: true };
    const prior = existing[length - 1];
    const fallbackRenewal = prior ? prior.annualRenewalPrice : "100000";

    if (length >= minFree) {
      const renewal =
        length > 8 && prior && unchangedLongRenewal
          ? prior.annualRenewalPrice
          : parseUsdmToUnits(uiPrice.after ?? "0");
      result.push({ primary: "not_for_sale", renewal });
      continue;
    }
    if (uiPrice.off) {
      const renewal = uiPrice.after !== undefined ? parseUsdmToUnits(uiPrice.after) : fallbackRenewal;
      result.push({ primary: "not_for_sale", renewal });
      continue;
    }
    const primary = parseUsdmToUnits(uiPrice.first);
    const renewal = uiPrice.after !== undefined ? parseUsdmToUnits(uiPrice.after) : primary;
    result.push({ primary, renewal });
  }
  return result;
}

/** Format basis points (0..10000) as a percentage string ("0".."100"). */
export function formatRoyaltyPercent(royaltyBps: number | null): string {
  if (royaltyBps === null || !Number.isFinite(royaltyBps)) return "0";
  const pct = royaltyBps / 100;
  return Number.isInteger(pct) ? String(pct) : String(pct);
}

/** Parse a percentage string ("0".."100") to integer basis points (0..10000). */
export function parseRoyaltyBps(percentText: string): number {
  const trimmed = percentText.trim();
  if (!trimmed) return 0;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`invalid_royalty_percent: ${percentText}`);
  }
  return Math.round(value * 100);
}

/** Map C1b overrides into ManageNames / Setup premium & reserved lists. */
export function mapOverridesToManage(overrides: OperatorOverridesJson) {
  const own = overrides.entranceLabel ?? "club";
  const premiums: PreviewPremiumName[] = [];
  const reserved: string[] = [];

  for (const item of overrides.overrides) {
    if (item.isCommunityEntrance) continue;
    if (item.hasPremiumPrice && !item.isBlocked && item.primaryPrice !== null && item.primaryPrice !== "0") {
      const first = formatUsdmUnits(item.primaryPrice);
      const after =
        item.annualRenewalPrice !== null && item.annualRenewalPrice !== item.primaryPrice
          ? formatUsdmUnits(item.annualRenewalPrice)
          : undefined;
      premiums.push({
        label: item.displayLabel,
        wireLabel: item.label,
        price: after === undefined ? { first } : { first, after },
      });
    }
    if (item.isBlocked || item.reservedFor !== null) {
      reserved.push(item.displayLabel);
    }
  }

  return {
    own,
    premiums,
    reserved,
    countsKnown: overrides.countsKnown,
    totalOverrides: overrides.totalOverrides,
    pricedCount: overrides.pricedCount,
    reservedCount: overrides.reservedCount,
  };
}

/** Map C1b gift-recipient lookup response to ManageNames GiftTo FindRecipient value. */
export function mapGiftRecipientResponse(
  response: OperatorGiftRecipientJson | null | undefined,
): PreviewRecipientResult {
  if (!response) return "unavailable";
  switch (response.status) {
    case "found":
      return response.wallet
        ? { wallet: response.wallet, name: response.displayName ?? undefined }
        : "unavailable";
    case "not_found":
      return null;
    case "invalid":
      return undefined;
    case "unsettled":
    case "unavailable":
      return "unavailable";
  }
}

/** Build the C2 review pin from a fresh C1b policy response. */
export function buildC2ReviewPin(policy: OperatorPolicyJson): C2ReviewPin {
  if (!policy.operator || !policy.safeBlockHash || !policy.safeBlockNumber) {
    throw new Error("policy_review_pin_unavailable");
  }
  return {
    operator: policy.operator,
    enrollmentEpoch: policy.enrollmentEpoch,
    safeBlockHash: policy.safeBlockHash,
    safeBlockNumber: policy.safeBlockNumber,
  };
}

/** Build C2 changes for length prices and optional royalty bps.
 * Omits `tiers` completely when length tiers are unchanged (e.g. royalty-only save). */
export function buildC2PricingChanges(
  policy: OperatorPolicyJson,
  nextUiPrices: readonly PreviewNamePrice[],
  nextRoyaltyPercent?: string,
): C2WriteChanges {
  const tiers = mapLengthPricesToC2Tiers(nextUiPrices, policy);
  const existing = policy.lengthPrices ?? [];
  const tiersChanged =
    tiers.length !== existing.length ||
    tiers.some(
      (tier, i) =>
        tier.primary !== existing[i]!.primaryPrice ||
        tier.renewal !== existing[i]!.annualRenewalPrice,
    );
  const royaltyBps =
    nextRoyaltyPercent !== undefined ? parseRoyaltyBps(nextRoyaltyPercent) : undefined;
  return {
    ...(tiersChanged ? { tiers } : {}),
    ...(royaltyBps !== undefined && royaltyBps !== policy.royaltyBps ? { royaltyBps } : {}),
  };
}

/** Build C2 premium changes by diffing next UI premium list against current C1b overrides. */
export function buildC2PremiumChanges(
  currentOverrides: OperatorOverridesJson,
  nextPremiums: readonly { readonly label: string; readonly price: PreviewNamePrice }[],
): C2WriteChanges {
  const currentMap = new Map<string, OperatorOverrideItemJson>();
  for (const item of currentOverrides.overrides) {
    if (item.isCommunityEntrance) continue;
    if (item.hasPremiumPrice && !item.isBlocked && item.primaryPrice !== null && item.primaryPrice !== "0") {
      currentMap.set(item.displayLabel.toLowerCase(), item);
    }
  }
  const nextMap = new Map<string, PreviewNamePrice>();
  for (const item of nextPremiums) {
    const clean = item.label.trim().toLowerCase();
    if (clean) nextMap.set(clean, item.price);
  }

  const premiums: { label: string; price: C2PricePair | null }[] = [];
  for (const [label, price] of nextMap) {
    const primary = parseUsdmToUnits(price.first);
    const renewal = price.after !== undefined ? parseUsdmToUnits(price.after) : primary;
    const prev = currentMap.get(label);
    if (!prev || prev.primaryPrice !== primary || prev.annualRenewalPrice !== renewal) {
      premiums.push({ label, price: { primary, renewal } });
    }
  }
  for (const [label, prev] of currentMap) {
    if (!nextMap.has(label)) {
      premiums.push({ label: prev.label, price: null });
    }
  }
  return { premiums };
}

/** Build C2 reserved/blocked name changes by diffing next reserved labels against C1b overrides. */
export function buildC2ReservedChanges(
  currentOverrides: OperatorOverridesJson,
  nextReservedLabels: readonly string[],
  defaultRenewalUnits = "100000",
): C2WriteChanges {
  const currentBlocked = new Map<string, OperatorOverrideItemJson>();
  const currentClaimant = new Map<string, OperatorOverrideItemJson>();
  for (const item of currentOverrides.overrides) {
    if (item.isCommunityEntrance) continue;
    const key = item.displayLabel.toLowerCase();
    if (item.isBlocked) currentBlocked.set(key, item);
    if (item.reservedFor !== null) currentClaimant.set(key, item);
  }

  const nextSet = new Set(
    nextReservedLabels.map((l) => l.trim().toLowerCase()).filter((l) => Boolean(l) && l !== currentOverrides.entranceLabel),
  );
  const premiums: { label: string; price: C2PricePair | null }[] = [];
  const reservations: { label: string; claimant: string | null }[] = [];

  for (const label of nextSet) {
    if (!currentBlocked.has(label) && !currentClaimant.has(label)) {
      premiums.push({ label, price: { primary: "not_for_sale", renewal: defaultRenewalUnits } });
    }
  }
  for (const [key, item] of currentBlocked) {
    if (!nextSet.has(key)) {
      premiums.push({ label: item.label, price: null });
    }
  }
  for (const [key, item] of currentClaimant) {
    if (!nextSet.has(key)) {
      reservations.push({ label: item.label, claimant: null });
    }
  }

  return {
    ...(premiums.length > 0 ? { premiums } : {}),
    ...(reservations.length > 0 ? { reservations } : {}),
  };
}

/** Build C2 sales toggle change. */
export function buildC2SalesToggleChanges(salesEnabled: boolean): C2WriteChanges {
  return { salesEnabled };
}

/** Build C2 gift change. */
export function buildC2GiftChanges(label: string, recipient: string): C2WriteChanges {
  return { gift: { label: label.trim().toLowerCase(), recipient: recipient.trim() } };
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Pure RFC 3492 punycode decoder (browser-safe, no node:url dependency). */
function punycodeDecode(input: string): string | null {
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
  for (let j = 0; j < basicEnd; j++) {
    const code = input.charCodeAt(j);
    if (code >= 0x80) return null;
    output.push(code);
  }

  let index = basicEnd > 0 ? basicEnd + 1 : 0;
  const len = input.length;
  while (index < len) {
    const oldi = i;
    let w = 1;
    for (let k = base; ; k += base) {
      if (index >= len) return null;
      const c = input.charCodeAt(index++);
      const digit =
        c >= 48 && c <= 57 ? c - 22 : c >= 65 && c <= 90 ? c - 65 : c >= 97 && c <= 122 ? c - 97 : base;
      if (digit >= base) return null;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const outLen = output.length + 1;
    let delta = oldi === 0 ? Math.floor(i / damp) : (i - oldi) >> 1;
    delta += Math.floor(delta / outLen);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) {
      delta = Math.floor(delta / (base - tMin));
      k += base;
    }
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / outLen);
    i %= outLen;
    if (n > 0x10ffff) return null;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

/** Browser-safe canonical label parser matching `parseNameLabel` (`ascii` + `visualLength`). */
function parsePreviewLabel(raw: string): { ascii: string; display: string; visualLength: number } | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.includes(".") || trimmed.includes("/") || trimmed.includes(" ")) return null;
  let ascii: string;
  try {
    const host = new URL(`http://${trimmed}.invalid`).hostname;
    if (!host.endsWith(".invalid")) return null;
    ascii = host.slice(0, -".invalid".length);
  } catch {
    return null;
  }
  if (!/^[a-z0-9-]{1,63}$/u.test(ascii) || ascii.startsWith("-") || ascii.endsWith("-")) return null;
  const display = ascii.startsWith("xn--") ? punycodeDecode(ascii.slice(4)) : ascii;
  if (!display) return null;
  let visualLength = 0;
  for (const _ of GRAPHEME_SEGMENTER.segment(display)) visualLength++;
  if (visualLength === 0) return null;
  return { ascii, display, visualLength };
}

/** Quote the actual annual renewal price (in USDm display units) that V5 will lock for a gifted label,
 * using canonical `ascii` for override lookup and `visualLength` for tier lookup (matching `operator-write-plan.ts`). */
export function quoteGiftRenewalUsdm(
  label: string,
  policy: OperatorPolicyJson | undefined,
  overrides: OperatorOverridesJson | undefined,
): string | undefined {
  const parsed = parsePreviewLabel(label);
  if (!parsed) return undefined;
  const override = overrides?.overrides.find(
    (item) => item.label === parsed.ascii || item.displayLabel.toLowerCase() === parsed.display.toLowerCase(),
  );
  if (override && override.hasPremiumPrice && override.annualRenewalPrice !== null) {
    return formatUsdmUnits(override.annualRenewalPrice);
  }
  const tiers = policy?.lengthPrices;
  if (!tiers || tiers.length === 0) return undefined;
  const tier = tiers[Math.min(parsed.visualLength, tiers.length) - 1]!;
  return formatUsdmUnits(tier.annualRenewalPrice);
}

/** Format the actual locked renewal terms from a C2 gift preview response for the confirmation sheet. */
export function formatGiftLockedTerms(response: OperatorWritePreviewResponseJson): string | undefined {
  const effect = response.effects?.find((item) => item.method === "gift");
  if (!effect || !effect.after || typeof effect.after !== "object") return undefined;
  const after = effect.after as { annualRenewalPrice?: unknown };
  if (typeof after.annualRenewalPrice !== "string") return undefined;
  const renewal = formatUsdmUnits(after.annualRenewalPrice);
  return renewal === "0"
    ? "First year free, then free."
    : `First year free, then $${renewal} per year.`;
}

/** Return true if a TLD has any paid length tier or paid premium override configured. */
export function hasConfiguredPaidPrices(
  policy: OperatorPolicyJson | undefined,
  overrides: OperatorOverridesJson | undefined,
): boolean {
  const minFree = policy?.minFreeLabelLength ?? 8;
  const hasPaidTier = Boolean(
    policy?.lengthPrices?.some(
      (tier) => tier.length < minFree && tier.primaryPrice !== "not_for_sale" && tier.primaryPrice !== "0",
    ),
  );
  if (hasPaidTier) return true;
  return Boolean(
    overrides?.overrides.some(
      (item) =>
        !item.isCommunityEntrance &&
        item.hasPremiumPrice &&
        !item.isBlocked &&
        item.primaryPrice !== null &&
        item.primaryPrice !== "0",
    ),
  );
}

/** Build a C2 probe attempting to unprotect the community entrance (`club.<tld>`),
 * which C2 must refuse with `409 Conflict` (`protected_entrance`). */
export function buildC2EntranceProbeChanges(entranceLabel = "club"): C2WriteChanges {
  return { premiums: [{ label: entranceLabel, price: null }] };
}
