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
// than the payment, and a chain that reorganizes during the read. For a payment
// from another account: read as unpaid or as cancelled, a copy with another token,
// amount or recipient read as paid, one above the safe block missed, and a failed
// or oversized search read as nothing found.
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
const paidLog = (
  payer: string = p.payoutWallet,
  logIndex = "0x1",
  { token = p.token, amount = 180000n } = {},
) =>
  log(
    logIndex,
    encodeEventTopics({
      abi: payOnceAbi,
      eventName: "Paid",
      args: { payer: payer as Hex, id, recipient },
    }),
    encodeAbiParameters(
      [{ type: "address" }, { type: "uint256" }],
      [token as Hex, amount],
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
    others: {} as Record<string, bigint>,
    latest: 200n,
    safe: 200n,
    moveAfter: undefined as [number, bigint] | undefined,
    maxSpan: Infinity,
    searchError: undefined as string | undefined,
    failOnce: undefined as [bigint, string] | undefined,
    searched: [] as [bigint, bigint][],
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
              const n = args[0] === "safe" ? state.safe : BigInt(args[0] as string);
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
              assert.equal(BigInt(args[1] as string), state.safe);
              return state.code;
            case "eth_call": {
              const call = args[0] as { to: string; data: string };
              assert.equal(call.to.toLowerCase(), pin.address);
              const records = { [p.payoutWallet]: state.record, ...state.others };
              const payer = Object.keys(records).find(
                (account) =>
                  call.data ===
                  encodeFunctionData({
                    abi: payOnceAbi,
                    functionName: "records",
                    args: [account as Hex, id],
                  }),
              );
              assert.ok(payer);
              // Older state is never needed, so a pruned node is enough.
              assert.equal(BigInt(args[1] as string), state.safe);
              return encodeAbiParameters([{ type: "uint256" }], [records[payer]!]);
            }
            case "eth_blockNumber":
              return `0x${state.latest.toString(16)}`;
            case "eth_getLogs": {
              const filter = args[0] as {
                address: string;
                fromBlock: string;
                toBlock: string;
                topics?: (string | string[] | null)[];
              };
              assert.equal(filter.address.toLowerCase(), pin.address);
              // Only the search names one event. The later read of one block lists both.
              if (typeof filter.topics?.[0] === "string") {
                const from = BigInt(filter.fromBlock),
                  to = BigInt(filter.toBlock);
                if (state.searchError) throw Error(state.searchError);
                if (state.failOnce?.[0] === from) {
                  const reason = state.failOnce[1];
                  state.failOnce = undefined;
                  throw Error(reason);
                }
                if (Number(to - from) >= state.maxSpan)
                  throw Error("block range too large");
                state.searched.push([from, to]);
                const logs = state.logs;
                // The block of the payment is replaced after this many reads.
                if (state.moveAfter?.[0] === state.searched.length)
                  state.logs = logs.map((entry) => ({ ...entry,
                    blockNumber: `0x${state.moveAfter![1].toString(16)}` as const }));
                return logs.filter(
                  (entry) =>
                    BigInt(entry.blockNumber) >= from &&
                    BigInt(entry.blockNumber) <= to &&
                    filter.topics!.every(
                      (topic, i) =>
                        topic === null || topic === (entry.topics as string[])[i],
                    ),
                );
              }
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
    read: (
      minimum = "101",
      id = raw,
      pinned: typeof pin | object = pin,
      terms: { recipient: string; amountAtomic: string } | null = null,
    ) =>
      readPaymentGuard(
        client,
        p,
        id,
        minimum,
        terms,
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

const terms = { recipient, amountAtomic: "180000" };
test("a payment from any other account is found, also after the payout account cancelled", async () => {
  for (const [record, own] of [
    [0n, []],
    [(150n << 8n) | 2n, [cancelledLog()]],
  ] as const) {
    const r = reader();
    r.state.record = record;
    r.state.others = { [stranger]: (135n << 8n) | 1n };
    r.state.logs = [...own, paidLog(stranger, "0x3")];
    const proof = await r.read("101", raw, pin, terms);
    assert.equal(proof?.account, stranger);
    assert.equal(proof?.logIndex, 3);
    assert.deepEqual(proof?.paid, { token: p.token, ...terms });
    assert.deepEqual(r.state.searched, [[101n, 200n]]);
  }

  // The payout account's own payment decides without a search.
  const own = reader();
  own.state.searchError = "not needed";
  assert.equal((await own.read("101", raw, pin, terms))?.account, p.payoutWallet);
});

test("a copy with another token, amount or recipient is not this payment", async () => {
  for (const [copy, asked] of [
    [paidLog(stranger, "0x1", { token: stranger }), terms],
    [paidLog(stranger, "0x1", { amount: 179999n }), terms],
    [paidLog(stranger), { ...terms, recipient: p.operatorWallet }],
  ] as const) {
    const r = reader();
    r.state.record = 0n;
    r.state.others = { [stranger]: (135n << 8n) | 1n };
    r.state.logs = [copy];
    assert.equal(await r.read("101", raw, pin, asked), null);
  }
});

test("a search splits a range that is too large, and refuses instead of finding nothing when it fails", async () => {
  const split = reader();
  split.state.record = 0n;
  split.state.others = { [stranger]: (135n << 8n) | 1n };
  split.state.logs = [paidLog(stranger)];
  split.state.maxSpan = 30;
  assert.equal(
    (await split.read("101", raw, pin, terms))?.account,
    stranger,
  );
  // Every block is searched once, with no gap.
  let next = 101n;
  for (const [from, to] of split.state.searched) {
    assert.equal(from, next);
    next = to + 1n;
  }
  assert.equal(next, 201n);

  for (const reason of ["block range too large", "unauthorized", "fetch failed"]) {
    const failed = reader();
    failed.state.record = 0n;
    failed.state.searchError = reason;
    await assert.rejects(
      failed.read("101", raw, pin, terms),
      /reward_payment_search_failed/,
    );
  }

  // Mined but not yet safe: neither paid nor free to pay again.
  const pending = reader();
  pending.state.record = 0n;
  pending.state.latest = 205n;
  pending.state.logs = [{ ...paidLog(stranger), blockNumber: "0xca" }];
  await assert.rejects(
    pending.read("101", raw, pin, terms),
    /reward_payment_other_account/,
  );
});

test("a payment cancelled weeks ago is searched in pieces of 10,000 blocks, and a piece that fails is asked again", async () => {
  const long = (safe: bigint) => {
    const r = reader();
    r.state.record = (150n << 8n) | 2n;
    r.state.others = { [stranger]: (135n << 8n) | 1n };
    r.state.logs = [cancelledLog(), paidLog(stranger, "0x3")];
    r.state.maxSpan = 10_000;
    r.state.safe = r.state.latest = safe;
    return r;
  };
  const one = long(10_100n);
  assert.equal((await one.read("101", raw, pin, terms))?.account, stranger);
  assert.deepEqual(one.state.searched, [[101n, 10_100n]]);

  const two = long(10_101n);
  assert.equal((await two.read("101", raw, pin, terms))?.account, stranger);
  assert.deepEqual(two.state.searched, [[101n, 10_100n], [10_101n, 10_101n]]);

  // Thirty days. One refusal in the middle no longer throws the search away.
  const weeks = long(2_600_100n);
  weeks.state.failOnce = [1_000_101n, "too many requests"];
  assert.equal((await weeks.read("101", raw, pin, terms))?.account, stranger);
  assert.equal(weeks.state.searched.length, 260);
  let next = 101n;
  for (const [from, to] of weeks.state.searched) {
    assert.equal(from, next);
    next = to + 1n;
  }
  assert.equal(next, 2_600_101n);
});

test("blocks above the safe one are read last and at once, so a payment that moves there is not missed", async () => {
  const moving = reader();
  moving.state.record = 0n;
  moving.state.safe = 10_050n;
  moving.state.latest = 10_110n;
  moving.state.maxSpan = 10_000;
  // First behind block 10,100, where a piece would end, then before it.
  moving.state.logs = [{ ...paidLog(stranger), blockNumber: "0x2779" }];
  moving.state.moveAfter = [1, 10_090n];
  await assert.rejects(moving.read("101", raw, pin, terms), /reward_payment_other_account/);
  assert.deepEqual(moving.state.searched, [[101n, 10_050n], [10_051n, 10_110n]]);

  // Too many blocks for one read is a refusal, never two reads.
  const wide = reader();
  wide.state.record = 0n;
  wide.state.latest = 10_201n;
  wide.state.maxSpan = 10_000;
  await assert.rejects(wide.read("101", raw, pin, terms), /reward_payment_search_failed/);
  assert.deepEqual(wide.state.searched, [[101n, 200n]]);

  // A payment prepared just now starts above the safe block.
  const fresh = reader();
  fresh.state.record = 0n;
  fresh.state.latest = 205n;
  assert.equal(await fresh.read("203", raw, pin, terms), null);
  assert.deepEqual(fresh.state.searched, [[203n, 205n]]);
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
