// The page before the server, on lines that lose requests or answer late. The
// cases and the random owner are the reviewer's, who found with them how a
// purchase could be paid twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Chain } from "../packages/community-coin/chain.ts";
import { Community } from "../packages/community-coin/coin.ts";
import { Browser, World, address, type Fate } from "./community-coin-page-model.ts";

const wish = { name: "Harbor", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true };
const open = (w: World, b = new Browser(w)) => ({ b, at: (t: string | RegExp, most?: number) => w.clock.until(b.reads(t), most) });
/** A live coin and an owner who looks at Settings. */
async function live(dollars = 100) {
  const w = new World(), { b, at } = open(w), wait = (ms: number) => w.clock.until(() => false, ms); w.chain.money(51); b.load();
  assert.ok(await at("Your coin")); b.press("Continue"); assert.ok(await at("Daily rewards")); b.press("Continue"); assert.ok(await at("Create your coin")); b.press("Approve"); assert.ok(await at(/is live/)); b.press("Done"); await at("Home");
  w.chain.change((s) => { s.dollars = dollars; }); w.chain.spent = 0; b.tap("settings"); assert.ok(await at("Settings")); return { w, b, at, wait };
}
/** Approves $20 more and closes the page before the answer. */
async function closed() { const x = await live(); x.b.press("Add more"); x.b.press("Approve"); await x.w.clock.until(() => x.w.chain.purchases.length === 1); x.b.close(); return x; }
/** Only this one request, counted by its path, has another fate. */
const once = (path: string, nth: number, f: Fate) => { let k = 0; return (p: string): Fate => (p === path && ++k === nth ? f : {}); };

test("a lost answer is found again and never costs or asks for money twice", async () => {
  const { w, b, at, wait } = await live(20.01); b.press("Add more"); w.fate = once("test/approve", 1, { lost: "back" }); b.press("Approve"); assert.ok(await at("Add more, no_connection")); assert.equal(w.chain.purchases.length, 1);
  // The answer that says so gets lost as well.
  w.fate = once("funds", 1, { lost: "back" }); b.press("Approve"); assert.ok(await at("Add more, no_connection")); await wait(100);
  w.fate = () => ({}); b.press("Approve"); assert.ok(await at(/^✓ Already added: 20000000/)); assert.equal(w.chain.purchases.length, 1); assert.ok(!b.log.some((x) => /^Add \$/.test(x.text)));
  const n = new World(), first = open(n); n.chain.money(50.01); first.b.step = 2; first.b.load(); assert.ok(await first.at("Create your coin"));
  n.fate = once("test/approve", 1, { lost: "back" }); first.b.press("Approve"); assert.ok(await first.at("Create your coin, no_connection")); n.fate = () => ({}); first.b.press("Approve"); assert.ok(await first.at(/is live, 50000000/)); assert.equal(n.chain.launches, 1); assert.ok(!first.b.log.some((x) => /^Add \$/.test(x.text)));
});
test("a closed page: Settings says it until the owner goes on, however often it is tapped", async () => {
  for (const gap of [0, 300, 900, 1200]) {
    const { w, wait } = await closed(), { b, at } = open(w); b.load(); await at("Home"); let views = 0;
    w.fate = (p) => (p === "view" ? (++views === 2 ? { there: 1000, back: 400 } : { there: 400, back: 400 }) : {}); b.tap("settings"); await wait(gap); b.tap("settings"); await wait(20_000);
    assert.equal(b.says(), "✓ 20000000 coins added"); b.tap("wallet"); await wait(3000); assert.equal(b.says(), "Wallet"); b.tap("settings"); await wait(3000); assert.equal(b.says(), "✓ 20000000 coins added", "not read yet, as far as anyone knows");
    b.press("Done"); await wait(3000); assert.equal(b.says(), "Wallet"); b.tap("settings"); assert.ok(await at("Settings"));
    b.press("Add more"); b.sheet!.value = 50; b.press("Approve"); assert.ok(await at("✓ 50000000 coins added"), "the next purchase is a new one"); assert.equal(w.chain.purchases.length, 2);
  }
});
test("nothing after an approval covers what happened or offers to try again", async () => {
  const { w, b, at, wait } = await live(); b.press("Add more"); let isDown = false; w.fate = (p) => (p === "test/approve" ? ((isDown = true), {}) : isDown ? { lost: "there" } : {}); b.press("Approve"); assert.ok(await at("✓ 20000000 coins added")); await wait(60_000); assert.equal(b.says(), "✓ 20000000 coins added"); assert.deepEqual(b.unhandled, []);
  // An answer to an earlier tap that comes later than the approval's.
  const x = await live(); let views = 0; x.w.fate = (p) => (p === "view" && ++views === 1 ? { back: 9000 } : {}); x.b.tap("settings"); await x.wait(10); x.b.press("Add more"); x.b.press("Approve"); assert.ok(await x.at("✓ 20000000 coins added")); await x.wait(20_000); assert.equal(x.b.says(), "✓ 20000000 coins added");
});
test("a request for an earlier purchase that comes late leaves the next one alone", async () => {
  const { w, b, at, wait } = await live(); w.fate = once("add/done", 1, { there: 42_000 }); b.press("Add more"); b.press("Approve"); assert.ok(await at("✓ 20000000 coins added")); b.press("Done"); await at("Wallet"); await wait(2000);
  b.tap("settings"); assert.ok(await at("✓ 20000000 coins added")); b.press("Done"); await at("Wallet"); await wait(2000); b.tap("settings"); assert.ok(await at("Settings"));
  const late = w.fate; let n = 0; w.fate = (p, nth, from) => (p === "test/approve" && ++n === 1 ? { lost: "back", back: 50_000 } : late(p, nth, from)); b.press("Add more"); b.press("Approve"); assert.ok(await at("Add more, no_connection")); await wait(3000);
  b.press("Approve"); assert.ok(await at("✓ Already added: 20000000 coins")); assert.equal(w.chain.purchases.length, 2, "two were wanted");
});
test("the page that asks for money finds a launch from elsewhere, also if the next request is lost", async () => {
  const w = new World(), first = open(w), second = open(w); first.b.step = 2; first.b.load(); assert.ok(await first.at("Add $51"));
  // The owner goes on with less on the phone while the computer waits.
  w.chain.money(21); second.b.load(); assert.ok(await second.at("Add $30")); second.b.press("←"); second.b.draft.dollars = 20; second.b.press("Continue"); assert.ok(await second.at("Create your coin")); second.b.press("Approve");
  let isLost = false; w.fate = (p, _, from) => (from === first.b && p === "view" && !isLost ? ((isLost = true), { lost: "back" }) : {}); assert.ok(await second.at(/is live/)); assert.ok(await first.at(/is live/, 30_000)); assert.ok(isLost); assert.equal(w.chain.launches, 1);
});
test("whoever closes the sheet or goes back while the server still answers pays nothing", async () => {
  for (const ms of [400, 900]) { const { w, b, wait } = await live(); w.fate = () => ({ there: 300, back: 300 }); b.press("Add more"); b.press("Approve"); await wait(ms); b.press("×"); await wait(30_000); assert.equal(b.says(), "Settings"); assert.equal(w.chain.purchases.length, 0); }
  // An answer that hangs: closed, approved again, read. The first press does nothing any more.
  for (const [path, f] of [["funds", { there: 30_000 }], ["add/prepare", { back: 30_000 }]] as const) for (const has of [100, 20.01]) {
    const { w, b, at, wait } = await live(has); w.fate = once(path, 1, f); b.press("Add more"); b.press("Approve"); await wait(10_000); b.press("×"); await wait(1500); b.press("Add more"); b.press("Approve"); assert.ok(await at("✓ 20000000 coins added", 10_000)); b.press("Done"); assert.ok(await at("Wallet"));
    await wait(60_000); assert.equal(b.says(), "Wallet"); assert.equal(w.chain.purchases.length, 1);
  }
  // Back from the launch, to put in less.
  const w = new World(), { b, at } = open(w), wait = (ms: number) => w.clock.until(() => false, ms); w.chain.money(100); b.step = 2; b.load(); assert.ok(await at("Create your coin")); w.fate = once("setup/prepare", 1, { back: 20_000 }); b.press("Approve"); await wait(8000); b.press("←"); b.draft.dollars = 20; await wait(30_000);
  assert.equal(b.says(), "Daily rewards"); assert.equal(w.chain.launches, 0); b.press("Continue"); assert.ok(await at("Create your coin")); b.press("Approve"); assert.ok(await at(/is live, 20000000/)); assert.equal(w.chain.launches, 1);
});
test("a sheet closed after the approval still ends with what happened", async () => {
  const { w, b, at } = await live(); w.fate = once("test/approve", 1, { back: 8000 }); b.press("Add more"); b.press("Approve"); await w.clock.until(() => w.chain.purchases.length === 1); b.press("×"); assert.equal(b.says(), "Settings"); assert.ok(await at("✓ 20000000 coins added")); assert.equal(w.chain.purchases.length, 1);
});
test("an approval left open cannot launch again through another contract", async () => {
  const w = new World(), prepare = async () => (await w.c.prepare(address(50), wish)).calls as any[]; w.chain.money(500);
  await prepare(); w.chain.starters = [address(0x52)]; const left = await prepare(); w.chain.starters = [address(0x53), address(0x52)]; const next = await prepare(); w.chain.approve(next); assert.throws(() => w.chain.approve(left)); assert.equal(w.chain.launches, 1);
});
test("books from before the launch: the coin is found before any money is asked for", async () => {
  const w = new World(); w.chain.money(50.01); w.chain.approve((await w.c.prepare(address(50), wish)).calls as any[]);
  w.c = new Community(":memory:", "harbor", w.chain as unknown as Chain, { account: { address: address(1) }, chain: { id: 6343 } } as any); const { b, at } = open(w); b.step = 2; b.load(); assert.ok(await at(/is live, 50000000/)); assert.ok(!b.log.some((x) => /^Add \$/.test(x.text)));
});

interface Odds { loss: number; late: number; lag: number; close: number; double: number; /** Closes the sheet or goes back while the wallet has not been asked yet. */ leaves: number; /** Leaves by the tabs instead of "Done", and goes back from "Add $…". */ roams: number }
/** The same numbers for the same seed, and nothing in common with the next one. */
function random(seed: number) { let x = Math.imul(seed ^ 0x5bd1e995, 0x9e3779b1) >>> 0; return () => { x = (x + 0x6d2b79f5) >>> 0; let t = x; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/** An owner who launches, buys other amounts of coins `wishes` times and does what
 * the page says. They look at it every one to three seconds and only know what they saw.
 * `wrong` is what cost them money or a purchase. `odd` is what a very bad line
 * can still do: money asked for that is no longer needed, or a page that waits
 * for minutes. */
async function owner(o: Odds, seed: number, wishes: number) {
  const r = random(seed), w = new World(), wait = (ms: number) => w.clock.until(() => false, ms), wrong: string[] = [], odd: string[] = [], note = (what: string, to = wrong) => void to.push(`${what} (seed ${seed}, ${Math.round(w.clock.now / 1000)} s)`); let b = new Browser(w), sent = 0, pressed = 0, dollars = 0, approvedAt = 0; const wished: number[] = [];
  const pay = w.chain.approve.bind(w.chain); w.chain.approve = (calls: any[]) => { pay(calls); if (calls[0].add && !pressed) note("paid without a press"); };
  w.fate = (path) => { if (path === "test/approve") { sent++; approvedAt = w.clock.now; } const t = () => (r() < o.late ? 5000 + r() * 55_000 : 40 + r() * 400), x = r(); return { there: t(), back: t(), ...(x < o.loss / 2 ? { lost: "there" as const } : x < o.loss ? { lost: "back" as const } : {}) }; };
  w.chain.behind = () => (r() < o.lag ? r() * 2000 : 0);
  const look = async () => { await wait(1000 + r() * 2000); return b.says(); };
  /** Closes the page and opens it a minute later. Whoever sees a tick there has read it. */
  const fresh = async () => { if (b.page.text.startsWith("✓")) return; b.close(); await wait(60_000); b = new Browser(w); b.load(); };
  const bring = async (said: string, isPaid: () => boolean) => { await wait(3000 + r() * 27_000); if (b.page.text !== said) return; if (r() < o.roams) return b.press("←"); if (isPaid()) note("asked for money again", odd); w.chain.money(Number(/\d+/.exec(said)![0])); if (!(await w.clock.until(() => !b.page.text.startsWith("Add $"), 180_000))) { note(`stuck on "${b.page.text}"`, odd); await fresh(); } };
  const approve = async () => {
    const on = () => b.sheet ?? b.page, mine = on(), before = sent; if (b.sheet) b.sheet.value = dollars; pressed++; b.press("Approve"); if (r() < o.close) { await wait(r() * 5000); return fresh(); }
    if (r() < o.leaves) { await wait(r() * (r() < 0.5 ? 1000 : 10_000)); if (on() === mine && mine.busy && sent === before) { b.press(b.sheet ? "×" : "←"); await wait(500 + r() * 2000); } }
  };
  b.load(); let isOver = false;
  for (let k = 0; k < 600 && !isOver; k++) {
    const s = await look();
    if (/^Add \$/.test(s)) await bring(b.page.text, () => w.chain.launches > 0); else if (/ is live/.test(s)) { b.press("Done"); isOver = true; } else if (s === "Home") isOver = true;
    else if (b.page.buttons["Continue"]) b.press("Continue"); else if (b.page.buttons["Try again"]) b.press("Try again"); else if (b.page.buttons["Approve"] && !b.page.busy) await approve();
  }
  if (!isOver) { note("the launch never ended"); return { wrong, odd }; } if (w.chain.launches !== 1) note(`${w.chain.launches} launches`);
  const tap = async () => { b.tap("settings"); if (r() < o.double) { await wait(200 + r() * 900); if (!b.sheet) b.tap("settings"); } };
  for (let i = 0; i < wishes; i++) {
    const had = w.chain.purchases.length; sent = pressed = 0; dollars = 5 + Math.floor(r() * 40); wished.push(dollars); let isDone = false;
    for (let k = 0; k < 600 && !isDone; k++) {
      const s = await look();
      if (s.startsWith("✓")) { if (sent && b.log.at(-1)!.from >= approvedAt) isDone = true; else { b.press("Done"); await wait(500); } } else if (/^Add \$/.test(s)) await bring(b.page.text, () => w.chain.purchases.length > had);
      else if (s === "Settings") b.press("Add more"); else if (b.sheet && !b.sheet.busy) await approve(); else if (s === "Loading failed") b.press("Try again"); else if (s === "Home" || s === "Wallet") await tap();
    }
    const n = w.chain.purchases.length - had; if (n !== 1) note(`paid ${n} times`); if (!isDone) note("a purchase never ended"); if (b.page.buttons["Done"]) { if (r() < o.roams) b.tap(r() < 0.5 ? "wallet" : "home"); else b.press("Done"); } await wait(1000 + r() * 5000); if (r() < 0.2) await wait(40_000);
  }
  // Whatever still hangs comes through now, and must not pay either.
  await wait(90_000); assert.deepEqual(w.chain.purchases.map((x) => x.dollars), wrong.length ? w.chain.purchases.map((x) => x.dollars) : wished, `seed ${seed}`); w.c.close(); return { wrong, odd };
}
const lines: [string, Partial<Odds>][] = [["a good line", {}], ["lost requests", { loss: 0.3 }], ["late answers", { late: 0.1 }], ["lost and late", { loss: 0.1, late: 0.1 }], ["closed pages and double taps", { close: 0.3, double: 0.3 }], ["closed sheets and ways back", { late: 0.1, leaves: 0.7, roams: 0.3 }], ["computers that lag", { loss: 0.1, lag: 0.3 }], ["all of it", { loss: 0.1, late: 0.1, lag: 0.2, close: 0.2, double: 0.2, leaves: 0.5, roams: 0.3 }]];
/** More with SEEDS=1000. */
const SEEDS = Number(process.env.SEEDS ?? 12), FIRST = Number(process.env.FIRST ?? 1);
for (const [name, o] of lines) test(`an owner on ${name} pays once for every purchase`, async (t) => {
  const wrong: string[] = [], odd: string[] = []; for (let s = FIRST; s < FIRST + SEEDS; s++) { const x = await owner({ loss: 0, late: 0, lag: 0, close: 0, double: 0, leaves: 0, roams: 0, ...o }, s, 12); wrong.push(...x.wrong); odd.push(...x.odd); }
  t.diagnostic(`${SEEDS * 12} purchases${odd.length ? `, ${odd.join(", ")}` : ""}`); assert.deepEqual(wrong, []);
});
