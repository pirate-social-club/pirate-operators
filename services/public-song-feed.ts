import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { songArtworkUrl } from "../packages/community/song-artwork.ts";
import { publicSongViews, type PublicReadPorts } from "./community-public.ts";
import { chainUnreachable, reported, watched } from "./public-chain-watch.ts";
import { PublicResultStore, type PublicCheck } from "./public-result-store.ts";
import { retireOtherConfigurations, settledSongs, localSongs } from "./public-result-local.ts";

/** One per process, shared by its requests and its scheduler tick. */
export const createPublicResults = (
  now: () => number = Date.now,
  wait?: (ms: number) => Promise<void>,
) =>
  new PublicResultStore({
    now,
    unreachable: chainUnreachable,
    // Page sizes share their places: a caller chooses the size freely.
    places: { playback: 8, clips: 2 },
    ...(wait ? { wait } : {}),
  });

interface SongFeed {
  readonly config: CommunityConfig;
  readonly posts: Awaited<ReturnType<typeof publicSongViews>>;
  /** The song rows of the community's own database these posts came from. */
  readonly songs: string;
}

/** The songs of the public feed. What the chain proved may be reused; the
 * community's own rows and covers are read on every call, and any change to a
 * row ends the reuse at once. The answer is the same for every reader. */
export async function publicSongFeed(input: {
  store: PublicResultStore;
  db: D1Database;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads: PublicReadPorts;
  background: (refresh: Promise<unknown>) => void;
  /** The scheduler asks, and proves the songs again even if they are fresh. */
  renew?: boolean;
}) {
  const { store, db, communityId, reads } = input,
    key = `songs:${communityId}`;
  const held = store.peek<SongFeed>(key);
  const current = held !== undefined && held.songs === (await localSongs(db, communityId));
  if (held && !current) store.drop(key);
  const prove = async (check: PublicCheck): Promise<SongFeed> => {
    const config = await input.configuration();
    retireOtherConfigurations(store, config, check.startedAt);
    const { value: posts, songs, settled } = await settledSongs(db, communityId, () =>
      // Covers are the community's own data and are added on every call.
      watched(() => publicSongViews(db, config, { ...reads, artwork: undefined })),
    );
    if (!settled) check.incomplete();
    return { config, posts, songs };
  };
  const ask = () =>
    (input.renew ? store.renew(key, prove) : store.read(key, prove, input.background)).catch(
      (error: unknown) => {
        throw reported(error);
      },
    );
  let feed = await ask();
  // Without a kept answer this may be the one of a check that another request
  // began before a song was published. Then it is proved once more.
  if (!current && !input.renew && feed.songs !== (await localSongs(db, communityId))) {
    store.drop(key);
    feed = await ask();
  }
  // A feed without pictures is still a feed.
  const covers = feed.posts.length
    ? await reads.artwork?.posts().catch(() => undefined)
    : undefined;
  return {
    config: feed.config,
    posts: feed.posts.map((post) =>
      covers?.has(post.manifest.postId)
        ? { ...post, artworkUrl: songArtworkUrl(post.manifest.postId) }
        : post,
    ),
  };
}
