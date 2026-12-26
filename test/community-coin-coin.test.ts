// The delivery against a pretend chain, for what rarely happens on a real one.
import assert from "node:assert/strict";
import { accessSync, constants, copyFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import type { Address, Hex } from "viem";
import type { Chain, Launched, MayPay, Paid } from "../packages/community-coin/chain.ts";
import { Community, isAmount } from "../packages/community-coin/coin.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";
import type { Send } from "../packages/community-coin/ledger.ts";

const fastTmp = (() => { try { accessSync("/dev/shm", constants.W_OK); return "/dev/shm"; } catch { return tmpdir(); } })();
const ownedDir = process.env.UNIT_DIR ? null : join(fastTmp, `coin-unit-${process.pid}`), E18 = 10n ** 18n, dir = `${process.env.UNIT_DIR ?? ownedDir!}/`; mkdirSync(dir, { recursive: true });
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address;
const at = (day: number) => EPOCH + day * DAY + 100, SERVER = { account: { address: address(1) }, chain: { id: 6343 } };
/** Members go by the address they sign in with. */
const M = (name: string) => `0x${Buffer.from(name).toString("hex").padStart(40, "0")}`, A = M("a"), B = M("b"), C = M("c");

class Pretend {
  net = { chainId: 6343 };
  now = 100n; ceiling = 1_000_000; used = 0; price = 1; tried: Hex[] = [];
  held_ = new Map<string, number>(); paid_ = new Map<string, Paid & { block: bigint }>();
  /** Runs once during the next read, just before or after it looks. */ meanwhile: (() => void) | null = null; after = false;
  async block() { return this.now; }
  /** So nobody waits for real. */ waited = 0; async nextBlock() { this.waited++; this.now++; await null; }
  /** What the clock of the chain says. */ clock = at(0);
  async time() { return this.clock; }
  async held(_: Address, of: Address) { return BigInt(this.held_.get(of) ?? 0) * E18; }
  /** Whether an address of a purse or of a wallet was asked for, and for how many numbers. */ looks: { of: Address; ids: number }[] = [];
  async look(_: Address, of: Address, ids: Hex[], block?: bigint) { await null; if (block === undefined) this.looks.push({ of, ids: ids.length }); const f = this.meanwhile; if (block === undefined) this.meanwhile = null; if (!this.after && block === undefined) f?.(); const r = { there: this.held_.get(of) ?? 0, was: ids.map((i) => { const p = this.paid_.get(i); return p && p.block <= (block ?? this.now) ? { to: p.to, coins: p.coins } : null; }) }; if (block !== undefined) return r; if (this.after) f?.(); await null; return r; }
  async paid(_: Address, id: Hex, block?: bigint) { await null; const p = this.paid_.get(id); return p && p.block <= (block ?? this.now) ? { to: p.to, coins: p.coins } : null; }
  async leftToday() { return Math.max(0, this.ceiling - this.used); }
  pay(id: Hex, to: Address, coins: number) {
    const there = this.held_.get(address(2)) ?? 0;
    if (this.paid_.has(id) || coins > there || this.used + coins > this.ceiling) throw new Error("refused");
    this.held_.set(address(2), there - coins); this.held_.set(to, (this.held_.get(to) ?? 0) + coins); this.used += coins;
    this.paid_.set(id, { to, coins, block: ++this.now });
  }
  /** Asks before the signature and before the sending, as the real one. */
  async deliver(_: unknown, __: Address, s: Send, mayPay: MayPay = () => {}) { await null; if (this.paid_.has(s.id)) return; await mayPay(); await mayPay(); this.pay(s.id, s.to, s.coins); }
  /** What is in every wallet. */ dollars = 1000; ether = 0n;
  async funds(_: Address, dollars: number) { const missing = Math.max(0, Math.ceil(dollars + 1 - this.dollars)); return { pay: null, usdm: BigInt(Math.round(this.dollars * 100)) * E18 / 100n, eth: this.ether, has: this.dollars, fee: 0.5, missing, most: Math.max(0, Math.floor(this.dollars - 1)) }; }
  /** The launch contract listed first now, and those that were used. */ newest = address(7); through: Address[] = [];
  async launch(s: { attempt: Hex; starters?: Address[] }) { const starter = s.starters?.[0] ?? this.newest; this.tried.push(s.attempt); this.through.push(starter); return { starter, coins: 50_000, calls: [] }; }
  async dailyCeiling() { return BigInt(this.ceiling) * E18; }
  async addMore(_: Address, __: Launched, dollars: number) { return { coins: dollars * 1000, calls: [{ to: address(8), data: "0x", value: String(dollars) }] }; }
  async launched(_: Address, __: Hex): Promise<Launched | null> { return null; }
  /** Trading fees waiting in the market. */ fees: number | null = 0;
  async collect(_: unknown, { starter, rewards }: Launched, mayPay: MayPay = () => {}) { assert.equal(starter, address(7)); if (this.fees === null) throw new Error("no answer"); if (!this.fees) return false; await mayPay(); this.held_.set(rewards, (this.held_.get(rewards) ?? 0) + this.fees); this.fees = 0; return true; }
  async worth(_: Address, coins: number) { return coins * this.price; }
  swap(_: Address, __: Address, coins: number, least: number) { return [{ to: address(9), data: "0x", value: `${coins} ${least}` }]; }
}
const setup = { name: "Harbor", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true };
let serial = 0; const open: Community[] = [];
async function community(coins = 50_000) {
  const file = `${dir}${process.pid}-${serial++}.sqlite`, p = new Pretend(), make = (f = file, server = 1) => { const c = new Community(f, "harbor", p as unknown as Chain, { ...SERVER, account: { address: address(server) } } as any); open.push(c); return c; };
  const c = make(); await c.prepare(address(50), setup);
  // Whatever id the community uses, this owner's launch is the one that counts.
  p.launched = async (owner) => (owner === address(50) ? { starter: address(7), attempt: p.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "HARBOR", at: EPOCH } : null);
  p.held_.set(address(2), coins); assert.equal(await c.confirm(), true);
  let n = 0; const play = (m: string, day: number) => c.complete({ member: m, activity: "study", source: `${m}${day}-${n++}`, at: at(day) });
  return { c, p, play, file, make };
}
afterEach(() => { for (const c of open.splice(0)) try { c.close(); } catch {} for (let i = 0; i < serial; i++) for (const s of ["", "-wal", "-shm", ".old"]) rmSync(`${dir}${process.pid}-${i}.sqlite${s}`, { force: true }); });
after(() => { if (ownedDir) rmSync(ownedDir, { recursive: true, force: true }); });

test("dollars and cents are fine, fractions of a cent are not", () => {
  for (const d of [1, 1.1, 19.99, 50, 1234.56, 10_000]) assert.ok(isAmount(d), String(d));
  for (const d of [0, 0.99, 1.005, 19.999, 10_000.01, NaN, Infinity]) assert.ok(!isAmount(d), String(d));
});

test("what the owner chose waits for the money, also after a restart", async () => {
  const file = `${dir}${process.pid}-${serial++}.sqlite`, p = new Pretend(), make = () => { const c = new Community(file, "harbor", p as unknown as Chain, SERVER as any); open.push(c); return c; };
  p.dollars = 0; const c = make(); assert.equal(c.draft(), null);
  assert.throws(() => c.keep({ ...setup, symbol: "?" }), /symbol_invalid/); assert.equal(c.draft(), null);
  c.keep({ ...setup, dollars: 20 }); c.keep(setup);
  assert.deepEqual(await c.funds(address(50), 50, "launch"), { came: 0, note: null, has: 0, fee: 0.5, missing: 51, pays: 0 });
  await assert.rejects(c.funds(address(50), 0.5, "launch"), /amount_invalid/);
  c.close(); const again = make(); assert.deepEqual(again.draft(), setup);
  p.dollars = 51; assert.equal((await again.funds(address(50), 50, "launch")).missing, 0);
});

test("goes on with a little less when an exchange kept its fee", async () => {
  const { c, p } = await community(), ask = async (d: number, who = address(50)) => { const f = await c.funds(who, d, "add"); return f.missing ? `add ${f.missing}` : `pays ${f.pays}`; };
  p.dollars = 0; assert.equal(await ask(50), "add 51");
  p.dollars = 45.9; assert.equal(await ask(50), "add 6", "$44 is less than 90%");
  p.dollars = 46; assert.equal(await ask(50), "pays 45"); assert.equal(await ask(50), "pays 45", "asking again changes nothing");
  p.dollars = 51; assert.equal(await ask(50), "pays 50");
  p.dollars = 80; assert.equal(await ask(50), "pays 50");
  // Small amounts wait for all of it: nine tenths are less than a dollar off.
  for (const d of [1, 2, 5, 9]) { p.dollars = 0; await ask(d); p.dollars = d + 0.99; assert.equal(await ask(d), "add 1", `$${d}`); }
});
test("never lowers the amount for money that was there before", async () => {
  const { c, p, make } = await community(), ask = async (d: number, who = address(50), x = c) => { const f = await x.funds(who, d, "add"); return f.missing ? `add ${f.missing}` : `pays ${f.pays}`; };
  p.dollars = 47; assert.equal(await ask(50), "add 4"); assert.equal(await ask(50), "add 4");
  p.dollars = 48; assert.equal(await ask(50), "pays 47", "money came after the question");
  assert.equal(await ask(49), "add 2", "a new amount is a new question");
  p.dollars = 47; await ask(50); p.ether = 1n; assert.equal(await ask(50), "pays 46", "ETH counts as well");
  // Before the launch the owner may change the wallet; coins are added by the one that launched.
  const q = new Pretend(), d = new Community(`${dir}${process.pid}-${serial++}.sqlite`, "harbor", q as unknown as Chain, SERVER as any); open.push(d);
  q.dollars = 47; await d.funds(address(50), 50, "launch"); q.dollars = 48; assert.equal((await d.funds(address(50), 50, "launch")).pays, 47); assert.equal((await d.funds(address(51), 50, "launch")).missing, 3, "another wallet is a new question");
  await assert.rejects(ask(50, address(51)), /wrong_wallet/); await assert.rejects(c.prepareMore(address(51), 50), /wrong_wallet/);
  p.ether = 0n; p.dollars = 0; assert.equal(await ask(50), "add 51", "the wallet was emptied for something else"); c.close(); const again = make(); p.dollars = 47; assert.equal(await ask(50, address(50), again), "pays 46", "also after a restart");
  again.forget("add"); assert.equal(await ask(50, address(50), again), "add 4");
});

test("a balance above the daily ceiling arrives in parts", async () => {
  const { c, p, play } = await community(); p.ceiling = 3000;
  for (let d = 0; d < 4; d++) await play(A, d);
  c.ledger.setChecked(A, address(11), "palm of a", 0);
  assert.deepEqual(await c.ready(A, address(11)), { coins: 3000, moreTomorrow: true });
  assert.equal(await c.deliver(A), false); assert.equal(p.held_.get(address(11)), 3000); assert.equal(await c.deliver(A), false, "nothing more today");
  assert.deepEqual(await c.ready(A, address(11)), { coins: 3000, moreTomorrow: true });
  assert.equal(await c.balance(A, address(11)), 4600);
  p.used = 0; p.now += 20n;
  assert.deepEqual(await c.ready(A, address(11)), { coins: 4600, moreTomorrow: false });
  assert.equal(await c.deliver(A), true); assert.equal(p.held_.get(address(11)), 4600);
  assert.equal(await c.balance(A, address(11)), 4600); assert.equal(await c.deliver(A), true, "nothing there is all there is");
});

test("a delivery under way costs nobody their day", async () => {
  const { c, p, play } = await community(6000);
  for (let d = 0; d < 4; d++) await play(A, d);
  c.ledger.setChecked(A, address(11), "palm of a", 0); c.ledger.setChecked(B, address(12), "palm of b", 0);
  await c.deliver(A);
  assert.equal(c.ledger.sends("open").length, 1, "arrived, but not yet final");
  assert.equal((await play(B, 3)).coins, 1000);
  assert.equal((await c.stock()).left, 400);
});

test("coins that move during a read are counted once", async () => {
  for (const after of [false, true]) {
    const { c, p, play } = await community(); p.after = after;
    await play(A, 0); c.ledger.setChecked(A, address(11), "palm of a", 0);
    const s = c.ledger.deliver(A)!;
    p.meanwhile = () => p.pay(s.id, s.to, s.coins);
    assert.equal(await c.balance(A, address(11)), 1000);
    await play(A, 1);
    p.meanwhile = () => { const t = c.ledger.deliver(A, [s])!; p.pay(t.id, t.to, t.coins); };
    assert.equal(await c.balance(A, address(11)), 2100);
  }
});

test("new coins do not wait for an earlier delivery to become final", async () => {
  const { c, p, play } = await community();
  await play(A, 0); c.ledger.setChecked(A, address(11), "palm of a", 0); await c.deliver(A);
  await play(A, 1); await Promise.all([c.deliver(A), c.deliver(A)]);
  assert.equal(p.held_.get(address(11)), 2100);
});

test("ids used up by a stolen key stop the member's payment, and a new key puts it right", async () => {
  // The thief only uses up the number, or takes coins with it.
  for (const took of [0, 700]) {
    const { c, p, play, make, file } = await community();
    // They know how ids are made; a second set of books gives them away.
    const thief = make(`${file}.old`), ids: Hex[] = [];
    thief.ledger.setRules(1000, true, at(0)); thief.ledger.setChecked(A, address(11), "palm of a", 0);
    for (let d = 0; d < 3; d++) { thief.ledger.complete({ member: A, activity: "study", source: `t${d}`, at: at(d) }, 1e6); ids.push(thief.ledger.deliver(A, thief.ledger.sends("open"))!.id); }
    p.pay(ids[0]!, address(66), took); p.pay(ids[1]!, address(66), 500);
    await play(A, 0); await play(A, 1); c.ledger.setChecked(A, address(11), "palm of a", 0);
    await assert.rejects(c.deliver(A), /send_taken/);
    assert.equal(await c.balance(A, address(11)), 2100, "still owed, not written off");
    assert.equal((await play(B, 1)).coins, 1000, "others go on");
    c.close(); const next = make(file, 3);
    await next.deliver(A);
    assert.equal(p.held_.get(address(11)), 2100);
    assert.equal(await next.balance(A, address(11)), 2100);
  }
});

test("a send that no longer fits shrinks instead of blocking the member", async () => {
  const { c, p, play } = await community();
  for (let d = 0; d < 4; d++) await play(A, d);
  c.ledger.setChecked(A, address(11), "palm of a", 0);
  // Started, not sent, and then the owner lowers the ceiling.
  const s = c.ledger.deliver(A)!; assert.equal(s.coins, 4600);
  p.ceiling = 0; assert.equal(await c.deliver(A), false, "on its way, but it did not go"); assert.equal(await c.balance(A, address(11)), 4600);
  p.ceiling = 1500; await c.deliver(A);
  assert.equal(p.held_.get(address(11)), 1500);
  assert.equal(await c.balance(A, address(11)), 4600);
  p.used = 0; p.ceiling = 1_000_000; await c.deliver(A); assert.equal(p.held_.get(address(11)), 4600); assert.equal(p.waited, 0, "it arrived as it was signed, so nobody waits");
  // The larger one was on its way after all and arrives first: it counts once.
  await play(A, 4); const before = c.ledger.sends("open"), t = c.ledger.deliver(A, before)!; assert.equal(c.ledger.deliver(A, before, 400)!.id, t.id); p.pay(t.id, t.to, t.coins);
  await c.deliver(A); assert.equal(p.held_.get(address(11)), 6000);
  assert.equal(await c.balance(A, address(11)), 6000);
});

test("a backup from before the palm scan does not pay a second wallet", async () => {
  const { c, p, play, file, make } = await community();
  await play(A, 0); c.close(); copyFileSync(file, `${file}.old`);
  const lost = make(); lost.ledger.setChecked(A, address(11), "palm of a", 0); await lost.deliver(A); lost.close();
  const old = make(`${file}.old`); old.ledger.setChecked(A, address(12), "palm of a", 0);
  await assert.rejects(old.deliver(A), /send_taken/);
  assert.deepEqual([p.held_.get(address(11)), p.held_.get(address(12)) ?? 0], [1000, 0]);
});

test("books restored from an old backup do not pay twice", async () => {
  const { c, p, play, file, make } = await community();
  await play(A, 0); await play(A, 1); c.ledger.setChecked(A, address(11), "palm of a", 0);
  c.close(); copyFileSync(file, `${file}.old`);
  const lost = make(); await lost.deliver(A); assert.equal(p.held_.get(address(11)), 2100); lost.close();
  const old = make(`${file}.old`);
  await old.complete({ member: A, activity: "study", source: "later", at: at(2) });
  await old.deliver(A);
  assert.equal(p.held_.get(address(11)), 3300);
  assert.equal(await old.balance(A, address(11)), 3300);
});

test("an old copy pays nothing and tells no balance before it knows what was paid since", async () => {
  const { c, p, play, file, make } = await community();
  for (const d of [0, 1, 2]) await play(A, d); c.scanned(A, address(11), "palm of a", 0); c.close(); copyFileSync(file, `${file}.old`);
  // The server that was copied goes on, and pays twice after that.
  const still = make(), day = (x: Community, d: number, source = `${d}`) => x.complete({ member: A, activity: "study", source, at: at(d) });
  p.ceiling = 2100; await still.deliver(A); p.used = 0; p.ceiling = 1_000_000; await still.deliver(A); assert.equal(p.held_.get(address(11)), 3300);
  // The same key and an old copy, and the chain does not answer.
  const old = make(`${file}.old`); assert.equal(old.ledger.due(A), 3300); p.look = async () => { throw new Error("no answer"); };
  for (const f of [() => old.deliver(A), () => old.deliverAll(), () => old.balance(A, address(11)), () => old.ready(A, address(11)), () => old.stock(), () => day(old, 3), () => old.catchUp()]) await assert.rejects(f(), /no answer/);
  assert.deepEqual([p.held_.get(address(11)), old.ledger.sends().length], [3300, 0]);
  delete (p as any).look;
  assert.equal(await old.balance(A, address(11)), 3300); p.now += 20n; await old.settle(); assert.deepEqual(old.ledger.sends().map((s) => s.coins), [2100, 1200]);
  assert.deepEqual(old.ledger.sends().map((s) => s.id), still.ledger.sends().map((s) => s.id));
  // Both go on side by side, whoever is faster. Together they never pay more
  // than one of them owes.
  const earned = (x: Community) => x.ledger.history(A).reduce((s, h) => s + h.coins + h.bonus, 0);
  for (let d = 3; d < 9; d++) for (const x of d % 2 ? [still, old] : [old, still]) { await day(x, d); await x.deliver(A); assert.ok(p.held_.get(address(11))! <= Math.max(earned(still), earned(old))); }
  assert.deepEqual([p.held_.get(address(11)), earned(still)], [17_600, 17_600]); assert.equal(await old.balance(A, address(11)), 17_600);
});

test("return epochs: closed days up to D, exact numbers after D, unknown member, lagging chain, two returns, same copy restored twice, and conflict shortage", async () => {
  // 1. SECOND.md #1 and #3 with exact numbers: 2,100 paid against 1,000 in the copy;
  // return on D = 1 (and also D = 2 -> new day 3): closed day <= D keeps streak with 0 coins,
  // and a new day > D has EXACTLY 1,000 due and pays out cleanly -> 3,100 total.
  for (const returnDay of [1, 2]) {
    const { c, p, play, file, make } = await community();
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    c.close(); copyFileSync(file, `${file}.old`);
    const lost = make();
    await lost.complete({ member: A, activity: "study", source: `lost-d1-${returnDay}`, at: at(1) });
    await lost.deliver(A); lost.close();
    assert.equal(p.held_.get(address(11)), 2100);
    p.now += 20n; p.clock = at(returnDay);

    const ret = make(`${file}.old`); ret.returnCopy = `copy-d${returnDay}`;
    await ret.catchUp();
    assert.equal(ret.ledger.closedDay(), returnDay);
    assert.equal(await ret.balance(A, address(11)), 2100);

    // Completing a closed day (<= D) brings 0 coins with closed: true and pays nothing new.
    const closedPlay = await ret.complete({ member: A, activity: "study", source: `closed-${returnDay}`, at: at(returnDay) });
    assert.deepEqual([closedPlay.coins, closedPlay.bonus, closedPlay.empty, closedPlay.closed], [0, 0, false, true]);
    assert.equal(await ret.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 2100);

    // Completing the day after D (> D) brings exact full coins on top of 2,100!
    // When returnDay === 1, closedPlay kept streak 2 (days 0,1) -> day 2 earns 1200;
    // when returnDay === 2, day 1 was missed -> day 2 is streak 1 (0 coins) -> day 3 is streak 2 (1100).
    // Also test a fresh member B earning exact 1,000 on day returnDay + 1 with 0 in copy and 2,100 old paid.
    const nextDay = returnDay + 1;
    p.clock = at(nextDay);
    const freshNext = await ret.complete({ member: A, activity: "study", source: `open-${returnDay}`, at: at(nextDay) });
    const expectedNew = returnDay === 1 ? 1200 : 1100;
    assert.equal(freshNext.coins, expectedNew);
    assert.equal(ret.ledger.due(A), expectedNew);
    assert.equal(await ret.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 2100 + expectedNew);
    ret.close();
  }

  // Exact 2,100 paid against 1,000 in copy, NO closed-day activity, then 1,000 on day 2 -> EXACTLY 1,000 due -> 3,100.
  {
    const { c, p, play, file, make } = await community();
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    c.close(); copyFileSync(file, `${file}.old`);
    const lost = make();
    await lost.complete({ member: A, activity: "study", source: "exact-d1", at: at(1) });
    await lost.deliver(A); lost.close();
    assert.equal(p.held_.get(address(11)), 2100);
    p.now += 20n; p.clock = at(1);

    const ret = make(`${file}.old`); ret.returnCopy = "copy-exact";
    await ret.catchUp();
    p.clock = at(2);
    const d2 = await ret.complete({ member: A, activity: "study", source: "exact-d2", at: at(2) });
    assert.equal(d2.coins, 1000);
    assert.equal(ret.ledger.due(A), 1000);
    assert.equal(await ret.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 3100);
    ret.close();
  }

  // 2. Member unknown to the copy (joined & paid 1,000 after copy): opens wallet, closes D, earns > D, never bricks sweep.
  {
    const { c, p, file, make } = await community();
    c.close(); copyFileSync(file, `${file}.old`);
    const lost = make();
    await lost.complete({ member: B, activity: "study", source: "unk-b0", at: at(0) });
    lost.scanned(B, address(12), "palm of b", 0);
    await lost.deliver(B); lost.close();
    assert.equal(p.held_.get(address(12)), 1000);
    p.now += 20n; p.clock = at(1);

    const ret = make(`${file}.old`); ret.returnCopy = "copy-unk";
    await ret.catchUp();
    assert.equal(await ret.balance(B, address(12)), 1000);
    assert.deepEqual(await ret.deliverAll(), { failed: [], waiting: [] });
    const bClosed = await ret.complete({ member: B, activity: "study", source: "unk-b1", at: at(1) });
    assert.deepEqual([bClosed.coins, bClosed.streak, bClosed.closed], [0, 1, true]);
    p.clock = at(2);
    const bNew = await ret.complete({ member: B, activity: "study", source: "unk-b2", at: at(2) });
    assert.equal(bNew.coins, 1100);
    ret.scanned(B, address(12), "palm of b", at(2));
    assert.equal(await ret.balance(B, address(12)), 2100);
    assert.equal(await ret.deliver(B), true);
    assert.equal(p.held_.get(address(12)), 2100);
    ret.close();
  }

  // 3. Lagging chain that shows an old payment ONLY AFTER the first new day (including identical 1,000 amount collision!):
  {
    const { c, p, play, file, make } = await community();
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    c.scanned(B, address(12), "palm of b", 0);
    c.close(); copyFileSync(file, `${file}.old`);
    const lost = make();
    // A: earned day 1 (1100) and paid 2100; B: earned day 0 (1000) and paid 1000 (0 in copy!).
    await lost.complete({ member: A, activity: "study", source: "lag-a1", at: at(1) });
    await lost.complete({ member: B, activity: "study", source: "lag-b0", at: at(0) });
    await lost.deliver(A); await lost.deliver(B); lost.close();
    const hiddenPaid = new Map(p.paid_);
    const realHoldA = p.held_.get(address(11))!, realHoldB = p.held_.get(address(12))!;
    // Chain lags: hides BOTH old payments during return open AND day 2 completion + B's delivery!
    p.paid_.clear(); p.held_.set(address(11), 0); p.held_.set(address(12), 0);
    p.clock = at(1);
    const ret = make(`${file}.old`); ret.returnCopy = "copy-lag";
    await ret.catchUp();
    p.clock = at(2);
    assert.equal((await ret.complete({ member: A, activity: "study", source: "lag-a2", at: at(2) })).coins, 1000);
    assert.equal((await ret.complete({ member: B, activity: "study", source: "lag-b2", at: at(2) })).coins, 1000);
    // B delivers day 2 (1,000) while old n=0 (1,000) is STILL hidden on the lagging node!
    // Because epoch 1 uses its own random stream, it NEVER collides with old n=0!
    assert.equal(await ret.deliver(B), true);
    // Now chain catches up and reveals old payments (2,100 for A, 1,000 for B)!
    for (const [k, v] of hiddenPaid) p.paid_.set(k, v);
    p.held_.set(address(11), realHoldA);
    p.held_.set(address(12), realHoldB + (p.held_.get(address(12)) ?? 0));
    p.now += 20n;
    await ret.catchUp();
    // A has 1,000 due for day 2 (old 2,100 cancels only old 1,000); B already received 1,000 + 1,000 = 2,000!
    assert.equal(ret.ledger.due(A), 1000);
    assert.equal(ret.ledger.due(B), 0);
    assert.equal(await ret.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 3100);
    assert.equal(p.held_.get(address(12)), 2000);
    ret.close();
  }

  // 4. Two returns from consecutive copies: each epoch stays isolated, D advances to the second return.
  {
    const { c, p, play, file, make } = await community();
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    c.close(); copyFileSync(file, `${file}.copy1`);
    const s1 = make();
    await s1.complete({ member: A, activity: "study", source: "two-d1", at: at(1) });
    await s1.deliver(A); s1.close();
    p.now += 20n; p.clock = at(1);

    const r1 = make(`${file}.copy1`); r1.returnCopy = "copy-1";
    await r1.catchUp();
    p.clock = at(2);
    await r1.complete({ member: A, activity: "study", source: "two-d2", at: at(2) });
    r1.close(); copyFileSync(`${file}.copy1`, `${file}.copy2`);

    const s2 = make(`${file}.copy1`); s2.returnCopy = "copy-1";
    p.clock = at(3);
    await s2.complete({ member: A, activity: "study", source: "two-d3", at: at(3) });
    await s2.deliver(A); s2.close();
    assert.equal(p.held_.get(address(11)), 4200);
    p.now += 20n; p.clock = at(3);

    const r2 = make(`${file}.copy2`); r2.returnCopy = "copy-2";
    await r2.catchUp();
    assert.equal(r2.ledger.epochs().length, 2);
    assert.equal(r2.ledger.closedDay(), 3);
    assert.equal((await r2.complete({ member: A, activity: "study", source: "two-d3-closed", at: at(3) })).closed, true);
    p.clock = at(4);
    const d4 = await r2.complete({ member: A, activity: "study", source: "two-d4", at: at(4) });
    assert.equal(d4.coins, 1200);
    assert.equal(await r2.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 5400);
    r2.close();
  }

  // 5. THE SAME COPY RESTORED TWICE, with payments after the first return (lead's condition):
  // both returns see the exact same copy identity, yet each gets its own random stream
  // so the second return never collides with the first return's payments!
  {
    const { c, p, play, file, make } = await community();
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    await c.deliver(A); p.now += 20n; await c.settle();
    c.close();
    copyFileSync(file, `${file}.restore1`);
    copyFileSync(file, `${file}.restore2`);

    // First restoration of copy "same-copy-sha" on D = 1 -> earns day 2 (1,000) and pays it under stream_1.
    p.clock = at(1);
    const first = make(`${file}.restore1`); first.returnCopy = "same-copy-sha";
    await first.catchUp();
    const stream1 = first.ledger.epochs()[0]!.stream;
    p.clock = at(2);
    await first.complete({ member: A, activity: "study", source: "twice-d2", at: at(2) });
    assert.equal(await first.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 2000);
    first.close();
    p.now += 20n;

    // Second restoration of the EXACT SAME copy "same-copy-sha" on D = 2 -> gets a NEW random stream_2 !== stream_1,
    // closes day 2 (0 coins), earns day 3 (1,100), and pays 1,100 cleanly -> 3,100 total!
    const second = make(`${file}.restore2`); second.returnCopy = "same-copy-sha";
    await second.catchUp();
    const stream2 = second.ledger.epochs()[0]!.stream;
    assert.notEqual(stream2, stream1);
    assert.equal((await second.complete({ member: A, activity: "study", source: "twice-d2-again", at: at(2) })).closed, true);
    p.clock = at(3);
    const d3 = await second.complete({ member: A, activity: "study", source: "twice-d3", at: at(3) });
    assert.equal(d3.coins, 1100);
    assert.equal(await second.deliver(A), true);
    assert.equal(p.held_.get(address(11)), 3100);
    second.close();
  }

  // 6. Shortage with a member in conflict: purse holds ONLY 1,000; A (checked FIRST!) has a
  // wrong-wallet conflict, and in a second run a current-epoch payment above max_signed.
  // A reserves NOTHING for B's share; B earns 1,000 and receives all 1,000!
  {
    // 6a: wrong-wallet conflict under shortage
    const { c, p, play, file, make } = await community(2000);
    await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
    c.scanned(B, address(12), "palm of b", 0);
    const aConflictId = c.ledger.next(A).id;
    c.close(); copyFileSync(file, `${file}.old`);
    p.pay(aConflictId, address(66), 1000); // purse now holds ONLY 1,000!
    p.now += 20n; p.clock = at(0);

    const ret = make(`${file}.old`); ret.returnCopy = "copy-shortage";
    await ret.catchUp();
    assert.equal(ret.ledger.conflicts(A).length, 1);
    await assert.rejects(ret.deliver(A), /send_taken/);
    p.clock = at(1);
    const bEarn = await ret.complete({ member: B, activity: "study", source: "short-b1", at: at(1) });
    assert.deepEqual([bEarn.coins, bEarn.empty], [1000, false]);
    assert.deepEqual(await ret.ready(B, address(12)), { coins: 1000, moreTomorrow: false });
    const sweep = await ret.deliverAll();
    assert.equal(sweep.failed.length, 1);
    assert.match(sweep.failed[0]!, /send_taken/);
    assert.equal(p.held_.get(address(12)), 1000);
    ret.close();

    // 6b: current-epoch payment ABOVE max_signed (foreign key) stops only A and reserves nothing for B.
    const { c: c2, p: p2, play: play2 } = await community(2500);
    await play2(A, 0); c2.scanned(A, address(11), "palm of a", 0);
    c2.scanned(B, address(12), "palm of b", 0);
    const aSend = c2.ledger.deliver(A)!; // signed max_signed = 1,000
    p2.pay(aSend.id, address(11), 1500); // thief paid 1,500 > max_signed (1,000); purse left = 1,000!
    p2.now += 20n;
    await c2.settle();
    assert.equal(c2.ledger.conflicts(A).length, 1);
    await assert.rejects(c2.deliver(A), /send_taken/);
    assert.equal((await play2(B, 0)).coins, 1000);
    assert.equal(await c2.deliver(B), true);
    assert.equal(p2.held_.get(address(12)), 1000);

    // A fresh return stream has no earlier signer. Even a payment to the
    // correct wallet exceeds the signed maximum if no send was started.
    const { c: fresh, p: chain, play: earn } = await community();
    fresh.returnCopy = "copy-unsigned";
    await fresh.catchUp();
    fresh.scanned(A, address(11), "palm of a", 0);
    chain.clock = at(1);
    await earn(A, 1);
    chain.pay(fresh.ledger.next(A).id, address(11), 400);
    chain.now += 20n;
    await fresh.catchUp();
    await assert.rejects(fresh.deliver(A), /send_taken/);
    assert.equal(fresh.ledger.owed(), 0);
  }
});

test("200 random histories (days, payments, copies, returns, lagging chain, conflicts): never overpays, never loses post-D earnings, nobody blocks another", async () => {
  let seed = 1337;
  // Keep the low bits random too. A floating-point product loses them,
  // leaving odd actions such as returning a copy almost unreachable.
  const rnd = (n: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  let returns = 0, conflicts = 0, lagged = 0;
  const members = [A, B, C];
  const wallets = [address(11), address(12), address(13)];

  for (let h = 0; h < 200; h++) {
    const baseFile = `${dir}${process.pid}-fuzz-${h}`;
    const p = new Pretend();
    p.held_.set(address(2), 10_000_000);
    const mk = (f: string) => new Community(f, "harbor", p as unknown as Chain, SERVER as any);
    let curFile = `${baseFile}-cur.sqlite`;
    let srv = mk(curFile);
    await srv.prepare(address(50), setup);
    p.launched = async (owner) => (owner === address(50) ? { starter: address(7), attempt: p.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "HARBOR", at: EPOCH } : null);
    await srv.confirm();

    const copies: { file: string; id: string }[] = [];
    const creditedDayEpoch = new Map<string, Map<number, number>>(members.map((m) => [m, new Map()]));
    const totalEverCredited = new Map<string, number>(members.map((m) => [m, 0]));
    let curDay = 0, srcSeq = 0, copySeq = 0, retSeq = 0, epochCounter = 0;
    let lastD: number | null = null;
    let paidBeforeFinalEpoch = new Map<string, number>(members.map((m) => [m, 0]));
    let postDEarned = new Map<string, number>(members.map((m) => [m, 0]));
    const hiddenReads = new Set<Hex>();
    let conflictedMember: string | null = null;
    const origLook = p.look.bind(p);
    p.look = async (rewards, of, ids, block) => {
      const r = await origLook(rewards, of, ids, block);
      if (!hiddenReads.size) return r;
      return { ...r, was: r.was.map((w, idx) => (hiddenReads.has(ids[idx]!) ? null : w)) };
    };
    const flushLag = () => { hiddenReads.clear(); };

    const recordCredit = (m: string, d: number, shown: { first: boolean; coins: number; bonus: number }) => {
      if (!shown.first) return;
      const amt = shown.coins + shown.bonus;
      if (amt > 0) {
        const seen = creditedDayEpoch.get(m)!;
        assert.ok(!seen.has(d), `history ${h}: day ${d} earned coins twice across epochs (${seen.get(d)} and ${epochCounter})`);
        seen.set(d, epochCounter);
        totalEverCredited.set(m, totalEverCredited.get(m)! + amt);
        if (lastD !== null && d > lastD) postDEarned.set(m, postDEarned.get(m)! + amt);
      }
    };

    const steps = 10 + rnd(8);
    for (let step = 0; step < steps; step++) {
      if (rnd(3) === 0 && curDay < 10) curDay++;
      p.clock = at(curDay);
      const action = rnd(10);
      if (action < 4) {
        // Complete a day <= curDay for a random member.
        const m = members[rnd(3)]!;
        const d = rnd(4) === 0 && curDay > 0 ? rnd(curDay + 1) : curDay;
        const shown = await srv.complete({ member: m, activity: "study", source: `f-${h}-${srcSeq++}`, at: at(d) });
        recordCredit(m, d, shown);
      } else if (action < 6) {
        // Scan palm (same wallet).
        const idx = rnd(3), m = members[idx]!, w = wallets[idx]!;
        if (!srv.ledger.isChecked(m)) srv.scanned(m, w, `palm-${idx}`, at(curDay));
      } else if (action < 8) {
        // Deliver for a checked member (sometimes under a lagging read RPC that hides prior payments).
        const idx = rnd(3), m = members[idx]!;
        if (srv.ledger.isChecked(m) && m !== conflictedMember) {
          const useLag = !hiddenReads.size && lastD !== null && rnd(3) === 0;
          if (useLag) {
            for (const k of p.paid_.keys()) if (rnd(2) === 0) hiddenReads.add(k as Hex);
          }
          try {
            await srv.deliver(m);
          } catch (error) {
            if (!hiddenReads.size || !(error instanceof Error) || error.message !== "try_again") throw error;
          }
          if (useLag) flushLag();
        }
      } else if (action === 8 && copies.length < 3) {
        // Take a backup copy (while flushing WAL cleanly via close/reopen).
        flushLag();
        const retCopy = srv.returnCopy;
        srv.close();
        const cf = `${baseFile}-copy-${copySeq}.sqlite`;
        copyFileSync(curFile, cf);
        copies.push({ file: cf, id: `copy-${h}-${copySeq++}` });
        srv = mk(curFile); srv.returnCopy = retCopy;
      } else if (action === 9 && copies.length > 0 && retSeq < 2) {
        // Return from a random earlier copy (possibly the SAME copy twice!).
        flushLag();
        srv.close();
        p.now += 20n;
        const pick = copies[rnd(copies.length)]!;
        curFile = `${baseFile}-ret-${retSeq++}.sqlite`;
        copyFileSync(pick.file, curFile);
        srv = mk(curFile);
        srv.returnCopy = pick.id;
        returns++;
        if (p.paid_.size && rnd(2)) {
          for (const id of p.paid_.keys()) hiddenReads.add(id as Hex);
          lagged++;
        }
        await srv.catchUp();
        flushLag();
        epochCounter++;
        lastD = srv.ledger.closedDay();
        // Inject a wrong-wallet conflict on member C in ~15% of returns to verify nobody blocks another.
        if (!conflictedMember && rnd(6) === 0 && !srv.ledger.isChecked(C)) {
          srv.scanned(C, wallets[2]!, "palm-2", at(curDay));
          const cNext = srv.ledger.next(C);
          if (!p.paid_.has(cNext.id)) {
            p.pay(cNext.id, address(66), 500);
            conflictedMember = C;
            conflicts++;
          }
        }
        // Snapshot wallet balances right after return (post-D days have earned 0 so far).
        paidBeforeFinalEpoch = new Map(members.map((m, i) => [m, p.held_.get(wallets[i]!) ?? 0]));
        postDEarned = new Map(members.map((m) => [m, 0]));
      }
    }

    // Finalize: turn off lag, advance past finality, ensure one post-D day if returned, and deliver all.
    flushLag();
    p.now += 20n;
    if (lastD !== null && curDay <= lastD) {
      curDay = lastD + 1;
      p.clock = at(curDay);
    }
    for (let i = 0; i < members.length; i++) {
      const m = members[i]!, w = wallets[i]!;
      if (m === conflictedMember) continue;
      if (!srv.ledger.isChecked(m)) srv.scanned(m, w, `palm-${i}`, at(curDay));
      if (lastD !== null) {
        const shown = await srv.complete({ member: m, activity: "study", source: `final-${h}-${i}`, at: at(curDay) });
        recordCredit(m, curDay, shown);
      }
    }
    p.now += 20n;
    const sweep = await srv.deliverAll();
    // Nobody unconflicted should fail or wait.
    for (const f of sweep.failed) assert.ok(conflictedMember && f.startsWith(conflictedMember), `unexpected failure in history ${h}: ${f}`);
    assert.deepEqual(sweep.waiting, [], `unexpected waiting in history ${h}`);
    p.now += 20n;
    await srv.settle();

    for (let i = 0; i < members.length; i++) {
      const m = members[i]!, w = wallets[i]!;
      const got = p.held_.get(w) ?? 0;
      const maxWorth = totalEverCredited.get(m)!;
      assert.ok(got <= maxWorth, `history ${h} member ${i}: got ${got} > maxWorth ${maxWorth}`);
      if (m !== conflictedMember) {
        assert.equal(srv.ledger.due(m), 0, `history ${h} member ${i}: residual due`);
        if (lastD !== null) {
          assert.ok(
            got >= paidBeforeFinalEpoch.get(m)! + postDEarned.get(m)!,
            `history ${h} member ${i}: got ${got} < before ${paidBeforeFinalEpoch.get(m)} + postD ${postDEarned.get(m)}`,
          );
        }
      }
    }

    srv.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(`${baseFile}-cur.sqlite${suffix}`, { force: true });
      for (let j = 0; j < copySeq; j++) rmSync(`${baseFile}-copy-${j}.sqlite${suffix}`, { force: true });
      for (let j = 0; j < retSeq; j++) rmSync(`${baseFile}-ret-${j}.sqlite${suffix}`, { force: true });
    }
  }
  assert.ok(returns > 0 && conflicts > 0 && lagged > 0, JSON.stringify({ returns, conflicts, lagged }));
});

test("verified adoption on every path (including confirm) and stop at each write (prepare, funds, prepareMore, complete, confirm, discovery, adoptVerified)", async () => {
  // 1. adoptVerified and ordinary confirm refuse unverified signer on a returned site and ignore unrelated owners.
  const p = new Pretend(), file = `${dir}${process.pid}-${serial++}.sqlite`;
  const c = new Community(file, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
  await c.prepare(address(99), { ...setup, name: "Wrong Owner", symbol: "WRONG", perDay: 700 });
  await c.prepare(address(50), setup);
  p.held_.set(address(2), 50_000);
  const verified: Launched = { starter: address(7), attempt: `0x${"55".repeat(32)}`, coin: address(101), rewards: address(2), name: "Verified", symbol: "VER", at: EPOCH };
  c.returnCopy = "copy-verify";
  c.expectedOwner = address(50);
  c.verifySigner = async () => false;
  p.launched = async (owner) => (owner === address(50) ? verified : { ...verified, attempt: p.tried[0]!, name: "Wrong" });
  await assert.rejects(c.confirm(), /coin_key_missing_on_return/);
  assert.equal(c.coin()?.state, "prepared");
  await assert.rejects(c.adoptVerified(address(50), verified, setup), /coin_key_missing_on_return/);
  assert.equal(c.coin()?.state, "prepared");
  // Once signer verifies, mayWrite checked directly before writing live coin; then succeeds cleanly.
  c.verifySigner = async () => true;
  await assert.rejects(c.adoptVerified(address(50), verified, setup, () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  assert.equal(c.coin()?.state, "prepared");
  p.launched = async () => { throw new Error("must_not_re_query_launched"); };
  const adopted = await c.adoptVerified(address(50), verified, setup);
  assert.deepEqual([adopted.owner, adopted.attempt, adopted.name, adopted.symbol, adopted.coins], [address(50), verified.attempt, "Verified", "VER", 50_000]);
  c.close();

  // 2. prepare, discovery (#isLive), confirm, and funds refuse to write when mayWrite throws after async RPC completes.
  const q = new Pretend(), f2 = `${dir}${process.pid}-${serial++}.sqlite`;
  const d = new Community(f2, "harbor", q as unknown as Chain, SERVER as any); open.push(d);
  await assert.rejects(d.prepare(address(50), setup, () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  assert.equal(d.coin(), null);
  q.dollars = 47;
  await assert.rejects(d.funds(address(50), 50, "launch", () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  q.dollars = 48;
  assert.equal((await d.funds(address(50), 50, "launch")).missing, 3);
  // Discovery inside #isLive refuses to save found attempt when mayWrite throws.
  q.held_.set(address(2), 50_000);
  q.launched = async () => ({ starter: address(7), attempt: `0x${"44".repeat(32)}`, coin: address(101), rewards: address(2), name: "Found", symbol: "FND", at: EPOCH });
  await assert.rejects(d.prepare(address(50), setup, () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  assert.equal(d.coin(), null);
  d.close();

  // 3. prepareMore and complete refuse to write when mayWrite throws after async RPC completes.
  const { c: liveC } = await community();
  await assert.rejects(liveC.prepareMore(address(50), 20, () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  assert.deepEqual(await liveC.came(), { came: 0, note: null });
  await assert.rejects(liveC.complete({ member: A, activity: "study", source: "stop-comp", at: at(0) }, () => { throw new Error("coin_order_expired"); }), /coin_order_expired/);
  assert.equal(liveC.ledger.history(A).length, 0);
});

test("who joined after the copy is the same person after the return, and a day is paid once", async () => {
  const { c, p, file, make } = await community(); c.close(); copyFileSync(file, `${file}.old`);
  const day = (x: Community, who: string, d: number, source: string) => x.complete({ member: who, activity: "study", source, at: at(d) });
  // Signs in for the first time, earns, is scanned and paid.
  const lost = make(); await day(lost, A, 0, "first"); lost.scanned(A, address(11), "palm of a", 0); await lost.deliver(A); lost.close(); assert.equal(p.held_.get(address(11)), 1000);
  // The site comes back from the copy on the same day and knows nobody.
  const old = make(`${file}.old`); assert.equal(old.ledger.isChecked(A), false);
  await day(old, A, 0, "again"); old.scanned(A, address(11), "palm of a", 0);
  assert.equal(await old.balance(A, address(11)), 1000); assert.equal(await old.deliver(A), true); assert.equal(p.held_.get(address(11)), 1000);
  await day(old, A, 1, "next"); assert.equal(await old.deliver(A), true); assert.equal(p.held_.get(address(11)), 2100);
  // Whoever signs in with a second wallet instead starts anew there: that day's
  // coins once more, and no other day's.
  const second = make(`${file}.old`); assert.throws(() => second.scanned(B, address(12), "palm of a", 0), /palm_taken/);
  const { c: d, p: q, file: g, make: again } = await community(); d.close(); copyFileSync(g, `${g}.old`);
  const gone = again(); await day(gone, A, 0, "first"); gone.scanned(A, address(11), "palm of a", 0); await gone.deliver(A); gone.close();
  const back = again(`${g}.old`); await day(back, B, 0, "again"); back.scanned(B, address(12), "palm of a", 0); await back.deliver(B);
  assert.deepEqual([q.held_.get(address(11)), q.held_.get(address(12))], [1000, 1000]);
});

test("a day that was paid in part before the return needs only the rest", async () => {
  // Scanned before the copy or only after it: the chain knows the payment both times.
  for (const isScanned of [true, false]) {
    const { c, p, file, make } = await community(1000); if (isScanned) c.scanned(A, address(11), "palm of a", 0); c.close(); copyFileSync(file, `${file}.old`);
    const wallet = isScanned ? address(11) : A as Address, day = (x: Community, who: string, d: number, source: string) => x.complete({ member: who, activity: "study", source, at: at(d) });
    const lost = make(); await day(lost, A, 0, "first"); if (!isScanned) lost.scanned(A, wallet, "palm of a", 0);
    p.ceiling = 400; assert.equal(await lost.deliver(A), false); lost.close(); assert.deepEqual([p.held_.get(wallet), p.held_.get(address(2))], [400, 600]);
    // The site is back from the copy, and the same day is done again.
    const old = make(`${file}.old`), said = await day(old, A, 0, "again"); assert.deepEqual([said.coins, said.empty], [1000, false]);
    // The rest is this member's, and nobody else is promised it.
    if (!isScanned) old.scanned(A, wallet, "palm of a", 0);
    assert.equal(await old.balance(A, wallet), 1000); assert.equal((await old.stock()).left, 0); assert.equal((await day(old, B, 0, "b")).empty, true);
    p.used = 0; p.ceiling = 1_000_000; assert.equal(await old.deliver(A), true); assert.deepEqual([p.held_.get(wallet), p.held_.get(address(2))], [1000, 0]);
  }
});

test("two servers and one purse: a balance counts once, and nobody's day is written down as empty", async () => {
  const { c, p, play, file, make } = await community(2000); await play(A, 0); c.scanned(A, address(11), "palm of a", 0); c.close(); copyFileSync(file, `${file}.old`);
  // The restored one has compared everything. Then the first one pays.
  const old = make(`${file}.old`); await old.catchUp(); assert.equal(await old.balance(A, address(11)), 1000);
  const still = make(); await still.deliver(A); assert.deepEqual([p.held_.get(address(11)), p.held_.get(address(2))], [1000, 1000]);
  // 1,000 are left and all of them are free.
  const said = await old.complete({ member: B, activity: "study", source: "b", at: at(0) }); assert.deepEqual([said.coins, said.empty], [1000, false]);
  assert.equal(await old.balance(A, address(11)), 1000); assert.deepEqual(await old.ready(A, address(11)), { coins: 1000, moreTomorrow: false }); assert.equal((await old.stock()).left, 1000);
  // Also when it pays in the very moment in which the other one looks.
  for (const after of [false, true]) {
    const { c: d, p: q, play: go, file: g, make: again } = await community(2000); await go(A, 0); d.scanned(A, address(11), "palm of a", 0); d.close(); copyFileSync(g, `${g}.old`);
    const x = again(`${g}.old`), y = again(); q.after = after; q.meanwhile = () => { const s = y.ledger.deliver(A)!; q.pay(s.id, s.to, s.coins); };
    const b = (d: number) => x.complete({ member: B, activity: "study", source: `b${d}`, at: at(d) }); assert.equal((await b(0)).empty, false); assert.equal((await b(1)).empty, true, "this one is really too much");
  }
});

test("after a return nobody is shown the same coins twice, not even before the scan", async () => {
  // The scan and the payment came after the copy, and the member is not scanned again yet.
  const { c, p, play, file, make } = await community(2100); await play(A, 0); c.close(); copyFileSync(file, `${file}.old`);
  const lost = make(); lost.scanned(A, A as Address, "palm of a", 0); await lost.deliver(A); lost.close(); assert.equal(p.held_.get(A), 1000);
  const old = make(`${file}.old`); assert.equal(await old.balance(A, A as Address), 1000);
  // 1,100 are left, just enough for the second day.
  assert.equal((await old.complete({ member: A, activity: "study", source: "next", at: at(1) })).coins, 1100); assert.equal(await old.balance(A, A as Address), 2100);
});

test("another amount than was signed waits until it is final, and nothing is paid on top meanwhile", async () => {
  const { c, p, play } = await community(); await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
  // 1,000 were signed here, and the chain shows 400 for the same number.
  const s = c.ledger.deliver(A)!; p.pay(s.id, s.to, 400);
  assert.equal(await c.balance(A, address(11)), 1000, "400 there and 600 to come"); assert.equal((await c.stock()).left, 49_000);
  assert.deepEqual(c.ledger.sends().map((x) => [x.coins, x.state]), [[1000, "open"]], "nothing is written down yet");
  // The chain takes it back, and the 1,000 arrive in its place.
  p.nextBlock = async () => { p.waited++; p.now++; if (p.waited === 4) { p.paid_.delete(s.id); p.held_.set(address(11), 0); p.held_.set(address(2), 50_000); p.pay(s.id, s.to, 1000); } };
  assert.equal(await c.deliver(A), true); assert.equal(p.held_.get(address(11)), 1000); assert.ok(p.waited >= 4);
  // Without that the rest follows once ten blocks have passed.
  const { c: d, p: q, play: go } = await community(); await go(A, 0); d.scanned(A, address(11), "palm of a", 0); const t = d.ledger.deliver(A)!; q.pay(t.id, t.to, 400);
  assert.equal(await d.deliver(A), true); assert.equal(q.held_.get(address(11)), 1000); assert.ok(q.waited >= 9 && q.waited < 13, `${q.waited}`);
  assert.deepEqual(d.ledger.sends().map((x) => x.coins), [400, 600]);
  // The same for a payment these books did not know, when the chain takes it back for good.
  const { c: e, p: r, play: on, file, make } = await community(); await on(A, 0); e.scanned(A, address(11), "palm of a", 0); e.close(); copyFileSync(file, `${file}.old`);
  const lost = make(); await lost.deliver(A); lost.close(); const old = make(`${file}.old`); assert.equal(await old.balance(A, address(11)), 1000);
  r.paid_.clear(); r.held_.set(address(11), 0); r.held_.set(address(2), 50_000); assert.equal(await old.balance(A, address(11)), 1000); assert.equal(await old.deliver(A), true); assert.equal(r.held_.get(address(11)), 1000);
});

test("a payment that never went out goes first, and what was earned since then right behind it", async () => {
  const { c, p, play } = await community(); await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
  // The server stopped before it could send this one.
  c.ledger.deliver(A); await play(A, 1);
  assert.equal(await c.deliver(A), true); assert.equal(p.held_.get(address(11)), 2100); assert.deepEqual(c.ledger.sends().map((s) => s.coins), [1000, 1100]);
});

test("a stop ends the week before the next signature, and what was under way stays open", async () => {
  const { c, p, play, make, file } = await community(); for (const [i, m] of [A, B, C].entries()) { await play(m, 0); c.scanned(m, address(11 + i), `palm of ${m}`, 0); }
  let isStopped = false; const real = p.deliver.bind(p), signed: string[] = []; c.mayPay = async () => { if (isStopped) throw new Error("coin_delivery_held"); };
  p.deliver = async (a, b, s) => { signed.push(s.member); if (s.member === B) { isStopped = true; throw new Error("coin_delivery_held"); } return real(a, b, s); };
  await assert.rejects(c.deliverAll(), /coin_delivery_held/); assert.deepEqual(signed, [A, B]); assert.deepEqual(c.ledger.sends("open").map((s) => s.member), [A, B]);
  await assert.rejects(c.deliver(C), /coin_delivery_held/); assert.equal(c.ledger.sends().length, 2); assert.equal(await c.balance(C, address(13)), 1000, "asking is still fine"); c.close();
  p.deliver = real; const next = make(file); assert.deepEqual(await next.deliverAll(), { failed: [], waiting: [] }); assert.deepEqual([11, 12, 13].map((n) => p.held_.get(address(n))), [1000, 1000, 1000]);
});

test("wherever a week is stopped, the next start pays everybody once", async () => {
  // Asked before each member, before each signature and before each sending.
  for (let stop = 1, isOver = false; !isOver; stop++) {
    const { c, p, play, make, file } = await community(); for (const [i, m] of [A, B, C].entries()) { await play(m, 0); c.scanned(m, address(11 + i), `palm of ${m}`, 0); }
    p.fees = 5000; let asked = 0, then: number[] | null = null; const paid = () => [11, 12, 13].map((n) => p.held_.get(address(n)) ?? 0), all = () => [...paid(), p.fees!];
    c.mayPay = () => { if (++asked >= stop) { then ??= all(); throw new Error("coin_delivery_held"); } };
    await c.deliverAll().catch((e) => assert.match(String(e), /coin_delivery_held/));
    if (then) assert.deepEqual(all(), then, `nothing after the stop at ${stop}`); else { isOver = true; assert.equal(stop, 14); }
    c.close(); const next = make(file); assert.deepEqual(await next.deliverAll(), { failed: [], waiting: [] }); assert.deepEqual(paid(), [1000, 1000, 1000], `stopped at ${stop}`); next.close();
  }
});

test("a copy that is many payments behind takes over all of them", async () => {
  const { c, p, play, file, make } = await community(1_000_000); await play(A, 0); c.scanned(A, address(11), "palm of a", 0); c.close(); copyFileSync(file, `${file}.old`);
  const still = make(); for (let d = 0; d < 15; d++) { if (d) await still.complete({ member: A, activity: "study", source: `${d}`, at: at(d) }); await still.deliver(A); } const had = p.held_.get(address(11));
  const old = make(`${file}.old`); assert.equal(await old.balance(A, address(11)), had); assert.equal(old.ledger.sends().length, 15);
});

test("another amount that arrives while this one is being sent is not taken for it", async () => {
  const { c, p, play } = await community(); await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
  // Another server is faster by a moment and pays 400 under the same number.
  const real = p.deliver.bind(p); let isFirst = true; p.deliver = async (a, b, s, may) => { if (isFirst) { isFirst = false; p.pay(s.id, s.to, 400); return; } return real(a, b, s, may); };
  assert.equal(await c.deliver(A), true); assert.equal(p.held_.get(address(11)), 1000); assert.deepEqual(c.ledger.sends().map((x) => x.coins), [400, 600]);
});

test("nothing works on the main network, whoever made the chain and the client", () => {
  const make = (chainId: number, id?: number) => new Community(":memory:", "harbor", Object.assign(new Pretend(), { net: { chainId } }) as unknown as Chain, { ...SERVER, chain: id ? { id } : undefined } as any);
  for (const [a, b] of [[4326, 4326], [4326, 6343], [6343, 4326], [6343, undefined], [1, 1]] as [number, number?][]) assert.throws(() => make(a, b), /coin_mainnet_refused/, `${a} ${b}`);
  open.push(make(6343, 6343));
});

test("one look is enough to count, and it asks only about those who still get something", async () => {
  const { c, p, play } = await community(1_000_000); const M40 = Array.from({ length: 40 }, (_, i) => M(`m${i}`));
  for (const [i, m] of M40.entries()) c.scanned(m, address(1000 + i), `palm ${i}`, 0); for (const m of M40.slice(0, 5)) await play(m, 0);
  p.looks = []; await play(A, 0); await c.stock(); assert.deepEqual(p.looks, [{ of: address(2), ids: 6 }, { of: address(2), ids: 5 }]);
  p.looks = []; await c.balance(A, address(11)); assert.deepEqual(p.looks, [{ of: address(11), ids: 1 }]);
  // The week goes to those five and to nobody else.
  const real = p.deliver.bind(p), to: string[] = []; p.deliver = async (a, b, s) => { to.push(s.member); return real(a, b, s); }; p.looks = [];
  assert.deepEqual(await c.deliverAll(), { failed: [], waiting: [] }); assert.deepEqual(to, M40.slice(0, 5)); assert.ok(p.looks.length <= 6, `${p.looks.length}`);
});

test("coins that went to a stranger's wallet are never taken for the member's", async () => {
  const { c, p, play, make, file } = await community(); await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
  p.pay(c.ledger.next(A).id, address(66), 9000); c.close(); const again = make(file);
  assert.equal(await again.balance(A, address(11)), 1000); assert.equal(again.ledger.sends().length, 0);
  await assert.rejects(again.deliver(A), /send_taken/); assert.equal(p.held_.get(address(11)) ?? 0, 0);
});

test("a delivery that starts while the books are compared counts once", async () => {
  const { c, p, play } = await community(); await play(A, 0); c.scanned(A, address(11), "palm of a", 0);
  p.meanwhile = () => { const s = c.ledger.deliver(A)!; p.pay(s.id, s.to, s.coins); };
  await c.catchUp(); assert.deepEqual(c.ledger.sends().map((s) => s.coins), [1000]); assert.equal(await c.balance(A, address(11)), 1000);
});

test("a member who is scanned after a return may have been paid before it", async () => {
  const { c, p, play, file, make } = await community(); await play(A, 0); await play(A, 1); c.close(); copyFileSync(file, `${file}.old`);
  const lost = make(); lost.scanned(A, address(11), "palm of a", 0); await lost.deliver(A); lost.close();
  const old = make(`${file}.old`); assert.equal(await old.balance(B, address(12)), 0, "compared once already");
  old.scanned(A, address(11), "palm of a", 0); assert.equal(await old.balance(A, address(11)), 2100); assert.equal(p.held_.get(address(11)), 2100);
});

test("activities count from the launch on, however late anybody looks", async () => {
  const p = new Pretend(), c = new Community(`${dir}${process.pid}-${serial++}.sqlite`, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
  let n = 0; const play = (t: number) => c.complete({ member: A, activity: "study", source: `x${n++}`, at: t });
  // Nobody ever prepared a launch: for good, and the chain is not even asked.
  p.time = async () => { throw new Error("asked"); }; await assert.rejects(play(at(3)), /coin_not_live/); delete (p as any).time;
  // Prepared and not on the chain. A minute later it can no longer count.
  await c.prepare(address(50), { ...setup, perDay: 700 });
  p.clock = at(3) + 59; await assert.rejects(play(at(3)), /try_again/); p.clock = at(3) + 60; await assert.rejects(play(at(3)), /coin_not_live/);
  p.clock = at(1); await assert.rejects(play(at(3)), /try_again/, "the chain's clock is behind");
  // Launched on day 3, and the first to look is an activity on day 5.
  p.held_.set(address(2), 50_000); p.launched = async () => ({ starter: address(7), attempt: p.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "HARBOR", at: at(3) }); p.clock = at(5);
  assert.equal((await play(at(5))).coins, 700); assert.deepEqual([c.live().at, c.ledger.rules()], [at(3), [{ from: 3, perDay: 700, streak: true }]]);
  await assert.rejects(play(at(3) - 1), /coin_not_started/, "the same day, a second too early"); assert.equal((await play(at(3))).coins, 700);
});

test("a community's number on the chain never changes, or its coin is not found again", async () => {
  const p = new Pretend(), asked: Hex[] = [], c = new Community(":memory:", `0x${"ab".repeat(32)}`, p as unknown as Chain, SERVER as any); open.push(c);
  p.launched = async (_, community) => { asked.push(community); return null; }; await c.prepare(address(50), setup); await c.confirm();
  assert.equal(asked[0], "0x558f2ebac318c8ff6b2c77a8f9d4e90ef4241c8b772d8e53cf065e8a2ac4307b");
});

test("without money for the fees the week stops at the first member and says why", async () => {
  const { c, p, play } = await community(); for (const [i, m] of [A, B].entries()) { await play(m, 0); c.scanned(m, address(11 + i), `palm of ${m}`, 0); }
  let tried = 0; p.deliver = async () => { tried++; throw new Error("fee_account_empty"); };
  assert.deepEqual(await c.deliverAll(), { failed: [`${A} Error: fee_account_empty`], waiting: [] }); assert.equal(tried, 1);
  delete (p as any).deliver; assert.deepEqual(await c.deliverAll(), { failed: [], waiting: [] }); assert.deepEqual([p.held_.get(address(11)), p.held_.get(address(12))], [1000, 1000]);
});

test("if there is not enough for all, whoever was scanned first is served first", async () => {
  const { c, p, play } = await community(7000);
  for (let d = 0; d < 4; d++) { await play(A, d); await play(B, d); }
  c.ledger.setChecked(A, address(11), "palm of a", 0); c.ledger.setChecked(B, address(12), "palm of b", 0);
  assert.deepEqual(await c.ready(B, address(12)), { coins: 2400, moreTomorrow: false });
  assert.equal(await c.deliver(B), false); assert.equal(p.held_.get(address(12)), 2400);
  assert.equal(await c.deliver(A), true); assert.equal(p.held_.get(address(11)), 4600);
  assert.equal(await c.balance(B, address(12)), 4600, "the rest is still b's");
  p.held_.set(address(2), 5000); await c.deliver(B); assert.equal(p.held_.get(address(12)), 4600);
});

test("an earlier launch attempt that arrives late is the one that counts", async () => {
  const p = new Pretend(), file = `${dir}${process.pid}-${serial++}.sqlite`, c = new Community(file, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
  await c.prepare(address(50), { ...setup, symbol: "FIRST", perDay: 700 });
  await c.prepare(address(50), { ...setup, symbol: "SECOND" });
  assert.equal(await c.confirm(), false);
  p.held_.set(address(2), 50_000); p.launched = async () => ({ starter: address(7), attempt: p.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "FIRST", at: EPOCH });
  await assert.rejects(c.prepare(address(50), setup), /coin_already_live/);
  assert.deepEqual([c.coin()!.symbol, c.ledger.rules()[0]!.perDay], ["FIRST", 700]);
  assert.deepEqual([c.live().starter, c.live().coin, c.live().rewards, c.live().coins], [address(7), address(101), address(2), 50_000]);
});

test("a launch the books know nothing about is found, never paid for again", async () => {
  // Restored from a backup: one without any attempt, one with an earlier attempt.
  for (const earlier of [false, true]) {
    const p = new Pretend(), c = new Community(`${dir}${process.pid}-${serial++}.sqlite`, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
    if (earlier) await c.prepare(address(50), { ...setup, name: "Old idea", symbol: "OLD", perDay: 700 });
    p.held_.set(address(2), 50_000); p.launched = async () => ({ starter: address(7), attempt: "0xabc", coin: address(101), rewards: address(2), name: "Real", symbol: "REAL", at: EPOCH });
    assert.equal(await c.confirm(), earlier); if (!earlier) assert.throws(() => c.live(), /coin_not_live/);
    const tried = p.tried.length;
    await assert.rejects(c.prepare(address(50), { ...setup, name: "Typed again", symbol: "TYPED" }), /coin_already_live/);
    assert.equal(p.tried.length, tried); assert.deepEqual([c.live().coin, c.live().name, c.live().symbol, c.live().perDay, c.live().attempt], [address(101), "Real", "REAL", earlier ? 700 : 1000, "0xabc"]);
  }
});

test("a launch that shows only at the second look keeps what its own approval said", async () => {
  // The computer that was asked first is behind.
  const p = new Pretend(), c = new Community(`${dir}${process.pid}-${serial++}.sqlite`, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
  await c.prepare(address(50), { ...setup, symbol: "FIRST", perDay: 700 }); let looks = 0; p.held_.set(address(2), 50_000);
  p.launched = async () => (looks++ ? { starter: address(7), attempt: p.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "FIRST", at: EPOCH } : null);
  await c.prepare(address(50), { ...setup, symbol: "SECOND", perDay: 9000 }); assert.equal(await c.confirm(), true);
  assert.deepEqual([c.live().symbol, c.live().perDay, c.ledger.rules()[0]!.perDay], ["FIRST", 700, 700]);
});

test("every attempt goes through the same launch contract, also when a newer one came up", async () => {
  const p = new Pretend(), c = new Community(`${dir}${process.pid}-${serial++}.sqlite`, "harbor", p as unknown as Chain, SERVER as any); open.push(c);
  await c.prepare(address(50), setup); p.newest = address(8);
  await c.prepare(address(50), setup); await c.prepare(address(51), setup);
  assert.deepEqual(p.through, [address(7), address(7), address(7)]);
});

test("nobody is asked for money again when only the wallet's answer was lost", async () => {
  // The launch: the wallet is empty now, but the coin is there.
  const q = new Pretend(), file = `${dir}${process.pid}-${serial++}.sqlite`, d = new Community(file, "harbor", q as unknown as Chain, SERVER as any); open.push(d);
  await d.prepare(address(50), setup); q.dollars = 0; assert.equal((await d.funds(address(50), 50, "launch")).missing, 51);
  q.held_.set(address(2), 50_000); q.launched = async () => ({ starter: address(7), attempt: q.tried[0]!, coin: address(101), rewards: address(2), name: "Harbor", symbol: "HARBOR", at: EPOCH });
  assert.deepEqual(await d.funds(address(50), 50, "launch"), { came: 50_000, note: null, has: 0, fee: 0, missing: 0, pays: 0 }); assert.equal(d.live().coin, address(101));
  // More coins: the same, however often it is asked, until the owner has read it.
  q.dollars = 60; assert.equal((await d.funds(address(50), 50, "add")).pays, 50); const { note } = await d.prepareMore(address(50), 50); assert.ok(note); q.dollars = 0;
  assert.equal((await d.funds(address(50), 50, "add")).missing, 51); q.ceiling += 2500;
  for (let i = 0; i < 2; i++) assert.deepEqual(await d.funds(address(50), 50, "add"), { came: 50_000, note, has: 0, fee: 0, missing: 0, pays: 0 });
  assert.deepEqual(await d.came(), { came: 50_000, note }); d.added(note); assert.deepEqual(await d.came(), { came: 0, note: null }); assert.equal((await d.funds(address(50), 50, "add")).missing, 51);
});

test("adding more is not prepared again when only the wallet's answer was lost", async () => {
  const { c, p, make } = await community(), add = (d: number, x = c) => x.prepareMore(address(50), d);
  await assert.rejects(add(0.5), /amount_invalid/);
  const first = await add(20); assert.equal(first.calls.length, 1); assert.deepEqual([(await add(20)).calls.length, (await add(20)).note], [1, first.note], "nothing went through");
  p.ceiling += 1000; // 20,000 coins came, the answer did not
  for (let i = 0; i < 2; i++) assert.deepEqual(await add(50), { coins: 20_000, calls: [], note: first.note }, "this answer may get lost as well");
  c.added(first.note!); const second = await add(50); assert.equal(second.calls.length, 1, "once it was read the next one is a new purchase"); assert.notEqual(second.note, first.note);
  p.ceiling += 2500; c.added(first.note!); c.added("null"); assert.deepEqual(await add(50), { coins: 50_000, calls: [], note: second.note }, "a late request for the first one changes nothing");
  c.close(); assert.deepEqual(await add(50, make()), { coins: 50_000, calls: [], note: second.note }, "also after a restart");
});

test("a week that is more than a day's ceiling reaches everybody and says who still waits", async () => {
  const { c, p, play } = await community(1_000_000), all = [A, B, C], got = () => all.map((_, i) => p.held_.get(address(11 + i)) ?? 0);
  all.forEach((m, i) => c.ledger.setChecked(m, address(11 + i), `palm of ${m}`, 0)); p.ceiling = 1000; // one member a day
  const run = async () => { p.used = 0; p.now += 20n; const r = await c.deliverAll(); assert.deepEqual(r.failed, []); return r.waiting; };
  for (const m of all) await play(m, 0);
  // Again on the next days, as long as somebody waits.
  assert.deepEqual(await run(), [B, C]); assert.deepEqual(await run(), [C]); assert.deepEqual(await run(), []); assert.deepEqual(got(), [1000, 1000, 1000]);
  // And once a week only: too little for all, but not always for the same.
  for (let week = 1; week < 4; week++) { for (const m of all) await play(m, week * 7); assert.ok((await run()).length > 1); }
  assert.deepEqual(got(), [2000, 2000, 2000]);
});

test("the weekly run brings the trading fees first, and goes on without them", async () => {
  const { c, p, play } = await community(1200); // enough for one of two members
  await play(A, 0); p.held_.set(address(2), 2000); await play(B, 0); p.held_.set(address(2), 1000);
  c.ledger.setChecked(A, address(11), "palm of a", 0); c.ledger.setChecked(B, address(12), "palm of b", 0);
  p.fees = 1000; assert.deepEqual(await c.deliverAll(), { failed: [], waiting: [] });
  assert.deepEqual([p.held_.get(address(11)), p.held_.get(address(12)), p.fees], [1000, 1000, 0]);
  p.held_.set(address(2), 5000); await play(A, 1); p.fees = null;
  assert.deepEqual(await c.deliverAll(), { failed: ["fees Error: no answer"], waiting: [] }); assert.equal(p.held_.get(address(11)), 2100);
});

test("a swap never goes without a lowest price, and keeps a rise for the member", async () => {
  const { c, p } = await community(); p.price = 0.001;
  for (const bad of [0, -1, NaN, undefined as any]) await assert.rejects(c.prepareSwap(address(11), 10_000, bad), /amount_invalid/);
  await assert.rejects(c.prepareSwap(address(11), 10_000, 11), /price_changed/);
  assert.equal((await c.prepareSwap(address(11), 10_000, 10)).calls[0]!.value, "10000 9.95");
  assert.equal((await c.prepareSwap(address(11), 10_000, 5)).calls[0]!.value, "10000 9.95");
  // The price falls with every look: what is told and what is signed are one.
  let looks = 0; p.worth = async (_, coins) => coins * (0.002 - 0.0005 * looks++); const s = await c.prepareSwap(address(11), 10_000, 5);
  assert.deepEqual([looks, s.dollars, s.least, s.calls[0]!.value], [1, 20, 19.9, "10000 19.9"]);
});
