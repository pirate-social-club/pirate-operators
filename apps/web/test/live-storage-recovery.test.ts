import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { createRecoveryWallet, type RecoveryBrowser } from "../src/media/live-storage-recovery.ts";
import type { WalletOrder, WalletResult } from "../src/media/live-storage-wallet.ts";

const payer = "0x" + "ab".repeat(20);
const owner = "0x" + "2".repeat(40);
const token = "0xdbf3ea6f5bee45c02255b2c26a16f300502f68da";
const postage = "0x45a1502382541cd610cc9068e88727426b696293";
const order = "0x" + "4".repeat(64);
const slot = "pirate.live-payment.v1." + createHash("sha256").update(order + ":" + payer).digest("hex");
const approval = "0x" + "5".repeat(64);
const purchase = "0x" + "6".repeat(64);
const receipt = { transactionHash: approval, from: payer, to: token, status: "0x1" };
// keccak256 of the padded payer and this order, as the contract computes it.
const batch = "0c91365114547e117c9d70a0ed49b221936c9ffee39b64fc6d3e2404341ee4c5";
const word = (value: bigint) => value.toString(16).padStart(64, "0");
const total = 1n << 21n;

// A later invitation for the same payer, reserved at a new price.
function successor(): WalletOrder {
  const next = review(), terms = next.funding.review!;
  terms.order = "0x" + "9".repeat(64);
  terms.perChunk = "2";
  terms.total = String(2n * total);
  terms.approval = "0x095ea7b3" + word(BigInt(postage)) + word(2n * total);
  terms.purchase = "0x5239af71" + word(BigInt(owner)) + word(2n) + word(21n) +
    word(16n) + terms.order.slice(2) + word(1n);
  next.funding.amountDisplay = "0.0000000004194304 xBZZ";
  return next;
}

function review(): WalletOrder {
  return {
    handle: "7".repeat(64), chainId: 100,
    funding: {
      method: "contract", network: "Gnosis", amountDisplay: "0.0000000002097152 xBZZ",
      expiresAtMs: Date.now() + 120000, community: "0x" + "3".repeat(64), contractAddress: postage,
      phase: "review", transactions: [],
      review: {
        community: "0x" + "3".repeat(64), owner, payer, token, order, depth: 21, bucketDepth: 16,
        perChunk: "1", total: String(total), immutable: true,
        approval: "0x095ea7b3" + word(BigInt(postage)) + word(total),
        purchase: "0x5239af71" + word(BigInt(owner)) + word(1n) + word(21n) +
          word(16n) + order.slice(2) + word(1n),
      },
    },
  };
}

function fixture() {
  const records = new Map<string, string>();
  const locks = new Set<string>();
  const sends: string[] = [];
  const data: string[] = [];
  const receipts: unknown[] = [];
  /** What the service was told, and how many requests the wallet had by then. */
  const told: [string, number][] = [];
  const nonces: string[] = [];
  const state = {
    allowance: 0n, mined: 0, batch: false as boolean | "unreadable", receipt: null as unknown, chain: "0x64", busy: false, fault: "",
    /** What the network knows of a transaction, and the count of the final block. */
    known: null as unknown, final: 0, refuse: "",
    onRead: () => {},
    connect: (): Promise<unknown> | unknown => [payer],
    reply: (to: string): unknown => to === token ? approval : purchase,
  };
  const browser: RecoveryBrowser = {
    locks: {
      async request(key, options, work) {
        assert.deepEqual(options, { mode: "exclusive", ifAvailable: true });
        if (state.fault === "lock") throw Error();
        if (state.busy || locks.has(key)) return work(null);
        locks.add(key);
        try { return await work({}); } finally { locks.delete(key); }
      },
    },
    localStorage: {
      getItem(key) {
        if (state.fault === "read") throw Error();
        return records.get(key) ?? null;
      },
      setItem(key, value) {
        if (state.fault === "write") throw Error();
        if (state.fault !== "drop") records.set(key, value);
      },
      removeItem(key) {
        if (state.fault === "remove") throw Error();
        records.delete(key);
      },
    },
  };
  function tab(reviewed = review()) {
    return createRecoveryWallet({
      reviewed, payer: payer.toUpperCase(), signal: new AbortController().signal,
      visible: () => true, current: () => true,
      async readCurrent() { state.onRead(); return reviewed; },
      async opening() {
        if (state.refuse) throw { code: state.refuse };
        told.push(["opened", sends.length]);
      },
      sent() { told.push(["sent", sends.length]); },
      sentNonce(nonce) { nonces.push(nonce); },
      provider: {
        async request({ method, params }) {
          switch (method) {
            case "eth_requestAccounts": return state.connect();
            case "eth_chainId": return state.chain;
            case "eth_accounts": return [payer];
            case "eth_getCode": return "0x";
            case "eth_call": {
              const { data } = params![0] as { data: string };
              if (data.startsWith("0xc81e25ab")) {
                assert.equal(data, "0xc81e25ab" + batch);
                if (state.batch === "unreadable") return "0x";
                return "0x" + (state.batch ? word(BigInt(owner)) : word(0n)) + word(0n).repeat(5);
              }
              return "0x" + word(data.startsWith("0xdd62ed3e") ? state.allowance : 2n * total);
            }
            case "eth_estimateGas":
            case "eth_gasPrice":
            case "eth_getBalance": return "0x1";
            // Every request counts as on its way until a test says otherwise.
            case "eth_getTransactionByHash": return state.known;
            case "eth_getTransactionCount":
              if (params![1] === "finalized") return "0x" + state.final.toString(16);
              return "0x" + (params![1] === "pending" ? Math.max(sends.length, state.mined) : state.mined).toString(16);
            case "eth_getTransactionReceipt":
              receipts.push(params![0]);
              return state.receipt;
            case "eth_sendTransaction": {
              const { to, data: input } = params![0] as { to: string; data: string };
              sends.push(to);
              data.push(input);
              return state.reply(to);
            }
            default: throw Error("unexpected_method");
          }
        },
      },
    }, browser);
  }
  return { tab, browser, state, sends, data, receipts, told, nonces, locks, records };
}

function estimate(result: WalletResult, action: string) {
  assert.ok(result.state === "estimate" && result.action === action);
}

test("one lock covers approval and purchase, and a crash leaves a durable block", async () => {
  const { tab, state, sends, locks, records } = fixture();
  const first = tab();
  const second = tab();
  estimate(await first.check(), "approve");
  state.allowance = total;
  estimate(await second.check(), "buy");
  state.allowance = 0n;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  let finish!: (hash: string) => void;
  state.reply = () => new Promise<string>(resolve => { finish = resolve; started(); });
  const sending = first.approve();
  await entered;
  assert.equal(locks.size, 1);
  assert.deepEqual([...records.values()], ["approve:?"]);
  state.allowance = total;
  assert.equal((await second.buy()).state, "busy");
  assert.equal((await first.check()).state, "busy");
  first.cancel();
  assert.equal((await sending).state, "unknown");
  finish(approval);
  assert.equal((await tab().check()).state, "unknown");
  assert.deepEqual(sends, [token]);
});

test("a wallet prompt outliving its estimate can settle before the quote expires", async t => {
  const timerStart = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: timerStart });
  t.mock.method(performance, "now", () => Date.now() - timerStart);
  const { tab, state, sends, records } = fixture();
  const wallet = tab();
  estimate(await wallet.check(), "approve");
  t.mock.timers.tick(50_000);
  state.reply = () => {
    t.mock.timers.tick(15_000);
    return approval;
  };
  assert.deepEqual(await wallet.approve(), { state: "pending", action: "approve", hash: approval });
  assert.deepEqual([...records.values()], ["approve:" + approval]);
  state.receipt = receipt;
  state.allowance = total;
  estimate(await wallet.check(), "buy");
  t.mock.timers.tick(20_000);
  state.reply = () => {
    t.mock.timers.tick(36_000);
    return purchase;
  };
  assert.deepEqual(await wallet.buy(), { state: "unknown", action: "buy" });
  assert.deepEqual([...records.values()], ["buy:?"]);
  assert.deepEqual(sends, [token, postage]);
});

test("a wallet rejection after estimate expiry releases only this approval attempt", async t => {
  const timerStart = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: timerStart });
  t.mock.method(performance, "now", () => Date.now() - timerStart);
  const { tab, state, sends, records } = fixture();
  const wallet = tab();
  estimate(await wallet.check(), "approve");
  state.reply = () => {
    t.mock.timers.tick(65_000);
    throw { code: 4001 };
  };
  assert.deepEqual(await wallet.approve(), { state: "rejected" });
  assert.equal(records.size, 0);
  estimate(await tab().check(), "approve");
  assert.deepEqual(sends, [token]);
});

test("an approval left by an expired order is replaced once for the next order", async t => {
  const timerStart = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: timerStart });
  t.mock.method(performance, "now", () => Date.now() - timerStart);
  const { tab, state, data, records } = fixture();
  const original = review(), first = tab(original);
  await first.check();
  await first.approve();
  state.receipt = receipt;
  state.allowance = total;
  estimate(await first.check(), "buy");
  t.mock.timers.tick(121_000);
  assert.equal((await first.buy()).state, "expired");
  assert.deepEqual(data, [original.funding.review!.approval]);

  const next = successor(), terms = next.funding.review!;
  const wallet = tab(next);
  const shown = await wallet.check();
  assert.ok(shown.state === "estimate" && shown.action === "approve");
  assert.equal(shown.replaces, total);
  assert.equal(data.length, 1, "showing the change never approves it");
  const replacement = "0x" + "7".repeat(64);
  state.reply = to => to === token ? replacement : purchase;
  state.receipt = null;
  assert.deepEqual(await wallet.approve(), { state: "pending", action: "approve", hash: replacement });
  // The old allowance is still visible until the replacement is mined. No
  // tab, including one opened after a reload, can send the approval again.
  for (const view of [wallet, tab(next)]) {
    assert.equal((await view.check()).state, "pending");
    await view.approve();
    await view.buy();
  }
  state.receipt = { ...receipt, transactionHash: replacement };
  for (const view of [wallet, tab(next)]) {
    assert.equal((await view.check()).state, "allowance");
    await view.approve();
    await view.buy();
  }
  assert.deepEqual(data, [original.funding.review!.approval, terms.approval]);
  state.allowance = 2n * total;
  estimate(await wallet.check(), "buy");
  assert.equal((await wallet.buy()).state, "pending");
  assert.deepEqual(data, [original.funding.review!.approval, terms.approval, terms.purchase]);
  // The first order keeps its own record and its own exact terms.
  assert.equal(records.get(slot), "approve:" + approval);
  assert.equal(records.size, 2);
  assert.deepEqual({ ...original, funding: { ...original.funding, expiresAtMs: 0 } },
    { ...review(), funding: { ...review().funding, expiresAtMs: 0 } });
});

test("a new tab checks the pinned receipt, exact allowance and a separate buy click", async () => {
  const { tab, state, sends, receipts, records } = fixture();
  const first = tab();
  await first.check();
  assert.deepEqual(await first.approve(), { state: "pending", action: "approve", hash: approval });
  assert.deepEqual([...records], [[slot, "approve:" + approval]]);
  const remounted = review();
  remounted.handle = "8".repeat(64);
  const next = tab(remounted);
  assert.deepEqual(await next.check(), { state: "pending", action: "approve", hash: approval });
  assert.deepEqual(receipts, [approval]);
  state.receipt = receipt;
  state.allowance = total;
  await next.buy();
  assert.deepEqual(sends, [token]);
  estimate(await next.check(), "buy");
  state.allowance = 0n;
  assert.equal((await next.buy()).state, "allowance");
  assert.deepEqual(sends, [token]);
  state.allowance = total;
  estimate(await next.check(), "buy");
  assert.deepEqual(await next.buy(), { state: "pending", action: "buy", hash: purchase });
  state.allowance = 0n;
  state.receipt = null;
  assert.deepEqual(await tab().check(), { state: "pending", action: "buy", hash: purchase });
  assert.deepEqual(sends, [token, postage]);
});

test("a stored hash never overrides receipt, network, allowance or private order checks", async () => {
  const { tab, state, sends } = fixture();
  const first = tab();
  await first.check();
  await first.approve();
  state.allowance = total;
  for (const change of [{ status: "0x0" }, { transactionHash: purchase }, { from: owner }, { to: postage }]) {
    state.receipt = { ...receipt, ...change };
    assert.notEqual((await tab().check()).state, "estimate");
  }
  state.receipt = receipt;
  state.chain = "0x1";
  assert.notEqual((await tab().check()).state, "estimate");
  state.chain = "0x64";
  for (const allowance of [0n, 1n, total + 1n]) {
    state.allowance = allowance;
    assert.notEqual((await tab().check()).state, "estimate");
  }
  const changed = review();
  state.allowance = total;
  const next = tab(changed);
  estimate(await next.check(), "buy");
  changed.funding.phase = "ready";
  await next.buy();
  assert.deepEqual(sends, [token]);
});

test("stale checked tabs cannot cross an intervening approval or duplicate a purchase", async () => {
  const { tab, state, sends } = fixture();
  const a = tab(), b = tab(), c = tab();
  state.allowance = total;
  await b.check();
  state.allowance = 0n;
  await a.check();
  await a.approve();
  state.allowance = total;
  state.receipt = receipt;
  await b.buy();
  assert.deepEqual(sends, [token]);
  estimate(await b.check(), "buy");
  estimate(await c.check(), "buy");
  await Promise.all([b.buy(), c.buy()]);
  await b.buy();
  await c.buy();
  assert.deepEqual(sends, [token, postage]);
});

test("lost, invalid and already pending replies block both actions across reloads", async () => {
  for (const buy of [false, true]) {
    for (const reply of [() => undefined, () => "0x" + "0".repeat(64), () => { throw { code: -32002 }; },
      () => { throw { code: "4001" }; }, () => { throw Error("lost"); }]) {
      const { tab, state, sends } = fixture();
      state.allowance = buy ? total : 0n;
      state.reply = reply;
      const first = tab();
      await first.check();
      await (buy ? first.buy() : first.approve());
      state.allowance = buy ? 0n : total;
      const next = tab();
      assert.equal((await next.check()).state, "unknown");
      await next.approve();
      await next.buy();
      assert.equal(sends.length, 1);
    }
  }
});

test("only a definite rejection rolls back this attempt, preserving any prior approval", async () => {
  const { tab, state, sends, records } = fixture();
  const first = tab();
  const reject = () => { throw { code: 4001 }; };
  state.reply = reject;
  await first.check();
  assert.equal((await first.approve()).state, "rejected");
  assert.equal(records.size, 0);
  await first.approve();
  assert.equal(sends.length, 1);
  state.reply = () => approval;
  await first.check();
  await first.approve();
  state.allowance = total;
  state.receipt = receipt;
  state.reply = reject;
  const next = tab();
  estimate(await next.check(), "buy");
  assert.equal((await next.buy()).state, "rejected");
  state.receipt = null;
  state.allowance = 0n;
  assert.equal((await tab().check()).state, "pending");
  assert.deepEqual([...records.values()], ["approve:" + approval]);
});

test("busy or unavailable locks and storage failures never fall through to the provider", async () => {
  for (const fault of ["lock", "busy", "read", "write", "drop"]) {
    const { tab, state, sends } = fixture();
    const first = tab();
    estimate(await first.check(), "approve");
    state.fault = fault;
    state.busy = fault === "busy";
    const result = await first.approve();
    assert.equal(result.state, state.busy ? "busy" : "unavailable");
    assert.deepEqual(sends, []);
  }
});

test("failed settlement, failed rollback and malformed records stay blocked", async () => {
  for (const fault of ["write", "remove"]) {
    const { tab, state, records, sends } = fixture();
    const first = tab();
    await first.check();
    state.reply = () => {
      state.fault = fault;
      if (fault === "remove") throw { code: 4001 };
      return approval;
    };
    assert.equal((await first.approve()).state, "unknown");
    state.fault = "";
    assert.equal((await tab().check()).state, "unknown");
    const [key] = records.keys();
    for (const value of ["", "approve:0x" + "0".repeat(64), "ok", "buy:bad"]) {
      records.set(key!, value);
      assert.equal((await tab().check()).state, "unavailable");
    }
    assert.deepEqual(sends, [token]);
  }
});

test("a record that changes during preflight cannot be overwritten at dispatch", async () => {
  const { tab, state, records, sends } = fixture();
  const first = tab();
  estimate(await first.check(), "approve");
  state.onRead = () => { records.set(slot, "buy:?"); };
  assert.equal((await first.approve()).state, "unavailable");
  assert.deepEqual([...records.values()], ["buy:?"]);
  assert.deepEqual(sends, []);
});

test("a purchase returning the restored approval hash leaves the purchase blocked", async () => {
  const { tab, state, records, sends } = fixture();
  const first = tab();
  await first.check();
  await first.approve();
  state.allowance = total;
  state.receipt = receipt;
  state.reply = () => approval;
  const next = tab();
  estimate(await next.check(), "buy");
  assert.equal((await next.buy()).state, "unknown");
  assert.deepEqual([...records.values()], ["buy:?"]);
  assert.equal((await tab().check()).state, "unknown");
  assert.deepEqual(sends, [token, postage]);
});

test("a stored purchase receipt is checked and never authorizes another purchase", async () => {
  const { tab, state, records, sends, receipts } = fixture();
  records.set(slot, "buy:" + purchase);
  const paid = { ...receipt, transactionHash: purchase, to: postage };
  for (const [result, expected] of [
    [null, "pending"], [paid, "purchase_mined"], [{ ...paid, status: "0x0" }, "purchase_failed"],
    [{ ...paid, status: "0x2" }, "unavailable"], [receipt, "unavailable"],
    [{ ...paid, to: token }, "unavailable"], [{ ...paid, from: owner }, "unavailable"],
  ] as const) {
    state.receipt = result;
    const wallet = tab();
    assert.equal((await wallet.check()).state, expected);
    assert.equal(receipts.at(-1), purchase);
    await wallet.buy();
    await wallet.approve();
    assert.equal(records.get(slot), "buy:" + purchase);
    assert.deepEqual(sends, []);
  }
});

test("connect for a stored purchase allows 60 s for wallet unlock before and after quote expiry", async t => {
  const timerStart = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: timerStart });
  t.mock.method(performance, "now", () => Date.now() - timerStart);
  const { tab, state, records, sends } = fixture();
  records.set(slot, "buy:" + purchase);
  const delayedConnect = (delayMs: number) => {
    let asked!: () => void;
    const walletAsked = new Promise<void>(resolve => { asked = resolve; });
    state.connect = () => new Promise(resolve => {
      setTimeout(() => resolve([payer]), delayMs);
      asked();
    });
    return walletAsked;
  };

  // Before quote expiry: unlocking the wallet after 20 s still connects.
  const askedBefore = delayedConnect(20_000);
  const beforeExpiry = tab();
  const pendingBefore = beforeExpiry.connect();
  await askedBefore;
  t.mock.timers.tick(20_000);
  assert.deepEqual(await pendingBefore, { state: "connected" });

  // After quote expiry: unlocking after 20 s still connects without calling readCurrent.
  let reads = 0;
  state.onRead = () => { reads++; };
  const expiredOrder = review();
  t.mock.timers.tick(125_000);
  const askedAfter = delayedConnect(20_000);
  const afterExpiry = tab(expiredOrder);
  const pendingAfter = afterExpiry.connect();
  await askedAfter;
  t.mock.timers.tick(20_000);
  assert.deepEqual(await pendingAfter, { state: "connected" });
  assert.equal(reads, 0);

  // Stays pending just before 60 s, then times out at 60 s as unavailable.
  let askedStall!: () => void;
  const walletAskedStall = new Promise<void>(resolve => { askedStall = resolve; });
  state.connect = () => {
    askedStall();
    return new Promise(() => {});
  };
  const stalled = tab(expiredOrder).connect();
  await walletAskedStall;
  t.mock.timers.tick(59_999);
  const stillPending = await Promise.race([stalled, Promise.resolve("pending")]);
  assert.equal(stillPending, "pending");
  t.mock.timers.tick(1);
  assert.deepEqual(await stalled, { state: "unavailable" });
  assert.deepEqual(sends, []);
});

test("a lost request is settled by the chain: declined goes on, on its way or bought never does", async () => {
  for (const action of ["approve", "buy"] as const) {
    const { tab, state, sends, records } = fixture();
    state.allowance = action === "buy" ? total : 0n;
    state.reply = () => { throw Error("the page was left"); };
    const first = tab();
    await first.check();
    assert.deepEqual(await first[action](), { state: "unknown", action });

    // Still on its way: no tab may ask again.
    for (const step of ["settle", "check"] as const)
      assert.deepEqual(await tab()[step](), { state: "unknown", action });

    // It was mined. A batch for this order means bought, whatever was asked.
    state.mined = 1;
    state.batch = true;
    for (const step of ["settle", "check"] as const)
      assert.deepEqual(await tab()[step](), { state: "unknown", action: "buy" });
    state.chain = "0x1";
    assert.equal((await tab().settle()).state, "chain");
    state.chain = "0x64";

    // Nothing is on its way and nothing was bought: the same order goes on.
    state.batch = false;
    state.reply = to => to === token ? approval : purchase;
    const next = tab();
    assert.equal((await next.settle()).state, "check_required");
    assert.deepEqual([...records.values()], [action + ":?"], "the mark stays until the next request");
    estimate(await next.check(), action);
    // The first request turns up after all, just before the press.
    state.batch = true;
    assert.equal((await next[action]()).state, "unknown");
    assert.equal(sends.length, 1);
    state.batch = false;
    estimate(await next.check(), action);
    assert.equal((await next[action]()).state, "pending");
    assert.equal(sends.length, 2);
    assert.deepEqual([...records.values()], [action + ":" + (action === "buy" ? purchase : approval)]);
  }
});

test("a reverted purchase has failed only once the chain shows no purchase of this order", async () => {
  const { tab, state, sends, records } = fixture();
  state.allowance = total;
  const first = tab();
  await first.check();
  await first.buy();
  state.receipt = { transactionHash: purchase, from: payer, to: postage, status: "0x0" };
  // Another request is still on its way, then turns out to have bought it.
  assert.deepEqual(await tab().check(), { state: "unknown", action: "buy" });
  state.mined = 1;
  state.batch = true;
  assert.deepEqual(await tab().check(), { state: "unknown", action: "buy" });
  state.batch = "unreadable";
  assert.equal((await tab().check()).state, "unavailable");
  state.batch = false;
  assert.deepEqual(await tab().check(), { state: "purchase_failed", hash: purchase });
  assert.deepEqual([...records.values()], ["buy:" + purchase]);
  assert.deepEqual(sends, [postage]);
});

test("an approval confirmed after the page was left is used, not asked for again", async () => {
  const { tab, state, sends } = fixture();
  const first = tab();
  await first.check();
  state.reply = () => { throw Error("the page was left"); };
  await first.approve();
  state.mined = 1;
  state.allowance = total;
  state.reply = () => purchase;
  const next = tab();
  estimate(await next.check(), "buy");
  assert.equal((await next.buy()).state, "pending");
  assert.deepEqual(sends, [token, postage]);
});

// How a transaction that was replaced in the wallet could go wrong, written first:
// 1. A faster approval is mined under another hash and the payer waits for good,
//    in the same page or after a reload.
// 2. A cancelled approval does the same, or leads to a second approval.
// 3. An approval that only waits is called cancelled.
// 4. A cancelled payment is waited for, or a payment that may still arrive is
//    called failed, and somebody pays again.
for (const reload of [false, true])
  test("an approval made faster in the wallet goes on " + (reload ? "after a reload" : "in the same page"), async () => {
    const { tab, state, sends } = fixture();
    const first = tab();
    await first.check();
    await first.approve();
    assert.equal((await first.check()).state, "pending");
    // The faster one was mined. The first hash never gets a receipt.
    state.mined = 1;
    state.allowance = total;
    const wallet = reload ? tab() : first;
    estimate(await wallet.check(), "buy");
    assert.deepEqual(await wallet.buy(), { state: "pending", action: "buy", hash: purchase });
    assert.deepEqual(sends, [token, postage]);
  });

test("an approval cancelled in the wallet ends the wait and is never sent again", async t => {
  const timerStart = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: timerStart });
  t.mock.method(performance, "now", () => Date.now() - timerStart);
  for (const reload of [false, true]) {
    const { tab, state, sends } = fixture();
    const long = review();
    long.funding.expiresAtMs += 480_000;
    const first = tab(long);
    await first.check();
    await first.approve();
    const wallet = reload ? tab(long) : first;
    const waits = async (label: string, ms: number) => {
      assert.equal((await wallet.check()).state, "pending", label);
      t.mock.timers.tick(ms);
    };
    state.known = { hash: approval, from: payer, nonce: "0x0" };
    state.mined = 1;
    await waits("the network knows it", 31_000);
    state.known = null;
    state.mined = 0;
    await waits("something of the account is on its way", 31_000);
    state.mined = 1;
    // One reading may come from a node that has not heard of it yet.
    await waits("nothing is on its way", 29_999);
    await waits("not for long enough", 1);
    assert.equal((await wallet.check()).state, "approval_replaced");
    assert.equal((await wallet.approve()).state, "check_required");
    assert.deepEqual(sends, [token]);
  }
});

test("a payment replaced in the wallet has failed only once a final block shows it", async () => {
  const { tab, state, sends, records } = fixture();
  state.allowance = total;
  const first = tab();
  await first.check();
  await first.buy();
  // The page reads the number of the payment while the network still knows it.
  state.known = { hash: purchase, from: payer, nonce: "0x4" };
  const sent = { state: "pending", action: "buy", hash: purchase };
  assert.deepEqual(await tab().check(), sent);
  state.known = null;
  state.mined = 5;
  state.final = 4;
  assert.deepEqual(await tab().check(), sent, "another took its place, but not finally");
  state.final = 5;
  // A faster payment of the same order bought it. The service finds that one.
  state.batch = true;
  assert.deepEqual(await tab().check(), sent);
  state.batch = "unreadable";
  assert.deepEqual(await tab().check(), sent);
  state.batch = false;
  assert.deepEqual(await tab().check(), { state: "purchase_failed", hash: purchase });
  assert.equal(records.get(slot), "buy:" + purchase, "and it is never offered again here");
  assert.deepEqual(sends, [postage]);

  // Without its number nobody can say so.
  records.delete(slot + ".number");
  assert.deepEqual(await tab().check(), sent);
});

test("the payment's nonce is saved at send time so a fast cancel is recognised as soon as the chain is final", async () => {
  const { tab, state, sends, nonces, records } = fixture();
  const orderReview = review();
  state.allowance = total;
  state.known = {
    hash: purchase, from: payer, to: postage,
    input: orderReview.funding.review!.purchase, nonce: "0x4",
  };
  const first = tab(orderReview);
  await first.check();
  assert.deepEqual(await first.buy(), { state: "pending", action: "buy", hash: purchase });
  // Saved immediately at send time without waiting for a later poll.
  assert.equal(records.get(slot + ".number"), purchase + ":4");
  assert.deepEqual(nonces, ["4"]);

  // Fast cancel drops the original tx from the mempool before any poll runs.
  state.known = null;
  state.mined = 5;
  state.final = 4;
  assert.deepEqual(await tab(orderReview).check(), { state: "pending", action: "buy", hash: purchase },
    "never failed before finality");
  state.final = 5;
  state.batch = true;
  assert.deepEqual(await tab(orderReview).check(), { state: "pending", action: "buy", hash: purchase },
    "never failed if a sped-up payment created the batch");
  state.batch = false;
  assert.deepEqual(await tab(orderReview).check(), { state: "purchase_failed", hash: purchase });
  assert.deepEqual(sends, [postage]);

  // A transaction targeting the token contract (approval) is never saved as the purchase's nonce.
  const wrongTarget = fixture();
  wrongTarget.state.allowance = total;
  wrongTarget.state.known = { hash: purchase, from: payer, to: token, nonce: "0x2" };
  const second = wrongTarget.tab();
  await second.check();
  await second.buy();
  assert.equal(wrongTarget.records.get(slot + ".number"), undefined);
  assert.deepEqual(wrongTarget.nonces, []);
});

test("the service hears of a payment before the wallet does, and a refusal opens nothing", async () => {
  const { tab, state, sends, told } = fixture();
  const wallet = tab();
  await wallet.check();
  await wallet.approve();
  assert.deepEqual(told, [], "an approval pays nothing");
  state.receipt = receipt;
  state.allowance = total;
  for (const [refuse, expected] of [["live_price_ending", "ending"], ["live_payment_on_its_way", "on_its_way"], ["lost", "unavailable"]] as const) {
    state.refuse = refuse;
    await wallet.check();
    assert.equal((await wallet.buy()).state, expected);
  }
  assert.deepEqual(sends, [token]);
  state.refuse = "";
  await wallet.check();
  // The page stops waiting, and the payer confirms in the wallet afterwards.
  let confirm!: (hash: string) => void;
  let opened!: () => void;
  const open = new Promise<void>(resolve => { opened = resolve; });
  state.reply = () => new Promise<string>(resolve => { confirm = resolve; opened(); });
  const buying = wallet.buy();
  await open;
  assert.deepEqual(told, [["opened", 1]]);
  wallet.cancel();
  assert.equal((await buying).state, "unknown");
  confirm(purchase);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(told, [["opened", 1], ["sent", 2]]);
});
