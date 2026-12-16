// Disposable CI diagnostic for a single isolated test file. The runner keeps
// forceExit false. The watchdog never completes a file successfully.
import { errorMonitor, type EventEmitter } from "node:events";
import { writeSync } from "node:fs";
import { after, afterEach, beforeEach } from "node:test";

export function observe(file: "gather" | "anchored" | "spv" | "transport") {
  const started = Date.now();
  let ordinal = 0;
  let phase = "module";
  const counts = new Map<string, number>();
  const write = (event: string) => {
    const resources = process.getActiveResourcesInfo();
    const summary = Object.create(null) as Record<string, number>;
    for (const item of resources) {
      const name = /^[A-Za-z0-9_]{1,48}$/.test(item) ? item : "other";
      summary[name] = (summary[name] ?? 0) + 1;
    }
    writeSync(2, "HNS_FILE " + JSON.stringify({
      file, ordinal, elapsedMs: Date.now() - started, event, lastPhase: phase,
      resources: summary, counters: Object.fromEntries(counts),
    }) + "\n");
  };
  const emit = (event: string) => {
    try { write(event); } catch { /* Diagnostics must not alter a test outcome. */ }
  };
  const step = (name: string) => {
    phase = name;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };
  beforeEach(() => { ordinal++; step("case"); emit("start"); });
  afterEach(() => { emit("afterCase"); });
  after(() => { emit("afterFile"); });
  setInterval(() => emit("alive"), 15_000).unref();
  setTimeout(() => {
    try { emit("fileDeadline"); } finally { process.exit(1); }
  }, 120_000).unref();
  emit("loaded");
  return {
    step,
    watch(kind: "udp" | "tcp" | "http", server: EventEmitter) {
      step(kind + "Bind");
      server.on(errorMonitor, (error: NodeJS.ErrnoException) => {
        step(kind + (error.code === "EADDRINUSE" ? "InUse" : "Error"));
        emit("socketError");
      });
      server.once("listening", () => step(kind + "Bound"));
      server.once("close", () => step(kind + "Closed"));
    },
  };
}
