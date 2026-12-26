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
  COIN_LOST_ANSWER_TIMEOUT_MS,
  hasLaunchPriceChanged,
  isKnownCoinFee,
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
  | { status: "price-changed"; coins: number; fee: number }
  | { status: "unconfirmed"; attempt?: Hex; code?: string }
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
  lostAnswerTimeoutMs?: number;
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

/** Polls confirmLaunch up to `timeoutMs` (default 30 s), retrying indexing lag
 * (`launch_time_missing`), transient outages (`coin_unavailable`,
 * `coin_stopping`, `no_connection`, `try_again`), and transport errors
 * (`Web2TransportError` / network failures without a code). Never classifies
 * an unresolved check as definitively failed or unpaid. */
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
      if (!input.isStillOpen()) return { status: "left" };
      const code = errorCodeOf(error);
      lastCode = code;
      if (code && HARD_DEGRADED_CODES.has(code)) {
        return { status: "unconfirmed", code };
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
 * 1. If an unresolved attempt is already retained for this (community, owner),
 *    checks the chain and refuses to prepare or approve a second launch.
 * 2. Checks the chain for any earlier saved attempt before asking again.
 * 3. Refuses without creating an unpayable attempt when the wallet handoff is
 *    not ready (installed site default) or when estimate/fee is unknown.
 * 4. Persists the launch attempt via prepareLaunch BEFORE opening the wallet.
 * 5. Stops if the page was left or if the simulated coins or fee changed,
 *    requiring another press for the updated terms.
 * 6. Once the wallet handoff starts, any unresolved outcome (lost answer,
 *    timeout, coin_unavailable, coin_stopping, transport error, or
 *    launch_time_missing) returns `unconfirmed` and keeps the pending attempt
 *    until the chain answers—never reporting failure or inviting a second
 *    approval. */
export async function runCoinLaunchApproval(
  ports: CoinLaunchCoordinatorPorts,
): Promise<CoinLaunchOutcome> {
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

  // 1. Existing unresolved attempt for this (community, owner) — never prepare
  // or invite another approval until the chain answers.
  if (ports.existingPendingAttempt) {
    const polled = await poll(lostTimeout);
    if (polled.status === "live") {
      ports.onAttemptSettled?.();
      return polled;
    }
    if (polled.status === "left") return { status: "left" };
    return {
      status: "unconfirmed",
      attempt: ports.existingPendingAttempt.attempt,
      ...(polled.code ? { code: polled.code } : {}),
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
        ...(polled.code ? { code: polled.code } : {}),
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
        ...(polled.code ? { code: polled.code } : {}),
      };
    }
    if (code === "not_enough") return { status: "not-enough" };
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
    communityId: ports.communityId,
    ownerAddress: ports.ownerAddress,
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
    // Check chain before concluding nothing went through; any uncertain answer
    // or launch_time_missing keeps the pending attempt and enters unconfirmed.
    try {
      const afterCancel = await ports.confirmLaunch();
      if (!ports.isStillOpen()) return { status: "left" };
      if (afterCancel.live && afterCancel.coin) {
        ports.onAttemptSettled?.();
        return { status: "live", coin: afterCancel.coin };
      }
      ports.onAttemptSettled?.();
      return { status: "not-approved" };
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
          attempt: prepared.attempt,
          ...(polled.code ? { code: polled.code } : {}),
        };
      }
      return {
        status: "unconfirmed",
        attempt: prepared.attempt,
        ...(code ? { code } : {}),
      };
    }
  }

  if (approval.status === "failed") {
    // Lost answer or uncertain handoff: poll briefly so a tx included right
    // after a dropped popup resolves directly; if still unknown, keep the
    // pending attempt and enter the read-only unconfirmed state (never failed).
    const polled = await poll(lostTimeout);
    if (polled.status === "live") {
      ports.onAttemptSettled?.();
      return polled;
    }
    if (polled.status === "left") return { status: "left" };
    return {
      status: "unconfirmed",
      attempt: prepared.attempt,
      ...(polled.code
        ? { code: polled.code }
        : approval.code
          ? { code: approval.code }
          : {}),
    };
  }

  // Approved: poll confirmLaunch up to 30 s for Started event indexing.
  const polled = await poll();
  if (polled.status === "live") {
    ports.onAttemptSettled?.();
    return polled;
  }
  if (polled.status === "left") return { status: "left" };
  return {
    status: "unconfirmed",
    attempt: prepared.attempt,
    ...(polled.code ? { code: polled.code } : {}),
  };
}
