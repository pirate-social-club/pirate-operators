const name = "pirate.wallet-account/1";
/** The wallet could not be opened, so nothing was sent. The text says why. */
export class RewardWalletNotReadyError extends Error {}
/**
 * One origin has one connected wallet account, shared by every tab. A payment
 * holds the wallet alone from its account check until the wallet replies. All
 * other uses share it, so they never wait for each other, only for a payment.
 */
export async function holdWallet<T>(
  mode: "exclusive" | "shared",
  work: () => Promise<T>,
): Promise<T> {
  // Every current browser has locks on a secure origin. Without them only the
  // account checks before and after the call apply.
  if (typeof navigator === "undefined" || !navigator.locks) return work();
  return navigator.locks.request(
    name,
    { mode, ifAvailable: true },
    async (lock) => {
      if (!lock)
        throw new RewardWalletNotReadyError("Your wallet is already open. Finish there, then try again.");
      return work();
    },
  );
}
