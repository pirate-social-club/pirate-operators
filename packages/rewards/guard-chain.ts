import {
  createPublicClient,
  decodeEventLog,
  encodeAbiParameters,
  keccak256,
  parseAbi,
  type Hex,
} from "viem";
import { CommunityError, insist } from "../community/common.ts";
import { classifyLogError } from "../community/directory-log-pages.ts";
import type {
  RewardsProfile,
  ConfirmedTransfer,
  RewardGuardEvidence,
  RewardPaymentTerms,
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

const LOG_WINDOW = 10_000n;
/**
 * Every Paid event of one ID and recipient, whoever paid. An answer is complete or
 * an error: a range that is too large is split, and nothing is ever left out.
 */
async function paidEvents(
  client: ReturnType<typeof createPublicClient>,
  address: Hex,
  id: Hex,
  recipient: string,
  from: bigint,
  to: bigint,
) {
  const read = (fromBlock: bigint, toBlock: bigint) =>
    client.getContractEvents({
      address,
      abi: payOnceAbi,
      eventName: "Paid",
      args: { id, recipient: recipient as Hex },
      fromBlock,
      toBlock,
      strict: true,
    });
  const found: Awaited<ReturnType<typeof read>> = [];
  async function scan(first: bigint, last: bigint) {
    try {
      found.push(...(await read(first, last)));
      return;
    } catch (error) {
      const kind = classifyLogError(error),
        wide = last - first >= LOG_WINDOW;
      if (
        first === last ||
        !(kind === "span" || kind === "results" || (kind === "timeout" && wide))
      )
        throw new CommunityError("reward_payment_search_failed", 503);
      const step = wide ? LOG_WINDOW : (last - first + 1n) / 2n;
      for (let at = first; at <= last; at += step)
        await scan(at, at + step - 1n < last ? at + step - 1n : last);
    }
  }
  if (from <= to) await scan(from, to);
  return found;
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
  terms: RewardPaymentTerms | null,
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
  let payer = p.payoutWallet;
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
  const readRecord = () =>
    client.readContract({
      address: contract,
      abi: payOnceAbi,
      functionName: "records",
      args: [payer as Hex, id],
      blockNumber: safe.number,
    });
  // Zero is unused. Otherwise it is (block number << 8) | status.
  let record = await readRecord();
  if (terms && (record & 0xffn) !== 1n) {
    // PayOnce keeps one record for each account, and the wallet can send from
    // any of them. Only a real payment can match: PayOnce undoes the event unless
    // the recipient got this amount of this token. Any other copy is ignored.
    // Look past the safe block too, and wait for a payment found there.
    const latest = await client.getBlockNumber({ cacheTime: 0 });
    const paid = (
      await paidEvents(
        client,
        contract,
        id,
        terms.recipient,
        rewardAmount(minimumBlock),
        latest > safe.number ? latest : safe.number,
      )
    ).filter(
      (e) =>
        !e.removed &&
        e.args.id === id &&
        e.args.payer.toLowerCase() !== p.payoutWallet &&
        e.args.recipient.toLowerCase() === terms.recipient &&
        e.args.token.toLowerCase() === p.token &&
        e.args.amount.toString() === terms.amountAtomic,
    );
    const other = paid.find((e) => e.blockNumber <= safe.number);
    insist(other || !paid.length, "reward_payment_other_account", 409);
    if (other) {
      payer = other.args.payer.toLowerCase();
      record = await readRecord();
      insist(
        record === ((other.blockNumber << 8n) | 1n),
        "reward_guard_reorged",
        409,
      );
    }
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
      (await readRecord()) === record,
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
