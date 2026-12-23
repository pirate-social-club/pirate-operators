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

interface KeptConfiguration {
  readonly config: CommunityConfig;
}
interface ConfigurationInput {
  store: PublicResultStore;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  background: (refresh: Promise<unknown>) => void;
  /** The scheduler asks, and proves the answer again even if it is fresh. */
  renew?: boolean;
}
const configurationKey = (communityId: string) => `configuration:${communityId}`;

/** Reads the configuration a check opens with, and keeps it for the answers
 * that need nothing else from the chain. A refusal ends that one as well. */
async function openingConfiguration(input: ConfigurationInput, check: PublicCheck) {
  const { store } = input,
    key = configurationKey(input.communityId);
  try {
    const config = await input.configuration();
    retireOtherConfigurations(store, config, check.startedAt);
    store.put(key, { config } satisfies KeptConfiguration, check.startedAt);
    return config;
  } catch (error) {
    if (!store.unreachable(error)) store.refuse(key, check.startedAt);
    throw error;
  }
}

/** The configuration for a public answer that shows nothing else from the
 * chain. Every check of the songs renews it on the way. */
export async function publicConfiguration(input: ConfigurationInput): Promise<CommunityConfig> {
  const key = configurationKey(input.communityId),
    prove = async (check: PublicCheck): Promise<KeptConfiguration> => ({
      config: await openingConfiguration(input, check),
    });
  const { config } = await (input.renew
    ? input.store.renew(key, prove)
    : input.store.read(key, prove, input.background)
  ).catch((error: unknown) => {
    throw reported(error);
  });
  return config;
}

interface SongFeed {
  readonly config: CommunityConfig;
  readonly posts: Awaited<ReturnType<typeof publicSongViews>>;
  /** The song rows of the community's own database these posts came from. */
  readonly songs: string;
}

/** The songs of the public feed. What the chain proved may be reused; the
 * community's own rows and covers are read on every call, and any change to a
 * row ends the reuse at once. The answer is the same for every reader. */
export async function publicSongFeed(
  input: ConfigurationInput & { db: D1Database; reads: PublicReadPorts },
) {
  const { store, db, communityId, reads } = input,
    key = `songs:${communityId}`;
  const held = store.peek<SongFeed>(key);
  const current = held !== undefined && held.songs === (await localSongs(db, communityId));
  if (held && !current) store.drop(key);
  const prove = async (check: PublicCheck): Promise<SongFeed> => {
    const config = await openingConfiguration(input, check);
    const { value: posts, songs, settled } = await settledSongs(db, communityId, () =>
      // Covers are the community's own data and are added on every call.
      watched(() => publicSongViews(db, config, { ...reads, artwork: undefined })),
    );
    if (!settled) check.incomplete();
    return { config, posts, songs };
  };
  const ask = () =>
    (input.renew ? store.renew(key, prove, async (feed) => feed.songs === (await localSongs(db, communityId))) : store.read(key, prove, input.background)).catch(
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
