import { ShownError } from "../ui/readable-error.ts";

const name = "pirate.wallet-account/1";
/** The wallet could not be opened, so nothing was sent. The text says why. */
export class RewardWalletNotReadyError extends ShownError {}
/** How many uses of the wallet in this tab have not ended. */
let open = 0;
/**
 * Another use of the wallet has not ended. A wallet that never answers keeps
 * it for as long as its tab lives, so only a reload of that tab frees it.
 */
export class WalletBusyError extends RewardWalletNotReadyError {
  readonly here = open > 0;
  constructor() {
    super(open > 0
      ? "Reload this page to use your wallet again."
      : "Your wallet is busy in another tab.");
  }
}
/**
 * One origin has one connected wallet account, shared by every tab. A payment
 * holds the wallet alone from its account check until the wallet replies. All
 * other uses share it, so they never wait for each other, only for a payment.
 */
export async function holdWallet<T>(
  mode: "exclusive" | "shared",
  work: () => Promise<T>,
): Promise<T> {
  const counted = async () => {
    open++;
    try {
      return await work();
    } finally {
      open--;
    }
  };
  // Every current browser has locks on a secure origin. Without them only the
  // account checks before and after the call apply.
  if (typeof navigator === "undefined" || !navigator.locks) return counted();
  return navigator.locks.request(
    name,
    { mode, ifAvailable: true },
    async (lock) => {
      if (!lock)
        throw new WalletBusyError();
      return counted();
    },
  );
}
