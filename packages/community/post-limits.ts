/** The most that this site pays per unit of gas for a post, in wei. Above it
 * every post waits, whatever the publisher's balance. */
export const MAXIMUM_POST_GAS_PRICE = 30_000_000n;
/** Floor for fresh publishing transactions (0.002 gwei), matching fee bidding. */
export const MINIMUM_POST_GAS_PRICE = 2_000_000n;

/** Effective gas price for a fresh publishing transaction: min(cap, max(2 * gasPrice, 0.002 gwei)). */
export function effectivePostGasPrice(
  gasPrice: bigint,
  cap: bigint = MAXIMUM_POST_GAS_PRICE,
): bigint {
  const doubled = gasPrice > 0n ? gasPrice * 2n : 0n;
  const withFloor = doubled > MINIMUM_POST_GAS_PRICE ? doubled : MINIMUM_POST_GAS_PRICE;
  return withFloor < cap ? withFloor : cap;
}
