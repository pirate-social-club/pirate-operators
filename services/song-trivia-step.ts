import * as Effect from "effect/Effect";
import type { Completion } from "./song-trivia-generation.ts";
import { TriviaFault } from "./song-trivia-machine.ts";
import { checkTriviaSource, confirmTriviaSource, type TriviaProvider } from "./song-trivia-reader.ts";
import type { Snapshot, triviaStore } from "./song-trivia-sqlite.ts";

interface Simulation {
  provider: TriviaProvider;
  complete(request: Parameters<Completion>[0] & { model: string }): Promise<unknown>;
}

async function bounded(ports: Simulation, request: Parameters<Completion>[0], model: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ports.complete({ ...request, model }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TriviaFault("provider")), 15_000);
      }),
    ]);
  } catch { throw new TriviaFault("provider"); }
  finally { clearTimeout(timer); }
}

// One bounded wakeup. Never retry an ambiguous dispatch or accept a late
// result from a retired claim. The caller runs this Effect only in fixtures.
export function triviaStep(store: ReturnType<typeof triviaStore>, id: string, ports: Simulation) {
  return Effect.tryPromise({
    try: async () => {
      const ticket = store.claim(id);
      if (!ticket) return;
      const { previous, post, sequence } = ticket;
      let checked: Snapshot | undefined;
      function mismatch() {
        if (previous) checked = { next: previous.next };
      }
      try {
        store.authorize(ticket);
        const plan = await checkTriviaSource(post, sequence, ports.provider, previous?.next);
        if (plan.kind !== "complete") {
          if (plan.kind === "mismatch") mismatch();
          throw new TriviaFault("provider");
        }
        // Never store a plan's passages, annotation count or suggested offer.
        if (previous) checked = { next: plan.next, quiz: plan.quiz };
        const quote = plan.offer;
        if (!quote) return store.finish(ticket, checked);
        store.authorize(ticket);
        const result = await confirmTriviaSource(post, sequence + 1, ports.provider, plan.next, quote, request => {
          store.dispatch(ticket, quote, checked);
          return bounded(ports, request, ticket.model);
        });
        if (result.kind !== "applied") {
          if (result.kind === "mismatch") mismatch();
          if (previous && result.kind === "stale" && result.plan)
            checked = { next: result.plan.next, quiz: result.plan.quiz };
          throw new TriviaFault("provider");
        }
        const seen = new Set(previous?.quiz?.questions.map(q => q.id));
        const added = result.quiz?.questions.filter(q => !seen.has(q.id)).length ?? 0;
        const snapshot = previous || result.next.items.length ? { next: result.next, quiz: result.quiz } : undefined;
        store.finish(ticket, snapshot, added);
      } catch (error) {
        store.stop(ticket, checked);
        throw error;
      }
    },
    catch: (error): TriviaFault => error instanceof TriviaFault ? error : new TriviaFault("storage"),
  });
}
