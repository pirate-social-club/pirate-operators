import assert from "node:assert/strict";
import test from "node:test";
import { createLiveStorageWallet, type WalletOrder } from "../src/media/live-storage-wallet.ts";

const payer = "0x" + "ab".repeat(20);
const owner = "0x" + "2".repeat(40);
const community = "0x" + "3".repeat(64);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const approvalHash = "0x" + "5".repeat(64);
const purchaseHash = "0x" + "6".repeat(64);
const per = 138240n * 100000000n;
const total = per << 21n;
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const quantity = (value: bigint) => "0x" + value.toString(16);
const approval = "0x095ea7b3" + word(BigInt(postage)) + word(total);
const gas = 50000n;
const price = 2000000000n;

function order(nonce = "4"): WalletOrder {
  const id = "0x" + nonce.repeat(64);
  const digits = total.toString();
  return {
    handle: "7".repeat(64), chainId: 100,
    funding: {
      phase: "review", transactions: [], method: "contract", network: "Gnosis",
      contractAddress: postage, expiresAtMs: Date.now() + 120000, community,
      amountDisplay: digits.slice(0, -16) + "." + digits.slice(-16) + " xBZZ",
      review: {
        community, payer, owner, token, order: id, perChunk: String(per), total: String(total),
        depth: 21, bucketDepth: 16, immutable: true, approval,
        purchase: "0x5239af71" + word(BigInt(owner)) + word(per) + word(21n) +
          word(16n) + id.slice(2) + word(1n),
      },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

type Call = { method: string; params?: readonly unknown[] };
function fixture(reviewed = order(), sessionPayer = payer) {
  const snapshot = structuredClone(reviewed);
  const calls: Call[] = [];
  const lifetime = new AbortController();
  const state = {
    current: true, visible: true, reads: 0, allowance: 0n, balance: total,
    receipt: null as unknown, known: {} as unknown, fresh: structuredClone(reviewed),
    onRead: () => {}, onCall: (_call: Call) => {},
    override: new Map<string, unknown>(),
  };
  const provider = {
    async request(call: Call) {
      calls.push(structuredClone(call));
      state.onCall(call);
      const { method, params } = call;
      if (state.override.has(method)) return state.override.get(method);
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts": return ["0x" + "AB".repeat(20)];
        case "eth_chainId": return "0x64";
        case "eth_getCode": return "0x";
        case "eth_call": {
          const { data } = params![0] as { data: string };
          return "0x" + word(data.startsWith("0xdd62ed3e") ? state.allowance : state.balance);
        }
        case "eth_estimateGas": return quantity(gas);
        case "eth_gasPrice": return quantity(price);
        case "eth_getBalance": return quantity(gas * price);
        case "eth_getTransactionReceipt": return state.receipt;
        case "eth_getTransactionByHash": return state.known;
        case "eth_getTransactionCount": return "0x1";
        case "eth_sendTransaction":
          return (params![0] as { to: string }).to === token ? approvalHash : purchaseHash;
        default: throw Error("unexpected_method");
      }
    },
  };
  const wallet = createLiveStorageWallet({
    provider, reviewed, payer: sessionPayer, signal: lifetime.signal,
    current: () => state.current, visible: () => state.visible,
    async readCurrent(signal) {
      signal.throwIfAborted();
      state.reads++;
      state.onRead();
      return state.fresh;
    },
  });
  const params = (method: string) => calls.filter(c => c.method === method).map(c => c.params);
  const sends = () => params("eth_sendTransaction");
  const tx = (buy: boolean) => ({
    chainId: "0x64", from: payer, value: "0x0", to: buy ? postage : token,
    data: buy ? snapshot.funding.review!.purchase : approval,
  });
  return { wallet, state, calls, params, sends, tx, lifetime, reviewed, snapshot };
}

test("explicit connection, approval, receipt check and purchase have separate boundaries", async () => {
  const { wallet, state, calls, params, sends, tx } = fixture();
  assert.equal(calls.length, 0);
  assert.equal(state.reads, 0);
  assert.equal((await wallet.buy()).state, "check_required");
  assert.equal((await wallet.connect()).state, "connected");
  assert.equal(state.reads, 1);
  assert.equal(params("eth_requestAccounts").length, 1);
  const estimate = await wallet.check();
  assert.ok(estimate.state === "estimate");
  assert.equal(estimate.action, "approve");
  assert.equal(estimate.feeWei, gas * price);
  assert.ok(estimate.validUntilMs <= Date.now() + 60000);
  assert.deepEqual(params("eth_getCode").at(-1), [payer, "latest"]);
  assert.deepEqual(params("eth_getBalance").at(-1), [payer, "latest"]);
  assert.deepEqual(params("eth_estimateGas"), [[tx(false)]]);
  const reads = params("eth_call");
  for (const data of ["0x70a08231" + word(BigInt(payer)),
    "0xdd62ed3e" + word(BigInt(payer)) + word(BigInt(postage))]) {
    assert.ok(reads.some(p => JSON.stringify(p) === JSON.stringify([{ to: token, data }, "latest"])));
  }
  assert.deepEqual(sends(), []);
  assert.deepEqual(await wallet.approve(), { state: "pending", action: "approve", hash: approvalHash });
  assert.deepEqual(sends(), [[tx(false)]]);
  assert.equal((await wallet.buy()).state, "check_required");
  assert.equal((await wallet.check()).state, "pending");
  assert.deepEqual(params("eth_getTransactionReceipt"), [[approvalHash]]);
  assert.equal(sends().length, 1);
  state.allowance = total;
  state.receipt = { transactionHash: approvalHash, from: payer, to: token, status: "0x1" };
  const next = await wallet.check();
  assert.ok(next.state === "estimate" && next.action === "buy");
  assert.equal(sends().length, 1);
  assert.deepEqual(params("eth_estimateGas").at(-1), [tx(true)]);
  assert.deepEqual(await wallet.buy(), { state: "pending", action: "buy", hash: purchaseHash });
  assert.equal((await wallet.buy()).state, "pending");
  assert.equal((await wallet.check()).state, "pending");
  assert.deepEqual(sends(), [[tx(false)], [tx(true)]]);
  assert.equal(params("eth_requestAccounts").length, 1);
  assert.ok(calls.every(c => ["eth_accounts", "eth_requestAccounts", "eth_chainId", "eth_getCode",
    "eth_call", "eth_gasPrice", "eth_estimateGas", "eth_getBalance", "eth_getTransactionReceipt",
    "eth_getTransactionByHash", "eth_getTransactionCount",
    "eth_sendTransaction"].includes(c.method)));
});

test("public status, another payer and a closed quote never reach the provider", async () => {
  const status = order();
  delete status.funding.review;
  const expired = order();
  expired.funding.expiresAtMs = Date.now() - 1;
  for (const { wallet, calls, state } of [fixture(status), fixture(order(), owner), fixture(expired)]) {
    assert.notEqual((await wallet.connect()).state, "connected");
    assert.notEqual((await wallet.check()).state, "estimate");
    assert.equal(calls.length, 0);
    assert.equal(state.reads, 0);
  }
});

test("a rejected connection or failed private read never starts a transaction", async () => {
  const { wallet, state, calls, sends } = fixture();
  state.onRead = () => { throw Error("synthetic"); };
  assert.deepEqual(await wallet.connect(), { state: "unavailable" });
  assert.equal(calls.length, 0);
  state.onRead = () => {};
  state.onCall = () => { throw { code: 4001 }; };
  assert.deepEqual(await wallet.connect(), { state: "rejected" });
  assert.deepEqual(calls.map(c => c.method), ["eth_requestAccounts"]);
  assert.deepEqual(sends(), []);
});

test("exact existing allowance skips approval and never changes the requested action", async () => {
  const { wallet, state, sends, tx, params } = fixture();
  state.allowance = total;
  assert.equal((await wallet.check()).state, "estimate");
  assert.equal((await wallet.approve()).state, "check_required");
  assert.deepEqual(sends(), []);
  await wallet.check();
  assert.equal((await wallet.buy()).state, "pending");
  assert.deepEqual(sends(), [[tx(true)]]);
  assert.deepEqual(params("eth_requestAccounts"), []);
});

test("a different allowance is replaced only by an explicit exact approval of the amount shown", async () => {
  for (const amount of [1n, total - 1n, total + 1n, (1n << 256n) - 1n]) {
    const { wallet, state, sends, tx } = fixture();
    state.allowance = amount;
    const shown = await wallet.check();
    assert.ok(shown.state === "estimate" && shown.action === "approve");
    assert.equal(shown.replaces, amount);
    assert.equal((await wallet.buy()).state, "check_required", "it can never pay for the purchase");
    assert.deepEqual(sends(), []);

    // The amount changed after it was shown, before or during the final check.
    for (const late of [false, true]) {
      state.allowance = amount;
      await wallet.check();
      const change = () => { state.allowance = 3n; };
      if (late) state.onCall = c => { if (c.method === "eth_estimateGas") change(); };
      else change();
      assert.equal((await wallet.approve()).state, "check_required");
      state.onCall = () => {};
      assert.deepEqual(sends(), []);
    }

    state.allowance = amount;
    await wallet.check();
    assert.equal((await wallet.approve()).state, "pending");
    assert.deepEqual(sends(), [[tx(false)]]);
    // Neither an unmined approval nor a wrong resulting amount permits another send.
    assert.equal((await wallet.check()).state, "pending");
    state.receipt = { transactionHash: approvalHash, from: payer, to: token, status: "0x1" };
    assert.equal((await wallet.check()).state, "allowance");
    await wallet.approve();
    await wallet.buy();
    assert.equal(sends().length, 1);
    state.allowance = total;
    const next = await wallet.check();
    assert.ok(next.state === "estimate" && next.action === "buy" && next.replaces === undefined);
    assert.equal((await wallet.buy()).state, "pending");
    assert.deepEqual(sends(), [[tx(false)], [tx(true)]]);
  }
});

test("a settling or changed price or a full or silent server stops before the wallet opens and needs another check", async () => {
  for (const [code, expected] of [["live_quote_settling", "settling"], ["live_quote_changed", "price_changed"],
    ["live_disk_full", "disk_full"], ["live_disk_unknown", "disk_unknown"], ["community_return_broadcasts_held", "live_held"],
    ["live_payer_smart_account", "not_eoa"], ["live_other_purchase", "other_purchase"]] as const) {
    for (const buy of [false, true]) {
      const { wallet, state, sends } = fixture();
      state.allowance = buy ? total : 0n;
      const act = () => buy ? wallet.buy() : wallet.approve();
      const refuse = () => { throw Object.assign(Error("synthetic"), { code }); };
      for (const late of [false, true]) {
        await wallet.check();
        if (late) state.onCall = c => { if (c.method === "eth_estimateGas") state.onRead = refuse; };
        else state.onRead = refuse;
        assert.deepEqual(await act(), { state: expected });
        state.onCall = () => {};
        assert.deepEqual(await wallet.check(), { state: expected });
        state.onRead = () => {};
        // Recovery alone sends nothing. The earlier estimate is gone.
        assert.equal((await act()).state, "check_required");
        assert.deepEqual(sends(), []);
      }
    }
  }
});

test("low token balance and a changed allowance fail closed", async () => {
  for (const buy of [false, true]) {
    const { wallet, state, sends } = fixture();
    state.allowance = buy ? total : 0n;
    state.balance--;
    assert.equal((await wallet.check()).state, "token_balance");
    state.balance++;
    await wallet.check();
    state.allowance = buy ? 0n : total;
    assert.equal((await (buy ? wallet.buy() : wallet.approve())).state, "allowance");
    assert.deepEqual(sends(), []);
  }
});

test("send repeats wallet checks with strict RPC types and exact gas arithmetic", async () => {
  const cases: [string, unknown, string][] = [
    ["eth_accounts", [], "account"], ["eth_accounts", [owner, payer], "account"],
    ["eth_accounts", payer, "account"], ["eth_chainId", "0x1", "chain"],
    ["eth_chainId", 100, "chain"], ["eth_getCode", "0xef0100", "not_eoa"],
    ["eth_getCode", "0x00", "not_eoa"], ["eth_getCode", null, "unavailable"],
    ["eth_getCode", "0x0", "unavailable"], ["eth_getCode", "0x123", "unavailable"],
    ["eth_getCode", "not-hex", "unavailable"], ["eth_getCode", "", "unavailable"],
    ["eth_call", "0x0", "unavailable"],
    ["eth_call", "0x" + "0".repeat(65), "unavailable"], ["eth_estimateGas", "0x0", "unavailable"],
    ["eth_gasPrice", "0x01", "unavailable"], ["eth_getBalance", 1, "unavailable"],
    ["eth_getBalance", quantity(gas * price - 1n), "gas_balance"],
  ];
  for (const [method, reply, expected] of cases) {
    const { state, wallet, sends } = fixture();
    state.allowance = total;
    await wallet.check();
    state.override.set(method, reply);
    assert.equal((await wallet.buy()).state, expected, method);
    assert.deepEqual(sends(), []);
  }
});

test("the private order must still match before each action and again at dispatch", async () => {
  const mutations: ((o: WalletOrder) => void)[] = [
    o => { o.handle = "8".repeat(64); }, o => { o.chainId = 1; },
    o => { o.funding.expiresAtMs++; }, o => { o.funding.phase = "approved"; },
    o => { o.funding.approvalHash = approvalHash; }, o => { delete o.funding.review; },
    o => { o.funding.transactions.push({ kind: "purchase", href: "" }); },
    o => { o.funding.review!.purchase += "00"; }, o => { o.funding.review!.approval = "0x"; },
    o => { o.funding.review!.payer = owner; }, o => { o.funding.review = order("9").funding.review; },
    o => { o.funding.community = o.funding.review!.community = "0x" + "a".repeat(64); },
  ];
  for (const mutate of mutations) {
    const { wallet, state, calls } = fixture();
    mutate(state.fresh);
    assert.equal((await wallet.connect()).state, "changed");
    assert.equal((await wallet.check()).state, "changed");
    assert.equal(calls.length, 0);
  }
  for (const buy of [false, true]) {
    for (const late of [false, true]) {
      const { wallet, state, sends, reviewed } = fixture();
      state.allowance = buy ? total : 0n;
      await wallet.check();
      const replace = () => { state.fresh.funding.review = reviewed.funding.review = order("b").funding.review; };
      if (late) state.onCall = c => { if (c.method === "eth_estimateGas") replace(); };
      else replace();
      assert.equal((await (buy ? wallet.buy() : wallet.approve())).state, "changed");
      assert.deepEqual(sends(), []);
    }
  }
});

test("hidden or obsolete reviews and cancellation interrupt pending work", async () => {
  for (const reason of ["hidden", "cancelled", "stale"]) {
    const { wallet, state, calls, sends } = fixture();
    await wallet.check();
    const before = calls.length;
    state.onRead = () => {
      if (reason === "hidden") state.visible = false;
      if (reason === "stale") state.current = false;
      if (reason === "cancelled") wallet.cancel();
    };
    assert.equal((await wallet.approve()).state, reason);
    assert.equal(calls.length, before);
    assert.deepEqual(sends(), []);
  }
  const { wallet, state, lifetime, sends } = fixture();
  const started = deferred<void>();
  state.override.set("eth_chainId", new Promise(() => {}));
  state.onCall = c => { if (c.method === "eth_chainId") started.resolve(); };
  const checking = wallet.check();
  await started.promise;
  lifetime.abort();
  assert.equal((await checking).state, "cancelled");
  assert.deepEqual(sends(), []);
});

test("expiry applies both to the local estimate and the underlying quote", async t => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now - start);
  const { wallet, state, sends } = fixture();
  const estimate = await wallet.check();
  assert.ok(estimate.state === "estimate");
  now = estimate.validUntilMs;
  assert.equal((await wallet.approve()).state, "check_required");
  assert.equal((await wallet.check()).state, "estimate");
  state.onCall = c => {
    if (c.method === "eth_getBalance") now = state.fresh.funding.expiresAtMs;
  };
  assert.equal((await wallet.approve()).state, "expired");
  assert.deepEqual(sends(), []);
});

test("the last seconds of a price open no wallet, and one already open is still heard", async t => {
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(performance, "now", () => now - start);
  const { wallet, state, sends } = fixture();
  state.allowance = total;
  const ends = state.fresh.funding.expiresAtMs;
  now = ends - 31_000;
  assert.equal((await wallet.check()).state, "estimate");
  now = ends - 30_000;
  assert.equal((await wallet.buy()).state, "ending");
  assert.equal((await wallet.check()).state, "ending");
  assert.deepEqual(sends(), []);
  now = ends - 31_000;
  await wallet.check();
  state.onCall = c => { if (c.method === "eth_sendTransaction") now = ends - 1_000; };
  assert.deepEqual(await wallet.buy(), { state: "pending", action: "buy", hash: purchaseHash });
});

test("a device clock one day ahead does not expire a quote with expiresInMs", async t => {
  let mono = 1_000;
  const serverNow = Date.now();
  t.mock.method(Date, "now", () => serverNow + 86_400_000);
  t.mock.method(performance, "now", () => mono);
  const reviewed = order();
  reviewed.funding.expiresAtMs = serverNow + 120_000;
  reviewed.funding.expiresInMs = 120_000;
  const { wallet, state } = fixture(reviewed);
  state.allowance = total;
  const est = await wallet.check();
  assert.equal(est.state, "estimate");
  mono += 89_000;
  state.fresh.funding.expiresInMs = 31_000;
  assert.equal((await wallet.check()).state, "estimate");
  mono += 1_000;
  state.fresh.funding.expiresInMs = 30_000;
  assert.equal((await wallet.buy()).state, "ending");
});

test("late wallet drift prevents dispatch", async () => {
  for (const method of ["eth_chainId", "eth_accounts"]) {
    const { wallet, state, sends } = fixture();
    await wallet.check();
    state.onCall = c => {
      if (c.method === "eth_estimateGas") state.override.set(method, method === "eth_chainId" ? "0x1" : [owner]);
    };
    assert.equal((await wallet.approve()).state, method === "eth_chainId" ? "chain" : "account");
    assert.deepEqual(sends(), []);
  }
});

test("the click re-estimates fees and checks the new cost against available funds", async () => {
  for (const funded of [true, false]) {
    const { wallet, state, sends } = fixture();
    await wallet.check();
    state.override.set("eth_gasPrice", quantity(price + 1n));
    if (funded) state.override.set("eth_getBalance", quantity(gas * (price + 1n)));
    assert.equal((await wallet.approve()).state, funded ? "pending" : "gas_balance");
    assert.equal(sends().length, funded ? 1 : 0);
  }
});

test("approval receipt mismatch or revert cannot unlock a purchase", async () => {
  for (const change of [{ status: "0x0" }, { transactionHash: purchaseHash }, { to: owner }, { from: owner }]) {
    const { wallet, state, sends } = fixture();
    await wallet.check();
    await wallet.approve();
    state.allowance = total;
    state.receipt = { transactionHash: approvalHash, from: payer, to: token, status: "0x1", ...change };
    assert.notEqual((await wallet.check()).state, "estimate");
    await wallet.buy();
    assert.equal(sends().length, 1);
  }
});

test("only an explicit rejection permits a new check after a send error", async () => {
  for (const [code, expected] of [[4001, "rejected"], [-32002, "pending"], [4900, "unknown"]] as const) {
    const { wallet, state, sends } = fixture();
    await wallet.check();
    state.onCall = c => {
      if (c.method === "eth_sendTransaction") throw { code, message: "synthetic detail" };
    };
    const reply = await wallet.approve();
    assert.equal(reply.state, expected);
    assert.ok(!JSON.stringify(reply).includes("synthetic detail"));
    assert.equal((await wallet.check()).state, code === 4001 ? "estimate" : expected);
    assert.equal(sends().length, 1);
  }
  for (const value of [undefined, "0x", "0x" + "0".repeat(64), { hash: purchaseHash }]) {
    const { wallet, state, sends } = fixture();
    state.allowance = total;
    await wallet.check();
    state.override.set("eth_sendTransaction", value);
    assert.equal((await wallet.buy()).state, "unknown");
    assert.equal((await wallet.check()).state, "unknown");
    assert.equal((await wallet.buy()).state, "unknown");
    assert.equal(sends().length, 1);
  }
});

test("an external wallet may hide the page after dispatch without losing its hash", async () => {
  const { wallet, state, sends } = fixture();
  await wallet.check();
  state.onCall = c => { if (c.method === "eth_sendTransaction") state.visible = false; };
  assert.deepEqual(await wallet.approve(), { state: "pending", action: "approve", hash: approvalHash });
  assert.equal((await wallet.check()).state, "hidden");
  state.visible = true;
  assert.equal((await wallet.check()).state, "pending");
  assert.equal((await wallet.buy()).state, "check_required");
  assert.equal(sends().length, 1);
});

test("concurrent clicks and cancellation after dispatch cannot cause another send", async () => {
  const { wallet, state, sends } = fixture();
  await wallet.check();
  const started = deferred<void>();
  const sent = deferred<string>();
  state.override.set("eth_sendTransaction", sent.promise);
  state.onCall = c => { if (c.method === "eth_sendTransaction") started.resolve(); };
  const first = wallet.approve();
  await started.promise;
  assert.equal((await wallet.approve()).state, "busy");
  assert.equal((await wallet.buy()).state, "busy");
  wallet.cancel();
  assert.equal((await first).state, "unknown");
  sent.resolve(approvalHash);
  assert.equal((await wallet.check()).state, "unknown");
  assert.equal(sends().length, 1);
});
