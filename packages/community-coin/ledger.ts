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
export interface Send { id: Hex; /** Return epoch (0 before any return). */ epoch: number; /** Which of the member's sends in this epoch. */ n: number; member: string; to: Address; /** What was signed here last. Nothing, if only the chain knew of it. */ coins: number; /** Highest amount ever signed here for this id; never reduced on shrink. */ maxSigned: number; state: "open" | "done" }
/** An open send that the chain knows, and what it really brought the member. */
export interface Arrived { id: Hex; coins: number }
export interface Shown {
  day: number; /** False when an earlier activity already earned this day. */ first: boolean;
  coins: number; bonus: number; streak: number; tomorrow: number; nextBonus: { day: number; coins: number } | null; empty: boolean;
  /** True when the day was closed by a backup return (streak goes on, 0 coins). */
  closed?: boolean;
}
export interface ReturnEpoch { id: number; stream: Hex; closedDay: number; copyId: string }
export interface SendConflict { id: Hex; member: string; epoch: number; n: number; paidTo: Address; coins: number }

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
      create table if not exists epochs (id integer primary key, stream text not null unique, closed_day integer not null, copy_id text not null) strict;
      create table if not exists sends (id text primary key, member text not null, epoch integer not null default 0, n integer not null, wallet text not null, coins integer not null check (coins >= 0), max_signed integer not null check (max_signed >= 0), state text not null check (state in ('open','done')), unique (member, epoch, n)) strict;
      create table if not exists conflicts (id text primary key, member text not null, epoch integer not null, n integer not null, paid_to text not null, coins integer not null check (coins >= 0)) strict;`);
  }
  close() { this.#db.close(); }
  #all<T>(sql: string, ...v: (string | number)[]) { return this.#db.prepare(sql).all(...v) as T[]; }
  #atomic<T>(f: () => T): T {
    this.#db.exec("begin immediate");
    try { const r = f(); this.#db.exec("commit"); return r; } catch (e) { this.#db.exec("rollback"); throw e; }
  }

  epochs(): ReturnEpoch[] {
    return this.#all<{ id: number; stream: Hex; closed_day: number; copy_id: string }>("select id, stream, closed_day, copy_id from epochs order by id").map((r) => ({ id: r.id, stream: r.stream, closedDay: r.closed_day, copyId: r.copy_id }));
  }
  currentEpoch(): number { return this.#all<{ n: number }>("select coalesce(max(id), 0) as n from epochs")[0]!.n; }
  closedDay(): number | null { return this.#all<{ d: number | null }>("select max(closed_day) as d from epochs")[0]!.d; }
  hasReturnCopy(copyId: string): boolean {
    const last = this.#all<{ copy_id: string }>("select copy_id from epochs order by id desc limit 1")[0];
    return last?.copy_id === copyId;
  }
  /** Records one new return epoch with a fresh random payment stream and closing
   * learning day `day`. Idempotent on restarts of the same return; restoring the
   * same copy a second time starts without this row and gets a new random stream. */
  openReturn(copyId: string, day: number): ReturnEpoch {
    return this.#atomic(() => {
      const last = this.#all<{ id: number; stream: Hex; closed_day: number; copy_id: string }>("select id, stream, closed_day, copy_id from epochs order by id desc limit 1")[0];
      if (last?.copy_id === copyId) return { id: last.id, stream: last.stream, closedDay: last.closed_day, copyId: last.copy_id };
      const id = (last?.id ?? 0) + 1;
      const closedDay = last ? Math.max(day, last.closed_day) : day;
      const stream = toHex(crypto.getRandomValues(new Uint8Array(32)));
      this.#db.prepare("insert into epochs values (?,?,?,?)").run(id, stream, closedDay, copyId);
      return { id, stream, closedDay, copyId };
    });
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
  /** What each member still gets in each epoch: max(0, earned in epoch less
   * payments in that epoch's stream). Each return epoch stands on its own, so
   * old-server payments never eat days earned after a return. */
  #dueByEpoch(arrived: readonly Arrived[], member = "") {
    const only = member ? "where member = ?2" : "where ?2 = ''";
    return this.#all<{ member: string; epoch: number; due: number; place: number | null }>(`select d.member, d.epoch, max(0, d.n - coalesce(s.n, 0)) as due, c.rowid as place
      from (select member, epoch, sum(n) as n from (
        select member, (select count(*) from epochs e where e.closed_day < days.day) as epoch, coins + bonus as n from days ${only}
      ) group by member, epoch) d
      left join (select member, epoch, sum(case when state = 'done' then sends.coins else a.coins end) as n from sends
        left join (select value ->> 'id' as id, value ->> 'coins' as coins from json_each(?1)) a on a.id = sends.id
        ${only} and (state = 'done' or a.id is not null) group by member, epoch) s on s.member = d.member and s.epoch = d.epoch
      left join checked c on c.member = d.member
      order by d.member, d.epoch`, JSON.stringify(arrived), member);
  }
  due(member: string, arrived: readonly Arrived[] = []) { return this.#dueByEpoch(arrived, member).reduce((sum, r) => sum + r.due, 0); }
  /** The same for all unconflicted checked members, or for those checked before
   * one of them. Unscanned accounts and conflicted members reserve nothing. */
  owed(arrived: readonly Arrived[] = [], before?: string) {
    const place = before ? this.#all<{ rowid: number }>("select rowid from checked where member = ?", before)[0]?.rowid ?? 0 : Infinity;
    const bad = new Set(this.conflicts().map((c) => c.member));
    return this.#dueByEpoch(arrived).reduce((sum, r) => sum + (!bad.has(r.member) && r.place !== null && r.place < place ? r.due : 0), 0);
  }
  /** Epochs that may still have uncollected sends on chain for `member`. */
  activeEpochs(member: string): number[] {
    const set = new Set<number>([this.currentEpoch()]);
    for (const r of this.#dueByEpoch([], member)) if (r.due > 0) set.add(r.epoch);
    for (const s of this.sends("open", member)) set.add(s.epoch);
    return [...set].sort((a, b) => a - b);
  }

  /** A finished Study, Karaoke or Dance. `there` is what the contract holds and
   * `arrived` the open sends it had paid by then. Safe to repeat: the same
   * source gives the same answer and counts once, for one member, also if
   * another activity had earned that day already. It keeps the day it was first
   * counted for, whatever time comes with it when it is sent again. Days up to
   * and including a return's closing day are closed: recorded to keep the
   * streak alive, bringing 0 coins and mending nothing for money. */
  complete(c: Completion, there: number, arrived: readonly Arrived[] = []): Shown {
    if (!isMember(c.member)) throw new Error("member_invalid");
    return this.#atomic(() => {
      const known = this.#all<{ member: string; day: number }>("select member, day from sources where source = ?", c.source)[0];
      if (known && known.member !== c.member) throw new Error("source_reused");
      const day = known?.day ?? dayOf(c.at), rules = this.rules(); ruleOn(rules, day);
      if (!known) this.#db.prepare("insert into sources values (?,?,?)").run(c.source, c.member, day);
      const days = this.#days(c.member);
      const closedDay = this.closedDay();
      const closed = closedDay !== null && day <= closedDay;
      if (!days.includes(day)) {
        if (closed) {
          this.#db.prepare("insert into days values (?,?,?,?,?,?,?)").run(c.member, day, c.activity, c.source, c.at, 0, 0);
        } else {
          const plus = brings(days, day, rules);
          // A member without a scan has no coins kept for them yet, but alone
          // they must not collect more than there is.
          const claims = () => this.owed(arrived) + (this.isChecked(c.member) ? 0 : this.due(c.member, arrived)), before = claims();
          this.#db.prepare("insert into days values (?,?,?,?,?,?,?)").run(c.member, day, c.activity, c.source, c.at, plus.coins, plus.bonus);
          // Only what is new has to be there. After a return from an old copy
          // the chain may have paid this day already, or a part of it.
          const after = claims();
          if (after > before && after > there) this.#db.prepare("update days set coins = 0, bonus = 0 where member = ? and day = ?").run(c.member, day);
        }
        days.push(day); days.sort((a, b) => a - b);
      }
      const mine = this.#all<{ source: string; coins: number; bonus: number }>("select source, coins, bonus from days where member = ? and day = ?", c.member, day)[0]!;
      const streak = earned(days, rules).find((d) => d.day === day)!.position, next = ruleOn(rules, day + 1);
      // A copied day keeps its original credit in the books. Its replay earns nothing.
      return { day, first: mine.source === c.source, coins: closed ? 0 : mine.coins, bonus: closed ? 0 : mine.bonus, streak, tomorrow: daily(next, streak + 1), nextBonus: upcoming(rules, streak, day + 1), empty: !closed && mine.coins + mine.bonus === 0, ...(closed ? { closed: true } : {}) };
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
    const some = new Set(this.#dueByEpoch([]).flatMap((m) => (m.due > 0 ? [m.member] : [])));
    return this.#all<{ member: string }>("select c.member from checked c left join sends s on s.member = c.member group by c.member order by coalesce(max(s.rowid), 0), c.rowid").map((m) => m.member).filter((m) => some.has(m));
  }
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
      for (const s of this.sends(undefined, member)) {
        if (this.isCurrent(s) && s.to.toLowerCase() !== to) this.recordConflict(s, s.to, s.coins);
      }
    });
  }

  #stream(epoch: number): string {
    if (epoch === 0) return "";
    const row = this.#all<{ stream: string }>("select stream from epochs where id = ?", epoch)[0];
    if (!row) throw new Error("epoch_missing");
    return row.stream;
  }
  /** The same id after a restart or from an old backup, so the contract can
   * refuse a second payment. Each return starts its own random stream so an old
   * payment can never collide with days earned after the return. A new server
   * key brings new ids, so whatever a stolen key used up no longer matters. */
  #idFor(member: string, epoch: number, n: number) {
    return epoch === 0
      ? keccak256(toHex(JSON.stringify([this.#community, this.#signer.toLowerCase(), member, n])))
      : keccak256(toHex(JSON.stringify([this.#community, this.#signer.toLowerCase(), this.#stream(epoch), member, n])));
  }
  /** False for a send that was started with an earlier server key. */
  isCurrent(s: Pick<Send, "id" | "member" | "epoch" | "n">) { return s.id === this.#idFor(s.member, s.epoch, s.n); }

  /** The number of the member's next send in `epoch`. It counts the rows here,
   * so none of them may ever be deleted. Before a palm scan only the address is
   * known that they sign in with. */
  next(member: string, epoch = this.currentEpoch()) {
    if (!isMember(member)) throw new Error("member_invalid");
    const n = this.#all<{ n: number }>("select count(*) as n from sends where member = ? and epoch = ?", member, epoch)[0]!.n;
    return { id: this.#idFor(member, epoch, n), epoch, n, member, to: this.wallet(member) ?? member as Address };
  }
  /** Sends a checked member what is due in their earliest unpaid epoch, or as
   * much as can go now. One that has not arrived goes out again under its own
   * number and never grows, while keeping `max_signed` unreduced so an earlier
   * larger signature landing on chain is never mistaken for a foreign key. Null
   * when there is nothing to send. */
  deliver(member: string, arrived: readonly Arrived[] = [], most = Infinity): Send | null {
    return this.#atomic(() => {
      if (!this.isChecked(member)) throw new Error("palm_scan_needed");
      const to = this.wallet(member)!;
      if (this.conflicts(member).length || this.sends(undefined, member).some((s) => this.isCurrent(s) && s.to.toLowerCase() !== to.toLowerCase())) {
        throw new Error("send_taken");
      }
      const slot = this.#dueByEpoch(arrived, member).find((r) => r.due > 0);
      if (!slot) return null;
      const again = this.sends("open", member).find((s) => s.epoch === slot.epoch && !arrived.some((a) => a.id === s.id));
      const coins = Math.min(slot.due, most, again?.coins || Infinity);
      if (coins < 1) return null;
      if (!again) return this.#start(this.next(member, slot.epoch), coins, coins);
      const maxSigned = Math.max(again.maxSigned, coins);
      this.#db.prepare("update sends set coins = ?, max_signed = ? where id = ?").run(coins, maxSigned, again.id);
      return { ...again, coins, maxSigned };
    });
  }
  /** Takes over sends that the chain knows and these books do not. What they
   * brought is written down once it is final. */
  takeOver(found: readonly ReturnType<Ledger["next"]>[]) { this.#atomic(() => { for (const s of found) this.#start(s, 0, 0); }); }
  #start(s: ReturnType<Ledger["next"]>, coins: number, maxSigned: number): Send {
    this.#db.prepare("insert into sends values (?,?,?,?,?,?,?,'open')").run(s.id, s.member, s.epoch, s.n, s.to, coins, maxSigned);
    return { ...s, coins, maxSigned, state: "open" };
  }
  sends(state?: "open" | "done", member?: string): Send[] {
    return this.#all<any>("select * from sends where (?1 = '' or state = ?1) and (?2 = '' or member = ?2) order by rowid", state ?? "", member ?? "").map((s) => ({ id: s.id, epoch: s.epoch, n: s.n, member: s.member, to: s.wallet, coins: s.coins, maxSigned: s.max_signed, state: s.state }));
  }
  /** `coins` is what the contract says this member really got. */
  markDone(id: Hex, coins: number) { this.#db.prepare("update sends set state = 'done', coins = ? where id = ? and state = 'open'").run(coins, id); }
  recordConflict(s: Pick<Send, "id" | "member" | "epoch" | "n">, paidTo: Address, coins: number) {
    this.#db.prepare("insert or ignore into conflicts values (?,?,?,?,?,?)").run(s.id, s.member, s.epoch, s.n, paidTo.toLowerCase(), coins);
  }
  /** Conflicts under the current server key; a new key clears earlier-key conflicts. */
  conflicts(member = ""): SendConflict[] {
    return this.#all<{ id: Hex; member: string; epoch: number; n: number; paid_to: Address; coins: number }>("select id, member, epoch, n, paid_to, coins from conflicts where (?1 = '' or member = ?1) order by rowid", member)
      .filter((r) => this.isCurrent(r))
      .map((r) => ({ id: r.id, member: r.member, epoch: r.epoch, n: r.n, paidTo: r.paid_to, coins: r.coins }));
  }
  /** Changes whenever a send starts, shrinks or is ticked off, and with every
   * palm scan, epoch open, or conflict. */
  stamp() { const s = this.#all<{ a: number; b: number; c: number; d: number; e: number; f: number }>("select count(*) as a, coalesce(sum(state = 'done'), 0) as b, coalesce(sum(coins), 0) as c, (select count(*) from checked) as d, (select count(*) from epochs) as e, (select count(*) from conflicts) as f from sends")[0]!; return `${s.a} ${s.b} ${s.c} ${s.d} ${s.e} ${s.f}`; }
}
