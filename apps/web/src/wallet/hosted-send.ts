import type { RewardWalletView } from "../../../../packages/rewards/contracts.ts";
import { parseRewardTransactionResult } from "../../../../packages/rewards/transaction-result.ts";
import {
  connectRewardWallet,
  RewardWalletAccountError,
  RewardWalletNotReadyError,
  type RewardMoss,
  type RewardWalletOutcome,
} from "../live/reward-wallet.ts";
import { holdWallet } from "./wallet-lock.ts";

export interface HostedSendOutcome extends RewardWalletOutcome {
  /** The wallet ended on another account, so nobody can say which one sent. */
  accountChanged?: true;
}
export interface SendLock {
  exclusive<T>(key: string, work: () => Promise<T>): Promise<T>;
}
export function rewardWalletIdentity(view: RewardWalletView) {
  if (
    view.schema !== "pirate.learner-wallet/1" ||
    view.chainId !== 6343 ||
    !/^0x[0-9a-fA-F]{40}$/.test(view.address) ||
    BigInt(view.address) === 0n ||
    !/^0x[0-9a-fA-F]{40}$/.test(view.token) ||
    BigInt(view.token) === 0n
  )
    throw Error("This wallet is available on the test network only.");
  return (
    String(view.chainId) +
    ":" +
    view.address.toLowerCase() +
    ":" +
    view.token.toLowerCase()
  );
}
const inFlight = new Set<string>();
export function browserSendLock(): SendLock {
  return {
    async exclusive(key, work) {
      if (navigator.locks)
        return navigator.locks.request(
          "pirate.wallet-navigation/1:" + key,
          { ifAvailable: true },
          async (lock) => {
            if (!lock) throw new RewardWalletNotReadyError("Your wallet is still open for another send.");
            return work();
          },
        );
      if (inFlight.has(key)) throw new RewardWalletNotReadyError("Your wallet is still open for another send.");
      inFlight.add(key);
      try {
        return await work();
      } finally {
        inFlight.delete(key);
      }
    },
  };
}
/** Hosted navigation supplies no recipient, amount or guard and never retries a transfer. */
export async function sendHostedReward(
  view: RewardWalletView,
  lock: SendLock,
  load: () => Promise<RewardMoss> = async () =>
    (await import("@megaeth-labs/wallet-sdk")).mega,
  signal?: AbortSignal,
  /** Called right before the wallet is asked: from here a send may leave. */
  asking?: () => void,
): Promise<HostedSendOutcome> {
  // Alone until the wallet answers: a sign-in in another tab would change the
  // account under this send.
  return lock.exclusive(rewardWalletIdentity(view), () => holdWallet("exclusive", async () => {
    const moss = await connectRewardWallet(view.address, load);
    const account = async () => {
      const now = await moss.status();
      if (now.status !== "connected") return "unknown";
      return now.network === "testnet" &&
        now.address?.toLowerCase() === view.address.toLowerCase()
        ? "same"
        : "changed";
    };
    if ((await account()) !== "same")
      throw new RewardWalletAccountError(view.address);
    if (signal?.aborted) throw Error("Send was closed before opening.");
    if (!moss.send)
      throw Error("Open your wallet to continue.");
    asking?.();
    let result: unknown, answered = true;
    try {
      result = await moss.send({ token: view.token as `0x${string}` });
    } catch {
      answered = false;
    }
    // It can still change inside the wallet, which no lock prevents.
    const after = await account().catch(() => "unknown" as const);
    if (after === "changed") return { outcome: "unknown", accountChanged: true };
    if (!answered) return { outcome: "unknown" };
    const parsed = parseRewardTransactionResult(result, {
      network: "testnet",
      expectedAccountVerified: true,
    });
    return {
      outcome:
        (parsed.outcome === "cancelled" && parsed.hash) ||
        (parsed.outcome === "approved" && after !== "same")
          ? "unknown"
          : parsed.outcome,
      ...(parsed.hash ? { hash: parsed.hash } : {}),
    };
  }));
}
