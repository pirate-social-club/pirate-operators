import * as Effect from "effect/Effect";
import type { Completion } from "./song-trivia-generation.ts";
import { TriviaFault } from "./song-trivia-machine.ts";
import { checkTriviaSource, confirmTriviaSource, type TriviaProvider } from "./song-trivia-reader.ts";
import type { Snapshot, triviaStore } from "./song-trivia-sqlite.ts";

export interface Simulation {
  provider: TriviaProvider;
  /** A private installation must recheck its lease before each boundary. */
  checkpoint?(): Promise<void>;
  complete(request: Parameters<Completion>[0] & { model: string }): Promise<unknown>;
}

async function bounded(ports: Simulation, request: Parameters<Completion>[0], model: string, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new TriviaFault("denied"));
  });
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([
      interrupted,
      ports.complete({ ...request, model }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TriviaFault("provider")), 15_000);
      }),
    ]);
  } catch { throw new TriviaFault("provider"); }
  finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
}

// One bounded wakeup. Never retry an ambiguous dispatch or accept a late
// result from a retired claim. The caller runs this Effect only in fixtures.
export function triviaStep(store: ReturnType<typeof triviaStore>, id: string, ports: Simulation) {
  return Effect.tryPromise({
    try: async (interrupted) => {
      const signal = ports.provider.signal ? AbortSignal.any([interrupted, ports.provider.signal]) : interrupted;
      const active = () => { if (signal.aborted) throw new TriviaFault("denied"); };
      active();
      const ticket = store.claim(id);
      if (!ticket) return;
      const source = ports.provider;
      async function checkpoint() {
        try { await ports.checkpoint?.(); }
        catch { throw new TriviaFault("denied"); }
      }
      const provider: TriviaProvider = {
        ...source, signal,
        async send(request) {
          if (ports.checkpoint) await checkpoint();
          active();
          store.authorize(ticket);
          return source.send(request);
        },
        identify: source.identify && (async reference => {
          if (ports.checkpoint) await checkpoint();
          active();
          store.authorize(ticket);
          return source.identify!(reference);
        }),
      };
      const { previous, post, sequence } = ticket;
      let checked: Snapshot | undefined;
      function mismatch() {
        if (previous) checked = { next: checked?.next ?? previous.next };
      }
      try {
        store.authorize(ticket);
        const plan = await checkTriviaSource(post, sequence, provider, previous?.next);
        if (plan.kind !== "complete") {
          if (plan.kind === "mismatch") mismatch();
          throw new TriviaFault("provider");
        }
        // Never store a plan's passages, annotation count or suggested offer.
        if (previous) checked = { next: plan.next, quiz: plan.quiz };
        active();
        const quote = plan.offer;
        if (!quote) {
          if (ports.checkpoint) await checkpoint();
          active();
          return store.finish(ticket, checked);
        }
        store.authorize(ticket);
        const result = await confirmTriviaSource(post, sequence + 1, provider, plan.next, quote, async request => {
          if (ports.checkpoint) await checkpoint();
          active();
          store.dispatch(ticket, quote, checked);
          return bounded(ports, request, ticket.model, signal);
        });
        if (result.kind !== "applied") {
          if (result.kind === "mismatch") mismatch();
          if (previous && result.kind === "stale" && result.plan)
            checked = { next: result.plan.next, quiz: result.plan.quiz };
          throw new TriviaFault("provider");
        }
        if (ports.checkpoint) await checkpoint();
        active();
        // An unchanged fingerprint preserves all retained items, even if
        // the free scan temporarily hid a lone question without artist support.
        const added = result.quiz ? result.next.items.length - plan.next.items.length : 0;
        const snapshot = previous || result.next.items.length ? { next: result.next, quiz: result.quiz } : undefined;
        store.finish(ticket, snapshot, added);
      } catch (error) {
        // A failed storage transaction leaves its last committed phase for
        // explicit recovery. A second write could incorrectly consume it.
        if (error instanceof TriviaFault && error.code !== "storage" && error.code !== "fenced")
          store.stop(ticket, checked);
        throw error;
      }
    },
    catch: (error): TriviaFault => error instanceof TriviaFault ? error : new TriviaFault("storage"),
  });
}
