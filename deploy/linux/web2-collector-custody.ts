/** One exchange with the application, remembered until its end is proven. The
 * record outlives this service, because the application may go on without it.
 * Its end is proven by the application's own slot, which admits the next one
 * only after a confirmed drain, or by Docker: that start of the container is
 * over, or the container is gone. */
import assert from "node:assert/strict";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { syncDirectory, writePrivateFileOnce, type OperationLease } from "./backend-state.ts";
import type { ContainerInstance } from "./container-lifetime.ts";
import { readPrivateJSON } from "./installed-records.ts";
import { CollectorClosed } from "./web2-collector-installation.ts";
import { priorExchangeDrained, requireBoot } from "./web2-collector-lifetime.ts";

interface OpenExchange { schema: "pirate.web2-collector-exchange/1"; socketPath: string; bootId: string; application: ContainerInstance }
export type CollectorCustody = ReturnType<typeof collectorCustody>;

export function collectorCustody(
  lease: OperationLease,
  /** Whether this start of the container has ended, from its own inspected row. */
  ended: (application: ContainerInstance, signal: AbortSignal) => Promise<boolean>,
) {
  const path = join(dirname(lease.directory), "collector-exchange.json");
  // `null` until this service has looked for the record of an earlier one.
  let held: OpenExchange | undefined | null = null;
  let settling: Promise<void> | undefined;
  async function read() {
    let found: OpenExchange;
    try { found = await readPrivateJSON<OpenExchange>(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const { key, id, startedAt } = found.application;
    assert(found.schema === "pirate.web2-collector-exchange/1" && [key, id, startedAt].every(v => typeof v === "string"),
      "collector_exchange_record_invalid");
    requireBoot(found.socketPath, found.bootId);
    return found;
  }
  async function closed() {
    await lease.assertHeld();
    await unlink(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    await syncDirectory(dirname(path));
    held = undefined;
  }
  return {
    /** Refuses while an exchange of this or an earlier service may be open. */
    settle(signal: AbortSignal) {
      return settling ??= (async () => {
        if (held === null) held = await read();
        if (!held) return;
        const { socketPath, bootId, application } = held;
        if (!await priorExchangeDrained(socketPath, bootId, signal) && !await ended(application, signal).catch(() => false))
          throw new CollectorClosed("previous_exchange_unproven");
        await closed();
      })().finally(() => { settling = undefined; });
    },
    async open({ socketPath, bootId, running }: { socketPath: string; bootId: string; running: ContainerInstance[] }) {
      assert(held === undefined && running.length === 1, "collector_exchange_open");
      const { key, id, startedAt } = running[0]!;
      const next: OpenExchange = { schema: "pirate.web2-collector-exchange/1", socketPath, bootId, application: { key, id, startedAt } };
      await lease.assertHeld();
      // Also after a failed write, which may have left the record.
      held = next;
      await writePrivateFileOnce(path, Buffer.from(JSON.stringify(next) + "\n"));
    },
    closed,
    unproven: () => Boolean(held),
  };
}
