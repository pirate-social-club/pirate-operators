import { setTimeout as delay } from "node:timers/promises";
import { CommunityError, insist, integer } from "../packages/community/common.ts";
import type { CollectorSend } from "../packages/recognition/collector-channel.ts";
import { collectorSelector } from "../packages/recognition/collector-selection.ts";
import type { CollectorPorts } from "./collector-operations.ts";
import { readCollectorOpening } from "./community-recognition-collector.ts";
import { linuxRecognitionCollector } from "./linux-recognition-collector.ts";

interface Installation {
  selection: Parameters<typeof collectorSelector>[0];
  /** Independently installed target. A valid earlier slot cannot replace it. */
  configurationSha256: string;
  /** Every currentConfiguration call must recheck admission and settled
   * authority. The ordinary included catalog is unsuitable here. */
  ports: CollectorPorts;
  send: CollectorSend;
  onConfirming?(wait: number): void;
  onRefusal?(error: unknown): void;
  delayMs?: number;
  maxWaits?: number;
}

/** One instance per selected installation. Only the serving owner issues a
 * lease. Abort it on hold or loss of writer authority. A terminal failure is
 * retained for that lease, including every ambiguous peer refusal. */
export function linuxRecognitionConfirmation(input: Installation) {
  const { ports, configurationSha256, send, onConfirming } = input;
  const collectorFor = collectorSelector(input.selection);
  const delayMs = integer(input.delayMs ?? 30_000, 1, 30_000);
  const maxWaits = integer(input.maxWaits ?? 24, 0, 60);
  const owner = linuxRecognitionCollector();

  async function run(lease: AbortSignal) {
    for (let waits = 0; !lease.aborted; waits++) {
      const child = new AbortController();
      const attempt = AbortSignal.any([lease, child.signal]);
      let polling = false;
      // These reads use viem. A bare TypeError could be invalid data.
      // Keep it out of the generic collector's transport retry at startup.
      const opening: CollectorPorts = {
        ...ports,
        async currentConfiguration(check) {
          try { return await ports.currentConfiguration(check); }
          catch (error) {
            if (!polling && error instanceof TypeError)
              throw new Error("collector_configuration_failed", { cause: error });
            throw error;
          }
        },
      };
      try {
        const config = await readCollectorOpening(opening, attempt);
        attempt.throwIfAborted();
        const selection = collectorFor(config)?.body;
        insist(selection && selection.configurationSha256 === configurationSha256,
          "collector_selection_stale", 409);
        await owner.start(attempt, {
          ports: opening, selection,
          send(request) {
            polling = true;
            return send(request);
          },
          onFailure(error) {
            if (polling) input.onRefusal?.(error);
          },
        });
        return;
      } catch (error) {
        if (lease.aborted) return;
        // Only a local settled read before the first challenge can establish
        // startup lag. Never replay a group that could have dispatched work.
        if (polling || !(error instanceof CommunityError) ||
            error.status !== 503 || error.code !== "community_registration_confirming") throw error;
        insist(waits < maxWaits, "collector_confirmation_exhausted", 503);
      } finally {
        child.abort();
        await owner.stop();
      }
      if (lease.aborted) return;
      onConfirming?.(waits + 1);
      try { await delay(delayMs, undefined, { signal: lease }); }
      catch (error) { if (!lease.aborted) throw error; }
    }
  }

  const lifetimes = new WeakMap<AbortSignal, Promise<void>>();
  let current = new AbortController();
  let drained = Promise.resolve();
  return {
    start(lease: AbortSignal) {
      const existing = lifetimes.get(lease);
      if (existing) return existing;
      if (lease.aborted) return Promise.resolve();
      const previous = current;
      current = new AbortController();
      const signal = AbortSignal.any([lease, current.signal]);
      const lifetime = drained.then(() => run(signal));
      lifetimes.set(lease, lifetime);
      drained = lifetime.catch(() => {});
      previous.abort();
      return lifetime;
    },
    stop() {
      const stopped = drained;
      current.abort();
      return stopped;
    },
  };
}
