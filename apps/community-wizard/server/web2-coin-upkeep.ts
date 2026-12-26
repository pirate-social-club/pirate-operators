// Host-side community coin upkeep adapter for the paired Wizard:
// - Reads local coin status without throwing or holding up setup.
// - Enforces update, restore, and return-in-progress disk holds (never
//   return-hold.ts, per audit point 3) and operator delivery pause/resume.
// - Never calls setDeliveryPaused on a coin-free site (avoiding storage
//   materialization until a coin is live).
// - Flags when a live coin has not yet been included in a complete backup copy.
// - After a return with no local coin state, checks the chain before allowing
//   any new key or second launch (audit point 4).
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
  | "chain-unreachable";

export interface Web2CoinReturnedFound {
  address: Address;
  rewards: Address;
  starter: Address;
  name: string;
  symbol: string;
  launchedAt: number;
}

export interface Web2CoinUpkeepView {
  available: boolean;
  error?: string;
  network: CoinNetworkName;
  chainId: number;
  status: "not-set-up" | "not-finished" | "live" | "key-missing";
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
  /** Checks whether a live coin's public signer address is already recorded in a complete copy. */
  isLiveCoinCopied?: (signerAddress: Address) => Promise<boolean>;
  backupCopy?: () => Promise<BackupCopy>;
  /** On a returned server with no local coin state, asks the chain whether this
   * owner and community already launched a coin without creating any files. */
  checkReturnedCoinLaunch?: () => Promise<Web2CoinReturnedFound | null>;
}

function isEnoent(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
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

function fallbackView(errorCode = "coin_unavailable"): Web2CoinUpkeepView {
  return {
    available: false,
    error: errorCode,
    network: "test",
    chainId: 6343,
    status: "not-set-up",
    coin: null,
    foundOnChain: null,
    returnCheck: "not-applicable",
    creationBlocked: false,
    deliveryPaused: false,
    deliveryHeld: false,
    deliveryHoldReason: null,
    copyNeededAfterLaunch: false,
    lastDelivery: null,
  };
}

export function createWeb2CoinUpkeep(input: Web2CoinUpkeepInputs) {
  let cached: Web2CoinUpkeepView | null = null;
  let returnCheck: Web2CoinReturnCheck = "not-applicable";
  let foundOnChain: Web2CoinReturnedFound | null = null;

  async function runReturnLaunchCheck(): Promise<void> {
    if (!input.checkReturnedCoinLaunch) {
      returnCheck = "chain-unreachable";
      foundOnChain = null;
      return;
    }
    try {
      const found = await input.checkReturnedCoinLaunch();
      if (found) {
        returnCheck = "coin-found-key-missing";
        foundOnChain = found;
      } else {
        returnCheck = "confirmed-absent";
        foundOnChain = null;
      }
    } catch {
      returnCheck = "chain-unreachable";
      foundOnChain = null;
    }
  }

  async function readSafeCoin(): Promise<Web2CoinView> {
    try {
      return await input.coin.read();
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

  async function compose(
    raw: Web2CoinView,
    forceReturnRecheck: boolean,
  ): Promise<Web2CoinUpkeepView> {
    const deliveryHoldReason = await readCoinDeliveryHold(input.holdRoots).catch(
      () => "upgrade" as const,
    );
    const deliveryHeld = deliveryHoldReason !== null;

    let copyNeededAfterLaunch = false;
    if (raw.available && raw.status === "live") {
      if (input.isLiveCoinCopied && raw.signerAddress) {
        copyNeededAfterLaunch = !(await input
          .isLiveCoinCopied(raw.signerAddress)
          .catch(() => false));
      } else if (input.backupCopy) {
        const copy = await input
          .backupCopy()
          .catch((): BackupCopy => ({ overdue: true }));
        copyNeededAfterLaunch =
          copy.overdue || copy.at === undefined || copy.unreadable === true;
      }
    }

    let status: Web2CoinUpkeepView["status"] = raw.status;
    let error = raw.error;
    let creationBlocked = false;

    if (input.returned && raw.available && raw.status === "not-set-up") {
      if (
        forceReturnRecheck ||
        (returnCheck !== "confirmed-absent" &&
          returnCheck !== "coin-found-key-missing")
      ) {
        await runReturnLaunchCheck();
      }
      if (returnCheck === "coin-found-key-missing") {
        status = "key-missing";
        error = "coin_key_missing_on_return";
        creationBlocked = true;
      } else if (returnCheck === "chain-unreachable") {
        creationBlocked = true;
      }
    } else {
      returnCheck = "not-applicable";
      foundOnChain = null;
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

  async function refresh(forceReturnRecheck = false): Promise<Web2CoinUpkeepView> {
    try {
      const raw = await readSafeCoin();
      return await compose(raw, forceReturnRecheck);
    } catch {
      cached = fallbackView();
      return cached;
    }
  }

  async function requireLiveCoin(): Promise<Web2CoinView> {
    const raw = await readSafeCoin();
    if (!raw.available) {
      throw new CommunityError(raw.error ?? "coin_unavailable", 503);
    }
    if (raw.status !== "live") {
      throw new CommunityError("coin_not_live", 409);
    }
    return raw;
  }

  /** Guard called before any action that would initialize coin storage or launch
   * a coin: on a returned server without local state, asks the chain first and
   * never creates a second key when a launch is found or the chain is silent. */
  async function assertCreationAllowed(): Promise<void> {
    if (!input.returned) return;
    const raw = await readSafeCoin();
    if (!raw.available) {
      throw new CommunityError(raw.error ?? "coin_unavailable", 503);
    }
    if (raw.status !== "not-set-up") return;
    if (returnCheck !== "confirmed-absent") {
      await runReturnLaunchCheck();
      await compose(raw, false);
    }
    if (returnCheck === "coin-found-key-missing") {
      throw new CommunityError("coin_key_missing_on_return", 409);
    }
    if (returnCheck !== "confirmed-absent") {
      throw new CommunityError("no_connection", 503);
    }
  }

  async function setPaused(
    paused: boolean,
  ): Promise<{ deliveryPaused: boolean }> {
    await requireLiveCoin();
    const result = await input.coin.setDeliveryPaused({ paused });
    await refresh(false);
    return { deliveryPaused: result.deliveryPaused };
  }

  async function reconcile() {
    await requireLiveCoin();
    const result = await input.coin.reconcile();
    await refresh(false);
    return result;
  }

  async function deliverNow() {
    const raw = await requireLiveCoin();
    if (raw.deliveryPaused) {
      throw new CommunityError("coin_delivery_paused", 503);
    }
    if ((await readCoinDeliveryHold(input.holdRoots)) !== null) {
      throw new CommunityError("coin_delivery_held", 503);
    }
    const result = await input.coin.deliverNow();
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
    refresh,
    assertCreationAllowed,
    setPaused,
    reconcile,
    deliverNow,
    checkReturnLaunch,
  };
}

export type Web2CoinUpkeep = ReturnType<typeof createWeb2CoinUpkeep>;
