// Host-side community coin upkeep adapter for the paired Wizard:
// - Reads local coin status beside the Wizard with a strict 3 s deadline so a
//   silent coin service or silent chain never delays GET /api/web2/state or setup.
// - Keeps "unknown" as an explicit state of its own before a read settles or
//   when the service does not answer in time.
// - A non-returned site with no coin files on disk asks nothing of the coin
//   service or chain.
// - Enforces update, restore, and return-in-progress disk holds (never
//   return-hold.ts) and operator delivery pause/resume without materializing
//   storage on coin-free sites.
// - Flags when a live coin has not yet been included in a complete backup copy.
// - After a return, checks EVERY non-live state (no files, bare key, draft, or
//   prepared attempt) against the chain, comparing any existing key on disk
//   against the on-chain rewards signer before calling the key missing.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Address } from "viem";
import { CommunityError } from "../../../packages/community/common.ts";
import type { BackupCopy } from "../../../packages/community-media/room.ts";
import type { CoinNetworkName } from "../../../packages/community-coin/network.ts";
import type {
  CommunityCoinOwnerPort,
  Web2CoinView,
} from "../../../deploy/linux/community-coin-port.ts";
import type { CoinDeliverySummary } from "../../../deploy/linux/community-coin-storage.ts";
import { RETURN_GUARD } from "../../../deploy/linux/maintenance-guard.ts";

/** Hard ceiling for any coin service or chain upkeep read beside the Wizard. */
export const COIN_UPKEEP_READ_LIMIT_MS = 3_000;

/** Matches services/upgrade-hold.ts and deploy/linux/community-coin-storage.ts. */
const OLD_VERSION_UPGRADE_PHASES = new Set([
  "starting_predecessor",
  "prepared",
  "staged",
  "stopping",
  "rolling_back",
]);

export type Web2CoinHoldReason = "upgrade" | "restore" | "return";

export type Web2CoinReturnCheck =
  | "not-applicable"
  | "confirmed-absent"
  | "coin-found-key-missing"
  | "coin-found-key-matches"
  | "chain-unreachable";

export interface Web2CoinReturnedFound {
  address: Address;
  rewards: Address;
  starter: Address;
  signer: Address;
  name: string;
  symbol: string;
  launchedAt: number;
}

export interface Web2CoinUpkeepView {
  available: boolean;
  error?: string;
  network: CoinNetworkName;
  chainId: number;
  status: "unknown" | "not-set-up" | "not-finished" | "live" | "key-missing";
  coin: {
    address: Address;
    rewards: Address;
    name: string;
    symbol: string;
    launchedAt: number;
    perDay: number;
    streakEnabled: boolean;
  } | null;
  foundOnChain: Web2CoinReturnedFound | null;
  returnCheck: Web2CoinReturnCheck;
  creationBlocked: boolean;
  deliveryPaused: boolean;
  deliveryHeld: boolean;
  deliveryHoldReason: Web2CoinHoldReason | null;
  copyNeededAfterLaunch: boolean;
  lastDelivery: CoinDeliverySummary | null;
}

export type Web2CoinUpkeepOutcome =
  | {
      action: "coin-delivery-pause";
      state: "paused";
      deliveryPaused: boolean;
    }
  | {
      action: "coin-delivery-resume";
      state: "resumed";
      deliveryPaused: boolean;
    }
  | {
      action: "coin-delivery-reconcile";
      state: "reconciled";
      signerAddress: Address | null;
      onChainSigner: Address | null;
      signerMatchesOnChain: boolean | null;
      openSends: number;
      settledCount: number;
    }
  | {
      action: "coin-return-check";
      state: Web2CoinReturnCheck;
      returnCheck: Web2CoinReturnCheck;
      foundOnChain: Web2CoinReturnedFound | null;
    };

export interface Web2CoinHoldRoots {
  configurationRoot?: string;
  maintenanceRoot?: string;
}

export interface Web2CoinUpkeepInputs {
  coin: CommunityCoinOwnerPort;
  holdRoots?: Web2CoinHoldRoots;
  returned?: boolean;
  /** Checks locally on disk whether any coin directory exists; when false on a
   * non-returned site, upkeep asks nothing of the coin service or chain. */
  hasCoinStateOnDisk?: () => Promise<boolean>;
  /** Checks whether a live coin's public signer address is already recorded in a complete copy. */
  isLiveCoinCopied?: (signerAddress: Address) => Promise<boolean>;
  backupCopy?: () => Promise<BackupCopy>;
  /** On a returned server with non-live local coin state, asks the chain whether
   * this owner and community already launched a coin (including its on-chain signer)
   * without creating any files. */
  checkReturnedCoinLaunch?: () => Promise<Web2CoinReturnedFound | null>;
  /** Maximum time any coin upkeep read may take; capped at 3 s. */
  readLimitMs?: number;
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/** Races an async call against a strict deadline so a silent service or chain
 * can never hang a background refresh or operator action. */
function withDeadline<T>(
  work: () => Promise<T>,
  limitMs: number,
  timeoutCode: string,
): Promise<T> {
  if (limitMs <= 0) {
    return Promise.reject(new CommunityError(timeoutCode, 503));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new CommunityError(timeoutCode, 503));
    }, limitMs);
    timer.unref?.();
    Promise.resolve()
      .then(work)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        },
      );
  });
}

/** Reads active update, restore, and return-in-progress holds on disk.
 * Intentionally does NOT read `web2-return-hold.json`: after a return finishes,
 * only the update journal and the operator's pause hold coin payments. */
export async function readCoinDeliveryHold(
  roots?: Web2CoinHoldRoots,
): Promise<Web2CoinHoldReason | null> {
  if (roots?.configurationRoot) {
    try {
      const raw = await readFile(
        join(roots.configurationRoot, "web2-upgrade-journal.json"),
        "utf8",
      );
      try {
        const parsed = JSON.parse(raw) as { phase?: unknown };
        if (
          typeof parsed?.phase !== "string" ||
          !OLD_VERSION_UPGRADE_PHASES.has(parsed.phase)
        ) {
          return "upgrade";
        }
      } catch {
        return "upgrade";
      }
    } catch (error) {
      if (!isEnoent(error)) return "upgrade";
    }

    try {
      await readFile(
        join(roots.configurationRoot, "web2-restore-journal.json"),
        "utf8",
      );
      return "restore";
    } catch (error) {
      if (!isEnoent(error)) return "restore";
    }
  }

  if (roots?.maintenanceRoot) {
    try {
      const raw = await readFile(
        join(roots.maintenanceRoot, "maintenance-guard.json"),
        "utf8",
      );
      try {
        const parsed = JSON.parse(raw) as { schema?: unknown };
        return parsed?.schema === RETURN_GUARD ? "return" : "upgrade";
      } catch {
        return "upgrade";
      }
    } catch (error) {
      if (!isEnoent(error)) return "upgrade";
    }
  }

  return null;
}

function unknownView(
  options: {
    error?: string;
    deliveryHoldReason?: Web2CoinHoldReason | null;
    returnCheck?: Web2CoinReturnCheck;
    creationBlocked?: boolean;
  } = {},
): Web2CoinUpkeepView {
  const deliveryHoldReason = options.deliveryHoldReason ?? null;
  return {
    available: false,
    ...(options.error ? { error: options.error } : {}),
    network: "test",
    chainId: 6343,
    status: "unknown",
    coin: null,
    foundOnChain: null,
    returnCheck: options.returnCheck ?? "not-applicable",
    creationBlocked: options.creationBlocked ?? false,
    deliveryPaused: false,
    deliveryHeld: deliveryHoldReason !== null,
    deliveryHoldReason,
    copyNeededAfterLaunch: false,
    lastDelivery: null,
  };
}

export function createWeb2CoinUpkeep(input: Web2CoinUpkeepInputs) {
  const limitMs = Math.max(
    1,
    Math.min(
      input.readLimitMs ?? COIN_UPKEEP_READ_LIMIT_MS,
      COIN_UPKEEP_READ_LIMIT_MS,
    ),
  );
  let cached: Web2CoinUpkeepView = unknownView();
  let returnCheck: Web2CoinReturnCheck = "not-applicable";
  let foundOnChain: Web2CoinReturnedFound | null = null;
  let inFlight: Promise<Web2CoinUpkeepView> | null = null;

  const remaining = (deadline: number) => Math.max(0, deadline - Date.now());

  async function readSafeCoin(deadline: number): Promise<Web2CoinView> {
    try {
      return await withDeadline(
        () => input.coin.read(),
        remaining(deadline),
        "coin_unavailable",
      );
    } catch (error) {
      const code =
        error instanceof CommunityError ? error.code : "coin_unavailable";
      return {
        available: false,
        error: code,
        network: "test",
        chainId: 6343,
        status: "not-set-up",
        stepSkipped: false,
        signerAddress: null,
        ownerAddress: null,
        draft: null,
        skippedInput: null,
        coin: null,
        deliveryPaused: false,
        lastDelivery: null,
      };
    }
  }

  async function inspectReturnedNonLive(
    raw: Web2CoinView,
    deadline: number,
  ): Promise<Web2CoinView> {
    if (!input.checkReturnedCoinLaunch) {
      returnCheck = "chain-unreachable";
      foundOnChain = null;
      return raw;
    }
    try {
      const found = await withDeadline(
        () => input.checkReturnedCoinLaunch!(),
        remaining(deadline),
        "no_connection",
      );
      if (!found) {
        returnCheck = "confirmed-absent";
        foundOnChain = null;
        return raw;
      }
      // Compare any signer key already present in the returned copy against the
      // on-chain rewards signer BEFORE calling the key missing.
      const localSigner = raw.signerAddress?.toLowerCase();
      const chainSigner = found.signer.toLowerCase();
      if (localSigner && localSigner === chainSigner) {
        // If the copy already had a prepared attempt with the matching key, let
        // confirmLaunch promote it to live within the same 3 s budget.
        const confirmed = await withDeadline(
          () => input.coin.confirmLaunch(),
          remaining(deadline),
          "no_connection",
        ).catch(() => null);
        if (confirmed?.live) {
          const updated = await readSafeCoin(deadline);
          if (updated.available && updated.status === "live") {
            returnCheck = "not-applicable";
            foundOnChain = null;
            return updated;
          }
        }
        returnCheck = "coin-found-key-matches";
        foundOnChain = found;
        return raw;
      }
      returnCheck = "coin-found-key-missing";
      foundOnChain = found;
      return raw;
    } catch {
      returnCheck = "chain-unreachable";
      foundOnChain = null;
      return raw;
    }
  }

  async function compose(
    initialRaw: Web2CoinView,
    forceReturnRecheck: boolean,
    deadline: number,
  ): Promise<Web2CoinUpkeepView> {
    const deliveryHoldReason = await readCoinDeliveryHold(input.holdRoots).catch(
      () => "upgrade" as const,
    );
    const deliveryHeld = deliveryHoldReason !== null;

    if (!initialRaw.available) {
      const view = unknownView({
        error: initialRaw.error ?? "coin_unavailable",
        deliveryHoldReason,
      });
      cached = view;
      return view;
    }

    let raw = initialRaw;
    let status: Web2CoinUpkeepView["status"] = raw.status;
    let error = raw.error;
    let creationBlocked = false;

    // After a return, check EVERY non-live state against the chain (not-set-up
    // with no files, not-set-up with an initialized key, and not-finished with
    // a draft or attempt).
    if (input.returned && raw.status !== "live") {
      const settledReturn =
        returnCheck === "confirmed-absent" ||
        returnCheck === "coin-found-key-missing" ||
        returnCheck === "coin-found-key-matches";
      if (forceReturnRecheck || !settledReturn) {
        raw = await inspectReturnedNonLive(raw, deadline);
      }
      if (raw.status === "live") {
        status = "live";
        error = raw.error;
        creationBlocked = false;
      } else if (returnCheck === "coin-found-key-missing") {
        status = "key-missing";
        error = "coin_key_missing_on_return";
        creationBlocked = true;
      } else if (returnCheck === "coin-found-key-matches") {
        status = "not-finished";
        creationBlocked = true;
      } else if (returnCheck === "chain-unreachable") {
        status = "unknown";
        creationBlocked = true;
      } else {
        status = raw.status;
      }
    } else {
      returnCheck = "not-applicable";
      foundOnChain = null;
    }

    let copyNeededAfterLaunch = false;
    if (raw.available && raw.status === "live") {
      if (input.isLiveCoinCopied && raw.signerAddress) {
        copyNeededAfterLaunch = !(await withDeadline(
          () => input.isLiveCoinCopied!(raw.signerAddress!),
          remaining(deadline),
          "coin_unavailable",
        ).catch(() => false));
      } else if (input.backupCopy) {
        const copy = await withDeadline(
          () => input.backupCopy!(),
          remaining(deadline),
          "coin_unavailable",
        ).catch((): BackupCopy => ({ overdue: true }));
        copyNeededAfterLaunch =
          copy.coinMissing === true ||
          copy.overdue ||
          copy.at === undefined ||
          copy.unreadable === true;
      }
    }

    const view: Web2CoinUpkeepView = {
      available: raw.available,
      ...(error ? { error } : {}),
      network: raw.network,
      chainId: raw.chainId,
      status,
      coin: raw.coin
        ? {
            address: raw.coin.address,
            rewards: raw.coin.rewards,
            name: raw.coin.name,
            symbol: raw.coin.symbol,
            launchedAt: raw.coin.launchedAt,
            perDay: raw.coin.perDay,
            streakEnabled: raw.coin.streakEnabled,
          }
        : null,
      foundOnChain,
      returnCheck,
      creationBlocked,
      deliveryPaused: raw.deliveryPaused,
      deliveryHeld,
      deliveryHoldReason,
      copyNeededAfterLaunch,
      lastDelivery: raw.lastDelivery,
    };
    cached = view;
    return view;
  }

  async function runRefresh(forceReturnRecheck: boolean): Promise<Web2CoinUpkeepView> {
    const deadline = Date.now() + limitMs;
    try {
      // A non-returned site with no coin files on disk asks nothing of the coin
      // service or chain.
      if (!input.returned && input.hasCoinStateOnDisk) {
        const hasDisk = await input.hasCoinStateOnDisk().catch(() => true);
        if (!hasDisk) {
          const deliveryHoldReason = await readCoinDeliveryHold(input.holdRoots).catch(
            () => "upgrade" as const,
          );
          returnCheck = "not-applicable";
          foundOnChain = null;
          cached = {
            available: true,
            network: "test",
            chainId: 6343,
            status: "not-set-up",
            coin: null,
            foundOnChain: null,
            returnCheck: "not-applicable",
            creationBlocked: false,
            deliveryPaused: false,
            deliveryHeld: deliveryHoldReason !== null,
            deliveryHoldReason,
            copyNeededAfterLaunch: false,
            lastDelivery: null,
          };
          return cached;
        }
      }
      const raw = await readSafeCoin(deadline);
      return await compose(raw, forceReturnRecheck, deadline);
    } catch {
      const deliveryHoldReason = await readCoinDeliveryHold(input.holdRoots).catch(
        () => null,
      );
      cached = unknownView({ error: "coin_unavailable", deliveryHoldReason });
      return cached;
    }
  }

  function refresh(forceReturnRecheck = false): Promise<Web2CoinUpkeepView> {
    if (!forceReturnRecheck && inFlight) return inFlight;
    const task = runRefresh(forceReturnRecheck).finally(() => {
      if (inFlight === task) inFlight = null;
    });
    inFlight = task;
    return task;
  }

  /** Kicks off a coalesced background read beside the Wizard without ever
   * blocking the caller. */
  function triggerRefresh(forceReturnRecheck = false): void {
    void refresh(forceReturnRecheck).catch(() => {});
  }

  async function requireLiveCoin(deadline: number): Promise<Web2CoinView> {
    const raw = await readSafeCoin(deadline);
    if (!raw.available) {
      throw new CommunityError(raw.error ?? "coin_unavailable", 503);
    }
    if (raw.status !== "live") {
      throw new CommunityError("coin_not_live", 409);
    }
    return raw;
  }

  /** Guard called before any action that would initialize coin storage or launch
   * a coin: on a returned server with non-live state, asks the chain first and
   * never creates a second key or launch when a launch is found or the chain is
   * silent. */
  async function assertCreationAllowed(): Promise<void> {
    if (!input.returned) return;
    const deadline = Date.now() + limitMs;
    const raw = await readSafeCoin(deadline);
    if (!raw.available) {
      throw new CommunityError(raw.error ?? "coin_unavailable", 503);
    }
    if (raw.status === "live") return;
    const view = await compose(
      raw,
      returnCheck !== "confirmed-absent",
      deadline,
    );
    if (view.status === "live") {
      throw new CommunityError("coin_already_live", 409);
    }
    if (view.returnCheck === "coin-found-key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 409);
    }
    if (view.returnCheck === "coin-found-key-matches") {
      throw new CommunityError("coin_already_live", 409);
    }
    if (view.returnCheck !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
  }

  async function setPaused(
    paused: boolean,
  ): Promise<{ deliveryPaused: boolean }> {
    const deadline = Date.now() + limitMs;
    await requireLiveCoin(deadline);
    const result = await withDeadline(
      () => input.coin.setDeliveryPaused({ paused }),
      remaining(deadline),
      "coin_unavailable",
    );
    await refresh(false);
    return { deliveryPaused: result.deliveryPaused };
  }

  async function reconcile() {
    const deadline = Date.now() + limitMs;
    await requireLiveCoin(deadline);
    const result = await withDeadline(
      () => input.coin.reconcile(),
      remaining(deadline),
      "coin_unavailable",
    );
    await refresh(false);
    return result;
  }

  async function deliverNow() {
    const deadline = Date.now() + limitMs;
    const raw = await requireLiveCoin(deadline);
    if (raw.deliveryPaused) {
      throw new CommunityError("coin_delivery_paused", 503);
    }
    if ((await readCoinDeliveryHold(input.holdRoots)) !== null) {
      throw new CommunityError("coin_delivery_held", 503);
    }
    const result = await withDeadline(
      () => input.coin.deliverNow(),
      remaining(deadline),
      "coin_unavailable",
    );
    await refresh(false);
    return result;
  }

  async function checkReturnLaunch(): Promise<{
    returnCheck: Web2CoinReturnCheck;
    foundOnChain: Web2CoinReturnedFound | null;
  }> {
    const view = await refresh(true);
    return {
      returnCheck: view.returnCheck,
      foundOnChain: view.foundOnChain,
    };
  }

  return {
    snapshot: () => cached,
    triggerRefresh,
    refresh,
    assertCreationAllowed,
    setPaused,
    reconcile,
    deliverNow,
    checkReturnLaunch,
  };
}

export type Web2CoinUpkeep = ReturnType<typeof createWeb2CoinUpkeep>;
