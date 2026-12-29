import { CommunityError, hashText, insist } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { songArtworkUrl } from "../packages/community/song-artwork.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import { keepSongs } from "./kept-song-proof.ts";
import { keepAudioSongs, observeProvedReceipts } from "./public-song-audio.ts";
import { newestSongsEnd, publicSongViewsAt, type publicSongViews, type PublicReadPorts } from "./community-public.ts";
import { authorityRefused, chainUnreachable, reported, watched } from "./public-chain-watch.ts";
import {
  OPENED_AGE_MS,
  PUBLIC_RESULT_COLD_WAIT_MS,
  PublicResultStore,
  type PublicCheck,
} from "./public-result-store.ts";
import {
  allSongsRefused,
  authorityCurrent,
  authorityGeneration,
  beginSongFeedProof,
  clearCommunitySongsRefusal,
  clearSongAudioRefusal,
  isSongRefused,
  localSongs,
  observeConfiguration,
  recordCommunitySongsRefusal,
  recordSongRefusal,
  retireCommunity,
  settledSongs,
  snapshotSongGenerations,
  songAudioCurrent,
  songGenerationFromSnapshot,
  songRefusalSeq,
} from "./public-result-local.ts";

/** One per process, shared by its requests and its scheduler tick. */
export const createPublicResults = (
  now: () => number = Date.now,
  wait?: (ms: number) => Promise<void>,
) =>
  new PublicResultStore({
    now,
    // Only a real refusal drops kept answers; outages keep them up to 24 h.
    unreachable: chainUnreachable,
    coldWaitMs: PUBLIC_RESULT_COLD_WAIT_MS,
    // Page sizes share their places: a caller chooses the size freely.
    places: { playback: 8, clips: 2, authorclips: 2, song: 8, songaudio: 8, songview: 8, songfacts: 8, songdance: 8 },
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
export async function publicOpening(
  input: ConfigurationInput,
): Promise<Pick<KeptConfiguration, "config" | "shareOrigin"> & { readonly stale?: true }> {
  const key = configurationKey(input.communityId),
    prove = (check: PublicCheck) => openingConfiguration(input, check);
  let stale = false;
  const result = await (input.renew
    ? input.store.renew(key, prove)
    : input.store.read(key, prove, input.background, {
        outage: true,
        onStale: () => { stale = true; },
      })
  ).catch((error: unknown) => {
    throw reported(error);
  });
  return stale ? { ...result, stale: true } : result;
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
const songViewKey = (communityId: string, postId: string) => `songview:${communityId}:${postId}`;

interface LocalSongRow {
  readonly post_id: string;
  readonly revision: number;
  readonly quarantined: number;
  readonly change?: string | null;
}

const refusalReason = (error: unknown) =>
  error instanceof CommunityError ? error.code : error instanceof Error ? error.name : "song_refused";

/** Per-song row hash from `localSongs`, plus whether the song is currently
 * active (not withdrawn, not quarantined, and still present in the database). */
function localSongState(songs: string) {
  const parts = JSON.parse(songs) as [LocalSongRow[], { post_id: string }[]];
  const latest = new Map<string, LocalSongRow>();
  for (const row of parts[0])
    if (row.revision >= (latest.get(row.post_id)?.revision ?? 0)) latest.set(row.post_id, row);
  const hash = (postId: string) =>
    hashText(JSON.stringify(parts.map((rows) => rows.filter((row) => row.post_id === postId))));
  const active = (postId: string) => {
    const row = latest.get(postId);
    if (!row || row.quarantined !== 0) return false;
    if (row.change) {
      try {
        if ((JSON.parse(row.change) as { withdrawnAt?: number }).withdrawnAt) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  const activeIds = () => [...latest.keys()].filter(active).slice(0, 100);
  return { hash, active, activeIds };
}

interface KeptSongView {
  readonly config: CommunityConfig;
  readonly view: Awaited<ReturnType<typeof publicSongViews>>[number];
  readonly rowHash: string;
  readonly opened?: true;
}

/** What the feed has proved and may still serve. `refused` when the last word
 * on it was a refusal, and undefined when it has only run out. */
export function heldSongs(store: PublicResultStore, communityId: string) {
  const keys = [configurationKey(communityId), songsKey(communityId)] as const;
  if (keys.some((key) => store.refused(key)) || allSongsRefused(store, communityId))
    return "refused" as const;
  const opening = store.peek<KeptConfiguration>(keys[0]),
    feed = store.peek<SongFeed>(keys[1]);
  if (feed && feed.posts.length > 0 && feed.posts.every((p) => isSongRefused(store, communityId, p.manifest.postId)))
    return "refused" as const;
  return opening && feed ? { opening, feed } : undefined;
}

/** Fills the configuration and the songs from a saved state, as of `at`. */
export function openSongs(
  store: PublicResultStore,
  opening: Omit<KeptConfiguration, "opened">,
  feed: Omit<SongFeed, "opened" | "config"> | undefined,
  at: number,
  provedAt?: number,
  outageOpened = false,
) {
  if (outageOpened && (!Number.isSafeInteger(provedAt) || provedAt! <= 0)) return;
  const { config } = opening,
    verifiedAt = outageOpened ? provedAt! : at - OPENED_AGE_MS;
  store.putOpened(
    configurationKey(config.communityId),
    { ...opening, opened: true },
    verifiedAt,
    provedAt,
    outageOpened,
  );
  if (feed) {
    store.putOpened(
      songsKey(config.communityId),
      { ...feed, config, opened: true },
      verifiedAt,
      provedAt,
      outageOpened,
    );
    const state = localSongState(feed.songs);
    for (const view of feed.posts) {
      store.putOpened(
        songViewKey(config.communityId, view.manifest.postId),
        { config, view, rowHash: state.hash(view.manifest.postId), opened: true } satisfies KeptSongView,
        verifiedAt,
        provedAt,
        outageOpened,
      );
    }
  }
}

/** The songs of the public feed. What the chain proved may be reused; the
 * community's own rows and covers are read on every call, and any change to a
 * row ends the reuse at once. The answer is the same for every reader. */
export async function publicSongFeed(
  input: ConfigurationInput & { db: D1Database; reads: PublicReadPorts },
) {
  const { store, db, communityId, reads } = input,
    key = songsKey(communityId);
  const heldEntry = store.peekOutage<SongFeed>(key),
    held = heldEntry?.value;
  // Beside the song rows. Without a kept answer the check may bring a new song,
  // so they are read after it.
  const early = held && reads.artwork?.posts().catch(() => undefined);
  const local = held !== undefined ? await localSongs(db, communityId) : undefined;
  const current = held !== undefined && held.songs === local;
  const allHeldRefused =
    held !== undefined &&
    held.posts.length > 0 &&
    held.posts.every((post) => isSongRefused(store, communityId, post.manifest.postId));
  if (allHeldRefused || (held && !current && !store.isOutage())) store.drop(key);
  let stale = false;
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
      const startedSeq = songRefusalSeq(store, communityId);
      const { reads: observedReads, receipts, sawPerSongRead } = observeProvedReceipts(attempt.reads);
      let settledFeed: Awaited<
        ReturnType<
          typeof settledSongs<
            Awaited<ReturnType<typeof publicSongViewsAt>> & { readonly older: string | null }
          >
        >
      >;
      try {
        settledFeed = await settledSongs(db, communityId, async () => ({
          // Covers are the community's own data and are added on every call.
          ...(await watched(() => publicSongViewsAt(db, config, { ...observedReads, artwork: undefined }, true, "posted"))),
          older: await newestSongsEnd(db, communityId),
        }));
      } catch (error) {
        if (
          accepted &&
          authorityCurrent(store, config, authGen) &&
          (!store.unreachable(error) || sawPerSongRead())
        ) {
          const activeIds = localSongState(await localSongs(db, communityId)).activeIds();
          const verdicts = await Promise.allSettled(
            activeIds.map((postId) =>
              watched(() =>
                publicSongViewsAt(db, config, { ...attempt.reads, artwork: undefined }, false, "posted", postId),
              ),
            ),
          );
          const refusedIds: { readonly postId: string; readonly reason: string }[] = [];
          const provedIds: string[] = [];
          let firstUnreachable: unknown;
          for (let i = 0; i < activeIds.length; i++) {
            const postId = activeIds[i]!;
            const verdict = verdicts[i]!;
            if (verdict.status === "fulfilled") {
              if (verdict.value.views.length === 1) provedIds.push(postId);
              else refusedIds.push({ postId, reason: "public_song_not_found" });
            } else if (!store.unreachable(verdict.reason)) {
              refusedIds.push({ postId, reason: refusalReason(verdict.reason) });
            } else if (firstUnreachable === undefined) {
              firstUnreachable = verdict.reason;
            }
          }
          // Every actual refusal takes priority over silence.
          for (const { postId, reason } of refusedIds) {
            await recordSongRefusal(store, communityId, postId, check.startedAt, reason, {
              force: true,
            });
          }
          for (const postId of provedIds) {
            clearSongAudioRefusal(store, communityId, postId, startedSeq);
          }
          if (refusedIds.length > 0) {
            const prev = store.peekOutage<SongFeed>(key) ?? heldEntry;
            const remaining = prev?.value.posts.filter(
              (post) => !isSongRefused(store, communityId, post.manifest.postId),
            );
            if (prev && remaining && remaining.length > 0) {
              // Serve the previously proved feed without the refused song(s)
              // and without renewing its verifiedAt age.
              check.incomplete();
              if (prev.stale) stale = true;
              return prev.value;
            }
            throw error;
          }
          if (!store.unreachable(error)) {
            await recordCommunitySongsRefusal(store, communityId, check.startedAt, refusalReason(error));
            throw error;
          }
          throw firstUnreachable ?? error;
        }
        throw error;
      }
      const { value, songs, settled } = settledFeed;
      const currentAuthority = () => accepted && authorityCurrent(store, config, authGen);
      const songsCurrent = () =>
        value.views.every(
          (view) =>
            songAudioCurrent(
              store,
              communityId,
              view.manifest.postId,
              songGenerationFromSnapshot(beforeSongGens, view.manifest.postId),
            ) && !isSongRefused(store, communityId, view.manifest.postId, startedSeq),
        );
      const currentProof = () => currentAuthority() && songsCurrent();
      check.guard?.(currentProof);
      if (settled && currentProof()) {
        clearCommunitySongsRefusal(store, communityId, startedSeq);
        for (const view of value.views) {
          clearSongAudioRefusal(store, communityId, view.manifest.postId, startedSeq);
        }
        keepSongs(store, config, songs, value.published, check.startedAt);
        const state = localSongState(songs);
        for (const view of value.views) {
          store.put(
            songViewKey(communityId, view.manifest.postId),
            { config, view, rowHash: state.hash(view.manifest.postId) } satisfies KeptSongView,
            check.startedAt,
          );
        }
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
    (input.renew
      ? store.renew(key, prove, async (feed) => feed.songs === (await localSongs(db, communityId)))
      : store.read(key, prove, input.background, {
          outage: true,
          onStale: () => { stale = true; },
        })
    ).catch((error: unknown) => {
      throw reported(error);
    });
  let feed = await ask();
  let latestLocal = local;
  // Without a kept answer this may be the one of a check that another request
  // began before a song was published. Then it is proved once more when live.
  if (!current && !input.renew) {
    latestLocal = await localSongs(db, communityId);
    if (feed.songs !== latestLocal && !store.isOutage()) {
      store.drop(key);
      feed = await ask();
      latestLocal = await localSongs(db, communityId);
    }
  }
  // During an outage, if the local database changed (withdrawal, quarantine,
  // edit), filter out any song whose local rows no longer match or are inactive.
  let posts = feed.posts;
  if (latestLocal !== undefined && feed.songs !== latestLocal) {
    const keptState = localSongState(feed.songs),
      nowState = localSongState(latestLocal);
    posts = posts.filter((post) => {
      const id = post.manifest.postId;
      return nowState.active(id) && keptState.hash(id) === nowState.hash(id);
    });
  }
  // Single serve filter: never serve a song on the community's refused-song record.
  const beforeRefusalFilter = posts.length;
  posts = posts.filter((post) => !isSongRefused(store, communityId, post.manifest.postId));
  if (stale && beforeRefusalFilter > 0 && posts.length === 0) {
    store.drop(key);
    throw new CommunityError("community_authority_unavailable", 503);
  }
  // A feed without pictures is still a feed.
  const covers = posts.length
    ? await ((current && early) || reads.artwork?.posts().catch(() => undefined))
    : undefined;
  return {
    config: feed.config,
    older: feed.older === undefined ? await newestSongsEnd(db, communityId) : feed.older,
    posts: posts.map((post) =>
      covers?.has(post.manifest.postId)
        ? { ...post, artworkUrl: songArtworkUrl(post.manifest.postId) }
        : post,
    ),
    ...(stale ? { stale: true as const } : {}),
  };
}

/** One public song view for a song page (`GET /api/public/posts/:postId`),
 * reusing the feed's or its own kept proof up to 24 h while the chain is
 * unreachable, and enforcing local withdrawals/quarantine on every call. */
export async function publicSongPage(
  input: ConfigurationInput & { db: D1Database; reads: PublicReadPorts },
  postId: string,
) {
  const { store, db, communityId, reads } = input,
    key = songViewKey(communityId, postId);
  const local = await localSongs(db, communityId),
    state = localSongState(local);
  const heldEntry = store.peekOutage<KeptSongView>(key),
    held = heldEntry?.value;
  if (
    isSongRefused(store, communityId, postId) ||
    (held && (!state.active(postId) || held.rowHash !== state.hash(postId)))
  ) {
    store.drop(key);
    if (!state.active(postId)) throw new CommunityError("public_song_not_found", 404);
  }
  let stale = false;
  const prove = async (check: PublicCheck): Promise<KeptSongView> => {
    const startedSeq = songRefusalSeq(store, communityId);
    const attempt = input.attempt
      ? input.attempt()
      : { configuration: input.configuration, reads: input.reads };
    const { config, authorityGeneration: authGen, accepted } = await openingConfiguration(
      { ...input, configuration: attempt.configuration, reads: attempt.reads },
      check,
    );
    try {
      const { value, songs, settled } = await settledSongs(db, communityId, () =>
        watched(() => publicSongViewsAt(db, config, { ...attempt.reads, artwork: undefined }, false, "posted", postId)),
      );
      insist(value.views.length === 1, "public_song_not_found", 404);
      const currentProof = () =>
        accepted &&
        authorityCurrent(store, config, authGen) &&
        !isSongRefused(store, communityId, postId, startedSeq);
      check.guard?.(currentProof);
      if (settled && currentProof()) {
        clearSongAudioRefusal(store, communityId, postId, startedSeq);
      } else {
        check.incomplete();
      }
      return { config, view: value.views[0]!, rowHash: localSongState(songs).hash(postId) };
    } catch (error) {
      if (!store.unreachable(error) && accepted && authorityCurrent(store, config, authGen)) {
        await recordSongRefusal(store, communityId, postId, check.startedAt, refusalReason(error), {
          force: state.active(postId) || held !== undefined,
        });
      }
      throw error;
    }
  };
  const found = await store
    .read<KeptSongView>(key, prove, input.background, {
      outage: true,
      onStale: () => { stale = true; },
    })
    .catch((error: unknown) => {
      throw reported(error);
    });
  if (isSongRefused(store, communityId, postId)) {
    store.drop(key);
    throw new CommunityError("community_authority_unavailable", 503);
  }
  const afterState = localSongState(await localSongs(db, communityId));
  if (!afterState.active(postId) || found.rowHash !== afterState.hash(postId)) {
    store.drop(key);
    throw new CommunityError("public_song_not_found", 404);
  }
  const covers = await reads.artwork?.posts().catch(() => undefined);
  const view = covers?.has(postId)
    ? { ...found.view, artworkUrl: songArtworkUrl(postId) }
    : found.view;
  return { config: found.config, view, ...(stale ? { stale: true as const } : {}) };
}
