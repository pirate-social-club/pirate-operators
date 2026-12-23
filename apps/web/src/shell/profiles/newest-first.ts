interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
interface Timed {
  /** When it was posted, in milliseconds. Something without a time is old. */
  readonly at?: number;
}

/** Reads several paged lists, each newest first, as one. Nothing is shown while
 * a list that could hold something newer has not answered. A page that failed
 * can be asked for again. */
export function newestFirst<T extends Timed>(
  sources: readonly ((cursor: string | null, signal: AbortSignal) => Promise<Page<T>>)[],
  size = 20,
) {
  const start = () => sources.map(() => ({ items: [] as readonly T[], cursor: null as string | null, done: false }));
  let lists = start(), pages = 0;
  return async (cursor: string | null, signal: AbortSignal) => {
    const now = cursor === null ? start() : lists.map((list) => ({ ...list })), items: T[] = [];
    while (items.length < size) {
      await Promise.all(now.map(async (list, index) => {
        while (!list.items.length && !list.done) {
          const page = await sources[index]!(list.cursor, signal);
          if (page.nextCursor !== null && page.nextCursor === list.cursor)
            throw new Error("non_advancing_list_cursor");
          list.items = page.items;
          list.cursor = page.nextCursor;
          list.done = page.nextCursor === null;
        }
      }));
      const next = now
        .filter((list) => list.items.length)
        .sort((a, b) => (b.items[0]!.at ?? -Infinity) - (a.items[0]!.at ?? -Infinity) || 0)[0];
      if (!next) break;
      items.push(next.items[0]!);
      next.items = next.items.slice(1);
    }
    signal.throwIfAborted();
    lists = now;
    return {
      items,
      next_cursor: now.some((list) => list.items.length || !list.done) ? `page-${++pages}` : null,
    };
  };
}
