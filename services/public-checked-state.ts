import type { PublicSongView } from "../packages/community/application-api.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { VIDEO_CONSENT, type MediaRecord } from "../packages/community-media/contracts.ts";
import { MediaRepository } from "../packages/community-media/repository.ts";
import type { VideoHead } from "../packages/community-media/video-post.ts";
import type { ProvedClip } from "./community-media.ts";
import { clipRefused, heldClips, heldRefusedClipIds, withoutTrimNote } from "./public-clips.ts";
import {
  allSongsRefused,
  isSongRefused,
  localSongs,
  onSongRefusal,
  refusedSongsOf,
  type PersistedSongRefusal,
} from "./public-result-local.ts";
import type { PublicResultStore } from "./public-result-store.ts";
import { heldSongs } from "./public-song-feed.ts";

/** Raise this when a release checks more than the one before it: a state saved
 * under another name is never read. */
const SCHEMA = "pirate.public-checked-state/2";
/** The first page of the public feed, as a visitor opens it. */
export const CLIPS = 20;
const MAX_BYTES = 8 * 1024 * 1024;
/** Unchanged content is written again after this long, only for its newer
 * blocks: every write replaces a file that a running backup may be reading. */
const REWRITE_MS = 10 * 60_000;
/** A clip the chain could not be asked about stays in the saved state this long
 * after its last proof. Longer, and its old block would hold back all others. */
const CARRY_MS = 60 * 60_000;
/** The tick waits this long for a save. Its work must not wait for storage. */
const PATIENCE_MS = 10_000;
/** A save that has not ended by now was lost with the request that made it. */
const LOST_MS = 5 * 60_000;

/** JSON has no bigint, so a height is saved as text. */
export interface SavedBlock {
  readonly number: string;
  readonly hash: VideoHead["blockHash"];
}
type Published = NonNullable<ProvedClip["published"]>;

/** What the chain last proved about the public page. It names no account and no
 * storage key. It says nothing about what is listed or allowed now: that is in
 * the community's own database. */
export interface CheckedState {
  readonly schema: typeof SCHEMA;
  readonly communityId: string;
  readonly savedAt: number;
  /** `block` is a height of the Directory, the others are of Posts. */
  readonly configuration: { readonly value: CommunityConfig; readonly block: SavedBlock };
  readonly songs: {
    readonly block: SavedBlock;
    /** `row` stands for everything the database said about this one song. */
    readonly posts: readonly { readonly view: PublicSongView; readonly row: string }[];
  };
  readonly clips: readonly {
    readonly id: string;
    /** The clip's own row, and the rows of its song. */
    readonly record: string;
    readonly song: string;
    readonly title: string;
    readonly artist?: string;
    readonly published: Published;
    readonly block: SavedBlock;
    /** When this server last had a proof of it, so that no restart makes a
     * clip younger that is only carried along. */
    readonly provedAt: number;
  }[];
  /** Ids looked at when saving (shown or not): top-100 songs + unindexed jobs as
   * `<postId>:<revision>:<rowHash>`, and public clip ids of the first page of 20. */
  readonly looked?: {
    readonly songs: readonly string[];
    readonly clips: readonly string[];
  };
  /** Songs refused by the chain, persisted immediately on refusal so a restart
   * during silence never restores them. */
  readonly refusedSongs?: readonly PersistedSongRefusal[];
  /** Set when all songs of the community were refused or the record overflowed. */
  readonly allSongsRefusedAt?: number;
}
type SavedClip = CheckedState["clips"][number];

/** What this process wrote last, and when it last held a proof of each clip. */
interface Written {
  readonly content: string;
  readonly at: number;
}
const written = new WeakMap<PublicResultStore, Written>();
interface Known {
  readonly clip: SavedClip;
  readonly config: string;
}
const proved = new WeakMap<PublicResultStore, Map<string, Known>>();
/** Lets the first save after a restart carry along what an earlier process has
 * proved, as its own later saves do, so that it does not write fewer clips.
 * Returns how to take one out again. */
export function carryOver(store: PublicResultStore, state: CheckedState) {
  const config = canonical(state.configuration.value),
    known = new Map(state.clips.map((clip) => [clip.id, { clip, config }]));
  const target = proved.get(store) ?? known;
  if (!proved.has(store)) proved.set(store, known);
  return (id: string) => { target.delete(id); };
}
/** The save that is still running, if any. */
const running = new WeakMap<PublicResultStore, { readonly since: number }>();

const stateKey = (communityId: string) =>
  `public-checked-state/v1/${encodeURIComponent(communityId)}.json`;

/** Attaches the community's R2 bucket to the store so any song refusal updates
 * or removes the saved state at once, before the next scheduled save tick. */
export function attachCheckedStateBucket(
  store: PublicResultStore,
  communityId: string,
  bucket: R2Bucket,
) {
  onSongRefusal(store, communityId, async (refusals, allAt) => {
    const key = stateKey(communityId);
    written.delete(store);
    if (allAt !== undefined) {
      await bucket.delete(key);
      written.delete(store);
      return;
    }
    const object = await bucket.get(key);
    if (!object) return;
    if (object.size > MAX_BYTES) {
      await object.body.cancel();
      await bucket.delete(key);
      return;
    }
    let state: CheckedState;
    try {
      state = JSON.parse(await object.text()) as CheckedState;
    } catch {
      await bucket.delete(key);
      return;
    }
    if (state.schema !== SCHEMA || state.communityId !== communityId || !Array.isArray(state.songs?.posts)) {
      await bucket.delete(key);
      return;
    }
    const refusedIds = new Set(refusals.map((entry) => entry.postId));
    const remaining = state.songs.posts.filter(({ view }) => !refusedIds.has(view.manifest.postId));
    if (remaining.length === 0) {
      await bucket.delete(key);
      written.delete(store);
      return;
    }
    const updated: CheckedState = {
      ...state,
      songs: { ...state.songs, posts: remaining },
      refusedSongs: refusals,
    };
    await bucket.put(key, JSON.stringify(updated), {
      httpMetadata: { contentType: "application/json" },
    });
    written.delete(store);
  });
}
const saved = (block: VideoHead): SavedBlock => ({
  number: block.blockNumber.toString(),
  hash: block.blockHash,
});

/** The part of `localSongs` that is about one song, as a hash. */
function songRows(songs: string) {
  const parts = JSON.parse(songs) as { post_id: string }[][];
  return (postId: string) =>
    hashText(JSON.stringify(parts.map((rows) => rows.filter((row) => row.post_id === postId))));
}
/** The songs the live feed page of 100 looks at, plus any unindexed published or
 * open job: each as `<postId>:<revision>:<rowHash>` (`0` before indexing). */
export function lookedSongs(songs: string): string[] {
  const [rows, jobs] = JSON.parse(songs) as [{ post_id: string; revision: number; block_number: string; log_index: number }[], { post_id: string }[]],
    hash = songRows(songs),
    latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows)
    if (row.revision >= (latest.get(row.post_id)?.revision ?? 0)) latest.set(row.post_id, row);
  const page = [...latest.values()]
    .sort((a, b) => {
      const ba = BigInt(a.block_number), bb = BigInt(b.block_number);
      return (bb > ba ? 1 : bb < ba ? -1 : 0) || b.log_index - a.log_index || (a.post_id < b.post_id ? -1 : 1);
    })
    .slice(0, 100)
    .map((row) => `${row.post_id}:${row.revision}:${hash(row.post_id)}`);
  const seen = new Set(latest.keys());
  for (const job of jobs) if (!seen.has(job.post_id)) { seen.add(job.post_id); page.push(`${job.post_id}:0:${hash(job.post_id)}`); }
  return page;
}

interface SaveInput {
  store: PublicResultStore;
  db: D1Database;
  bucket: R2Bucket;
  communityId: string;
  now?: () => number;
  patience?: number;
}
/** Saves what this process holds as proved, for the next one. The scheduler
 * calls it after its check, so no visitor waits for it. An answer that only ran
 * out leaves the saved state as it is; a refused one ends it. Never throws and
 * never waits long: the tick it belongs to renews the kept answers. */
export async function saveCheckedState(
  input: SaveInput,
): Promise<"saved" | "removed" | "unchanged" | "failed" | "late" | "busy"> {
  const { store } = input,
    now = input.now ?? Date.now,
    before = running.get(store),
    age = before ? now() - before.since : 0;
  // Two writes at once could end in the wrong order.
  if (before && age >= 0 && age < LOST_MS) return "busy";
  const run = { since: now() },
    ended = save(input, () => running.get(store) === run)
      .catch(() => {
        // Whatever is in the store now, the next tick writes or removes it again.
        written.delete(store);
        console.error("public_checked_state_not_saved");
        return "failed" as const;
      })
      .finally(() => {
        if (running.get(store) === run) running.delete(store);
      });
  running.set(store, run);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((done) => {
    timer = setTimeout(() => done("late"), input.patience ?? PATIENCE_MS);
  });
  return Promise.race([ended, late]).finally(() => clearTimeout(timer));
}
/** `current` is false once a later save no longer waited for this one. */
async function save(input: SaveInput, current: () => boolean) {
  const { store, db, bucket, communityId } = input;
  attachCheckedStateBucket(store, communityId, bucket);
  const held = heldSongs(store, communityId);
  const remove = async () => {
    written.delete(store);
    await bucket.delete(stateKey(communityId));
    // Once more: ending late, it may have removed what a later save wrote.
    written.delete(store);
    return "removed" as const;
  };
  if (held === "refused" || allSongsRefused(store, communityId)) return remove();
  if (!held?.opening.block || !held.feed.block) return "unchanged" as const;
  const { opening, feed } = held;
  // Opened from this very state. Only a check of this process may replace it.
  if (opening.opened || feed.opened) return "unchanged" as const;
  const config = canonical(opening.config),
    songs = await localSongs(db, communityId);
  if (feed.songs !== songs || canonical(feed.config) !== config) return "unchanged" as const;
  const rows = await new MediaRepository(db, communityId).feed(CLIPS),
    row = songRows(songs),
    at = (input.now ?? Date.now)();
  const clipProofs = new Map(
      heldClips(store, communityId, rows, songs).map(({ record, proof }) => [record.id, proof]),
    ),
    earlier = proved.get(store),
    known = new Map<string, Known>();
  for (const record of rows) {
    if (record.publicationConsent !== VIDEO_CONSENT || !record.publicSong) continue;
    if (isSongRefused(store, communityId, record.publicSong.postId)) continue;
    const proof = clipProofs.get(record.id),
      facts = { record: hashJson(withoutTrimNote(record)), song: row(record.publicSong.postId) },
      before = earlier?.get(record.id);
    if (proof && !proof.opened) {
      if (!proof.published || !proof.block || canonical(proof.config) !== config) continue;
      const { title, artist, published, block } = proof;
      known.set(record.id, {
        clip: { id: record.id, ...facts, title, ...(artist ? { artist } : {}), published, block: saved(block), provedAt: at },
        config,
      });
    } else if (
      before &&
      Math.abs(at - before.clip.provedAt) < CARRY_MS &&
      before.config === config &&
      before.clip.record === facts.record &&
      before.clip.song === facts.song &&
      !clipRefused(store, communityId, record.id)
    )
      // It only ran out. What was proved at its block is still true of that block.
      known.set(record.id, before);
  }
  proved.set(store, known);
  const keptPosts = feed.posts.filter((view) => !isSongRefused(store, communityId, view.manifest.postId));
  const { songs: refusedList, allAt } = refusedSongsOf(store, communityId);
  if (allAt !== undefined || (!keptPosts.length && refusedList.length > 0)) return remove();
  const clips = [...known.values()].map(({ clip }) => clip),
    refusedIds = heldRefusedClipIds(store, communityId, rows, songs),
    looked = {
      songs: lookedSongs(songs),
      clips: rows
        .filter((r) => r.publicationConsent === VIDEO_CONSENT && !!r.publicSong && (known.has(r.id) || refusedIds.has(r.id)))
        .map((r) => r.id),
    };
  const state: CheckedState = {
    schema: SCHEMA,
    communityId,
    savedAt: at,
    configuration: { value: opening.config, block: saved(held.opening.block) },
    songs: {
      block: saved(held.feed.block),
      posts: keptPosts.map((view) => ({ view, row: row(view.manifest.postId) })),
    },
    clips,
    looked,
    ...(refusedList.length > 0 ? { refusedSongs: refusedList } : {}),
  };
  const content = hashText(
      JSON.stringify([
        config,
        state.songs.posts,
        state.clips.map(({ block: _, provedAt: __, ...clip }) => clip),
        looked,
        refusedList,
      ]),
    ),
    last = written.get(store);
  // A clock that went back says nothing about age.
  if (last?.content === content && at >= last.at && at - last.at < REWRITE_MS)
    return "unchanged" as const;
  await bucket.put(stateKey(communityId), JSON.stringify(state), {
    httpMetadata: { contentType: "application/json" },
  });
  // Refused while this was being written: what was written must not outlive it.
  if (heldSongs(store, communityId) === "refused" || allSongsRefused(store, communityId)) return remove();
  if (!current()) {
    // It may have replaced a newer state. The next tick writes that one again.
    written.delete(store);
    return "late" as const;
  }
  written.set(store, { content, at });
  return "saved" as const;
}

const text = (value: unknown) => typeof value === "string" && value.length > 0;
const isHash = (value: unknown) => typeof value === "string" && /^0x[0-9a-f]{64}$/.test(value);
const isBlock = (block: SavedBlock) => /^(0|[1-9]\d{0,19})$/.test(block.number) && isHash(block.hash);

/** The saved state, or undefined when there is none this release can use. Never
 * throws: a visitor then waits for the full check, as without it.
 *
 * NOT an answer by itself. Before anything of it is shown, the chain must have
 * said what changed since the blocks named in it. */
export async function loadCheckedState(
  bucket: R2Bucket,
  communityId: string,
  /** Throws for a configuration that is not this installation's. */
  installed: (config: CommunityConfig) => unknown,
  /** Called when a saved file carries a malformed/unreadable refusal record,
   * which must be treated as all songs refused until the next full proof. */
  onCorruptRefusal?: () => void,
): Promise<CheckedState | undefined> {
  try {
    const object = await bucket.get(stateKey(communityId));
    if (!object) return;
    if (object.size > MAX_BYTES) {
      await object.body.cancel();
      return;
    }
    const state = JSON.parse(await object.text()) as CheckedState;
    if (state.schema !== SCHEMA || state.communityId !== communityId) return;
    const { configuration, songs, clips } = state;
    if (configuration.value.communityId !== communityId) return;
    installed(configuration.value);
    const validRefusedSongs =
      state.refusedSongs === undefined ||
      (Array.isArray(state.refusedSongs) &&
        state.refusedSongs.every(
          (entry) =>
            !!entry &&
            typeof entry === "object" &&
            isHash(entry.postId) &&
            Number.isSafeInteger(entry.at) &&
            entry.at > 0 &&
            text(entry.reason),
        ));
    const validAllRefused =
      state.allSongsRefusedAt === undefined ||
      (Number.isSafeInteger(state.allSongsRefusedAt) && state.allSongsRefusedAt > 0);
    if (!validRefusedSongs || !validAllRefused) {
      onCorruptRefusal?.();
      return;
    }
    return Number.isSafeInteger(state.savedAt) &&
      state.savedAt > 0 &&
      isBlock(configuration.block) &&
      isBlock(songs.block) &&
      songs.posts.every(({ view, row }) => isHash(view.manifest.postId) && isHash(row)) &&
      clips.every(
        (clip) =>
          text(clip.id) &&
          text(clip.title) &&
          (clip.artist === undefined || text(clip.artist)) &&
          isHash(clip.record) &&
          isHash(clip.song) &&
          isHash(clip.published.sha256) &&
          isBlock(clip.block) &&
          Number.isSafeInteger(clip.provedAt) &&
          clip.provedAt > 0,
      ) &&
      (state.looked === undefined ||
        (!!state.looked && Array.isArray(state.looked.songs) && state.looked.songs.every(text) &&
          Array.isArray(state.looked.clips) && state.looked.clips.every(text)))
      ? state
      : undefined;
  } catch {
    return;
  }
}

/** Of a loaded state, what still fits the database: a song whose own rows are
 * unchanged, and a listed clip whose own row and song are. Another song that
 * was added or removed ends nothing here. Whether a clip has expired or its
 * author is active is asked for every request, as for any other proof. */
export async function fittingState(db: D1Database, state: CheckedState) {
  const { communityId } = state,
    [songs, rows] = await Promise.all([
      localSongs(db, communityId),
      new MediaRepository(db, communityId).feed(CLIPS),
    ]),
    row = songRows(songs),
    known = new Map(state.clips.map((clip) => [clip.id, clip]));
  return {
    /** The rows this was compared with. */
    rows,
    local: songs,
    songs: state.songs.posts.filter((post) => post.row === row(post.view.manifest.postId)),
    clips: rows.flatMap((record: MediaRecord) => {
      const clip = known.get(record.id);
      return clip &&
        record.publicationConsent === VIDEO_CONSENT &&
        record.publicSong &&
        clip.record === hashJson(withoutTrimNote(record)) &&
        clip.song === row(record.publicSong.postId)
        ? [clip]
        : [];
    }),
  };
}
