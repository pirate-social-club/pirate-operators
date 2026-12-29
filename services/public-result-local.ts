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
export const MAX_SONG_TRACKING = 1_024;

export interface PersistedSongRefusal {
  readonly postId: string;
  readonly at: number;
  readonly reason: string;
}

interface SongRefusal {
  readonly at: number;
  readonly seq: number;
  readonly reason: string;
}

type RefusalPersister = (
  songs: readonly PersistedSongRefusal[],
  allAt: number | undefined,
) => Promise<void>;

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
   * clearing `songs`, so eviction can never revive stale checks. */
  songFloor: number;
  maxSongGen: number;
  /** Monotonic sequence for refused-song entries so in-flight checks started
   * before a refusal can never clear or overwrite it, even in the same ms. */
  refusalSeq: number;
  /** Single record of refused songs for this community (bounded <= MAX_SONG_TRACKING;
   * overflow escalates to `allSongsRefused` rather than silently dropping entries). */
  readonly refusedSongs: Map<string, SongRefusal>;
  /** Set when a refusal does not identify one song, the refused-song record
   * overflows, or a saved refusal record cannot be read. Cleared only by a new
   * full feed proof begun after `allSongsRefused.seq`. */
  allSongsRefused: SongRefusal | undefined;
  /** Optional persistence hook registered by `public-checked-state.ts` to
   * update or remove the R2 saved state immediately on refusal. */
  persistRefusals: RefusalPersister | undefined;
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
      refusalSeq: 0,
      refusedSongs: new Map(),
      allSongsRefused: undefined,
      persistRefusals: undefined,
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

/** Current refusal sequence for this community; captured at check start so
 * only a check begun after a refusal can clear it. */
export function songRefusalSeq(store: PublicResultStore, communityId: string): number {
  return communityAuthorityState(store, communityId).refusalSeq;
}

/** Single serve/save filter: true if `postId` is currently refused (or all songs
 * of the community are refused) after `startedSeq` (or at all when omitted). */
export function isSongRefused(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  startedSeq?: number,
): boolean {
  const state = communityAuthorityState(store, communityId);
  if (
    state.allSongsRefused !== undefined &&
    (startedSeq === undefined || startedSeq < state.allSongsRefused.seq)
  ) {
    return true;
  }
  const refusal = state.refusedSongs.get(postId);
  return refusal !== undefined && (startedSeq === undefined || startedSeq < refusal.seq);
}

/** Whether all songs of this community are currently marked refused. */
export function allSongsRefused(store: PublicResultStore, communityId: string): boolean {
  return communityAuthorityState(store, communityId).allSongsRefused !== undefined;
}

/** Snapshot of the community's refused-song record for saving to R2. */
export function refusedSongsOf(
  store: PublicResultStore,
  communityId: string,
): { readonly songs: readonly PersistedSongRefusal[]; readonly allAt: number | undefined } {
  const state = communityAuthorityState(store, communityId);
  return {
    songs: [...state.refusedSongs.entries()].map(([postId, { at, reason }]) => ({
      postId,
      at,
      reason,
    })),
    allAt: state.allSongsRefused?.at,
  };
}

/** Registers the R2 persistence callback for immediate saved-state invalidation. */
export function onSongRefusal(
  store: PublicResultStore,
  communityId: string,
  persist: RefusalPersister,
) {
  communityAuthorityState(store, communityId).persistRefusals = persist;
}

/** Restores persisted song refusals when opening a saved state after restart. */
export function restoreSongRefusals(
  store: PublicResultStore,
  communityId: string,
  songs: readonly PersistedSongRefusal[],
  allAt?: number,
) {
  const state = communityAuthorityState(store, communityId);
  if (allAt !== undefined) {
    state.refusalSeq++;
    state.allSongsRefused = {
      at: Math.max(allAt, state.allSongsRefused?.at ?? allAt),
      seq: state.refusalSeq,
      reason: "saved_all_refused",
    };
    return;
  }
  for (const entry of songs) {
    if (!state.refusedSongs.has(entry.postId) && state.refusedSongs.size >= MAX_SONG_TRACKING) {
      state.refusalSeq++;
      state.allSongsRefused = {
        at: Math.max(entry.at, state.allSongsRefused?.at ?? entry.at),
        seq: state.refusalSeq,
        reason: "refusal_record_full",
      };
      return;
    }
    const prev = state.refusedSongs.get(entry.postId);
    state.refusalSeq++;
    state.refusedSongs.set(entry.postId, {
      at: Math.max(entry.at, prev?.at ?? entry.at),
      seq: state.refusalSeq,
      reason: entry.reason,
    });
  }
}

/** Whether this song's last live chain verdict was a refusal. */
export function songAudioRefused(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): boolean {
  return isSongRefused(store, communityId, postId);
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
  }
  const next = state.maxSongGen + 1;
  state.maxSongGen = next;
  state.songs.delete(postId);
  state.songs.set(postId, next);
  return state;
}

async function persistNow(store: PublicResultStore, communityId: string) {
  const state = communityAuthorityState(store, communityId);
  if (!state.persistRefusals) return;
  const { songs, allAt } = refusedSongsOf(store, communityId);
  await state.persistRefusals(songs, allAt).catch(() => {});
}

/** Records a confirmed chain refusal for one song in the community's single
 * refused-song record and immediately persists it to saved state. When the
 * bounded record is full, escalates to `allSongsRefused` instead of dropping
 * an earlier refusal silently. */
export async function recordSongRefusal(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  at: number,
  reason: string,
  options?: { readonly selfActiveAudio?: boolean; readonly force?: boolean },
): Promise<void> {
  const state = communityAuthorityState(store, communityId);
  const relevant =
    options?.force === true ||
    state.knownSongs.has(postId) ||
    state.songs.has(postId) ||
    state.refusedSongs.has(postId) ||
    state.activeFeeds > 0 ||
    (state.activeSongs.get(postId) ?? 0) > (options?.selfActiveAudio ? 1 : 0) ||
    store.peekOutage(`songaudio:${communityId}:${postId}`) !== undefined ||
    store.peekOutage(`songview:${communityId}:${postId}`) !== undefined;
  if (!relevant) return;
  if (!state.refusedSongs.has(postId) && state.refusedSongs.size >= MAX_SONG_TRACKING) {
    await recordCommunitySongsRefusal(store, communityId, at, "refusal_record_full");
    return;
  }
  const prev = state.refusedSongs.get(postId);
  state.refusalSeq++;
  state.refusedSongs.set(postId, {
    at: Math.max(at, prev?.at ?? at),
    seq: state.refusalSeq,
    reason,
  });
  advanceSongAudioGeneration(store, communityId, postId, options?.selfActiveAudio === true, true);
  store.refuse(`songview:${communityId}:${postId}`, at);
  store.refuse(`songaudio:${communityId}:${postId}`, at);
  await persistNow(store, communityId);
}

/** Marks all songs of a community refused until the next full feed proof, and
 * immediately invalidates the saved state in R2. */
export async function recordCommunitySongsRefusal(
  store: PublicResultStore,
  communityId: string,
  at: number,
  reason: string,
): Promise<void> {
  const state = communityAuthorityState(store, communityId);
  state.refusalSeq++;
  state.allSongsRefused = {
    at: Math.max(at, state.allSongsRefused?.at ?? at),
    seq: state.refusalSeq,
    reason,
  };
  state.songFloor = state.maxSongGen + 1;
  state.maxSongGen = state.songFloor;
  state.songs.clear();
  store.refuse(`songs:${communityId}`, at);
  await persistNow(store, communityId);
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

/** Local withdrawal/missing invalidation for one song's audio proof. */
export function retireSongAudio(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  since: number,
  selfActive = false,
) {
  const state = advanceSongAudioGeneration(store, communityId, postId, selfActive);
  if (!state) return;
  if (state.refusedSongs.has(postId) || state.refusedSongs.size < MAX_SONG_TRACKING) {
    state.refusalSeq++;
    state.refusedSongs.set(postId, { at: since, seq: state.refusalSeq, reason: "local_withdrawn" });
  } else {
    state.refusalSeq++;
    state.allSongsRefused = { at: since, seq: state.refusalSeq, reason: "refusal_record_full" };
  }
  store.refuse(`songaudio:${communityId}:${postId}`, since);
}

/** Marks a song as validly proved and clears any prior refusal that preceded
 * `startedSeq`. An older check begun before the refusal never clears it. */
export function clearSongAudioRefusal(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  startedSeq?: number,
) {
  const state = communityAuthorityState(store, communityId);
  const refusal = state.refusedSongs.get(postId);
  if (refusal !== undefined && (startedSeq === undefined || startedSeq >= refusal.seq)) {
    state.refusedSongs.delete(postId);
  }
  lruAdd(state.knownSongs, postId);
}

/** Clears `allSongsRefused` (and any per-song refusals on proved songs) once a
 * full feed proof begun after the refusal succeeds. */
export function clearCommunitySongsRefusal(
  store: PublicResultStore,
  communityId: string,
  startedSeq: number,
) {
  const state = communityAuthorityState(store, communityId);
  if (state.allSongsRefused !== undefined && startedSeq >= state.allSongsRefused.seq) {
    state.allSongsRefused = undefined;
  }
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
