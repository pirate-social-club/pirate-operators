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
 * page: for the first-time optional step, or an unskipped unfinished setup /
 * pending launch attempt awaiting chain confirmation. */
export function opensCoinFirst(input: {
  coin: Web2CoinView | null | undefined;
  skipped: boolean;
  hasPendingAttempt: boolean;
  returned?: boolean;
}): boolean {
  const { coin, skipped, hasPendingAttempt, returned } = input;
  if (!coin || !coin.available || coin.status === "live") return false;
  if (hasPendingAttempt) return true;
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

/** Settings row value for Coin: "Not set up", "Not finished", "Live", or
 * "Needs attention" when the coin service is unavailable. */
export function coinSettingsValue(
  coin: Web2CoinView,
  locale: CoinLocale = "en",
): RowValue {
  if (!coin.available) {
    return { text: coinMessage(locale, "statusNeedsAttention"), warning: true };
  }
  if (coin.status === "live") {
    return { text: coinMessage(locale, "statusLive") };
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

/** True when the newly simulated launch rewards or fee changed from what was
 * displayed on CreateCoinApprovalPage (or either is unknown), requiring the
 * owner to see the updated terms and press Approve again before wallet handoff. */
export function hasLaunchPriceChanged(input: {
  shownCoins: number | null;
  preparedCoins: number;
  shownFee: number | null;
  preparedFee: number | null;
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
  const relativeDiff = Math.abs(preparedCoins - shownCoins) / shownCoins;
  if (relativeDiff > 0.005) return true;
  if (
    formatCoinMillions(preparedCoins, locale) !==
    formatCoinMillions(shownCoins, locale)
  ) {
    return true;
  }
  if (
    Math.abs(preparedFee - shownFee) >= 0.01 ||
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
    return {
      attempt: parsed.attempt.toLowerCase() as Hex,
      communityId: resolved.communityId,
      ownerAddress: resolved.ownerAddress,
      dollars: parsed.dollars,
      coins: parsed.coins,
      symbol: parsed.symbol,
    };
  } catch {
    return null;
  }
}

export function retainPendingCoinAttempt(
  attempt: PendingCoinAttempt,
  storage: Pick<KeyValueStorage, "setItem"> | undefined = defaultLocalStorage(),
): void {
  const resolved = normalizedScope(attempt);
  if (!resolved || !storage) return;
  try {
    storage.setItem(
      resolved.key,
      JSON.stringify({
        attempt: attempt.attempt.toLowerCase(),
        communityId: resolved.communityId,
        ownerAddress: resolved.ownerAddress,
        dollars: attempt.dollars,
        coins: attempt.coins,
        symbol: attempt.symbol,
      }),
    );
  } catch {
    // Storage quota/privacy errors never block setup.
  }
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
