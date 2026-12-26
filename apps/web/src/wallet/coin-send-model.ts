// Browser HTTP client, per-device storage, validation, and formatting for
// stateless community coin OneAtATime sending (SIMPLER.md rules 1 to 17)
// and coin-scoped Very palm verification.
// Only the community's own coin; ETH, USDm, and Swap stay off here.
import { getAddress } from "viem";
import type { VerificationIntent } from "../../../../packages/rewards/contracts.ts";
import type { LocaleCode } from "../locale.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";

export const ZERO_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000";
export const MAX_PRIOR_NOT_SENT = 10;
const TESTNET_ONE_AT_A_TIME_ADDRESS =
  "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const DIGITS_RE = /^\d{1,30}$/;
const WHOLE_INT_RE = /^[1-9]\d*$/;
const STORAGE_PREFIX = "pirate.coin-send.v2";

export interface CoinSendCall {
  readonly to: string;
  readonly value: string;
  readonly data: string;
}

export interface CoinSendPriorEntry {
  readonly what: string;
  readonly to: string;
  readonly amount: number;
  readonly until: number;
}

export interface CoinSendCheckTarget {
  readonly what: string;
  readonly before: string;
  readonly until: number;
  readonly to: string;
  readonly amount: number;
}

export type CoinSendPaymentSnapshot =
  | {
      readonly status: "sent";
      readonly finalized: boolean;
      readonly what: string;
      readonly before?: string;
      readonly until?: number;
      readonly to: string;
      readonly amount: number;
      readonly at: number;
      readonly txHash: string;
      readonly blockNumber: string;
    }
  | {
      readonly status: "unclear";
      readonly finalized: true;
      readonly what: string;
      readonly txHash: string | null;
      readonly blockNumber: string;
      readonly at: number | null;
    }
  | {
      readonly status: "checking";
      readonly finalized: false;
      readonly waitingForFinality?: boolean;
      readonly what: string;
      readonly blockNumber: string;
    };

export type CoinSendPressOutcome =
  | CoinSendPaymentSnapshot
  | {
      readonly status: "not_sent";
      readonly finalized: boolean;
      readonly what: string;
      readonly lastHash: string;
    }
  | {
      readonly status: "replaced";
      readonly finalized: boolean;
      readonly what: string;
      readonly lastHash: string;
      readonly replacedBy:
        | Extract<CoinSendPaymentSnapshot, { status: "sent" | "unclear" }>
        | { readonly status: "none"; readonly lastHash: string };
    };

export interface CoinSendStatusResponse {
  readonly chainId: number;
  readonly contract: string;
  readonly line: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly blockTime: number;
  readonly lastHash: string;
  readonly check?: CoinSendPressOutcome;
  readonly head?:
    | { readonly kind: "ready" }
    | { readonly kind: "none" }
    | { readonly kind: "prior_went"; readonly payment: CoinSendPaymentSnapshot }
    | { readonly kind: "unseen"; readonly payment: CoinSendPaymentSnapshot };
  readonly finalizedNotSent?: readonly string[];
}

export type CoinSendPrepareResponse =
  | {
      readonly kind: "prepared";
      readonly chainId: number;
      readonly contract: string;
      readonly line: string;
      readonly blockNumber: string;
      readonly blockHash: string;
      readonly blockTime: number;
      readonly wallet: string;
      readonly to: string;
      readonly amount: number;
      readonly before: string;
      readonly what: string;
      readonly until: number;
      readonly nonce: string;
      readonly calls: readonly CoinSendCall[];
    }
  | {
      readonly kind: "prior_went";
      readonly chainId: number;
      readonly contract: string;
      readonly line: string;
      readonly blockNumber: string;
      readonly blockHash: string;
      readonly blockTime: number;
      readonly lastHash: string;
      readonly payment: CoinSendPaymentSnapshot;
    }
  | {
      readonly kind: "unseen";
      readonly chainId: number;
      readonly contract: string;
      readonly line: string;
      readonly blockNumber: string;
      readonly blockHash: string;
      readonly blockTime: number;
      readonly lastHash: string;
      readonly payment: CoinSendPaymentSnapshot;
    }
  | {
      readonly kind: "none";
      readonly chainId: number;
      readonly contract: string;
      readonly line: string;
      readonly blockNumber: string;
      readonly blockHash: string;
      readonly blockTime: number;
      readonly lastHash: string;
    };

export interface CoinPalmOpenResponse {
  readonly alreadyScanned: boolean;
  readonly wallet: string;
  readonly intent: VerificationIntent | null;
}

export interface CoinPalmReadResponse {
  readonly scanned: boolean;
  readonly wallet: string;
  readonly conflict?: "palm_taken" | "wallet_taken";
  readonly intent: VerificationIntent;
}

export interface CoinDeliverResponse {
  readonly allDelivered: boolean;
  readonly onChainCoins: number;
  readonly balance: number | null;
  readonly ready: { readonly coins: number; readonly moreTomorrow: boolean } | null;
}

export interface StoredCoinPress {
  readonly what: string;
  readonly before: string;
  readonly until: number;
  readonly to: string;
  readonly amount: number;
  readonly reported: "checking" | "sent";
}

export interface StoredCoinSendState {
  readonly seen: string;
  readonly maxBlock: string;
  readonly unfinalized: StoredCoinPress | null;
  readonly priorNotSent: readonly CoinSendPriorEntry[];
}

export interface CoinSendStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Injectable wallet approval double. Production does not open MOSS yet; tests
 * inject a double that executes, declines, or drops answers to prove look() is sole judge. */
export type CoinSendApprover = (input: {
  readonly chainId: number;
  readonly wallet: string;
  readonly calls: readonly CoinSendCall[];
}) => Promise<void>;

export type CoinApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly retryAfterSeconds?: number;
      readonly onChainCoins?: number;
    };

export function shortCoinAddress(address: string): string {
  return address.length <= 14
    ? address
    : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export type CoinRecipientCheck =
  | { readonly ok: true; readonly address: string }
  | {
      readonly ok: false;
      readonly reason: "empty" | "format" | "checksum" | "refused";
    };

/** Computes the protocol contract addresses refused as coin Send recipients:
 * the coin's own contract, OneAtATime, the rewards contract, and the pool. */
export function refusedCoinRecipientsForWallet(
  wallet: {
    readonly chainId?: number;
    readonly coin: {
      readonly address: string;
      readonly rewards: string;
      readonly oneAtATime?: string;
      readonly pool?: string | null;
    };
  } | null,
): readonly string[] {
  if (!wallet) return [];
  const out = [wallet.coin.address, wallet.coin.rewards];
  if (wallet.coin.oneAtATime) {
    out.push(wallet.coin.oneAtATime);
  } else if (wallet.chainId === 6343) {
    out.push(TESTNET_ONE_AT_A_TIME_ADDRESS);
  }
  if (wallet.coin.pool) out.push(wallet.coin.pool);
  return out;
}

/** Validates a coin Send recipient before review:
 * - All lowercase or all uppercase hex is accepted as-is; mixed case must match
 *   its EIP-55 checksum ("Check this address").
 * - Refuses zero address, sender's own address, coin contract, OneAtATime,
 *   rewards contract, and pool address. */
export function checkCoinRecipient(
  raw: string,
  senderAddress: string,
  refusedRecipients: readonly (string | null | undefined)[] = [],
): CoinRecipientCheck {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };
  if (!ADDRESS_RE.test(trimmed)) return { ok: false, reason: "format" };
  const digits = trimmed.slice(2);
  const lower = trimmed.toLowerCase();
  if (/[a-f]/.test(digits) && /[A-F]/.test(digits)) {
    if (getAddress(lower) !== trimmed) {
      return { ok: false, reason: "checksum" };
    }
  }
  if (lower === ZERO_ADDRESS || lower === senderAddress.toLowerCase()) {
    return { ok: false, reason: "refused" };
  }
  for (const addr of refusedRecipients) {
    if (addr && addr.toLowerCase() === lower) {
      return { ok: false, reason: "refused" };
    }
  }
  return { ok: true, address: lower };
}

export function isValidCoinRecipient(
  raw: string,
  senderAddress: string,
  refusedRecipients?: readonly (string | null | undefined)[],
): boolean {
  return checkCoinRecipient(raw, senderAddress, refusedRecipients).ok;
}

export function parseWholeCoinSendAmount(raw: string): number {
  const cleaned = raw.replace(/[,\s]/g, "").trim();
  if (!WHOLE_INT_RE.test(cleaned)) return 0;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n >= 1 ? n : 0;
}

export function formatCoinSendTime(
  atSeconds: number,
  nowMs: number,
  locale: LocaleCode,
): string {
  const date = new Date(atSeconds * 1000);
  const now = new Date(nowMs);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const clockRaw = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const clock = locale === "ar" ? `\u2068${clockRaw}\u2069` : clockRaw;

  const sameLocalDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);

  let dayPart: string;
  if (sameLocalDay(date, now)) {
    dayPart = coinWalletMessage(locale, "today");
  } else if (sameLocalDay(date, yesterday)) {
    dayPart = coinWalletMessage(locale, "yesterday");
  } else {
    try {
      dayPart = new Intl.DateTimeFormat(
        locale === "ar" ? "ar-u-nu-latn" : "en-GB",
        { day: "numeric", month: "short" },
      ).format(date);
    } catch {
      dayPart = date.toISOString().slice(0, 10);
    }
  }
  return locale === "ar" ? `${dayPart}، ${clock}` : `${dayPart}, ${clock}`;
}

/** Rule 8 + Rule 16: generates 6 random bytes (`0x` + 12 hex chars) per review. */
export function newCoinSendNonce(): string {
  const bytes = new Uint8Array(6);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 6; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function storageKey(wallet: string, coinAddress: string): string {
  return `${STORAGE_PREFIX}:${wallet.toLowerCase()}:${coinAddress.toLowerCase()}`;
}

function defaultStorage(): CoinSendStorageLike | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Storage denied or unavailable.
  }
  return null;
}

function validStoredPress(raw: unknown): StoredCoinPress | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.what !== "string" ||
    !BYTES32_RE.test(r.what) ||
    typeof r.before !== "string" ||
    !BYTES32_RE.test(r.before) ||
    typeof r.until !== "number" ||
    !Number.isSafeInteger(r.until) ||
    r.until < 1 ||
    typeof r.to !== "string" ||
    !ADDRESS_RE.test(r.to) ||
    typeof r.amount !== "number" ||
    !Number.isSafeInteger(r.amount) ||
    r.amount < 1 ||
    (r.reported !== "checking" && r.reported !== "sent")
  ) {
    return null;
  }
  return {
    what: r.what.toLowerCase(),
    before: r.before.toLowerCase(),
    until: r.until,
    to: r.to.toLowerCase(),
    amount: r.amount,
    reported: r.reported,
  };
}

function validPriorList(raw: unknown): CoinSendPriorEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CoinSendPriorEntry[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= MAX_PRIOR_NOT_SENT) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const r = entry as Record<string, unknown>;
    if (
      typeof r.what !== "string" ||
      !BYTES32_RE.test(r.what) ||
      typeof r.to !== "string" ||
      !ADDRESS_RE.test(r.to) ||
      typeof r.amount !== "number" ||
      !Number.isSafeInteger(r.amount) ||
      r.amount < 1 ||
      typeof r.until !== "number" ||
      !Number.isSafeInteger(r.until) ||
      r.until < 1
    ) {
      continue;
    }
    const w = r.what.toLowerCase();
    if (seen.has(w)) continue;
    seen.add(w);
    out.push({
      what: w,
      to: r.to.toLowerCase(),
      amount: r.amount,
      until: r.until,
    });
  }
  return out;
}

export function readStoredCoinSend(
  wallet: string,
  coinAddress: string,
  storage: CoinSendStorageLike | null = defaultStorage(),
): StoredCoinSendState {
  const empty: StoredCoinSendState = {
    seen: ZERO_HASH,
    maxBlock: "0",
    unfinalized: null,
    priorNotSent: [],
  };
  if (!storage) return empty;
  try {
    const raw = storage.getItem(storageKey(wallet, coinAddress));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const seen =
      typeof parsed.seen === "string" && BYTES32_RE.test(parsed.seen)
        ? parsed.seen.toLowerCase()
        : ZERO_HASH;
    const maxBlock =
      typeof parsed.maxBlock === "string" && DIGITS_RE.test(parsed.maxBlock)
        ? parsed.maxBlock
        : "0";
    const unfinalized = validStoredPress(parsed.unfinalized);
    const priorNotSent = validPriorList(parsed.priorNotSent);
    return { seen, maxBlock, unfinalized, priorNotSent };
  } catch {
    return empty;
  }
}

export function writeStoredCoinSend(
  wallet: string,
  coinAddress: string,
  state: StoredCoinSendState,
  storage: CoinSendStorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(storageKey(wallet, coinAddress), JSON.stringify(state));
  } catch {
    // Private browsing or quota full; in-memory state keeps working for this tab.
  }
}

async function postCoinJson<T>(input: {
  readonly path: string;
  readonly account: string;
  readonly csrf: string;
  readonly body: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<T>> {
  try {
    const response = await (input.fetcher ?? fetch)(input.path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-csrf-token": input.csrf,
        ...(ADDRESS_RE.test(input.account)
          ? { "x-study-account": input.account }
          : {}),
      },
      body: JSON.stringify(input.body),
      signal: input.signal,
    });
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = (await response.json()) as unknown;
      if (json && typeof json === "object" && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
    if (!response.ok || !parsed) {
      return {
        ok: false,
        status: response.status,
        code:
          typeof parsed?.error === "string" ? parsed.error : "coin_unavailable",
        ...(typeof parsed?.retryAfterSeconds === "number"
          ? { retryAfterSeconds: parsed.retryAfterSeconds }
          : {}),
        ...(typeof parsed?.onChainCoins === "number"
          ? { onChainCoins: parsed.onChainCoins }
          : {}),
      };
    }
    return { ok: true, data: parsed as unknown as T };
  } catch {
    return { ok: false, status: 0, code: "network_error" };
  }
}

export function fetchCoinSendStatus(input: {
  readonly account: string;
  readonly csrf: string;
  readonly shown: string;
  readonly minBlock?: string;
  readonly check?: CoinSendCheckTarget;
  readonly priorWhats?: readonly CoinSendPriorEntry[];
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<CoinSendStatusResponse>> {
  return postCoinJson<CoinSendStatusResponse>({
    path: "/api/coin/send/status",
    account: input.account,
    csrf: input.csrf,
    body: {
      shown: input.shown,
      ...(input.minBlock && input.minBlock !== "0"
        ? { minBlock: input.minBlock }
        : {}),
      ...(input.check ? { check: input.check } : {}),
      ...(input.priorWhats && input.priorWhats.length > 0
        ? { priorWhats: input.priorWhats }
        : {}),
    },
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

export function postCoinSendPress(input: {
  readonly account: string;
  readonly csrf: string;
  readonly to: string;
  readonly amount: number;
  readonly shown: string;
  readonly nonce: string;
  readonly minBlock?: string;
  readonly priorWhats?: readonly CoinSendPriorEntry[];
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<CoinSendPrepareResponse>> {
  return postCoinJson<CoinSendPrepareResponse>({
    path: "/api/coin/send/press",
    account: input.account,
    csrf: input.csrf,
    body: {
      to: input.to,
      amount: input.amount,
      shown: input.shown,
      nonce: input.nonce,
      ...(input.minBlock && input.minBlock !== "0"
        ? { minBlock: input.minBlock }
        : {}),
      ...(input.priorWhats && input.priorWhats.length > 0
        ? { priorWhats: input.priorWhats }
        : {}),
    },
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

export function postCoinDeliver(input: {
  readonly account: string;
  readonly csrf: string;
  readonly minCoins?: number;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<CoinDeliverResponse>> {
  return postCoinJson<CoinDeliverResponse>({
    path: "/api/coin/deliver",
    account: input.account,
    csrf: input.csrf,
    body: input.minCoins !== undefined ? { minCoins: input.minCoins } : {},
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

export function postCoinPalmIntent(input: {
  readonly account: string;
  readonly csrf: string;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<CoinPalmOpenResponse>> {
  return postCoinJson<CoinPalmOpenResponse>({
    path: "/api/coin/palm/intents",
    account: input.account,
    csrf: input.csrf,
    body: {},
    signal: input.signal,
    fetcher: input.fetcher,
  });
}

export function postCoinPalmComplete(input: {
  readonly account: string;
  readonly csrf: string;
  readonly intentId: string;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
}): Promise<CoinApiResult<CoinPalmReadResponse>> {
  return postCoinJson<CoinPalmReadResponse>({
    path: `/api/coin/palm/intents/${encodeURIComponent(input.intentId)}/complete`,
    account: input.account,
    csrf: input.csrf,
    body: {},
    signal: input.signal,
    fetcher: input.fetcher,
  });
}
