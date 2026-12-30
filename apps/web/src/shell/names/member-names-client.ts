// Same-origin browser client and label/price helpers for member name pages.
import { recheckSessionOn401 } from "../../live/session-recheck.ts";

export type MemberNameClaimState = "pending" | "consumed" | "expired-unconsumed" | "superseded";

export interface MemberNameTld {
  readonly tld: string;
  readonly shownTld?: string;
  readonly claimsEnabled: boolean;
  readonly order: number;
}

export interface MemberNameTldsView {
  readonly schema: "pirate.v4-name-tlds/1";
  readonly tlds: readonly MemberNameTld[];
}

export interface MemberNameQuoteView {
  readonly schema: "pirate.v4-name-quote/1";
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly eligible: boolean;
  readonly reason?: string;
  readonly specialRuleKind?: string;
  readonly generation: string;
  readonly initialPriceAtomic: string;
  readonly renewalToken: string;
  readonly annualRenewalPriceAtomic: string;
  readonly paymentTokenDecimals?: number;
  readonly royaltyBps: number;
  readonly minFreeLabelLength: number;
  readonly namespaceClaimsRemaining: string;
  readonly scopeClaimsRemaining: string;
  readonly blockNumber: string;
  readonly blockHash: string;
}

export interface MemberNameClaimReceipt {
  readonly tokenId: string;
  readonly generation: string;
  readonly expiry: string;
  readonly annualRenewalPriceAtomic: string;
  readonly royaltyBps?: number;
  readonly renewalToken: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly transactionHash: string;
}

export interface MemberNameClaimView {
  readonly schema: "pirate.v4-name-claim/1";
  readonly requestId: string;
  readonly requestHash: string;
  readonly tld: string;
  readonly label: string;
  readonly name: string;
  readonly shownName: string;
  readonly recipient: string;
  readonly state: MemberNameClaimState;
  readonly transactionHash?: string | null;
  readonly receipt?: MemberNameClaimReceipt;
  readonly automaticReissueAllowed: false;
}

export interface MemberNameMineTldEntry {
  readonly tld: string;
  readonly claimsEnabled: boolean;
  readonly claim: MemberNameClaimView | null;
}

export interface MemberNameMineView {
  readonly schema: "pirate.v4-name-mine/1";
  readonly tld: string;
  readonly claim: MemberNameClaimView | null;
  readonly tlds?: readonly MemberNameMineTldEntry[];
}

export interface MemberHoldingItemV5 {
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
  readonly renewable: boolean;
  readonly selectable: boolean;
  readonly mintedKind: "free" | "paid" | "gift";
  readonly isChosen: boolean;
}

export interface MemberPrimarySelectionViewV5 {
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

export interface MemberHoldingsViewV5 {
  readonly schema: "pirate.v5-member-holdings/1";
  readonly indexUpToDate: boolean;
  readonly indexedBlockNumber: string | null;
  readonly wallets: readonly string[];
  readonly selectionRevision: number;
  readonly primary: MemberPrimarySelectionViewV5 | null;
  readonly holdings: readonly MemberHoldingItemV5[];
}

export interface MemberPrimaryViewV5 {
  readonly schema: "pirate.v5-primary-handle/1";
  readonly selectionRevision: number;
  readonly primary: MemberPrimarySelectionViewV5 | null;
}

export interface SubmitFreeClaimInput {
  readonly idempotencyKey: string;
  readonly tld: string;
  readonly label: string;
  readonly maxAnnualRenewalPriceAtomic: string;
  readonly renewalToken: string;
  readonly maxRoyaltyBps: number;
  readonly selectAsPrimary: true;
}

export interface SetPrimaryNameInput {
  readonly tld: string;
  readonly label: string;
  readonly expectedSelectionRevision: number;
  readonly expectedRecordVersion?: string;
}

export class MemberNamesError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, detail = code) {
    super(detail);
    this.name = "MemberNamesError";
    this.code = code;
    this.status = status;
  }
}

export interface MemberNamesClient {
  nowMs(): number;
  tlds(signal?: AbortSignal): Promise<MemberNameTldsView>;
  mine(signal?: AbortSignal): Promise<MemberNameMineView>;
  quote(tld: string, label: string, signal?: AbortSignal): Promise<MemberNameQuoteView>;
  submitClaim(input: SubmitFreeClaimInput, signal?: AbortSignal): Promise<MemberNameClaimView>;
  claimStatus(requestId: string, signal?: AbortSignal): Promise<MemberNameClaimView>;
  resumeClaim(requestId: string, tld?: string, signal?: AbortSignal): Promise<MemberNameClaimView>;
  holdings(signal?: AbortSignal): Promise<MemberHoldingsViewV5>;
  clearPrimary(expectedSelectionRevision: number, signal?: AbortSignal): Promise<MemberPrimaryViewV5>;
  setPrimary(input: SetPrimaryNameInput, signal?: AbortSignal): Promise<MemberPrimaryViewV5>;
}

export interface MemberNamesClientOptions {
  readonly fetch?: typeof fetch;
  readonly csrfToken: () => string | null;
  readonly nowMs?: () => number;
  readonly timeoutMs?: number;
}

const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const ASCII_CHAR_RE = /^[a-z0-9-]$/u;
const ALLOWED_EMOJI_GRAPHEME_RE =
  /^(?:\p{Extended_Pictographic}(?:\p{Emoji_Modifier})?|\p{Regional_Indicator}{2}|[0-9]\u20e3)$/u;
const EMOJI_LIKE_RE = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\u200d|\ufe0f|\u20e3)/u;

export type LocalLabelCheck =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" }
  | { readonly kind: "hyphens" }
  | { readonly kind: "emoji" }
  | { readonly kind: "short"; readonly length: number }
  | { readonly kind: "ok"; readonly length: number; readonly hasEmoji: boolean };

/** Split a label into visual grapheme clusters using Intl.Segmenter (never raw .length). */
export function labelGraphemes(label: string): readonly string[] {
  return Array.from(graphemeSegmenter.segment(label), (segment) => segment.segment);
}

/** Count visual characters in a label using Intl.Segmenter. */
export function visualLabelLength(label: string): number {
  return labelGraphemes(label).length;
}

/** Inspect a typed label locally to classify empty, invalid, hyphens, unsupported emoji, or < minLength. */
export function inspectLocalLabel(label: string, minFreeLength = 8): LocalLabelCheck {
  if (label.length === 0) return { kind: "empty" };
  const graphemes = labelGraphemes(label);
  if (graphemes.length === 0) return { kind: "empty" };

  let hasEmoji = false;
  for (const grapheme of graphemes) {
    if (ASCII_CHAR_RE.test(grapheme)) continue;
    if (grapheme.includes("\u200d")) return { kind: "emoji" };
    const bare = grapheme.replaceAll("\ufe0f", "");
    if (ALLOWED_EMOJI_GRAPHEME_RE.test(bare)) {
      hasEmoji = true;
      continue;
    }
    if (EMOJI_LIKE_RE.test(grapheme)) return { kind: "emoji" };
    return { kind: "invalid" };
  }

  if (
    graphemes[0] === "-" ||
    graphemes[graphemes.length - 1] === "-" ||
    (graphemes.length >= 4 && graphemes[2] === "-" && graphemes[3] === "-")
  ) {
    return { kind: "hyphens" };
  }

  if (graphemes.length > 63) return { kind: "invalid" };
  if (graphemes.length < minFreeLength) return { kind: "short", length: graphemes.length };
  return { kind: "ok", length: graphemes.length, hasEmoji };
}

/** Format an atomic token price. Zero is always "0"; non-zero requires verified paymentTokenDecimals. */
export function formatAtomicPrice(atomic: string, paymentTokenDecimals?: number): string | null {
  if (!/^\d+$/u.test(atomic)) return null;
  const value = BigInt(atomic);
  if (value === 0n) return "0";
  if (
    typeof paymentTokenDecimals !== "number" ||
    !Number.isInteger(paymentTokenDecimals) ||
    paymentTokenDecimals < 0 ||
    paymentTokenDecimals > 36
  ) {
    return null;
  }
  if (paymentTokenDecimals === 0) return value.toString();
  const base = 10n ** BigInt(paymentTokenDecimals);
  const whole = value / base;
  const fraction = value % base;
  if (fraction === 0n) return whole.toString();
  const padded = fraction.toString().padStart(paymentTokenDecimals, "0").replace(/0+$/u, "");
  return `${whole.toString()}.${padded}`;
}

/** Extract the member's claim for a given TLD from GET /api/pirate-names/mine. */
export function claimForTld(mine: MemberNameMineView | null | undefined, tld: string): MemberNameClaimView | null {
  if (!mine) return null;
  const root = mine.tld === tld ? mine.claim : null;
  const entry = mine.tlds?.find((item) => item.tld === tld);
  // The account claim can advance while the per-TLD view still shows the old request.
  if (entry?.claim?.state === "superseded" && (root?.state === "pending" || root?.state === "consumed")) {
    return root;
  }
  return entry ? entry.claim : root;
}

/** Find any in-flight pending claim in GET /api/pirate-names/mine. */
export function pendingClaimFromMine(mine: MemberNameMineView | null | undefined): MemberNameClaimView | null {
  if (!mine) return null;
  if (mine.tlds) {
    for (const entry of mine.tlds) {
      if (entry.claim?.state === "pending") return entry.claim;
    }
  }
  if (mine.claim?.state === "pending") return mine.claim;
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const isDecimalString = (value: unknown): value is string =>
  typeof value === "string" && /^\d+$/u.test(value);
const isBytes32 = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{64}$/u.test(value);
const isAddress = (value: unknown): value is string =>
  typeof value === "string" && /^0x[0-9a-fA-F]{40}$/u.test(value);
const invalidResponse = (): MemberNamesError => new MemberNamesError("invalid_response", 502);

export function decodeTldsView(value: unknown): MemberNameTldsView {
  if (!isRecord(value) || value.schema !== "pirate.v4-name-tlds/1" || !Array.isArray(value.tlds)) {
    throw invalidResponse();
  }
  const tlds: MemberNameTld[] = value.tlds.map((item) => {
    if (
      !isRecord(item) ||
      !isNonEmptyString(item.tld) ||
      (item.shownTld !== undefined && !isNonEmptyString(item.shownTld)) ||
      typeof item.claimsEnabled !== "boolean" ||
      typeof item.order !== "number" ||
      !Number.isFinite(item.order)
    ) {
      throw invalidResponse();
    }
    return {
      tld: item.tld,
      ...(item.shownTld !== undefined ? { shownTld: item.shownTld } : {}),
      claimsEnabled: item.claimsEnabled,
      order: item.order,
    };
  });
  tlds.sort((left, right) => left.order - right.order);
  return { schema: "pirate.v4-name-tlds/1", tlds };
}

export function decodeQuoteView(value: unknown): MemberNameQuoteView {
  if (
    !isRecord(value) ||
    value.schema !== "pirate.v4-name-quote/1" ||
    !isNonEmptyString(value.tld) ||
    !isNonEmptyString(value.label) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.shownName) ||
    typeof value.eligible !== "boolean" ||
    (value.reason !== undefined && !isNonEmptyString(value.reason)) ||
    (value.specialRuleKind !== undefined && !isNonEmptyString(value.specialRuleKind)) ||
    !isDecimalString(value.generation) ||
    !isDecimalString(value.initialPriceAtomic) ||
    !isAddress(value.renewalToken) ||
    !isDecimalString(value.annualRenewalPriceAtomic) ||
    (value.paymentTokenDecimals !== undefined &&
      (typeof value.paymentTokenDecimals !== "number" || !Number.isInteger(value.paymentTokenDecimals))) ||
    typeof value.royaltyBps !== "number" ||
    !Number.isFinite(value.royaltyBps) ||
    typeof value.minFreeLabelLength !== "number" ||
    !Number.isInteger(value.minFreeLabelLength) ||
    !isDecimalString(value.namespaceClaimsRemaining) ||
    !isDecimalString(value.scopeClaimsRemaining) ||
    !isDecimalString(value.blockNumber) ||
    !isBytes32(value.blockHash)
  ) {
    throw invalidResponse();
  }
  return value as unknown as MemberNameQuoteView;
}

export function decodeClaimView(value: unknown, fromMine = false): MemberNameClaimView {
  if (
    !isRecord(value) ||
    value.schema !== "pirate.v4-name-claim/1" ||
    !isBytes32(value.requestId) ||
    !isBytes32(value.requestHash) ||
    !isNonEmptyString(value.tld) ||
    !isNonEmptyString(value.label) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.shownName) ||
    !isAddress(value.recipient) ||
    (value.state !== "pending" && value.state !== "consumed" && value.state !== "expired-unconsumed" &&
      !(fromMine && value.state === "superseded" && value.transactionHash == null && value.receipt == null)) ||
    (value.transactionHash !== undefined && value.transactionHash !== null && !isBytes32(value.transactionHash)) ||
    value.automaticReissueAllowed !== false
  ) {
    throw invalidResponse();
  }
  if (value.state === "consumed") {
    if (!isRecord(value.receipt) || !isBytes32(value.receipt.transactionHash)) {
      throw invalidResponse();
    }
  }
  const decoded = value as unknown as MemberNameClaimView;
  return {
    ...decoded,
    transactionHash: decoded.transactionHash ?? null,
  };
}

export function decodeMineView(value: unknown): MemberNameMineView {
  if (!isRecord(value) || value.schema !== "pirate.v4-name-mine/1") {
    throw invalidResponse();
  }
  const validEmpty =
    value.tld === "" &&
    value.claim === null &&
    Array.isArray(value.tlds) &&
    value.tlds.length === 0;
  if (!validEmpty && !isNonEmptyString(value.tld)) {
    throw invalidResponse();
  }
  const claim = value.claim !== null ? decodeClaimView(value.claim, true) : null;
  let tlds: MemberNameMineTldEntry[] | undefined;
  if (value.tlds !== undefined) {
    if (!Array.isArray(value.tlds)) throw invalidResponse();
    tlds = value.tlds.map((entry) => {
      if (
        !isRecord(entry) ||
        !isNonEmptyString(entry.tld) ||
        typeof entry.claimsEnabled !== "boolean"
      ) {
        throw invalidResponse();
      }
      return {
        tld: entry.tld,
        claimsEnabled: entry.claimsEnabled,
        claim: entry.claim !== null ? decodeClaimView(entry.claim, true) : null,
      };
    });
  }
  return {
    schema: "pirate.v4-name-mine/1",
    tld: value.tld as string,
    claim,
    ...(tlds !== undefined ? { tlds } : {}),
  };
}

function decodePrimarySelection(value: unknown): MemberPrimarySelectionViewV5 {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.tld) ||
    !isNonEmptyString(value.label) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.shownName) ||
    !isDecimalString(value.tokenId) ||
    !isDecimalString(value.generation) ||
    !isDecimalString(value.expectedRecordVersion) ||
    !isAddress(value.chosenWallet) ||
    typeof value.selectionRevision !== "number" ||
    !Number.isSafeInteger(value.selectionRevision) ||
    value.selectionRevision < 0 ||
    typeof value.chosenAtMs !== "number" ||
    !Number.isFinite(value.chosenAtMs)
  ) {
    throw invalidResponse();
  }
  return value as unknown as MemberPrimarySelectionViewV5;
}

function decodeHoldingItem(value: unknown): MemberHoldingItemV5 {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.tld) ||
    !isNonEmptyString(value.label) ||
    !isNonEmptyString(value.name) ||
    !isNonEmptyString(value.shownName) ||
    !isDecimalString(value.tokenId) ||
    !isDecimalString(value.generation) ||
    !isAddress(value.owner) ||
    !isDecimalString(value.recordVersion) ||
    (value.status !== "active" && value.status !== "grace") ||
    !isDecimalString(value.expiresAt) ||
    !isDecimalString(value.graceEndsAt) ||
    typeof value.renewable !== "boolean" ||
    typeof value.selectable !== "boolean" ||
    (value.mintedKind !== "free" && value.mintedKind !== "paid" && value.mintedKind !== "gift") ||
    typeof value.isChosen !== "boolean"
  ) {
    throw invalidResponse();
  }
  return value as unknown as MemberHoldingItemV5;
}

export function decodeHoldingsView(value: unknown): MemberHoldingsViewV5 {
  if (
    !isRecord(value) ||
    value.schema !== "pirate.v5-member-holdings/1" ||
    typeof value.indexUpToDate !== "boolean" ||
    (value.indexedBlockNumber !== null && !isDecimalString(value.indexedBlockNumber)) ||
    !Array.isArray(value.wallets) ||
    !value.wallets.every(isAddress) ||
    typeof value.selectionRevision !== "number" ||
    !Number.isSafeInteger(value.selectionRevision) ||
    value.selectionRevision < 0 ||
    !Array.isArray(value.holdings)
  ) {
    throw invalidResponse();
  }
  if (value.primary !== null) {
    decodePrimarySelection(value.primary);
  }
  for (const item of value.holdings) {
    decodeHoldingItem(item);
  }
  return value as unknown as MemberHoldingsViewV5;
}

export function decodePrimaryView(value: unknown): MemberPrimaryViewV5 {
  if (
    !isRecord(value) ||
    value.schema !== "pirate.v5-primary-handle/1" ||
    typeof value.selectionRevision !== "number" ||
    !Number.isSafeInteger(value.selectionRevision) ||
    value.selectionRevision < 0
  ) {
    throw invalidResponse();
  }
  if (value.primary !== null) {
    decodePrimarySelection(value.primary);
  }
  return value as unknown as MemberPrimaryViewV5;
}

export function createMemberNamesClient(options: MemberNamesClientOptions): MemberNamesClient {
  const transport = options.fetch ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 10_000;

  async function request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    decode: (value: unknown) => T,
    body?: unknown,
    externalSignal?: AbortSignal,
  ): Promise<T> {
    if (externalSignal?.aborted) {
      throw new MemberNamesError("aborted", 0);
    }
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (method !== "GET") {
        const csrf = options.csrfToken();
        if (!csrf) throw new MemberNamesError("sign_in", 401);
        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
        }
        headers["X-CSRF-Token"] = csrf;
      }

      let response: Response;
      try {
        response = await transport(path, {
          method,
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      } catch {
        if (externalSignal?.aborted) throw new MemberNamesError("aborted", 0);
        throw new MemberNamesError("unavailable", 0);
      }

      const payload: unknown = await response.json().catch(() => undefined);
      if (externalSignal?.aborted) throw new MemberNamesError("aborted", 0);
      if (controller.signal.aborted) throw new MemberNamesError("unavailable", 0);
      if (!response.ok) {
        if (response.status === 401) void recheckSessionOn401();
        const code =
          isRecord(payload) && isNonEmptyString(payload.error) ? payload.error : "unavailable";
        throw new MemberNamesError(code, response.status);
      }

      return decode(payload);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  return {
    nowMs,
    tlds: (signal) => request("GET", "/api/pirate-names/tlds", decodeTldsView, undefined, signal),
    mine: (signal) => request("GET", "/api/pirate-names/mine", decodeMineView, undefined, signal),
    quote: (tld, label, signal) =>
      request(
        "GET",
        `/api/pirate-names/quote?tld=${encodeURIComponent(tld)}&label=${encodeURIComponent(label)}`,
        decodeQuoteView,
        undefined,
        signal,
      ),
    submitClaim: (input, signal) =>
      request("POST", "/api/pirate-names/claims", decodeClaimView, input, signal),
    claimStatus: (requestId, signal) =>
      request(
        "GET",
        `/api/pirate-names/claims/${encodeURIComponent(requestId)}`,
        decodeClaimView,
        undefined,
        signal,
      ),
    resumeClaim: (requestId, tld, signal) => {
      const query = tld ? `?tld=${encodeURIComponent(tld)}` : "";
      return request(
        "POST",
        `/api/pirate-names/claims/${encodeURIComponent(requestId)}/resume${query}`,
        decodeClaimView,
        undefined,
        signal,
      );
    },
    holdings: (signal) =>
      request("GET", "/api/pirate-names/holdings", decodeHoldingsView, undefined, signal),
    clearPrimary: async (expectedSelectionRevision, signal) => {
      if (!Number.isSafeInteger(expectedSelectionRevision) || expectedSelectionRevision < 0) {
        throw new MemberNamesError("request_conflict", 400);
      }
      return request("DELETE", "/api/pirate-names/primary", decodePrimaryView, { expectedSelectionRevision }, signal);
    },
    setPrimary: (input, signal) =>
      request("PUT", "/api/pirate-names/primary", decodePrimaryView, input, signal),
  };
}
