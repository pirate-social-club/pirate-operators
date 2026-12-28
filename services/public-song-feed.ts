import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { songArtworkUrl } from "../packages/community/song-artwork.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import { keepSongs } from "./kept-song-proof.ts";
import { keepAudioSongs, observeProvedReceipts } from "./public-song-audio.ts";
import { newestSongsEnd, publicSongViewsAt, type publicSongViews, type PublicReadPorts } from "./community-public.ts";
import { authorityRefused, chainUnreachable, reported, watched } from "./public-chain-watch.ts";
import { OPENED_AGE_MS, PublicResultStore, type PublicCheck } from "./public-result-store.ts";
import {
  authorityCurrent,
  authorityGeneration,
  beginSongFeedProof,
  localSongs,
  observeConfiguration,
  retireCommunity,
  settledSongs,
  snapshotSongGenerations,
} from "./public-result-local.ts";

/** One per process, shared by its requests and its scheduler tick. */
export const createPublicResults = (
  now: () => number = Date.now,
  wait?: (ms: number) => Promise<void>,
) =>
  new PublicResultStore({
    now,
    // Only a real refusal drops kept answers; outages and a stalled chain keep them for 90 s.
    unreachable: chainUnreachable,
    // Page sizes share their places: a caller chooses the size freely.
    places: { playback: 8, clips: 2, authorclips: 2, song: 8, songaudio: 8, songfacts: 8, songdance: 8 },
    ...(wait ? { wait } : {}),
  });

interface KeptConfiguration {
  readonly config: CommunityConfig;
  /** The Directory block it was read at. */
  readonly block?: VideoHead;
  /** As in PublicReadPorts. Not in a saved state. */
  readonly shareOrigin?: string;
  /** From a saved state the chain says is unchanged, not from a check here. */
  readonly opened?: true;
}
interface ConfigurationInput {
  store: PublicResultStore;
  communityId: string;
  configuration: () => Promise<CommunityConfig>;
  reads?: Pick<PublicReadPorts, "configurationBlock" | "configurationProvisional" | "shareOrigin">;
  /** Builds a fresh unmemoized configuration+reads snapshot for each proof
   * attempt so retries never re-stamp a memoized Directory history. */
  attempt?: () => {
    readonly configuration: () => Promise<CommunityConfig>;
    readonly reads: PublicReadPorts;
  };
  background: (refresh: Promise<unknown>) => void;
  /** The scheduler asks, and proves the answer again even if it is fresh. */
  renew?: boolean;
}
const configurationKey = (communityId: string) => `configuration:${communityId}`;

/** Reads the configuration a check opens with, and keeps it for the answers
 * that need nothing else from the chain. A refusal ends that one as well. */
async function openingConfiguration(input: ConfigurationInput, check: PublicCheck) {
  const { store } = input,
    key = configurationKey(input.communityId),
    beforeGen = authorityGeneration(store, input.communityId);
  try {
    const config = await input.configuration(),
      provisional = (await input.reads?.configurationProvisional?.()) === true,
      block = await input.reads?.configurationBlock?.(),
      shareOrigin = await input.reads?.shareOrigin?.().catch(() => undefined),
      kept: KeptConfiguration = { config, block, ...(shareOrigin && { shareOrigin }) };
    if (provisional) {
      check.incomplete();
      return { ...kept, authorityGeneration: beforeGen, accepted: false };
    }
    const observed = observeConfiguration(store, config, check.startedAt, beforeGen);
    if (observed.accepted) {
      store.put(key, kept, check.startedAt);
    } else {
      check.incomplete();
    }
    return { ...kept, authorityGeneration: observed.generation, accepted: observed.accepted };
  } catch (error) {
    if (!store.unreachable(error)) {
      store.refuse(key, check.startedAt);
      if (authorityRefused(error)) {
        retireCommunity(store, input.communityId, check.startedAt);
      }
    }
    throw error;
  }
}

/** The configuration for a public answer that shows nothing else from the
 * chain. Every check of the songs renews it on the way. */
export async function publicOpening(input: ConfigurationInput): Promise<Pick<KeptConfiguration, "config" | "shareOrigin">> {
  const key = configurationKey(input.communityId),
    prove = (check: PublicCheck) => openingConfiguration(input, check);
  return await (input.renew
    ? input.store.renew(key, prove)
    : input.store.read(key, prove, input.background)
  ).catch((error: unknown) => {
    throw reported(error);
  });
}
export const publicConfiguration = async (input: ConfigurationInput) => (await publicOpening(input)).config;

interface SongFeed {
  readonly config: CommunityConfig;
  readonly posts: Awaited<ReturnType<typeof publicSongViews>>;
  /** Where the next page starts, or null. Not in a saved state. It is kept with
   * the posts because the same song rows decide it. */
  readonly older?: string | null;
  /** The song rows of the community's own database these posts came from. */
  readonly songs: string;
  /** The block they were proved at. */
  readonly block?: VideoHead;
  /** As for the configuration. */
  readonly opened?: true;
}
const songsKey = (communityId: string) => `songs:${communityId}`;

/** What the feed has proved and may still serve. `refused` when the last word
 * on it was a refusal, and undefined when it has only run out. */
export function heldSongs(store: PublicResultStore, communityId: string) {
  const keys = [configurationKey(communityId), songsKey(communityId)] as const;
  if (keys.some((key) => store.refused(key))) return "refused" as const;
  const opening = store.peek<KeptConfiguration>(keys[0]),
    feed = store.peek<SongFeed>(keys[1]);
  return opening && feed ? { opening, feed } : undefined;
}

/** Fills the configuration and the songs from a saved state, as of `at`. */
export function openSongs(
  store: PublicResultStore,
  opening: Omit<KeptConfiguration, "opened">,
  feed: Omit<SongFeed, "opened" | "config"> | undefined,
  at: number,
  provedAt?: number,
) {
  const { config } = opening,
    verifiedAt = at - OPENED_AGE_MS;
  store.putOpened(configurationKey(config.communityId), { ...opening, opened: true }, verifiedAt, provedAt);
  if (feed) store.putOpened(songsKey(config.communityId), { ...feed, config, opened: true }, verifiedAt, provedAt);
}

/** The songs of the public feed. What the chain proved may be reused; the
 * community's own rows and covers are read on every call, and any change to a
 * row ends the reuse at once. The answer is the same for every reader. */
export async function publicSongFeed(
  input: ConfigurationInput & { db: D1Database; reads: PublicReadPorts },
) {
  const { store, db, communityId, reads } = input,
    key = songsKey(communityId);
  const held = store.peek<SongFeed>(key);
  // Beside the song rows. Without a kept answer the check may bring a new song,
  // so they are read after it.
  const early = held && reads.artwork?.posts().catch(() => undefined);
  const current = held !== undefined && held.songs === (await localSongs(db, communityId));
  if (held && !current) store.drop(key);
  const prove = async (check: PublicCheck): Promise<SongFeed> => {
    const endFeed = beginSongFeedProof(store, communityId);
    try {
      const attempt = input.attempt
        ? input.attempt()
        : { configuration: input.configuration, reads: input.reads };
      const { config, authorityGeneration: authGen, accepted } = await openingConfiguration(
        { ...input, configuration: attempt.configuration, reads: attempt.reads },
        check,
      );
      const beforeSongGens = snapshotSongGenerations(store, communityId);
      const { reads: observedReads, receipts } = observeProvedReceipts(attempt.reads);
      const { value, songs, settled } = await settledSongs(db, communityId, async () => ({
        // Covers are the community's own data and are added on every call.
        ...(await watched(() => publicSongViewsAt(db, config, { ...observedReads, artwork: undefined }, true, "posted"))),
        older: await newestSongsEnd(db, communityId),
      }));
      const currentAuthority = () => accepted && authorityCurrent(store, config, authGen);
      check.guard?.(currentAuthority);
      if (settled && currentAuthority()) {
        keepSongs(store, config, songs, value.published, check.startedAt);
        await keepAudioSongs(
          store,
          db,
          config,
          value.published,
          check.startedAt,
          authGen,
          receipts,
          beforeSongGens,
        );
      } else check.incomplete();
      return { config, posts: value.views, older: value.older, songs, block: value.block };
    } finally {
      endFeed();
    }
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
    ? await ((current && early) || reads.artwork?.posts().catch(() => undefined))
    : undefined;
  return {
    config: feed.config,
    older: feed.older === undefined ? await newestSongsEnd(db, communityId) : feed.older,
    posts: feed.posts.map((post) =>
      covers?.has(post.manifest.postId)
        ? { ...post, artworkUrl: songArtworkUrl(post.manifest.postId) }
        : post,
    ),
  };
}
