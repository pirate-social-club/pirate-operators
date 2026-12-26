// Pure decisions, validation, formatting, and non-secret launch-attempt
// recovery helpers for community coin setup. Zero SolidJS or DOM imports so
// Node unit tests can exercise every rule directly.
import type { Address, Hex } from "viem";
import type { Web2CoinView } from "../../../../deploy/linux/community-coin-port.ts";
import {
  coinMessage,
  formatCoinFee,
  formatCoinMillions,
  type CoinLocale,
} from "./coin-locale.ts";
import type { RowValue } from "./settings-values.ts";

export const COIN_NAME_MAX = 40;
export const COIN_SYMBOL_RE = /^[A-Z0-9]{2,10}$/;
export const COIN_DOLLARS_MIN = 1;
export const COIN_DOLLARS_MAX = 10_000;
export const COIN_PER_DAY_MIN = 1;
export const COIN_PER_DAY_MAX = 1_000_000;
export const DEFAULT_COIN_DOLLARS = "50";
export const DEFAULT_COIN_PER_DAY = "1,000";
export const COIN_FUNDS_POLL_MS = 3_000;
export const COIN_ESTIMATE_DEBOUNCE_MS = 300;
export const COIN_CONFIRM_POLL_MS = 1_000;
export const COIN_CONFIRM_TIMEOUT_MS = 30_000;
export const COIN_LOST_ANSWER_TIMEOUT_MS = 5_000;
/** How long the browser launch lock stays held while a wallet never answers. */
export const COIN_WALLET_WAIT_TIMEOUT_MS = 2 * 60 * 1_000;
/** Chain-time wait before an unresolved launch call with no embedded deadline
 * can be tried again (five minutes by the chain's own block time). */
export const COIN_PENDING_NO_DEADLINE_WAIT_SECONDS = 5 * 60;

const PICTURE_HASH_RE = /^[0-9a-f]{64}$/;
const HEX32_RE = /^0x[0-9a-f]{64}$/i;
const ADDRESS_RE = /^0x[0-9a-f]{40}$/i;
const PENDING_ATTEMPT_PREFIX = "pirate.web2-coin-launch-attempt:";
const LOCAL_SKIP_PREFIX = "pirate.web2-coin-skipped:";

export interface CoinAttemptScope {
  communityId?: Hex | null;
  ownerAddress?: Address | null;
}

export interface CoinFormValues {
  name: string;
  symbol: string;
  /** Either empty, a stored 64-hex SHA-256 hash, or a prepared raw base64 JPEG. */
  picture: string;
  /** Data URL or `/api/web2/coin-picture/<hash>` preview src, if any. */
  pictureSrc?: string;
  dollars: string;
  perDay: string;
  streak: boolean;
}

export interface PendingCoinAttempt {
  attempt: Hex;
  communityId: Hex;
  ownerAddress: Address;
  dollars: number;
  coins: number;
  symbol: string;
  /** Chain block timestamp (Unix seconds) when this attempt was prepared or first checked. */
  preparedChainTime?: number;
  /** Expiry timestamp (Unix seconds) encoded inside the prepared call, if any. */
  callDeadline?: number;
}

/** Evaluates whether a retained pending attempt can end after a clean
 * `{ live: false }` chain check at `chainTime` (chain block Unix seconds).
 * One "not there" never clears an attempt: it ends only when a call-embedded
 * deadline has passed on chain, or (when no deadline exists in the call) after
 * five minutes by the chain's own block time. */
export function evaluatePendingCoinExpiry(
  attempt: PendingCoinAttempt,
  chainTime: number | null | undefined,
):
  | { expired: false; anchorChainTime?: number }
  | { expired: true; mayStillGoThrough: boolean } {
  if (
    typeof chainTime !== "number" ||
    !Number.isFinite(chainTime) ||
    chainTime <= 0
  ) {
    return { expired: false };
  }
  const nowSec = Math.floor(chainTime);
  if (
    typeof attempt.callDeadline === "number" &&
    Number.isFinite(attempt.callDeadline) &&
    attempt.callDeadline > 0
  ) {
    return nowSec > attempt.callDeadline
      ? { expired: true, mayStillGoThrough: false }
      : { expired: false };
  }
  if (
    typeof attempt.preparedChainTime !== "number" ||
    !Number.isFinite(attempt.preparedChainTime) ||
    attempt.preparedChainTime <= 0
  ) {
    return { expired: false, anchorChainTime: nowSec };
  }
  return nowSec >=
    attempt.preparedChainTime + COIN_PENDING_NO_DEADLINE_WAIT_SECONDS
    ? { expired: true, mayStillGoThrough: true }
    : { expired: false };
}

/** True only for a real, positive, finite fee estimate (never 0 or null). */
export function isKnownCoinFee(
  fee: number | null | undefined,
): fee is number {
  return typeof fee === "number" && Number.isFinite(fee) && fee > 0;
}

/** Suggests a valid uppercase 2..10 char symbol from a community name, or "". */
export function suggestCoinSymbol(communityName: string | undefined): string {
  if (!communityName) return "";
  const firstWord = communityName
    .trim()
    .split(/\s+/)[0]
    ?.replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
  if (firstWord && firstWord.length >= 2) return firstWord.slice(0, 10);
  const compact = communityName.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return compact.length >= 2 ? compact.slice(0, 10) : "";
}

/** Parses a dollar string like "$50", "50.25", or "1,000" to a number (cent precision). */
export function parseCoinDollars(raw: string): number | null {
  const cleaned = raw.replace(/[$,\s]/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (
    !Number.isFinite(value) ||
    value < COIN_DOLLARS_MIN ||
    value > COIN_DOLLARS_MAX ||
    Math.abs(value * 100 - Math.round(value * 100)) >= 1e-6
  ) {
    return null;
  }
  return value;
}

/** Parses a whole coins-a-day string like "1,000" or "500". */
export function parseCoinPerDay(raw: string): number | null {
  const cleaned = raw.replace(/[,\s]/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const value = Number(cleaned);
  if (
    !Number.isSafeInteger(value) ||
    value < COIN_PER_DAY_MIN ||
    value > COIN_PER_DAY_MAX
  ) {
    return null;
  }
  return value;
}

export function validateCoinIdentity(input: {
  name: string;
  symbol: string;
}): { nameError?: "empty" | "long"; symbolError?: "invalid" } {
  const name = input.name.trim();
  const symbol = input.symbol.trim().toUpperCase();
  const result: { nameError?: "empty" | "long"; symbolError?: "invalid" } = {};
  if (!name) result.nameError = "empty";
  else if (name.length > COIN_NAME_MAX) result.nameError = "long";
  if (!COIN_SYMBOL_RE.test(symbol)) result.symbolError = "invalid";
  return result;
}

export function validateCoinRewards(input: {
  dollars: string;
  perDay: string;
}): "amount" | "perDay" | undefined {
  if (parseCoinDollars(input.dollars) === null) return "amount";
  if (parseCoinPerDay(input.perDay) === null) return "perDay";
  return undefined;
}

export function coinPictureUrl(picture: string | undefined): string | undefined {
  if (!picture) return undefined;
  if (PICTURE_HASH_RE.test(picture)) return `/api/web2/coin-picture/${picture}`;
  if (picture.startsWith("data:image/jpeg;base64,")) return picture;
  return `data:image/jpeg;base64,${picture}`;
}

/** Hydrates initial form values from persisted coin state (skippedInput overrides
 * draft because keep() clears skippedInput on save). */
export function coinFormFromView(
  coin: Web2CoinView | null | undefined,
  communityName?: string,
): CoinFormValues {
  const skipped = coin?.skippedInput;
  const draft = coin?.draft;
  if (skipped) {
    const picture =
      skipped.pictureHash !== undefined
        ? skipped.pictureHash
        : (draft?.picture ?? "");
    const pictureSrc = coinPictureUrl(picture);
    return {
      name: skipped.name !== undefined ? skipped.name : (draft?.name ?? ""),
      symbol: (
        skipped.symbol !== undefined ? skipped.symbol : (draft?.symbol ?? "")
      ).toUpperCase(),
      picture,
      ...(pictureSrc ? { pictureSrc } : {}),
      dollars:
        skipped.dollars !== undefined
          ? skipped.dollars
          : draft
            ? `$${draft.dollars}`
            : `$${DEFAULT_COIN_DOLLARS}`,
      perDay:
        skipped.perDay !== undefined
          ? skipped.perDay
          : draft
            ? draft.perDay.toLocaleString("en-US")
            : DEFAULT_COIN_PER_DAY,
      streak:
        skipped.streak !== undefined ? skipped.streak : (draft?.streak ?? true),
    };
  }
  if (draft) {
    const picture = draft.picture ?? "";
    const pictureSrc = coinPictureUrl(picture);
    return {
      name: draft.name,
      symbol: draft.symbol.toUpperCase(),
      picture,
      ...(pictureSrc ? { pictureSrc } : {}),
      dollars: `$${draft.dollars}`,
      perDay: draft.perDay.toLocaleString("en-US"),
      streak: draft.streak,
    };
  }
  const suggestedName = (communityName ?? "").trim().slice(0, COIN_NAME_MAX);
  return {
    name: suggestedName,
    symbol: suggestCoinSymbol(suggestedName),
    picture: "",
    dollars: `$${DEFAULT_COIN_DOLLARS}`,
    perDay: DEFAULT_COIN_PER_DAY,
    streak: true,
  };
}

/** Whether the optional Coin step is offered between going live (after Telegram)
 * and the finished page. Never offered when the coin service is absent, degraded,
 * already live, skipped, or on a returned server that had no unfinished coin. */
export function offersCoinStep(input: {
  coin: Web2CoinView | null | undefined;
  skipped: boolean;
  returned?: boolean;
}): boolean {
  const { coin, skipped, returned } = input;
  if (!coin || !coin.available || coin.status === "live" || skipped) return false;
  if (returned && coin.status === "not-set-up") return false;
  return true;
}

/** Whether Coin should open automatically on the live screen before the finished
 * page. Once skipped OR once a launch was sent (shown in Settings instead), the
 * setup step does not open again on reload. */
export function opensCoinFirst(input: {
  coin: Web2CoinView | null | undefined;
  skipped: boolean;
  hasPendingAttempt: boolean;
  returned?: boolean;
}): boolean {
  const { coin, skipped, hasPendingAttempt, returned } = input;
  if (!coin || !coin.available || coin.status === "live") return false;
  if (hasPendingAttempt || skipped) return false;
  return offersCoinStep({ coin, skipped, returned });
}

/** Whether opening Coin from Settings (or resuming) should go straight to the
 * chain/funds check instead of starting back on Your coin. */
export function resumesAtFunding(
  coin: Web2CoinView | null | undefined,
  hasPendingAttempt: boolean,
): boolean {
  if (!coin || !coin.available || coin.status === "live") return false;
  if (hasPendingAttempt) return true;
  return coin.draft !== null && coin.skippedInput === null;
}

/** Settings row value for Coin: "Not set up", "Not finished", "Checking" when
 * an unresolved launch attempt exists, "Live", or "Needs attention" when down. */
export function coinSettingsValue(
  coin: Web2CoinView,
  locale: CoinLocale = "en",
  hasPendingAttempt = false,
): RowValue {
  if (!coin.available) {
    return { text: coinMessage(locale, "statusNeedsAttention"), warning: true };
  }
  if (coin.status === "live") {
    return { text: coinMessage(locale, "statusLive") };
  }
  if (hasPendingAttempt) {
    return { text: coinMessage(locale, "statusChecking") };
  }
  if (coin.status === "not-finished") {
    return { text: coinMessage(locale, "statusNotFinished") };
  }
  return { text: coinMessage(locale, "statusNotSetUp") };
}

/** Approval step counter, e.g. "5 of 5" (when activities activation was 4 of 5)
 * or "4 of 4" (when there was no separate activation approval). */
export function coinApprovalCount(
  hasActivation: boolean,
  locale: CoinLocale = "en",
): string {
  const total = hasActivation ? 5 : 4;
  return coinMessage(locale, "countOf", { n: total, total });
}

/** True when the newly simulated launch coins, fee, or draft fields differ
 * from what was shown on CreateCoinApprovalPage (exact match required for
 * name, symbol, picture, dollars, coins, and fee). */
export function hasLaunchPriceChanged(input: {
  shownCoins: number | null;
  preparedCoins: number;
  shownFee: number | null;
  preparedFee: number | null;
  shownName?: string;
  preparedName?: string;
  shownSymbol?: string;
  preparedSymbol?: string;
  shownPicture?: string;
  preparedPicture?: string;
  shownDollars?: number;
  preparedDollars?: number;
  locale?: CoinLocale;
}): boolean {
  const { shownCoins, preparedCoins, shownFee, preparedFee } = input;
  const locale = input.locale ?? "en";
  if (
    shownCoins === null ||
    !Number.isFinite(shownCoins) ||
    shownCoins <= 0 ||
    !Number.isFinite(preparedCoins) ||
    preparedCoins <= 0
  ) {
    return true;
  }
  if (!isKnownCoinFee(shownFee) || !isKnownCoinFee(preparedFee)) {
    return true;
  }
  if (
    input.shownName !== undefined &&
    input.preparedName !== undefined &&
    input.shownName.trim() !== input.preparedName.trim()
  ) {
    return true;
  }
  if (
    input.shownSymbol !== undefined &&
    input.preparedSymbol !== undefined &&
    input.shownSymbol.trim().toUpperCase() !==
      input.preparedSymbol.trim().toUpperCase()
  ) {
    return true;
  }
  if (
    input.shownPicture !== undefined &&
    input.preparedPicture !== undefined &&
    input.shownPicture !== input.preparedPicture
  ) {
    return true;
  }
  if (
    input.shownDollars !== undefined &&
    input.preparedDollars !== undefined &&
    Math.abs(input.preparedDollars - input.shownDollars) > 1e-6
  ) {
    return true;
  }
  // Exact coin and exact fee unit match (catches 50M -> 49.8M and $0.600 -> $0.604).
  if (Math.floor(preparedCoins) !== Math.floor(shownCoins)) return true;
  if (
    preparedFee !== shownFee ||
    formatCoinFee(preparedFee, locale) !== formatCoinFee(shownFee, locale)
  ) {
    return true;
  }
  return false;
}

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function defaultLocalStorage(): KeyValueStorage | undefined {
  const g = globalThis as { localStorage?: KeyValueStorage };
  return g.localStorage;
}

function normalizedScope(
  scope: CoinAttemptScope | undefined,
): { communityId: Hex; ownerAddress: Address; key: string } | null {
  if (!scope?.communityId || !scope?.ownerAddress) return null;
  if (!HEX32_RE.test(scope.communityId) || !ADDRESS_RE.test(scope.ownerAddress)) {
    return null;
  }
  const communityId = scope.communityId.toLowerCase() as Hex;
  const ownerAddress = scope.ownerAddress.toLowerCase() as Address;
  return {
    communityId,
    ownerAddress,
    key: `${PENDING_ATTEMPT_PREFIX}${communityId}:${ownerAddress}`,
  };
}

export function pendingCoinAttemptStorageKey(
  scope: CoinAttemptScope | undefined,
): string | null {
  return normalizedScope(scope)?.key ?? null;
}

/** Non-secret pending launch attempt storage scoped per (communityId, owner) in
 * localStorage so reloads and second windows check the chain before asking
 * again, while never reading another community's or another owner's attempt. */
export function loadPendingCoinAttempt(
  scope: CoinAttemptScope | undefined,
  storage: Pick<KeyValueStorage, "getItem"> | undefined = defaultLocalStorage(),
): PendingCoinAttempt | null {
  const resolved = normalizedScope(scope);
  if (!resolved || !storage) return null;
  try {
    const raw = storage.getItem(resolved.key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingCoinAttempt>;
    if (
      typeof parsed.attempt !== "string" ||
      !HEX32_RE.test(parsed.attempt) ||
      typeof parsed.communityId !== "string" ||
      parsed.communityId.toLowerCase() !== resolved.communityId ||
      typeof parsed.ownerAddress !== "string" ||
      parsed.ownerAddress.toLowerCase() !== resolved.ownerAddress ||
      typeof parsed.dollars !== "number" ||
      !Number.isFinite(parsed.dollars) ||
      typeof parsed.coins !== "number" ||
      !Number.isFinite(parsed.coins) ||
      typeof parsed.symbol !== "string"
    ) {
      return null;
    }
    const preparedChainTime =
      typeof parsed.preparedChainTime === "number" &&
      Number.isFinite(parsed.preparedChainTime) &&
      parsed.preparedChainTime > 0
        ? Math.floor(parsed.preparedChainTime)
        : undefined;
    const callDeadline =
      typeof parsed.callDeadline === "number" &&
      Number.isFinite(parsed.callDeadline) &&
      parsed.callDeadline > 0
        ? Math.floor(parsed.callDeadline)
        : undefined;
    return {
      attempt: parsed.attempt.toLowerCase() as Hex,
      communityId: resolved.communityId,
      ownerAddress: resolved.ownerAddress,
      dollars: parsed.dollars,
      coins: parsed.coins,
      symbol: parsed.symbol,
      ...(preparedChainTime !== undefined ? { preparedChainTime } : {}),
      ...(callDeadline !== undefined ? { callDeadline } : {}),
    };
  } catch {
    return null;
  }
}

/** Persists the pending launch attempt and verifies read-back. Returns false
 * if storage is unavailable or throws; callers must NOT open the wallet when
 * this returns false. */
export function retainPendingCoinAttempt(
  attempt: PendingCoinAttempt,
  storage: KeyValueStorage | undefined = defaultLocalStorage(),
): boolean {
  const resolved = normalizedScope(attempt);
  if (!resolved || !storage) return false;
  const serialized = JSON.stringify({
    attempt: attempt.attempt.toLowerCase(),
    communityId: resolved.communityId,
    ownerAddress: resolved.ownerAddress,
    dollars: attempt.dollars,
    coins: attempt.coins,
    symbol: attempt.symbol,
    ...(typeof attempt.preparedChainTime === "number" &&
    Number.isFinite(attempt.preparedChainTime) &&
    attempt.preparedChainTime > 0
      ? { preparedChainTime: Math.floor(attempt.preparedChainTime) }
      : {}),
    ...(typeof attempt.callDeadline === "number" &&
    Number.isFinite(attempt.callDeadline) &&
    attempt.callDeadline > 0
      ? { callDeadline: Math.floor(attempt.callDeadline) }
      : {}),
  });
  try {
    storage.setItem(resolved.key, serialized);
    return storage.getItem(resolved.key) === serialized;
  } catch {
    return false;
  }
}

export function canPersistCoinAttempt(
  scope: CoinAttemptScope | undefined,
  storage: KeyValueStorage | undefined = defaultLocalStorage(),
): boolean {
  const resolved = normalizedScope(scope);
  if (!resolved || !storage) return false;
  const probeKey = `${resolved.key}:probe`;
  try {
    storage.setItem(probeKey, "1");
    const ok = storage.getItem(probeKey) === "1";
    storage.removeItem(probeKey);
    return ok;
  } catch {
    return false;
  }
}

/** True only when this browser exposes the cross-window Web Locks API
 * (`navigator.locks.request`). Without a shared browser lock, Approve is
 * withheld so two windows cannot launch concurrently. */
export function hasSharedBrowserLock(
  nav: { locks?: { request?: unknown } } | undefined = (
    globalThis as { navigator?: { locks?: { request?: unknown } } }
  ).navigator,
): boolean {
  return typeof nav?.locks?.request === "function";
}

/** Acquires an exclusive cross-window browser lock via the Web Locks API for
 * `(communityId, ownerAddress)`. Never falls back to a per-window set: without
 * a browser-wide lock, callers refuse to open Approve. */
export async function withCoinLaunchLock<T>(
  scope: CoinAttemptScope | undefined,
  fn: () => Promise<T>,
  nav: {
    locks?: {
      request<R>(
        name: string,
        options: { ifAvailable: true },
        callback: (lock: unknown | null) => Promise<R>,
      ): Promise<R>;
    };
  } | undefined = (
    globalThis as {
      navigator?: {
        locks?: {
          request<R>(
            name: string,
            options: { ifAvailable: true },
            callback: (lock: unknown | null) => Promise<R>,
          ): Promise<R>;
        };
      };
    }
  ).navigator,
): Promise<
  | { acquired: true; value: T }
  | { acquired: false; reason: "busy" | "no-browser-lock" }
> {
  const resolved = normalizedScope(scope);
  if (!resolved) return { acquired: false, reason: "busy" };
  if (!hasSharedBrowserLock(nav)) {
    return { acquired: false, reason: "no-browser-lock" };
  }
  const lockName = `pirate.web2-coin-launch-lock:${resolved.communityId}:${resolved.ownerAddress}`;
  return nav!.locks!.request(
    lockName,
    { ifAvailable: true },
    async (lock) => {
      if (!lock) return { acquired: false as const, reason: "busy" as const };
      return { acquired: true as const, value: await fn() };
    },
  );
}

export function clearPendingCoinAttempt(
  scope: CoinAttemptScope | undefined,
  storage: Pick<KeyValueStorage, "removeItem"> | undefined = defaultLocalStorage(),
): void {
  const resolved = normalizedScope(scope);
  if (!resolved || !storage) return;
  try {
    storage.removeItem(resolved.key);
  } catch {
    // Best-effort cleanup.
  }
}

function localSkipKey(communityId: Hex | null | undefined): string | null {
  if (!communityId || !HEX32_RE.test(communityId)) return null;
  return `${LOCAL_SKIP_PREFIX}${communityId.toLowerCase()}`;
}

/** Browser-side mirror of plain Skip keyed by communityId so an immediate
 * reload while background coin-skip saves still stays skipped. */
export function loadLocalCoinSkipped(
  communityId: Hex | null | undefined,
  storage: Pick<KeyValueStorage, "getItem"> | undefined = defaultLocalStorage(),
): boolean {
  const key = localSkipKey(communityId);
  if (!key || !storage) return false;
  try {
    return storage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function retainLocalCoinSkipped(
  communityId: Hex | null | undefined,
  storage: Pick<KeyValueStorage, "setItem"> | undefined = defaultLocalStorage(),
): void {
  const key = localSkipKey(communityId);
  if (!key || !storage) return;
  try {
    storage.setItem(key, "1");
  } catch {
    // Best-effort mirror.
  }
}

export function clearLocalCoinSkipped(
  communityId: Hex | null | undefined,
  storage: Pick<KeyValueStorage, "removeItem"> | undefined = defaultLocalStorage(),
): void {
  const key = localSkipKey(communityId);
  if (!key || !storage) return;
  try {
    storage.removeItem(key);
  } catch {
    // Best-effort mirror.
  }
}
