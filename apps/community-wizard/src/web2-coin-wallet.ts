// Narrow handoff boundary where MOSS will open for community coin setup once
// part 0 settles the real wallet flow. On an installed site today this stays
// unavailable so nothing can be paid and no MOSS window opens. Tests supply a
// double implementing CoinLaunchWallet.
import type { Address, Hex } from "viem";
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
  hasLaunchPriceChanged,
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
  | { status: "price-changed"; coins: number; fee: number }
  | { status: "left" }
  | { status: "unavailable"; code?: string }
  | { status: "failed"; code?: string };

export interface CoinLaunchCoordinatorPorts {
  wallet: CoinLaunchWallet;
  ownerAddress: Address;
  wish: Setup;
  communityId?: Hex;
  shownCoins: number | null;
  shownFee: number | null;
  locale?: CoinLocale;
  /** True while this exact approval page is still mounted and active. */
  isStillOpen: () => boolean;
  prepareLaunch(wish: Setup): Promise<Web2CoinPrepareLaunchResult>;
  confirmLaunch(): Promise<Web2CoinConfirmLaunchResult>;
  onAttemptPrepared?(attempt: PendingCoinAttempt): void;
  onAttemptSettled?(): void;
  sleep?(ms: number): Promise<void>;
  nowMs?(): number;
  confirmPollMs?: number;
  confirmTimeoutMs?: number;
}

function errorCodeOf(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return error instanceof Error ? error.message : undefined;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls confirmLaunch up to `timeoutMs` (default 30 s) so a 3-20 s Started
 * event indexing lag (`launch_time_missing`) settles cleanly into live. */
export async function pollCoinLaunchConfirmation(input: {
  confirmLaunch(): Promise<Web2CoinConfirmLaunchResult>;
  isStillOpen: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
  pollMs?: number;
  timeoutMs?: number;
}): Promise<
  | { status: "live"; coin: LiveCoinSummary }
  | { status: "left" }
  | { status: "unconfirmed"; code?: string }
> {
  const sleep = input.sleep ?? defaultSleep;
  const nowMs = input.nowMs ?? (() => Date.now());
  const pollMs = input.pollMs ?? COIN_CONFIRM_POLL_MS;
  const timeoutMs = input.timeoutMs ?? COIN_CONFIRM_TIMEOUT_MS;
  const deadline = nowMs() + timeoutMs;
  let lastCode: string | undefined;

  while (true) {
    if (!input.isStillOpen()) return { status: "left" };
    try {
      const confirmed = await input.confirmLaunch();
      if (!input.isStillOpen()) return { status: "left" };
      if (confirmed.live && confirmed.coin) {
        return { status: "live", coin: confirmed.coin };
      }
      lastCode = undefined;
    } catch (error) {
      const code = errorCodeOf(error);
      lastCode = code;
      if (
        code !== "launch_time_missing" &&
        code !== "no_connection" &&
        code !== "try_again"
      ) {
        return {
          status: "unconfirmed",
          ...(code ? { code } : {}),
        };
      }
    }
    if (nowMs() >= deadline) {
      return {
        status: "unconfirmed",
        ...(lastCode ? { code: lastCode } : {}),
      };
    }
    await sleep(pollMs);
  }
}

/** Coordinates one owner press of Approve on CreateCoinApprovalPage:
 * 1. Looks at the chain first if an earlier attempt may already have launched.
 * 2. Refuses without creating an unpayable attempt when the wallet handoff is
 *    not ready (installed site default).
 * 3. Persists the launch attempt via prepareLaunch BEFORE opening the wallet.
 * 4. Stops if the page was left or if the simulated price/rewards changed,
 *    requiring another press for the updated amount.
 * 5. After handoff (including lost/failed wallet answers), looks at the chain
 *    via confirmLaunch before reporting failure so nothing is ever paid twice. */
export async function runCoinLaunchApproval(
  ports: CoinLaunchCoordinatorPorts,
): Promise<CoinLaunchOutcome> {
  if (!ports.isStillOpen()) return { status: "left" };

  // Check if an earlier saved attempt already launched on chain before asking
  // again (zero RPC calls when no attempt exists on disk).
  try {
    const existing = await ports.confirmLaunch();
    if (!ports.isStillOpen()) return { status: "left" };
    if (existing.live && existing.coin) {
      ports.onAttemptSettled?.();
      return { status: "live", coin: existing.coin };
    }
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "launch_time_missing") {
      const polled = await pollCoinLaunchConfirmation({
        confirmLaunch: ports.confirmLaunch,
        isStillOpen: ports.isStillOpen,
        ...(ports.sleep ? { sleep: ports.sleep } : {}),
        ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
        ...(ports.confirmPollMs !== undefined
          ? { pollMs: ports.confirmPollMs }
          : {}),
        ...(ports.confirmTimeoutMs !== undefined
          ? { timeoutMs: ports.confirmTimeoutMs }
          : {}),
      });
      if (polled.status === "live") {
        ports.onAttemptSettled?.();
        return polled;
      }
      if (polled.status === "left") return { status: "left" };
      return {
        status: "failed",
        ...(polled.code ? { code: polled.code } : {}),
      };
    }
    if (
      code === "coin_unavailable" ||
      code === "coin_mainnet_refused" ||
      code === "coin_key_missing" ||
      code === "coin_key_invalid" ||
      code === "coin_key_mismatch" ||
      code === "coin_db_missing" ||
      code === "coin_db_corrupt"
    ) {
      return { status: "unavailable", code };
    }
    // Transient network error on initial check: still stop cleanly if unready.
  }

  if (!ports.wallet.ready) {
    return { status: "not-ready" };
  }

  let prepared: Web2CoinPrepareLaunchResult;
  try {
    prepared = await ports.prepareLaunch(ports.wish);
  } catch (error) {
    if (!ports.isStillOpen()) return { status: "left" };
    const code = errorCodeOf(error);
    if (code === "coin_already_live" || code === "launch_time_missing") {
      const polled = await pollCoinLaunchConfirmation({
        confirmLaunch: ports.confirmLaunch,
        isStillOpen: ports.isStillOpen,
        ...(ports.sleep ? { sleep: ports.sleep } : {}),
        ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
        ...(ports.confirmPollMs !== undefined
          ? { pollMs: ports.confirmPollMs }
          : {}),
        ...(ports.confirmTimeoutMs !== undefined
          ? { timeoutMs: ports.confirmTimeoutMs }
          : {}),
      });
      if (polled.status === "live") {
        ports.onAttemptSettled?.();
        return polled;
      }
      if (polled.status === "left") return { status: "left" };
      return {
        status: "failed",
        ...(polled.code ? { code: polled.code } : {}),
      };
    }
    if (code === "not_enough") return { status: "not-enough" };
    if (
      code === "coin_unavailable" ||
      code === "coin_mainnet_refused" ||
      code === "coin_key_missing" ||
      code === "coin_key_invalid" ||
      code === "coin_key_mismatch" ||
      code === "coin_db_missing" ||
      code === "coin_db_corrupt"
    ) {
      return { status: "unavailable", code };
    }
    return { status: "failed", ...(code ? { code } : {}) };
  }

  if (!ports.isStillOpen()) return { status: "left" };

  if (
    hasLaunchPriceChanged({
      shownCoins: ports.shownCoins,
      preparedCoins: prepared.coins,
      shownFee: ports.shownFee,
      preparedFee: prepared.fee,
      ...(ports.locale ? { locale: ports.locale } : {}),
    })
  ) {
    return {
      status: "price-changed",
      coins: prepared.coins,
      fee: prepared.fee,
    };
  }

  ports.onAttemptPrepared?.({
    attempt: prepared.attempt,
    ...(ports.communityId ? { communityId: ports.communityId } : {}),
    dollars: prepared.dollars,
    coins: prepared.coins,
    symbol: ports.wish.symbol.trim().toUpperCase(),
  });

  let approval: CoinLaunchApprovalResult;
  try {
    approval = await ports.wallet.approveLaunch({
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
    });
  } catch (error) {
    const code = errorCodeOf(error);
    approval = { status: "failed", ...(code ? { code } : {}) };
  }

  if (!ports.isStillOpen()) return { status: "left" };

  if (approval.status === "not-ready") {
    ports.onAttemptSettled?.();
    return { status: "not-ready" };
  }

  if (approval.status === "price-changed") {
    ports.onAttemptSettled?.();
    return {
      status: "price-changed",
      coins: prepared.coins,
      fee: prepared.fee,
    };
  }

  if (approval.status === "cancelled") {
    // Check chain once before concluding nothing went through.
    try {
      const afterCancel = await ports.confirmLaunch();
      if (!ports.isStillOpen()) return { status: "left" };
      if (afterCancel.live && afterCancel.coin) {
        ports.onAttemptSettled?.();
        return { status: "live", coin: afterCancel.coin };
      }
    } catch (error) {
      if (errorCodeOf(error) === "launch_time_missing") {
        const polled = await pollCoinLaunchConfirmation({
          confirmLaunch: ports.confirmLaunch,
          isStillOpen: ports.isStillOpen,
          ...(ports.sleep ? { sleep: ports.sleep } : {}),
          ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
          ...(ports.confirmPollMs !== undefined
            ? { pollMs: ports.confirmPollMs }
            : {}),
          ...(ports.confirmTimeoutMs !== undefined
            ? { timeoutMs: ports.confirmTimeoutMs }
            : {}),
        });
        if (polled.status === "live") {
          ports.onAttemptSettled?.();
          return polled;
        }
        if (polled.status === "left") return { status: "left" };
      }
    }
    ports.onAttemptSettled?.();
    return { status: "not-approved" };
  }

  if (approval.status === "failed") {
    // Lost answer or uncertain handoff: check chain once immediately; only keep
    // polling up to 30 s if the launch is already on chain awaiting Started
    // event indexing (`launch_time_missing`). Keep the pending attempt marker
    // when unconfirmed so a reload or retry checks the chain before asking again.
    try {
      const afterFailed = await ports.confirmLaunch();
      if (!ports.isStillOpen()) return { status: "left" };
      if (afterFailed.live && afterFailed.coin) {
        ports.onAttemptSettled?.();
        return { status: "live", coin: afterFailed.coin };
      }
      return {
        status: "failed",
        ...(approval.code ? { code: approval.code } : {}),
      };
    } catch (error) {
      if (!ports.isStillOpen()) return { status: "left" };
      const code = errorCodeOf(error);
      if (code === "launch_time_missing") {
        const polled = await pollCoinLaunchConfirmation({
          confirmLaunch: ports.confirmLaunch,
          isStillOpen: ports.isStillOpen,
          ...(ports.sleep ? { sleep: ports.sleep } : {}),
          ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
          ...(ports.confirmPollMs !== undefined
            ? { pollMs: ports.confirmPollMs }
            : {}),
          ...(ports.confirmTimeoutMs !== undefined
            ? { timeoutMs: ports.confirmTimeoutMs }
            : {}),
        });
        if (polled.status === "live") {
          ports.onAttemptSettled?.();
          return polled;
        }
        if (polled.status === "left") return { status: "left" };
        return {
          status: "failed",
          ...(polled.code ? { code: polled.code } : {}),
        };
      }
      return {
        status: "failed",
        ...(approval.code ? { code: approval.code } : code ? { code } : {}),
      };
    }
  }

  // Approved: poll confirmLaunch up to 30 s for Started event indexing.
  const polled = await pollCoinLaunchConfirmation({
    confirmLaunch: ports.confirmLaunch,
    isStillOpen: ports.isStillOpen,
    ...(ports.sleep ? { sleep: ports.sleep } : {}),
    ...(ports.nowMs ? { nowMs: ports.nowMs } : {}),
    ...(ports.confirmPollMs !== undefined
      ? { pollMs: ports.confirmPollMs }
      : {}),
    ...(ports.confirmTimeoutMs !== undefined
      ? { timeoutMs: ports.confirmTimeoutMs }
      : {}),
  });
  if (polled.status === "live") {
    ports.onAttemptSettled?.();
    return polled;
  }
  if (polled.status === "left") return { status: "left" };
  return {
    status: "failed",
    ...(polled.code ? { code: polled.code } : {}),
  };
}
