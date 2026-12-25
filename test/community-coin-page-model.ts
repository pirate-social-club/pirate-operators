// site/page.ts written down again without a browser: everything in it that
// pays, asks for money or ticks a purchase off, before the real `Community` and
// a pretend chain. Time is pretended as well, so a request may be lost on its
// way there, lost on its way back, or be late. Written by the reviewer of
// fa332e8. Whoever changes one of the two pages changes the other as well.
import type { Address, Hex } from "viem";
import type { Chain, Launched } from "../packages/community-coin/chain.ts";
import { Community, type Setup } from "../packages/community-coin/coin.ts";
import { DAY, EPOCH } from "../packages/community-coin/days.ts";

export const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Address, E18 = 10n ** 18n, owner = address(50), T = EPOCH + DAY;
export class Clock {
  now = 0; #n = 0; #q: { at: number; n: number; go: () => void }[] = [];
  sleep(ms: number) { return new Promise<void>((go) => { this.#q.push({ at: this.now + Math.max(0, ms), n: this.#n++, go }); }); }
  /** Goes on until `done`, or until this much time has passed. */
  async until(done: () => boolean, most = 600_000) {
    const end = this.now + most;
    for (;;) {
      await new Promise((r) => setImmediate(r)); if (done()) return true;
      let k = -1; this.#q.forEach((e, i) => { if (k < 0 || e.at < this.#q[k]!.at || (e.at === this.#q[k]!.at && e.n < this.#q[k]!.n)) k = i; });
      if (k < 0 || this.#q[k]!.at > end) { this.now = end; return false; }
      const [e] = this.#q.splice(k, 1); this.now = e!.at; e!.go();
    }
  }
}

interface State { ceiling: number; dollars: number; started: Record<string, Launched & { coins: number }> }
/** Keeps the contracts' rules: one launch per owner and launch contract, a
 * ceiling that rises with every purchase of the owner's. */
export class Fake {
  net = { chainId: 6343 }; clock: Clock; starters = [address(0x51)]; spent = 0; purchases: { at: number; dollars: number }[] = []; launches = 0;
  #log: { at: number; s: State }[] = [{ at: -1, s: { ceiling: 0, dollars: 0, started: {} } }]; #n = 0x100;
  /** How far behind the computer is that answers the next read. */ behind: () => number = () => 0;
  constructor(clock: Clock) { this.clock = clock; }
  get true_() { return this.#log.at(-1)!.s; }
  #seen() { const t = this.clock.now - this.behind(); return this.#log.findLast((x) => x.at <= t)?.s ?? this.#log[0]!.s; }
  change(f: (s: State) => void) { const s = structuredClone(this.true_); f(s); this.#log.push({ at: this.clock.now, s }); }
  async launched(o: Address) { const s = this.#seen(), l = this.starters.map((x) => s.started[`${x} ${o}`]).find(Boolean); return l ? { starter: l.starter, attempt: l.attempt, coin: l.coin, rewards: l.rewards, name: l.name, symbol: l.symbol, at: l.at } : null; }
  async held(_: Address, rewards: Address) { return BigInt(Object.values(this.true_.started).find((x) => x.rewards === rewards)?.coins ?? 0) * E18; }
  async dailyCeiling() { return BigInt(this.#seen().ceiling) * E18; }
  async funds(_: Address, d: number) { const has = this.#seen().dollars, fee = 0.01; return { pay: null, usdm: BigInt(Math.round(has * 100)) * E18 / 100n, eth: 0n, has, fee, missing: has >= d + fee ? 0 : Math.max(1, Math.ceil(d + fee - has)), most: Math.max(0, Math.floor(has - fee)) }; }
  /** As in program/chain.ts. */
  async launch(s: { attempt: Hex; owner: Address; dollars: number; name: string; symbol: string; starters?: Address[] }) { const starter = s.starters?.find((x) => this.starters.includes(x)) ?? this.starters[0]!; if ((await this.funds(s.owner, s.dollars)).missing) throw new Error("not_enough"); return { starter, coins: s.dollars * 1_000_000, calls: [{ launch: { ...s, starter } }] }; }
  async addMore(o: Address, _: unknown, d: number) { if ((await this.funds(o, d)).missing) throw new Error("not_enough"); return { coins: d * 1_000_000, calls: [{ add: d }] }; }
  /** The wallet carries out what was prepared, all of it or nothing. */
  approve([x]: any[]) {
    const s = this.true_, d = x.add ?? x.launch.dollars; if (s.dollars < d) throw new Error("failed");
    if (x.add) { this.change((n) => { n.dollars -= d; n.ceiling += d * 50_000; }); this.purchases.push({ at: this.clock.now, dollars: d }); }
    else { const k = `${x.launch.starter} ${x.launch.owner}`; if (s.started[k]) throw new Error("failed"); const rewards = address(this.#n++), coin = address(this.#n++); this.change((n) => { n.dollars -= d; if (!Object.keys(n.started).length) n.ceiling = d * 50_000; n.started[k] = { starter: x.launch.starter, attempt: x.launch.attempt, coin, rewards, name: x.launch.name, symbol: x.launch.symbol, at: T, coins: d * 1_000_000 }; }); this.launches++; }
    this.spent += d;
  }
  money(d: number) { this.change((s) => { s.dollars = Math.round((s.dollars + d) * 100) / 100; }); }
}

/** What happens to one request. */
export interface Fate { there?: number; back?: number; lost?: "there" | "back" }
export class World {
  clock = new Clock(); chain = new Fake(this.clock); c: Community; asked: { at: number; path: string; body: any; there?: number; back?: number; lost?: string; from?: Browser }[] = [];
  fate: (path: string, nth: number, from: Browser) => Fate = () => ({}); #nth = new Map<string, number>();
  constructor(make: (chain: Chain, w: World) => Community = (chain) => new Community(":memory:", "harbor", chain, { account: { address: address(1) }, chain: { id: 6343 } } as any)) { this.c = make(this.chain as unknown as Chain, this); }
  /** As in site/server.ts. */
  routes: Record<string, (b: any) => Promise<any>> = {
    "view": async () => { const c = this.c, live = await c.confirm(), coin = c.coin(), dollars = this.chain.true_.dollars; return coin?.state === "live" ? { live, setup: coin, dollars, ...(await c.came()) } : { live, setup: coin, draft: c.draft(), dollars }; },
    "setup/keep": async (b) => { const s = this.c.keep(b); return this.c.funds(owner, s.dollars, "launch"); },
    "funds": async (b) => this.c.funds(owner, b.dollars, b.what),
    "setup/prepare": async (b) => this.c.prepare(owner, b),
    "setup/confirm": async () => ({ live: await this.c.confirm() }),
    "add/prepare": async (b) => this.c.prepareMore(owner, b.dollars),
    "add/done": async (b) => { this.c.added(String(b.note)); return { ok: true }; },
    "test/approve": async (b) => { this.chain.approve(b.calls); return { ok: true }; },
  };
  async request(from: Browser, path: string, body: any) {
    const nth = (this.#nth.get(path) ?? 0) + 1; this.#nth.set(path, nth); const f = this.fate(path, nth, from); this.asked.push({ at: this.clock.now, path, body, ...f, from });
    await this.clock.sleep(f.there ?? 50); if (f.lost === "there") throw new Error("no_connection");
    let answer: any, error: any = null; try { answer = await this.routes[path]!(structuredClone(body)); } catch (e) { error = e; }
    await this.clock.sleep(f.back ?? 50); if (f.lost === "back") throw new Error("no_connection"); if (error) throw new Error(error.message);
    return structuredClone(answer);
  }
}

export interface Shown { text: string; buttons: Record<string, () => unknown>; warn: string; busy: boolean }
const never = new Promise<never>(() => {});
/** One open tab of the owner's. */
export class Browser {
  w: World; gone = false; page: Shown = { text: "", buttons: {}, warn: "", busy: false }; sheet: (Shown & { value: number }) | null = null; log: { from: number; text: string }[] = []; unhandled: string[] = [];
  v: any = null; tab = "home"; step = 0; shown = 0; draft: Setup = { name: "Harbor", symbol: "HARBOR", picture: "", dollars: 50, perDay: 1000, streak: true };
  constructor(w: World) { this.w = w; }
  close() { this.gone = true; }
  async ask(path: string, body: any = {}): Promise<any> { try { const a = await this.w.request(this, path, body); if (this.gone) await never; return a; } catch (e) { if (this.gone) await never; throw e; } }
  async sleep(ms: number) { await this.w.clock.sleep(ms); if (this.gone) await never; }
  /** What a browser only writes into its console. */ loose(p: unknown) { Promise.resolve(p).catch((e) => this.unhandled.push(e.message)); }
  refresh = async () => { this.v = await this.ask("view"); };
  /** `w.isConnected` */ isOn(w: Shown) { return this.page === w || this.sheet === w; }
  async approve(calls: any[], w: Shown) { if (!this.isOn(w)) throw new Error("cancelled"); return this.ask("test/approve", { calls }); }
  show(text: string, buttons: Shown["buttons"] = {}, w: Shown = { text, buttons, warn: "", busy: false }) { this.shown++; this.sheet = null; w.text = text; w.buttons = buttons; this.page = w; this.log.push({ from: this.w.clock.now, text }); }
  run = (w: Shown, f: () => Promise<unknown>) => async () => { if (w.busy) return; w.busy = true; w.warn = ""; try { await f(); } catch (x: any) { w.warn = x.message; } finally { w.busy = false; } };
  // Setup.
  toAmount = () => { this.step = 1; this.draw(); };
  setupApprove = async () => {
    this.show("One moment"); const mine = this.shown;
    try { const f = await this.ask("setup/keep", this.draft); if (mine === this.shown) await this.funded(f); }
    catch (e: any) { if (mine === this.shown) { this.show("Approve failed", { "Try again": this.setupApprove }); this.page.warn = e.message; } }
  };
  funded = (f: any): unknown => (f.came ? this.isLive(f.came) : f.missing ? this.addMoney(f, { dollars: this.draft.dollars, what: "launch", back: this.toAmount, on: this.funded }) : this.launchPage(f));
  async isLive(coins: number) { this.step = 0; await this.refresh(); this.show(`${this.v.setup.symbol} is live, ${coins}`, { Done: () => this.draw() }); }
  launchPage(f: any) {
    const w: Shown = { text: "", buttons: {}, warn: "", busy: false }, s = { ...this.draft, dollars: f.pays };
    this.show("Create your coin", { "←": this.toAmount, Approve: this.run(w, async () => {
      const p = await this.ask("setup/prepare", s).catch((e) => { if (!["not_enough", "coin_already_live"].includes(e.message)) throw e; return null; });
      if (!this.isOn(w)) return;
      if (!p) return this.setupApprove();
      await this.approve(p.calls, w);
      for (let i = 0; i < 20; i++) { if ((await this.ask("setup/confirm")).live) return this.isLive(p.coins); await this.sleep(1000); }
      throw new Error("failed");
    }) }, w);
  }
  // The page that asks for money.
  async addMoney(f: any, o: { dollars: number; what: string; back: () => void; on: (f: any) => unknown }) {
    const before = this.shown; await this.sleep(5); if (before !== this.shown) return;
    this.show(`Add $${f.missing}`, { "←": o.back }); const mine = this.shown;
    while (mine === this.shown) {
      await this.sleep(2500); if (mine !== this.shown) continue;
      const g = await this.ask("funds", { dollars: o.dollars, what: o.what }).catch(() => null);
      if (mine !== this.shown || !g) continue;
      if (!g.missing) { try { await o.on(g); return; } catch { continue; } }
      this.page.text = `Add $${g.missing}`;
    }
  }
  // Results, Settings and more coins.
  async finish(text: string, read: () => Promise<unknown> = async () => {}) {
    this.show(`✓ ${text}`, { Done: () => { read().catch(() => {}); return this.go("wallet"); } }); await this.refresh().catch(() => {});
  }
  bought = (text: string, note: unknown) => this.finish(text, () => this.ask("add/done", { note }));
  settings() { if (!this.v.live) return this.show("Settings, no coin"); if (this.v.came) return this.loose(this.bought(`${this.v.came} coins added`, this.v.note)); this.show("Settings", { "Add more": () => this.addMore() }); }
  addMore(dollars = 20) {
    const came = (coins: number, note: unknown) => this.bought(`Already added: ${coins} coins`, note), w = { text: "Add more", buttons: {}, warn: "", busy: false, value: dollars } as Shown & { value: number };
    w.buttons = { "×": () => { this.sheet = null; }, Approve: this.run(w, async () => {
      const d = w.value, back = () => { this.tab = "settings"; this.draw(); }, f = await this.ask("funds", { dollars: d, what: "add" });
      if (!this.isOn(w)) return;
      const on = (g: any): unknown => { if (g.came) return came(g.came, g.note); if (g.missing) return this.addMoney(g, { dollars: d, what: "add", back, on }); back(); return this.addMore(g.pays); };
      if (f.came) return came(f.came, f.note);
      if (f.missing || f.pays !== d) return void on(f);
      const p = await this.ask("add/prepare", { dollars: d });
      if (!this.isOn(w)) return;
      if (!p.calls.length) return came(p.coins, p.note);
      await this.approve(p.calls, w); await this.bought(`${p.coins} coins added`, p.note);
    }) };
    this.shown++; this.sheet = w;
  }
  // Navigation.
  go = async (tab: string) => { const mine = this.shown; this.tab = tab; await this.refresh().catch(() => {}); if (mine === this.shown) this.draw(); };
  draw = () => {
    const inSetup = !this.v.live && this.tab === "home" && this.step >= 0;
    if (inSetup) return void [() => this.show("Your coin", { Continue: () => { this.step = 1; this.draw(); } }), () => this.show("Daily rewards", { Continue: () => { this.step = 2; this.draw(); } }), this.setupApprove][this.step]!();
    if (this.tab === "wallet") return this.show("Wallet"); if (this.tab === "settings") return void this.settings(); this.show("Home");
  };
  load = () => { this.show("Loading"); this.refresh().then(() => { if (this.v.draft) { this.draft = this.v.draft; this.step = 2; } this.draw(); }, () => this.show("Loading failed", { "Try again": this.load })); };
  /** A person's click: on the sheet if there is one, it covers the rest. */
  press(name: string) { const b = (this.sheet ?? this.page).buttons[name]; if (!b) throw new Error(`no button ${name} on "${this.sheet?.text ?? this.page.text}"`); this.loose(b()); }
  tap(tab: string) { if (this.sheet) throw new Error("the sheet covers it"); this.loose(this.go(tab)); }
  says() { return this.sheet ? `${this.sheet.text}${this.sheet.warn && `, ${this.sheet.warn}`}` : `${this.page.text}${this.page.warn && `, ${this.page.warn}`}`; }
  reads = (t: string | RegExp) => () => (typeof t === "string" ? this.says() === t : t.test(this.says()));
}
