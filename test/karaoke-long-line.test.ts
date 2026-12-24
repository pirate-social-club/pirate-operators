/** How one long line can cost a song its Karaoke, or its results their meaning,
 * written before the change:
 * 1. A word stretched over silence, or a line that is really long, makes the
 *    whole song unavailable.
 * 2. The words are cut or divided differently from one read to the next, so a
 *    ticket names a manifest that is no longer served.
 * 3. A line that always fitted changes, and with it results already recorded.
 * 4. A part passes for the whole line, or a word is lost between two parts.
 * 5. Whoever checks a result against the published post refuses divided lines,
 *    or accepts parts that do not make up the published line.
 * The application, the operator and the alignment operation are the real ones;
 * the provider, the chain that holds the post and IPFS are stand-ins. */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  expectedKaraoke,
  firstSongFixture,
  karaokeLive,
} from "../harness/karaoke-live.ts";
import { alignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import { createLyrics } from "../packages/community/lyric-manifest.ts";
import { linesOfPublished } from "../packages/karaoke/long-lines.ts";
import { publishedKaraokeManifest } from "../packages/karaoke/published-manifest.ts";
import {
  DEFAULT_ALIGNMENT,
  simulatedAlignment,
  type SimulatedAlignment,
} from "../harness/karaoke-elevenlabs-simulator.ts";
import { accounts } from "../harness/runtime.ts";
import { digest } from "../packages/protocol/index.ts";
import type { KaraokeManifest } from "../packages/protocol/payments.ts";
import { sourceAuthenticator } from "../packages/records/source-authentication.ts";
import { startChain, stopChain, type Chain } from "./payments-fixture.ts";

let evm: Chain;
before(async () => {
  evm = await startChain(19247);
});
after(async () => {
  await stopChain(evm);
});

const STEM_MS = 180000;
const LAST = "Just play those good old jazzin' baby blues all night and day";
const LONG = "For when the band starts jazzin', peaches shivers on the tree";

/** Gives every word of one line its length, and some of its spaces another. */
function sung(
  text: string,
  wordMs: (index: number) => number,
  pauses: Record<number, number> = {},
) {
  const lasting: Record<number, number> = {};
  let place = firstSongFixture.lyrics.sourceText.indexOf(text);
  assert.ok(place >= 0);
  text.split(" ").forEach((word, index) => {
    const end = place + word.length;
    lasting[end - 1] =
      wordMs(index) - (word.length - 1) * DEFAULT_ALIGNMENT.charMs;
    if (pauses[index] !== undefined) lasting[end] = pauses[index]!;
    place = end + 1;
  });
  return lasting;
}

const path = `/api/public/posts/${firstSongFixture.postId}/karaoke`;
async function timedSong(lasting: Record<number, number>) {
  const alignment: SimulatedAlignment = { ...DEFAULT_ALIGNMENT, lasting };
  const live = await karaokeLive({
    evm,
    now: 1800000000,
    streams: [],
    alignment,
    stemMs: STEM_MS,
  });
  try {
    await live.publish();
    const aligned = await live.align();
    assert.equal(aligned.value.state, "complete", JSON.stringify(aligned.value));
    const timed = await live.get<KaraokeManifest>(null, path);
    assert.equal(timed.status, 200, JSON.stringify(timed.value));
    return { live, manifest: timed.value };
  } catch (error) {
    await live.dispose();
    throw error;
  }
}
/** A learner gets a ticket for exactly what the public route serves. */
async function ticketed(
  live: Awaited<ReturnType<typeof karaokeLive>>,
  manifest: KaraokeManifest,
) {
  const session = await live.signIn(accounts[5]!);
  const reserved = await live.post<{
    ticket: { body: { manifestSha256: string; maxPaidSegments: number } };
  }>(session, "/api/karaoke/tickets", { postId: firstSongFixture.postId });
  assert.equal(reserved.status, 200, JSON.stringify(reserved.value));
  assert.equal(reserved.value.ticket.body.manifestSha256, digest(manifest));
  assert.equal(
    reserved.value.ticket.body.maxPaidSegments,
    manifest.lines.length,
  );
  assert.deepEqual((await live.get(null, path)).value, manifest);
}

test("a last word of 11.5 s in a line of 17.7 s ends where a voice would", async () => {
  // Eleven words and as many spaces take 6.2 s, as measured on a real song.
  const { live, manifest } = await timedSong(
    sung(LAST, (i) => (i < 10 ? 518 : i === 10 ? 525 : 11500)),
  );
  try {
    const plain = await expectedKaraoke(DEFAULT_ALIGNMENT, STEM_MS),
      line = manifest.lines.at(-1)!;
    // Every other line is what it was, and this one keeps its published ID.
    assert.deepEqual(manifest.lines.slice(0, -1), plain.lines.slice(0, -1));
    assert.equal(line.lineId, plain.lines.at(-1)!.lineId);
    assert.equal(line.text, LAST);
    assert.equal(line.endMs - line.startMs, 6200 + 3000);
    assert.equal(line.words.at(-1)!.endMs, line.endMs);
    await ticketed(live, manifest);
  } finally {
    await live.dispose();
  }
});

test("a line that is really long is divided at its pause, and its parts prove the line", async () => {
  const { live, manifest } = await timedSong(
    sung(LONG, () => 1400, { 5: 900 }),
  );
  try {
    const plain = await expectedKaraoke(DEFAULT_ALIGNMENT, STEM_MS),
      at = plain.lines.findIndex((line) => line.text === LONG),
      parts = manifest.lines.slice(at, at + 2);
    assert.equal(manifest.lines.length, plain.lines.length + 1);
    assert.deepEqual(
      parts.map((part) => part.text),
      ["For when the band starts jazzin',", "peaches shivers on the tree"],
    );
    assert.equal(parts[1]!.startMs - parts[0]!.endMs, 900);
    const ids = manifest.lines.map((line) => line.lineId);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(!ids.includes(plain.lines[at]!.lineId), "no part is the line");
    assert.deepEqual(
      manifest.lines.slice(0, at),
      plain.lines.slice(0, at),
    );
    await ticketed(live, manifest);

    const reads = live.ports.publicReads!,
      authentic = sourceAuthenticator({
        client: reads.client,
        posts: reads.profile,
        head: 101n,
        history: [live.config],
        transport: reads.transport,
      }),
      changed = (change: (lines: KaraokeManifest["lines"]) => void) => {
        const copy = structuredClone(manifest);
        change(copy.lines);
        return authentic(copy);
      };
    assert.equal(await authentic(manifest), true);
    assert.equal(await authentic(plain), true);
    // Whole lines may be left out, up to a quarter of the published ones.
    const quarter = Math.floor(plain.lines.length / 4);
    assert.ok(quarter >= 1 && at >= quarter + 1);
    assert.equal(await changed((l) => l.splice(0, quarter)), true);
    assert.equal(await changed((l) => l.splice(0, quarter + 1)), false);
    // A part left out, twice, in the wrong order or with other words.
    assert.equal(await changed((l) => l.splice(at, 1)), false);
    assert.equal(await changed((l) => l.splice(at + 1, 1)), false);
    assert.equal(await changed((l) => l.splice(at, 0, l[at]!)), false);
    assert.equal(
      await changed((l) => l.splice(at, 2, l[at + 1]!, l[at]!)),
      false,
    );
    assert.equal(
      await changed((l) => {
        l[at]!.text = "For when the band";
      }),
      false,
    );
    assert.equal(
      await changed((l) => {
        l[at]!.lineId = plain.lines[at]!.lineId;
      }),
      false,
    );
    // Words that are not the part's text: a number, others, or a cut word.
    const incomplete = await changed((l) => {
      l.splice(at + 1, 1);
      (l[at] as { text: unknown }).text = 5;
    });
    assert.equal(incomplete, false);
    assert.equal(
      await changed((l) => {
        (l[at] as { text: unknown }).text = [l[at]!.text];
      }),
      false,
    );
    assert.equal(
      await changed((l) => {
        l[at]!.words[0]!.text = "Four";
      }),
      false,
    );
    assert.equal(
      await changed((l) => {
        l[at]!.words[0]!.text += l[at]!.words[1]!.text;
        l[at]!.words[1]!.text = "";
      }),
      false,
    );
  } finally {
    await live.dispose();
  }
});

test("a divided line that carries a label is still the published line", () => {
  const { chainId, postsContract, communityId, postId } =
      firstSongFixture.lyrics,
    lyrics = createLyrics(
      { chainId, postsContract, communityId, postId },
      `[Chorus x2] ${LONG}`,
      "en",
    ),
    answer = simulatedAlignment(lyrics.sourceText, {
      ...DEFAULT_ALIGNMENT,
      charMs: 250,
    }),
    [label, times, ...words] = answer.words;
  // The provider times a whole label as one word, with its space.
  const response = {
      ...answer,
      words: [{ ...label!, text: "[Chorus x2]", end: times!.end }, ...words],
    },
    manifest = publishedKaraokeManifest(
      lyrics,
      alignmentResult(response, lyrics, 60000),
      10000,
    );
  assert.ok(manifest.lines.length > 1);
  assert.equal(manifest.lines[0]!.words[0]!.text, "[Chorus x2]");
  assert.equal(linesOfPublished(lyrics.lines, manifest.lines), true);
  const other = structuredClone(manifest.lines);
  other[0]!.words[0]!.text = "[Chorus x3]";
  assert.equal(linesOfPublished(lyrics.lines, other), false);
});
