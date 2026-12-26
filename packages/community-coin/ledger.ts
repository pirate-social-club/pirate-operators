// What a community's server keeps about its coin. Coins here are whole coins;
// the contract counts in 18 decimals.
import { DatabaseSync } from "node:sqlite";
import { keccak256, toHex, zeroAddress, type Address, type Hex } from "viem";
import { brings, dayOf, daily, earned, mondayOf, ruleOn, upcoming, type Rules } from "./days.ts";

export type Activity = "study" | "karaoke" | "dance";
/** `member` is everywhere the address a person signs in with, in lowercase
 * letters. Payments are numbered by it, so it has to be the same again when
 * they come back to a site that was restored from an old copy. The number of
 * their account is not: they would be paid a second time. */
export interface Completion { member: string; activity: Activity; /** Unique per result, the same on a retry. */ source: string; /** When it was performed, in seconds. */ at: number }
export interface Send { id: Hex; /** Which of the member's sends. */ n: number; member: string; to: Address; /** What was signed here last. Nothing, if only the chain knew of it. */ coins: number; state: "open" | "done" }
/** An open send that the chain knows, and what it really brought the member. */
export interface Arrived { id: Hex; coins: number }
export interface Shown {
  day: number; /** False when an earlier activity already earned this day. */ first: boolean;
  coins: number; bonus: number; streak: number; tomorrow: number; nextBonus: { day: number; coins: number } | null; empty: boolean;
}

const isMember = (m: string) => /^0x[0-9a-f]{40}$/.test(m) && m !== zeroAddress;

export class Ledger {
  #db: DatabaseSync;
  #community: string;
  #signer: Address;
  constructor(file: string, community: string, signer: Address = zeroAddress) {
    this.#community = community; this.#signer = signer;
    this.#db = new DatabaseSync(file);
    this.#db.exec(`pragma journal_mode = wal; pragma synchronous = full; pragma busy_timeout = 5000;
      create table if not exists rules (from_day integer primary key, per_day integer not null check (per_day > 0), streak integer not null) strict;
      create table if not exists days (member text not null, day integer not null, activity text not null, source text not null unique, at integer not null, coins integer not null check (coins >= 0), bonus integer not null check (bonus >= 0), primary key (member, day)) strict;
      create table if not exists sources (source text primary key, member text not null, day integer not null) strict;
      create table if not exists checked (member text primary key, wallet text not null unique, subject_hash text not null unique, verified_at integer not null) strict;
      create table if not exists sends (id text primary key, member text not null, n integer not null, wallet text not null, coins integer not null check (coins >= 0), state text not null check (state in ('open','done')), unique (member, n)) strict;
      create table if not exists taken_over (id text primary key) strict;
      create table if not exists recovered (member text primary key, coins integer not null check (coins > 0)) strict;`);
  }
  close() { this.#db.close(); }
  #all<T>(sql: string, ...v: (string | number)[]) { return this.#db.prepare(sql).all(...v) as T[]; }
  #atomic<T>(f: () => T): T {
    this.#db.exec("begin immediate");
    try { const r = f(); this.#db.exec("commit"); return r; } catch (e) { this.#db.exec("rollback"); throw e; }
  }

  rules(): Rules[] { return this.#all<{ from_day: number; per_day: number; streak: number }>("select * from rules order by from_day").map((r) => ({ from: r.from_day, perDay: r.per_day, streak: !!r.streak })); }
  /** From today for the first rules, from tomorrow for a change. */
  setRules(perDay: number, streak: boolean, now: number) {
    if (!Number.isSafeInteger(perDay) || perDay < 1 || perDay > 1_000_000) throw new Error("per_day_invalid");
    this.#atomic(() => {
      const from = this.rules().length ? dayOf(now) + 1 : dayOf(now);
      this.#db.prepare("insert into rules values (?,?,?) on conflict (from_day) do update set per_day = excluded.per_day, streak = excluded.streak").run(from, perDay, streak ? 1 : 0);
    });
  }

  #days(member: string) { return this.#all<{ day: number }>("select day from days where member = ? order by day", member).map((d) => d.day); }
  /** What each member still gets: earned, less what was sent. An open send
   * counts only once the chain knows it, and then with what it really brought.
   * It would be below zero only after an old backup was restored: what was paid
   * since then counts first. */
  #due(arrived: readonly Arrived[], member = "") {
    const only = member ? "where member = ?2" : "where ?2 = ''";
    return this.#all<{ member: string; due: number; place: number | null }>(`select d.member, max(0, d.n - coalesce(s.n, 0)) as due, c.rowid as place
      from (select member, sum(n) as n from (
        select member, coins + bonus as n from days ${only}
        union all
        select member, coins as n from recovered ${only}
      ) group by member) d
      left join (select member, sum(case when state = 'done' then sends.coins else a.coins end) as n from sends
        left join (select value ->> 'id' as id, value ->> 'coins' as coins from json_each(?1)) a on a.id = sends.id
        ${only} and (state = 'done' or a.id is not null) group by member) s on s.member = d.member
      left join checked c on c.member = d.member`, JSON.stringify(arrived), member);
  }
  due(member: string, arrived: readonly Arrived[] = []) { return this.#due(arrived, member)[0]?.due ?? 0; }
  /** The same for all checked members, or for those checked before one of them.
   * Others do not count, so accounts without a palm scan cannot use up the
   * coins. */
  owed(arrived: readonly Arrived[] = [], before?: string) {
    const place = before ? this.#all<{ rowid: number }>("select rowid from checked where member = ?", before)[0]?.rowid ?? 0 : Infinity;
    return this.#due(arrived).reduce((sum, m) => sum + (m.place !== null && m.place < place ? m.due : 0), 0);
  }

  /** A finished Study, Karaoke or Dance. `there` is what the contract holds and
   * `arrived` the open sends it had paid by then. Safe to repeat: the same
   * source gives the same answer and counts once, for one member, also if
   * another activity had earned that day already. It keeps the day it was first
   * counted for, whatever time comes with it when it is sent again. */
  complete(c: Completion, there: number, arrived: readonly Arrived[] = []): Shown {
    if (!isMember(c.member)) throw new Error("member_invalid");
    return this.#atomic(() => {
      const known = this.#all<{ member: string; day: number }>("select member, day from sources where source = ?", c.source)[0];
      if (known && known.member !== c.member) throw new Error("source_reused");
      const day = known?.day ?? dayOf(c.at), rules = this.rules(); ruleOn(rules, day);
      if (!known) this.#db.prepare("insert into sources values (?,?,?)").run(c.source, c.member, day);
      const days = this.#days(c.member);
      if (!days.includes(day)) {
        const plus = brings(days, day, rules);
        // A member without a scan has no coins kept for them yet, but alone
        // they must not collect more than there is.
        const claims = () => this.owed(arrived) + (this.isChecked(c.member) ? 0 : this.due(c.member, arrived)), before = claims();
        this.#db.prepare("insert into days values (?,?,?,?,?,?,?)").run(c.member, day, c.activity, c.source, c.at, plus.coins, plus.bonus);
        // Only what is new has to be there. After a return from an old copy
        // the chain may have paid this day already, or a part of it.
        const after = claims();
        if (after > before && after > there) this.#db.prepare("update days set coins = 0, bonus = 0 where member = ? and day = ?").run(c.member, day);
        days.push(day); days.sort((a, b) => a - b);
      }
      const mine = this.#all<{ source: string; coins: number; bonus: number }>("select source, coins, bonus from days where member = ? and day = ?", c.member, day)[0]!;
      const streak = earned(days, rules).find((d) => d.day === day)!.position, next = ruleOn(rules, day + 1);
      return { day, first: mine.source === c.source, coins: mine.coins, bonus: mine.bonus, streak, tomorrow: daily(next, streak + 1), nextBonus: upcoming(rules, streak, day + 1), empty: mine.coins + mine.bonus === 0 };
    });
  }

  /** For the streak page: a streak lives until a whole day passed without one. */
  streak(member: string, now: number) {
    const last = earned(this.#days(member), this.rules()).at(-1), today = dayOf(now);
    const days = last && last.day >= today - 1 ? last.position : 0;
    return { days, doneToday: last?.day === today, nextBonus: upcoming(this.rules(), days, last?.day === today ? today + 1 : today) };
  }
  /** Today's week, Monday first: on which days the member took part. */
  week(member: string, now: number) { const all = new Set(this.#days(member)), monday = mondayOf(dayOf(now)); return Array.from({ length: 7 }, (_, i) => all.has(monday + i)); }

  /** The coin's activity, newest first. */
  history(member: string) { return this.#all<{ day: number; activity: Activity; coins: number; bonus: number }>("select day, activity, coins, bonus from days where member = ? order by day desc", member); }

  /** The checked members who still get something, first whoever got coins
   * longest ago. So a day's ceiling that is too low for all never leaves out
   * the same members again. */
  inTurn() {
    const some = new Set(this.#due([]).flatMap((m) => (m.due > 0 ? [m.member] : [])));
    return this.#all<{ member: string }>("select c.member from checked c left join sends s on s.member = c.member group by c.member order by coalesce(max(s.rowid), 0), c.rowid").map((m) => m.member).filter((m) => some.has(m));
  }
  checkedMembers() { return this.#all<{ member: string }>("select member from checked order by rowid").map((m) => m.member); }
  isChecked(member: string) { return !!this.wallet(member); }
  wallet(member: string) { return (this.#all<{ wallet: Address }>("select wallet from checked where member = ?", member)[0]?.wallet) ?? null; }
  /** After the palm scan. One palm and one wallet belong to one member, for
   * good. `palm` is the number the provider gives for it, never its data. */
  setChecked(member: string, wallet: Address, palm: string, at: number) {
    const to = wallet.toLowerCase();
    if (!isMember(member)) throw new Error("member_invalid");
    if (!isMember(to)) throw new Error("address_invalid");
    if (!palm) throw new Error("subject_hash_invalid");
    this.#atomic(() => {
      const known = this.wallet(member);
      if (known) { if (known !== to) throw new Error("wallet_changed"); return; }
      if (this.#all("select 1 from checked where subject_hash = ?", palm).length) throw new Error("palm_taken");
      if (this.#all("select 1 from checked where wallet = ?", to).length) throw new Error("wallet_taken");
      this.#db.prepare("insert into checked values (?,?,?,?)").run(member, to, palm, at);
    });
  }

  /** The same id after a restart or from an old backup, so the contract can
   * refuse a second payment. A new server key brings new ids, so whatever a
   * stolen key used up no longer matters. */
  #idFor(member: string, n: number) { return keccak256(toHex(JSON.stringify([this.#community, this.#signer.toLowerCase(), member, n]))); }
  /** False for a send that was started with an earlier server key. */
  isCurrent(s: Send) { return s.id === this.#idFor(s.member, s.n); }

  /** The number of the member's next send. It counts the rows here, so none of
   * them may ever be deleted. Before a palm scan only the address is known that
   * they sign in with. */
  next(member: string) {
    if (!isMember(member)) throw new Error("member_invalid");
    const n = this.#all<{ n: number }>("select count(*) as n from sends where member = ?", member)[0]!.n;
    return { id: this.#idFor(member, n), n, member, to: this.wallet(member) ?? member as Address };
  }
  /** Sends a checked member what is due, or as much as can go now. One that has
   * not arrived goes out again under its own number and never grows, so it can
   * still be told from somebody else's. Null when there is nothing to send. */
  deliver(member: string, arrived: readonly Arrived[] = [], most = Infinity): Send | null {
    return this.#atomic(() => {
      if (!this.isChecked(member)) throw new Error("palm_scan_needed");
      const again = this.sends("open", member).find((s) => !arrived.some((a) => a.id === s.id));
      const coins = Math.min(this.due(member, arrived), most, again?.coins || Infinity);
      if (coins < 1) return null;
      if (!again) return this.#start(this.next(member), coins);
      this.#db.prepare("update sends set coins = ? where id = ?").run(coins, again.id);
      return { ...again, coins };
    });
  }
  /** Takes over sends that the chain knows and these books do not. What they
   * brought is written down once it is final. */
  takeOver(found: readonly ReturnType<Ledger["next"]>[]) { this.#atomic(() => { for (const s of found) { this.#start(s, 0); this.#db.prepare("insert or ignore into taken_over values (?)").run(s.id); } }); }
  #start(s: ReturnType<Ledger["next"]>, coins: number): Send { this.#db.prepare("insert into sends values (?,?,?,?,?,'open')").run(s.id, s.member, s.n, s.to, coins); return { ...s, coins, state: "open" }; }
  sends(state?: "open" | "done", member?: string): Send[] {
    return this.#all<any>("select * from sends where (?1 = '' or state = ?1) and (?2 = '' or member = ?2) order by rowid", state ?? "", member ?? "").map((s) => ({ id: s.id, n: s.n, member: s.member, to: s.wallet, coins: s.coins, state: s.state }));
  }
  /** `coins` is what the contract says this member really got. */
  markDone(id: Hex, coins: number) { this.#db.prepare("update sends set state = 'done', coins = ? where id = ? and state = 'open'").run(coins, id); }
  /** Rows written once after a return from an older copy where final chain
   * payments exceeded what the copy knew was earned. */
  recovered(member = ""): { member: string; coins: number }[] {
    return this.#all<{ member: string; coins: number }>("select member, coins from recovered where (?1 = '' or member = ?1) order by member", member).map((r) => ({ member: r.member, coins: r.coins }));
  }
  /** Members whose final chain payments exceed recorded earnings plus any
   * one-time recovery row. */
  overpaid(member = ""): { member: string; excess: number }[] {
    const only = member ? "where member = ?1" : "where ?1 = ''";
    return this.#all<{ member: string; excess: number }>(`select s.member, s.n - coalesce(d.n, 0) as excess
      from (select member, sum(coins) as n from sends ${only} and state = 'done' group by member) s
      left join (select member, sum(n) as n from (
        select member, coins + bonus as n from days ${only}
        union all
        select member, coins from recovered ${only}
      ) group by member) d on d.member = s.member
      where s.n > coalesce(d.n, 0) order by s.member`, member).map((r) => ({ member: r.member, excess: r.excess }));
  }
  /** After a return from an older copy, once taken-over sends are final, writes
   * one "recovered" row per overpaid member with the exact difference so due is
   * 0 and the next day counts in full. No streak or day comes from it, and
   * repeating it changes nothing. Never allowed without a return: there, paid
   * more than earned throws `paid_more_than_earned`. */
  recover(isReturned: boolean): { member: string; coins: number }[] {
    return this.#atomic(() => {
      if (!isReturned) {
        if (this.overpaid().length) throw new Error("paid_more_than_earned");
        return [];
      }
      const rows = this.#all<{ member: string; excess: number }>(`select s.member, s.n - coalesce(d.n, 0) as excess
        from (select member, sum(coins) as n from sends where state = 'done' group by member) s
        left join (select member, sum(coins + bonus) as n from days group by member) d on d.member = s.member
        where s.n > coalesce(d.n, 0)
          and exists (select 1 from sends x join taken_over t on t.id = x.id where x.member = s.member and x.state = 'done')
          and not exists (select 1 from sends o where o.member = s.member and o.state = 'open')
          and not exists (select 1 from recovered r where r.member = s.member)
        order by s.member`);
      for (const r of rows) this.#db.prepare("insert into recovered values (?,?)").run(r.member, r.excess);
      const remaining = this.overpaid().filter((m) => !this.sends("open", m.member).length);
      if (remaining.length) throw new Error("paid_more_than_earned");
      return rows.map((r) => ({ member: r.member, coins: r.excess }));
    });
  }
  /** Changes whenever a send starts, shrinks or is ticked off, and with every
   * palm scan or return recovery. */
  stamp() { const s = this.#all<{ a: number; b: number; c: number; d: number; e: number }>("select count(*) as a, coalesce(sum(state = 'done'), 0) as b, coalesce(sum(coins), 0) as c, (select count(*) from checked) as d, (select count(*) from recovered) as e from sends")[0]!; return `${s.a} ${s.b} ${s.c} ${s.d} ${s.e}`; }
}
