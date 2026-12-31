import type { CommunityFeed, CommunitySongPage } from "../api-contract.ts";

type Songs = CommunityFeed["posts"];
type Page = { ids: string[]; next: string | null };
const idOf = (song: Songs[number]) => song.manifest.postId;

/** Ranges supply positions and cursors. There is only one value per song,
 * including for a link that opened before its page was read. */
export function createOlderSongs(
  read: (after: string) => Promise<CommunitySongPage>,
) {
  let listed: string[] = [],
    order: string[] = [],
    end: string | undefined,
    pages: Page[] = [],
    reading: Promise<boolean> | undefined,
    refreshing: Promise<boolean> | undefined,
    turn = 0,
    generation = 0,
    discovery: { after: string; depth: number; turn: number } | undefined,
    pageIndex = 0,
    depth = 0;

  const rows = new Map<string, { at: number; song?: Songs[number] }>();
  // A position can change on every read. Keep the turn of each ID until
  // it is seen again or gets a direct attempt, including a failed one.
  const rotation = new Set<string>();
  const active = new Map<number, string | undefined>();
  let serial = 0;
  const stamp = () => ++serial;
  /** Order by request start. Keep an absence only while an older answer
   * could still arrive, even if the song never had a position. */
  async function observe<T>(work: (at: number) => Promise<T>, at = stamp(), id?: string): Promise<T> {
    active.set(at, id);
    try {
      return await work(at);
    } finally {
      active.delete(at);
      const oldest = active.keys().next().value ?? Infinity;
      for (const [id, row] of rows)
        if (!row.song && row.at <= oldest) rows.delete(id);
    }
  }
  function record(at: number, id: string, song?: Songs[number]) {
    if ((rows.get(id)?.at ?? 0) > at) return false;
    rows.set(id, { at, song });
    rotation.delete(id);
    if (song) rotation.add(id);
    return true;
  }
  const has = (id: string) => !!rows.get(id)?.song;
  const positions = () => new Set([...listed, ...pages.flatMap(page => page.ids)]);
  function replace(at: number, posts: Songs) {
    for (const song of posts) record(at, idOf(song), song);
    const placed = positions();
    // Only a cursorless head answers for every ID in a single read.
    // Even a terminal page can miss a revision above an earlier head.
    if (!end) {
      for (const [started, id] of active)
        if (id && started < at && !placed.has(id)) record(at, id);
      // Retire unconfirmed discoveries as well as visible cards.
      for (const id of rotation)
        if (!placed.has(id)) record(at, id);
    }
    // The current prefix comes first. Displaced cards keep their relative
    // order behind it until a page locates them or a lookup refuses them.
    order = [...placed, ...order.filter(id => has(id) && !placed.has(id))];
  }
  function retireReads() {
    generation++;
    discovery = undefined;
    reading = refreshing = undefined;
  }
  const cursor = (index: number) => index ? pages[index - 1]!.next : (end ?? null);
  const next = () => cursor(pages.length);
  async function readPage(index: number, scroll = false) {
    // Follow at most one disconnected cursor per head change. If the head
    // holds still, let the next scroll fill in the connected list instead.
    const trail = scroll && discovery?.turn !== turn ? discovery : undefined;
    const after = trail?.after ?? cursor(index);
    if (!after) return false;
    const asked = turn, started = generation;
    return observe(async at => {
      const { posts, next } = await read(after);
      if (started !== generation) return false;
      if (asked !== turn || after !== cursor(index)) {
        if (!scroll) return false;
        // A moving head breaks the chain, but the listener still asked
        // for this page. Keep only hints for the existing check rotation
        // and the next scroll. Never display these values or infer an end.
        for (const id of posts.map(idOf))
          if ((rows.get(id)?.at ?? 0) < at) rotation.add(id);
        const requested = (trail?.depth ?? index) + 1;
        depth = Math.max(depth, requested);
        if (!discovery || discovery.after === after)
          discovery = next ? { after: next, depth: requested, turn: asked } : undefined;
        return asked === turn;
      }
      if (next === null || after === discovery?.after || next === discovery?.after)
        discovery = undefined;
      // Keep only connected cursors. Remember how far the user scrolled
      // so later polls can rebuild the suffix one page at a time.
      if (pages[index]?.next !== next) pages.length = index;
      pages[index] = { ids: posts.map(idOf), next };
      depth = next === null ? pages.length : Math.max(depth, pages.length);
      replace(at, posts);
      return true;
    });
  }
  return {
    stamp, observe, record, has, next,
    // A terminal page still belongs to a partial head. Only a complete
    // head or a reset retires even the callbacks of already resolved pages.
    pageGeneration: () => end ? generation : undefined,
    missingAt(id: string, at: number) {
      const row = rows.get(id);
      return row?.at === at && !row.song;
    },
    unresolved: (id: string, at: number) => (rows.get(id)?.at ?? 0) < at,
    retained: (id: string) => has(id) && !listed.includes(id),
    clear() {
      retireReads();
      rows.clear();
      active.clear();
      rotation.clear();
      order = [];
      listed = [];
      pages = [];
      pageIndex = depth = 0;
      end = undefined;
    },
    list(at: number, feed: CommunityFeed) {
      const moved = end !== feed.older;
      if (moved) {
        const tail = next();
        if (!discovery && pages.length && tail)
          discovery = { after: tail, depth: pages.length, turn };
        turn++;
        pages = [];
        pageIndex = 0;
      }
      listed = feed.posts.map(idOf);
      end = feed.older;
      if (!end) {
        retireReads();
        depth = 0;
      }
      replace(at, feed.posts);
      return moved;
    },
    songs(): Songs {
      const ids = new Set(order), songs: Songs = [];
      for (const id of rows.keys()) ids.add(id);
      for (const id of ids) {
        const song = rows.get(id)?.song;
        if (song) songs.push(song);
      }
      return songs;
    },
    linkToCheck(detail?: string) {
      const placed = positions();
      for (const id of rotation) {
        if (placed.has(id) && (id !== detail || listed.includes(id))) continue;
        rotation.delete(id);
        rotation.add(id);
        return id;
      }
    },
    /** Never queue a poll behind another read. A failed page still takes
     * its turn, but we cannot skip a cursor that has never been read. */
    async refresh() {
      if (!depth || reading || refreshing) return false;
      if (pageIndex >= depth || pageIndex > pages.length) pageIndex = 0;
      const started = generation;
      refreshing = readPage(pageIndex++).catch(() => false).finally(() => {
        if (started === generation) refreshing = undefined;
      });
      return refreshing;
    },
    /** The next page. False when there is none, or it is no longer wanted. */
    load() {
      const started = generation;
      return reading ??= (async () => {
        if (refreshing) await refreshing;
        return started === generation && readPage(pages.length, true);
      })().finally(() => {
        if (started === generation) reading = undefined;
      });
    },
  };
}
