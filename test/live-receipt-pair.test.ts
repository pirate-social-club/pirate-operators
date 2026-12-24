import assert from "node:assert/strict";
import test from "node:test";
import { batchCall, batchCreatedTopic, request, validate, type Order } from "../services/community-live-receipt.ts";
import type { ReadRpc } from "../services/live-chain-read.ts";
import { readLiveReceiptPair } from "../services/live-receipt-pair.ts";

// One empty result can hide a purchase. Two individually valid observations
// can disagree on inclusion or event data. A faster head cannot finalize a pin.
// Synthetic order and event amounts follow live-chain-read.test.ts.
const hex = (digit: string, bytes = 32) => "0x" + digit.repeat(2 * bytes);
const order: Order = {
  community: hex("1"),
  setup: hex("2"),
  order: hex("3"),
  owner: hex("4", 20),
  payer: hex("5", 20),
  first: 16,
  last: 31,
  depth: 21,
  bucketDepth: 16,
  pricePerBlock: "209528",
  perChunk: "28965150720",
  total: "60744323762749440",
};
const { batch, buy } = request(order);
const pin = hex("a");
const quantity = (n: number) => "0x" + n.toString(16);

function view({
  finalized = 21,
  finalHash = hex(finalized.toString(16).slice(-1)),
  hash = pin,
  blockHash = hex("b"),
  index = 1,
  logIndex = 3,
  normalized = "6be752001",
  hits = 1,
  chain = "0x64",
  missing = false,
} = {}) {
  const location = { blockNumber: "0x14", blockHash, transactionIndex: quantity(index) };
  const event = {
    ...location,
    transactionHash: hash,
    address: buy.to,
    topics: [batchCreatedTopic, batch],
    removed: false,
    logIndex: quantity(logIndex),
    data:
      "0x" +
      ["d7cea400000000", normalized, order.owner.slice(2), "15", "10", "1"]
        .map((s) => s.padStart(64, "0"))
        .join(""),
  };
  const block = {
    number: location.blockNumber,
    hash: blockHash,
    transactions: index === 1 ? [hex("c"), hash] : [hash, hex("c")],
  };
  const methods: string[] = [];
  const rpc: ReadRpc = async (method, params) => {
    methods.push(method);
    switch (method) {
      case "eth_chainId":
        return chain;
      case "eth_call":
        assert.deepEqual(params, [batchCall(order), "latest"]);
        return "0x" + (hits ? [order.owner.slice(2), "15", "10", "1", normalized, "14"] : Array(6).fill("0"))
          .map((s: string) => s.padStart(64, "0")).join("");
      case "eth_getLogs":
        return Array(hits).fill(event);
      case "eth_getTransactionByHash":
        assert.deepEqual(params, [hash]);
        return {
          ...location,
          hash,
          chainId: chain,
          from: order.payer,
          to: buy.to,
          input: buy.data,
          value: "0x0",
        };
      case "eth_getTransactionReceipt":
        assert.deepEqual(params, [hash]);
        return missing
          ? null
          : { ...location, transactionHash: hash, from: order.payer, to: buy.to, status: "0x1", logs: [event] };
      case "eth_getBlockByNumber":
        if (params[0] !== "finalized" || finalized === 20) return block;
        return { number: quantity(finalized), hash: finalHash, transactions: [] };
    }
  };
  return { rpc, methods };
}

test("different heads use the lower watermark regardless of reader order", async () => {
  for (const finalized of [19, 20, 21]) {
    const slow = view({ finalized }).rpc;
    const fast = view({ finalized: 25 }).rpc;
    for (const pair of [
      [slow, fast],
      [fast, slow],
    ] as const) {
      const result = await readLiveReceiptPair(pair, order, null);
      assert.ok(result);
      assert.equal(result.chain.finalized, finalized);
      assert.equal(result.tx.hash, pin);
      assert.equal(validate(order, result).state, finalized < 20 ? "pending" : "paid_hold");
    }
  }
});

test("a provider that keeps an early answer agrees with one that does not", async () => {
  const early: ReadRpc = async (method, params) => {
    const result = await view().rpc(method, params);
    return method === "eth_getTransactionByHash"
      ? { ...(result as object), blockHash: null, blockNumber: null, transactionIndex: null }
      : result;
  };
  for (const pinned of [null, pin])
    assert.deepEqual(
      await readLiveReceiptPair([early, view().rpc], order, pinned),
      await readLiveReceiptPair([view().rpc, view().rpc], order, pinned),
    );
});

test("only two empty discoveries return null", async () => {
  const empty = view({ hits: 0 }).rpc;
  assert.equal(await readLiveReceiptPair([empty, view({ hits: 0 }).rpc], order, null), null);
  for (const pair of [
    [empty, view().rpc],
    [view().rpc, empty],
  ] as const)
    await assert.rejects(readLiveReceiptPair(pair, order, null), /receipt_disagreement/);
});

test("reject conflicting valid views even before finality", async () => {
  for (const change of [
    { hash: hex("9") },
    { blockHash: hex("8") },
    { index: 0 },
    { logIndex: 4 },
    { normalized: "6be752002" },
    { finalHash: hex("7") },
  ]) {
    const a = view({ finalized: 19 }),
      b = view({ finalized: 19, ...change });
    await assert.rejects(readLiveReceiptPair([a.rpc, b.rpc], order, null), /receipt_disagreement/);
  }
});

test("reject ambiguous discovery, wrong network, provider failure and repeated reader", async () => {
  const good = view().rpc;
  const unavailable: ReadRpc = async () => {
    throw new Error("unavailable");
  };
  for (const other of [view({ hits: 2 }).rpc, view({ chain: "0x1" }).rpc, unavailable, good])
    await assert.rejects(readLiveReceiptPair([good, other], order, null));
  await assert.rejects(readLiveReceiptPair([unavailable, view({ hits: 0 }).rpc], order, null));
});

test("pins require both finalized receipts and never rediscover", async () => {
  const a = view({ finalized: 25 }),
    b = view({ finalized: 20 });
  const result = await readLiveReceiptPair([a.rpc, b.rpc], order, pin);
  assert.equal(result.chain.finalized, 20);
  assert.equal(validate(order, result).state, "paid_hold");
  const failures = [view({ missing: true }), view({ finalized: 19 }), view({ logIndex: 4 })];
  for (const other of failures) await assert.rejects(readLiveReceiptPair([a.rpc, other.rpc], order, pin));
  for (const reader of [a, b, ...failures]) {
    assert.ok(!reader.methods.includes("eth_getLogs"));
    assert.ok(!reader.methods.includes("eth_call"));
  }
});
