import assert from "node:assert/strict";
import test from "node:test";
import { keccak256, toFunctionSelector, type Hex } from "viem";
import {
  request,
  validate,
  type Order,
} from "../services/community-live-receipt.ts";
import { readLiveChain, type ReadRpc } from "../services/live-chain-read.ts";

// Discovery can be ambiguous, stale or forged. A pin can lose finality.
// Even a coherent receipt can describe the wrong call, terms, chain or fork.
const hex = (digit: string, bytes = 32) => "0x" + digit.repeat(bytes * 2);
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
const word = (s: string) => s.slice(2).padStart(64, "0");
const batch = keccak256(("0x" + word(order.payer) + word(order.order)) as Hex);
const buy = {
  chainId: "0x64",
  from: order.payer,
  to: "0x45a1502382541cd610cc9068e88727426b696293",
  value: "0x0",
  data:
    "0x5239af71" +
    [order.owner, "0x6be752000", "0x15", "0x10", order.order, "0x1"]
      .map(word)
      .join(""),
};
const created =
  "0x9b088e2c89b322a3c1d81515e1c88db3d386d022926f0e2d0b9b5813b7413d58";
const hash = hex("a");

const quantity = (n: number) => "0x" + n.toString(16);
const unpaid = "0x" + "0".repeat(384);
const stored = (height: number, [owner, depth, bucket, immutable] = [order.owner, "15", "10", "1"]) =>
  "0x" + [owner!.replace("0x", ""), depth!, bucket!, immutable!, "6be752001", height.toString(16)]
    .map((s) => s.padStart(64, "0")).join("");

function fixture(height = 20) {
  const location = {
    blockNumber: quantity(height),
    blockHash: hex("b"),
    transactionIndex: "0x1",
  };
  const event = {
    ...location,
    transactionHash: hash,
    address: buy.to,
    topics: [created, batch],
    logIndex: "0x3",
    removed: false,
    data:
      "0x" +
      ["d7cea400000000", "6be752001", order.owner.slice(2), "15", "10", "1"]
        .map((word) => word.padStart(64, "0"))
        .join(""),
  };
  const hits = [structuredClone(event)];
  const tx = {
    ...location,
    hash,
    chainId: "0x64",
    from: order.payer,
    to: buy.to,
    value: "0x0",
    input: buy.data,
  };
  const receipt = {
    ...location,
    transactionHash: hash,
    from: order.payer,
    to: buy.to,
    status: "0x1",
    logs: [event],
  };
  const contract = { batch: stored(height) };
  const block = {
    number: quantity(height),
    hash: hex("b"),
    transactions: [hex("c"), hash],
  };
  const finalized = {
    number: quantity(height + 1),
    hash: hex("d"),
    transactions: [] as string[],
  };
  const methods: string[] = [];
  const rpc: ReadRpc = async (method, params) => {
    methods.push(method);
    switch (method) {
      case "eth_chainId":
        assert.deepEqual(params, []);
        return "0x64";
      case "eth_call":
        assert.deepEqual(params, [
          { to: buy.to, data: toFunctionSelector("batches(bytes32)") + batch.slice(2) },
          "latest",
        ]);
        return contract.batch;
      case "eth_getLogs":
        assert.deepEqual(params, [
          {
            address: buy.to,
            topics: [created, batch],
            fromBlock: quantity(height),
            toBlock: quantity(height),
          },
        ]);
        return hits;
      case "eth_getTransactionByHash":
        assert.deepEqual(params, [hash]);
        return tx;
      case "eth_getTransactionReceipt":
        assert.deepEqual(params, [hash]);
        return receipt;
      case "eth_getBlockByNumber":
        if (params[0] === "finalized") {
          assert.deepEqual(params, ["finalized", false]);
          return finalized;
        }
        assert.deepEqual(params, [quantity(height), false]);
        return block;
      default:
        assert.fail("unexpected RPC method");
    }
  };
  return { rpc, methods, contract, hits, tx, receipt, event, block, finalized };
}

test("discovery reads one batch and searches only the block that created it", async () => {
  const f = fixture();
  f.contract.batch = unpaid;
  assert.equal(await readLiveChain(f.rpc, order, null), null);
  assert.deepEqual(f.methods, ["eth_chainId", "eth_call", "eth_chainId"]);
  // The last quoted block is 31. A payment mined at any later time still counts.
  for (const height of [16, 31, 32, 50_000_000]) {
    const paid = await readLiveChain(fixture(height).rpc, order, null);
    assert.ok(paid);
    assert.equal(paid.receipt.blockNumber, height);
    assert.equal(validate(order, paid).state, "paid_hold");
  }
  // A batch created before the quote cannot belong to it.
  await assert.rejects(readLiveChain(fixture(15).rpc, order, null), /invalid_chain_read/);
});

test("an empty lookup never hides a provider error or chain change", async () => {
  for (const mode of ["error", "malformed", "changed"]) {
    const f = fixture();
    const rpc: ReadRpc = async (method, params) => {
      if (method === "eth_call") {
        if (mode === "error") throw new Error("provider_unavailable");
        return mode === "changed" ? unpaid : "0x";
      }
      if (method === "eth_chainId" && f.methods.length) return "0x1";
      return f.rpc(method, params);
    };
    await assert.rejects(
      readLiveChain(rpc, order, null),
      mode === "error" ? /provider_unavailable/ : mode === "changed" ? /invalid_chain_read/ : /batch/,
    );
  }
});

test("exact discovery returns only chain evidence, including pending purchases", async () => {
  const f = fixture();
  f.finalized.number = "0x13";
  Object.assign(f.receipt, { bee: { healthy: true } });
  const pending = await readLiveChain(f.rpc, order, null);
  assert.ok(pending);
  assert.deepEqual(validate(order, pending), { state: "pending" });
  assert.equal("bee" in pending, false);
  assert.equal(pending.receipt.logs[0].logIndex, 3);
  assert.equal(pending.chain.finalized, 19);
  assert.ok(f.methods.includes("eth_getLogs"));
  Object.assign(f.finalized, f.block);
  const paid = await readLiveChain(f.rpc, order, null);
  assert.ok(paid);
  assert.equal(validate(order, paid).state, "paid_hold");
  assert.equal("bee" in paid, false);
});

test("a durable pin bypasses discovery but rechecks inclusion and finality on every read", async () => {
  const f = fixture();
  f.hits.length = 0;
  assert.equal(
    validate(order, await readLiveChain(f.rpc, order, hash)).state,
    "paid_hold",
  );
  f.finalized.number = "0x13";
  await assert.rejects(readLiveChain(f.rpc, order, hash), /finality_regressed/);
  f.finalized.number = "0x15";
  f.block.transactions.reverse();
  await assert.rejects(readLiveChain(f.rpc, order, hash));
  assert.ok(!f.methods.includes("eth_getLogs") && !f.methods.includes("eth_call"));
});

test("invalid pins and oversized discovery windows never reach RPC", async () => {
  const f = fixture();
  for (const pin of ["", "0x1234", hex("0")])
    await assert.rejects(readLiveChain(f.rpc, order, pin));
  await assert.rejects(
    readLiveChain(f.rpc, { ...order, last: order.first + 2048 }, null),
  );
  assert.deepEqual(f.methods, []);
});

const failures: Record<string, (f: ReturnType<typeof fixture>) => void> = {
  "malformed candidate topics": (f) => {
    Object.assign(f.hits[0], { topics: null });
  },
  "duplicate candidate": (f) => f.hits.push(f.hits[0]),
  "stored batch without its event": (f) => void f.hits.pop(),
  "stored batch of another owner": (f) => {
    f.contract.batch = stored(20, [order.payer, "15", "10", "1"]);
  },
  "stored batch of another depth": (f) => {
    f.contract.batch = stored(20, [order.owner, "16", "10", "1"]);
  },
  "stored batch of another bucket depth": (f) => {
    f.contract.batch = stored(20, [order.owner, "15", "11", "1"]);
  },
  "mutable stored batch": (f) => {
    f.contract.batch = stored(20, [order.owner, "15", "10", "0"]);
  },
  "wrong batch": (f) => {
    f.hits[0].topics[1] = hex("9");
  },
  "removed candidate": (f) => {
    f.hits[0].removed = true;
  },
  "different log": (f) => {
    f.hits[0].logIndex = "0x4";
  },
  "different valid normalization": (f) => {
    f.hits[0].data = f.event.data.slice(0, 129) + "4" + f.event.data.slice(130);
  },
  "wrong terms in both sources": (f) => {
    f.hits[0].data = f.event.data = f.event.data.slice(0, -1) + "0";
  },
  "wrong transaction chain": (f) => {
    f.tx.chainId = "0x1";
  },
  "wrong receipt chain": (f) => Object.assign(f.receipt, { chainId: "0x1" }),
  "substituted transaction": (f) => {
    f.tx.hash = hex("9");
  },
  "wrong calldata": (f) => {
    f.tx.input = "0x";
  },
  "noncanonical value": (f) => {
    f.tx.value = "0x00";
  },
  "different transaction block": (f) => {
    f.tx.blockHash = hex("9");
  },
  "reverted receipt": (f) => {
    f.receipt.status = "0x0";
  },
  "wrong receipt sender": (f) => {
    f.receipt.from = order.owner;
  },
  "wrong receipt transaction": (f) => {
    f.receipt.transactionHash = hex("9");
  },
  "wrong log block": (f) => {
    f.event.blockNumber = "0x15";
  },
  "wrong log transaction": (f) => {
    f.event.transactionHash = hex("9");
  },
  "wrong transaction index": (f) => {
    f.receipt.transactionIndex = "0x0";
  },
  "noncanonical log index": (f) => {
    f.event.logIndex = "0x03";
  },
  "duplicate event": (f) =>
    f.receipt.logs.push({ ...f.event, logIndex: "0x4" }),
  "wrong canonical height": (f) => {
    f.block.number = "0x15";
  },
  reorg: (f) => {
    f.block.hash = hex("9");
  },
  "conflicting finalized hash": (f) => {
    f.finalized.number = "0x14";
  },
  "unsafe finalized height": (f) => {
    f.finalized.number = "0x20000000000000";
  },
};
for (const [reason, change] of Object.entries(failures)) {
  test("rejects " + reason, async () => {
    const f = fixture();
    change(f);
    await assert.rejects(
      readLiveChain(f.rpc, order, null),
      /invalid_chain_read|transaction|status_or_window|event_count|terms|batch/,
    );
  });
}

test("rejects a wrong network, a network change or a missing receipt", async () => {
  for (const failAt of [1, 2, 0]) {
    const f = fixture();
    let checks = 0;
    const rpc: ReadRpc = async (method, params) => {
      if (method === "eth_chainId" && ++checks === failAt) return "0x1";
      if (method === "eth_getTransactionReceipt" && !failAt) return null;
      return f.rpc(method, params);
    };
    await assert.rejects(readLiveChain(rpc, order, hash), /invalid_chain_read/);
  }
});

test("matches the quoted price, contract call and ledger independently, then resumes only the exact purchase", async () => {
  const f = fixture();
  const quote = request(order);
  assert.equal(quote.xBZZ, "6.0744323762749440");
  assert.deepEqual(quote.buy, buy);
  assert.equal(quote.batch, batch);
  assert.equal(quote.approve.to, "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da");
  assert.equal(
    quote.approve.data,
    "0x095ea7b3" + word(buy.to) + word("0xd7cea400000000"),
  );
  const observation = await readLiveChain(f.rpc, order, null);
  assert.ok(observation);
  const paid = validate(order, observation);
  assert.equal(paid.state, "paid_hold");
  const bee = {
    owner: order.owner,
    healthy: true,
    peers: 2,
    syncedBlock: 30,
    stamp: {
      batchID: batch.slice(2),
      usable: true,
      exists: true,
      immutableFlag: true,
      depth: 21,
      bucketDepth: 16,
      batchTTL: 345600,
      utilization: 14,
      utilizationRatio: 14 / 32,
    },
  };
  const ready = { ...observation, bee };
  assert.equal(validate(order, ready).state, "claimable");
  assert.equal(validate(order, ready, paid.claim).state, "resume");
  for (const delta of [
    { community: hex("6") },
    { setup: hex("7") },
    { tx: hex("8") },
    { logIndex: 1 },
    { pricePerBlock: "209529" },
    { blockHash: hex("9") },
  ])
    assert.throws(
      () => validate(order, ready, { ...paid.claim, ...delta }),
      /claim_conflict/,
    );
  for (const delta of [
    { batchID: hex("6") },
    { usable: false },
    { immutableFlag: false },
    { batchTTL: -1 },
    { utilization: 29, utilizationRatio: 29 / 32 },
    { bucketUpperBound: 64 },
  ]) {
    const result = validate(
      order,
      { ...observation, bee: { ...bee, stamp: { ...bee.stamp, ...delta } } },
      paid.claim,
    );
    assert.equal(result.state, "paid_hold");
    assert.deepEqual(result.claim, paid.claim);
  }
  // Less than 72 hours of replay plus one day cannot start a broadcast. Only a
  // complete reading of this exact stamp proves it. Anything else stays held.
  const lifetime = (stamp: object, node: object = {}) => validate(
    order,
    { ...observation, bee: { ...bee, ...node, stamp: { ...bee.stamp, ...stamp } } },
    paid.claim,
  );
  for (const batchTTL of [345599, 86400, 0]) {
    const result = lifetime({ batchTTL });
    assert.equal(result.state, "paid_short");
    assert.deepEqual("claim" in result && result.claim, paid.claim);
  }
  for (const stamp of [
    { batchTTL: -1 }, { batchTTL: 0.5 }, { batchTTL: NaN }, { exists: false },
    { batchID: hex("6") }, { depth: 20 }, { bucketDepth: 17 }, { immutableFlag: false },
  ]) assert.equal(lifetime({ batchTTL: 345599, ...stamp }).state, "paid_hold");
  for (const node of [
    { owner: order.payer }, { healthy: false }, { peers: 0 }, { syncedBlock: 29 },
  ]) assert.equal(lifetime({ batchTTL: 345599 }, node).state, "paid_hold");
  assert.throws(
    () =>
      validate(
        order,
        { ...ready, chain: { ...ready.chain, finalized: 19 } },
        paid.claim,
      ),
    /finality_regressed/,
  );
});

test("the same terms purchased by another payer cannot take over a reservation", async () => {
  const f = fixture();
  const observation = await readLiveChain(f.rpc, order, null);
  assert.ok(observation);
  const first = validate(order, observation);
  assert.equal(first.state, "paid_hold");
  const second = { ...order, payer: hex("6", 20) };
  const alternate = keccak256(
    ("0x" + word(second.payer) + word(order.order)) as Hex,
  );
  assert.notEqual(alternate, batch);
  f.receipt.from = f.tx.from = second.payer;
  f.event.topics[1] = alternate;
  await assert.rejects(readLiveChain(f.rpc, order, hash), /transaction/);
  const alternateHash = hex("e");
  f.tx.hash =
    f.receipt.transactionHash =
    f.event.transactionHash =
      alternateHash;
  f.block.transactions[1] = alternateHash;
  const alternateRpc: ReadRpc = async (method, params) => {
    if (
      method === "eth_getTransactionByHash" ||
      method === "eth_getTransactionReceipt"
    ) {
      assert.deepEqual(params, [alternateHash]);
      return method === "eth_getTransactionByHash" ? f.tx : f.receipt;
    }
    return f.rpc(method, params);
  };
  const observed = await readLiveChain(alternateRpc, second, alternateHash);
  assert.throws(
    () => validate(second, observed, first.claim),
    /claim_conflict/,
  );
});

test("checkout requires eight nominal days at the pinned price before offering a wallet call", () => {
  for (const blocks of [
    1n,
    17280n,
    3n * 17280n,
    7n * 17280n,
    138239n,
    138241n,
  ]) {
    const per = BigInt(order.pricePerBlock) * blocks;
    assert.throws(
      () =>
        request({
          ...order,
          perChunk: String(per),
          total: String(per * 2097152n),
        }),
      /quote_duration/,
    );
  }
  for (const pricePerBlock of ["0", "01", "209529", ""]) {
    assert.throws(() => request({ ...order, pricePerBlock }));
  }
  assert.throws(() => request({ ...order, last: order.first + 2048 }));
});

test("malformed event evidence returns a validation error", async () => {
  const f = fixture();
  const observed = await readLiveChain(f.rpc, order, hash);
  Object.assign(observed.receipt.logs[0], { topics: null });
  assert.throws(() => validate(order, observed), /invalid_evidence/);
});

test("inconsistent and overflowing quotes fail before any reads", async () => {
  const f = fixture();
  for (const delta of [
    { order: hex("0") },
    { payer: order.owner },
    { total: "4194305" },
    { depth: 22 },
    { perChunk: "02" },
    { first: 32 },
    { order: hex("3") + "\n" },
    { total: String(2n ** 256n) },
  ])
    await assert.rejects(readLiveChain(f.rpc, { ...order, ...delta }, null));
  assert.deepEqual(f.methods, []);
});

// A node can answer before the block is closed, and its cache can keep that
// answer: the payment is then in the chain, and the transaction alone does not
// say where. A receipt, log or block without its hash is only not ready.
test("an early answer for the transaction leaves the place to the receipt and the block", async () => {
  const early = hex("f");
  const normal = await readLiveChain(fixture().rpc, order, null);
  for (const stale of [
    { blockHash: early },
    { blockHash: null },
    { blockHash: null, blockNumber: null, transactionIndex: null },
  ]) {
    for (const pin of [null, hash]) {
      const f = fixture();
      Object.assign(f.tx, stale);
      assert.deepEqual(await readLiveChain(f.rpc, order, pin as string), normal);
    }
    const moved = fixture();
    Object.assign(moved.tx, stale);
    moved.block.transactions.reverse();
    await assert.rejects(readLiveChain(moved.rpc, order, null), /invalid_chain_read/);
  }
  for (const wrong of [{ blockNumber: "0x15" }, { transactionIndex: "0x0" }]) {
    const f = fixture();
    Object.assign(f.tx, { blockHash: early }, wrong);
    await assert.rejects(readLiveChain(f.rpc, order, null), /invalid_chain_read/);
  }
  // Everything carries the placeholder, so everything agrees and nothing is proved.
  const f = fixture();
  for (const item of [f.tx, f.receipt, f.event, f.hits[0]!]) item.blockHash = early;
  f.block.hash = early;
  await assert.rejects(readLiveChain(f.rpc, order, null), /invalid_chain_read/);
});
