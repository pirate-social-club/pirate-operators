import * as Effect from "effect/Effect";
import type { Completion } from "./song-trivia-generation.ts";
import { TriviaFault } from "./song-trivia-machine.ts";
import { checkTriviaSource, confirmTriviaSource, type TriviaProvider } from "./song-trivia-reader.ts";
import type { Snapshot, triviaStore } from "./song-trivia-sqlite.ts";

export interface Simulation {
  provider: TriviaProvider;
  /** Reject on lost lease. False means only the settings snapshot was invalidated. */
  checkpoint?(): Promise<boolean>;
  /** Records a paid call outside the ledger. The call goes out only after it returns. */
  sending?(id: string): Promise<void>;
  completeMs?: number;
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
        timer = setTimeout(() => reject(new TriviaFault("provider")), ports.completeMs ?? 15_000);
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
      async function current() {
        try { return await ports.checkpoint!(); }
        catch { throw new TriviaFault("fenced"); }
      }
      active();
      if (ports.checkpoint && !await current()) throw new TriviaFault("fenced");
      active();
      const ticket = store.claim(id);
      if (!ticket) return;
      const { previous, post, sequence } = ticket;
      // Recording readers intentionally hide transport errors. Preserve a
      // failure of the host fence separately from a simulated provider reply.
      let boundary: TriviaFault | undefined;
      async function check<T>(run: () => void | Promise<void>, proceed: () => Promise<T>): Promise<T> {
        try {
          if (ports.checkpoint && !await current()) throw new TriviaFault("denied");
          active();
          await run();
        } catch (error) {
          boundary = error instanceof TriviaFault ? error : new TriviaFault("storage");
          throw boundary;
        }
        return proceed();
      }
      const source = ports.provider;
      const provider: TriviaProvider = {
        ...source, signal,
        send: request => check(() => store.authorize(ticket), () => {
          request.signal.throwIfAborted();
          return source.send(request);
        }),
        identify: source.identify && (reference =>
          check(() => store.authorize(ticket), () => source.identify!(reference))),
      };
      let checked: Snapshot | undefined;
      function mismatch() {
        if (previous) checked = { next: checked?.next ?? previous.next };
      }
      try {
        store.authorize(ticket);
        const plan = await checkTriviaSource(post, sequence, provider, previous?.next);
        if (boundary) throw boundary;
        if (plan.kind !== "complete") {
          if (plan.kind === "mismatch") mismatch();
          throw new TriviaFault("provider");
        }
        // Never store a plan's passages, annotation count or suggested offer.
        if (previous) checked = { next: plan.next, quiz: plan.quiz };
        active();
        const quote = plan.offer;
        if (!quote) {
          if (ports.checkpoint && !await current()) throw new TriviaFault("denied");
          active();
          return store.finish(ticket, checked);
        }
        store.authorize(ticket);
        const result = await confirmTriviaSource(post, sequence + 1, provider, plan.next, quote,
          request => check(async () => {
            store.dispatch(ticket, quote, checked);
            await ports.sending?.(ticket.id);
          }, () => check(() => {}, () => bounded(ports, request, ticket.model, signal))));
        if (boundary) throw boundary;
        if (result.kind !== "applied") {
          if (result.kind === "mismatch") mismatch();
          if (previous && result.kind === "stale" && result.plan)
            checked = { next: result.plan.next, quiz: result.plan.quiz };
          throw new TriviaFault("provider");
        }
        // An unchanged fingerprint preserves all retained items, even if
        // the free scan temporarily hid a lone question without artist support.
        const added = result.quiz ? result.next.items.length - plan.next.items.length : 0;
        const snapshot = previous || result.next.items.length ? { next: result.next, quiz: result.quiz } : undefined;
        if (ports.checkpoint && !await current()) throw new TriviaFault("denied");
        active();
        store.finish(ticket, snapshot, added);
      } catch (cause) {
        const error = boundary ?? cause;
        // A failed storage transaction leaves its last committed phase for
        // explicit recovery. A second write could incorrectly consume it.
        if (error instanceof TriviaFault && !["storage", "corrupt", "fenced"].includes(error.code)) {
          // A lease failure leaves the last committed phase for recovery.
          // With a held lease but changed settings, retire without publishing.
          const publish = !ports.checkpoint || await current();
          store.stop(ticket, publish ? checked : undefined);
        }
        throw error;
      }
    },
    catch: (error): TriviaFault => error instanceof TriviaFault ? error : new TriviaFault("storage"),
  });
}
