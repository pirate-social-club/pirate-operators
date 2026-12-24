import type { RewardWalletView } from "../../../../packages/rewards/contracts.ts";
import { parseRewardTransactionResult } from "../../../../packages/rewards/transaction-result.ts";
import {
  connectRewardWallet,
  RewardWalletAccountError,
  type RewardMoss,
  type RewardWalletOutcome,
} from "../live/reward-wallet.ts";
import { holdWallet, WalletBusyError } from "./wallet-lock.ts";

export interface HostedSendOutcome extends RewardWalletOutcome {
  /** Never "cancelled": the wallet answers that whenever its window closes, also
   * while it sends or after it could not confirm a transfer. */
  outcome: Exclude<RewardWalletOutcome["outcome"], "cancelled">;
  /** The wallet ended on another account, so nobody can say which one sent. */
  accountChanged?: true;
  /** What the receipt of an approved send says. Absent when it says neither. */
  receipt?: "success" | "reverted";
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
/** Every receipt must say the same; anything else proves nothing. */
function receiptOf(result: unknown): "success" | "reverted" | undefined {
  const { receipt, receipts = [] } = result as {
    receipt?: { status?: unknown };
    receipts?: { status?: unknown }[];
  };
  const said = [...(receipt ? [receipt] : []), ...receipts].map(({ status }) =>
    status === "success" || status === "0x1" ? "success"
      : status === "reverted" || status === "0x0" ? "reverted" : undefined);
  return said.every((each) => each === said[0]) ? said[0] : undefined;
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
            if (!lock) throw new WalletBusyError();
            return work();
          },
        );
      if (inFlight.has(key)) throw new WalletBusyError();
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
    const outcome =
      parsed.outcome === "cancelled" ||
      (parsed.outcome === "approved" && after !== "same")
        ? "unknown"
        : parsed.outcome;
    const receipt = outcome === "approved" ? receiptOf(result) : undefined;
    return {
      outcome,
      ...(parsed.hash ? { hash: parsed.hash } : {}),
      ...(receipt ? { receipt } : {}),
    };
  }));
}
