/** Runs the scheduler's work with the public answers kept ready beside it. The
 * next tick starts only after this one has ended, on the same one-minute grid,
 * so work that takes longer would leave them to run out. */
export async function warmDuring(
  work: () => Promise<void>,
  warm: () => Promise<void>,
  every = 60_000,
) {
  let warming: Promise<void> | undefined;
  const start = () => {
    warming ??= warm()
      .catch(() => {}) // Never the tick's failure.
      .finally(() => { warming = undefined; });
  };
  start();
  const timer = setInterval(start, every);
  try {
    await work();
  } finally {
    clearInterval(timer);
    await warming;
  }
}

/** Keeps the public answers ready between visitors. Once a minute it asks for
 * them the way a visitor does and waits for the refresh that starts. An answer
 * may be served for 90 s, so a late tick or a slow refresh leaves no gap. It
 * never fails the tick: a visitor would then get the same error, or a real
 * check, on their own request. */
export async function warmPublicResults(
  ask: (path: string, waitUntil: (work: Promise<unknown>) => void) => Promise<Response>,
  paths: readonly string[],
) {
  await Promise.all(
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
}

/** Asks once for what a restart has emptied, in the background of the first
 * request this process has answered well. On a restart that is the service's
 * own start check, before the page opens to visitors: the scheduler's next tick
 * may be a minute away. The answer itself is not held up, and a failure changes
 * nothing: the next tick or visitor makes a real check, as without it. */
export function warmAfterFirstAnswer() {
  let begun = false;
  return (
    answer: Response,
    warm: () => Promise<void>,
    background: ((work: Promise<unknown>) => void) | undefined,
  ) => {
    if (begun || !answer.ok || !background) return;
    begun = true;
    background(warm().catch(() => {}));
  };
}
