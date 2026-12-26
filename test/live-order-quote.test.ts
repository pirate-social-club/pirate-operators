// Offline only. Both transports serve synthetic headers and ABI words.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { toFunctionSelector } from "viem";
import { liveOrderQuote, LivePayerSmartAccount } from "../services/live-order-quote.ts";

const stamp = "0x45a1502382541cd610cc9068e88727426b696293";
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const oracle = "0x47eef336e7fe5bed98499a4696bce8f28c1b0a8b";
const scope = {
  communityId: "community",
  setupId: "setup",
  accountId: "host",
  hostWallet: "0x" + "1".repeat(40),
  owner: "0x" + "2".repeat(40),
  payer: "0x" + "3".repeat(40),
};
const word = (n: string | number | bigint) => "0x" + BigInt(n).toString(16).padStart(64, "0");
const block = { number: "0x1000", hash: word(1), timestamp: "0x100000" };
const ahead = { number: "0x1001", hash: word(2), timestamp: "0x100005" };
const at = 1_048_576_000;
const clock = () => at + 10_000;
const reads: [string, string, number | string][] = [
  [stamp, "bzzToken()", token],
  [token, "decimals()", 16],
  [oracle, "postageStamp()", stamp],
  [stamp, "paused()", 0],
  [oracle, "isPaused()", 0],
  [stamp, "expiredBatchesExist()", 0],
  [stamp, "lastPrice()", 209528],
  [oracle, "currentPrice()", 209528],
  [stamp, "minimumValidityBlocks()", 17280],
  [stamp, "minimumInitialBalancePerChunk()", 17280 * 209528],
  [stamp, "minimumBucketDepth()", 16],
];

type Header = Partial<typeof block> & { chainId?: string };
interface Changes {
  [key: string]: unknown;
  latest?: Header;
  header?: Header;
  pin?: Header;
  after?: Header;
}
function provider(changes: Changes = {}) {
  const common = { ...block, ...changes.header };
  const trace: string[] = [];
  let pins = 0,
    chains = 0;
  async function rpc(method: string, params: readonly unknown[]) {
    if (method === "eth_chainId") {
      assert.deepEqual(params, []);
      trace.push("chain");
      return ++chains === 1 ? (changes.initialChain ?? "0x64") : (changes.chain ?? "0x64");
    }
    if (method === "eth_getBlockByNumber") {
      const [tag] = params;
      assert.deepEqual(params, [tag, false]);
      assert.ok(typeof tag === "string");
      trace.push(tag);
      if (tag === "latest") return { ...common, ...changes.latest };
      assert.equal(tag, common.number);
      return { ...common, ...(++pins === 1 ? changes.pin : changes.after) };
    }
    if (method === "eth_getCode") {
      assert.deepEqual(params, [scope.payer, common.number]);
      trace.push("code");
      if (changes.fail === "code") throw new Error("upstream detail");
      return changes.code ?? "0x";
    }
    assert.equal(method, "eth_call");
    const [call, tag] = params;
    const { to, data } = call as { to: string; data: string };
    assert.equal(tag, common.number);
    const found = reads.find(([addr, s]) => to === addr && data === toFunctionSelector(s));
    assert.ok(found);
    const [, sig, value] = found;
    trace.push(sig);
    if (changes.fail === sig) throw new Error("upstream detail");
    return changes[sig] ?? word(value);
  }
  return { rpc, trace };
}

function deterministicOrders(t: TestContext) {
  let next = 0;
  t.mock.method(globalThis.crypto, "getRandomValues", (bytes: Uint8Array) => bytes.fill(++next));
}

const expected = {
  chainId: 100,
  pricePerBlock: "209528",
  perChunk: "28965150720",
  first: 4097,
  last: 6144,
  observedAtMs: at,
  expiresAtMs: at + 600_000,
};

for (const [scenario, left, right] of [
  ["heads match", {}, {}],
  ["the left provider lags", {}, { latest: ahead }],
  ["the right provider lags", { latest: ahead }, {}],
] as const) {
  test("pin and recheck all terms at the common height when " + scenario, async (t) => {
    deterministicOrders(t);
    const a = provider(left),
      b = provider(right);
    const quote = liveOrderQuote([a.rpc, b.rpc], clock);
    const untrusted = { ...scope, pricePerBlock: "1", first: 1, order: "untrusted" };
    const q = await quote(untrusted);
    for (const { trace } of [a, b]) {
      assert.deepEqual(trace.slice(0, 3), ["chain", "latest", block.number]);
      assert.deepEqual(trace.slice(3, -2).sort(), [...reads.map(([, sig]) => sig), "code"].sort());
      assert.deepEqual(trace.slice(-2), [block.number, "chain"]);
    }
    assert.deepEqual(q, { ...expected, order: "0x" + "01".repeat(32) });
    assert.equal((await quote(scope)).order, "0x" + "02".repeat(32));
  });
}

const invalid = /^Error: invalid_live_quote$/;
const rates = (n: number | bigint) => ({
  "lastPrice()": word(n),
  "currentPrice()": word(n),
  "minimumInitialBalancePerChunk()": word(17280n * BigInt(n)),
});
async function rejects(left: Changes, right: Changes, now = clock) {
  const quote = liveOrderQuote([provider(left).rpc, provider(right).rpc], now);
  await assert.rejects(quote(scope), invalid);
}

test("reject a reused transport, chain changes, conflicting pins and terms", async () => {
  const { rpc } = provider();
  await assert.rejects(liveOrderQuote([rpc, rpc], clock)(scope), invalid);
  for (const change of [
    { initialChain: "0x1" },
    { chain: "0x1" },
    { latest: { chainId: "0x1" } },
    { latest: { hash: word(2) } },
    { latest: { timestamp: "0xfffff" } },
    { latest: { ...ahead, hash: block.hash } },
    { latest: { ...ahead, timestamp: block.timestamp } },
    { pin: { hash: word(3) } },
    { pin: { number: ahead.number } },
    { latest: ahead, pin: { hash: word(3) } },
    { latest: ahead, pin: { timestamp: "0xfffff" } },
    { latest: ahead, after: { hash: word(3) } },
    { after: { number: ahead.number } },
    { after: { chainId: "0x1" } },
    { after: { hash: word(3) } },
    { after: { timestamp: "0xfffff" } },
    rates(209529),
    { "minimumValidityBlocks()": word(1), "minimumInitialBalancePerChunk()": word(209528) },
    { "minimumBucketDepth()": word(15) },
    { fail: "minimumValidityBlocks()" },
  ])
    await rejects({}, change);
});

test("agreement on a replacement block cannot override the lower latest header", async () => {
  const pin = { hash: word(3) };
  await rejects({ pin }, { latest: ahead, pin });
  const after = { hash: word(3) };
  await rejects({ after }, { latest: ahead, after });
});

test("check age through the final chain read, including the 60 second boundary", async (t) => {
  deterministicOrders(t);
  const a = provider(),
    b = provider({ latest: ahead });
  const quote = liveOrderQuote([a.rpc, b.rpc], () => at + 60_000);
  assert.deepEqual(await quote(scope), { ...expected, order: "0x" + "01".repeat(32) });

  // The higher head is still fresh when the common block expires.
  await rejects({}, { latest: ahead }, () => at + 60_001);
  const slow = provider({ latest: ahead });
  const now = () => (slow.trace.filter((item) => item === "chain").length === 2 ? at + 60_001 : clock());
  await assert.rejects(liveOrderQuote([slow.rpc, provider().rpc], now)(scope), invalid);
  assert.equal(slow.trace.at(-1), "chain");
  let time = clock();
  await rejects({}, {}, () => time--);
  await rejects({}, { latest: { ...ahead, timestamp: "0x100010" } });
});

test("reject invalid headers, unsafe windows or expiry, bad units and overflowing totals", async () => {
  for (const change of [
    { header: { timestamp: "0x100010" } },
    { header: { timestamp: "0xfff00" } },
    { header: { hash: word(0) } },
    { header: { number: "0x01000" } },
    { header: { number: "0x1fffffffffffff" } },
    { "bzzToken()": word(stamp) },
    { "decimals()": word(18) },
    { "postageStamp()": word(token) },
    { "paused()": word(1) },
    { "isPaused()": word(1) },
    { "expiredBatchesExist()": word(2) },
    { "currentPrice()": word(0) },
    { "paused()": "0x0" },
    { "minimumValidityBlocks()": word(0) },
    { "minimumValidityBlocks()": word(138241) },
    { "minimumBucketDepth()": word(17) },
    { "minimumInitialBalancePerChunk()": word(1) },
    rates(0),
    rates(1n << 220n),
  ])
    await rejects(change, change);
  const seconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
  const nearLimit = { header: { timestamp: "0x" + seconds.toString(16) } };
  await rejects(nearLimit, nearLimit, () => seconds * 1000);
});

test("expired batches allow a quote but both providers must agree on price and contract state", async () => {
  const backlog = { "expiredBatchesExist()": word(1) };
  const step = { "currentPrice()": word(209529) };
  const ask = (left: Changes, right: Changes, now = clock) =>
    liveOrderQuote([provider(left).rpc, provider(right).rpc], now)(scope);
  const duringCleanup = await ask(backlog, backlog);
  assert.equal(duringCleanup.pricePerBlock, "209528");
  assert.equal(duringCleanup.perChunk, String(209528n * 138240n));
  for (const change of [step, { ...backlog, ...step }])
    await assert.rejects(ask(change, change), {
      code: "live_quote_settling", status: 503, details: { waitingFor: "price_update" },
    });
  for (const change of [backlog, step]) {
    await rejects({}, change);
    await rejects(change, {});
    await rejects(change, { ...change, after: { hash: word(3) } });
    await rejects(change, { ...change, chain: "0x1" });
    await rejects(change, change, () => at + 60_001);
    for (const fault of [{ "paused()": word(1) }, { "isPaused()": word(1) }, { "minimumBucketDepth()": word(17) }])
      await rejects({ ...change, ...fault }, { ...change, ...fault });
  }
  await rejects(step, { "currentPrice()": word(209530) });
});

test("the validity floor for an outstanding order must cover the contract minimum", async () => {
  const minimum = (blocks: bigint) => ({
    "minimumValidityBlocks()": word(blocks),
    "minimumInitialBalancePerChunk()": word(blocks * 209528n),
  });
  const boundary = minimum(129600n);
  const q = await liveOrderQuote([provider(boundary).rpc, provider(boundary).rpc], clock)(scope);
  assert.equal(q.perChunk, expected.perChunk);
  const raised = minimum(129601n);
  await rejects(raised, raised);
});

test("prices above the safe integer range retain exact PLUR units", async (t) => {
  deterministicOrders(t);
  const price = 2n ** 53n + 1n;
  const quote = liveOrderQuote([provider(rates(price)).rpc, provider(rates(price)).rpc], clock);
  const q = await quote(scope);
  assert.equal(q.pricePerBlock, String(price));
  assert.equal(q.perChunk, String(price * 138240n));
});

test("an account with EIP-7702 delegated code is refused before quoting, and disagreements fail closed", async () => {
  const delegated = "0xef0100" + "ab".repeat(20);
  const step = { "currentPrice()": word(209529) };
  for (const code of [delegated, "0x6000"]) {
    const ask = (left: Changes, right: Changes) =>
      liveOrderQuote([provider(left).rpc, provider(right).rpc], clock)(scope);
    await assert.rejects(ask({ code }, { code }), (error: unknown) =>
      error instanceof LivePayerSmartAccount && error.code === "live_payer_smart_account" && error.status === 409);
    // Smart-account refusal outranks a price update so the payer never waits 90 s in vain.
    await assert.rejects(ask({ code, ...step }, { code, ...step }), {
      code: "live_payer_smart_account", status: 409,
    });
    // One provider alone, a fork, a wrong chain, or a paused contract still fails closed as invalid_live_quote.
    await rejects({ code }, {});
    await rejects({}, { code });
    await rejects({ code, chain: "0x1" }, { code, chain: "0x1" });
    await rejects({ code, "paused()": word(1) }, { code, "paused()": word(1) });
  }
  await rejects({ code: "0x0" }, { code: "0x0" });
  await rejects({ fail: "code" }, { fail: "code" });
});
