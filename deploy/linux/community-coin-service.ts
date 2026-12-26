import { isAddress, zeroAddress, type Address, type Hex } from "viem";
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
import {
  createCommunityCoinOwnerPort,
  type CoinReturnLaunchSnapshot,
} from "./community-coin-owner-handlers.ts";
import {
  CoinCodedError,
  CoinDeliveryAbortError,
  degradedCoinOwnerPort,
  type CoinDeliveryHoldReason,
  type CoinProgramPort,
  type CoinReturnedLaunchFound,
  type CoinToken,
  type CoinTransferItem,
  type CommunityCoinOwnerPort,
  type LiveCoinSummary,
  type Web2CoinView,
} from "./community-coin-port.ts";
import type { CoinReturnedLaunchProbe } from "./community-coin-program-adapter.ts";
import {
  COIN_MAX_FUTURE_SKEW_SECONDS,
  createCommunityCoinSiteDispatcher,
  resolveLearningTime,
} from "./community-coin-site-handlers.ts";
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
  type CoinDeliveryHoldReason,
  type CoinProgramPort,
  type CoinReturnedLaunchFound,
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
  /** True only when the site was returned from a backup copy. */
  returned?: boolean;
}

export interface CommunityCoinServiceInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  configurationRoot?: string;
  maintenanceRoot?: string;
  clock?: () => number;
  /** True when the installation returned from a backup copy. */
  isReturned?: () => Promise<boolean> | boolean;
  /** On a returned site with no local live coin, checks the chain for an
   * existing launch without writing anything to disk. */
  checkReturnedLaunch?: (
    owner: Address,
    shutdownSignal?: AbortSignal,
  ) => Promise<CoinReturnedLaunchProbe | null>;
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
  let activeReturnCheck: Promise<void> | null = null;
  let returnLaunchState: CoinReturnLaunchSnapshot = { kind: "unchecked" };
  let closed = false;
  const shutdownController = new AbortController();

  async function isSiteReturned(): Promise<boolean> {
    return Boolean(input.isReturned ? await input.isReturned() : false);
  }

  const beginShutdown = () => {
    closed = true;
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
    if (startedCatchUp || closed) return;
    if (program.coin()?.state !== "live") return;
    startedCatchUp = true;
    // Call catchUp() once at start and let it fail quietly; any later payment
    // or balance read awaits it and retries automatically if it failed.
    activeCatchUp = program
      .catchUp()
      .catch((error) => {
        if (error instanceof Error && error.message === "paid_more_than_earned") {
          process.stderr.write(
            JSON.stringify({
              event: "community-coin-overpaid",
              error: "paid_more_than_earned",
            }) + "\n",
          );
        }
      })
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
      const returned = await isSiteReturned();
      openedStorage = storage;
      openedProgram = input.openProgram(storage, {
        beforeSend: () => delivery.assertDeliveryAllowed(storage),
        shutdownSignal: shutdownController.signal,
        ...(returned ? { returned: true } : {}),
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

  /** Checks the chain on a returned site whenever no live coin is stored
   * locally (including a pre-launch copy with a draft or key). Never creates
   * any directory or file on disk. If local storage exists and its signer key
   * matches the on-chain Rewards signer, adopts the live coin cleanly instead
   * of declaring the key missing. */
  async function inspectReturnedLaunch(
    force = false,
  ): Promise<CoinReturnLaunchSnapshot> {
    if (!(await isSiteReturned())) {
      return { kind: "confirmed-absent" };
    }
    const session = await existingSession();
    if (session?.program.coin()?.state === "live") {
      returnLaunchState = { kind: "confirmed-absent" };
      return returnLaunchState;
    }
    if (
      !force &&
      (returnLaunchState.kind === "confirmed-absent" ||
        returnLaunchState.kind === "key-missing")
    ) {
      return returnLaunchState;
    }
    if (!input.checkReturnedLaunch) {
      returnLaunchState = { kind: "chain-error" };
      return returnLaunchState;
    }
    const resolvedOwner = input.resolveOwner ? await input.resolveOwner() : null;
    if (
      !resolvedOwner ||
      !isAddress(resolvedOwner) ||
      resolvedOwner.toLowerCase() === zeroAddress
    ) {
      returnLaunchState = { kind: "chain-error" };
      return returnLaunchState;
    }
    const ownerAddr = resolvedOwner.toLowerCase() as Address;
    let probe: CoinReturnedLaunchProbe | null;
    try {
      probe = await input.checkReturnedLaunch(
        ownerAddr,
        shutdownController.signal,
      );
    } catch {
      returnLaunchState = { kind: "chain-error" };
      return returnLaunchState;
    }
    if (!probe) {
      returnLaunchState = { kind: "confirmed-absent" };
      return returnLaunchState;
    }
    if (
      session &&
      probe.onChainSigner.toLowerCase() ===
        session.storage.signerAddress.toLowerCase()
    ) {
      try {
        const adopted = await session.program.adoptReturned(ownerAddr, {
          name: probe.found.name,
          symbol: probe.found.symbol,
          picture: "",
          dollars: 1,
          perDay: 1000,
          streak: true,
        });
        if (adopted && session.program.coin()?.state === "live") {
          maybeStartCatchUp(session.program);
          returnLaunchState = { kind: "confirmed-absent" };
          return returnLaunchState;
        }
      } catch {
        returnLaunchState = { kind: "chain-error" };
        return returnLaunchState;
      }
    }
    returnLaunchState = { kind: "key-missing", found: probe.found };
    return returnLaunchState;
  }

  async function assertReturnCreationAllowed(): Promise<void> {
    if (!(await isSiteReturned())) return;
    const state = await inspectReturnedLaunch(false);
    if (state.kind === "key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 409);
    }
    if (state.kind !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
  }

  async function assertReturnNotLiveSafe(): Promise<void> {
    if (!(await isSiteReturned())) return;
    const state = await inspectReturnedLaunch(false);
    if (state.kind === "key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 503);
    }
    if (state.kind !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
  }

  async function ensureSession() {
    if (openedStorage && openedProgram) {
      if (openedProgram.coin()?.state !== "live") {
        await assertReturnCreationAllowed();
      }
      await ensureReady();
      maybeStartCatchUp(openedProgram);
      return { storage: openedStorage, program: openedProgram };
    }
    await assertReturnCreationAllowed();
    const storage = await input.ensureStorage();
    return bindSession(storage);
  }

  const dispatch = createCommunityCoinSiteDispatcher({
    network: input.network,
    chainId: input.chainId,
    communityId,
    clock,
    ...(input.assertHeld ? { assertHeld: input.assertHeld } : {}),
    enqueue,
    existingSession,
    delivery,
    assertReturnNotLiveSafe,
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
    isReturned: isSiteReturned,
    readReturnLaunchState: () => returnLaunchState,
    checkReturnedLaunch: inspectReturnedLaunch,
    assertReturnCreationAllowed,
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
      const session = await existingSession().catch(() => null);
      if (
        (!session || session.program.coin()?.state !== "live") &&
        (await isSiteReturned().catch(() => false))
      ) {
        activeReturnCheck = inspectReturnedLaunch(false)
          .then(() => {})
          .catch(() => {})
          .finally(() => {
            activeReturnCheck = null;
          });
      }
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
            activeCatchUp?.catch(() => {}) ?? Promise.resolve(),
            activeReturnCheck?.catch(() => {}) ?? Promise.resolve(),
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
