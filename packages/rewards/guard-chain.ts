import {
  createPublicClient,
  decodeEventLog,
  encodeAbiParameters,
  keccak256,
  parseAbi,
  type Hex,
} from "viem";
import { insist } from "../community/common.ts";
import type {
  RewardsProfile,
  ConfirmedTransfer,
  RewardGuardEvidence,
} from "./contracts.ts";
import {
  isPayOnceId,
  PAY_ONCE,
  PAY_ONCE_TAG,
  payOnceReady,
  type PayOncePin,
} from "./pay-once.ts";
import { rewardAmount } from "./validation.ts";

export const payOnceAbi = parseAbi([
  "function pay(bytes32 id, address token, address recipient, uint256 amount)",
  "function cancel(bytes32 id)",
  "function records(address payer, bytes32 id) view returns (uint256)",
  "event Paid(address indexed payer, bytes32 indexed id, address indexed recipient, address token, uint256 amount)",
  "event Cancelled(address indexed payer, bytes32 indexed id)",
]);
export const payOnceId = (raw: string): Hex =>
  `0x${rewardAmount(raw).toString(16).padStart(64, "0")}`;

/** The PayOnce ID of one logical payment. It never changes across retries. */
export function paymentGuardNonce(
  programId: string,
  sender: string,
  paymentId: string,
  contract: string = PAY_ONCE.address,
) {
  const hash = keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "address" },
        { type: "string" },
      ],
      [
        "pirate-pay-once/1",
        6343n,
        contract as Hex,
        programId as Hex,
        sender as Hex,
        paymentId,
      ],
    ),
  );
  return (
    (PAY_ONCE_TAG << 240n) |
    (BigInt(hash) & ((1n << 240n) - 1n))
  ).toString();
}

/**
 * Read what PayOnce recorded for one payment. Null means that the ID is unused at
 * the safe block. Never infer cancellation from a missing transfer or wallet callback.
 */
export async function readPaymentGuard(
  client: ReturnType<typeof createPublicClient>,
  p: RewardsProfile,
  raw: string,
  minimumBlock: string,
  transfers: (
    p: RewardsProfile,
    hash: string,
  ) => Promise<ConfirmedTransfer[] | null>,
  pin: PayOncePin = PAY_ONCE,
): Promise<RewardGuardEvidence | null> {
  insist(payOnceReady(pin), "reward_pay_once_not_deployed", 503);
  insist(isPayOnceId(raw), "reward_guard_namespace_invalid", 409);
  const id = payOnceId(raw),
    contract = pin.address as Hex;
  const safe = await client.getBlock({ blockTag: "safe" });
  const code = await client.getCode({
    address: contract,
    blockNumber: safe.number,
  });
  insist(
    code && keccak256(code) === pin.runtimeHash,
    "reward_pay_once_code_changed",
    409,
  );
  const readRecord = (account: string, latest = false) =>
    client.readContract({
      address: contract,
      abi: payOnceAbi,
      functionName: "records",
      args: [account as Hex, id],
      ...(latest ? {} : { blockNumber: safe.number }),
    });
  // Zero is unused. Otherwise it is (block number << 8) | status.
  let payer = p.payoutWallet,
    record = await readRecord(payer);
  // PayOnce records whichever account the wallet sent from. The operator's
  // sign-in account is the other one in that wallet: if it paid this ID, the
  // winner has the prize. Until that is safe, refuse to pay or cancel. Its
  // cancellation means nothing, because the payout account can still pay.
  if (record === 0n && p.operatorWallet !== payer) {
    const other = await readRecord(p.operatorWallet);
    if ((other & 0xffn) === 1n) {
      payer = p.operatorWallet;
      record = other;
    } else
      insist(
        ((await readRecord(p.operatorWallet, true)) & 0xffn) !== 1n,
        "reward_payment_other_account",
        409,
      );
  }
  if (record === 0n) return null;
  const status = record & 0xffn,
    height = record >> 8n;
  insist(
    (status === 1n || status === 2n) && height > 0n && height <= safe.number,
    "reward_guard_record_invalid",
    409,
  );
  insist(
    height >= rewardAmount(minimumBlock),
    "reward_guard_predates_payment",
    409,
  );
  const block = await client.getBlock({ blockNumber: height });
  const events = await client.getContractEvents({
    address: contract,
    abi: payOnceAbi,
    fromBlock: height,
    toBlock: height,
    strict: true,
  });
  const matches = events.filter(
    (e) =>
      !e.removed &&
      e.blockHash === block.hash &&
      e.args.id === id &&
      e.args.payer.toLowerCase() === payer,
  );
  insist(
    matches.length === 1 && matches[0].logIndex !== null,
    "reward_guard_event_not_unique",
    409,
  );
  const event = matches[0];
  const receipt = await client.getTransactionReceipt({
    hash: event.transactionHash,
  });
  const log = receipt.logs.find((entry) => entry.logIndex === event.logIndex);
  insist(
    receipt.status === "success" &&
      receipt.blockHash === block.hash &&
      receipt.blockNumber === height &&
      receipt.transactionHash === event.transactionHash &&
      log?.address.toLowerCase() === pin.address,
    "reward_guard_receipt_changed",
    409,
  );
  const recorded = decodeEventLog({
    abi: payOnceAbi,
    data: log.data,
    topics: log.topics,
  });
  insist(
    recorded.eventName === (status === 1n ? "Paid" : "Cancelled") &&
      recorded.args.id === id &&
      recorded.args.payer.toLowerCase() === payer,
    "reward_guard_receipt_changed",
    409,
  );
  const rows = await transfers(p, event.transactionHash);
  insist(
    rows !== null &&
      rows.every(
        (t) =>
          t.transactionHash === event.transactionHash &&
          t.blockHash === block.hash,
      ),
    "reward_guard_receipt_changed",
    409,
  );
  insist(
    (await client.getBlock({ blockNumber: height })).hash === block.hash &&
      (await client.getBlock({ blockNumber: safe.number })).hash ===
        safe.hash &&
      (await readRecord(payer)) === record,
    "reward_guard_reorged",
    409,
  );
  return {
    chainId: 6343,
    account: payer,
    nonce: raw,
    transactionHash: event.transactionHash,
    blockHash: block.hash,
    blockNumber: height.toString(),
    logIndex: event.logIndex!,
    contract: pin.address,
    paid:
      recorded.eventName === "Paid"
        ? {
            token: recorded.args.token.toLowerCase(),
            recipient: recorded.args.recipient.toLowerCase(),
            amountAtomic: recorded.args.amount.toString(),
          }
        : null,
    transfers: rows,
  };
}
