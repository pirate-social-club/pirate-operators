import { simulatedEnding } from "../../apps/web/src/shell/management/provider-preview.ts";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provider, ProviderPort } from "../../apps/web/src/shell/management/provider-access.ts";
import { acquireOperation, processIdentity } from "../../deploy/linux/backend-state.ts";
import { openTriviaConnections } from "../../deploy/linux/trivia-connections.ts";
import type { ScreenHost } from "./trivia-screen-contract.ts";

// Test-only owner session. No provider client, HTTP listener or installed vault.
export async function openScreenHost(): Promise<ScreenHost> {
  const root = await mkdtemp(join(tmpdir(), "screen-connections-"));
  const installationId = "1".repeat(64);
  const lease = await acquireOperation(root, "screens", installationId, {}, (await processIdentity(process.pid))!.pidNamespace);
  const key = randomBytes(32);
  const calls: string[] = [];
  const state: ScreenHost["state"] = {
    now: Date.UTC(2026, 11, 27), allowance: 620, balance: 100, price: 72, question: 22,
    models: true, loseReply: false, pause: false, unavailable: false,
    custody: true, authorized: true, offline: false, drop: false, alternative: false, lastKey: undefined,
  };
  let resume = () => {};
  const open = () => openTriviaConnections({
    root, lease, installationId, keyGeneration: 1, keyRef: "community-trivia",
    channel: { withKey: (_ref, _generation, action) => {
      if (!state.custody) throw Error("Fixture custody unavailable");
      return action(key);
    } },
    now: () => state.now,
    controllerRevision: () => "1",
    async verifyToken(token) {
      calls.push("token");
      if (state.pause) await new Promise<void>(resolve => { resume = resolve; });
      if (state.offline) return "offline";
      return ["fixture-token", "fixture-new-token", "fixture-new-token-x7Qd"].includes(token) ? "ok" : "rejected";
    },
    async verifyKey(value) {
      calls.push("key");
      if (state.pause) await new Promise<void>(resolve => { resume = resolve; });
      if (state.offline) return "offline";
      state.lastKey = value.startsWith("fixture-new-key") ? "replacement" : "original";
      if (state.rejectKey || !["fixture-key", "fixture-new-key", "fixture-new-key-9c1e"].includes(value)) return "rejected";
      return { balanceCents: state.balance, allowanceCents: state.allowance,
        models: [
          ...(state.models ? [{ id: "studio-low", name: "Studio low", recommended: true,
          maxCents: state.price, questionCents: state.question }] : []),
          ...(state.alternative ? [{ id: "studio-other", name: "Studio alternate", maxCents: 90, questionCents: 30 }] : []),
        ] };
    },
  });
  let reader = await open();
  const active = new Set<() => Promise<void>>();
  const work = new Set<Promise<unknown>>();
  function track<T>(task: Promise<T>) {
    work.add(task);
    task.then(() => work.delete(task), () => work.delete(task));
    return task;
  }
  let closing = Promise.resolve();
  function available() {
    if (!state.authorized) throw Object.assign(Error("Owner access required"), { code: "denied" });
    if (state.unavailable) throw Error("Fixture unavailable");
  }
  function port(name: "genius"): ProviderPort<"genius">;
  function port(name: "openrouter"): ProviderPort<"openrouter">;
  function port(name: Provider): ProviderPort {
    const hint = simulatedEnding();
    return {
      async read() { await closing; available(); return hint.project(await reader[name].read()); },
      async open() {
        await closing;
        available();
        const handle = await open();
        const draft = hint.session();
        const dispose = () => {
          draft.clear();
          active.delete(dispose);
          closing = Promise.all([closing, track(handle.dispose())]).then(() => {});
          return closing;
        };
        active.add(dispose);
        return {
          dispose,
          async read() { available(); return hint.project(await handle[name].read()); },
          async act(action) {
            available();
            if (state.drop && (action.op === "save" || action.op === "disconnect")) {
              state.drop = false;
              throw Error("Lost before commit");
            }
            const result = await track(handle[name].act({ ...action })).catch(error => {
              draft.clear();
              throw error;
            });
            draft.observe(action, result);
            available();
            if (state.loseReply && result.state === "connection-saved") {
              state.loseReply = false;
              throw Error("Lost receipt");
            }
            return result;
          },
        };
      },
    };
  }
  async function drain() { while (work.size) await Promise.allSettled([...work]); }
  return {
    ports: { genius: port("genius"), openrouter: port("openrouter") },
    state, calls, resume: () => resume(), drain,
    async read() {
      // Host policy reads are independent of the owner page's session.
      await closing;
      if (state.unavailable) throw Error("Fixture unavailable");
      return { genius: await reader.genius.read(), openrouter: await reader.openrouter.read() };
    },
    async reopen() {
      await reader.dispose();
      reader = await open();
    },
    async saveElsewhere(name = "openrouter") {
      const slot = reader[name];
      const { generation } = await slot.read();
      const secret = name === "genius" ? "fixture-new-token" : "fixture-new-key";
      const { checkId } = await slot.act({ op: "check", secret, generation });
      const settings = name === "genius" ? {} : { model: "studio-low", maxCents: state.price, dailyCents: 100 };
      await slot.act({ op: "save", checkId, generation, requestId: randomBytes(16).toString("hex"), ...settings });
    },
    async close() {
      resume();
      await Promise.all([...active].map(dispose => dispose()));
      await drain();
      await reader.dispose();
      key.fill(0);
      await rm(root, { recursive: true, force: true });
    },
  };
}
