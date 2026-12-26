import type { Address, Hex } from "viem";
import { CommunityError } from "../../packages/community/common.ts";
import type { Call } from "../../packages/community-coin/chain.ts";
import { LEAST_SWAP as COIN_LEAST_SWAP } from "../../packages/community-coin/coin.ts";
import {
  DAY as COIN_DAY_SECONDS,
  dayOf as coinDayOf,
  EPOCH as COIN_EPOCH_SECONDS,
} from "../../packages/community-coin/days.ts";
import {
  assertCoinNetworkAllowed,
  type CoinNetworkName,
} from "../../packages/community-coin/network.ts";
import {
  COIN_WEEK_SECONDS,
  createCoinDeliveryController,
} from "./community-coin-delivery.ts";
import { createCommunityCoinOwnerPort } from "./community-coin-owner-handlers.ts";
import {
  CoinCodedError,
  CoinDeliveryAbortError,
  degradedCoinOwnerPort,
  type CoinProgramPort,
  type CoinToken,
  type CoinTransferItem,
  type CommunityCoinOwnerPort,
  type LiveCoinSummary,
  type MemberRateLimit,
  type Web2CoinView,
} from "./community-coin-port.ts";
import {
  COIN_MAX_FUTURE_SKEW_SECONDS,
  createCommunityCoinSiteDispatcher,
  resolveLearningTime,
} from "./community-coin-site-handlers.ts";
import {
  createCoinPalmController,
  type CoinPalmController,
} from "./community-coin-palm.ts";
import {
  createCoinSendController,
  type CoinSendController,
} from "./community-coin-send.ts";
import type { RewardVerificationProvider } from "../../packages/rewards/contracts.ts";
import type { VeryEndpoints } from "../../packages/rewards/very-transport.ts";
import type { CoinStorageHandle } from "./community-coin-storage.ts";

export {
  COIN_DAY_SECONDS,
  COIN_EPOCH_SECONDS,
  COIN_LEAST_SWAP,
  COIN_MAX_FUTURE_SKEW_SECONDS,
  COIN_WEEK_SECONDS,
  CoinCodedError,
  CoinDeliveryAbortError,
  coinDayOf,
  degradedCoinOwnerPort,
  resolveLearningTime,
  type CoinProgramPort,
  type CoinToken,
  type CoinTransferItem,
  type CommunityCoinOwnerPort,
  type LiveCoinSummary,
  type Web2CoinView,
};

export const COIN_SHUTDOWN_DEADLINE_MS = 5_000;

export interface CoinProgramOpenHooks {
  /** Checked before every signature and transaction submission. */
  beforeSend: () => Promise<void>;
  /** Aborted as soon as shutdown starts so in-flight waits end promptly. */
  shutdownSignal?: AbortSignal;
}

export interface CommunityCoinServiceInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  configurationRoot?: string;
  maintenanceRoot?: string;
  clock?: () => number;
  /** Host-resolved community owner (`controller` from setup's record). */
  resolveOwner?: () => Promise<Address | null> | Address | null;
  /** Lazily opens existing storage (or returns null when no coin has ever been initialized). */
  getExistingStorage(): Promise<CoinStorageHandle | null>;
  /** Atomically initializes storage + key when the owner first writes state. */
  ensureStorage(): Promise<CoinStorageHandle>;
  /** Creates the domain program adapter bound to an opened storage handle. */
  openProgram(
    storage: CoinStorageHandle,
    hooks: CoinProgramOpenHooks,
  ): CoinProgramPort;
  /** Called once storage is materialized so the host can bind the socket lazily. */
  onStorageReady?: () => Promise<void>;
  /** Optional read-only estimator available even before storage is initialized. */
  estimateWithoutStorage?: (
    dollars: number,
    perDay: number,
    streak: boolean,
  ) => Promise<{ coins: number; days: number }>;
  /** Optional USDm/ETH send preparation when storage has not been created yet. */
  prepareStandaloneSend?: (
    token: "usdm" | "eth",
    to: Address,
    amount: number | string,
  ) => Promise<{ since: string; calls: Call[] }>;
  /** Optional USDm/ETH outcome check when storage has not been created yet. */
  checkStandaloneOutcome?: (input: {
    wallet: Address;
    token: "usdm" | "eth";
    to?: Address;
    amount: number | string;
    since: bigint;
    priorEthWei?: bigint;
  }) => Promise<{ status: "confirmed" | "not_found"; txHash?: Hex }>;
  /** Optional lease guard checked before mutating/signing operations. */
  assertHeld?: () => Promise<void> | void;
  /** Optional OneAtATime contract override (local tests only). */
  oneAtATimeAddress?: Address;
  /** Optional interval for periodic unfinalized send re-checks (defaults to 5 min). */
  sendRecheckIntervalMs?: number;
  /** Optional per-pass row cap for periodic send re-checks. */
  sendRecheckMaxRows?: number;
  /** Optional per-pass time budget (ms) for periodic send re-checks. */
  sendRecheckMaxMs?: number;
  /** Optional ms clock for deterministic periodic recheck budget tests. */
  nowMs?: () => number;
  /** Optional per-member rate limits (defaults match production caps). */
  sendPressRateLimit?: MemberRateLimit;
  sendStatusRateLimit?: MemberRateLimit;
  deliverRateLimit?: MemberRateLimit;
  /** Optional Very configuration for coin palm verification (separate from Rewards). */
  veryAppId?: string;
  veryProvider?: RewardVerificationProvider;
  veryEndpoints?: VeryEndpoints;
  veryFetch?: typeof fetch;
  palmPollPauseMs?: number;
}

/** Host-side community coin service: orchestrates the single writer, waiting
 * queue, lazy storage/program lifecycle, delivery controller, narrow site
 * socket handlers, and in-process paired Wizard owner port. */
export function createCommunityCoinService(input: CommunityCoinServiceInputs) {
  assertCoinNetworkAllowed(input.network, { chainId: input.chainId });
  const clock = input.clock ?? (() => Math.floor(Date.now() / 1000));
  const communityId = input.communityId.toLowerCase() as Hex;

  let openedStorage: CoinStorageHandle | null = null;
  let openedProgram: CoinProgramPort | null = null;
  let storageReady = false;
  let startedCatchUp = false;
  let activeCatchUp: Promise<void> | null = null;
  let closed = false;
  let coinSend: CoinSendController | null = null;
  let coinPalm: CoinPalmController | null = null;
  const shutdownController = new AbortController();

  const beginShutdown = () => {
    closed = true;
    coinSend?.stop();
    coinPalm?.stop();
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(
        new CoinDeliveryAbortError("coin_stopping", 503),
      );
    }
  };

  const delivery = createCoinDeliveryController({
    ...(input.configurationRoot
      ? { configurationRoot: input.configurationRoot }
      : {}),
    ...(input.maintenanceRoot
      ? { maintenanceRoot: input.maintenanceRoot }
      : {}),
    clock,
    isClosed: () => closed,
    shutdownSignal: shutdownController.signal,
    ...(input.assertHeld ? { assertHeld: input.assertHeld } : {}),
  });

  // Internal waiting queue: serializes coin actions and funds polls in order
  // without holding setup's global busy lock or refusing overlapping polls.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => {}).then(async () => {
      if (closed) throw new CommunityError("coin_unavailable", 503);
      if (input.assertHeld) await input.assertHeld();
      return fn();
    });
    queue = next;
    return next;
  };

  function maybeStartCatchUp(program: CoinProgramPort) {
    if (closed) return;
    if (program.coin()?.state !== "live") return;
    coinSend?.startPeriodicRecheck();
    if (startedCatchUp) return;
    startedCatchUp = true;
    // Call catchUp() once at start and let it fail quietly; any later payment
    // or balance read awaits it and retries automatically if it failed.
    activeCatchUp = program
      .catchUp()
      .catch(() => {})
      .finally(() => {
        activeCatchUp = null;
      });
  }

  async function ensureReady(): Promise<void> {
    if (storageReady) return;
    if (input.onStorageReady) {
      await input.onStorageReady();
    }
    storageReady = true;
  }

  async function bindSession(storage: CoinStorageHandle) {
    if (!openedStorage || !openedProgram) {
      openedStorage = storage;
      openedProgram = input.openProgram(storage, {
        beforeSend: () => delivery.assertDeliveryAllowed(storage),
        shutdownSignal: shutdownController.signal,
      });
    }
    await ensureReady();
    maybeStartCatchUp(openedProgram);
    return { storage: openedStorage, program: openedProgram };
  }

  async function existingSession() {
    if (openedStorage && openedProgram) {
      await ensureReady();
      maybeStartCatchUp(openedProgram);
      return { storage: openedStorage, program: openedProgram };
    }
    const storage = await input.getExistingStorage();
    if (!storage) return null;
    return bindSession(storage);
  }

  async function ensureSession() {
    if (openedStorage && openedProgram) {
      await ensureReady();
      maybeStartCatchUp(openedProgram);
      return { storage: openedStorage, program: openedProgram };
    }
    const storage = await input.ensureStorage();
    return bindSession(storage);
  }

  const sendController = createCoinSendController({
    network: input.network,
    chainId: input.chainId,
    communityId,
    clock,
    ...(input.nowMs ? { nowMs: input.nowMs } : {}),
    isClosed: () => closed,
    enqueue,
    existingSession,
    delivery,
    ...(input.oneAtATimeAddress
      ? { oneAtATimeAddress: input.oneAtATimeAddress }
      : {}),
    ...(input.sendRecheckIntervalMs !== undefined
      ? { recheckIntervalMs: input.sendRecheckIntervalMs }
      : {}),
    ...(input.sendRecheckMaxRows !== undefined
      ? { recheckMaxRows: input.sendRecheckMaxRows }
      : {}),
    ...(input.sendRecheckMaxMs !== undefined
      ? { recheckMaxMs: input.sendRecheckMaxMs }
      : {}),
    ...(input.sendPressRateLimit
      ? { pressRateLimit: input.sendPressRateLimit }
      : {}),
    ...(input.sendStatusRateLimit
      ? { statusRateLimit: input.sendStatusRateLimit }
      : {}),
  });
  coinSend = sendController;

  const palmController = createCoinPalmController({
    chainId: input.chainId,
    communityId,
    clock,
    enqueue,
    existingSession,
    ...(input.veryAppId ? { veryAppId: input.veryAppId } : {}),
    ...(input.veryProvider ? { veryProvider: input.veryProvider } : {}),
    ...(input.veryEndpoints ? { veryEndpoints: input.veryEndpoints } : {}),
    ...(input.veryFetch ? { veryFetch: input.veryFetch } : {}),
    ...(input.palmPollPauseMs !== undefined
      ? { pollPauseMs: input.palmPollPauseMs }
      : {}),
  });
  coinPalm = palmController;

  const dispatch = createCommunityCoinSiteDispatcher({
    network: input.network,
    chainId: input.chainId,
    communityId,
    clock,
    ...(input.assertHeld ? { assertHeld: input.assertHeld } : {}),
    enqueue,
    existingSession,
    delivery,
    ...(input.deliverRateLimit
      ? { deliverRateLimit: input.deliverRateLimit }
      : {}),
    coinSend: sendController,
    coinPalm: palmController,
    ...(input.prepareStandaloneSend
      ? { prepareStandaloneSend: input.prepareStandaloneSend }
      : {}),
    ...(input.checkStandaloneOutcome
      ? { checkStandaloneOutcome: input.checkStandaloneOutcome }
      : {}),
  });

  const owner = createCommunityCoinOwnerPort({
    network: input.network,
    chainId: input.chainId,
    clock,
    ...(input.resolveOwner ? { resolveOwner: input.resolveOwner } : {}),
    enqueue,
    existingSession,
    ensureSession,
    delivery,
    ...(input.estimateWithoutStorage
      ? { estimateWithoutStorage: input.estimateWithoutStorage }
      : {}),
  });

  return {
    dispatch,
    owner,
    /** Marks shutdown immediately and aborts outstanding waits so any running
     * sweep ends promptly, leaving an in-flight payment open for next start. */
    beginShutdown,
    /** Opens existing storage (if any) and starts catchUp() once quietly
     * without creating any files, socket, or chain client when absent. */
    async warmup(): Promise<void> {
      if (closed) return;
      await existingSession().catch(() => null);
    },
    async close() {
      beginShutdown();
      // Ends any running sweep, startup catchUp, and queued operations promptly
      // with a hard 5-second ceiling so an unresponsive provider never stalls stop.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, COIN_SHUTDOWN_DEADLINE_MS);
        timer.unref?.();
      });
      try {
        await Promise.race([
          Promise.all([
            delivery.waitForIdle(),
            sendController.waitForIdle(),
            activeCatchUp?.catch(() => {}) ?? Promise.resolve(),
            queue.catch(() => {}),
          ]),
          deadline,
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      try {
        openedProgram?.close();
      } catch {
        // Ignore close errors if already closed.
      }
      try {
        openedStorage?.close();
      } catch {
        // Ignore close errors if already closed.
      }
      openedProgram = null;
      openedStorage = null;
    },
  };
}
