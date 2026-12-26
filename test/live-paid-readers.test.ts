import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, type Request as MiniflareRequest } from "miniflare";
import { toFunctionSelector } from "viem";
import { batchCall, batchCreatedTopic, request, validate, type Order } from "../services/community-live-receipt.ts";
import { livePaidReaders, type LiveIssuer, type LivePaidReaderOptions } from "../services/live-paid-readers.ts";

// Synthetic terms and event from the quote and pair suites. Stub only the wire,
// the local node and time. No application, writer or database is needed.
const left = "https://left.invalid/rpc", right = "https://right.invalid/rpc";
const hex = (digit: string, bytes = 32): `0x${string}` => `0x${digit.repeat(2 * bytes)}`;
const order: Order = {
  community: hex("1"), setup: hex("2"), order: hex("3"), owner: hex("4", 20), payer: hex("5", 20),
  first: 16, last: 31, depth: 21, bucketDepth: 16,
  pricePerBlock: "209528", perChunk: "28965150720", total: "60744323762749440",
};
const scope = {
  communityId: order.community, setupId: "setup", accountId: "host", hostWallet: hex("9", 20),
  owner: order.owner, payer: order.payer,
};
const { batch, buy } = request(order);
const pin = hex("a"), start = 1_048_576_000;
const head = { number: "0xf", timestamp: "0x100000", hash: hex("1") };
const where = { blockNumber: "0x14", blockHash: hex("b"), transactionIndex: "0x0" };
const event = {
  ...where, transactionHash: pin, address: buy.to, topics: [batchCreatedTopic, batch],
  removed: false, logIndex: "0x3",
  data: "0x" + ["d7cea400000000", "6be752001", order.owner.slice(2), "15", "10", "1"]
    .map((s) => s.padStart(64, "0")).join(""),
};
function healthy(): LiveIssuer {
  return {
    owner: order.owner, healthy: true, peers: 2, syncedBlock: 30,
    stamp: {
      batchID: batch.slice(2), exists: true, usable: true, immutableFlag: true,
      depth: 21, bucketDepth: 16, batchTTL: 345600, utilization: 16, utilizationRatio: 0.5,
    },
  };
}

const unpaid = "0x" + "0".repeat(384);
const isBatchRead = ({ method, params }: Call) => method === "eth_call" && params[1] === "latest" &&
  (params[0] as { data: string }).data === batchCall(order).data;

type Call = { id: number; method: string; params: unknown[]; jsonrpc: string };
const terms = new Map([
  ["bzzToken()", "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da"], ["decimals()", "16"],
  ["postageStamp()", buy.to], ["paused()", "0"], ["isPaused()", "0"], ["expiredBatchesExist()", "0"],
  ["lastPrice()", "209528"], ["currentPrice()", "209528"], ["minimumValidityBlocks()", "17280"],
  ["minimumInitialBalancePerChunk()", String(17280 * 209528)], ["minimumBucketDepth()", "16"],
].map(([sig, value]) => [toFunctionSelector(sig!), value!] as const));

function answer(call: Call) {
  const { method, params } = call;
  if (isBatchRead(call))
    return "0x" + [order.owner.slice(2), "15", "10", "1", "6be752001", "14"].map((s) => s.padStart(64, "0")).join("");
  switch (method) {
    case "eth_chainId": return "0x64";
    case "eth_getCode":
      assert.deepEqual(params, [order.payer, head.number]);
      return "0x";
    case "eth_getTransactionCount":
      return "0x5";
    case "eth_call": {
      assert.equal(params[1], head.number);
      const value = terms.get((params[0] as { data: `0x${string}` }).data);
      assert.ok(value);
      return "0x" + BigInt(value).toString(16).padStart(64, "0");
    }
    case "eth_getLogs": return [event];
    case "eth_getTransactionByHash":
      assert.deepEqual(params, [pin]);
      return { ...where, hash: pin, chainId: "0x64", from: order.payer, to: buy.to, input: buy.data, value: "0x0" };
    case "eth_getTransactionReceipt":
      assert.deepEqual(params, [pin]);
      return { ...where, transactionHash: pin, from: order.payer, to: buy.to, status: "0x1", logs: [event] };
    case "eth_getBlockByNumber":
      if (params[0] === "finalized") return { number: "0x15", hash: hex("d"), transactions: [] };
      if (params[0] === where.blockNumber)
        return { number: where.blockNumber, hash: where.blockHash, transactions: [pin] };
      assert.ok(params[0] === "latest" || params[0] === head.number);
      return head;
    default: assert.fail("unexpected method");
  }
}

test("workerd reads Bee and both quote providers without following redirects or sending the bearer to RPCs", async () => {
  const nodeUrl = "https://writer.invalid", token = "synthetic-node-credential";
  const { outputFiles } = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { livePaidReaders, paidLiveIssuer } from "./services/live-paid-readers.ts";
        export default { async fetch(req) {
          const issuer = paidLiveIssuer(${JSON.stringify({ nodeUrl, nodeAuthToken: token, paidOwner: order.owner })}, fetch);
          const { quote } = livePaidReaders({ endpoints: ${JSON.stringify([left, right])},
            getIssuer: issuer.getIssuer, now: () => ${start + 5000} });
          try {
            const path = new URL(req.url).pathname;
            if (path === "/quote")
              return Response.json(await quote(${JSON.stringify(scope)}));
            if (path === "/bindings") {
              await issuer.bindingsReady();
              return Response.json({ ok: true });
            }
            return Response.json(await issuer.getIssuer("${batch.slice(2)}"));
          } catch (error) {
            return Response.json({ error: error instanceof Error ? error.message : "failed" }, { status: 503 });
          }
        } };
      `,
    },
    bundle: true, write: false, platform: "browser", format: "esm", target: "es2024", external: ["node:*"],
  });
  const checkPath = "/pirate-writer/bindings-check";
  const bee: Record<string, unknown> = {
    "/health": { status: "ok" }, "/readiness": { status: "ready", version: "2.8.5-e7eff185", apiVersion: "9.3.0" },
    "/addresses": { ethereum: order.owner }, "/chainstate": { block: 30, chainTip: 31 },
    "/peers": { peers: [{}, {}] }, ["/stamps/" + batch.slice(2)]: healthy().stamp,
    [checkPath]: { schema: "pirate.bee-proxy-bindings-check/1", writable: true },
  };
  let redirect = "";
  const calls: string[] = [], unsafe: string[] = [];
  const mf = new Miniflare({
    modules: true, script: outputFiles[0]!.text,
    compatibilityDate: "2026-08-06", compatibilityFlags: ["nodejs_compat"],
    outboundService: async (req: MiniflareRequest) => {
      const { origin, pathname } = new URL(req.url);
      calls.push(req.url);
      const auth = req.headers.get("authorization");
      if (origin === nodeUrl && Object.hasOwn(bee, pathname)) {
        const expectedMethod = pathname === checkPath ? "POST" : "GET";
        if (auth !== "Bearer " + token || req.method !== expectedMethod) unsafe.push("writer");
      } else if (req.url === left || req.url === right) {
        if (auth || req.method !== "POST") unsafe.push("rpc");
      } else {
        unsafe.push("unexpected destination");
        return new Response(null, { status: 404 });
      }
      if (req.url === redirect) return Response.redirect("https://unexpected.invalid/", 307);
      if (origin === nodeUrl) {
        const reply = bee[pathname];
        return typeof reply === "function" ? (reply as () => Response)() : Response.json(reply);
      }
      const call = await req.json() as Call;
      return Response.json({ jsonrpc: "2.0", id: call.id, result: answer(call) });
    },
  });
  try {
    // Consume each Miniflare body before waiting for the other request.
    const get = async (path: string) => {
      const response = await mf.dispatchFetch("https://local.invalid/" + path);
      return { status: response.status, body: await response.text() };
    };
    const [issuer, quote] = await Promise.all([get("issuer"), get("quote")]);
    assert.deepEqual([issuer.status, quote.status], [200, 200]);
    assert.deepEqual(JSON.parse(issuer.body), healthy());
    const quoted = JSON.parse(quote.body) as { pricePerBlock: string };
    assert.equal(quoted.pricePerBlock, order.pricePerBlock);
    assert.ok(calls.includes(left) && calls.includes(right));
    for (redirect of [nodeUrl + "/addresses", left, right]) {
      const before = calls.length;
      assert.equal((await get(redirect.startsWith(nodeUrl) ? "issuer" : "quote")).status, 503);
      assert.ok(calls.slice(before).includes(redirect));
    }
    redirect = "";
    for (const status of ["starting", "unready", "broken"]) {
      bee["/readiness"] = { status };
      assert.equal((await get("issuer")).status, 503);
    }
    bee["/readiness"] = { status: "ok" };
    assert.equal((await get("issuer")).status, 200);
    bee["/health"] = { status: "ready" };
    assert.equal((await get("issuer")).status, 503);
    assert.equal((await get("bindings")).status, 200);
    for (const bad of [
      () => new Response(null, { status: 403 }),
      () => new Response(null, { status: 404 }),
      () => new Response(null, { status: 503 }),
      () => Response.redirect("https://unexpected.invalid/", 307),
      { schema: "pirate.bee-proxy-bindings-check/1", writable: false },
      { schema: "other", writable: true },
      { schema: "pirate.bee-proxy-bindings-check/1", writable: true, extra: 1 },
    ]) {
      bee[checkPath] = bad;
      const refused = await get("bindings");
      assert.deepEqual([refused.status, JSON.parse(refused.body)], [503, { error: "live_disk_unknown" }]);
    }
    assert.deepEqual(unsafe, []);
  } finally {
    await mf.dispose();
  }
});

function fixture() {
  const calls: (Call & { url: string })[] = [], batches: string[] = [];
  const state = {
    at: start + 5000,
    issuer: async (): Promise<LiveIssuer | null> => healthy(),
    view: (_url: string, call: Call): unknown => answer(call),
  };
  const endpoints: [string, string] = [left, right];
  const options: LivePaidReaderOptions = {
    endpoints, now: () => state.at,
    async getIssuer(id) {
      batches.push(id);
      return state.issuer();
    },
    async fetchImpl(url, init) {
      assert.ok(url === left || url === right);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "manual");
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      assert.deepEqual(init.headers, { "content-type": "application/json" });
      assert.ok(init.signal && !init.signal.aborted);
      const call: Call = JSON.parse(String(init.body));
      assert.equal(call.jsonrpc, "2.0");
      calls.push({ url, ...call });
      const result = await state.view(url, call);
      return Response.json({ jsonrpc: "2.0", id: call.id, result });
    },
  };
  return { ...livePaidReaders(options), state, calls, batches, endpoints, options };
}

const badQuote = /^Error: invalid_live_quote$/;
const unavailable = /^Error: live_order_unavailable$/;

test("concurrent quote and discovery have isolated ids, endpoints and order snapshots", async () => {
  const { quote, source, endpoints, calls, batches } = fixture();
  endpoints[0] = right;
  const q = { ...order };
  const scopeWithExtras = { ...scope, url: right, method: "ignored" };
  const both = Promise.all([quote(scopeWithExtras), source.observe(q, null)]);
  q.order = hex("7");
  const [terms, snapshot] = await both;
  assert.equal(terms.pricePerBlock, order.pricePerBlock);
  assert.equal(terms.first, order.first);
  assert.equal(terms.observedAtMs, start);
  assert.ok(snapshot);
  assert.equal(validate(order, snapshot).state, "claimable");
  assert.deepEqual(batches, [batch.slice(2)]);
  assert.equal(new Set(calls.map((c) => c.id)).size, calls.length);
  for (const url of [left, right]) {
    const reads = calls.filter((c) => c.url === url);
    assert.equal(reads.filter((c) => c.method === "eth_call" && !isBatchRead(c)).length, 11);
    assert.equal(reads.filter(isBatchRead).length, 1);
    assert.equal(reads.filter((c) => c.method === "eth_getLogs").length, 1);
  }
});

test("quote refuses a replacement after the terms and expiry during the last chain check", async () => {
  for (const change of ["fork", "slow"]) {
    const { quote, state } = fixture();
    let pins = 0, chains = 0;
    state.view = (url, c) => {
      if (url === right) {
        if (c.method === "eth_chainId" && ++chains === 2) state.at = start + 60_001;
        if (c.params[0] === head.number && ++pins === 2 && change === "fork")
          return { ...head, hash: hex("2") };
      }
      return answer(c);
    };
    await assert.rejects(quote(scope), badQuote);
    assert.equal(pins, 2);
    assert.equal(chains, change === "fork" ? 1 : 2);
  }
});

test("a wrong chain or individually valid but different quote terms fail closed", async () => {
  const { quote, source, state, batches } = fixture();
  state.view = (url, c) => url === right && c.method === "eth_chainId" ? "0x1" : answer(c);
  await assert.rejects(quote(scope), badQuote);
  await assert.rejects(source.observe(order, pin), unavailable);
  state.view = (url, c) => {
    if (url === right && c.method === "eth_call" &&
        (c.params[0] as { data: string }).data === toFunctionSelector("minimumBucketDepth()"))
      return "0x" + "f".padStart(64, "0");
    return answer(c);
  };
  await assert.rejects(quote(scope), badQuote);
  assert.deepEqual(batches, []);
});

test("only two misses return null, conflicting finalized views never reach Bee", async () => {
  const { source, state, batches } = fixture();
  state.view = (_, c) => isBatchRead(c) ? unpaid : answer(c);
  assert.equal(await source.observe(order, null), null);
  state.view = (url, c) => url === left && isBatchRead(c) ? unpaid : answer(c);
  await assert.rejects(source.observe(order, null), unavailable);
  state.view = (url, c) => url === right && c.params[0] === "finalized"
    ? { number: "0x15", hash: hex("e"), transactions: [] } : answer(c);
  await assert.rejects(source.observe(order, pin), unavailable);
  assert.deepEqual(batches, []);
});

test("a lagging peer keeps discovery pending and cannot verify a pin", async () => {
  const { source, state, batches, calls } = fixture();
  state.view = (url, c) => url === right && c.params[0] === "finalized"
    ? { number: "0x13", hash: hex("e"), transactions: [] } : answer(c);
  const s = await source.observe(order, null);
  assert.ok(s);
  assert.equal(validate(order, s).state, "pending");
  calls.length = 0;
  await assert.rejects(source.observe(order, pin), unavailable);
  assert.ok(!calls.some((c) => ["eth_getLogs", "eth_call"].includes(c.method)));
  assert.deepEqual(batches, []);
});

test("issuer outage leaves a pinnable claim and a pinned retry samples again", async () => {
  const { state, source, batches } = fixture();
  state.issuer = async () => { throw new Error("provider detail"); };
  const held = await source.observe(order, null);
  assert.ok(held);
  assert.equal(validate(order, held).state, "paid_hold");
  state.issuer = async () => healthy();
  const s = await source.observe(order, pin);
  assert.ok(s);
  const result = validate(order, s);
  assert.equal(result.state, "claimable");
  assert.equal(await source.checkLocal(result.claim, s), true);
  assert.deepEqual(batches, Array(3).fill(batch.slice(2)));
});

test("only both providers can prove that a stamp missing from Bee has expired", async () => {
  // Tuple and calls as read from both providers at the recorded expiry on December 20.
  const word = (n: bigint) => n.toString(16).padStart(64, "0");
  const normalized = 0x6be752001n, owner = BigInt(order.owner);
  const stored = (balance: bigint, holder = owner) =>
    "0x" + [holder, 21n, 16n, 1n, balance, 20n].map(word).join("");
  const removed = "0x" + word(0n).repeat(6);
  const { state, source, calls } = fixture();
  type View = { batch: unknown; out: bigint };
  async function observed(a: View, b: View = a) {
    state.view = (url, c) => {
      if (c.method !== "eth_call") return answer(c);
      const { to, data } = c.params[0] as { to: string; data: string };
      assert.equal(to, buy.to);
      assert.equal(c.params[1], "0x15", "the expiry is read at the finalized block");
      const view = url === left ? a : b;
      if (data === toFunctionSelector("currentTotalOutPayment()")) return "0x" + word(view.out);
      assert.equal(data, toFunctionSelector("batches(bytes32)") + batch.slice(2));
      return view.batch;
    };
    const s = await source.observe(order, pin);
    assert.ok(s);
    return validate(order, s).state;
  }
  state.issuer = async () => null;
  const expired = { batch: stored(normalized), out: normalized };
  assert.equal(await observed(expired), "paid_short");
  assert.equal(await observed({ batch: removed, out: normalized }), "paid_short");
  const funded = { batch: stored(normalized), out: normalized - 1n };
  for (const [a, b] of [
    [funded],
    [{ batch: stored(normalized + 1n), out: normalized }],
    [{ batch: removed, out: normalized - 1n }],
    [{ batch: stored(normalized, BigInt(order.payer)), out: normalized }],
    [{ batch: "0x", out: normalized }],
    [expired, funded],
    [funded, expired],
    [expired, { batch: removed, out: normalized }],
    [expired, { batch: null, out: normalized }],
  ] as [View, View?][]) assert.equal(await observed(a, b), "paid_hold");
  // A stamp Bee still reports is judged by that reading alone.
  state.issuer = async () => healthy();
  calls.length = 0;
  assert.equal(await observed(expired), "claimable");
  assert.ok(!calls.some((c) => c.method === "eth_call"));
});

test("a local change during pinning cannot reuse the initial ready view", async () => {
  const { state, source, batches } = fixture();
  const initial = healthy();
  initial.stamp.batchTTL += 100;
  state.issuer = async () => initial;
  const s = await source.observe(order, null);
  assert.ok(s);
  initial.stamp.usable = false;
  const result = validate(order, s);
  assert.equal(result.state, "claimable");
  const c = result.claim;
  assert.equal(await source.checkLocal({ ...c, batch: hex("8") }, s), false);
  assert.equal(batches.length, 1);
  const wrongBatch = healthy();
  wrongBatch.stamp.batchID = hex("8");
  for (const changed of [null, initial, wrongBatch, { ...healthy(), owner: order.payer }, healthy()]) {
    state.issuer = async () => changed;
    assert.equal(await source.checkLocal(c, s), false);
  }
  assert.deepEqual(batches, Array(6).fill(batch.slice(2)));
});

test("a block boundary during pinning preserves readiness without relaxing the minimum", async () => {
  const { state, source } = fixture();
  const first = healthy();
  first.stamp.batchTTL += 5;
  state.issuer = async () => first;
  const sample = await source.observe(order, pin);
  assert.ok(sample);
  const result = validate(order, sample);
  assert.equal(result.state, "claimable");
  state.at += 200;
  for (const elapsed of [1, 5, 6]) {
    const next = healthy();
    next.syncedBlock++;
    next.stamp.batchTTL += 5 - elapsed;
    state.issuer = async () => next;
    assert.equal(await source.checkLocal(result.claim, sample), elapsed <= 5);
  }
});

test("count chain and Bee latency, including a post-pin read crossing 60 seconds", async () => {
  const { state, source } = fixture();
  const before = state.at;
  state.view = (_, c) => {
    state.at = before + 100;
    return answer(c);
  };
  state.issuer = async () => {
    state.at += 100;
    return healthy();
  };
  const s = await source.observe(order, pin);
  assert.ok(s);
  assert.equal(s.verifiedAt, before);
  assert.equal(s.observedAt, before + 100);
  const result = validate(order, s);
  assert.equal(result.state, "claimable");
  state.at = before + 59_900;
  assert.equal(await source.checkLocal(result.claim, s), true);
  assert.equal(await source.checkLocal(result.claim, s), false);
  state.at = before - 1;
  assert.equal(await source.checkLocal(result.claim, s), false);
  state.at = before;
  state.issuer = async () => {
    state.at = before + 60_001;
    return healthy();
  };
  await assert.rejects(source.observe(order, pin), unavailable);
});

test("reject insecure or duplicate configuration before fetching", () => {
  const { options } = fixture();
  for (const url of [
    "http://other.invalid", "https://@other.invalid", "https://other.invalid/?q",
    "https://other.invalid/#", "https://LEFT.invalid:443/other", "https://left.invalid.", "invalid",
  ]) {
    assert.throws(() => livePaidReaders({ ...options, endpoints: [left, url] }), /^Error: invalid_live_rpc_config$/);
  }
});

test("fail closed on wire errors even with plausible results, without leaking details", async () => {
  const { options } = fixture();
  const valid = { jsonrpc: "2.0", result: "0x64" };
  for (const response of [
    (id: number) => Response.json({ ...valid, id: id + 1 }),
    (id: number) => Response.json({ ...valid, id, error: { message: "upstream detail" } }),
    (id: number) => Response.json({ ...valid, id, jsonrpc: "1.0" }),
    (id: number) => Response.json({ ...valid, id }, { status: 302 }),
    (id: number) => Response.json({ ...valid, id }, { status: 503 }),
    (id: number) => new Response(JSON.stringify({ ...valid, id }) + " ".repeat(1_048_576)),
    () => new Response("upstream detail"),
    () => { throw new Error("upstream detail"); },
  ]) {
    let count = 0;
    const { source } = livePaidReaders({
      ...options,
      async fetchImpl(_, init) {
        count++;
        return response(JSON.parse(String(init.body)).id);
      },
    });
    await assert.rejects(source.observe(order, null), unavailable);
    assert.equal(count, 2);
  }
});

test("a stalled body times out and aborts both requests", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { options } = fixture();
  const signals: AbortSignal[] = [];
  const { source } = livePaidReaders({
    ...options,
    async fetchImpl(_, init) {
      const signal = init.signal!;
      signals.push(signal);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(new Error("upstream detail")));
        },
      }));
    },
  });
  const pending = assert.rejects(source.observe(order, null), unavailable);
  await Promise.resolve();
  t.mock.timers.tick(12_000);
  await pending;
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal.aborted));
});

test("quote refuses EIP-7702 smart accounts before reserving", async () => {
  const { quote, state } = fixture();
  const delegated = "0xef0100" + "cd".repeat(20);
  state.view = (_url, c) => c.method === "eth_getCode" ? delegated : answer(c);
  await assert.rejects(quote(scope), { code: "live_payer_smart_account", status: 409 });
  state.view = (url, c) => url === left && c.method === "eth_getCode" ? delegated : answer(c);
  await assert.rejects(quote(scope), badQuote);
});

test("noncePassed returns true only once both providers agree at a finalized block with no batch", async () => {
  const { source, state } = fixture();
  const payment = { order: order.order, payer: order.payer, nonce: 4n };
  const makeView = (overrides: {
    leftFinal?: number; rightFinal?: number; rightHash?: string;
    leftCount?: string; rightCount?: string;
    finalBatch?: string; latestBatch?: string; chain?: string;
  } = {}) => {
    const lf = overrides.leftFinal ?? 21, rf = overrides.rightFinal ?? 21;
    const min = Math.min(lf, rf), minTag = "0x" + min.toString(16);
    const hashOf = (n: number, url: string) =>
      n === min && url === right && overrides.rightHash ? overrides.rightHash : hex("d");
    state.view = (url, c) => {
      if (c.method === "eth_chainId") return url === right && overrides.chain ? overrides.chain : "0x64";
      if (c.method === "eth_getBlockByNumber") {
        if (c.params[0] === "finalized") {
          const n = url === left ? lf : rf;
          return { number: "0x" + n.toString(16), hash: hashOf(n, url) };
        }
        assert.equal(c.params[0], minTag);
        return { number: minTag, hash: hashOf(min, url) };
      }
      if (c.method === "eth_getTransactionCount") {
        assert.deepEqual(c.params, [order.payer, minTag]);
        return url === left ? (overrides.leftCount ?? "0x5") : (overrides.rightCount ?? "0x5");
      }
      if (c.method === "eth_call") {
        const tag = c.params[1];
        if (tag === minTag) return overrides.finalBatch ?? unpaid;
        if (tag === "latest") return overrides.latestBatch ?? unpaid;
      }
      return answer(c);
    };
  };

  makeView();
  assert.equal(await source.noncePassed!(payment), true);
  // Different finalized heights pin to the lower agreed block and still pass.
  makeView({ leftFinal: 25, rightFinal: 21 });
  assert.equal(await source.noncePassed!(payment), true);

  // Never end the hold while the nonce is not yet finalized, disagrees, or a batch exists.
  const paidBatch = "0x" + [order.owner.slice(2), "15", "10", "1", "6be752001", "14"]
    .map((s) => s.padStart(64, "0")).join("");
  for (const [label, opts] of [
    ["nonce still equal to finalized count", { leftCount: "0x4", rightCount: "0x4" }],
    ["nonce above finalized count", { leftCount: "0x3", rightCount: "0x3" }],
    ["providers disagree on count", { leftCount: "0x5", rightCount: "0x4" }],
    ["providers disagree on finalized block hash", { rightHash: hex("e") }],
    ["batch exists at latest (sped-up payment)", { latestBatch: paidBatch }],
    ["batch exists at finalized", { finalBatch: paidBatch }],
    ["wrong chain on one provider", { chain: "0x1" }],
    ["malformed count", { rightCount: "not-hex" }],
  ] as const) {
    makeView(opts);
    assert.equal(await source.noncePassed!(payment), false, label);
  }
});
