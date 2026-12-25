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
        json_extract(p.manifest_json,'$.schema') AS schema,k.value AS change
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
}

interface StoreInvalidationState {
  readonly communities: Map<string, CommunityAuthorityState>;
  /** Monotonic per-song invalidation counter keyed by `${communityId}:${postId}`. */
  readonly songs: Map<string, number>;
  /** Songs whose most recent live chain verdict was a refusal. */
  readonly refusedSongs: Set<string>;
}

const storeInvalidations = new WeakMap<PublicResultStore, StoreInvalidationState>();

function invalidationState(store: PublicResultStore): StoreInvalidationState {
  let state = storeInvalidations.get(store);
  if (!state) {
    state = { communities: new Map(), songs: new Map(), refusedSongs: new Set() };
    storeInvalidations.set(store, state);
  }
  return state;
}

function communityAuthorityState(
  store: PublicResultStore,
  communityId: string,
): CommunityAuthorityState {
  const { communities } = invalidationState(store);
  let state = communities.get(communityId);
  if (!state) {
    state = {
      generation: 0,
      revision: -1,
      canonical: undefined,
      observedAt: -Infinity,
      lastRefusalGen: 0,
      lastRefusalRevision: -1,
    };
    communities.set(communityId, state);
  }
  return state;
}

const songInvalidationKey = (communityId: string, postId: string) =>
  `${communityId}:${postId}`;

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

  // Strictly newer configurationRevision always advances authority.
  if (nextRevision > state.revision) {
    if (state.revision !== -1) state.generation++;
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
  if (since < state.observedAt) {
    return { accepted: false, generation: state.generation };
  }
  if (state.canonical !== undefined) state.generation++;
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

/** Current per-song audio invalidation generation in this store. */
export function songAudioGeneration(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): number {
  return invalidationState(store).songs.get(songInvalidationKey(communityId, postId)) ?? 0;
}

/** Snapshots per-song generations for a community before a multi-song feed proof. */
export function snapshotSongGenerations(
  store: PublicResultStore,
  communityId: string,
): Map<string, number> {
  const prefix = `${communityId}:`;
  const snapshot = new Map<string, number>();
  for (const [key, gen] of invalidationState(store).songs) {
    if (key.startsWith(prefix)) {
      snapshot.set(key.slice(prefix.length), gen);
    }
  }
  return snapshot;
}

/** Whether no refusal or retirement has happened for this song since `generation`. */
export function songAudioCurrent(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  generation: number,
): boolean {
  return songAudioGeneration(store, communityId, postId) === generation;
}

/** Whether this song's last live chain verdict was a refusal. */
export function songAudioRefused(
  store: PublicResultStore,
  communityId: string,
  postId: string,
): boolean {
  return invalidationState(store).refusedSongs.has(songInvalidationKey(communityId, postId));
}

/** Invalidates both kept and in-flight audio proofs for one song, even when no
 * entry is currently stored in `PublicResultStore`. */
export function retireSongAudio(
  store: PublicResultStore,
  communityId: string,
  postId: string,
  since: number,
) {
  const state = invalidationState(store);
  const k = songInvalidationKey(communityId, postId);
  state.songs.set(k, (state.songs.get(k) ?? 0) + 1);
  state.refusedSongs.add(k);
  store.refuse(`songaudio:${communityId}:${postId}`, since);
}

/** Clears a prior refusal marker once a newer valid audio proof is accepted. */
export function clearSongAudioRefusal(
  store: PublicResultStore,
  communityId: string,
  postId: string,
) {
  invalidationState(store).refusedSongs.delete(songInvalidationKey(communityId, postId));
}
