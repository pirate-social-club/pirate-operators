// Shared post-activity community coin lookup and Result -> Streak -> Coins
// choreography for Study, Karaoke, and Dance. On sites without an active coin
// capability, this performs zero network requests and leaves activity screens untouched.
import { createEffect, createSignal, onCleanup } from "solid-js";
import type {
  CoinActivityKind,
  CoinCompletionResult,
  CoinCompletionStatusResponse,
  CommunityCoinCapability,
} from "../api-contract.ts";
import { liveStatusLocale } from "../live-status-locale.ts";
import type { LocaleCode } from "../locale.ts";
import { coinWalletMessage } from "../wallet/established/coin-wallet-locale.ts";
import { coinPictureUrl, coinTomorrowTotal } from "./coin-activity-reward.tsx";

const SEEN_STORAGE_PREFIX = "pirate.coin-reward-seen:";
const DEFAULT_COMPLETION_TIMEOUT_MS = 5_500;
const seenCoinSources = new Set<string>();

function seenKeyFor(account: string, activity: CoinActivityKind, id: string): string {
  const normalizedId = activity === "karaoke" ? id.toLowerCase() : id;
  return `${account.toLowerCase()}:${activity}:${normalizedId}`;
}

function hasSeenCoinReward(key: string): boolean {
  if (seenCoinSources.has(key)) return true;
  try {
    return typeof sessionStorage !== "undefined" && sessionStorage.getItem(SEEN_STORAGE_PREFIX + key) === "1";
  } catch {
    return false;
  }
}

function markSeenCoinReward(key: string): void {
  seenCoinSources.add(key);
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(SEEN_STORAGE_PREFIX + key, "1");
    }
  } catch {
    // Storage can be unavailable in private browsing or sandboxed contexts.
  }
}

/** Test helper to clear session deduplication between test cases. */
export function resetSeenCoinRewardsForTest(): void {
  seenCoinSources.clear();
  try {
    if (typeof sessionStorage !== "undefined") {
      const toRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key?.startsWith(SEEN_STORAGE_PREFIX)) toRemove.push(key);
      }
      for (const key of toRemove) sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted storage.
  }
}

export async function fetchActivityCoinCompletion(input: {
  readonly activity: CoinActivityKind;
  readonly id: string;
  readonly account: string;
  readonly signal?: AbortSignal;
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
}): Promise<CoinCompletionStatusResponse> {
  const normalizedId =
    input.activity === "karaoke" ? input.id.toLowerCase() : input.id;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  input.signal?.addEventListener("abort", forwardAbort, { once: true });
  const timeout = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS,
  );
  try {
    const response = await (input.fetcher ?? fetch)(
      `/api/coin/completion?activity=${encodeURIComponent(input.activity)}&id=${encodeURIComponent(normalizedId)}`,
      {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        headers: {
          accept: "application/json",
          ...(/^0x[0-9a-f]{40}$/i.test(input.account)
            ? { "x-study-account": input.account }
            : {}),
        },
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404 ||
        response.status === 409
      ) {
        return { status: "none" };
      }
      return { status: "pending" };
    }
    const body = (await response.json()) as Partial<CoinCompletionStatusResponse>;
    if (body.status === "confirmed" && body.result) {
      return { status: "confirmed", result: body.result };
    }
    if (body.status === "pending") return { status: "pending" };
    return { status: "none" };
  } catch {
    if (input.signal?.aborted) return { status: "none" };
    return { status: "pending" };
  } finally {
    clearTimeout(timeout);
    input.signal?.removeEventListener("abort", forwardAbort);
  }
}

export type ActivityCoinStep = "result" | "streak" | "coins";

export interface ActivityCoinFlowOptions {
  readonly activity: CoinActivityKind;
  readonly coin: () => CommunityCoinCapability | null | undefined;
  readonly account: () => string | null | undefined;
  /** Completed activity ID (`lessonId`, `ticketId`, or `submissionId`), or null while incomplete. */
  readonly id: () => string | null | undefined;
  readonly locale?: () => LocaleCode;
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
}

export function createActivityCoinFlow(options: ActivityCoinFlowOptions) {
  const [step, setStep] = createSignal<ActivityCoinStep>("result");
  const [status, setStatus] = createSignal<
    "idle" | "loading" | "confirmed" | "pending" | "none"
  >("idle");
  const [result, setResult] = createSignal<CoinCompletionResult | null>(null);
  let generation = 0;
  let controller: AbortController | undefined;
  let activeSeenKey: string | null = null;
  let disposed = false;

  const locale = (): LocaleCode => options.locale?.() ?? liveStatusLocale();

  const identity = () => {
    const coin = options.coin();
    const account = options.account();
    const id = options.id();
    return coin && account && id
      ? `${account.toLowerCase()}\u0000${id}\u0000${coin.symbol}\u0000${coin.pictureHash}\u0000${coin.streakEnabled ? "1" : "0"}`
      : null;
  };

  createEffect(identity, (key) => {
    const mine = ++generation;
    controller?.abort();
    controller = undefined;
    activeSeenKey = null;
    setStep("result");
    setResult(null);
    if (!key) {
      setStatus("idle");
      return;
    }
    const account = options.account();
    const id = options.id();
    if (!account || !id) {
      setStatus("idle");
      return;
    }
    const seenKey = seenKeyFor(account, options.activity, id);
    activeSeenKey = seenKey;
    if (hasSeenCoinReward(seenKey)) {
      setStatus("none");
      return;
    }
    const request = new AbortController();
    controller = request;
    setStatus("loading");
    void fetchActivityCoinCompletion({
      activity: options.activity,
      id,
      account,
      signal: request.signal,
      fetcher: options.fetcher,
      timeoutMs: options.timeoutMs,
    }).then((answer) => {
      if (disposed || mine !== generation || request.signal.aborted) return;
      if (answer.status === "confirmed") {
        setResult(answer.result);
        setStatus("confirmed");
      } else if (answer.status === "pending") {
        setStatus("pending");
      } else {
        setStatus("none");
      }
    });
  });

  onCleanup(() => {
    disposed = true;
    generation += 1;
    controller?.abort();
  });

  const hasRewardScreens = () =>
    status() === "confirmed" && result()?.first === true;
  const alreadyEarned = () =>
    status() === "confirmed" && result()?.first === false;
  const timedOut = () => status() === "pending";
  const symbol = () => result()?.coin.symbol ?? options.coin()?.symbol ?? "";
  const pictureUrl = () =>
    coinPictureUrl(result()?.coin.pictureHash ?? options.coin()?.pictureHash);
  const streakEnabled = () => options.coin()?.streakEnabled ?? true;
  const tomorrowCoins = () => {
    const current = result();
    return current && !current.empty && !current.closed
      ? coinTomorrowTotal(current)
      : undefined;
  };
  const resultNote = () => {
    const sym = symbol();
    if (!sym) return undefined;
    if (alreadyEarned()) {
      if (result()?.closed) return coinWalletMessage(locale(), "coinsStartAgainTomorrow");
      return coinWalletMessage(locale(), "alreadyEarnedToday", { symbol: sym });
    }
    if (timedOut()) {
      return coinWalletMessage(locale(), "coinsPending", { symbol: sym });
    }
    return undefined;
  };
  const resultExitLabel = () =>
    alreadyEarned() ? coinWalletMessage(locale(), "done") : undefined;

  const advanceFromResult = (): boolean => {
    if (step() !== "result" || !hasRewardScreens()) return false;
    if (activeSeenKey) markSeenCoinReward(activeSeenKey);
    setStep(streakEnabled() ? "streak" : "coins");
    return true;
  };
  const advanceFromStreak = () => setStep("coins");
  const reset = () => setStep("result");

  return {
    locale,
    step,
    status,
    result,
    hasRewardScreens,
    alreadyEarned,
    timedOut,
    symbol,
    pictureUrl,
    streakEnabled,
    tomorrowCoins,
    resultNote,
    resultExitLabel,
    advanceFromResult,
    advanceFromStreak,
    reset,
  };
}
