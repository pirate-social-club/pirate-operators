// Narrow handoff boundary where MOSS will open for community coin setup once
// part 0 settles the real wallet flow. On an installed site today this stays
// unavailable so nothing can be paid and no MOSS window opens. Tests supply a
// double implementing CoinLaunchWallet.
import { decodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { starterAbi } from "../../../packages/community-coin/abi.ts";
import type { Call } from "../../../packages/community-coin/chain.ts";
import type { Setup } from "../../../packages/community-coin/coin.ts";
import type { CoinNetworkName } from "../../../packages/community-coin/network.ts";
import type { LiveCoinSummary } from "../../../deploy/linux/community-coin-port.ts";
import type {
  Web2CoinConfirmLaunchResult,
  Web2CoinPrepareLaunchResult,
} from "../server/web2-coin-setup.ts";
import {
  COIN_CONFIRM_POLL_MS,
  COIN_CONFIRM_TIMEOUT_MS,
  COIN_LOST_ANSWER_TIMEOUT_MS,
  COIN_WALLET_WAIT_TIMEOUT_MS,
  hasLaunchPriceChanged,
  isKnownCoinFee,
  withCoinLaunchLock,
  type PendingCoinAttempt,
} from "./setup/coin-step.ts";
import type { CoinLocale } from "./setup/coin-locale.ts";

export interface CoinDepositRequest {
  network: CoinNetworkName;
  chainId: number;
  ownerAddress: Address;
  missingDollars: number;
}

export type CoinDepositResult =
  | { status: "opened" }
  | { status: "cancelled" }
  | { status: "not-ready" }
  | { status: "failed" };

export interface CoinLaunchApprovalRequest {
  network: CoinNetworkName;
  chainId: number;
  ownerAddress: Address;
  starter: Address;
  attempt: Hex;
  dollars: number;
  coins: number;
  fee: number;
  calls: readonly Call[];
  /** False once the approval page was closed or left; never pay if false. */
  isStillOpen: () => boolean;
}

export type CoinLaunchApprovalResult =
  | { status: "approved"; transactionHash?: Hex }
  | { status: "cancelled" }
  | { status: "not-ready" }
  | { status: "price-changed" }
  | { status: "failed"; code?: string };

export interface CoinLaunchWallet {
  /** True when the wallet can open a native deposit page ("Add money"). */
  readonly canOpenDeposit: boolean;
  /** True when the wallet can sign and send the prepared coin launch batch. */
  readonly ready: boolean;
  openDeposit?(request: CoinDepositRequest): Promise<CoinDepositResult>;
  approveLaunch(
    request: CoinLaunchApprovalRequest,
  ): Promise<CoinLaunchApprovalResult>;
}

/** Installed-site default before MOSS coin launch is wired: never opens MOSS
 * and never moves money. */
export const UNREADY_COIN_LAUNCH_WALLET: CoinLaunchWallet = Object.freeze({
  canOpenDeposit: false,
  ready: false,
  async openDeposit() {
    return { status: "not-ready" as const };
  },
  async approveLaunch() {
    return { status: "not-ready" as const };
  },
});

export type CoinLaunchOutcome =
  | { status: "live"; coin: LiveCoinSummary }
  | { status: "not-ready" }
  | { status: "not-approved" }
  | { status: "not-enough" }
  | { status: "terms-unknown"; code?: string }
  | {
      status: "draft-mismatch";
      name: string;
      symbol: string;
      dollars: number;
      coins: number;
      fee: number | null;
    }
  | { status: "price-changed"; coins: number; fee: number }
  | { status: "unconfirmed"; attempt?: Hex; code?: string }
  | { status: "browser-unsupported" }
  | { status: "left" }
  | { status: "unavailable"; code?: string }
  | { status: "failed"; code?: string };

export interface CoinLaunchCoordinatorPorts {
  wallet: CoinLaunchWallet;
  ownerAddress: Address;
  wish: Setup;
  communityId: Hex;
  shownCoins: number | null;
  shownFee: number | null;
  /** Any unresolved attempt already recorded for this (communityId, owner). */
  existingPendingAttempt?: PendingCoinAttempt | null;
  /** Live reader invoked inside the cross-window lock to see attempts written
   * by another window right before this window acquired the lock. */
  readPendingAttempt?: () => PendingCoinAttempt | null;
  /** Cross-window exclusive lock; defaults to Web Locks API per (community, owner). */
  acquireLock?: <T>(
    fn: () => Promise<T>,
  ) => Promise<
    | { acquired: true; value: T }
    | { acquired: false; reason?: "busy" | "no-browser-lock" }
  >;
  locale?: CoinLocale;
  /** True while this exact approval page is still mounted and active. */
  isStillOpen: () => boolean;
  prepareLaunch(wish: Setup): Promise<Web2CoinPrepareLaunchResult>;
  confirmLaunch(): Promise<Web2CoinConfirmLaunchResult>;
  /** Must return true only once the pending attempt is durably written; returning
   * false aborts BEFORE the wallet opens so nothing can be paid untracked. */
  onAttemptPrepared?(attempt: PendingCoinAttempt): boolean;
  onAttemptSettled?(): void;
  sleep?(ms: number): Promise<void>;
  nowMs?(): number;
  confirmPollMs?: number;
  confirmTimeoutMs?: number;
  lostAnswerTimeoutMs?: number;
  /** Maximum time to wait on a wallet that never answers before releasing the
   * browser lock while keeping the attempt retained (default 2 minutes). */
  walletTimeoutMs?: number;
}

const HARD_DEGRADED_CODES = new Set([
  "coin_mainnet_refused",
  "coin_key_missing",
  "coin_key_invalid",
  "coin_key_mismatch",
  "coin_db_missing",
  "coin_db_corrupt",
  "coin_community_required",
  "coin_owner_required",
  "wrong_wallet",
  "community_mismatch",
  "web2_session_ended",
]);

function errorCodeOf(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return error instanceof Error && error.message ? error.message : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decodeStartWishFromCalls(
  prepared: Web2CoinPrepareLaunchResult,
): { name: string; symbol: string } | null {
  const starter = prepared.starter.toLowerCase();
  for (const call of prepared.calls) {
    if (call.to.toLowerCase() !== starter) continue;
    try {
      const decoded = decodeFunctionData({
        abi: starterAbi,
        data: call.data,
      }) as { functionName: string; args?: readonly unknown[] };
      if (decoded.functionName !== "start") continue;
      const arg = decoded.args?.[0] as
        | { name?: unknown; symbol?: unknown }
        | undefined;
      if (typeof arg?.name === "string" && typeof arg?.symbol === "string") {
        return { name: arg.name, symbol: arg.symbol };
      }
    } catch {
      continue;
    }
  }
  if (typeof prepared.name === "string" && typeof prepared.symbol === "string") {
    return { name: prepared.name, symbol: prepared.symbol };
  }
  return null;
}

const DEADLINE_CALL_ABI = parseAbi([
  "function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])",
  "function multicall(bytes[] data) payable returns (bytes[])",
  "struct ExactOutputSingleWithDeadline { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountOut; uint256 amountInMaximum; uint160 sqrtPriceLimitX96; }",
  "function exactOutputSingle(ExactOutputSingleWithDeadline params) payable returns (uint256)",
  "struct ExactInputSingleWithDeadline { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 deadline; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }",
  "function exactInputSingle(ExactInputSingleWithDeadline params) payable returns (uint256)",
]);

function validPositiveSeconds(value: unknown): number | null {
  if (typeof value === "bigint") {
    if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  return null;
}

function collectCallDeadlines(data: Hex, found: number[]): void {
  try {
    const decoded = decodeFunctionData({ abi: DEADLINE_CALL_ABI, data }) as {
      functionName: string;
      args?: readonly unknown[];
    };
    if (decoded.functionName === "multicall") {
      if (decoded.args && decoded.args.length === 2) {
        const ts = validPositiveSeconds(decoded.args[0]);
        if (ts !== null) found.push(ts);
        const nested = decoded.args[1];
        if (Array.isArray(nested)) {
          for (const inner of nested) {
            if (typeof inner === "string" && inner.startsWith("0x")) {
              collectCallDeadlines(inner as Hex, found);
            }
          }
        }
      } else if (decoded.args && decoded.args.length === 1) {
        const nested = decoded.args[0];
        if (Array.isArray(nested)) {
          for (const inner of nested) {
            if (typeof inner === "string" && inner.startsWith("0x")) {
              collectCallDeadlines(inner as Hex, found);
            }
          }
        }
      }
      return;
    }
    if (
      decoded.functionName === "exactOutputSingle" ||
      decoded.functionName === "exactInputSingle"
    ) {
      const params = decoded.args?.[0] as { deadline?: unknown } | undefined;
      const ts = validPositiveSeconds(params?.deadline);
      if (ts !== null) found.push(ts);
    }
  } catch {
    // Call does not match a deadline-carrying ABI.
  }
}

/** Extracts the earliest Unix-second deadline encoded inside prepared calls, or
 * null when the batch carries no embedded deadline. */
export function extractCoinCallDeadline(
  calls: readonly Call[],
  explicitDeadline?: number,
): number | null {
  const found: number[] = [];
  const top = validPositiveSeconds(explicitDeadline);
  if (top !== null) found.push(top);
  for (const call of calls) {
    collectCallDeadlines(call.data, found);
  }
  return found.length > 0 ? Math.min(...found) : null;
}

/** Polls confirmLaunch up to `timeoutMs` (default 30 s), retrying indexing lag
 * (`launch_time_missing`), transient outages (`coin_unavailable`,
 * `coin_stopping`, `no_connection`, `try_again`), and transport errors.
 * Distinguishes a clean chain answer `{ live: false }` (`not-found`, carrying
 * the chain's own block time when available) from an error/indexing uncertainty
 * (`unconfirmed`). */
export async function pollCoinLaunchConfirmation(input: {
  confirmLaunch(): Promise<Web2CoinConfirmLaunchResult>;
  isStillOpen: () => boolean;
  /** When true (used by explicit "Check again"), return `not-found` immediately
   * on a clean `{ live: false }` answer from the chain instead of polling out
   * the full timeout window. */
  stopOnCleanNotFound?: boolean;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<
  | { status: "live"; coin: LiveCoinSummary }
  | { status: "left" }
  | { status: "not-found"; chainTime?: number }
  | { status: "unconfirmed"; code?: string }
> {
  const sleep = input.sleep ?? defaultSleep;
  const nowMs = input.nowMs ?? (() => Date.now());
  const pollMs = input.pollMs ?? COIN_CONFIRM_POLL_MS;
  const timeoutMs = input.timeoutMs ?? COIN_CONFIRM_TIMEOUT_MS;
  const deadline = nowMs() + timeoutMs;
  let lastCode: string | undefined;
  let lastCleanNotFound = false;
  let lastChainTime: number | undefined;

  while (true) {
    if (!input.isStillOpen()) return { status: "left" };
    try {
      const confirmed = await input.confirmLaunch();
      if (!input.isStillOpen()) return { status: "left" };
      if (confirmed.live && confirmed.coin) {
        return { status: "live", coin: confirmed.coin };
      }
      const chainTime = validPositiveSeconds(confirmed.chainTime) ?? undefined;
      if (input.stopOnCleanNotFound) {
        return {
          status: "not-found",
          ...(chainTime !== undefined ? { chainTime } : {}),
        };
      }
      lastCode = undefined;
      lastCleanNotFound = true;
      lastChainTime = chainTime;
    } catch (error) {
      if (!input.isStillOpen()) return { status: "left" };
      const code = errorCodeOf(error);
      lastCode = code;
      lastCleanNotFound = false;
      if (code && HARD_DEGRADED_CODES.has(code)) {
        return { status: "unconfirmed", code };
      }
    }
    if (nowMs() >= deadline) {
      if (lastCleanNotFound) {
        return {
          status: "not-found",
          ...(lastChainTime !== undefined ? { chainTime: lastChainTime } : {}),
        };
      }
      return {
        status: "unconfirmed",
        ...(lastCode ? { code: lastCode } : {}),
      };
    }
    await sleep(pollMs);
  }
}

/** Coordinates one owner press of Approve on CreateCoinApprovalPage:
 * 1. Acquires a cross-window browser lock for (community, owner) so two windows
 *    cannot both begin launch preparation at once.
 * 2. Refuses to prepare or open the wallet if an unresolved attempt is already
 *    retained for this (community, owner).
 * 3. Compares the prepared launch against the exact wish shown on the page
 *    (name, symbol, picture, dollars, coins, and fee). Any difference stops
 *    before opening the wallet.
 * 4. Persists the pending attempt BEFORE opening the wallet; if writing fails,
 *    refuses to open the wallet.
 * 5. A clear wallet refusal ends the attempt at once; only genuine uncertainty
 *    (lost answer, timeout, service outage, launch_time_missing) stays
 *    `unconfirmed` until the chain answers. */
export async function runCoinLaunchApproval(
  ports: CoinLaunchCoordinatorPorts,
): Promise<CoinLaunchOutcome> {
  if (!ports.isStillOpen()) return { status: "left" };

  const acquire =
    ports.acquireLock ??
    (<T>(fn: () => Promise<T>) =>
      withCoinLaunchLock(
        { communityId: ports.communityId, ownerAddress: ports.ownerAddress },
        fn,
      ));

  const locked = await acquire(async (): Promise<CoinLaunchOutcome> => {
    if (!ports.isStillOpen()) return { status: "left" };

    const poll = (timeoutMs?: number) =>
      pollCoinLaunchConfirmation({
        confirmLaunch: ports.confirmLaunch,
        isStillOpen: ports.isStillOpen,
        ...(ports.sleep ? { sleep: ports.sleep } : {}),
        ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
        ...(ports.confirmPollMs !== undefined
          ? { pollMs: ports.confirmPollMs }
          : {}),
        ...(timeoutMs !== undefined
          ? { timeoutMs }
          : ports.confirmTimeoutMs !== undefined
            ? { timeoutMs: ports.confirmTimeoutMs }
            : {}),
      });

    const lostTimeout = Math.min(
      ports.confirmTimeoutMs ?? COIN_CONFIRM_TIMEOUT_MS,
      ports.lostAnswerTimeoutMs ?? COIN_LOST_ANSWER_TIMEOUT_MS,
    );

    // 1. Re-check retained unresolved attempt INSIDE the cross-window lock.
    const pendingAttempt =
      ports.readPendingAttempt?.() ?? ports.existingPendingAttempt ?? null;
    if (pendingAttempt) {
      const polled = await poll(lostTimeout);
      if (polled.status === "live") {
        ports.onAttemptSettled?.();
        return polled;
      }
      if (polled.status === "left") return { status: "left" };
      return {
        status: "unconfirmed",
        attempt: pendingAttempt.attempt,
        ...(polled.status === "unconfirmed" && polled.code
          ? { code: polled.code }
          : {}),
      };
    }

    // 2. Check if an earlier attempt in SQLite already launched on chain before
    // asking again (zero RPC calls when no attempt exists on disk).
    try {
      const existing = await ports.confirmLaunch();
      if (!ports.isStillOpen()) return { status: "left" };
      if (existing.live && existing.coin) {
        ports.onAttemptSettled?.();
        return { status: "live", coin: existing.coin };
      }
    } catch (error) {
      if (!ports.isStillOpen()) return { status: "left" };
      const code = errorCodeOf(error);
      if (code === "launch_time_missing") {
        const polled = await poll();
        if (polled.status === "live") {
          ports.onAttemptSettled?.();
          return polled;
        }
        if (polled.status === "left") return { status: "left" };
        return {
          status: "unconfirmed",
          ...(polled.status === "unconfirmed" && polled.code
            ? { code: polled.code }
            : {}),
        };
      }
      if (!ports.wallet.ready) {
        return { status: "not-ready" };
      }
      return { status: "unavailable", ...(code ? { code } : {}) };
    }

    if (!ports.wallet.ready) {
      return { status: "not-ready" };
    }

    if (
      ports.shownCoins === null ||
      !Number.isFinite(ports.shownCoins) ||
      ports.shownCoins <= 0 ||
      !isKnownCoinFee(ports.shownFee)
    ) {
      return { status: "terms-unknown" };
    }

    let prepared: Web2CoinPrepareLaunchResult;
    try {
      prepared = await ports.prepareLaunch(ports.wish);
    } catch (error) {
      if (!ports.isStillOpen()) return { status: "left" };
      const code = errorCodeOf(error);
      if (code === "coin_already_live" || code === "launch_time_missing") {
        const polled = await poll();
        if (polled.status === "live") {
          ports.onAttemptSettled?.();
          return polled;
        }
        if (polled.status === "left") return { status: "left" };
        return {
          status: "unconfirmed",
          ...(polled.status === "unconfirmed" && polled.code
            ? { code: polled.code }
            : {}),
        };
      }
      if (code === "not_enough") return { status: "not-enough" };
      if (code === "coin_draft_mismatch") {
        return { status: "terms-unknown", code };
      }
      if (
        code === "coin_unavailable" ||
        code === "coin_stopping" ||
        (code !== undefined && HARD_DEGRADED_CODES.has(code))
      ) {
        return { status: "unavailable", code };
      }
      return { status: "failed", ...(code ? { code } : {}) };
    }

    if (!ports.isStillOpen()) return { status: "left" };

    if (
      !Number.isFinite(prepared.coins) ||
      prepared.coins <= 0 ||
      !isKnownCoinFee(prepared.fee)
    ) {
      return { status: "terms-unknown" };
    }

    // 3. Compare EVERY field of the prepared launch against the shown wish
    // (name, symbol, stored picture hash, dollars, coins, and exact fee unit).
    const decodedWish = decodeStartWishFromCalls(prepared);
    if (!decodedWish || typeof prepared.picture !== "string") {
      return { status: "terms-unknown", code: "coin_draft_mismatch" };
    }
    const wantName = ports.wish.name.trim();
    const wantSymbol = ports.wish.symbol.trim().toUpperCase();
    const pictureDiffers = prepared.picture !== ports.wish.picture;
    if (
      decodedWish.name !== wantName ||
      decodedWish.symbol !== wantSymbol ||
      pictureDiffers ||
      Math.abs(prepared.dollars - ports.wish.dollars) > 1e-6
    ) {
      return {
        status: "draft-mismatch",
        name: decodedWish.name,
        symbol: decodedWish.symbol,
        dollars: prepared.dollars,
        coins: prepared.coins,
        fee: prepared.fee,
      };
    }

    if (
      hasLaunchPriceChanged({
        shownCoins: ports.shownCoins,
        preparedCoins: prepared.coins,
        shownFee: ports.shownFee,
        preparedFee: prepared.fee,
        shownName: wantName,
        preparedName: decodedWish.name,
        shownSymbol: wantSymbol,
        preparedSymbol: decodedWish.symbol,
        shownPicture: ports.wish.picture,
        preparedPicture: prepared.picture,
        shownDollars: ports.wish.dollars,
        preparedDollars: prepared.dollars,
        ...(ports.locale ? { locale: ports.locale } : {}),
      })
    ) {
      return {
        status: "price-changed",
        coins: prepared.coins,
        fee: prepared.fee,
      };
    }

    // 4. Write the pending attempt BEFORE opening the wallet; if writing fails,
    // abort before any wallet handoff so no payment can occur untracked.
    const preparedChainTime = validPositiveSeconds(prepared.chainTime);
    const callDeadline = extractCoinCallDeadline(
      prepared.calls,
      prepared.deadline,
    );
    const pendingRecord: PendingCoinAttempt = {
      attempt: prepared.attempt,
      communityId: ports.communityId,
      ownerAddress: ports.ownerAddress,
      dollars: prepared.dollars,
      coins: prepared.coins,
      symbol: wantSymbol,
      ...(preparedChainTime !== null ? { preparedChainTime } : {}),
      ...(callDeadline !== null ? { callDeadline } : {}),
    };
    if (ports.onAttemptPrepared && !ports.onAttemptPrepared(pendingRecord)) {
      return { status: "unavailable", code: "storage_unavailable" };
    }

    const stillSameAttempt = () => {
      const current = ports.readPendingAttempt?.();
      return (
        !current ||
        current.attempt.toLowerCase() === prepared.attempt.toLowerCase()
      );
    };

    const settleClearRefusal = async (
      allowPollWhileOpen: boolean,
    ): Promise<
      | { status: "live"; coin: LiveCoinSummary }
      | { status: "unconfirmed"; attempt: Hex; code?: string }
      | { status: "not-approved" }
    > => {
      // A clear refusal in the wallet ends the attempt at once (even if the
      // page was already left or the browser lock already timed out). Only a
      // live coin or `launch_time_missing` (CoinStarter.started already on
      // chain) overrides it.
      try {
        const afterCancel = await ports.confirmLaunch();
        if (afterCancel.live && afterCancel.coin) {
          if (stillSameAttempt()) ports.onAttemptSettled?.();
          return { status: "live", coin: afterCancel.coin };
        }
      } catch (error) {
        if (errorCodeOf(error) === "launch_time_missing") {
          if (!allowPollWhileOpen || !ports.isStillOpen()) {
            return {
              status: "unconfirmed",
              attempt: prepared.attempt,
              code: "launch_time_missing",
            };
          }
          const polled = await poll();
          if (polled.status === "live") {
            if (stillSameAttempt()) ports.onAttemptSettled?.();
            return polled;
          }
          if (polled.status === "left") {
            return {
              status: "unconfirmed",
              attempt: prepared.attempt,
              code: "launch_time_missing",
            };
          }
          return {
            status: "unconfirmed",
            attempt: prepared.attempt,
            ...(polled.status === "unconfirmed" && polled.code
              ? { code: polled.code }
              : { code: "launch_time_missing" }),
          };
        }
      }
      if (stillSameAttempt()) ports.onAttemptSettled?.();
      return { status: "not-approved" };
    };

    const walletPromise: Promise<CoinLaunchApprovalResult> = Promise.resolve()
      .then(() =>
        ports.wallet.approveLaunch({
          network: prepared.network,
          chainId: prepared.chainId,
          ownerAddress: ports.ownerAddress,
          starter: prepared.starter,
          attempt: prepared.attempt,
          dollars: prepared.dollars,
          coins: prepared.coins,
          fee: prepared.fee,
          calls: prepared.calls,
          isStillOpen: ports.isStillOpen,
        }),
      )
      .catch((error): CoinLaunchApprovalResult => {
        const code = errorCodeOf(error);
        return { status: "failed", ...(code ? { code } : {}) };
      });

    // Bound how long a silent wallet can hold the shared browser lock (2 min).
    // If the wallet times out, the lock is given back while the attempt stays
    // retained as "being checked", and a late clear refusal is still settled.
    const walletTimeoutMs = Math.max(
      1,
      ports.walletTimeoutMs ?? COIN_WALLET_WAIT_TIMEOUT_MS,
    );
    let walletTimer: ReturnType<typeof setTimeout> | undefined;
    const raced = await Promise.race([
      walletPromise.then((approval) => ({ timedOut: false as const, approval })),
      new Promise<{ timedOut: true }>((resolve) => {
        walletTimer = setTimeout(
          () => resolve({ timedOut: true }),
          walletTimeoutMs,
        );
        walletTimer.unref?.();
      }),
    ]);
    if (walletTimer !== undefined) {
      clearTimeout(walletTimer);
      walletTimer = undefined;
    }

    if (raced.timedOut) {
      void walletPromise.then((lateApproval) => {
        if (lateApproval.status === "cancelled") {
          return settleClearRefusal(false);
        }
        if (
          lateApproval.status === "not-ready" ||
          lateApproval.status === "price-changed"
        ) {
          if (stillSameAttempt()) ports.onAttemptSettled?.();
        }
        return undefined;
      });
      if (!ports.isStillOpen()) return { status: "left" };
      return {
        status: "unconfirmed",
        attempt: prepared.attempt,
        code: "wallet_timeout",
      };
    }

    const approval = raced.approval;

    // Process definitive non-payment outcomes BEFORE checking isStillOpen() so
    // a clear refusal is kept even when the owner already left the page.
    if (approval.status === "not-ready") {
      if (stillSameAttempt()) ports.onAttemptSettled?.();
      return ports.isStillOpen() ? { status: "not-ready" } : { status: "left" };
    }

    if (approval.status === "price-changed") {
      if (stillSameAttempt()) ports.onAttemptSettled?.();
      if (!ports.isStillOpen()) return { status: "left" };
      return {
        status: "price-changed",
        coins: prepared.coins,
        fee: prepared.fee,
      };
    }

    if (approval.status === "cancelled") {
      const settledRefusal = await settleClearRefusal(true);
      if (!ports.isStillOpen()) return { status: "left" };
      return settledRefusal;
    }

    if (!ports.isStillOpen()) return { status: "left" };

    if (approval.status === "failed") {
      // Lost answer / uncertain handoff: poll briefly for fast inclusion, then
      // retain the pending attempt and stay in unconfirmed (never failed).
      const polled = await poll(lostTimeout);
      if (polled.status === "live") {
        if (stillSameAttempt()) ports.onAttemptSettled?.();
        return polled;
      }
      if (polled.status === "left") return { status: "left" };
      return {
        status: "unconfirmed",
        attempt: prepared.attempt,
        ...(polled.status === "unconfirmed" && polled.code
          ? { code: polled.code }
          : approval.code
            ? { code: approval.code }
            : {}),
      };
    }

    // Approved: poll confirmLaunch up to 30 s for Started event indexing.
    const polled = await poll();
    if (polled.status === "live") {
      if (stillSameAttempt()) ports.onAttemptSettled?.();
      return polled;
    }
    if (polled.status === "left") return { status: "left" };
    return {
      status: "unconfirmed",
      attempt: prepared.attempt,
      ...(polled.status === "unconfirmed" && polled.code
        ? { code: polled.code }
        : {}),
    };
  });

  if (!locked.acquired) {
    if (locked.reason === "no-browser-lock") {
      return { status: "browser-unsupported" };
    }
    return { status: "unconfirmed", code: "launch_in_progress" };
  }
  return locked.value;
}
