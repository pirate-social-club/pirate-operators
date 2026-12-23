import type {
  RewardPayment,
  RewardWalletView,
} from "../../../../packages/rewards/contracts.ts";

import { guardedRewardCall } from "../../../../packages/rewards/guard-call.ts";
import { parseRewardTransactionResult } from "../../../../packages/rewards/transaction-result.ts";
import { holdWallet } from "../wallet/wallet-lock.ts";
export interface RewardWalletOutcome {
  outcome: "approved" | "cancelled" | "error" | "unknown";
  hash?: string;
}

interface RewardMossCall {
  address: `0x${string}`;
  data: `0x${string}`;
  silent: false;
  silentUIApproveFallback: false;
  sponsor: false;
  maxGasAllowance?: bigint;
}
export interface RewardMoss {
  initialise(config: {
    network: "testnet";
    logging: "error";
    sponsorMode: "explicit";
  }): Promise<unknown>;
  connect(request?: {
    address?: `0x${string}`;
  }): Promise<{ address?: string; network: string }>;
  status(): Promise<{
    status: "connected" | "disconnected" | "cancelled";
    address?: string;
    network: string;
  }>;
  open(): Promise<void>;
  send?(request: { token: `0x${string}` }): Promise<unknown>;
  /** A list is one approval and one transaction. */
  callContract(request: RewardMossCall | RewardMossCall[]): Promise<unknown>;
}
async function wallet() {
  return (await import("@megaeth-labs/wallet-sdk")).mega;
}
/** Raised only while connecting, before any payment attempt is dispatched. */
/** The wallet could not be opened, so nothing was sent. The text says why. */
export class RewardWalletNotReadyError extends Error {}
export class RewardWalletAccountError extends RewardWalletNotReadyError {
  constructor(expected: string) {
    super(
      `Open account ${expected} in your wallet.`,
    );
  }
}
export async function connectRewardWallet(
  expected: string,
  load: () => Promise<RewardMoss>,
  hint?: `0x${string}`,
) {
  const moss = await load();
  await moss.initialise({
    network: "testnet",
    logging: "error",
    sponsorMode: "explicit",
  });
  // A hint only helps the wallet offer the right account; the checks below decide.
  const account = await (hint
    ? moss.connect({ address: hint })
    : moss.connect());
  if (account.network !== "testnet")
    throw new RewardWalletNotReadyError("Switch your wallet to the MegaETH test network.");
  if (account.address?.toLowerCase() !== expected.toLowerCase())
    throw new RewardWalletAccountError(expected);
  return moss;
}
/** Opening the hosted wallet requests no standing token allowance. */
export async function openRewardWallet(
  view: RewardWalletView,
  load: () => Promise<RewardMoss> = wallet,
) {
  if (view.chainId !== 6343)
    throw Error("This wallet is available on the test network only.");
  await holdWallet("shared", async () => {
    const moss = await connectRewardWallet(view.address, load);
    await moss.open();
  });
}
/** One wallet approval: allow the exact amount and pay it once, or use up the payment ID to cancel. */
export const signRewardPayment: typeof signHeldPayment = (...payment) =>
  holdWallet("exclusive", () => signHeldPayment(...payment));
async function signHeldPayment(
  payment: RewardPayment,
  action: "pay" | "cancel",
  attemptId: string,
  beforeCall: () => Promise<RewardPayment>,
  load: () => Promise<RewardMoss> = wallet,
  options?: { maxGasAllowanceWei: string },
): Promise<RewardWalletOutcome> {
  if (
    payment.chainId !== 6343 ||
    ![
      "prepared",
      "awaiting_signature",
      "submitted",
      "review_required",
    ].includes(payment.state)
  )
    throw Error("Not ready to sign yet.");
  const calls = guardedRewardCall(payment, action);
  if (
    options &&
    (!/^[1-9][0-9]*$/.test(options.maxGasAllowanceWei) ||
      BigInt(options.maxGasAllowanceWei) >= 2n ** 256n)
  )
    throw Error("The quoted fee allowance is invalid.");
  // The hint is the paying account, never the target of a call.
  const moss = await connectRewardWallet(
    payment.sender,
    load,
    payment.sender as `0x${string}`,
  );
  const dispatched = await beforeCall(),
    attempt = dispatched.attempts.find((a) => a.attemptId === attemptId);
  if (
    dispatched.state !== "awaiting_signature" ||
    dispatched.latestAttemptId !== attemptId ||
    !attempt ||
    attempt.action !== action ||
    attempt.outcome !== "opening" ||
    dispatched.paymentId !== payment.paymentId ||
    dispatched.sender !== payment.sender ||
    dispatched.recipient !== payment.recipient ||
    dispatched.token !== payment.token ||
    dispatched.chainId !== payment.chainId ||
    dispatched.amountAtomic !== payment.amountAtomic ||
    dispatched.guardNonce !== payment.guardNonce
  )
    throw Error("The payment changed. Check its status.");
  const senderConnected = async () => {
    try {
      const current = await moss.status();
      return (
        current.status === "connected" &&
        current.network === "testnet" &&
        current.address?.toLowerCase() === payment.sender.toLowerCase()
      );
    } catch {
      return false;
    }
  };
  // The account can change while the server records the attempt. Record a
  // definite error for that attempt if we cannot verify the sender again.
  if (!(await senderConnected())) return { outcome: "error" };
  let result: Awaited<ReturnType<RewardMoss["callContract"]>>;
  try {
    const requests = calls.map((call) => ({
      ...call,
      silent: false as const,
      silentUIApproveFallback: false as const,
      sponsor: false as const,
      ...(options
        ? { maxGasAllowance: BigInt(options.maxGasAllowanceWei) }
        : {}),
    }));
    result = await moss.callContract(
      requests.length === 1 ? requests[0] : requests,
    );
  } catch {
    return { outcome: "unknown" };
  }
  // The server still checks the transaction against the reviewed payment.
  const parsed = parseRewardTransactionResult(result, {
    network: "testnet",
    expectedAccountVerified: true,
  });
  // The account can also change while the wallet is open. The transaction may
  // then have paid from another account, so never call it approved. A refusal
  // that names a transaction refuses nothing for certain.
  return {
    outcome:
      (parsed.outcome === "approved" && !(await senderConnected())) ||
      (parsed.outcome === "cancelled" && parsed.hash)
        ? "unknown"
        : parsed.outcome,
    ...(parsed.hash ? { hash: parsed.hash } : {}),
  };
}
export function dollars(atomic: string, decimals: number): string {
  if (
    !/^(0|[1-9][0-9]*)$/.test(atomic) ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 18
  )
    throw Error("Invalid dollar balance.");
  const n = BigInt(atomic),
    base = 10n ** BigInt(decimals),
    whole = (n / base).toString(),
    fraction = decimals
      ? (n % base).toString().padStart(decimals, "0").replace(/0+$/, "")
      : "";
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.padEnd(2, "0")}`;
}

export function dollarInput(value: string, decimals: number): string {
  if (
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > 18 ||
    !/^(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)
  )
    throw Error("Enter a dollar amount, such as 1.11.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals)
    throw Error("Use fewer decimals.");
  const amount =
    BigInt(whole) * 10n ** BigInt(decimals) +
    BigInt(fraction.padEnd(decimals, "0") || "0");
  if (amount >= 2n ** 256n) throw Error("Enter a smaller amount.");
  return amount.toString();
}
