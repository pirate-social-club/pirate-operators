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
    end: string | undefined,
    /** Changed or withdrawn here. Its place stays free until it is read again. */
    dropped = new Set<string>(),
    behind: { after: string; songs: Songs; next: string | null } | undefined,
    reading: Promise<boolean> | undefined,
    turn = 0;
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
      dropped = new Set();
      behind = undefined;
      end = undefined;
    },
    list(feed: CommunityFeed) {
      listed = feed.posts;
      end = feed.older;
    },
    link(song: Songs[number]) {
      const same = (other: Songs[number]) => idOf(other) === idOf(song);
      dropped.delete(idOf(song));
      if (behind?.songs.some(same))
        behind = { ...behind, songs: behind.songs.map((other) => (same(other) ? song : other)) };
      else linked = [...linked.filter((other) => !same(other)), song];
    },
    /** True when the song stands behind the feed, which cannot tell its news. */
    drop(postId: string) {
      const stood = [...(behind?.songs ?? []), ...linked].some((song) => idOf(song) === postId);
      if (stood) dropped.add(postId);
      return stood;
    },
    /** Where the next page starts, if there is one. */
    next: () => (behind ? behind.next : (end ?? null)),
    songs(): Songs {
      const seen = new Set<string>();
      return [
        ...listed,
        ...[...(behind?.songs ?? []), ...linked].filter((song) => !dropped.has(idOf(song))),
      ].filter((song) => !seen.has(idOf(song)) && seen.add(idOf(song)),
      );
    },
    /** Whether the end of the feed has moved away from what stands behind it. */
    parted: () => behind !== undefined && end !== undefined && end !== behind.after,
    /** Reads the songs between the two. Without any in common, the old ones go. */
    join: () =>
      alone(async () => {
        const after = end;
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
        const after = behind ? behind.next : end;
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
