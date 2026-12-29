import { canonical } from "../packages/community/common.ts";
import { awaitingCatalog } from "../packages/community/confirmed-post.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import type { PublicResultStore } from "./public-result-store.ts";
import { songChangeKey } from "./song-changes.ts";

/** Everything the community's own database says about which songs are public.
 * A first publication writes no song row: a proof adds it later. So the songs
 * whose posting has ended as published are named too, from the same write that
 * tells their author, and so are those that only wait for the catalogue, marked as
 * open: the feed shows them, and other answers change once they are published.
 * Three reads in one request, none of them a scan of all posts. */
export async function localSongs(db: D1Database, communityId: string) {
  const session = db.withSession("first-primary"),
    [{ results: rows }, { results: published }, { results: open }] = await session.batch([
      session
        .prepare(
          `SELECT p.post_id,p.revision,p.quarantined,p.manifest_sha256,p.transaction_hash,p.block_hash,
        p.block_number,p.log_index,json_extract(p.manifest_json,'$.schema') AS schema,k.value AS change
       FROM public_post_revisions p LEFT JOIN karaoke_state k ON k.key=${songChangeKey("p.community_id", "p.post_id")}
       WHERE p.community_id=? ORDER BY p.post_id,p.revision`,
        )
        .bind(communityId),
      // Some posts also wait for the catalogue's acknowledgement.
      session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256 FROM publication_jobs j
           JOIN media_submissions s ON s.submission_id=j.submission_id
           LEFT JOIN publication_catalog_obligations o ON o.job_id=j.job_id AND o.state='complete'
             AND o.promotion_receipt_json IS NOT NULL AND json_extract(o.intent_json,'$.communityId')=?
           WHERE j.phase='published' ORDER BY s.post_id,o.reservation_id`,
        )
        .bind(communityId),
      session
        .prepare(
          `SELECT s.post_id,o.reservation_id,o.intent_sha256,1 AS open FROM publication_jobs j
           JOIN media_submissions s ON s.submission_id=j.submission_id
           JOIN publication_catalog_obligations o ON o.job_id=j.job_id
           WHERE ${awaitingCatalog("j", "o")} AND json_extract(o.intent_json,'$.communityId')=? ORDER BY s.post_id`,
        )
        .bind(communityId),
    ]);
  return JSON.stringify([rows, [...published, ...open]]);
}

/** Proves something against song rows that did not change meanwhile. The proof
 * itself brings the rows up to the chain, so a new song costs a second pass. */
export async function settledSongs<T>(
  db: D1Database,
  communityId: string,
  prove: () => Promise<T>,
) {
  for (let pass = 1; ; pass++) {
    const before = await localSongs(db, communityId),
      value = await prove(),
      songs = await localSongs(db, communityId),
      settled = songs === before;
    if (settled || pass === 2) return { value, songs, settled };
  }
}

/** Maximum distinct songs retained per community in invalidation tracking so
 * unbounded probes cannot grow process heap memory. */
const MAX_SONG_TRACKING = 1_024;

interface CommunityAuthorityState {
  /** Monotonic invalidation counter: increments whenever the community's
   * authority changes to a newer/different configuration or is retired/refused. */
  generation: number;
  /** Highest configurationRevision accepted so far (-1 before any observation). */
  revision: number;
  /** Canonical JSON of the currently active configuration, or undefined after retirement. */
  canonical: string | undefined;
  /** Store timestamp of the observation that established the current state. */
  observedAt: number;
  /** Generation and revision at the most recent retireCommunity refusal. */
  lastRefusalGen: number;
  lastRefusalRevision: number;
  /** Per-community monotonic song invalidation generations (bounded <= MAX_SONG_TRACKING). */
  readonly songs: Map<string, number>;
  /** Monotonic rollover floor: raised strictly above maxSongGen on overflow before
   * clearing `songs` and `refusedSongs`, so eviction can never revive stale checks. */
  songFloor: number;
  maxSongGen: number;
  /** Songs in this community whose most recent live chain verdict was a refusal. */
  readonly refusedSongs: Set<string>;
  /** Songs in this community that have been validly proved or seeded (bounded LRU). */
  readonly knownSongs: Set<string>;
  /** Active in-flight audio proofs per `postId` in this community. */
  readonly activeSongs: Map<string, number>;
  /** Active in-flight song feed proofs in this community. */
  activeFeeds: number;
}

const storeInvalidations = new WeakMap<PublicResultStore, Map<string, CommunityAuthorityState>>();

function communityAuthorityState(
  store: PublicResultStore,
  communityId: string,
): CommunityAuthorityState {
  let communities = storeInvalidations.get(store);
  if (!communities) {
    communities = new Map();
    storeInvalidations.set(store, communities);
  }
  let state = communities.get(communityId);
  if (!state) {
    state = {
      generation: 0,
      revision: -1,
      canonical: undefined,
      observedAt: -Infinity,
      lastRefusalGen: 0,
      lastRefusalRevision: -1,
      songs: new Map(),
      songFloor: 0,
      maxSongGen: 0,
      refusedSongs: new Set(),
      knownSongs: new Set(),
      activeSongs: new Map(),
      activeFeeds: 0,
    };
    communities.set(communityId, state);
  }
  return state;
}

/** Current authority generation for this community in the shared store. */
export function authorityGeneration(store: PublicResultStore, communityId: string): number {
  return communityAuthorityState(store, communityId).generation;
}

/** Whether a configuration and captured generation are still the store's active authority. */
export function authorityCurrent(
  store: PublicResultStore,
  config: CommunityConfig,
  generation: number,
): boolean {
  const state = communityAuthorityState(store, config.communityId);
  return state.generation === generation && state.canonical === canonical(config);
}

/** Records a verified community configuration without ever moving authority
 * backwards. Returns `{ accepted: false }` if a newer revision or a refusal
 * has already superseded this observation. */
export function observeConfiguration(
  store: PublicResultStore,
  config: CommunityConfig,
  since: number,
  expectedGeneration?: number,
): { readonly accepted: boolean; readonly generation: number } {
  const state = communityAuthorityState(store, config.communityId);
  const nextCanonical = canonical(config);
  const nextRevision = config.configurationRevision;

  // Never move authority backwards to a lower configurationRevision.
  if (nextRevision < state.revision) {
    return { accepted: false, generation: state.generation };
  }

  // Exact match with the currently active configuration.
  if (state.canonical === nextCanonical) {
    if (
      expectedGeneration !== undefined &&
      expectedGeneration < state.lastRefusalGen &&
      nextRevision <= state.lastRefusalRevision
    ) {
      return { accepted: false, generation: state.generation };
    }
    return { accepted: true, generation: state.generation };
  }

  // Strictly newer configurationRevision always advances authority (including
  // the first settled observation, so earlier provisional proofs are fenced).
  if (nextRevision > state.revision) {
    state.generation++;
    state.revision = nextRevision;
    state.canonical = nextCanonical;
    state.observedAt = since;
    store.retire((value) => {
      const other = (value as { config?: CommunityConfig }).config;
      return other?.communityId === config.communityId && canonical(other) !== nextCanonical;
    }, since);
    return { accepted: true, generation: state.generation };
  }

  // Same revision (nextRevision === state.revision) with a different or cleared canonical config.
  if (
    expectedGeneration !== undefined &&
    expectedGeneration < state.lastRefusalGen &&
    nextRevision <= state.lastRefusalRevision
  ) {
    return { accepted: false, generation: state.generation };
  }
  const now = store.now();
  if (state.observedAt <= now && since < state.observedAt) {
    return { accepted: false, generation: state.generation };
  }
  state.generation++;
  state.canonical = nextCanonical;
  state.observedAt = since;
  store.retire((value) => {
    const other = (value as { config?: CommunityConfig }).config;
    return other?.communityId === config.communityId && canonical(other) !== nextCanonical;
  }, since);
  return { accepted: true, generation: state.generation };
}

/** The chain has another configuration than the one that was just read, or has
 * refused the community's authority. Everything kept or in flight for this
 * community ends, even when no entry is currently stored. */
export function retireCommunity(store: PublicResultStore, communityId: string, since: number) {
  const state = communityAuthorityState(store, communityId);
  state.generation++;
  state.canonical = undefined;
  state.observedAt = since;
  state.lastRefusalGen = state.generation;
  state.lastRefusalRevision = state.revision;
  store.retire(
    (value) => (value as { config?: CommunityConfig }).config?.communityId === communityId,
    since,
  );
}

/** A changed configuration ends the reuse of everything proved under another.
 * Returns false if authority has already moved ahead of `config`. */
export function retireOtherConfigurations(
  store: PublicResultStore,
  config: CommunityConfig,
  since: number,
  expectedGeneration?: number,
): boolean {
  return observeConfiguration(store, config, since, expectedGeneration).accepted;
}

/** Snapshot of per-song generations captured before a multi-song feed proof. */
export interface SongGenerationSnapshot {
  readonly floor: number;
  readonly songs: ReadonlyMap<string, number>;
}

function lruAdd(set: Set<string>, key: string) {
  set.delete(key);
  set.add(key);
  while (set.size > MAX_SONG_TRACKING) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** Tracks an in-flight audio proof for one song so concurrent refusals fence it
 * without retaining entries for missing IDs after the check finishes. */
export function beginSongAudioProof(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): () => void {
  const state = communityAuthorityState(store, communityId);
  state.activeSongs.set(postId, (state.activeSongs.get(postId) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const count = (state.activeSongs.get(postId) ?? 0) - 1;
    if (count > 0) state.activeSongs.set(postId, count);
    else state.activeSongs.delete(postId);
  };
}

/** Tracks an in-flight song feed proof so concurrent refusals fence delayed prewarms. */
export function beginSongFeedProof(
  store: PublicResultStore,
  communityId: string,
): () => void {
  const state = communityAuthorityState(store, communityId);
  state.activeFeeds++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    state.activeFeeds = Math.max(0, state.activeFeeds - 1);
  };
}

/** Current per-song audio invalidation generation in this store. */
export function songAudioGeneration(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): number {
  const state = communityAuthorityState(store, communityId);
  const entry = state.songs.get(postId);
  return entry !== undefined && entry > state.songFloor ? entry : state.songFloor;
}

/** Snapshots per-song generations for a community before a multi-song feed proof. */
export function snapshotSongGenerations(
  store: PublicResultStore,
  communityId: string,
): SongGenerationSnapshot {
  const state = communityAuthorityState(store, communityId);
  return { floor: state.songFloor, songs: new Map(state.songs) };
}

/** Reads one song's generation from a pre-feed snapshot. */
export function songGenerationFromSnapshot(
  snapshot: SongGenerationSnapshot,
  postId: string,
): number {
  const entry = snapshot.songs.get(postId);
  return entry !== undefined && entry > snapshot.floor ? entry : snapshot.floor;
}

/** Whether no refusal, retirement, or overflow rollover has happened for this
 * song since `generation`. */
export function songAudioCurrent(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  generation: number,
): boolean {
  return songAudioGeneration(store, communityId, postId) === generation;
}

/** Whether this song's last live chain verdict was a refusal (before any rollover). */
export function songAudioRefused(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): boolean {
  return communityAuthorityState(store, communityId).refusedSongs.has(postId);
}

function advanceSongAudioGeneration(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  selfActive: boolean,
  force = false,
): CommunityAuthorityState | undefined {
  const state = communityAuthorityState(store, communityId);
  const audioKey = `songaudio:${communityId}:${postId}`;
  const activeOthers = (state.activeSongs.get(postId) ?? 0) > (selfActive ? 1 : 0);
  const tracked =
    force ||
    state.knownSongs.has(postId) ||
    state.songs.has(postId) ||
    store.peekOutage(audioKey) !== undefined ||
    activeOthers ||
    state.activeFeeds > 0;
  if (!tracked) return undefined;
  if (!state.songs.has(postId) && state.songs.size >= MAX_SONG_TRACKING) {
    state.songFloor = state.maxSongGen + 1;
    state.maxSongGen = state.songFloor;
    state.songs.clear();
    state.refusedSongs.clear();
  }
  const next = state.maxSongGen + 1;
  state.maxSongGen = next;
  state.songs.delete(postId);
  state.songs.set(postId, next);
  return state;
}

/** Generation-only invalidation for one song (revision update or transient
 * mismatch): drops the cached entry and fences concurrent work without marking
 * the song as confirmed-refused so racing warm reads fail with 503 rather than 404. */
export function invalidateSongAudio(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  selfActive = false,
) {
  const state = advanceSongAudioGeneration(store, communityId, postId, selfActive);
  if (!state) return;
  store.drop(`songaudio:${communityId}:${postId}`);
}

/** Invalidates kept and in-flight audio proofs for one song on a confirmed
 * refusal without retaining state for unknown missing IDs that have no kept
 * entry, prior valid proof, or other active reader. On capacity overflow,
 * advances the community rollover floor above all prior generations before
 * clearing the map so eviction can never revive stale work. */
export function retireSongAudio(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  since: number,
  selfActive = false,
) {
  const state = advanceSongAudioGeneration(store, communityId, postId, selfActive);
  if (!state) return;
  lruAdd(state.refusedSongs, postId);
  store.refuse(`songaudio:${communityId}:${postId}`, since);
}

/** Invalidates kept and in-flight proofs across the feed, song views, audio,
 * kept song facts, and dependent clips when the chain refuses one song, and
 * marks the feed refused so saved state is removed instead of preserving it. */
export function retireRefusedSong(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  since: number,
  options?: { readonly inLocal?: boolean; readonly selfActiveAudio?: boolean },
) {
  const state = communityAuthorityState(store, communityId);
  const songsKey = `songs:${communityId}`;
  let retiredFeed = false;
  let retiredClip = false;
  let retiredAny = false;
  store.retire((value) => {
    if (!value || typeof value !== "object") return false;
    const entry = value as {
      config?: CommunityConfig;
      posts?: readonly { readonly manifest?: { readonly postId?: string } }[];
      view?: { readonly manifest?: { readonly postId?: string } };
      record?: string | { readonly post?: { readonly postId?: string } };
      value?: unknown;
    };
    if (entry.config?.communityId !== communityId) return false;
    if (Array.isArray(entry.posts) && entry.posts.some((post) => post.manifest?.postId === postId)) {
      retiredFeed = true;
      retiredAny = true;
      return true;
    }
    if (entry.view?.manifest?.postId === postId) {
      retiredAny = true;
      return true;
    }
    if (typeof entry.record === "string" && entry.record.includes(`"postId":"${postId}"`)) {
      retiredClip = true;
      retiredAny = true;
      return true;
    }
    if (entry.record && typeof entry.record === "object" && entry.record.post?.postId === postId) {
      retiredAny = true;
      return true;
    }
    if (
      Array.isArray(entry.value) &&
      entry.value.some((item) => (item as { post?: { postId?: string } })?.post?.postId === postId)
    ) {
      retiredAny = true;
      return true;
    }
    return false;
  }, since);
  if (retiredClip) {
    store.retire((value) => {
      if (!value || typeof value !== "object") return false;
      const entry = value as { config?: CommunityConfig; whole?: unknown };
      return entry.config?.communityId === communityId && typeof entry.whole === "boolean";
    }, since);
  }
  const relevant =
    retiredFeed ||
    retiredAny ||
    options?.inLocal === true ||
    state.activeFeeds > 0 ||
    state.knownSongs.has(postId) ||
    state.songs.has(postId);
  if (relevant) {
    const advanced = advanceSongAudioGeneration(
      store,
      communityId,
      postId,
      options?.selfActiveAudio === true,
      true,
    );
    if (advanced) lruAdd(advanced.refusedSongs, postId);
    store.refuse(songsKey, since);
    store.refuse(`songview:${communityId}:${postId}`, since);
    store.refuse(`songaudio:${communityId}:${postId}`, since);
    store.refuse(`song:${communityId}:${postId}`, since);
    store.refuse(`songfacts:${communityId}:${postId}`, since);
    store.refuse(`songdance:${communityId}:${postId}`, since);
  }
}

/** Withdraws every kept song proof (feed, views, audio, song facts, and clips)
 * for a community and advances the song generation floor when a feed refusal
 * does not identify which individual song failed. */
export function retireCommunitySongs(
  store: PublicResultStore,
  communityId: string,
  since: number,
) {
  const state = communityAuthorityState(store, communityId);
  state.songFloor = state.maxSongGen + 1;
  state.maxSongGen = state.songFloor;
  state.songs.clear();
  state.refusedSongs.clear();
  store.retire((value) => {
    if (!value || typeof value !== "object") return false;
    const entry = value as {
      config?: CommunityConfig;
      posts?: unknown;
      view?: unknown;
      record?: unknown;
      whole?: unknown;
      value?: unknown;
    };
    if (entry.config?.communityId !== communityId) return false;
    return (
      Array.isArray(entry.posts) ||
      entry.view !== undefined ||
      entry.record !== undefined ||
      typeof entry.whole === "boolean" ||
      entry.value !== undefined
    );
  }, since);
  store.refuse(`songs:${communityId}`, since);
}

/** Marks a song as validly proved and clears any prior refusal marker. */
export function clearSongAudioRefusal(
  store: PublicResultStore,
  communityId: string,
  postId: string,
) {
  const state = communityAuthorityState(store, communityId);
  state.refusedSongs.delete(postId);
  lruAdd(state.knownSongs, postId);
}

/** Bounded internal size counters for testing that missing-ID probes do not leak
 * memory and overflow rollover keeps collections bounded. */
export function songAudioTrackingCounts(store: PublicResultStore, communityId?: string) {
  const communities = storeInvalidations.get(store);
  if (!communities) {
    return { songs: 0, refusedSongs: 0, knownSongs: 0, activeSongs: 0, activeFeeds: 0, songFloor: 0 };
  }
  if (communityId !== undefined) {
    const state = communities.get(communityId);
    return state
      ? {
          songs: state.songs.size,
          refusedSongs: state.refusedSongs.size,
          knownSongs: state.knownSongs.size,
          activeSongs: state.activeSongs.size,
          activeFeeds: state.activeFeeds,
          songFloor: state.songFloor,
        }
      : { songs: 0, refusedSongs: 0, knownSongs: 0, activeSongs: 0, activeFeeds: 0, songFloor: 0 };
  }
  let songs = 0,
    refusedSongs = 0,
    knownSongs = 0,
    activeSongs = 0,
    activeFeeds = 0,
    songFloor = 0;
  for (const state of communities.values()) {
    songs += state.songs.size;
    refusedSongs += state.refusedSongs.size;
    knownSongs += state.knownSongs.size;
    activeSongs += state.activeSongs.size;
    activeFeeds += state.activeFeeds;
    songFloor = Math.max(songFloor, state.songFloor);
  }
  return { songs, refusedSongs, knownSongs, activeSongs, activeFeeds, songFloor };
}
