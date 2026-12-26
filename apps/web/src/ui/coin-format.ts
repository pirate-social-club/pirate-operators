// Pure community coin formatting helpers shared by UI components, Wallet view
// models, and cross-layer Node tests without JSX or static asset imports.
import type { CoinCompletionResult } from "../api-contract.ts";

/** Whole coin count written out: "1,000", "1,300", "6,600". */
export function formatWholeCoins(amount: number): string {
  return Math.floor(amount).toLocaleString("en");
}

/** Compact coin count for pills and lists: "1k", "5k", "20k". */
export function formatCompactCoins(amount: number): string {
  if (amount >= 1000) {
    const tenths = Math.floor(amount / 100) / 10;
    return `${tenths}k`;
  }
  return formatWholeCoins(amount);
}

/** Site URL for a coin's immutable JPEG picture, or null when missing. */
export function coinPictureUrl(
  pictureHash: string | null | undefined,
): string | null {
  return pictureHash && /^[0-9a-f]{64}$/.test(pictureHash)
    ? `/api/coin/picture/${pictureHash}`
    : null;
}

/** Coins promised for tomorrow, including tomorrow's streak bonus when it lands
 * on the very next day (for example day 6 showing day 7's daily + bonus). */
export function coinTomorrowTotal(
  result: Pick<CoinCompletionResult, "tomorrow" | "streak" | "nextBonus">,
): number {
  return (
    result.tomorrow +
    (result.nextBonus && result.nextBonus.day === result.streak + 1
      ? result.nextBonus.coins
      : 0)
  );
}
