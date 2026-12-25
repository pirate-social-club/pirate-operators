import type { Address } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import { DAY as COIN_DAY_SECONDS } from "../../packages/community-coin/days.ts";
import {
  CoinCodedError,
  CoinDeliveryAbortError,
  type CoinProgramPort,
} from "./community-coin-port.ts";
import {
  isUpgradeHeldOnDisk,
  type CoinDeliverySummary,
  type CoinStorageHandle,
} from "./community-coin-storage.ts";

export const COIN_WEEK_SECONDS = 7 * COIN_DAY_SECONDS;

export type DeliveryBlockReason =
  | "coin_stopping"
  | "coin_delivery_paused"
  | "coin_delivery_held";

export function nextDeliveryDueAt(last: CoinDeliverySummary | null): number {
  if (!last) return 0;
  const interval =
    last.waitingCount > 0 || last.failedCount > 0
      ? COIN_DAY_SECONDS
      : COIN_WEEK_SECONDS;
  return last.at + interval;
}

export interface CoinDeliveryControllerInputs {
  configurationRoot?: string;
  clock: () => number;
  isClosed: () => boolean;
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

  async function blockReason(
    storage: CoinStorageHandle,
  ): Promise<DeliveryBlockReason | null> {
    if (input.isClosed()) return "coin_stopping";
    const meta = storage.readMeta();
    if (meta.deliveryPaused) return "coin_delivery_paused";
    if (await isUpgradeHeldOnDisk(input.configurationRoot)) {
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
    const reason = await blockReason(storage);
    if (reason) throw new CoinDeliveryAbortError(reason, 503);
  }

  async function bringOnChain(
    storage: CoinStorageHandle,
    program: CoinProgramPort,
    member: string,
    wallet: Address,
    minCoins: number,
  ): Promise<number> {
    // Pause, upgrade holds, and daily ceilings stop deliveries only. Look at
    // the member's on-chain wallet first: if it already holds enough, no
    // delivery and no wait.
    const already = await program.onChainCoinBalance(wallet);
    if (already >= minCoins) return already;
    await assertDeliveryAllowed(storage);
    const total = await program.memberBalance(member, wallet);
    if (total < minCoins) throw new CommunityError("not_enough", 409);
    await program.deliver(member);
    let after = await program.onChainCoinBalance(wallet);
    for (let i = 0; i < 4 && after < minCoins; i++) {
      if (input.isClosed()) break;
      await new Promise((ok) => setTimeout(ok, 250));
      after = await program.onChainCoinBalance(wallet);
    }
    if (after < minCoins) {
      const chainView = await program
        .memberChainView(member, wallet)
        .catch(() => null);
      throw new CoinCodedError("rest_later", 409, {
        onChainCoins: after,
        ready: chainView?.ready ?? null,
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
    const nextDueAt = nextDeliveryDueAt(lastDelivery);
    if (activeSweep) {
      return { started: false, running: true, lastDelivery, nextDueAt };
    }
    const coin = program.coin();
    if (coin?.state !== "live") {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    if (!manual && input.clock() < nextDueAt) {
      return { started: false, running: false, lastDelivery, nextDueAt };
    }
    activeSweep = (async () => {
      try {
        await assertDeliveryAllowed(storage);
        const result = await program.deliverAll();
        await assertDeliveryAllowed(storage);
        storage.recordDelivery({
          at: input.clock(),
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
