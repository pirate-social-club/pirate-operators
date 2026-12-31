import type { CollectorSelection, CollectorSend } from "../packages/recognition/collector-channel.ts";
import type { CollectorPorts } from "./collector-operations.ts";
import { runRecognitionCollector } from "./community-recognition-collector.ts";

interface Admission {
  ports: CollectorPorts;
  selection: CollectorSelection;
  send: CollectorSend;
  onFailure?(error: unknown): void;
}

async function serve({ ports, selection, send, onFailure }: Admission, signal: AbortSignal) {
  // The collector fences new calls on abort, but an entered reservation may
  // still be writing after all three loops exit. Keep its original checks.
  const pending = new Set<Promise<unknown>>();
  try {
    await runRecognitionCollector({
      ...ports,
      async authorizeRecognition(...args) {
        const call = ports.authorizeRecognition(...args);
        pending.add(call);
        try { return await call; }
        finally { pending.delete(call); }
      },
    }, selection, send, signal);
  } catch (error) {
    // Notify the supervisor now. This lease still owns every reservation.
    onFailure?.(error);
    throw error;
  } finally {
    await Promise.allSettled(pending);
  }
}

/** One owner per installation. The caller supplies one stable signal per
 * verified serving lease and observes the returned lifetime for refusal.
 * Abort on lease loss or hold. Resume requires fresh admission and a new
 * signal. Only an explicitly unselected installation supplies null.
 *
 * Stop acknowledges loop exit and settlement of entered authorization calls.
 * It cannot prove their outcome, completion of detached reads or transports,
 * or exclusion of another writer. A stuck reservation blocks replacement. */
export function linuxRecognitionCollector() {
  const lifetimes = new WeakMap<AbortSignal, Promise<void>>();
  let current = new AbortController();
  let drained = Promise.resolve();

  return {
    start(lease: AbortSignal, admission: Admission | null) {
      const existing = lifetimes.get(lease);
      if (existing) return existing;

      const previous = current;
      current = new AbortController();
      const signal = AbortSignal.any([lease, current.signal]);
      const selected = admission && { ...admission, selection: { ...admission.selection } };
      const lifetime = drained.then(() => {
        if (selected && !signal.aborted) return serve(selected, signal);
      });
      lifetimes.set(lease, lifetime);
      // A refusal stays visible on this lease. Only a new lease can proceed
      // after it drains, even if the replacement itself was queued and held.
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
