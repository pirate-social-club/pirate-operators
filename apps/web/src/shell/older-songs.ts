import type { CommunityFeed, CommunitySongPage } from "../api-contract.ts";

type Songs = CommunityFeed["posts"];
const idOf = (song: Songs[number]) => song.manifest.postId;

/** The songs behind the ones that the feed lists, as far as somebody asked for
 * them. The feed is read again all the time, and each new song pushes its last
 * one out, so what stands behind it is joined to its new end. */
export function createOlderSongs(
  read: (after: string) => Promise<CommunitySongPage>,
) {
  let listed: Songs = [],
    /** Songs that a link opened. They stand last until their page is there. */
    linked: Songs = [],
    listedMore = false,
    behind: { after: string; songs: Songs; next: string | null } | undefined,
    reading: Promise<boolean> | undefined,
    turn = 0;
  const end = () => listed.at(-1) && idOf(listed.at(-1)!);
  async function ask(after: string) {
    const asked = turn,
      page = await read(after);
    return asked === turn ? page : undefined;
  }
  const alone = (work: () => Promise<boolean>) =>
    (reading ??= work().finally(() => (reading = undefined)));
  return {
    clear() {
      turn++;
      listed = linked = [];
      behind = undefined;
      listedMore = false;
    },
    list(feed: CommunityFeed) {
      listed = feed.posts;
      listedMore = feed.older === true;
    },
    link(song: Songs[number]) {
      linked = [...linked.filter((other) => idOf(other) !== idOf(song)), song];
    },
    more: () => (behind ? behind.next !== null : listedMore),
    songs(): Songs {
      const seen = new Set<string>();
      return [...listed, ...(behind?.songs ?? []), ...linked].filter(
        (song) => !seen.has(idOf(song)) && seen.add(idOf(song)),
      );
    },
    /** Whether the end of the feed has moved away from what stands behind it. */
    parted: () => behind !== undefined && end() !== undefined && end() !== behind.after,
    /** Reads the songs between the two. Without any in common, the old ones go. */
    join: () =>
      alone(async () => {
        const after = end();
        if (!behind || !after || after === behind.after) return false;
        const page = await ask(after);
        if (!page) return false;
        const ids = new Set(page.posts.map(idOf)),
          met = behind.songs.some((song) => ids.has(idOf(song))),
          rest = met ? behind.songs.filter((song) => !ids.has(idOf(song))) : [];
        behind = {
          after,
          songs: [...page.posts, ...rest],
          next: rest.length ? behind.next : page.next,
        };
        return true;
      }),
    /** The next page. False when there is none, or it is no longer wanted. */
    load: () =>
      alone(async () => {
        const after = behind ? behind.next : listedMore ? end() : undefined;
        if (!after) return false;
        const page = await ask(after);
        if (!page) return false;
        behind = {
          after: behind?.after ?? after,
          songs: [...(behind?.songs ?? []), ...page.posts],
          next: page.next,
        };
        return true;
      }),
  };
}
