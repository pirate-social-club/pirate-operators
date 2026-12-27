// A mistaken match could charge the wrong song. The host must use the same
// parser as the form, and no pasted URL may become a network destination.
import assert from "node:assert/strict";
import test from "node:test";
import { songReference } from "../packages/community/genius-reference.ts";
import { checkRecording, type RecordingLookup } from "../services/song-trivia-source.ts";

const song = { title: "Last Train", artist: "Harbor Lights" };
const link = "https://genius.com/Harbor-lights-last-train-2026-lyrics";
const metadata = { id: 41, title: song.title, primary_artist: { name: song.artist }, url: link };

test("only a positive Genius ID or exact canonical link can start a recording check", async () => {
  const requests: number[] = [];
  const lookup: RecordingLookup = {
    song: async id => { requests.push(id); return { ...metadata, unused: "private data" }; },
  };
  for (const invalid of [
    "0", "-41", "01", "1e4", "9007199254740992", "41.5", "https://genius.com/41",
    "https://genius.com.evil.invalid/songs/41", "http://genius.com/songs/41", "https://genius.com:444/songs/41",
    "https://other@genius.com/songs/41", "https://genius.com/Songs/41", "https://genius.com/artists/Artist",
    "https://genius.com/Albums%2Fother-lyrics", "https://genius.com/%zz-lyrics", "1".repeat(1025),
  ]) {
    assert.equal(songReference(invalid), undefined);
    assert.deepEqual(await checkRecording(invalid, song, lookup), { kind: "invalid" });
  }
  assert.deepEqual(await checkRecording(link, song, lookup), { kind: "needs_id" });
  assert.deepEqual(requests, []);
  const expected = { kind: "matched", songId: 41, ...song };
  for (const input of ["41", " https://www.genius.com/songs/41/?ref=share#part "])
    assert.deepEqual(await checkRecording(input, song, lookup), expected);
  assert.deepEqual(await checkRecording(link + "?ref=share#note", song, {
    ...lookup, identify: async canonical => { assert.equal(canonical, link); return 41; },
  }), expected);
  assert.deepEqual(requests, [41, 41, 41]);
});

test("verified IDs never cross recordings, editions, primary artists or provider URLs", async () => {
  for (const item of [
    { ...metadata, id: 42 }, { ...metadata, title: "Last Train (Live)" },
    { ...metadata, primary_artist: { name: "Harbor" }, artist_names: song.artist },
    { ...metadata, url: link.replace("2026", "2025") }, { ...metadata, url: "https://genius.com/songs/41" },
  ]) {
    assert.deepEqual(await checkRecording(link, song, { identify: async () => 41, song: async () => item }),
      { kind: "mismatch" });
  }
  assert.deepEqual(await checkRecording("41", song, { song: async () => { throw Error("private"); } }),
    { kind: "unavailable" });
  assert.deepEqual(await checkRecording(link, song, {
    identify: async () => null, song: async () => assert.fail("No search fallback"),
  }), { kind: "needs_id" });
});

test("missing proof is unavailable and typography never drops edition words or folds link case", async () => {
  const expected = { title: "Don't Stop - Live", artist: "Harbor Lights" };
  const source = { ...metadata, title: "Don’t Stop – Live", primary_artist: { name: "Harbor\u200b Lights" } };
  for (const reference of ["41", link]) {
    const check = (data: unknown) => checkRecording(reference, expected, { identify: async () => 41, song: async () => data });
    assert.equal((await check(source)).kind, "matched");
    assert.equal((await check({ ...source, title: "Don't Stop" })).kind, "mismatch");
    for (const broken of [null, {}, { ...source, id: "41" }, { ...source, title: " " }, { ...source, primary_artist: {} }])
      assert.equal((await check(broken)).kind, "unavailable");
  }
  assert.equal((await checkRecording(link, expected, {
    identify: async () => 41, song: async () => ({ ...source, url: link.toLowerCase() }),
  })).kind, "mismatch");
});
