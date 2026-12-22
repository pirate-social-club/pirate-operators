/** Half the tick interval, so no answer reaches its 60 s limit between ticks. */
export const WARM_AGAIN_MS = 30_000;

/** Keeps the public answers ready between visitors. Each scheduler tick asks
 * for them the way a visitor does, at once and again after 30 s, and waits for
 * the refreshes that starts. It never fails the tick: a visitor would then get
 * the same error, or a real check, on their own request. */
export async function warmPublicResults(
  ask: (path: string, waitUntil: (work: Promise<unknown>) => void) => Promise<Response>,
  paths: readonly string[],
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
) {
  const round = () =>
    Promise.all(
      paths.map(async (path) => {
        const work: Promise<unknown>[] = [];
        try {
          await (await ask(path, (refresh) => work.push(refresh))).body?.cancel();
        } catch {
          /* See above. */
        }
        await Promise.allSettled(work);
      }),
    );
  await Promise.all([round(), wait(WARM_AGAIN_MS).then(round)]);
}
