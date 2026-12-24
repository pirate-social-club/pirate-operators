// The PayOnce contract that settles prize payments. No viem here: the browser uses this file.
export interface PayOncePin {
  readonly address: string;
  readonly runtimeHash: string;
}

// ---------------------------------------------------------------------------
// FILL BEFORE RELEASE. Both values come from the one deployment on MegaETH
// testnet 6343, in lower case:
//   address      the deployed contract
//   runtimeHash  Keccak-256 of eth_getCode at that address. It must equal the
//                hash of compile().PayOnce.runtime in harness/compile.ts.
// While either value is zero, no payment can be prepared, signed or read.
// ---------------------------------------------------------------------------
export const PAY_ONCE: PayOncePin = {
  address: "0xeac888d22161a80ae48ff7b900c1aef37499e12d",
  runtimeHash:
    "0xf2d4bad2a46a0deda7c5143764b00df87914b291753210f4ff9c146768790463",
};

/** Whether the payout account can pay this wallet. It cannot pay itself. */
export const canReceivePrize = (profile: { payoutWallet: string }, wallet: string) =>
  wallet !== profile.payoutWallet && wallet !== PAY_ONCE.address;

export const payOnceReady = (pin: PayOncePin) =>
  /^0x[0-9a-f]{40}$/.test(pin.address) &&
  BigInt(pin.address) !== 0n &&
  /^0x[0-9a-f]{64}$/.test(pin.runtimeHash) &&
  BigInt(pin.runtimeHash) !== 0n;

/**
 * The top 16 bits of a payment ID name the contract that can settle it. A new
 * contract needs a new tag. An open payment keeps its stored ID, so on another
 * contract it would look unused and could be paid again.
 */
export const PAY_ONCE_TAG = 0x5053n;
const tagged = (id: string, tag: bigint) =>
  /^(0|[1-9][0-9]*)$/.test(id) && BigInt(id) >> 240n === tag;
export const isPayOnceId = (id: string) => tagged(id, PAY_ONCE_TAG);
/** Payments prepared for the earlier account call, which the wallet now refuses. */
export const isOldPaymentId = (id: string) => tagged(id, 0x5052n);

export const OLD_PAYMENT_MESSAGE =
  "This payment was prepared before the wallet changed, so the wallet can no longer pay or cancel it. If it was never opened in the wallet, choose Cancel and prepare it again.";
export const PAY_ONCE_MISSING_MESSAGE =
  "Prize payments aren’t available yet.";
