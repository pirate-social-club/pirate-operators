import { join } from "node:path";
import { isAddress, zeroAddress, type Address, type Hex } from "viem";
import {
  bytes32,
  CommunityError,
  insist,
} from "../../packages/community/common.ts";
import { directoryInstanceId } from "../../packages/community/shared-identity.ts";
import { Chain } from "../../packages/community-coin/chain.ts";
import {
  networks,
  resolveCoinNetwork,
  type CoinNetworkName,
  type Network,
} from "../../packages/community-coin/network.ts";
import {
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
} from "./installed-records.ts";
import type { Web2RuntimeBindingInputs } from "./web2-runtime-binding.ts";
import type { Web2InstallPlan } from "./web2-profile-authority.ts";
import { web2PolicyHasCoinActivities } from "./community-coin-eligibility.ts";
import {
  createCoinEstimator,
  createCoinProgramAdapter,
  probeReturnedCoinLaunch,
} from "./community-coin-program-adapter.ts";
import {
  createCommunityCoinService,
  degradedCoinOwnerPort,
  type CoinProgramOpenHooks,
  type CoinProgramPort,
  type CommunityCoinOwnerPort,
} from "./community-coin-service.ts";
import { listenCommunityCoin } from "./community-coin-socket.ts";
import {
  ensureCoinStorage,
  openExistingCoinStorage,
  readCoinNetworkChoice,
  readReturnMarkerOnDisk,
  type CoinReturnMarkerState,
  type CoinStorageHandle,
} from "./community-coin-storage.ts";

export const COIN_SOCKET_RETRY_INITIAL_MS = 1_000;
export const COIN_SOCKET_RETRY_MAX_MS = 60_000;

export interface CommunityPackageCoin {
  network?: CoinNetworkName;
  communityId?: Hex;
  clock?: () => number;
  resolveOwner?: () => Promise<Address | null> | Address | null;
  createChain?: (net: Network) => Chain;
  openProgram?: (
    storage: CoinStorageHandle,
    hooks: CoinProgramOpenHooks,
  ) => CoinProgramPort;
  estimateWithoutStorage?: (
    dollars: number,
    perDay: number,
    streak: boolean,
  ) => Promise<{ coins: number; days: number }>;
  listenSocket?: typeof listenCommunityCoin;
  socketRetryInitialMs?: number;
  socketRetryMaxMs?: number;
  returned?: boolean | string;
  readReturnMarker?: () => Promise<CoinReturnMarkerState> | CoinReturnMarkerState;
  nowMs?: () => number;
  ownerOrderMaxWaitMs?: number;
}

export interface OpenedCommunityCoin {
  degraded: boolean;
  error?: string;
  owner: CommunityCoinOwnerPort;
  readonly socketPath: string | null;
  beginShutdown(): void;
  close(): Promise<void>;
}

async function readOptionalControllerFromWizard(
  wizardDirectory: string,
): Promise<Address | null> {
  try {
    const journal = await readPrivateJSON<{
      request?: { controller?: unknown };
    }>(join(wizardDirectory, "web2-wizard-original.json"), 1_048_576);
    const controller = journal?.request?.controller;
    if (
      typeof controller === "string" &&
      isAddress(controller) &&
      controller.toLowerCase() !== zeroAddress
    ) {
      return controller.toLowerCase() as Address;
    }
    return null;
  } catch {
    return null;
  }
}

async function resolveInstalledCommunityId(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust">,
  override?: Hex,
): Promise<Hex> {
  if (override) return bytes32(override).toLowerCase() as Hex;
  const policy = verifyRecord(binding.policy, binding.trust);
  if (policy.preassignedCommunityKey) {
    return directoryInstanceId(
      6343,
      bytes32(policy.preassignedCommunityKey),
    ).toLowerCase() as Hex;
  }
  try {
    const plan = verifyRecord(
      await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
        join(policy.bindingDirectory, "web2-original.json"),
        1_048_576,
      ),
      binding.trust,
    );
    const cid = plan?.draft?.enrollment?.communityId;
    if (typeof cid === "string") return bytes32(cid).toLowerCase() as Hex;
  } catch {
    // Fall through to wizard original journal.
  }
  try {
    const journal = await readPrivateJSON<{
      plan?: { config?: { communityId?: unknown } };
    }>(join(stateRoot, "web2-wizard-original.json"), 1_048_576);
    const cid = journal?.plan?.config?.communityId;
    if (typeof cid === "string") return bytes32(cid).toLowerCase() as Hex;
  } catch {
    // No enrolled community yet.
  }
  throw new CommunityError("coin_community_required", 409);
}

/** Opens the single-writer community coin service under the installation's
 * foreground control lease. Refuses mainnet in code, enforces strict key and
 * database custody, always binds the Unix socket on eligible sites (so the
 * site can tell "no coin" from "service down"), and creates NO coin files,
 * NO key, and NO chain client until coin storage exists on disk or the owner
 * initiates setup. */
export async function openInstalledCommunityCoin(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  coin: CommunityPackageCoin = {},
): Promise<OpenedCommunityCoin> {
  const policy = verifyRecord(binding.policy, binding.trust);
  const { installationId } = policy;
  insist(
    binding.lease.installationId === installationId,
    "community_coin_installation_changed",
    403,
  );
  insist(
    web2PolicyHasCoinActivities(policy),
    "community_coin_activities_required",
    409,
  );

  const networkName = coin.network ?? (await readCoinNetworkChoice(stateRoot));
  const net = resolveCoinNetwork(networkName);
  const communityId = await resolveInstalledCommunityId(
    stateRoot,
    binding,
    coin.communityId,
  );

  // Lazy chain client: never instantiated at host startup when no coin exists.
  const makeChain = coin.createChain ?? ((n: Network) => new Chain(n));
  let lazyChain: Chain | null = null;
  const getChain = () => {
    if (!lazyChain) lazyChain = makeChain(net);
    return lazyChain;
  };

  const openProgram =
    coin.openProgram ??
    ((storage: CoinStorageHandle, hooks: CoinProgramOpenHooks) =>
      createCoinProgramAdapter(storage, {
        net,
        chain: getChain(),
        beforeSend: hooks.beforeSend,
        ...(hooks.shutdownSignal
          ? { shutdownSignal: hooks.shutdownSignal }
          : {}),
        ...(hooks.returnCopy ? { returnCopy: hooks.returnCopy } : {}),
        ...(hooks.expectedOwner
          ? { expectedOwner: hooks.expectedOwner }
          : {}),
      }));

  // Verify existing storage/key custody eagerly on start (returns null without
  // writing anything when the community has never configured a coin).
  const initialStorage = await openExistingCoinStorage({
    wizardDirectory: stateRoot,
    network: networkName,
    chainId: net.chainId,
    communityId,
  });

  const listenSocket = coin.listenSocket ?? listenCommunityCoin;
  const retryInitialMs =
    coin.socketRetryInitialMs ?? COIN_SOCKET_RETRY_INITIAL_MS;
  const retryMaxMs = coin.socketRetryMaxMs ?? COIN_SOCKET_RETRY_MAX_MS;

  let closed = false;
  let listener: Awaited<ReturnType<typeof listenCommunityCoin>> | null = null;
  let bindingSocket: Promise<void> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = retryInitialMs;
  let storagePromise: CoinStorageHandle | null = initialStorage;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleSocketRetry = () => {
    if (closed || listener || retryTimer !== null) return;
    const delayMs = retryDelayMs;
    retryDelayMs = Math.min(retryDelayMs * 2, retryMaxMs);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (closed || listener) return;
      void tryBindSocket();
    }, delayMs);
    retryTimer.unref?.();
  };

  const ensureSocketBound = async () => {
    if (listener || closed) return;
    if (!bindingSocket) {
      bindingSocket = (async () => {
        const bound = await listenSocket(
          policy.graph.readbackKeyFile,
          service.dispatch,
        );
        if (closed) {
          await bound.close();
          return;
        }
        clearRetryTimer();
        retryDelayMs = retryInitialMs;
        listener = bound;
      })().catch((error) => {
        bindingSocket = null;
        throw error;
      });
    }
    await bindingSocket;
  };

  const tryBindSocket = async (): Promise<void> => {
    if (closed || listener) return;
    try {
      await ensureSocketBound();
    } catch (error) {
      if (closed) return;
      const code =
        error instanceof CommunityError
          ? error.code
          : "coin_socket_unavailable";
      process.stderr.write(
        JSON.stringify({
          event: "community-coin-socket-retry",
          error: code,
          retryMs: retryDelayMs,
        }) + "\n",
      );
      scheduleSocketRetry();
    }
  };

  const maintenanceRoot =
    policy.target.maintenanceDirectory ??
    join(policy.target.stateRoot, "maintenance");
  const readReturnMarker: () =>
    | Promise<CoinReturnMarkerState>
    | CoinReturnMarkerState =
    coin.readReturnMarker ??
    (coin.returned !== undefined
      ? () =>
          coin.returned
            ? {
                state: "returned",
                copySha256:
                  typeof coin.returned === "string"
                    ? coin.returned
                    : "0".repeat(64),
              }
            : { state: "none" }
      : () =>
          readReturnMarkerOnDisk(
            policy.bindingDirectory,
            policy.target.stateRoot,
          ));

  const service = createCommunityCoinService({
    network: networkName,
    chainId: net.chainId,
    communityId,
    configurationRoot: policy.graph.stateRoots.configuration,
    maintenanceRoot,
    readReturnMarker,
    checkReturnedLaunch: (owner, shutdownSignal) =>
      probeReturnedCoinLaunch(getChain(), owner, communityId, shutdownSignal),
    ...(coin.clock ? { clock: coin.clock } : {}),
    ...(coin.nowMs ? { nowMs: coin.nowMs } : {}),
    ...(coin.ownerOrderMaxWaitMs !== undefined
      ? { ownerOrderMaxWaitMs: coin.ownerOrderMaxWaitMs }
      : {}),
    resolveOwner:
      coin.resolveOwner ?? (() => readOptionalControllerFromWizard(stateRoot)),
    assertHeld: () => binding.lease.assertHeld(),
    async getExistingStorage() {
      if (storagePromise) return storagePromise;
      storagePromise = await openExistingCoinStorage({
        wizardDirectory: stateRoot,
        network: networkName,
        chainId: net.chainId,
        communityId,
      });
      return storagePromise;
    },
    async ensureStorage() {
      if (storagePromise) return storagePromise;
      storagePromise = await ensureCoinStorage({
        wizardDirectory: stateRoot,
        network: networkName,
        chainId: net.chainId,
        communityId,
      });
      return storagePromise;
    },
    openProgram,
    onStorageReady: async () => {
      if (!listener && !closed && retryTimer === null) {
        await tryBindSocket();
      }
    },
    estimateWithoutStorage:
      coin.estimateWithoutStorage ??
      ((dollars, perDay, streak) =>
        createCoinEstimator(net, getChain())(dollars, perDay, streak)),
  });

  // Always attempt to bind the Unix socket on an eligible site so the Worker
  // can tell "no coin" (status live: false / 409 coin_not_live) apart from
  // "service down" (no answer / 503), while still creating no coin files, no
  // key, and no chain client when no coin exists on disk. If binding fails
  // transiently, keep the service alive and retry with exponential backoff
  // (1 s, 2 s, 4 s, ..., max 60 s).
  await tryBindSocket();
  const initialMarker = await Promise.resolve(readReturnMarker()).catch(
    (): CoinReturnMarkerState => ({
      state: "unreadable",
      error: "coin_return_marker_unreadable",
    }),
  );
  if (
    initialMarker.state !== "unreadable" &&
    (initialStorage || initialMarker.state === "returned")
  ) {
    await service.warmup();
  }

  let closing: Promise<void> | undefined;
  const shutdown = async () => {
    closed = true;
    clearRetryTimer();
    service.beginShutdown();
    try {
      await bindingSocket?.catch(() => {});
      const active = listener;
      listener = null;
      await active?.close();
    } finally {
      await service.close();
    }
  };

  return {
    degraded: false,
    owner: service.owner,
    get socketPath() {
      return listener?.socketPath ?? null;
    },
    beginShutdown() {
      closed = true;
      clearRetryTimer();
      service.beginShutdown();
    },
    close: () => (closing ??= shutdown()),
  };
}

/** Opens the installed coin service or degrades cleanly without ever failing
 * host startup, setup, the site, or activities. Never logs keys or paths. */
export async function openInstalledCommunityCoinOrDegrade(
  stateRoot: string,
  binding: Pick<Web2RuntimeBindingInputs, "policy" | "trust" | "lease">,
  coin: CommunityPackageCoin = {},
): Promise<OpenedCommunityCoin> {
  try {
    return await openInstalledCommunityCoin(stateRoot, binding, coin);
  } catch (error) {
    const code =
      error instanceof CommunityError ? error.code : "coin_unavailable";
    let networkName: CoinNetworkName = "test";
    try {
      networkName = coin.network ?? (await readCoinNetworkChoice(stateRoot));
    } catch {
      networkName = "test";
    }
    const chainId = networks[networkName].chainId;
    process.stderr.write(
      JSON.stringify({ event: "community-coin-degraded", error: code }) + "\n",
    );
    return {
      degraded: true,
      error: code,
      owner: degradedCoinOwnerPort(code, networkName, chainId),
      socketPath: null,
      beginShutdown() {},
      async close() {},
    };
  }
}
