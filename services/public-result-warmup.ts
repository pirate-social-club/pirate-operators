import { withoutVisitor } from "./public-result-store.ts";

/** Without a visitor within this window, the minute tick skips feed renewals. */
export const PUBLIC_WARM_IDLE_MS = 10 * 60_000;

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
 * check, on their own request.
 *
 * Says whether any answer was a good one. None is while the community is not
 * registered yet, or the chain cannot be asked. */
export async function warmPublicResults(
  ask: (path: string, waitUntil: (work: Promise<unknown>) => void) => Promise<Response>,
  paths: readonly string[],
): Promise<boolean> {
  let good = false;
  await Promise.all(
    paths.map(async (path) => {
      const work: Promise<unknown>[] = [];
      try {
        const answer = await ask(path, withoutVisitor((refresh) => { work.push(refresh); }));
        good ||= answer.ok;
        await answer.body?.cancel();
      } catch {
        /* See above. */
      }
      await Promise.allSettled(work);
    }),
  );
  return good;
}

/** How long after a warm-up without a good answer the next one may start. */
const WARM_AGAIN_MS = 10_000;

/** Asks once for what a restart has emptied, in the background of the first
 * request this process has answered well. On a restart that is the service's
 * own start check, before the page opens to visitors: the scheduler's next tick
 * may be a minute away. The answer itself is not held up, and a failure changes
 * nothing: the next tick or visitor makes a real check, as without it.
 *
 * A new installation answers its setup and serves its page before the community
 * is registered. A warm-up then finds nothing, and must not be the only one: a
 * later good answer starts another, one at a time and after a pause. */
export function warmAfterFirstAnswer(now: () => number = Date.now) {
  let closed = false,
    notBefore = -Infinity;
  return (
    answer: Response,
    warm: () => Promise<boolean>,
    background: ((work: Promise<unknown>) => void) | undefined,
  ) => {
    if (closed || !answer.ok || !background || now() < notBefore) return;
    closed = true;
    background(
      warm()
        .catch(() => false)
        .then((warmed) => {
          if (warmed) return;
          notBefore = now() + WARM_AGAIN_MS;
          closed = false;
        }),
    );
  };
}

/** A warm-up with the opening of the saved page beside it. The opening starts
 * first, and only with the first warm-up: a later one comes only after no answer
 * was a good one, and then waits for real checks. Whether the warm-up found a
 * good answer does not depend on the opening. */
export function warmBesideOpening() {
  let begun = false;
  return async (open: () => Promise<unknown>, warm: () => Promise<boolean>) => {
    const opening = begun ? undefined : open();
    begun = true;
    const [, warmed] = await Promise.allSettled([opening, warm()]);
    return warmed.status === "fulfilled" && warmed.value;
  };
}
