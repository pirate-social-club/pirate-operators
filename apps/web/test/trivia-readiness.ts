import type { DatabaseSync } from "node:sqlite";
import { createSignal } from "solid-js";
import { routerCredit } from "../../../packages/community/trivia-settings.ts";
import type { ScreenHost } from "../../../test/fixtures/trivia-screen-contract.ts";
import type { OwnerProviders, Provider, ProviderPort } from "../src/shell/management/provider-access.ts";

// One simulated host. This is the only rate pair known to the simulator.
// Never infer token rates from rounded prices or substitute a different model.
const offer = { id: "studio-low", maxCents: 72, questionCents: 22, inputNanoUsd: 8000, outputNanoUsd: 40000 };
type Snapshot = { token: number; router: number; dailyCents: number };
type Controls = Pick<ScreenHost["state"], "balance" | "allowance" | "offline" | "unavailable" | "models" | "price" | "question" | "alternative" | "loseReply" | "drop" | "custody">;

export function savedReadiness(host: ScreenHost) {
  let current: Snapshot | undefined;
  let revision = 0, writers = 0;
  let nextRead: Promise<void> | undefined;
  let file: DatabaseSync | undefined;
  const [version, invalidate] = createSignal(0);
  const uncertain = new Map<Provider, number>();
  const reads = new Set<Promise<void>>();

  function publish(snapshot?: Snapshot) {
    current = undefined;
    if (file?.isOpen) {
      file.prepare("UPDATE fixture_active SET token=?,router=?").run(snapshot?.token ?? null, snapshot?.router ?? null);
    }
    current = snapshot;
    invalidate(n => n + 1);
  }

  async function check(explicit = false) {
    if (writers) return;
    const turn = ++revision;
    const gate = nextRead;
    nextRead = undefined;
    let candidate: Snapshot | undefined;
    try {
      const { genius, openrouter } = await host.read();
      const saved = openrouter.saved;
      const item = saved?.check.models.find(model => model.id === saved.model);
      // Independent simulated availability probe. It cannot replace a page's
      // pending check or open either credential.
      const state = host.state;
      const credit = routerCredit({ allowanceCents: state.allowance, balanceCents: state.balance, models: [] });
      if (genius.saved && saved && item?.id === offer.id && item.maxCents === offer.maxCents &&
          item.questionCents === offer.questionCents && state.models && !state.offline &&
          state.price === offer.maxCents && state.question === offer.questionCents &&
          credit.cents !== null && credit.cents >= offer.maxCents && saved.dailyCents >= offer.maxCents)
        candidate = { token: genius.generation, router: openrouter.generation, dailyCents: saved.dailyCents };
      await gate;
      if (turn !== revision || writers) return;
      for (const [name, generation] of uncertain) {
        const row = name === "genius" ? genius : openrouter;
        if (explicit || row.generation > generation) uncertain.delete(name);
        else candidate = undefined;
      }
    } catch { /* A failed read closes readiness. */ }
    if (turn === revision && !writers) publish(candidate);
  }
  function track(task: Promise<void>) {
    reads.add(task);
    task.then(() => reads.delete(task), () => reads.delete(task));
    return task;
  }
  async function drain() {
    while (reads.size) await Promise.allSettled([...reads]);
  }
  function handover(accept: () => void) {
    const atPost = current;
    return track(check().then(() => {
      if (current && atPost && current.token === atPost.token && current.router === atPost.router) accept();
    }));
  }
  async function change<T>(action: () => Promise<T>) {
    ++writers;
    ++revision;
    publish();
    try { return await action(); }
    finally {
      if (--writers === 0) await check();
    }
  }
  function wrap<P extends Provider>(name: P, port: ProviderPort<P>): ProviderPort<P> {
    return {
      read: port.read,
      async open() {
        const session = await port.open();
        return { ...session, act(action) {
          if (action.op !== "save" && action.op !== "disconnect") return session.act(action);
          return change(async () => {
            try { return await session.act(action); }
            catch (error) {
              // A missing acknowledgement may hide a committed write.
              const code = (error as { code?: string })?.code;
              if (code !== "trivia_generation_changed" && code !== "trivia_check_expired" && code !== "trivia_request_invalid")
                uncertain.set(name, action.generation);
              throw error;
            }
          });
        } };
      },
    };
  }
  const ports: OwnerProviders = { genius: wrap("genius", host.ports.genius!), openrouter: wrap("openrouter", host.ports.openrouter!) };

  function attach(db: DatabaseSync) {
    file = db;
    // Insert in the job transaction. A redelivery cannot rebind a job to
    // newer credentials, including after both handles have been closed.
    db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS fixture_active(singleton INTEGER PRIMARY KEY CHECK(singleton=1), token INTEGER, router INTEGER);
      INSERT OR IGNORE INTO fixture_active VALUES(1,NULL,NULL);
      CREATE TABLE IF NOT EXISTS fixture_binding(job TEXT PRIMARY KEY,
        token INTEGER NOT NULL CHECK(token>0), router INTEGER NOT NULL CHECK(router>0));
      CREATE TEMP TRIGGER IF NOT EXISTS capture_binding AFTER INSERT ON main.trivia_jobs BEGIN
        INSERT INTO fixture_binding SELECT NEW.id,token,router FROM fixture_active;
      END;
    `);
    publish(current);
  }
  function policy(id?: string) {
    const pair = id ? file?.prepare("SELECT token,router FROM fixture_binding WHERE job=?").get(id) : undefined;
    const ok = !!current && (!id || (!!pair && pair.token === current.token && pair.router === current.router));
    return { genius: ok, router: ok, dailyCents: current?.dailyCents ?? 0, now: host.state.now,
      model: offer.id, inputNanoUsd: offer.inputNanoUsd, outputNanoUsd: offer.outputNanoUsd };
  }
  return {
    ports, attach, policy, handover, drain,
    sync: () => track(check(true)),
    beforeWake: () => track(check()),
    ready() { version(); return !!current; },
    holdNextRead(gate: Promise<void>) { nextRead = gate; },
    async reopen() { await drain(); await change(() => host.reopen()); },
    change: (values: Partial<Controls>) => change(async () => { Object.assign(host.state, values); }),
  };
}
