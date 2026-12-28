// The two real services behind the host's ports. Nothing constructs this yet, and
// it has no transport of its own, so an installation has to pass one in to use it.
import { requireJob } from "../../services/song-trivia-machine.ts";
import type { TriviaInstallation } from "./trivia-host.ts";
import { checkGenius, geniusRead, geniusSong } from "./trivia-genius.ts";
import { checkRouter, completionTime, routerComplete, routerUsage, type Rates, type Transport } from "./trivia-router.ts";

type Ports = Required<Pick<TriviaInstallation, "quote" | "prepareQuote" | "usage" | "simulation">>
  & Pick<TriviaInstallation["connections"], "verifyToken" | "verifyKey">;
type Prepare = Parameters<Ports["prepareQuote"]>;

const priced = 10 * 60_000, day = 86_400_000, keyWait = 4_000;

export function triviaProviders(send: Transport, now: () => number): Ports {
  let ready: { pair: Prepare[0]; connections: Prepare[2]; rates: Rates; ceiling: number; at: number } | undefined;
  const same = (a: Prepare[0], b: Prepare[0]) => a.model === b.model &&
    a.geniusGeneration === b.geniusGeneration && a.routerGeneration === b.routerGeneration;
  function current() {
    requireJob(ready, "denied");
    return ready;
  }
  const genius = <T>(run: (token: string) => Promise<T>) => {
    const { connections, pair } = current();
    return connections.use("genius", pair.geniusGeneration, run);
  };
  return {
    verifyToken: token => checkGenius(token, send),
    async verifyKey(key) {
      const result = await checkRouter(key, send, now());
      if (typeof result === "string") return result;
      const { rates: _, ...check } = result;
      return check;
    },
    async prepareQuote(pair, reserved, connections) {
      if (ready && same(ready.pair, pair) && ready.connections === connections && now() >= ready.at && now() - ready.at < priced / 2 &&
        Math.floor(now() / day) === Math.floor(ready.at / day)) return;
      // Until this answers, an earlier price stays good for its own time.
      if (ready && !same(ready.pair, pair)) ready = undefined;
      const at = now(), check = await connections.use("router", pair.routerGeneration, key => checkRouter(key, send, at));
      if (typeof check === "string") return;
      const rates = check.rates[pair.model];
      const credit = [check.allowanceCents, check.balanceCents].filter(value => value !== null);
      // Without any readable credit the owner's daily limit alone applies.
      if (rates) ready = { pair, connections, rates, at,
        ceiling: reserved(Math.floor(at / day)) + (credit.length ? Math.max(0, Math.min(...credit)) : 1e9) };
    },
    quote(pair) {
      if (!ready || !same(ready.pair, pair)) return;
      const { rates, at, ceiling } = ready;
      return { ...pair, inputNanoUsd: rates.input, outputNanoUsd: rates.output, day: Math.floor(at / day), creditCeiling: ceiling, expires: at + priced };
    },
    usage: (router, connections) => connections.use("router", router, key => routerUsage(key, send)),
    simulation: {
      completeMs: completionTime + 2 * keyWait,
      provider: {
        identify: reference => genius(token => geniusSong(token, send, reference)),
        send: request => genius(token => geniusRead(token, send, request)),
      },
      complete(request) {
        const { connections, pair, rates } = current(), started = performance.now();
        return connections.use("router", pair.routerGeneration, key => {
          // The key came so late that the caller may have given up. Then nothing is sent.
          requireJob(performance.now() - started < keyWait, "provider");
          return routerComplete(key, send, rates, request);
        });
      },
    },
  };
}
