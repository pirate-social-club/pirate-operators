import type { Address } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import { DAY as COIN_DAY_SECONDS } from "../../packages/community-coin/days.ts";
import {
  CoinCodedError,
  CoinDeliveryAbortError,
  type CoinProgramPort,
} from "./community-coin-port.ts";
import {
  readDeliveryHoldOnDisk,
  type CoinDeliveryHoldReason,
  type CoinDeliverySummary,
  type CoinStorageHandle,
} from "./community-coin-storage.ts";

export const COIN_WEEK_SECONDS = 7 * COIN_DAY_SECONDS;

export type DeliveryBlockReason =
  | "coin_stopping"
  | "coin_delivery_paused"
  | "coin_delivery_held";

export function nextDeliveryDueAt(
  last: CoinDeliverySummary | null,
  now?: number,
): number {
  if (!last) return 0;
  if (now !== undefined && last.at > now) return 0;
  const interval =
    last.waitingCount > 0 || last.failedCount > 0
      ? COIN_DAY_SECONDS
      : COIN_WEEK_SECONDS;
  return last.at + interval;
}

export interface CoinDeliveryControllerInputs {
  configurationRoot?: string;
  maintenanceRoot?: string;
  clock: () => number;
  isClosed: () => boolean;
  shutdownSignal?: AbortSignal;
  assertHeld?: () => Promise<void> | void;
}

/** Coordinates outgoing reward deliveries and background sweeps. Rechecks
 * shutdown, lease, local pause, and upgrade hold before every signature and
 * submission; stops a running sweep promptly after any single in-flight payment
 * and never records an interrupted sweep as done. */
export function createCoinDeliveryController(
  input: CoinDeliveryControllerInputs,
) {
  let activeSweep: Promise<void> | null = null;

  async function holdReason(): Promise<CoinDeliveryHoldReason | null> {
    return readDeliveryHoldOnDisk(
      input.configurationRoot,
      input.maintenanceRoot,
    );
  }

  async function blockReason(
    storage: CoinStorageHandle,
  ): Promise<DeliveryBlockReason | null> {
    if (input.isClosed()) return "coin_stopping";
    const meta = storage.readMeta();
    if (meta.deliveryPaused) return "coin_delivery_paused";
    if ((await holdReason()) !== null) {
      return "coin_delivery_held";
    }
    return null;
  }

  /** Re-evaluated before every signature, submission, and sweep step. */
  async function assertDeliveryAllowed(
    storage: CoinStorageHandle,
  ): Promise<void> {
    if (input.isClosed()) {
      throw new CoinDeliveryAbortError("coin_stopping", 503);
    }
    if (input.assertHeld) {
      try {
        await input.assertHeld();
      } catch (error) {
        if (error instanceof CoinDeliveryAbortError) throw error;
        const code =
          error instanceof CommunityError
            ? error.code
            : "coin_unavailable";
        throw new CoinDeliveryAbortError(code, 503);
      }
    }
    if (input.isClosed()) {
      throw new CoinDeliveryAbortError("coin_stopping", 503);
    }
    const reason = await blockReason(storage);
    if (reason) throw new CoinDeliveryAbortError(reason, 503);
    if (input.isClosed()) {
      throw new CoinDeliveryAbortError("coin_stopping", 503);
    }
  }

  async function bringOnChain(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    member: string,
    wallet: Address,
    minCoins: number,
    onBalance?: (coins: number) => void,
  ): Promise<number> {
    // Pause, upgrade holds, and daily ceilings stop deliveries only. Look at
    // the member's on-chain wallet first: if it already holds enough, no
    // delivery and no wait.
    const already = await program.onChainCoinBalance(wallet);
    onBalance?.(already);
    if (already >= minCoins) return already;
    await assertDeliveryAllowed(storage);
    const total = await program.memberBalance(member, wallet);
    if (total < minCoins) throw new CommunityError("not_enough", 409);
    await program.deliver(member);
    let after = await program.onChainCoinBalance(wallet);
    onBalance?.(after);
    for (let i = 0; i < 4 && after < minCoins; i++) {
      if (input.isClosed()) break;
      const aborted = await new Promise<boolean>((resolve) => {
        if (input.shutdownSignal?.aborted) {
          resolve(true);
          return;
        }
        const timer = setTimeout(() => {
          input.shutdownSignal?.removeEventListener("abort", onAbort);
          resolve(false);
        }, 250);
        const onAbort = () => {
          clearTimeout(timer);
          resolve(true);
        };
        input.shutdownSignal?.addEventListener("abort", onAbort, { once: true });
      });
      if (aborted || input.isClosed()) break;
      after = await program.onChainCoinBalance(wallet);
      onBalance?.(after);
    }
    if (after < minCoins) {
      const chainView = await program
        .memberChainView(member, wallet)
        .catch(() => null);
      const paused =
        storage.readMeta().deliveryPaused ||
        Boolean(chainView?.onChainPaused) ||
        (await blockReason(storage)) !== null;
      const reason: "daily_cap" | "empty" | "paused" | undefined = paused
        ? "paused"
        : chainView?.ready && chainView.ready.coins < minCoins
          ? chainView.ready.moreTomorrow
            ? "daily_cap"
            : "empty"
          : undefined;
      const ready = chainView?.ready
        ? {
            coins: paused
              ? Math.min(chainView.ready.coins, chainView.onChainCoins)
              : chainView.ready.coins,
            moreTomorrow: reason === "daily_cap",
            ...(reason ? { reason } : {}),
          }
        : null;
      throw new CoinCodedError("rest_later", 409, {
        onChainCoins: after,
        ...(reason ? { reason } : {}),
        ready,
      });
    }
    return after;
  }

  function startSweepIfEligible(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    manual: boolean,
  ): {
    started: boolean;
    running: boolean;
    lastDelivery: CoinDeliverySummary | null;
    nextDueAt: number;
  } {
    const meta = storage.readMeta();
    const lastDelivery = meta.lastDeliveryResult;
    const now = input.clock();
    const nextDueAt = nextDeliveryDueAt(lastDelivery, now);
    if (activeSweep) {
      return { started: false, running: true, lastDelivery, nextDueAt };
    }
    const coin = program.coin();
    if (coin?.state !== "live") {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    if (!manual && now < nextDueAt) {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    activeSweep = (async () => {
      try {
        await assertDeliveryAllowed(storage);
        if (!manual) {
          // Evaluate chain time inside the background run so /v1/delivery/run
          // always answers immediately without blocking on RPC.
          const chainNow = await program.chainTime();
          const currentLast = storage.readMeta().lastDeliveryResult;
          const chainDueAt = nextDeliveryDueAt(currentLast, chainNow);
          if (chainNow < chainDueAt) return;
        }
        await assertDeliveryAllowed(storage);
        const result = await program.deliverAll();
        await assertDeliveryAllowed(storage);
        const completedAt = await program.chainTime();
        await assertDeliveryAllowed(storage);
        storage.recordDelivery({
          at: completedAt,
          waitingCount: result.waiting.length,
          failedCount: result.failed.length,
        });
      } catch {
        // Interrupted or failed sweeps never record as done; the next tick
        // retries and any in-flight open payment is settled on next start.
      }
    })().finally(() => {
      activeSweep = null;
    });
    return { started: true, running: true, lastDelivery, nextDueAt };
  }

  return {
    holdReason,
    blockReason,
    assertDeliveryAllowed,
    bringOnChain,
    startSweepIfEligible,
    isRunning: () => activeSweep !== null,
    waitForIdle: async () => {
      await activeSweep?.catch(() => {});
    },
  };
}
