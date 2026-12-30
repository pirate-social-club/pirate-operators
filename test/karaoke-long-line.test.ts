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
 * 6. A drawing refuses a song's results because a line without a length is
 *    missing, or accepts a result without any other line, which could be one
 *    that was sung badly.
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
import { hashJson } from "../packages/community/common.ts";
import type { AlignmentResult } from "../packages/alignment/elevenlabs-response.ts";
import { liveRewardSources } from "../services/reward-sources.ts";
import { rewardHash, rewardTestProfile } from "./manual-rewards-fixture.ts";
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
    now: Math.max(1800000000, Math.floor(Date.now() / 1000)),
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

test("a drawing misses exactly the lines that the song's own timing gives no length", async () => {
  const plain = await expectedKaraoke(DEFAULT_ALIGNMENT, STEM_MS),
    { sourceText } = firstSongFixture.lyrics,
    [one, two, sungLine, other] = plain.lines.filter(
      (line) => sourceText.split(line.text).length === 2,
    ),
    lasting: Record<number, number> = {};
  for (const { text } of [one!, two!])
    for (let i = 0, from = sourceText.indexOf(text); i < text.length; i++)
      lasting[from + i] = 0;
  const { live, manifest } = await timedSong(lasting);
  try {
    const reads = live.ports.publicReads!,
      without = (from: KaraokeManifest, ...ids: string[]): KaraokeManifest => ({
        ...from,
        lines: from.lines.filter((line) => !ids.includes(line.lineId)),
      }),
      source = {
        schema: "pirate.reward-result-source/1" as const,
        contract: live.config.learningRecords.toLowerCase(),
        codeHash: rewardHash(903),
        fromBlock: "1",
        grader: rewardTestProfile.operatorWallet,
        karaokePolicy: rewardHash(910),
        studyPolicy: rewardHash(911),
      },
      block = (number: bigint) => ({
        number,
        timestamp: number,
        hash: rewardHash(Number(number)),
      });
    /** What the drawing's own check says about a result's manifest. */
    const counts = async (result: KaraokeManifest) => {
      const verdicts: boolean[] = [];
      await liveRewardSources({
        db: live.db,
        profile: {
          ...rewardTestProfile,
          mode: "live-testnet",
          resultSourceHash: hashJson(source),
        },
        sources: new Map([[hashJson(source), source]]),
        config: live.config,
        reads: {
          ...reads,
          client: {
            ...reads.client,
            getBlock: async (q: { blockNumber?: bigint }) =>
              block(q.blockNumber ?? 101n),
          } as never,
        },
        readResults: async (_, ports) => {
          verdicts.push(await ports.authenticateKaraoke!(result));
          return [];
        },
      }).qualifiers({
        offerId: "offer_line_01",
        drawingId: "1",
        songKey: rewardHash(500),
        opensAt: 50_000,
        cutoffAt: 101_000,
        purchaseHash: rewardHash(1),
        ticketIds: ["1"],
      });
      assert.equal(verdicts.length, 1);
      return verdicts[0]!;
    };
    assert.deepEqual(
      manifest.lines.map((line) => line.lineId),
      without(plain, one!.lineId, two!.lineId).lines.map((line) => line.lineId),
    );
    assert.equal(await counts(manifest), true);
    assert.equal(await counts(without(manifest, sungLine!.lineId)), false, "one too many");
    assert.equal(await counts(without(plain, one!.lineId)), false, "one too few");
    assert.equal(await counts(plain), false, "none missing");
    assert.equal(
      await counts(without(plain, sungLine!.lineId, other!.lineId)),
      false,
      "as many, but sung ones",
    );
    // A public reader has no stored timing, so for it a line is missing.
    const inPublic = sourceAuthenticator({
      client: reads.client,
      posts: reads.profile,
      head: 101n,
      history: [live.config],
      transport: reads.transport,
    });
    assert.equal(await inPublic(manifest), false);

    const saved = (await live.db
        .prepare("SELECT request_json,result_json FROM song_alignments")
        .first<{ request_json: string; result_json: string }>())!,
      store = (state: string, request: string, result: string | null) =>
        live.db
          .prepare(
            "UPDATE song_alignments SET state=?,request_json=?,result_json=?",
          )
          .bind(state, request, result)
          .run();
    // Words corrected since, all of them timed, change nothing for this result.
    await live.db
      .prepare(
        `INSERT INTO song_alignments(operation_id,community_id,post_id,lyrics_revision,
        grant_hash,request_hash,request_json,state,response_json,result_json)
        SELECT 'later',community_id,post_id,lyrics_revision+1,grant_hash,request_hash,
        request_json,state,response_json,'{"mode":"word","words":[]}' FROM song_alignments`,
      )
      .run();
    assert.equal(await counts(manifest), true, "the revision that was sung");
    await live.db
      .prepare("DELETE FROM song_alignments WHERE operation_id='later'")
      .run();

    // Three quarters must remain, whatever the timing says.
    const quarter = Math.floor(plain.lines.length / 4);
    for (const [missing, counted] of [
      [quarter, true],
      [quarter + 1, false],
    ] as const) {
      const ids = plain.lines.slice(0, missing).map((line) => line.lineId),
        timing = JSON.parse(saved.result_json) as AlignmentResult;
      for (const word of timing.words)
        if (ids.includes(word.lineId)) word.startMs = word.endMs = 0;
        else word.endMs = Math.max(word.endMs, word.startMs + 1);
      await store("complete", saved.request_json, JSON.stringify(timing));
      assert.equal(await counts(without(plain, ...ids)), counted, `${missing} missing`);
    }
    // No timing, or one that was made for other words: no line may be missing.
    const otherWords = JSON.parse(saved.request_json) as {
      intent: { lyricsSha256: string };
    };
    otherWords.intent.lyricsSha256 = rewardHash(5);
    for (const [state, request, result] of [
      ["unavailable", saved.request_json, null],
      ["complete", JSON.stringify(otherWords), saved.result_json],
    ] as const) {
      await store(state, request, result);
      assert.equal(await counts(manifest), false, state);
      assert.equal(await counts(plain), true, state);
    }
    await live.db.prepare("DELETE FROM song_alignments").run();
    assert.equal(await counts(manifest), false, "never timed");
  } finally {
    await live.dispose();
  }
});
