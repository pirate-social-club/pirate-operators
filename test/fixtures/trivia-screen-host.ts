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
  };
  let resume = () => {};
  const open = () => openTriviaConnections({
    root, lease, installationId, keyGeneration: 1, keyRef: "community-trivia",
    channel: { withKey: (_ref, _generation, action) => action(key) },
    now: () => state.now,
    async verifyToken(token) {
      calls.push("token");
      if (state.pause) await new Promise<void>(resolve => { resume = resolve; });
      return ["fixture-token", "fixture-new-token"].includes(token) ? "ok" : "rejected";
    },
    async verifyKey(value) {
      calls.push("key");
      if (!["fixture-key", "fixture-new-key"].includes(value)) return "rejected";
      return { balanceCents: state.balance, allowanceCents: state.allowance,
        models: state.models ? [{ id: "studio-low", name: "Studio low", recommended: true,
          maxCents: state.price, questionCents: state.question }] : [] };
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
  function available() {
    if (state.unavailable) throw Error("Fixture unavailable");
  }
  function port(name: Provider): ProviderPort {
    return {
      async read() { available(); return reader[name].read(); },
      async open() {
        available();
        const handle = await open();
        const dispose = () => {
          active.delete(dispose);
          return track(handle.dispose());
        };
        active.add(dispose);
        return {
          dispose,
          async read() { available(); return handle[name].read(); },
          async act(action) {
            available();
            const result = await track(handle[name].act(action));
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
      available();
      return { genius: await reader.genius.read(), openrouter: await reader.openrouter.read() };
    },
    async reopen() {
      await reader.dispose();
      reader = await open();
    },
    async saveElsewhere() {
      const { checkId } = await reader.openrouter.act({ op: "check", secret: "fixture-new-key", generation: 0 });
      await reader.openrouter.act({ op: "save", checkId, generation: 0, requestId: "a".repeat(32),
        model: "studio-low", maxCents: state.price, dailyCents: 100 });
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
