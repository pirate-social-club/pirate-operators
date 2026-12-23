import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPublicClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  type Hex,
} from "viem";
import {
  payOnceAbi,
  payOnceId,
  paymentGuardNonce,
  readPaymentGuard,
} from "../packages/rewards/guard-chain.ts";
import {
  rewardTestProfile as p,
  rewardHash,
} from "./manual-rewards-fixture.ts";

// Failures listed before the code: an unused ID read as cancelled, a record that
// disagrees with its event, someone else's event, a lookalike contract, changed
// code, a missing or doubled event, a failed or moved receipt, a record older
// than the payment, and a chain that reorganizes during the read. Also a payment
// from the operator's other account read as unpaid, before or after it is safe,
// and that account's cancellation read as final.
// Real viem RPC decoding. The chain's answers are explicitly simulated.
const code = "0x6001600155",
  pin = {
    address: "0x1000000000000000000000000000000000000005",
    runtimeHash: keccak256(code),
  } as const,
  recipient = "0x1000000000000000000000000000000000000003",
  stranger = "0x1000000000000000000000000000000000000009",
  raw = paymentGuardNonce(p.programId, p.payoutWallet, "payment_001"),
  id = payOnceId(raw),
  hash = rewardHash(811),
  blockHash = rewardHash(135);

const log = (logIndex: string, topics: unknown, data: Hex) => ({
  address: pin.address as string,
  topics,
  data,
  blockNumber: "0x87",
  blockHash,
  transactionHash: hash,
  transactionIndex: "0x0",
  logIndex,
  removed: false,
});
const paidLog = (payer: string = p.payoutWallet, logIndex = "0x1") =>
  log(
    logIndex,
    encodeEventTopics({
      abi: payOnceAbi,
      eventName: "Paid",
      args: { payer: payer as Hex, id, recipient },
    }),
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [p.token as Hex, 180000n],
    ),
  );
const cancelledLog = () =>
  log(
    "0x1",
    encodeEventTopics({
      abi: payOnceAbi,
      eventName: "Cancelled",
      args: { payer: p.payoutWallet as Hex, id },
    }),
    "0x",
  );

function reader() {
  const state = {
    record: (135n << 8n) | 1n,
    other: 0n,
    otherLatest: undefined as bigint | undefined,
    code: code as string,
    logs: [paidLog()],
    receiptLogs: undefined as ReturnType<typeof log>[] | undefined,
    receiptStatus: "0x1",
    reorgAfter: Infinity,
    calls: [] as string[],
    blockReads: 0,
  };
  const client = createPublicClient({
    cacheTime: 0,
    transport: custom(
      {
        request: async ({ method, params }) => {
          const args = params as unknown[];
          state.calls.push(method);
          switch (method) {
            case "eth_getBlockByNumber": {
              const n = args[0] === "safe" ? 200n : BigInt(args[0] as string);
              const moved = n === 135n && ++state.blockReads > state.reorgAfter;
              return {
                number: `0x${n.toString(16)}`,
                hash: rewardHash(moved ? 999 : Number(n)),
                timestamp: "0x1",
                transactions: [],
                gasLimit: "0x1",
                gasUsed: "0x0",
                difficulty: "0x0",
                size: "0x1",
              };
            }
            case "eth_getCode":
              assert.equal(String(args[0]).toLowerCase(), pin.address);
              assert.equal(BigInt(args[1] as string), 200n);
              return state.code;
            case "eth_call": {
              const call = args[0] as { to: string; data: string };
              assert.equal(call.to.toLowerCase(), pin.address);
              const read = (account: string) =>
                encodeFunctionData({
                  abi: payOnceAbi,
                  functionName: "records",
                  args: [account as Hex, id],
                });
              const answer = (record: bigint) =>
                encodeAbiParameters([{ type: "uint256" }], [record]);
              if (call.data === read(p.operatorWallet) && args[1] === "latest")
                return answer(state.otherLatest ?? state.other);
              // Older state is never needed, so a pruned node is enough.
              assert.equal(BigInt(args[1] as string), 200n);
              if (call.data === read(p.operatorWallet))
                return answer(state.other);
              assert.equal(call.data, read(p.payoutWallet));
              return answer(state.record);
            }
            case "eth_getLogs": {
              const filter = args[0] as {
                address: string;
                fromBlock: string;
                toBlock: string;
              };
              assert.equal(filter.address.toLowerCase(), pin.address);
              assert.equal(filter.fromBlock, "0x87");
              assert.equal(filter.toBlock, "0x87");
              return state.logs;
            }
            case "eth_getTransactionReceipt":
              return {
                transactionHash: hash,
                blockHash,
                blockNumber: "0x87",
                transactionIndex: "0x0",
                status: state.receiptStatus,
                logs: state.receiptLogs ?? state.logs,
              };
            default:
              throw Error(`unexpected RPC ${method}`);
          }
        },
      },
      { retryCount: 0 },
    ),
  });
  return {
    state,
    read: (minimum = "101", id = raw, pinned: typeof pin | object = pin) =>
      readPaymentGuard(
        client,
        p,
        id,
        minimum,
        async () => [],
        pinned as typeof pin,
      ),
  };
}

test("one safe-block record finds the payment or cancellation after every wallet reply was lost", async () => {
  const paid = reader();
  // Another account can use the same ID in the same block.
  paid.state.logs = [paidLog(stranger, "0x0"), paidLog()];
  const proof = await paid.read();
  assert.deepEqual(proof, {
    chainId: 6343,
    account: p.payoutWallet,
    nonce: raw,
    transactionHash: hash,
    blockHash,
    blockNumber: "135",
    logIndex: 1,
    contract: pin.address,
    paid: { token: p.token, recipient, amountAtomic: "180000" },
    transfers: [],
  });
  // One read decides, and one more checks that it did not change.
  assert.equal(paid.state.calls.filter((c) => c === "eth_call").length, 2);

  const cancelled = reader();
  cancelled.state.record = (135n << 8n) | 2n;
  cancelled.state.logs = [cancelledLog()];
  assert.equal((await cancelled.read())?.paid, null);

  const unused = reader();
  unused.state.record = 0n;
  assert.equal(await unused.read(), null);
  assert.ok(!unused.state.calls.includes("eth_getLogs"));
});

test("a payment sent from the operator's other account is found, and blocks a second one until it is safe", async () => {
  const other = reader();
  other.state.record = 0n;
  other.state.other = (135n << 8n) | 1n;
  other.state.logs = [paidLog(stranger, "0x0"), paidLog(p.operatorWallet)];
  const proof = await other.read();
  assert.equal(proof?.account, p.operatorWallet);
  assert.deepEqual(proof?.paid, {
    token: p.token,
    recipient,
    amountAtomic: "180000",
  });

  const pending = reader();
  pending.state.record = 0n;
  pending.state.otherLatest = (201n << 8n) | 1n;
  await assert.rejects(pending.read(), /reward_payment_other_account/);

  // The payout account can still pay after the other account cancels.
  const cancelled = reader();
  cancelled.state.record = 0n;
  cancelled.state.other = (135n << 8n) | 2n;
  assert.equal(await cancelled.read(), null);
});

test("a payment is refused when the contract, record, event, receipt or chain does not agree", async () => {
  const cases: [
    string,
    RegExp,
    (state: ReturnType<typeof reader>["state"]) => void,
  ][] = [
    ["other code", /code_changed/, (s) => (s.code = "0x6002")],
    ["no code", /code_changed/, (s) => (s.code = "0x")],
    [
      "unknown status",
      /record_invalid/,
      (s) => (s.record = (135n << 8n) | 3n),
    ],
    [
      "block after safe",
      /record_invalid/,
      (s) => (s.record = (201n << 8n) | 1n),
    ],
    [
      "cancelled record with a Paid event",
      /receipt_changed/,
      (s) => (s.record = (135n << 8n) | 2n),
    ],
    [
      "paid record with a Cancelled event",
      /receipt_changed/,
      (s) => (s.logs = [cancelledLog()]),
    ],
    ["no event", /event_not_unique/, (s) => (s.logs = [])],
    [
      "two events",
      /event_not_unique/,
      (s) => (s.logs = [paidLog(), paidLog(p.payoutWallet, "0x2")]),
    ],
    [
      "only another account's event",
      /event_not_unique/,
      (s) => (s.logs = [paidLog(stranger)]),
    ],
    ["event not in receipt", /receipt_changed/, (s) => (s.receiptLogs = [])],
    [
      "lookalike contract in receipt",
      /receipt_changed/,
      (s) => (s.receiptLogs = [{ ...paidLog(), address: stranger }]),
    ],
    [
      "another payer in receipt",
      /receipt_changed/,
      (s) => (s.receiptLogs = [paidLog(stranger)]),
    ],
    [
      "failed transaction",
      /receipt_changed/,
      (s) => (s.receiptStatus = "0x0"),
    ],
    ["reorganized", /reorged/, (s) => (s.reorgAfter = 1)],
  ];
  for (const [name, expected, change] of cases) {
    const r = reader();
    change(r.state);
    await assert.rejects(r.read(), expected, name);
  }
  await assert.rejects(reader().read("136"), /predates_payment/);
  const old = (((0x5052n << 176n) | 17n) << 64n).toString();
  await assert.rejects(reader().read("101", old), /namespace_invalid/);
  for (const missing of [
    { ...pin, address: `0x${"00".repeat(20)}` },
    { ...pin, runtimeHash: `0x${"00".repeat(32)}` },
  ]) {
    const r = reader();
    await assert.rejects(r.read("101", raw, missing), /not_deployed/);
    assert.deepEqual(r.state.calls, []);
  }
});
