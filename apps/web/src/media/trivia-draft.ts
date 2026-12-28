import { geniusURL } from "../../../../packages/community/trivia-jobs.ts";
import type { CommunitySongDraft, createBrowserSongStorage } from "./community-song-controller.ts";

type SongStorage = ReturnType<typeof createBrowserSongStorage>;

function key(song: CommunitySongDraft) {
  return "trivia-draft/" + JSON.stringify([
    song.communityId, song.accountId, song.authorId, song.requestId, song.bodyDigest,
    song.hashes.instrumental, song.hashes.vocals, song.choiceRevision, song.cover?.sha256,
  ]);
}

export function savedGeniusLink(song: CommunitySongDraft) {
  try {
    return geniusURL(localStorage.getItem(key(song)) ?? "") ?? "";
  } catch {
    return "";
  }
}

function save(song: CommunitySongDraft, value: string) {
  try {
    const url = geniusURL(value);
    if (url) localStorage.setItem(key(song), url);
    else localStorage.removeItem(key(song));
  } catch { /* Optional storage must never interrupt a post. */ }
}

function requests(head: CommunitySongDraft | null) {
  const drafts = new Map<string, CommunitySongDraft>();
  for (let song = head; song; song = song.previous ?? null) drafts.set(song.requestId, song);
  return drafts;
}

// Compare the two committed copies under the song lock. The selected song
// can be buried, and another tab may already own a matching interrupted post.
export function withTriviaDraft(store: SongStorage, formLink: () => string): SongStorage {
  let before = requests(null);
  function committed(head: CommunitySongDraft | null) {
    const after = requests(head);
    const removed = [...before.values()].find(song => !after.has(song.requestId));
    for (const song of after.values()) {
      const prior = before.get(song.requestId);
      if (!prior) {
        // Edit song replaces one request. Only a fresh form takes typed input.
        const value = song.editing && removed ? savedGeniusLink(removed) : formLink();
        if (value) save(song, value);
      } else if (key(prior) !== key(song)) {
        // Confirmed upload cleanup drops the submission and revision but
        // preserves every other part of the draft key.
        const cleanedUp = prior.submissionId && !song.submissionId &&
          key({ ...prior, choiceRevision: undefined }) === key(song);
        // Never carry a link to an unrelated revision found on a later read.
        if (prior.bodyDigest === song.bodyDigest && (
            cleanedUp || prior.choiceRevision === song.choiceRevision ||
            prior.pending === "artist" || prior.pending === "cover" ||
            (!prior.choiceRevision && song.choiceRevision === "initial"))) {
          save(song, savedGeniusLink(prior));
        }
        save(prior, "");
      }
    }
    if (removed) save(removed, "");
    before = after;
  }
  return {
    ...store,
    async load() {
      const head = await store.load();
      before = requests(head);
      return head;
    },
    async save(head, master, version) {
      await store.save(head, master, version);
      committed(head);
    },
    async remove(master, version) {
      await store.remove(master, version);
      committed(null);
    },
  };
}
