// How many dances wait for the controller's review, for Manage on the
// community page.
import { createEffect, createSignal, onCleanup } from "solid-js";
import { get } from "./api.ts";

/** The first page's dances, and "+" when there are more. Undefined while it is
 * not known, and when nothing waits. A read that fails leaves the count as it
 * is: the queue itself says what is wrong. */
export function createDancesToReview(input: {
  /** Names the reviewer's session; undefined for everybody else. */
  reviewer: () => string | undefined;
  /** Whether the page with Manage is on show. It is read again on each return. */
  shown: () => boolean;
}) {
  const [waiting, setWaiting] = createSignal<string | undefined>(undefined, { ownedWrite: true });
  let reading: AbortController | undefined;
  async function read() {
    const request = (reading = new AbortController());
    try {
      const page = await get<{ items: readonly unknown[]; cursor: string | null }>(
        "/api/dance/queue",
        { timeoutMs: 15_000, signal: request.signal },
      );
      if (reading !== request || !Array.isArray(page.items)) return;
      setWaiting(page.items.length ? `${page.items.length}${page.cursor ? "+" : ""}` : undefined);
    } catch { /* The next return asks again. */ }
  }
  createEffect(
    () => [input.reviewer(), input.shown()] as const,
    ([reviewer, shown], before) => {
      reading?.abort();
      reading = undefined;
      if (before && before[0] !== reviewer) setWaiting(undefined);
      if (reviewer && shown) void read();
    },
  );
  onCleanup(() => reading?.abort());
  return waiting;
}
