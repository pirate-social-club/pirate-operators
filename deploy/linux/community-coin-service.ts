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
  type CoinOrderWaitOptions,
  type CoinProgramPort,
  type CoinReturnedLaunchFound,
  type CoinReturnMarkerState,
  type CoinToken,
  type CoinTransferItem,
  type CommunityCoinOwnerPort,
  type LiveCoinSummary,
  type Web2CoinView,
} from "./community-coin-port.ts";
import type { CoinReturnedLaunchProbeResult } from "./community-coin-program-adapter.ts";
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
  type CoinOrderWaitOptions,
  type CoinProgramPort,
  type CoinReturnedLaunchFound,
  type CoinReturnMarkerState,
  type CoinToken,
  type CoinTransferItem,
  type CommunityCoinOwnerPort,
  type LiveCoinSummary,
  type Web2CoinView,
};

export const COIN_SHUTDOWN_DEADLINE_MS = 5_000;
/** Default maximum wait in the serial queue for mutating owner orders (matching
 * the Wizard's 3-second upkeep deadline) so a timed-out resume/pause/mutation
 * is never carried out after its caller gave up. */
export const COIN_OWNER_ORDER_MAX_WAIT_MS = 3_000;

export type CoinQueueAssertFresh = () => void;

export interface CoinEnqueueOptions extends CoinOrderWaitOptions {
  /** Enforces `ownerOrderMaxWaitMs` (default 3 s) even when caller passes no explicit deadline. */
  defaultExpiry?: boolean;
}

export const COIN_LAUNCH_SURE_SECONDS = 60;

export interface CoinProgramOpenHooks {
  /** Checked before every signature and transaction submission. */
  beforeSend: () => Promise<void>;
  /** Aborted as soon as shutdown starts so in-flight waits end promptly. */
  shutdownSignal?: AbortSignal;
  /** Verified copy identity from the return marker, or null when not returned. */
  returnCopy?: string | null;
  /** Host-resolved community owner for verified launch adoption on return. */
  expectedOwner?: Address | null;
}

export interface CommunityCoinServiceInputs {
  network: CoinNetworkName;
  chainId: number;
  communityId: Hex;
  configurationRoot?: string;
  maintenanceRoot?: string;
  clock?: () => number;
  /** Wall-clock ms source used for queue expiry checks (defaults to Date.now). */
  nowMs?: () => number;
  /** Maximum queue wait budget for mutating owner orders (defaults to 3 000 ms). */
  ownerOrderMaxWaitMs?: number;
  /** Reads the return marker state on disk without modifying anything. */
  readReturnMarker?: () => Promise<CoinReturnMarkerState> | CoinReturnMarkerState;
  /** On a returned site with no local live coin, checks chain time and the chain
   * for an existing launch without writing anything to disk. */
  checkReturnedLaunch?: (
    owner: Address,
    shutdownSignal?: AbortSignal,
  ) => Promise<CoinReturnedLaunchProbeResult>;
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
  const nowMs = input.nowMs ?? (() => Date.now());
  const defaultOwnerWaitMs =
    input.ownerOrderMaxWaitMs ?? COIN_OWNER_ORDER_MAX_WAIT_MS;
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

  async function getReturnMarker(): Promise<CoinReturnMarkerState> {
    if (!input.readReturnMarker) return { state: "none" };
    try {
      return await input.readReturnMarker();
    } catch {
      return { state: "unreadable", error: "coin_return_marker_unreadable" };
    }
  }

  async function requireReadableReturnMarker(): Promise<
    { state: "none" } | { state: "returned"; copySha256: string }
  > {
    const marker = await getReturnMarker();
    if (marker.state === "unreadable") {
      throw new CommunityError(marker.error, 503);
    }
    return marker;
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
    readReturnMarker: getReturnMarker,
    clock,
    isClosed: () => closed,
    shutdownSignal: shutdownController.signal,
    ...(input.assertHeld ? { assertHeld: input.assertHeld } : {}),
  });

  // Internal waiting queue: serializes coin actions and funds polls in order
  // without holding setup's global busy lock or refusing overlapping polls.
  // Mutating orders check expiry inside the queue AND right before writing so
  // an order that waited longer than its caller is never carried out.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(
    fn: (assertFresh: CoinQueueAssertFresh) => Promise<T>,
    options?: CoinEnqueueOptions,
  ): Promise<T> => {
    const enqueuedAt = nowMs();
    let deadlineMs: number | undefined = options?.deadlineMs;
    const waitMs =
      options?.maxWaitMs ??
      (options?.defaultExpiry ? defaultOwnerWaitMs : undefined);
    if (waitMs !== undefined) {
      const computed = enqueuedAt + Math.max(0, waitMs);
      deadlineMs =
        deadlineMs === undefined ? computed : Math.min(deadlineMs, computed);
    }
    const assertFresh: CoinQueueAssertFresh = () => {
      if (closed) throw new CommunityError("coin_unavailable", 503);
      if (options?.signal?.aborted) {
        throw new CommunityError("coin_order_expired", 503);
      }
      if (deadlineMs !== undefined && nowMs() >= deadlineMs) {
        throw new CommunityError("coin_order_expired", 503);
      }
    };
    if (
      options?.signal?.aborted ||
      (deadlineMs !== undefined && nowMs() >= deadlineMs)
    ) {
      return Promise.reject(new CommunityError("coin_order_expired", 503));
    }
    const next = queue.catch(() => {}).then(async () => {
      assertFresh();
      if (input.assertHeld) await input.assertHeld();
      assertFresh();
      return fn(assertFresh);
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

  async function resolveOptionalOwner(): Promise<Address | null> {
    const resolved = input.resolveOwner ? await input.resolveOwner() : null;
    if (
      !resolved ||
      !isAddress(resolved) ||
      resolved.toLowerCase() === zeroAddress
    ) {
      return null;
    }
    return resolved.toLowerCase() as Address;
  }

  async function bindSession(
    storage: CoinStorageHandle,
    returnCopy: string | null,
  ) {
    if (!openedStorage || !openedProgram) {
      const expectedOwner = await resolveOptionalOwner().catch(() => null);
      if (!openedStorage || !openedProgram) {
        openedStorage = storage;
        openedProgram = input.openProgram(storage, {
          beforeSend: () => delivery.assertDeliveryAllowed(storage),
          shutdownSignal: shutdownController.signal,
          ...(returnCopy ? { returnCopy } : {}),
          ...(expectedOwner ? { expectedOwner } : {}),
        });
      }
    }
    await ensureReady();
    maybeStartCatchUp(openedProgram);
    return { storage: openedStorage, program: openedProgram };
  }

  async function existingSession() {
    const marker = await requireReadableReturnMarker();
    if (openedStorage && openedProgram) {
      await ensureReady();
      maybeStartCatchUp(openedProgram);
      return { storage: openedStorage, program: openedProgram };
    }
    const storage = await input.getExistingStorage();
    if (!storage) return null;
    return bindSession(
      storage,
      marker.state === "returned" ? marker.copySha256 : null,
    );
  }

  /** Checks the chain on a returned site whenever no live coin is stored
   * locally (including a pre-launch copy with a draft or key). Never creates
   * any directory or file on disk. If local storage exists and its signer key
   * matches the on-chain Rewards signer, adopts ONLY the exact verified launch
   * by its own attempt number instead of declaring the key missing. */
  async function inspectReturnedLaunch(
    force = false,
    mayWrite?: () => void,
  ): Promise<CoinReturnLaunchSnapshot & { chainTime?: number }> {
    const marker = await requireReadableReturnMarker();
    if (marker.state === "none") {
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
    const ownerAddr = await resolveOptionalOwner();
    if (!ownerAddr) {
      returnLaunchState = { kind: "chain-error" };
      return returnLaunchState;
    }
    let result: CoinReturnedLaunchProbeResult;
    try {
      result = await input.checkReturnedLaunch(
        ownerAddr,
        shutdownController.signal,
      );
    } catch {
      returnLaunchState = { kind: "chain-error" };
      return returnLaunchState;
    }
    const probe = result.probe;
    if (!probe) {
      returnLaunchState = { kind: "confirmed-absent" };
      return { ...returnLaunchState, chainTime: result.chainTime };
    }
    if (
      session &&
      probe.onChainSigner.toLowerCase() ===
        session.storage.signerAddress.toLowerCase()
    ) {
      try {
        const adopted = await session.program.adoptVerified(
          ownerAddr,
          probe.raw,
          {
            name: probe.found.name,
            symbol: probe.found.symbol,
            picture: "",
            dollars: 1,
            perDay: 1000,
            streak: true,
          },
          mayWrite,
        );
        if (adopted && session.program.coin()?.state === "live") {
          maybeStartCatchUp(session.program);
          returnLaunchState = { kind: "confirmed-absent" };
          return { ...returnLaunchState, chainTime: result.chainTime };
        }
      } catch (error) {
        if (
          error instanceof CommunityError &&
          error.code === "coin_order_expired"
        ) {
          throw error;
        }
        returnLaunchState = { kind: "chain-error" };
        return returnLaunchState;
      }
    }
    returnLaunchState = { kind: "key-missing", found: probe.found };
    return { ...returnLaunchState, chainTime: result.chainTime };
  }

  async function assertReturnCreationAllowed(
    mayWrite?: () => void,
  ): Promise<void> {
    const marker = await requireReadableReturnMarker();
    if (marker.state === "none") return;
    // Always re-query the chain fresh before creating a key or launch.
    const state = await inspectReturnedLaunch(true, mayWrite);
    if (state.kind === "key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 409);
    }
    if (state.kind !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
  }

  async function assertReturnNotLiveSafe(at?: number): Promise<void> {
    const marker = await requireReadableReturnMarker();
    if (marker.state === "none") return;
    // Always re-query the chain fresh before answering a final not-live 409.
    const state = await inspectReturnedLaunch(true);
    if (state.kind === "key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 503);
    }
    if (state.kind !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
    if (openedProgram?.coin()?.state === "live") return;
    // Defer uncertain "not found" on a lagging chain or within the launch
    // propagation window so receipts are never terminated prematurely.
    if (
      at !== undefined &&
      (state.chainTime === undefined ||
        at > state.chainTime - COIN_LAUNCH_SURE_SECONDS)
    ) {
      throw new CommunityError("try_again", 503);
    }
  }

  async function ensureSession(mayWrite: () => void = () => {}) {
    const marker = await requireReadableReturnMarker();
    if (openedStorage && openedProgram) {
      if (openedProgram.coin()?.state !== "live") {
        await assertReturnCreationAllowed(mayWrite);
      }
      await ensureReady();
      maybeStartCatchUp(openedProgram);
      return { storage: openedStorage, program: openedProgram };
    }
    await assertReturnCreationAllowed(mayWrite);
    // Recheck deadline directly before creating storage on disk after the probe.
    mayWrite();
    const storage = await input.ensureStorage();
    return bindSession(
      storage,
      marker.state === "returned" ? marker.copySha256 : null,
    );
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
    communityId,
    clock,
    ...(input.resolveOwner ? { resolveOwner: input.resolveOwner } : {}),
    enqueue,
    existingSession,
    ensureSession,
    delivery,
    readReturnMarker: getReturnMarker,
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
      const marker = await getReturnMarker();
      if (marker.state === "unreadable") return;
      const session = await existingSession().catch(() => null);
      if (
        (!session || session.program.coin()?.state !== "live") &&
        marker.state === "returned"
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
