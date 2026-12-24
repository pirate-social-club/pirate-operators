import test from "node:test";
import assert from "node:assert/strict";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import {
  alignmentResult,
  alignmentWords,
  isSectionCue,
} from "../packages/alignment/elevenlabs-response.ts";
import { linesOfPublished } from "../packages/karaoke/long-lines.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
} from "../harness/karaoke-elevenlabs-simulator.ts";

const identity = {
  chainId: 31337,
  postsContract: "0x1111111111111111111111111111111111111111" as const,
  communityId: `0x${"22".repeat(32)}` as `0x${string}`,
  postId: `0x${"33".repeat(32)}` as `0x${string}`,
};
function response(text: string) {
  const characters = Array.from(text).map((text, i) => ({
    text,
    start: i / 10,
    end: (i + 1) / 10,
  }));
  const words = [...text.matchAll(/\S+/gu)].map((m) => ({
    text: m[0],
    start: m.index / 10,
    end: (m.index + m[0].length) / 10,
    loss: 0.2,
  }));
  return { characters, words, loss: 0.2 };
}
test("alignment retains repeated lyric occurrence IDs and excludes section cues", () => {
  const lyrics = createLyrics(
    identity,
    "[Verse 1]\nBaby blues\n\nBaby blues",
    "en",
  );
  const result = alignmentWords(response(lyrics.sourceText), lyrics, 10000);
  assert.deepEqual(
    result.map((w) => w.text),
    ["Baby", "blues", "Baby", "blues"],
  );
  assert.deepEqual(
    result.map((w) => w.lineId),
    [
      lyrics.lines[1]!.lineId,
      lyrics.lines[1]!.lineId,
      lyrics.lines[2]!.lineId,
      lyrics.lines[2]!.lineId,
    ],
  );
  assert.deepEqual(
    result.map((w) => w.wordIndex),
    [0, 1, 0, 1],
  );
  assert.notEqual(lyrics.lines[1]!.lineId, lyrics.lines[2]!.lineId);
  assert.equal(result[0]!.startMs, 1000);
});
test("alignment rejects a changed transcript, incomplete words and extra fields", () => {
  const lyrics = createLyrics(identity, "Baby blues", "en"),
    good = response(lyrics.sourceText);
  const changed = structuredClone(good);
  changed.characters[0]!.text = "M";
  assert.throws(
    () => alignmentWords(changed, lyrics, 10000),
    /alignment_transcript_mismatch/,
  );
  // Unbound words fall back to the character timings, as in the centralized
  // adapter, so an incomplete word list is not a failure on its own.
  const incomplete = structuredClone(good);
  incomplete.words.pop();
  assert.equal(alignmentResult(incomplete, lyrics, 10000).mode, "character");
  const cueOnly = createLyrics(identity, "[Intro]", "en");
  assert.throws(
    () => alignmentWords(response(cueOnly.sourceText), cueOnly, 10000),
    /incomplete_alignment_words/,
  );
  assert.throws(() =>
    alignmentWords({ ...good, original: true }, lyrics, 10000),
  );
});
test("alignment rejects reordered or out-of-duration timings and mismatched word spans", () => {
  const lyrics = createLyrics(identity, "Baby blues", "en"),
    good = response(lyrics.sourceText);
  const reordered = structuredClone(good);
  reordered.characters[3]!.start = 0;
  assert.throws(
    () => alignmentWords(reordered, lyrics, 10000),
    /reordered_alignment_timing/,
  );
  assert.throws(
    () => alignmentWords(good, lyrics, 100),
    /invalid_alignment_timing/,
  );
  const span = structuredClone(good);
  span.words[0]!.end = 0.1;
  const fallback = alignmentResult(span, lyrics, 10000);
  assert.equal(fallback.mode, "character");
  assert.deepEqual(
    fallback.words.map((w) => [w.text, w.startMs, w.endMs]),
    [
      ["Baby", 0, 400],
      ["blues", 500, 1000],
    ],
  );
});
test("alignment permits only the centralized five-millisecond quantization overlap", () => {
  const lyrics = createLyrics(identity, "Baby", "en"),
    good = response(lyrics.sourceText);
  good.characters[1]!.start = 0.096;
  const aligned = alignmentWords(good, lyrics, 10000);
  assert.equal(aligned[0]!.endMs, 400);
  good.characters[1]!.start = 0.094;
  assert.throws(
    () => alignmentWords(good, lyrics, 10000),
    /reordered_alignment_timing/,
  );
});
test("alignment maps bare CR, CRLF, blank lines and repetitions to the exact retained occurrences", () => {
  for (const source of ["Baby\rblues", "Baby\r\n\r\nblues\nBaby"]) {
    const lyrics = createLyrics(identity, source, "en"),
      words = alignmentWords(response(source), lyrics, 10000);
    assert.equal(lyrics.sourceText, source);
    assert(
      words.every((word) =>
        lyrics.lines.some(
          (line) =>
            line.lineId === word.lineId &&
            line.lineVersion === word.lineVersion,
        ),
      ),
    );
    assert.deepEqual(
      words.map((w) => w.lineId),
      source.includes("\r\n")
        ? lyrics.lines.map((line) => line.lineId)
        : [lyrics.lines[0]!.lineId, lyrics.lines[0]!.lineId],
    );
  }
});
test("character-only alignment groups characters at whitespace on the retained occurrences", () => {
  const lyrics = createLyrics(
      identity,
      "[Verse 1]\nHold on\n(Instrumental)\nHold on",
      "en",
    ),
    good = response(lyrics.sourceText),
    words = alignmentResult({ ...good, words: [] }, lyrics, 10000);
  assert.equal(words.mode, "character");
  assert.deepEqual(
    words.words.map((w) => [w.lineId, w.wordIndex, w.text, w.startMs, w.endMs]),
    [
      [lyrics.lines[1]!.lineId, 0, "Hold", 1000, 1400],
      [lyrics.lines[1]!.lineId, 1, "on", 1500, 1700],
      [lyrics.lines[3]!.lineId, 0, "Hold", 3300, 3700],
      [lyrics.lines[3]!.lineId, 1, "on", 3800, 4000],
    ],
  );
  // Word timings that do bind keep word mode with the same occurrences.
  const bound = alignmentResult(good, lyrics, 10000);
  assert.equal(bound.mode, "word");
  assert.deepEqual(
    bound.words.map((w) => w.lineId),
    words.words.map((w) => w.lineId),
  );
});
test("character fallback refuses mixed whitespace entries and words across lines", () => {
  const lyrics = createLyrics(identity, "Hold on\nBaby", "en"),
    good = response(lyrics.sourceText);
  const mixed = structuredClone(good);
  mixed.characters.splice(3, 2, { text: "d ", start: 0.3, end: 0.5 });
  assert.throws(
    () => alignmentResult({ ...mixed, words: [] }, lyrics, 10000),
    /invalid_alignment_character/,
  );
  const across = structuredClone(good);
  across.words = [
    { text: "Hold", start: 0, end: 0.4, loss: 0 },
    { text: "on", start: 0.5, end: 0.7, loss: 0 },
    { text: "Baby", start: 0.8, end: 1.2, loss: 0 },
  ];
  assert.equal(alignmentResult(across, lyrics, 10000).mode, "word");
  assert.equal(isSectionCue("[Chorus]"), true);
  assert.equal(isSectionCue("(Instrumental solo)"), true);
  assert.equal(isSectionCue("[a [b]"), false);
  assert.equal(isSectionCue("Hold on"), false);
});

test("provider word separators and whole section labels retain sung word timings", () => {
  const lyrics = createLyrics(identity, "[Verse 1]\nHold on", "en");
  const good = response(lyrics.sourceText);
  good.words = [
    { text: "[Verse 1]", start: 0, end: 0.9, loss: 0 },
    { text: "\n", start: 0.9, end: 1, loss: 0 },
    { text: "Hold", start: 1, end: 1.4, loss: 0.2 },
    { text: " ", start: 1.4, end: 1.5, loss: 0 },
    { text: "on", start: 1.5, end: 1.7, loss: 0.2 },
  ];
  const aligned = alignmentResult(good, lyrics, 10000);
  assert.equal(aligned.mode, "word");
  assert.deepEqual(
    aligned.words.map((w) => [w.lineId, w.text, w.startMs, w.endMs]),
    [
      [lyrics.lines[1].lineId, "Hold", 1000, 1400],
      [lyrics.lines[1].lineId, "on", 1500, 1700],
    ],
  );
  good.words[3].start = 1;
  assert.throws(
    () => alignmentResult(good, lyrics, 10000),
    /reordered_alignment_timing/,
  );
});

// The provider returns a phrase in brackets as one entry of its word list.
const phrased = (text: string) =>
  simulatedAlignment(text, { ...DEFAULT_ALIGNMENT, mode: "phrases" });
const sung = (text: string) => {
  const lyrics = createLyrics(identity, text, "en"),
    result = alignmentResult(phrased(lyrics.sourceText), lyrics, 600_000);
  return publishedKaraokeManifest(lyrics, result, 10_000).lines.map((line) =>
    line.words.map((word) => word.text),
  );
};
for (const [label, text, lines] of [
  ["at the end of a line", "We row along (row along)", [["We", "row", "along", "(row", "along)"]]],
  [
    "several in one line, with a comma behind",
    "Hey (oh yes) now (don't go, no), friend",
    [["Hey", "(oh", "yes)", "now", "(don't", "go,", "no),", "friend"]],
  ],
  [
    "a whole line, between section labels",
    "[Verse 1]\n(Row with me)\n(Instrumental solo)\nRow home",
    [["(Row", "with", "me)"], ["Row", "home"]],
  ],
  [
    "over a line break",
    "Pull (row with\r\nme tonight) now",
    [["Pull", "(row", "with"], ["me", "tonight)", "now"]],
  ],
  [
    "beside a square one",
    "Pull the rope [two bells] (once more)",
    [["Pull", "the", "rope", "[two", "bells]", "(once", "more)"]],
  ],
  ["curly", "Pull {two bells} now", [["Pull", "{two", "bells}", "now"]]],
  ["Cyrillic", "Мы плывём (плывём домой)", [["Мы", "плывём", "(плывём", "домой)"]]],
  ["Japanese", "うみ（なみ の おと）", [["うみ（なみ", "の", "おと）"]]],
] as const)
  test(`a phrase in brackets is sung word by word: ${label}`, () => {
    assert.deepEqual(sung(text), lines);
  });

test("a phrase takes its times from its characters and relaxes nothing else", () => {
  const lyrics = createLyrics(identity, "Row (on now)", "en"),
    good = {
      characters: Array.from("Row (on now)").map((text, i) => ({
        text,
        start: i / 10,
        end: (i + 1) / 10,
      })),
      words: [
        { text: "Row", start: 0, end: 0.3, loss: 0.2 },
        { text: " ", start: 0.3, end: 0.4, loss: 0 },
        { text: "(on now)", start: 0.4, end: 1.2, loss: 0.2 },
      ],
      loss: 0.2,
    };
  assert.deepEqual(
    alignmentResult(good, lyrics, 10_000).words.map((w) => [
      w.text,
      w.wordIndex,
      w.startMs,
      w.endMs,
    ]),
    [
      ["Row", 0, 0, 300],
      ["(on", 1, 400, 700],
      ["now)", 2, 800, 1200],
    ],
  );
  for (const [change, code] of [
    [(r: typeof good) => (r.words[2]!.loss = -1), /invalid_alignment_loss/],
    [(r: typeof good) => (r.words[2]!.start = 0.2), /reordered_alignment_timing/],
    [(r: typeof good) => (r.words[2]!.end = 11), /invalid_alignment_timing/],
    [
      (r: typeof good) => (r.characters[5]!.text = "i"),
      /alignment_transcript_mismatch/,
    ],
  ] as const) {
    const bad = structuredClone(good);
    change(bad);
    assert.throws(() => alignmentResult(bad, lyrics, 10_000), code);
  }
});

// Lines without a length are left out of singing, and the proof of a result
// allows exactly that much.
const LONG_LINE =
  "Slowly the lantern boat goes over the wide and quiet water tonight";
const ROWED = [
  "Row along",
  "Row the boat",
  LONG_LINE,
  "Bells are ringing",
  "Hold the rope",
  "Lamps are burning",
  "Mind the shore",
  "Row on home",
];
/** The song, with no time at all for these of its sung lines. */
function rowed(untimed: readonly number[]) {
  const lyrics = createLyrics(identity, `[Verse 1]\n${ROWED.join("\n")}`, "en"),
    lasting: Record<number, number> = {};
  ROWED.forEach((line, index) => {
    const from = lyrics.sourceText.indexOf(line);
    for (let place = from; place < from + line.length; place++)
      if (untimed.includes(index)) lasting[place] = 0;
      else if (line === LONG_LINE) lasting[place] = 400;
  });
  const answer = simulatedAlignment(lyrics.sourceText, {
    ...DEFAULT_ALIGNMENT,
    lasting,
  });
  return {
    published: lyrics.lines.filter((line) => !isSectionCue(line.text)),
    manifest: () =>
      publishedKaraokeManifest(
        lyrics,
        alignmentResult(answer, lyrics, 600_000),
        10_000,
      ),
  };
}
test("a song is sung without its lines that have no length, if three quarters have one", () => {
  const { published, manifest } = rowed([0, 4]),
    { lines } = manifest();
  assert.deepEqual(
    [...new Set(lines.map((line) => line.text))].filter((text) => !LONG_LINE.includes(text)),
    ["Row the boat", "Bells are ringing", "Lamps are burning", "Mind the shore", "Row on home"],
  );
  assert.deepEqual(
    lines.map((line) => line.ordinal),
    lines.map((_, index) => index + 1),
  );
  assert(lines.every((line) => line.endMs > line.startMs));
  assert.equal(linesOfPublished(published, lines), true);
  assert.deepEqual(manifest().lines, lines, "the same for everybody");
  assert.throws(() => rowed([0, 4, 7]).manifest(), /invalid_timed_lyrics/);
});
test("the proof of a result allows whole lines left out, up to a quarter, and nothing else", () => {
  const { published, manifest } = rowed([]),
    { lines } = manifest(),
    at = 2,
    parts = lines.length - ROWED.length + 1,
    proved = (change: (l: typeof lines) => unknown) => {
      const copy = structuredClone(lines);
      change(copy);
      return linesOfPublished(published, copy);
    };
  assert(parts >= 3, "the long line has a middle part");
  assert.equal(proved(() => {}), true);
  assert.equal(proved((l) => l.splice(0, 2)), true, "exactly three quarters");
  assert.equal(proved((l) => l.splice(-2)), true, "at the end");
  assert.equal(proved((l) => l.splice(at, parts)), true, "all of a divided line");
  assert.equal(proved((l) => l.splice(-3)), false, "one line fewer");
  assert.equal(
    proved((l) => l.splice(0, 2 + parts)),
    false,
    "a divided line counts as one line, not as its parts",
  );
  assert.equal(proved((l) => l.splice(0)), false, "none");
  for (let part = 0; part < parts; part++)
    assert.equal(proved((l) => l.splice(at + part, 1)), false, `part ${part}`);
  assert.equal(proved((l) => l.reverse()), false, "order");
  assert.equal(proved((l) => l.splice(0, 2, l[1]!, l[0]!)), false, "two swapped");
  assert.equal(proved((l) => l.splice(1, 1, l[0]!)), false, "one twice");
  assert.equal(proved((l) => (l[0]!.text = "Row alone")), false, "other text");
  assert.equal(proved((l) => l[0]!.lineVersion++), false, "other version");
  assert.equal(proved((l) => l[at]!.lineVersion++), false, "a part's version");
  assert.equal(
    proved((l) => (l[0]!.lineId = `0x${"77".repeat(32)}`)),
    false,
    "a line that was never published",
  );
});
