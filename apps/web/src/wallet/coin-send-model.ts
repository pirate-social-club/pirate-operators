// Browser HTTP client, per-device read-merge-write storage, client-side call
// verification, and formatting for stateless community coin OneAtATime sending
// (SIMPLER.md rules 1 to 17 + DECISION-STATELESS.md) and coin-scoped Very palm
// verification. Only the community's own coin; ETH, USDm, and Swap stay off here.
import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  keccak256,
  pad,
  stringToHex,
  toHex,
  type Address,
  type Hex,
} from "viem";
import type { VerificationIntent } from "../../../../packages/rewards/contracts.ts";
import type { LocaleCode } from "../locale.ts";
import { coinWalletMessage } from "./established/coin-wallet-locale.ts";

export const ZERO_HASH =
  "0x0000000000000000000000000000000000000000000000000000000000000000";
export const MAX_UNRESOLVED_PRESSES = 10;
export const TESTNET_ONE_AT_A_TIME_ADDRESS =
  "0x9e3ae9b3ab4ad142add0ad05d3a44cd715e7c830";

const TEST_CHAIN_ID = 6343;
const ONE_AT_A_TIME_TAG_BYTES32: Hex = pad(stringToHex("OneAtATime.v1"), {
  dir: "right",
  size: 32,
});
const ONE_AT_A_TIME_TAKE_ABI = [
  {
    type: "function",
    name: "take",
    stateMutability: "nonpayable",
    inputs: [
      { name: "account", type: "address" },
      { name: "line", type: "bytes32" },
      { name: "before", type: "bytes32" },
      { name: "what", type: "bytes32" },
      { name: "until", type: "uint256" },
    ],
    outputs: [],
  },
] as const;

const E18 = 10n ** 18n;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
const BYTES6_RE = /^0x[0-9a-fA-F]{12}$/;
const HEX_DATA_RE = /^0x([0-9a-fA-F]{2})*$/;
const DIGITS_RE = /^\d{1,30}$/;
const WHOLE_INT_RE = /^[1-9]\d*$/;
const STORAGE_PREFIX = "pirate.coin-send.v3";
const LEGACY_STORAGE_PREFIX = "pirate.coin-send.v2";

export interface CoinSendCall {
  readonly to: string;
  readonly value: string;
  readonly data: string;
}

export interface CoinSendCheckTarget {
  readonly what: string;
  readonly before: string;
  readonly until: number;
  readonly to: string;
  readonly amount: number;
  readonly acknowledged?: boolean;
}

export type CoinSendPaymentSnapshot =
  | {
      readonly status: "sent";
      readonly finalized: boolean;
      readonly what: string;
      readonly before: string;
      readonly until: number;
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

export type CoinSendHeadSnapshot =
  | { readonly kind: "checking" }
  | { readonly kind: "ready" }
  | { readonly kind: "none"; readonly finalized: boolean }
  | { readonly kind: "unseen"; readonly payment: CoinSendPaymentSnapshot };

export interface CoinSendStatusResponse {
  readonly chainId: number;
  readonly contract: string;
  readonly line: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly blockTime: number;
  readonly lastHash: string;
  readonly results: Readonly<Record<string, CoinSendPressOutcome>>;
  readonly head: CoinSendHeadSnapshot;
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
      readonly results: Readonly<Record<string, CoinSendPressOutcome>>;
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
      readonly results: Readonly<Record<string, CoinSendPressOutcome>>;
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
      readonly results: Readonly<Record<string, CoinSendPressOutcome>>;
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
      readonly finalized: boolean;
      readonly results: Readonly<Record<string, CoinSendPressOutcome>>;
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
  readonly rejected?: true;
  readonly intent: VerificationIntent;
}

export interface CoinDeliverResponse {
  readonly allDelivered: boolean;
  readonly onChainCoins: number;
  readonly balance: number | null;
  readonly ready: {
    readonly coins: number;
    readonly moreTomorrow: boolean;
    readonly reason?: "ok" | "daily_cap" | "empty" | "paused";
  } | null;
}

export type CoinSendReportedState = "checking" | "sent" | "not_sent" | "replaced";

export interface StoredCoinPress {
  readonly what: string;
  readonly before: string;
  readonly until: number;
  readonly to: string;
  readonly amount: number;
  readonly calls: readonly CoinSendCall[];
  readonly reported: CoinSendReportedState;
  readonly noticePending?: boolean;
  readonly replacement?: string;
  readonly finalized?: boolean;
  readonly acknowledged?: boolean;
}

export interface StoredCoinSendState {
  readonly seen: string;
  readonly maxBlock: string;
  readonly presses: Readonly<Record<string, StoredCoinPress>>;
}

export interface CoinSendStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  hasPendingWrite?(key: string): boolean;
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
      readonly reason?: "daily_cap" | "empty" | "paused";
      readonly ready?: {
        readonly coins: number;
        readonly moreTomorrow: boolean;
        readonly reason?: "ok" | "daily_cap" | "empty" | "paused";
      } | null;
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
  } else if (wallet.chainId === TEST_CHAIN_ID) {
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

/** Rebuilds exact `[take, transfer]` calldata and 26+6 byte `what` independently
 * in the browser so prepared server calls are verified before saving or handoff. */
function buildExpectedCoinSend(input: {
  readonly chainId: number;
  readonly contract: string;
  readonly coin: string;
  readonly wallet: string;
  readonly line: string;
  readonly before: string;
  readonly until: number;
  readonly nonce: string;
  readonly to: string;
  readonly amount: number;
}): { readonly what: string; readonly calls: readonly CoinSendCall[] } {
  const contract = input.contract.toLowerCase() as Address;
  const coin = input.coin.toLowerCase() as Address;
  const wallet = input.wallet.toLowerCase() as Address;
  const line = input.line.toLowerCase() as Hex;
  const before = input.before.toLowerCase() as Hex;
  const nonce = input.nonce.toLowerCase() as Hex;
  const to = input.to.toLowerCase() as Address;

  const transferData = encodeFunctionData({
    abi: erc20Abi,
    functionName: "transfer",
    args: [to, BigInt(input.amount) * E18],
  });
  const encoded = encodeAbiParameters(
    [
      { type: "bytes32" },
      { type: "uint256" },
      { type: "address" },
      { type: "address" },
      { type: "bytes32" },
      { type: "bytes32" },
      { type: "uint256" },
      { type: "bytes6" },
      {
        type: "tuple[]",
        components: [
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "data", type: "bytes" },
        ],
      },
    ],
    [
      ONE_AT_A_TIME_TAG_BYTES32,
      BigInt(input.chainId),
      contract,
      wallet,
      line,
      before,
      BigInt(input.until),
      nonce,
      [{ to: coin, value: 0n, data: transferData }],
    ],
  );
  const fullHash = keccak256(encoded).toLowerCase();
  const what = `${fullHash.slice(0, 2 + 52)}${nonce.slice(2)}` as Hex;
  const takeData = encodeFunctionData({
    abi: ONE_AT_A_TIME_TAKE_ABI,
    functionName: "take",
    args: [wallet, line, before, what, BigInt(input.until)],
  });
  return {
    what,
    calls: [
      { to: contract, value: "0", data: takeData.toLowerCase() },
      { to: coin, value: "0", data: transferData.toLowerCase() },
    ],
  };
}

/** DECISION-STATELESS #3 (SECOND 7): verifies every field, the 26+6 byte `what`,
 * and both `[take, transfer]` calls returned by `/api/coin/send/press` against
 * the frozen review before saving the press or opening the wallet. */
export function verifyPreparedCoinSend(input: {
  readonly prepared: Extract<CoinSendPrepareResponse, { kind: "prepared" }>;
  readonly expected: {
    readonly chainId: number;
    readonly communityId: string;
    readonly contract: string;
    readonly coin: string;
    readonly wallet: string;
    readonly to: string;
    readonly amount: number;
    readonly before: string;
    readonly nonce: string;
  };
}): boolean {
  const { prepared, expected } = input;
  if (
    prepared.chainId !== TEST_CHAIN_ID ||
    expected.chainId !== TEST_CHAIN_ID ||
    expected.contract.toLowerCase() !== TESTNET_ONE_AT_A_TIME_ADDRESS ||
    !ADDRESS_RE.test(expected.coin) ||
    !ADDRESS_RE.test(expected.wallet) ||
    !ADDRESS_RE.test(expected.to) ||
    !BYTES32_RE.test(expected.before) ||
    !BYTES6_RE.test(expected.nonce) ||
    !Number.isSafeInteger(expected.amount) ||
    expected.amount < 1
  ) {
    return false;
  }
  if (
    !ADDRESS_RE.test(prepared.contract) ||
    !ADDRESS_RE.test(prepared.wallet) ||
    !ADDRESS_RE.test(prepared.to) ||
    !BYTES32_RE.test(prepared.line) ||
    !BYTES32_RE.test(prepared.before) ||
    !BYTES32_RE.test(prepared.what) ||
    !BYTES6_RE.test(prepared.nonce) ||
    !Number.isSafeInteger(prepared.until) ||
    !Number.isSafeInteger(prepared.blockTime) ||
    prepared.until !== prepared.blockTime + 120 ||
    prepared.until < 1 ||
    !Number.isSafeInteger(prepared.amount) ||
    prepared.amount !== expected.amount ||
    !Array.isArray(prepared.calls) ||
    prepared.calls.length !== 2
  ) {
    return false;
  }
  if (
    prepared.contract.toLowerCase() !== expected.contract.toLowerCase() ||
    prepared.wallet.toLowerCase() !== expected.wallet.toLowerCase() ||
    prepared.to.toLowerCase() !== expected.to.toLowerCase() ||
    prepared.before.toLowerCase() !== expected.before.toLowerCase() ||
    prepared.nonce.toLowerCase() !== expected.nonce.toLowerCase()
  ) {
    return false;
  }
  if (!expected.communityId) return false;
  const line = keccak256(toHex(expected.communityId.toLowerCase()));
  if (prepared.line.toLowerCase() !== line) return false;
  try {
    const rebuilt = buildExpectedCoinSend({
      chainId: expected.chainId,
      contract: expected.contract,
      coin: expected.coin,
      wallet: expected.wallet,
      line: prepared.line,
      before: expected.before,
      until: prepared.until,
      nonce: expected.nonce,
      to: expected.to,
      amount: expected.amount,
    });
    if (prepared.what.toLowerCase() !== rebuilt.what) return false;
    for (let i = 0; i < 2; i++) {
      const actual = prepared.calls[i];
      const want = rebuilt.calls[i];
      if (!actual || !want) return false;
      if (
        !ADDRESS_RE.test(actual.to) ||
        actual.to.toLowerCase() !== want.to ||
        actual.value !== want.value ||
        !HEX_DATA_RE.test(actual.data) ||
        actual.data.toLowerCase() !== want.data
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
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
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.getRandomValues === "function"
  ) {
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

function legacyStorageKey(wallet: string, coinAddress: string): string {
  return `${LEGACY_STORAGE_PREFIX}:${wallet.toLowerCase()}:${coinAddress.toLowerCase()}`;
}

function defaultStorage(): CoinSendStorageLike | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage;
  } catch {
    // Storage denied or unavailable.
  }
  return null;
}

function validCalls(raw: unknown): CoinSendCall[] {
  if (!Array.isArray(raw)) return [];
  const out: CoinSendCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    if (
      typeof r.to === "string" &&
      ADDRESS_RE.test(r.to) &&
      typeof r.value === "string" &&
      DIGITS_RE.test(r.value) &&
      typeof r.data === "string" &&
      HEX_DATA_RE.test(r.data)
    ) {
      out.push({
        to: r.to.toLowerCase(),
        value: r.value,
        data: r.data.toLowerCase(),
      });
    }
  }
  return out;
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
    (r.reported !== "checking" &&
      r.reported !== "sent" &&
      r.reported !== "not_sent" &&
      r.reported !== "replaced")
  ) {
    return null;
  }
  return {
    what: r.what.toLowerCase(),
    before: r.before.toLowerCase(),
    until: r.until,
    to: r.to.toLowerCase(),
    amount: r.amount,
    calls: validCalls(r.calls),
    reported: r.reported,
    ...(r.noticePending === true ? { noticePending: true } : {}),
    ...(typeof r.replacement === "string" && BYTES32_RE.test(r.replacement)
      ? { replacement: r.replacement.toLowerCase() } : {}),
    ...(r.finalized === true ? { finalized: true } : {}),
    ...(r.acknowledged === true ? { acknowledged: true } : {}),
  };
}

export function readStoredCoinSend(
  wallet: string,
  coinAddress: string,
  storage: CoinSendStorageLike | null = defaultStorage(),
): StoredCoinSendState {
  try {
    return parseStoredCoinSend(storage?.getItem(storageKey(wallet, coinAddress)) ??
      storage?.getItem(legacyStorageKey(wallet, coinAddress)));
  } catch {
    return parseStoredCoinSend(null);
  }
}

function parseStoredCoinSend(raw: string | null | undefined): StoredCoinSendState {
  const empty: StoredCoinSendState = {
    seen: ZERO_HASH,
    maxBlock: "0",
    presses: {},
  };
  try {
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
    const presses: Record<string, StoredCoinPress> = {};
    if (parsed.presses && typeof parsed.presses === "object" && !Array.isArray(parsed.presses)) {
      for (const value of Object.values(parsed.presses)) {
        const valid = validStoredPress(value);
        if (valid) presses[valid.what] = valid;
      }
    } else {
      // v2 retries all used the same predecessor as the active retry.
      const active = validStoredPress(parsed.unfinalized);
      if (Array.isArray(parsed.priorNotSent)) {
        for (const entry of parsed.priorNotSent) {
          const prior = validStoredPress({
            ...entry, before: active?.before ?? seen, reported: "not_sent",
          });
          if (prior) presses[prior.what] = prior;
        }
      }
      if (active) presses[active.what] = {
        ...active, acknowledged: active.reported === "sent" && seen === active.what,
      };
    }
    return { seen, maxBlock, presses };
  } catch {
    return empty;
  }
}

export function sameCoinSendResult(a: StoredCoinPress, b: StoredCoinPress) {
  return a.what === b.what && a.reported === b.reported && a.replacement === b.replacement;
}

// Replay only this tab's unsaved changes. A record removed by another tab
// stays removed, and newer shared observations win concurrent edits.
function recoverCoinSend(base: StoredCoinSendState, local: StoredCoinSendState, shared: StoredCoinSendState) {
  const presses = { ...shared.presses };
  const sharedNewer = BigInt(shared.maxBlock) > BigInt(local.maxBlock);
  let seen = shared.seen === base.seen ? local.seen : shared.seen;
  for (const what of new Set([...Object.keys(base.presses), ...Object.keys(local.presses)])) {
    const prior = base.presses[what];
    const pending = local.presses[what];
    const current = shared.presses[what];
    if (JSON.stringify(prior) === JSON.stringify(pending)) continue;
    // A later block can confirm the same result. Replay only the local
    // dismissal against that record, keeping the shared finality and calls.
    const observed = pending ?? (prior?.finalized ? prior : undefined);
    if (current && observed && sameCoinSendResult(current, observed)) {
      const dismissed = current.noticePending && !pending?.noticePending;
      const acknowledged = observed.reported === "sent" && (!pending || pending.acknowledged);
      if (dismissed || acknowledged) {
        if (current.finalized || observed.finalized) delete presses[what];
        else presses[what] = dismissed ? { ...current, noticePending: false }
          : { ...current, acknowledged: true };
        continue;
      }
    }
    const changed = JSON.stringify(current) !== JSON.stringify(prior);
    const preferShared = current && (sharedNewer ||
      (changed && (current.finalized || current.acknowledged || shared.maxBlock === local.maxBlock)));
    if ((prior && !current) || preferShared) {
      // A discarded result cannot advance the acknowledged head either.
      if (local.seen === what || local.seen === observed?.replacement || base.seen === what) seen = shared.seen;
      continue;
    }
    if (pending) presses[what] = pending;
    else delete presses[what];
  }
  return JSON.stringify({
    seen,
    maxBlock: sharedNewer ? shared.maxBlock : local.maxBlock,
    presses,
  });
}

export function coinSendStorage(
  storage: CoinSendStorageLike | null = defaultStorage(),
  onChange?: () => void,
): CoinSendStorageLike {
  // The wallet already wraps its store so the fallback survives sheet disposal.
  if (storage?.hasPendingWrite) return storage;
  const fallback = new Map<string, string>();
  const lastRead = new Map<string, string | null>();
  const unreadable = new Set<string>();
  return {
    hasPendingWrite: (key) => fallback.has(key),
    getItem(key) {
      try {
        const value = storage?.getItem(key) ?? null;
        unreadable.delete(key);
        const pending = fallback.get(key);
        const base = lastRead.get(key);
        if (pending && value !== base) {
          fallback.set(key, recoverCoinSend(
            parseStoredCoinSend(base), parseStoredCoinSend(pending), parseStoredCoinSend(value),
          ));
        }
        lastRead.set(key, value);
        return fallback.get(key) ?? value;
      } catch {
        unreadable.add(key);
        return fallback.get(key) ?? lastRead.get(key) ?? null;
      }
    },
    setItem(key, value) {
      if (storage && !unreadable.has(key)) {
        try {
          storage.setItem(key, value);
          lastRead.set(key, value);
          fallback.delete(key);
          onChange?.();
          return;
        } catch {
          // Keep this tab usable even when storage is full or blocked.
        }
      }
      fallback.set(key, value);
      onChange?.();
    },
  };
}

// Serialize read/merge/write across tabs, including the ten-record capacity
// check immediately before handoff. Never hold a lock while waiting on RPC.
export async function updateStoredCoinSend(
  wallet: string,
  coin: string,
  storage: CoinSendStorageLike,
  update: (state: StoredCoinSendState) => StoredCoinSendState | null,
): Promise<void> {
  const key = storageKey(wallet, coin);
  const commit = () => {
    const current = readStoredCoinSend(wallet, coin, storage);
    const next = update(current);
    if (next && (storage.hasPendingWrite?.(key) || JSON.stringify(next) !== JSON.stringify(current))) {
      storage.setItem(key, JSON.stringify(next));
    }
  };
  if (typeof navigator !== "undefined" && navigator.locks) {
    try {
      await navigator.locks.request(key, commit);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "SecurityError")) throw error;
      commit();
    }
  } else {
    commit();
  }
}

export function hasUnresolvedCoinSends(
  wallet: string,
  coinAddress: string,
  storage: CoinSendStorageLike | null = defaultStorage(),
): boolean {
  return (
    Object.keys(readStoredCoinSend(wallet, coinAddress, storage).presses)
      .length > 0
  );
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
      const rawReason = parsed?.reason;
      const reason =
        rawReason === "daily_cap" ||
        rawReason === "empty" ||
        rawReason === "paused"
          ? rawReason
          : undefined;
      const rawReady = parsed?.ready;
      let ready:
        | {
            readonly coins: number;
            readonly moreTomorrow: boolean;
            readonly reason?: "ok" | "daily_cap" | "empty" | "paused";
          }
        | null
        | undefined;
      if (rawReady === null) {
        ready = null;
      } else if (
        rawReady &&
        typeof rawReady === "object" &&
        !Array.isArray(rawReady)
      ) {
        const rr = rawReady as Record<string, unknown>;
        if (
          typeof rr.coins === "number" &&
          typeof rr.moreTomorrow === "boolean"
        ) {
          const rReason =
            rr.reason === "ok" ||
            rr.reason === "daily_cap" ||
            rr.reason === "empty" ||
            rr.reason === "paused"
              ? rr.reason
              : undefined;
          ready = {
            coins: rr.coins,
            moreTomorrow: rr.moreTomorrow,
            ...(rReason ? { reason: rReason } : {}),
          };
        }
      }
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
        ...(reason ? { reason } : {}),
        ...(ready !== undefined ? { ready } : {}),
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
  readonly presses?: readonly CoinSendCheckTarget[];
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
      ...(input.presses && input.presses.length > 0
        ? { presses: input.presses }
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
  readonly presses?: readonly CoinSendCheckTarget[];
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
      ...(input.presses && input.presses.length > 0
        ? { presses: input.presses }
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
