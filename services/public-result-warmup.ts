/** Keeps the public answers ready between visitors. Each scheduler tick, one a
 * minute, asks for them once the way a visitor does and waits for the refresh
 * that starts. An answer may be served for 90 s, so a late tick or a slow
 * refresh leaves no gap. It never fails the tick: a visitor would then get the
 * same error, or a real check, on their own request. */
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
