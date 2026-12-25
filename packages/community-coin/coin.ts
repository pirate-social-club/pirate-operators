// One community's coin: from setup to a member's wallet.
import { DatabaseSync } from "node:sqlite";
import { keccak256, toHex, type Address, type Hex, type WalletClient } from "viem";
import { CEILING_PART, GAS, whole, type Call, type Chain, type Launched, type Paid } from "./chain.ts";
import { lasts } from "./days.ts";
import { Ledger, type Completion, type Send, type Shown } from "./ledger.ts";

export interface Setup { name: string; symbol: string; picture: string; dollars: number; perDay: number; streak: boolean }
/** What one approval asks for. */
export interface Attempt extends Setup { state: "prepared"; attempt: Hex; starter: Address; owner: Address }
export interface Coin extends Setup, Launched { state: "live"; owner: Address; coins: number }
export const LEAST_SWAP = 10_000;
/** Blocks, about one a second, before a delivery is taken as final. */
const DEPTH = 10n;
/** Seconds after which no computer of the network is still behind. */
const SURE = 60;

/** Dollars, to the cent. */
export const isAmount = (d: number) => Number.isFinite(d) && d >= 1 && d <= 10_000 && Math.abs(d * 100 - Math.round(d * 100)) < 1e-6;
const clean = (s: Setup): Setup => {
  const name = s.name.trim(), symbol = s.symbol.trim().toUpperCase();
  if (!name || name.length > 40) throw new Error("name_invalid");
  if (!/^[A-Z0-9]{2,10}$/.test(symbol)) throw new Error("symbol_invalid");
  if (!isAmount(s.dollars)) throw new Error("amount_invalid");
  if (!Number.isSafeInteger(s.perDay) || s.perDay < 1 || s.perDay > 1_000_000) throw new Error("per_day_invalid");
  return { ...s, name, symbol };
};
const isSame = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase();
const isExact = (s: Send, p: Paid) => isSame(p.to, s.to) && p.coins === s.coins;

export class Community {
  readonly chain: Chain;
  readonly ledger: Ledger;
  #id: Hex;
  #db: DatabaseSync;
  #server: WalletClient;
  constructor(file: string, id: string, chain: Chain, server: WalletClient) {
    // On-chain community id hashes the lowercase 0x+64-hex text itself (not the 32 bytes) and must never change after launch.
    this.chain = chain; this.#server = server; this.#id = keccak256(toHex(id));
    this.ledger = new Ledger(file, id, server.account!.address);
    this.#db = new DatabaseSync(file);
    // One row per attempt to launch. At most one of them ever becomes live.
    this.#db.exec("pragma busy_timeout = 5000; create table if not exists attempts (attempt text primary key, data text not null) strict; create table if not exists draft (one integer primary key check (one = 1), data text not null) strict; create table if not exists asked (what text primary key, id text not null, usdm text not null, eth text not null) strict; create table if not exists adding (one integer primary key check (one = 1), ceiling text not null) strict;");
  }
  close() { this.ledger.close(); this.#db.close(); }
  #attempts(): (Attempt | Coin)[] { return (this.#db.prepare("select data from attempts order by rowid").all() as { data: string }[]).map((r) => JSON.parse(r.data)); }
  /** The live coin, or the latest attempt. */
  coin(): Attempt | Coin | null { const all = this.#attempts(); return all.find((c) => c.state === "live") ?? all.at(-1) ?? null; }
  #save(c: Attempt | Coin) { this.#db.prepare("insert into attempts values (?, ?) on conflict (attempt) do update set data = excluded.data").run(c.attempt, JSON.stringify(c)); }
  /** The live coin, and an error without one. */
  live(): Coin { const c = this.coin(); if (c?.state !== "live") throw new Error("coin_not_live"); return c; }

  /** What the owner chose, kept until the money is there, however long that
   * takes. */
  keep(wish: Setup): Setup { const s = clean(wish); this.#db.prepare("insert into draft values (1, ?) on conflict (one) do update set data = excluded.data").run(JSON.stringify(s)); return s; }
  draft(): Setup | null { const r = this.#db.prepare("select data from draft").get() as { data: string } | undefined; return r ? JSON.parse(r.data) : null; }
  /** Whether this wallet can pay for the launch or for more coins. `missing`
   * is what to add; without it `pays` is the amount to go on with. That may be
   * a little less than chosen, because an exchange keeps a fee of what it
   * sends: whole dollars, at least 90%, and only if money came since this
   * amount was first asked for, that is if the wallet holds more than the least
   * it held since then. Otherwise a wallet that was never full enough would
   * quietly lower what the owner chose.
   *
   * `came` are the coins of an earlier approval that went through although its
   * answer got lost. The wallet is empty then, and without this look the owner
   * would be asked to fill it and pay again. */
  async funds(payer: Address, dollars: number, what: keyof typeof GAS) {
    if (!isAmount(dollars)) throw new Error("amount_invalid");
    if (what === "add") this.#mustOwn(payer);
    const { came, note } = what === "add" ? await this.came() : { came: (await this.#isLive(payer, this.draft())) ? this.live().coins : 0, note: null };
    if (came) return { came, note, has: 0, fee: 0, missing: 0, pays: 0 };
    const f = await this.chain.funds(payer, dollars, GAS[what]), id = `${payer.toLowerCase()} ${dollars}`;
    const row = this.#db.prepare("select id, usdm, eth from asked where what = ?").get(what) as { id: string; usdm: string; eth: string } | undefined;
    const least = (holds: bigint, held?: string) => row?.id === id && BigInt(held!) < holds ? BigInt(held!) : holds, usdm = least(f.usdm, row?.usdm), eth = least(f.eth, row?.eth);
    this.#db.prepare("insert into asked values (?, ?, ?, ?) on conflict (what) do update set id = excluded.id, usdm = excluded.usdm, eth = excluded.eth").run(what, id, String(usdm), String(eth));
    const moneyCame = f.usdm > usdm || f.eth > eth;
    const less = f.missing > 0 && moneyCame && f.most >= 1 && f.most >= dollars * 0.9;
    return { came, note, has: f.has, fee: f.fee, missing: less ? 0 : f.missing, pays: less ? f.most : f.missing ? 0 : dollars };
  }
  /** The next time counts as a new question. */
  forget(what: keyof typeof GAS) { this.#db.prepare("delete from asked where what = ?").run(what); }

  /** Everything the owner approves, as one list. Preparing again is harmless:
   * the contract lets only one attempt per community through. */
  async prepare(owner: Address, wish: Setup): Promise<{ coins: number; days: number; calls: Call[] }> {
    const s = clean(wish);
    if (await this.#isLive(owner, s)) throw new Error("coin_already_live");
    const attempt = toHex(crypto.getRandomValues(new Uint8Array(32)));
    // A launch contract lets one attempt through and knows nothing of another
    // launch contract. So all attempts keep to the first one's that is still
    // listed, or an approval left open in some tab could launch, and cost, a
    // second time.
    const l = await this.chain.launch({ community: this.#id, attempt, owner, name: s.name, symbol: s.symbol, signer: this.#server.account!.address, dollars: s.dollars, starters: this.#attempts().map((a) => a.starter) });
    this.#save({ ...s, state: "prepared", attempt, starter: l.starter, owner });
    return { coins: l.coins, days: lasts(l.coins, 100, s), calls: l.calls };
  }
  /** Also finds a launch the books do not know, because they are from an older
   * backup. Then `wish` stands in for what only the server knew. */
  async #isLive(owner: Address, wish: Setup | null): Promise<boolean> {
    if (await this.confirm()) return true;
    if (!wish || this.#attempts().some((a) => isSame(a.owner, owner))) return false;
    const l = await this.chain.launched(owner, this.#id);
    if (!l) return false;
    this.#save({ ...wish, state: "prepared", attempt: l.attempt, starter: l.starter, owner });
    return this.confirm();
  }
  /** Looks at the chain, so a closed browser, a lost answer or an earlier
   * attempt that arrives late does no harm. An older backup may not know the
   * attempt that went through; then the owner's latest one stands in for what
   * only the server knew, and the coin itself says its name. The rules begin
   * with the day of the launch, however late this look comes. */
  async confirm(): Promise<boolean> {
    const all = this.#attempts();
    if (all.some((c) => c.state === "live")) return true;
    for (const owner of new Set(all.map((c) => c.owner))) {
      const l = await this.chain.launched(owner, this.#id);
      const c = l && (all.find((x) => x.attempt === l.attempt) ?? all.findLast((x) => isSame(x.owner, owner)));
      if (!c) continue;
      const coins = whole(await this.chain.held(l.coin, l.rewards));
      if (this.#attempts().some((x) => x.state === "live")) return true;
      if (!this.ledger.rules().length) this.ledger.setRules(c.perDay, c.streak, l.at);
      this.#save({ ...c, ...l, state: "live", coins });
      return true;
    }
    return false;
  }

  /** Only the wallet that launched the coin can raise the daily ceiling, and it
   * has to rise along with the coins. */
  #mustOwn(payer: Address) { if (!isSame(payer, this.live().owner)) throw new Error("wrong_wallet"); }
  /** The ceiling before the last purchase that was prepared, kept until the
   * owner knows that it went through. It also names that purchase. */
  #note() { return (this.#db.prepare("select ceiling from adding").get() as { ceiling: string } | undefined)?.ceiling ?? null; }
  /** Every purchase of the owner's raises the ceiling. So a rise since the note
   * tells that it went through, and how many coins it brought. */
  #risen(note: string | null, ceiling: bigint) { const rise = note === null ? 0n : ceiling - BigInt(note); return rise > 0n ? whole(rise * CEILING_PART) : 0; }
  /** Coins of a purchase that went through without the owner knowing. */
  async came() { const note = this.#note(); return { came: note === null ? 0 : this.#risen(note, await this.chain.dailyCeiling(this.live().rewards)), note }; }
  /** The owner's calls for more coins. None if an earlier approval turns out to
   * have gone through: then `coins` are the ones that came. */
  async prepareMore(owner: Address, dollars: number): Promise<{ coins: number; calls: Call[]; note: string | null }> {
    if (!isAmount(dollars)) throw new Error("amount_invalid");
    this.#mustOwn(owner);
    const c = this.live(), last = this.#note(), ceiling = await this.chain.dailyCeiling(c.rewards), came = this.#risen(last, ceiling);
    if (came) return { coins: came, calls: [], note: last };
    const more = await this.chain.addMore(owner, c, dollars), note = String(ceiling);
    this.#db.prepare("insert into adding values (1, ?) on conflict (one) do update set ceiling = excluded.ceiling").run(note);
    this.forget("add");
    return { ...more, note };
  }
  /** For the page, once the owner has read that these coins came and goes on:
   * only then is the next purchase a new one. A late request for an earlier
   * purchase does nothing. */
  added(note: string) { this.#db.prepare("delete from adding where ceiling = ?").run(note); }

  /** Reads what an address holds together with which open sends had been paid,
   * and hands both on before anything else can happen. If a send started or
   * ended meanwhile, it reads again: counted twice or not at all, coins would
   * cost a member their day or show a wrong balance. */
  async #steady<T>(of: Address, member: string | undefined, use: (there: number, arrived: Send[]) => T): Promise<T> {
    const c = this.live(); await this.catchUp();
    for (let i = 0; i < 12; i++) {
      const stamp = this.ledger.stamp(), open = this.ledger.sends("open", member);
      const { there, was } = await this.chain.look(c.rewards, of, open.map((s) => s.id));
      if (this.ledger.stamp() !== stamp) continue;
      const other = open.filter((s, k) => was[k] && !isExact(s, was[k]) && this.#book(s, was[k]));
      if (!other.length) return use(there, open.filter((s, k) => was[k] && isExact(s, was[k])));
    }
    throw new Error("try_again");
  }
  /** Takes over what the contract really paid for an id. False if a payment
   * under today's key went to another wallet: then the key was stolen, or an
   * old backup is missing this member's scan. A person has to look at it, and
   * until then this member is not paid again. */
  #book(s: Send, p: Paid): boolean {
    if (!isSame(p.to, s.to) && this.ledger.isCurrent(s)) return false;
    this.ledger.markDone(s.id, isSame(p.to, s.to) ? p.coins : 0);
    return true;
  }
  /** These books may come from an old copy, and the server they were copied
   * from may even still pay. Then the chain knows payments that are missing
   * here. So nothing is paid and no balance is told after a start before every
   * member's next number was looked up and what was paid is taken over. If the
   * chain does not answer, this fails, and with it whatever needed it. */
  catchUp(): Promise<void> { return (this.#caughtUp ??= this.#compare().catch((e) => { this.#caughtUp = null; throw e; })); }
  #caughtUp: Promise<void> | null = null;
  async #compare() {
    const c = this.live(), left = this.ledger.inTurn();
    while (left.length) {
      const next = left.splice(0, 300).map((m) => this.ledger.next(m)), { was } = await this.chain.look(c.rewards, c.rewards, next.map((s) => s.id));
      // Whoever got one may have got another. A payment to another wallet is
      // left for a person to look at, as in #book.
      next.forEach((s, i) => { const p = was[i]; if (p && isSame(p.to, s.to)) { this.ledger.takeOver(s, p.coins); left.push(s.member); } });
    }
    await this.settle();
  }
  /** After the palm scan. The books may be older than an earlier scan of the
   * same member, so they are compared again. */
  scanned(member: string, wallet: Address, palm: string, at: number) { this.ledger.setChecked(member, wallet, palm, at); this.#caughtUp = null; }
  held() { const c = this.live(); return this.chain.held(c.coin, c.rewards).then(whole); }
  /** What the owner sees: coins no scanned member has a claim to, and how long
   * they last. */
  async stock(members = 100) {
    const c = this.live(); await this.settle();
    const left = await this.#steady(c.rewards, undefined, (there, arrived) => Math.max(0, there - this.ledger.owed(arrived.map((s) => s.id))));
    return { left, days: lasts(left, members, this.ledger.rules().at(-1)!), of: c.coins };
  }
  /** Counts what was done since the launch. Two refusals are for good:
   * `coin_not_started` for an activity from before it, and `coin_not_live`
   * when there is no coin that it could count for. After any other the same
   * activity can be sent again. */
  async complete(done: Completion): Promise<Shown> {
    const c = await this.#liveSince(done.at); await this.settle();
    return this.#steady(c.rewards, undefined, (there, arrived) => this.ledger.complete(done, there, arrived.map((s) => s.id)));
  }

  async #liveSince(at: number): Promise<Coin> {
    const known = this.coin();
    if (known && known.state !== "live") {
      // The owner may have approved, and nobody has looked yet. The time comes
      // first: a launch that this look does not find is later than that.
      const time = await this.chain.time();
      if (!(await this.confirm()) && at > time - SURE) throw new Error("try_again");
    }
    const c = this.live();
    if (at < c.at) throw new Error("coin_not_started");
    return c;
  }

  /** One number for the member: in the wallet, on the way, and still counted here. */
  balance(member: string, wallet: Address) {
    return this.#steady(wallet, member, (there, arrived) => {
      const waiting = this.ledger.sends("open", member).filter((s) => !arrived.some((a) => a.id === s.id));
      return there + this.ledger.balance(member) + waiting.reduce((sum, s) => sum + s.coins, 0);
    });
  }

  /** How much of the balance a scanned member can send or swap now, and whether
   * more follows tomorrow. It does not when the community's coins ran out. */
  async ready(member: string, wallet: Address): Promise<{ coins: number; moreTomorrow: boolean }> {
    const c = this.live();
    const { today, there } = await this.#most(c, member);
    return this.#steady(wallet, member, (has, arrived) => {
      const waiting = this.ledger.sends("open", member).filter((s) => !arrived.some((a) => a.id === s.id)).reduce((sum, s) => sum + s.coins, 0);
      const rest = waiting + this.ledger.balance(member), now = Math.min(rest, today, there);
      return { coins: has + now, moreTomorrow: now < rest && today < there };
    });
  }

  /** Brings a scanned member's coins into their wallet and waits until they are
   * there. Called before a send or swap, and once a week for everybody. What
   * does not fit under today's ceiling, or is not there, stays on the balance.
   * True if nothing had to stay. */
  async deliver(member: string): Promise<boolean> {
    const c = this.live();
    if (!this.ledger.isChecked(member)) throw new Error("palm_scan_needed");
    for (let i = 0; i < 200; i++) { const isAll = await this.#inLine(() => this.#step(c, member)); if (isAll !== null) return isAll; }
    throw new Error("try_again");
  }
  #line: Promise<unknown> = Promise.resolve();
  /** The server's account pays one after another, so its numbers stay in order
   * and every step sees what the one before left over. */
  #inLine<T>(f: () => Promise<T>): Promise<T> { const p = this.#line.catch(() => {}).then(f); this.#line = p; return p; }
  /** What this member can get now. Whoever was scanned first is served first
   * if there is not enough for all. */
  async #most(c: Coin, member: string) {
    const [today, there] = await Promise.all([this.chain.leftToday(c.rewards), this.#steady(c.rewards, undefined, (h, arrived) => Math.max(0, h - this.ledger.owed(arrived.map((s) => s.id), member)))]);
    return { today, there, most: Math.min(today, there) };
  }
  /** Null while there is more to do now, and then whether that was all. */
  async #step(c: Coin, member: string): Promise<boolean | null> {
    await this.catchUp(); await this.settle();
    for (const s of this.ledger.sends("open", member)) {
      if (!(await this.chain.paid(c.rewards, s.id))) {
        const { most } = await this.#most(c, member);
        if (most < 1) return false;
        if (s.coins > most) { this.ledger.shrink(s.id, most); s.coins = most; }
      }
      if (!(await this.#pay(c, s))) return null;
    }
    if (!this.ledger.balance(member)) return true;
    const s = this.ledger.deliver(member, (await this.#most(c, member)).most);
    if (!s) return false;
    return (await this.#pay(c, s)) ? !this.ledger.balance(member) : null;
  }
  /** True when the contract paid exactly this; false when it had paid something
   * else for this id, before a backup was restored for example. The books then
   * say what really happened, and the rest goes out anew. */
  async #pay(c: Coin, s: Send): Promise<boolean> {
    await this.chain.deliver(this.#server, c.rewards, s);
    let p = await this.chain.paid(c.rewards, s.id);
    // Another of the network's computers may answer, a moment behind.
    for (let i = 0; !p && i < 10; i++) { await new Promise((r) => setTimeout(r, 300)); p = await this.chain.paid(c.rewards, s.id); }
    if (!p) throw new Error("send_missing");
    if (isExact(s, p)) return true;
    if (!this.#book(s, p)) throw new Error("send_taken");
    return false;
  }
  /** Ticks off what the chain has kept for a while. */
  async settle() {
    const c = this.live(), open = this.ledger.sends("open");
    if (!open.length) return;
    const sure = (await this.chain.block()) - DEPTH;
    await Promise.all(open.map(async (s) => { const p = await this.chain.paid(c.rewards, s.id, sure); if (p) this.#book(s, p); }));
  }
  /** Weekly, and after a restart for whatever was under way. `waiting` are the
   * members for whom something had to stay, mostly because of today's ceiling.
   * While there are any of those or of `failed`, it has to run again the next
   * day. */
  async deliverAll() {
    const failed: string[] = [], waiting: string[] = [], coin = this.live(); await this.catchUp();
    // First the trading fees, so their coins can already go out.
    await this.#inLine(() => this.chain.collect(this.#server, coin)).catch((e) => failed.push(`fees ${String(e?.shortMessage ?? e)}`));
    for (const m of this.ledger.inTurn()) {
      const e = await this.deliver(m).then((isAll) => { if (!isAll) waiting.push(m); }, (e) => { failed.push(`${m} ${String(e?.shortMessage ?? e)}`); return e; });
      // Nobody else can get anything either.
      if (e?.message === "fee_account_empty") break;
    }
    return { failed, waiting };
  }

  /** Refuses first, so nothing is moved for a swap that cannot happen. */
  async prepareSwap(wallet: Address, coins: number, shownDollars: number): Promise<Call[]> {
    const c = this.live();
    if (!Number.isSafeInteger(coins) || coins < LEAST_SWAP) throw new Error("swap_too_small");
    if (!Number.isFinite(shownDollars) || shownDollars <= 0) throw new Error("amount_invalid");
    const now = await this.chain.worth(c.coin, coins);
    if (now < shownDollars * 0.995) throw new Error("price_changed");
    // Half a percent of room, and none of a rise is left to others.
    return this.chain.swap(wallet, c.coin, coins, Math.max(now, shownDollars) * 0.995);
  }
}
