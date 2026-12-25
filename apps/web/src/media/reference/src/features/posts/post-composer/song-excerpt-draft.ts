import {
  type ExcerptBounds,
} from "./song-excerpt.ts";

/** The excerpt selection as it is retained with a video draft.
 *
 * Reopening a draft must restore the same integer milliseconds that were
 * chosen, because these are the values publication and MP3 extraction use. A
 * draft that restored something merely close would produce a video danced to
 * one span and an MP3 cut from another.
 *
 * The identity retained beside the bounds is the song post's id, which is what
 * the payload read takes and what publication will name. It is not the song
 * entity's id; those are different lookups, and a field that blurred them
 * would send a later step to the wrong record.
 */
export const SONG_EXCERPT_DRAFT_VERSION = "song-excerpt-draft-v2";

export type SongExcerptDraft = {
  readonly endMs: number;
  readonly songPostId: string;
  readonly startMs: number;
  readonly version: typeof SONG_EXCERPT_DRAFT_VERSION;
};

/** A store yields a draft or nothing. Parsing belongs at the boundary that
 * reads the bytes, so nothing downstream of here handles an unparsed value. */
export type SongExcerptDraftStore = {
  readonly load: () => Promise<SongExcerptDraft | null>;
  readonly save: (draft: SongExcerptDraft) => Promise<void>;
};

/** A store that lives only as long as the composer that made it. The
 * selection stays while the composer is open, across a change of song and back,
 * and starts fresh when it is reopened: nothing is written anywhere a later
 * session could read. */
export function createMemoryExcerptDraftStore(): SongExcerptDraftStore {
  let held: SongExcerptDraft | null = null;
  return {
    load: async () => held,
    save: async (draft) => {
      held = draft;
    },
  };
}

export function makeSongExcerptDraft(
  songPostId: string,
  bounds: ExcerptBounds,
): SongExcerptDraft {
  return {
    endMs: bounds.endMs,
    songPostId,
    startMs: bounds.startMs,
    version: SONG_EXCERPT_DRAFT_VERSION,
  };
}

/** Round-trips through a store. Kept as one pair so the save and the load
 * cannot drift apart. */
export async function retainSongExcerpt(
  store: SongExcerptDraftStore,
  songPostId: string,
  bounds: ExcerptBounds,
): Promise<void> {
  await store.save(makeSongExcerptDraft(songPostId, bounds));
}
