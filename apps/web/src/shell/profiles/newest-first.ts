interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}
interface Timed {
  /** When it was posted, in milliseconds. Something without a time is old. */
  readonly at?: number;
}
type Source<T> = (cursor: string | null, signal: AbortSignal) => Promise<Page<T>>;
interface Shown<T> {
  readonly items: readonly T[];
  readonly next_cursor: string | null;
}

/** Pages of the second list read for one page of the first, at most. */
const PAGES = 3;
const time = (item: Timed | undefined) => item?.at ?? -Infinity;

/** Two paged lists, each newest first, shown as one. The first is shown as soon
 * as it has answered; the second joins it when it comes (`later`), and one that
 * is slow or failed never hides the first. It is asked for again with the next
 * page. Every answer is the whole list so far. */
export function newestFirst<T extends Timed>(first: Source<T>, second?: Source<T>) {
  const list = (read: Source<T>) => ({ read, items: [] as T[], cursor: null as string | null, done: false });
  const start = () => ({ first: list(first), second: second && list(second) });
  let lists = start(), pages = 0;
  /** The next page that holds something, or the end. */
  const next = async (from: ReturnType<typeof list>, signal: AbortSignal) => {
    const before = from.items.length;
    while (!from.done && from.items.length === before) {
      const page = await from.read(from.cursor, signal);
      signal.throwIfAborted();
      if (page.nextCursor !== null && page.nextCursor === from.cursor)
        throw new Error("non_advancing_list_cursor");
      from.items = [...from.items, ...page.items];
      from.cursor = page.nextCursor;
      from.done = page.nextCursor === null;
    }
  };
  return async (cursor: string | null, signal: AbortSignal): Promise<Shown<T> & { whole: true; later?: Promise<Shown<T>> }> => {
    if (cursor === null) lists = start();
    const { first, second } = lists, edge = () => time(first.items.at(-1));
    const shown = (reading = false): Shown<T> => ({
      // What the first list may still have an earlier place for waits.
      items: [...first.items, ...(second?.items.filter((item) => first.done || time(item) >= edge()) ?? [])]
        .sort((a, b) => time(b) - time(a) || 0),
      next_cursor: !first.done || (second && !second.done && !reading) ? `page-${++pages}` : null,
    });
    const had = first.items.length;
    await next(first, signal);
    if (!second || second.done) return { ...shown(), whole: true };
    const grew = first.items.length > had;
    const join = async () => {
      for (let read = 0; read < PAGES && !second.done; read++) {
        // Enough once it reaches as far back as the first list does.
        if (time(second.items.at(-1)) <= edge() && second.items.length && (grew || read)) break;
        await next(second, signal);
        if (edge() === -Infinity) break;
      }
      return shown();
    };
    // With nothing new to show, this answer is the second list's.
    if (!grew) return { ...(await join()), whole: true };
    return { ...shown(true), whole: true, later: join().catch(() => shown()) };
  };
}
