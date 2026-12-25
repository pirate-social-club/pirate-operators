// What a community's server keeps about its coin. Coins here are whole coins;
// the contract counts in 18 decimals.
import { DatabaseSync } from "node:sqlite";
import { keccak256, toHex, zeroAddress, type Address, type Hex } from "viem";
import { brings, dayOf, daily, earned, mondayOf, ruleOn, upcoming, type Rules } from "./days.ts";

export type Activity = "study" | "karaoke" | "dance";
export interface Completion { member: string; activity: Activity; /** Unique per result, the same on a retry. */ source: string; /** When it was performed, in seconds. */ at: number }
export interface Send { id: Hex; /** Which of the member's sends. */ n: number; member: string; to: Address; coins: number; state: "open" | "done" }
export interface Shown {
  day: number; /** False when an earlier activity already earned this day. */ first: boolean;
  coins: number; bonus: number; streak: number; tomorrow: number; nextBonus: { day: number; coins: number } | null; empty: boolean;
}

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
      create table if not exists checked (member text primary key, wallet text not null unique, subject_hash text not null unique, verified_at integer not null) strict;
      create table if not exists sends (id text primary key, member text not null, n integer not null, wallet text not null, coins integer not null check (coins >= 0), state text not null check (state in ('open','done')), unique (member, n)) strict;`);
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
  /** Earned and not yet on the way to the member's wallet. Below zero only
   * after an old backup was restored: what was paid since then counts first. */
  balance(member: string) {
    return Math.max(0, this.#all<{ n: number }>("select (select coalesce(sum(coins + bonus), 0) from days where member = ?1) - (select coalesce(sum(coins), 0) from sends where member = ?1) as n", member)[0]!.n);
  }

  /** What the contract still has to pay to checked members, or to those checked
   * before one of them. Others do not count, so accounts without a palm scan
   * cannot use up the coins. `arrived` are open sends the contract has paid. */
  owed(arrived: readonly Hex[] = [], before?: string) {
    return this.#all<{ n: number }>(`select coalesce(sum(max(0, coalesce(d.n, 0) - coalesce(s.n, 0))), 0) as n from checked c
      left join (select member, sum(coins + bonus) as n from days group by member) d on d.member = c.member
      left join (select member, sum(coins) as n from sends where state = 'done' or id in (select value from json_each(?1)) group by member) s on s.member = c.member
      where ?2 = '' or c.rowid < (select rowid from checked where member = ?2)`, JSON.stringify(arrived), before ?? "")[0]!.n;
  }

  /** A finished Study, Karaoke or Dance. `there` is what the contract holds and
   * `arrived` the open sends it had paid by then. Safe to repeat: the same
   * source gives the same answer and counts once. */
  complete(c: Completion, there: number, arrived: readonly Hex[] = []): Shown {
    const day = dayOf(c.at);
    return this.#atomic(() => {
      const rules = this.rules(); ruleOn(rules, day);
      const known = this.#all<{ member: string; day: number }>("select member, day from days where source = ?", c.source)[0];
      if (known && (known.member !== c.member || known.day !== day)) throw new Error("source_reused");
      const days = this.#days(c.member), taken = days.includes(day);
      if (!taken) {
        const plus = brings(days, day, rules);
        // A member without a scan has no coins kept for them yet, but alone
        // they must not collect more than there is.
        const free = there - this.owed(arrived) - (this.isChecked(c.member) ? 0 : this.balance(c.member));
        const isFunded = plus.coins + plus.bonus <= free;
        this.#db.prepare("insert into days values (?,?,?,?,?,?,?)").run(c.member, day, c.activity, c.source, c.at, isFunded ? plus.coins : 0, isFunded ? plus.bonus : 0);
        days.push(day); days.sort((a, b) => a - b);
      }
      const mine = this.#all<{ coins: number; bonus: number }>("select coins, bonus from days where member = ? and day = ?", c.member, day)[0]!;
      const streak = earned(days, rules).find((d) => d.day === day)!.position, next = ruleOn(rules, day + 1);
      return { day, first: !taken || !!known, coins: mine.coins, bonus: mine.bonus, streak, tomorrow: daily(next, streak + 1), nextBonus: upcoming(rules, streak, day + 1), empty: mine.coins + mine.bonus === 0 };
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

  /** Everybody who was scanned, first whoever got coins longest ago. So a day's
   * ceiling that is too low for all never leaves out the same members again. */
  inTurn() { return this.#all<{ member: string }>("select c.member from checked c left join sends s on s.member = c.member group by c.member order by coalesce(max(s.rowid), 0), c.rowid").map((m) => m.member); }
  isChecked(member: string) { return !!this.wallet(member); }
  wallet(member: string) { return (this.#all<{ wallet: Address }>("select wallet from checked where member = ?", member)[0]?.wallet) ?? null; }
  /** After the palm scan. One palm and one wallet belong to one member, for
   * good. `palm` is the number the provider gives for it, never its data. */
  setChecked(member: string, wallet: Address, palm: string, at: number) {
    const to = wallet.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(to) || to === zeroAddress) throw new Error("address_invalid");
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

  /** The number of the member's next send, and where it goes. It counts the
   * rows here, so none of them may ever be deleted. */
  next(member: string) {
    const to = this.wallet(member);
    if (!to) throw new Error("palm_scan_needed");
    const n = this.#all<{ n: number }>("select count(*) as n from sends where member = ?", member)[0]!.n;
    return { id: this.#idFor(member, n), n, member, to };
  }
  /** Starts moving a checked member's balance into their wallet, or as much of
   * it as can go now. Null when there is nothing to move. */
  deliver(member: string, most = Infinity): Send | null {
    return this.#atomic(() => {
      const s = this.next(member), coins = Math.min(this.balance(member), most);
      return coins < 1 ? null : this.#start(s, coins);
    });
  }
  /** Takes over a send that the chain knows and these books do not. */
  takeOver(s: ReturnType<Ledger["next"]>, coins: number) { this.#atomic(() => { if (this.next(s.member).id === s.id) this.#start(s, coins); }); }
  #start(s: ReturnType<Ledger["next"]>, coins: number): Send { this.#db.prepare("insert into sends values (?,?,?,?,?,'open')").run(s.id, s.member, s.n, s.to, coins); return { ...s, coins, state: "open" }; }
  sends(state?: "open" | "done", member?: string): Send[] {
    return this.#all<any>("select * from sends where (?1 = '' or state = ?1) and (?2 = '' or member = ?2) order by rowid", state ?? "", member ?? "").map((s) => ({ id: s.id, n: s.n, member: s.member, to: s.wallet, coins: s.coins, state: s.state }));
  }
  /** An unpaid send that no longer fits becomes smaller; the rest is balance
   * again. The contract pays an id once, so even if the larger one still
   * arrives, only that one counts. */
  shrink(id: Hex, coins: number) { this.#db.prepare("update sends set coins = ?1 where id = ?2 and state = 'open' and coins > ?1").run(coins, id); }
  /** `coins` is what the contract says this member really got. */
  markDone(id: Hex, coins: number) { this.#db.prepare("update sends set state = 'done', coins = ? where id = ? and state = 'open'").run(coins, id); }
  /** Changes whenever a send starts, shrinks or is ticked off. */
  stamp() { const s = this.#all<{ a: number; b: number; c: number }>("select count(*) as a, coalesce(sum(state = 'done'), 0) as b, coalesce(sum(coins), 0) as c from sends")[0]!; return `${s.a} ${s.b} ${s.c}`; }
}
