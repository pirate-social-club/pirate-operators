/** The most that this site pays per unit of gas for a post, in wei. Above it
 * every post waits, whatever the publisher's balance. */
export const MAXIMUM_POST_GAS_PRICE = 30_000_000n;

/** Minimum gas price for a fresh post or Dance signature, in wei (0.002 gwei),
 * so a small base-fee rise does not stall the publisher's nonce. */
export const MINIMUM_FRESH_GAS_PRICE = 2_000_000n;

/** Fresh signing gas price with 2x / 0.002 gwei headroom, bounded by `cap`.
 * Callers verify the quoted `gasPrice` is within their caps first. */
export function freshSignedGasPrice(gasPrice: bigint, cap: bigint): bigint {
  const doubled = gasPrice * 2n;
  const wanted =
    doubled > MINIMUM_FRESH_GAS_PRICE ? doubled : MINIMUM_FRESH_GAS_PRICE;
  return wanted < cap ? wanted : cap;
}
