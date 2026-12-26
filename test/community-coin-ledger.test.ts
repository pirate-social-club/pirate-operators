import assert from "node:assert/strict";
import { test } from "node:test";
import { DAY, EPOCH, bonus, daily, dayOf, earned, lasts, mondayOf, nextBonus, type Rules } from "../packages/community-coin/days.ts";
import { Ledger, type Completion } from "../packages/community-coin/ledger.ts";

const R: Rules = { from: 0, perDay: 1000, streak: true };
const at = (day: number, seconds = 100) => EPOCH + day * DAY + seconds;
const total = (days: number[], rules = [R]) => earned([...new Set(days)].sort((a, b) => a - b).map((day) => day), rules).reduce((s, d) => s + d.coins + d.bonus, 0);
const fresh = () => { const l = new Ledger(":memory:", "harbor"); l.setRules(1000, true, at(0)); return l; };
let serial = 0;
const did = (member: string, day: number, more: Partial<Completion> = {}): Completion => ({ member, activity: "study", source: `s${serial++}`, at: at(day), ...more });
const wallet = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as const;
const PLENTY = 50_000_000;
/** Members go by the address they sign in with. */
const M = (name: string) => `0x${Buffer.from(name).toString("hex").padStart(40, "0")}`, A = M("a"), B = M("b"), C = M("c");

test("a day turns at 17:00 UTC, as everywhere in the app", () => {
  assert.equal(dayOf(Date.UTC(2026, 10, 4, 16, 59, 59) / 1000), 2);
  assert.equal(dayOf(Date.UTC(2026, 10, 4, 17, 0, 0) / 1000), 3);
});

test("a week starts on Monday, and a day is called after the one on which it ends", () => {
  for (let d = 0; d < 800; d++) assert.equal(mondayOf(d) === d, new Date(at(d + 1, 0) * 1000).getUTCDay() === 1, `day ${d}`);
  const l = fresh(); for (const d of [0, 2, 6, 8]) l.complete(did(A, d), PLENTY);
  assert.deepEqual(l.week(A, at(6)), [true, false, true, false, false, false, true]);
  assert.deepEqual(l.week(A, at(7)), [false, true, false, false, false, false, false]);
});

test("the amounts the owner was shown", () => {
  assert.deepEqual([1, 2, 4, 5, 10, 11, 12, 200].map((p) => daily(R, p)), [1000, 1100, 1300, 1400, 1900, 2000, 2000, 2000]);
  assert.deepEqual([1, 6, 7, 8, 14, 29, 30, 60, 90, 120].map((p) => bonus(R, p)), [0, 0, 5000, 0, 0, 0, 20000, 20000, 20000, 20000]);
  assert.deepEqual([0, 6, 7, 29, 30, 90].map((p) => nextBonus(R, p)!.day), [7, 7, 30, 30, 60, 120]);
  assert.equal(lasts(50_100_000, 100, R), 190);
  assert.deepEqual([daily({ ...R, streak: false }, 9), bonus({ ...R, streak: false }, 7), nextBonus({ ...R, streak: false }, 7)], [1000, 0, null]);
});

test("four days in a row, a second activity, a missed day", () => {
  const l = fresh();
  for (const d of [0, 1, 2]) l.complete(did(A, d), PLENTY);
  assert.deepEqual(l.complete(did(A, 3), PLENTY), { day: 3, first: true, coins: 1300, bonus: 0, streak: 4, tomorrow: 1400, nextBonus: { day: 7, coins: 5000 }, empty: false });
  assert.equal(l.complete(did(A, 3, { activity: "karaoke" }), PLENTY).first, false);
  assert.equal(l.due(A), 4600);
  assert.deepEqual(l.streak(A, at(4)), { days: 4, doneToday: false, nextBonus: { day: 7, coins: 5000 } });
  assert.equal(l.streak(A, at(5)).days, 0);
  assert.equal(l.complete(did(A, 5), PLENTY).coins, 1000);
});

test("the seventh day in a row brings the bonus once", () => {
  const l = fresh();
  for (let d = 0; d < 6; d++) l.complete(did(A, d), PLENTY);
  const seventh = l.complete(did(A, 6), PLENTY);
  assert.deepEqual([seventh.coins, seventh.bonus, seventh.nextBonus], [1600, 5000, { day: 30, coins: 20000 }]);
  assert.equal(l.due(A), 9100 + 5000);
  assert.equal(l.complete(did(A, 7), PLENTY).bonus, 0);
});

test("a dance judged late counts for the day it was danced and mends the streak", () => {
  const l = fresh();
  for (const d of [0, 1, 3, 4]) l.complete(did(A, d), PLENTY);
  assert.equal(l.streak(A, at(4)).days, 2);
  assert.equal(l.complete(did(A, 2, { activity: "dance" }), PLENTY).streak, 3);
  assert.equal(l.streak(A, at(4)).days, 5);
  assert.equal(l.due(A), total([0, 1, 2, 3, 4]));
});

test("a repeated result counts once and a result cannot be used twice", () => {
  const l = fresh(), c = did(A, 0);
  const first = l.complete(c, PLENTY);
  assert.deepEqual(l.complete(c, PLENTY), first);
  assert.equal(l.due(A), 1000);
  assert.throws(() => l.complete({ ...c, member: B }, PLENTY), /source_reused/);
  // The same for one that earned nothing, because the day was earned already.
  const second = did(A, 0, { activity: "karaoke" }), said = l.complete(second, PLENTY); assert.equal(said.first, false);
  assert.throws(() => l.complete({ ...second, member: B }, PLENTY), /source_reused/);
  assert.deepEqual(l.complete(second, PLENTY), said); assert.equal(l.due(A), 1000); assert.equal(l.due(B), 0);
});

test("a result that is sent again after a clock was put right keeps its first day", () => {
  // The answer got lost around 17:00 UTC, and the time is judged anew. Refused,
  // the site would send it for ever; counted, it would earn a second day.
  const l = fresh(), one = did(A, 0), first = l.complete(one, PLENTY), other = did(A, 0, { activity: "karaoke" }), second = l.complete(other, PLENTY);
  for (const d of [1, 30]) { assert.deepEqual(l.complete({ ...one, at: at(d) }, PLENTY), first); assert.deepEqual(l.complete({ ...other, at: at(d) }, PLENTY), second); }
  assert.deepEqual([l.due(A), l.history(A).length, l.complete(did(A, 1), PLENTY).coins], [1000, 1, 1100]);
});

test("a member is an address, never the number of an account", () => {
  // That number is another one after a return from an old copy.
  const l = fresh();
  for (const bad of ["00000000-0000-4000-8000-000000000001", "", "a", wallet(0), `0x${"AB".repeat(20)}`]) {
    assert.throws(() => l.complete(did(bad, 0), PLENTY), /member_invalid/); assert.throws(() => l.setChecked(bad, wallet(1), "palm", 0), /member_invalid/); assert.throws(() => l.next(bad), /member_invalid/);
  }
});

test("no order of arrival changes the coins, and one more day never costs any", () => {
  let x = 7; const rnd = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 3000; i++) {
    const span = 5 + rnd(100), days = Array.from({ length: 1 + rnd(span) }, () => rnd(span)), extra = rnd(span);
    assert.ok(total([...days, extra]) >= total(days), JSON.stringify({ days, extra }));
  }
  for (let i = 0; i < 40; i++) {
    const days = [...new Set(Array.from({ length: 15 }, () => rnd(20)))], l = fresh();
    for (const d of days) l.complete(did(A, d), PLENTY);
    assert.equal(l.due(A), total(days));
  }
});

test("a new daily amount starts tomorrow and leaves the past alone", () => {
  const l = fresh();
  l.complete(did(A, 0), PLENTY); l.complete(did(A, 1), PLENTY);
  l.setRules(500, true, at(1));
  assert.equal(l.due(A), 2100);
  assert.equal(l.complete(did(B, 1), PLENTY).tomorrow, 550);
  assert.equal(l.complete(did(A, 2), PLENTY).coins, 600);
  assert.throws(() => l.setRules(0, true, at(1)), /per_day_invalid/);
  assert.throws(() => l.complete(did(A, -1), PLENTY), /coin_not_started/);
});

test("nothing moves before the palm scan, everything after it, and only once", () => {
  const l = fresh();
  l.complete(did(A, 0), PLENTY);
  assert.throws(() => l.deliver(A), /palm_scan_needed/);
  l.setChecked(A, wallet(1), "palm of a", 0);
  const s = l.deliver(A)!, came = [{ id: s.id, coins: 1000 }];
  assert.deepEqual([s.coins, s.to, l.due(A), l.due(A, came)], [1000, wallet(1), 1000, 0], "due until it has arrived");
  assert.deepEqual(l.deliver(A), s, "the same one again");
  assert.equal(l.deliver(A, came), null, "nothing new to move");
  l.complete(did(A, 1), PLENTY);
  assert.deepEqual(l.deliver(A), s, "and it never grows, or it could not be told from somebody else's");
  const next = l.deliver(A, came)!;
  assert.equal(next.coins, 1100); assert.notEqual(next.id, s.id);
  assert.deepEqual(l.sends("open").map((x) => x.id), [s.id, next.id]);
  l.markDone(s.id, 1000); l.markDone(next.id, 1100);
  assert.deepEqual([l.sends("open").length, l.due(A)], [0, 0]);
});

test("a payment's number never changes: another one would be paid again", () => {
  const l = new Ledger(":memory:", `0x${"ab".repeat(32)}`, `0x${"12".repeat(20)}`), m = `0x${"34".repeat(20)}`; l.setRules(1000, true, at(0));
  l.complete(did(m, 0), PLENTY); l.setChecked(m, wallet(1), "palm", 0);
  assert.equal(l.deliver(m, [], 400)!.id, "0xeb924bfc8e6d106811ab15565433dbc4a547b15e07129337dbb1867f28191f2d");
  assert.equal(l.deliver(m, l.sends("open"), 400)!.id, "0xf4c41f88f935e756b173e52868d5eead9499df113aa7945b5a880138485e5fc5");
  // Also when the key's address comes with capital letters.
  const n = new Ledger(":memory:", `0x${"ab".repeat(32)}`, `0x${"AB".repeat(20)}`), k = new Ledger(":memory:", `0x${"ab".repeat(32)}`, `0x${"ab".repeat(20)}`); for (const x of [n, k]) x.setChecked(m, wallet(1), "palm", 0);
  assert.equal(n.next(m).id, k.next(m).id);
});

test("one palm belongs to one member", () => {
  const l = fresh(); l.setChecked(A, wallet(1), "palm", 5);
  assert.throws(() => l.setChecked(B, wallet(2), "palm", 6), /palm_taken/); assert.equal(l.isChecked(B), false);
  assert.throws(() => l.setChecked(B, wallet(2), "", 6), /subject_hash_invalid/);
  l.setChecked(A, wallet(1), "the other hand", 7); l.setChecked(B, wallet(2), "another palm", 8); assert.equal(l.wallet(B), wallet(2));
});

test("one wallet belongs to one member", () => {
  const l = fresh();
  l.setChecked(A, wallet(1), "palm of a", 0); l.setChecked(A, wallet(1), "palm of a", 0);
  assert.throws(() => l.setChecked(A, wallet(2), "palm of a", 0), /wallet_changed/);
  assert.throws(() => l.setChecked(B, wallet(1), "palm of b", 0), /wallet_taken/);
  for (const bad of [wallet(0), "0x12", "me"]) assert.throws(() => l.setChecked(C, bad as any, "palm of c", 0), /address_invalid/);
});

test("with no coins left the day keeps the streak but promises nothing", () => {
  const l = fresh();
  l.setChecked(A, wallet(1), "palm of a", 0);
  l.complete(did(A, 0), 2500);
  const second = l.complete(did(A, 1), 2000);
  assert.deepEqual([second.empty, second.coins, second.streak], [true, 0, 2]);
  assert.equal(l.due(A), 1000);
  assert.equal(l.complete(did(A, 2), 5000).coins, 1200);
});

test("what the chain has paid already needs no coins a second time", () => {
  // Back from an old copy: A's first day was paid in full, and the purse holds
  // less than B still gets.
  const l = fresh(); l.setChecked(A, wallet(1), "palm of a", 0); l.setChecked(B, wallet(2), "palm of b", 0); l.complete(did(B, 0), PLENTY);
  const s = l.next(A); l.takeOver([s]); const paid = [{ id: s.id, coins: 1000 }];
  const said = l.complete(did(A, 0), 500, paid); assert.deepEqual([said.coins, said.empty, l.due(A, paid), l.owed(paid)], [1000, false, 0, 1000]);
  assert.equal(l.complete(did(A, 1), 2099, paid).empty, true, "one coin short for both"); assert.equal(l.complete(did(A, 2), 2200, paid).coins, 1200);
});

test("accounts without a palm scan cannot use up the coins", () => {
  const l = fresh();
  for (let i = 0; i < 50; i++) l.complete(did(M(`bot${i}`), 0), 3000);
  l.setChecked(A, wallet(1), "palm of a", 0);
  assert.equal(l.owed(), 0);
  assert.equal(l.complete(did(A, 0), 3000).empty, false);
  assert.equal(l.owed(), 1000);
  const s = l.deliver(A)!;
  assert.deepEqual([l.owed(), l.owed([s]), l.owed([{ id: s.id, coins: 400 }])], [1000, 0, 600], "it is owed until it has arrived, and then what did not come");
  l.markDone(s.id, 1000); assert.equal(l.owed(), 0);
});

test("a late dance never takes coins away and never promises more than there is", () => {
  // No coins on day 6, which a late day 0 later moves onto the bonus day.
  const l = fresh(); l.setChecked(A, wallet(1), "palm of a", 0);
  for (let d = 1; d < 6; d++) l.complete(did(A, d), PLENTY);
  assert.equal(l.complete(did(A, 6), 0).empty, true);
  assert.equal(l.complete(did(A, 7), PLENTY).bonus, 5000);
  const had = l.due(A), sent = l.deliver(A)!;
  l.complete(did(A, 0, { activity: "dance" }), PLENTY);
  assert.ok(l.due(A, [sent]) > 0 && had === 12_600);
  // The seventh day moves from 10,000 coins a day back to a day with 100.
  const r = new Ledger(":memory:", "harbor"); r.setRules(100, true, at(0)); r.setRules(10_000, true, at(6));
  for (let d = 1; d < 8; d++) r.complete(did(C, d), PLENTY);
  const rich = r.due(C);
  assert.equal(r.complete(did(C, 0), PLENTY).empty, true); assert.equal(r.due(C), rich);
  // The mended streak would bring 14,100 in all; only 10,000 are there.
  const m = fresh(); m.setChecked(B, wallet(1), "palm of b", 0);
  for (const d of [0, 1, 2, 4, 5, 6]) m.complete(did(B, d), 10_000);
  assert.equal(m.owed(), 6600);
  const late = m.complete(did(B, 3, { activity: "dance" }), 10_000);
  assert.deepEqual([late.empty, late.streak, m.owed()], [true, 4, 6600]);
  assert.equal(m.streak(B, at(6)).days, 7);
});

test("whatever happens, scanned members are never promised more than there is", () => {
  let x = 11; const rnd = (n: number) => (x = (x * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 150; i++) {
    const l = fresh(), names = [A, B, C]; let there = 2000 + rnd(60_000); const before = new Map<string, number>();
    // Now and then another amount arrives than was signed here.
    const came = new Map<string, number>(), arrived = () => l.sends("open").map((s) => ({ id: s.id, coins: came.get(s.id)! }));
    for (const [k, m] of names.entries()) l.setChecked(m, wallet(k + 1), `palm of ${m}`, 0);
    for (let step = 0; step < 60; step++) {
      const m = names[rnd(3)]!;
      if (rnd(5) === 0) { const s = l.deliver(m, arrived(), 1 + rnd(20_000)); if (s) { const coins = rnd(3) ? s.coins : 1 + rnd(s.coins); came.set(s.id, coins); there -= coins; if (rnd(2)) l.markDone(s.id, coins); } }
      else if (rnd(12) === 0) l.setRules(1 + rnd(3000), rnd(4) > 0, at(rnd(30)));
      else l.complete(did(m, rnd(30)), there, arrived());
      assert.ok(l.owed(arrived()) <= there);
      const all = l.due(m, arrived()) + l.sends(undefined, m).reduce((s, y) => s + came.get(y.id)!, 0);
      assert.ok(all >= (before.get(m) ?? 0)); before.set(m, all);
    }
  }
});

test("one member without a scan cannot collect more than there is", () => {
  const l = fresh();
  for (let d = 0; d < 12; d++) l.complete(did(A, d), 10_000);
  assert.ok(l.due(A) <= 10_000);
});

test("tomorrow's rules decide what tomorrow brings", () => {
  const l = fresh();
  l.setRules(1000, false, at(0));
  assert.deepEqual([l.complete(did(A, 0), PLENTY).tomorrow, l.complete(did(B, 0), PLENTY).nextBonus, l.streak(A, at(0)).nextBonus], [1000, null, null]);
});

test("a bonus that can still be reached today follows today's rules", () => {
  const l = fresh();
  for (let d = 0; d < 6; d++) l.complete(did(A, d), PLENTY);
  l.setRules(500, false, at(6));
  assert.deepEqual(l.streak(A, at(6)).nextBonus, { day: 7, coins: 5000 });
  assert.equal(l.complete(did(A, 6), PLENTY).bonus, 5000);
  assert.equal(l.streak(A, at(6)).nextBonus, null);
});

test("after a return, final taken-over sends write one recovered row per return so the next day counts in full, and never without a return", () => {
  const l = fresh();
  l.complete(did(A, 0), PLENTY);
  l.setChecked(A, wallet(1), "palm of a", 0);
  const s0 = l.next(A);
  l.takeOver([s0]);
  const s1 = l.next(A);
  l.takeOver([s1]);

  // First send becomes final while second is still open: without a return, final paid > earned is refused.
  l.markDone(s0.id, 1500);
  assert.throws(() => l.settleReturn(null, 1), /paid_more_than_earned/);
  assert.deepEqual(l.recovered(), []);

  // Once all taken-over sends are final after a return, writes ONE recovered row
  // per (returnId, member) for the exact difference (1500 + 600 - 1000 = 1100),
  // remembering the day written, with no streak or day entry.
  l.markDone(s1.id, 600);
  assert.deepEqual(l.settleReturn("ret-1", 1), [{ returnId: "ret-1", member: A, day: 1, coins: 1100 }]);
  assert.deepEqual(l.recovered(A), [{ returnId: "ret-1", member: A, day: 1, coins: 1100 }]);
  assert.equal(l.due(A), 0);
  assert.equal(l.history(A).length, 1);
  assert.deepEqual(l.streak(A, at(2)), { days: 0, doneToday: false, nextBonus: { day: 7, coins: 5000 } });
  assert.deepEqual(l.week(A, at(0)), [true, false, false, false, false, false, false]);

  // Repeating the same return writes nothing.
  assert.deepEqual(l.settleReturn("ret-1", 1), []);
  assert.deepEqual(l.recovered(A), [{ returnId: "ret-1", member: A, day: 1, coins: 1100 }]);

  // The next day (day 2 > return day 1) counts in full instead of working off the missing 1100.
  const nextDay = l.complete(did(A, 2), PLENTY);
  assert.equal(nextDay.coins, 1000);
  assert.equal(l.due(A), 1000);
  assert.equal(l.deliver(A)!.coins, 1000);

  // Member with zero local days (joined after copy) also recovers once via recoverLateMember.
  l.setChecked(B, wallet(2), "palm of b", 0);
  const b0 = l.next(B);
  l.takeOver([b0]);
  l.markDone(b0.id, 1000);
  assert.deepEqual(l.recoverLateMember("ret-1", B, 1), { returnId: "ret-1", member: B, day: 1, coins: 1000 });
  assert.equal(l.recoverLateMember("ret-1", B, 1), null);
  assert.equal(l.due(B), 0);
  assert.equal(l.history(B).length, 0);
  assert.equal(l.streak(B, at(2)).days, 0);
  assert.equal(l.complete(did(B, 2), PLENTY).coins, 1000);
  assert.equal(l.due(B), 1000);

  // A locally created send that is not taken over is never silently recovered even on a new return.
  l.complete(did(C, 0), PLENTY);
  l.setChecked(C, wallet(3), "palm of c", 0);
  const c0 = l.deliver(C)!;
  l.markDone(c0.id, 2500);
  assert.throws(() => l.settleReturn("ret-2", 3), /paid_more_than_earned/);
  assert.deepEqual(l.recovered(C), []);
});

test("no day twice: replaying a day up to recovery day deducts from recovered first, and a second return adds only its own further difference", () => {
  // 1. Same-day return: paid 1000 on day 0, return settles on day 0 -> replaying day 0
  // drops recovered 1000 -> 0 in the same transaction, leaves due = 0, pays nothing,
  // and day 1 counts in full.
  const l = fresh();
  l.setChecked(A, wallet(1), "palm of a", 0);
  const a0 = l.next(A);
  l.takeOver([a0]);
  l.markDone(a0.id, 1000);
  assert.deepEqual(l.settleReturn("ret-1", 0), [{ returnId: "ret-1", member: A, day: 0, coins: 1000 }]);
  const replay = l.complete(did(A, 0), 0);
  assert.deepEqual([replay.coins, replay.empty, l.due(A)], [1000, false, 0]);
  assert.deepEqual(l.recovered(A), [{ returnId: "ret-1", member: A, day: 0, coins: 0 }]);
  assert.equal(l.deliver(A), null);
  const d1 = l.complete(did(A, 1), PLENTY);
  assert.deepEqual([d1.coins, l.due(A)], [1100, 1100]);
  assert.equal(l.deliver(A)!.coins, 1100);

  // 2. Partial same-day pre-return payment (400) deducts 400 and owes only the remaining 600;
  // when purse cannot cover the remaining 600, recovered is restored so paid <= earned holds.
  const p = fresh();
  p.setChecked(B, wallet(2), "palm of b", 0);
  const b0 = p.next(B);
  p.takeOver([b0]);
  p.markDone(b0.id, 400);
  p.settleReturn("ret-1", 0);
  const emptyTry = p.complete(did(B, 0), 500);
  assert.deepEqual([emptyTry.empty, emptyTry.coins, p.due(B)], [true, 0, 0]);
  assert.deepEqual(p.recovered(B), [{ returnId: "ret-1", member: B, day: 0, coins: 400 }]);
  assert.deepEqual(p.overpaid(B), []);

  const q = fresh();
  q.setChecked(B, wallet(2), "palm of b", 0);
  const qb0 = q.next(B);
  q.takeOver([qb0]);
  q.markDone(qb0.id, 400);
  q.settleReturn("ret-1", 0);
  const partialReplay = q.complete(did(B, 0), PLENTY);
  assert.deepEqual([partialReplay.coins, partialReplay.empty, q.due(B)], [1000, false, 600]);
  assert.deepEqual(q.recovered(B), [{ returnId: "ret-1", member: B, day: 0, coins: 0 }]);
  assert.equal(q.deliver(B)!.coins, 600);

  // 3. Seventh-day bonus (coins + bonus) is deducted together from recovered on same-day replay.
  const b = fresh();
  b.setChecked(C, wallet(3), "palm of c", 0);
  for (let d = 0; d < 6; d++) b.complete(did(C, d), PLENTY);
  const c0 = b.next(C);
  b.takeOver([c0]);
  b.markDone(c0.id, 7500 + 1600 + 5000);
  assert.deepEqual(b.settleReturn("ret-1", 6), [{ returnId: "ret-1", member: C, day: 6, coins: 6600 }]);
  const d6 = b.complete(did(C, 6), PLENTY);
  assert.deepEqual([d6.coins, d6.bonus, b.due(C)], [1600, 5000, 0]);
  assert.deepEqual(b.recovered(C), [{ returnId: "ret-1", member: C, day: 6, coins: 0 }]);
  assert.equal(b.deliver(C), null);

  // 4. Second return adds ONLY its own further difference, and repeating it writes nothing.
  const r = fresh();
  r.complete(did(A, 0), PLENTY);
  r.setChecked(A, wallet(1), "palm of a", 0);
  const r0 = r.next(A); r.takeOver([r0]); r.markDone(r0.id, 2100);
  assert.deepEqual(r.settleReturn("ret-1", 1), [{ returnId: "ret-1", member: A, day: 1, coins: 1100 }]);
  const r1 = r.next(A); r.takeOver([r1]); r.markDone(r1.id, 1500);
  assert.deepEqual(r.settleReturn("ret-2", 4), [{ returnId: "ret-2", member: A, day: 4, coins: 1500 }]);
  assert.deepEqual(r.settleReturn("ret-2", 4), []);
  assert.deepEqual(r.recovered(A), [
    { returnId: "ret-1", member: A, day: 1, coins: 1100 },
    { returnId: "ret-2", member: A, day: 4, coins: 1500 },
  ]);
  assert.equal(r.due(A), 0);
  assert.equal(r.complete(did(A, 5), PLENTY).coins, 1000);
  assert.equal(r.due(A), 1000);

  // 5. A recorded wallet conflict refuses delivery for that member alone while
  // excluding them from overpaid so nobody else is blocked.
  r.complete(did(B, 0), PLENTY);
  r.setChecked(B, wallet(2), "palm of b", 0);
  const bConf = r.next(B);
  r.recordConflict(bConf.id, B, wallet(99), 1000);
  assert.equal(r.conflicts(B).length, 1);
  assert.throws(() => r.deliver(B), /send_taken/);
  assert.deepEqual(r.overpaid(B), []);
});
