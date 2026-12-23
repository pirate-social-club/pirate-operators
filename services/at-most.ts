/** Clips proved at a time, so a full page is ready well before its 90 s end. */
export const CLIPS_AT_A_TIME = 5;

/** Runs `task` for every item, `limit` at a time, and keeps their order. */
export async function atMost<T, R>(limit: number, items: readonly T[], task: (item: T) => Promise<R>) {
  const results: R[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const at = next++;
        results[at] = await task(items[at]!);
      }
    }),
  );
  return results;
}
