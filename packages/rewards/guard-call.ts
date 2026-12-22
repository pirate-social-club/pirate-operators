// Pure wire encoder shared by the owned browser and backend. Selectors are checked against viem in tests.
import {
  isOldPaymentId,
  isPayOnceId,
  OLD_PAYMENT_MESSAGE,
  PAY_ONCE,
  PAY_ONCE_MISSING_MESSAGE,
  payOnceReady,
  type PayOncePin,
} from "./pay-once.ts";

export interface RewardCall {
  address: `0x${string}`;
  data: `0x${string}`;
}
interface PaymentTerms {
  sender: string;
  recipient: string;
  token: string;
  amountAtomic: string;
  guardNonce: string;
}
const word = (n: bigint) => {
  if (n < 0n || n >= 2n ** 256n) throw Error("invalid_reward_guard_word");
  return n.toString(16).padStart(64, "0");
};
const address = (s: string) => {
  if (!/^0x[0-9a-f]{40}$/.test(s) || BigInt(s) === 0n)
    throw Error("invalid_reward_guard_address");
  return s.slice(2).padStart(64, "0");
};
/** Refuse terms that can never be signed. It needs no deployed contract. */
export function checkRewardPayment(
  payment: PaymentTerms,
  action: "pay" | "cancel",
) {
  if (isOldPaymentId(payment.guardNonce)) throw Error(OLD_PAYMENT_MESSAGE);
  if (!isPayOnceId(payment.guardNonce))
    throw Error("invalid_reward_guard_namespace");
  address(payment.sender);
  if (action === "cancel") return;
  if (action !== "pay") throw Error("invalid_reward_guard_action");
  address(payment.recipient);
  address(payment.token);
  if (
    !/^[1-9][0-9]*$/.test(payment.amountAtomic) ||
    payment.recipient === payment.sender ||
    payment.recipient === payment.token ||
    payment.token === payment.sender ||
    // PayOnce refuses the largest amount too.
    BigInt(payment.amountAtomic) >= 2n ** 256n - 1n
  )
    throw Error("invalid_reward_guard_payment");
}
/**
 * The calls for one wallet approval, in order: allow the exact amount, then pay
 * it once. A cancellation is one call. The wallet refuses a call whose target is
 * the sender's own account, so none may have it.
 */
export function guardedRewardCall(
  payment: PaymentTerms,
  action: "pay" | "cancel",
  pin: PayOncePin = PAY_ONCE,
): RewardCall[] {
  checkRewardPayment(payment, action);
  if (!payOnceReady(pin)) throw Error(PAY_ONCE_MISSING_MESSAGE);
  if (
    [payment.sender, payment.recipient, payment.token].includes(pin.address)
  )
    throw Error("invalid_reward_guard_payment");
  const id = word(BigInt(payment.guardNonce));
  const call = (to: string, data: string): RewardCall => ({
    address: to as `0x${string}`,
    data: `0x${data}`,
  });
  if (action === "cancel") return [call(pin.address, "c4d252f5" + id)];
  const amount = word(BigInt(payment.amountAtomic));
  return [
    call(payment.token, "095ea7b3" + address(pin.address) + amount),
    call(
      pin.address,
      "76bbf425" +
        id +
        address(payment.token) +
        address(payment.recipient) +
        amount,
    ),
  ];
}
