// The actual operator Karaoke socket with live audio: binary frames in, the
// operator's own ElevenLabs realtime connection out, routed to a simulated
// provider. Recognized words reach the scorer only through that provider path.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import {
  PAYMENT_GRACE_S,
  RECONNECT_WINDOW_S,
  songEndMs,
} from "../packages/protocol/payments.ts";
import type { KaraokeRecognizedWord } from "../packages/scoring/scoring.ts";
import { encodeKaraokeBinaryFrame } from "../packages/karaoke/binary-codec.ts";
import { KaraokeOperatorAudioClient } from "../packages/karaoke/operator-audio-client.ts";
import { post } from "../harness/karaoke-client.ts";
import { startChain, stopChain, type Chain } from "./payments-fixture.ts";
import {
  audioCommunity,
  sungAudioWords as sung,
  AUDIO_MANIFEST as manifest,
  AUDIO_LINES as ALL,
  finishAudioAttempt as finish,
  storedAudioWords as storedWords,
} from "./karaoke-audio-fixture.ts";

let evm: Chain;
before(async () => {
  evm = await startChain(19045);
});
after(async () => {
  await stopChain(evm);
});

test("provider-recognized words reach the scorer at their song times", async () => {
  const c = await audioCommunity(evm, "audio", [
    { words: sung(manifest, ALL) },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "assessed", "assessed", "assessed"],
    );
    const words = await storedWords(c, a);
    const expected = a.manifest.lines.flatMap((line) => line.words);
    assert.deepEqual(
      words.map((w) => w.text),
      expected.map((w) => w.text),
    );
    words.forEach((word, i) => {
      assert.ok(
        Math.abs(word.startMs - expected[i].startMs) <= 1,
        JSON.stringify([word, expected[i]]),
      );
      assert.ok(
        Math.abs(word.endMs - expected[i].endMs) <= 1,
        JSON.stringify([word, expected[i]]),
      );
    });
    const log = await c.simulator();
    assert.equal(log.minted, 1);
    assert.equal(log.streams.length, 1);
    assert.deepEqual(
      { ...log.streams[0].params, token: undefined },
      {
        model_id: "scribe_v2_realtime",
        audio_format: "pcm_16000",
        include_timestamps: "true",
        commit_strategy: "manual",
        enable_logging: "true",
        token: undefined,
      },
    );
    assert.equal(log.streams[0].chunks, 225);
    assert.ok(log.streams[0].commits >= 4, String(log.streams[0].commits));
  } finally {
    await c.dispose();
  }
});

test("learners cannot supply recognized words or failure marks", async () => {
  const c = await audioCommunity(evm, "refuse", [{ words: [] }]);
  try {
    const a = await c.attempt();
    a.socket.send({
      type: "words",
      words: [{ text: "sing", startMs: 200, endMs: 600 }],
    });
    assert.deepEqual(await a.socket.next(), {
      type: "error",
      code: "operator_transcription_only",
    });
    a.socket.send({ type: "provider_failed", lineIds: ["line-01"] });
    assert.deepEqual(await a.socket.next(), {
      type: "error",
      code: "operator_transcription_only",
    });
    assert.deepEqual(await storedWords(c, a), []);
  } finally {
    await c.dispose();
  }
});

test("a dropped provider stream reconnects and replays audio; its unacknowledged commit is unmeasured", async () => {
  const c = await audioCommunity(evm, "drop", [
    {
      words: sung(manifest, ["line-01"]),
      answerCommits: 1,
      dropAfterChunks: 50,
    },
    // The second stream starts where the replayed audio does, near song 5 s.
    { words: sung(manifest, ["line-03", "line-04"], 5000) },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 5000);
    // Establish that stream 1's drop at 5 s reached the relay before line-03
    // audio begins, so chunk 51 is buffered for stream 2 rather than lost.
    await c.waitForProviderChunks(50);
    for (let i = 0; i < 100; i++) {
      const relay = (await c.state(`audioRelay:${a.ticket.body.ticketId}`))[0]
        ?.value as { failedLineIds?: string[] } | undefined;
      if (relay?.failedLineIds?.includes("line-02")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await c.sing(a.socket, a, 5000, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "unmeasured", "assessed", "assessed"],
    );
    const log = await c.simulator();
    assert.equal(log.minted, 2);
    assert.equal(log.streams.length, 2);
    assert.ok(log.streams[1].chunks > 150, String(log.streams[1].chunks));
  } finally {
    await c.dispose();
  }
});

test("a terminal provider error leaves unmeasured lines unmeasured, never wrong", async () => {
  const c = await audioCommunity(evm, "terminal", [
    {
      words: sung(manifest, ["line-01"]),
      terminalAfterChunks: 30,
      terminalCode: "quota_exceeded",
    },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "unmeasured", "unmeasured", "unmeasured"],
    );
    assert.equal((await c.simulator()).minted, 1);
  } finally {
    await c.dispose();
  }
});

test("an operator without a speech credential measures nothing and calls no provider", async () => {
  const c = await audioCommunity(
    evm,
    "unconfigured",
    [{ words: sung(manifest, ALL) }],
    null,
  );
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["unmeasured", "unmeasured", "unmeasured", "unmeasured"],
    );
    assert.equal((await c.simulator()).minted, 0);
  } finally {
    await c.dispose();
  }
});

test("a seek drops words after the seek point and re-measures the replayed lines", async () => {
  // First pass: line 1 right, lines 2-3 wrong. The seek back to 2.5 s comes at
  // stream 7 s; the second pass sings lines 2-4 right.
  const secondPass = 7000 - 2500;
  const c = await audioCommunity(evm, "seek", [
    {
      words: [
        ...sung(manifest, ["line-01"]),
        ...sung(manifest, ["line-02", "line-03"], 0, "mumble"),
        ...sung(manifest, ["line-02", "line-03", "line-04"], -secondPass),
      ],
    },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 7000);
    a.socket.send({ type: "audio_seek", songMs: 2500 });
    await c.sing(a.socket, a, 2500, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "assessed", "assessed", "assessed"],
    );
    const words = await storedWords(c, a);
    assert.ok(
      !words.some((w) => w.text === "mumble"),
      JSON.stringify(words.map((w) => w.text)),
    );
    assert.deepEqual(
      words.map((w) => w.text),
      manifest.lines.flatMap((l) => l.words.map((w) => w.text)),
    );
    // The relay drops the same words, so its retained limit counts only these.
    const [snapshot] = await c.state(`audioRelay:${a.ticket.body.ticketId}`);
    assert.deepEqual(
      (snapshot?.value as { words: KaraokeRecognizedWord[] }).words.map(
        (w) => w.text,
      ),
      words.map((w) => w.text),
    );
  } finally {
    await c.dispose();
  }
});

test("a learner reconnect continues the same provider stream; regressed audio is refused", async () => {
  const c = await audioCommunity(evm, "rejoin", [
    { words: sung(manifest, ALL) },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 4500);
    // Sending on the old socket does not acknowledge server receipt. This case
    // claims uninterrupted audio, so establish delivery before replacing it.
    await c.waitForProviderChunks(45);
    const rejoined = await c.reconnect(a);
    assert.equal(rejoined.ready.resumed, true);
    await c.sing(rejoined, a, 4500, 22500);
    rejoined.ws.send(
      encodeKaraokeBinaryFrame({
        protocolVersion: 1,
        sessionId: a.ticket.body.ticketId,
        attemptId: a.start.body.attemptId,
        sequence: 1,
        type: "audio_chunk",
        chunkId: 1,
        pcm16: new ArrayBuffer(3200),
        sampleRate: 16000,
        songStartMs: 0,
        songEndMs: 100,
      }),
    );
    assert.deepEqual(await rejoined.next(), {
      type: "error",
      code: "sequence_out_of_order",
    });
    const result = await finish(c, a, rejoined);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "assessed", "assessed", "assessed"],
      JSON.stringify({
        words: await storedWords(c, a),
        relay: await c.state(`audioRelay:${a.ticket.body.ticketId}`),
        provider: await c.simulator(),
      }),
    );
    assert.equal((await c.simulator()).minted, 1);
  } finally {
    await c.dispose();
  }
});

test("a learner audio gap across reconnect is unmeasured while delivered lines still count", async () => {
  const c = await audioCommunity(evm, "learner-gap", [
    {
      words: [
        ...sung(manifest, ["line-01"]),
        // The provider's audio clock excludes the 2.5 seconds never delivered.
        ...sung(manifest, ["line-03", "line-04"], 2500),
      ],
    },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 2000);
    await c.waitForProviderChunks(20);
    const rejoined = await c.reconnect(a);
    // Audio for [2000, 4500) is lost during connection replacement.
    await c.sing(rejoined, a, 4500, 22500);
    await c.waitForProviderChunks(200);
    const result = await finish(c, a, rejoined);
    assert.deepEqual(
      result.lines.map((line) => line.status),
      ["assessed", "unmeasured", "assessed", "assessed"],
    );
    assert.equal(result.lines[1].scoreBps, null);
    assert.equal((await c.simulator()).minted, 1);
    assert.deepEqual(
      (await storedWords(c, a)).map((word) => word.text),
      manifest.lines
        .filter((line) => line.lineId !== "line-02")
        .flatMap((line) => line.words.map((word) => word.text)),
    );
  } finally {
    await c.dispose();
  }
});

test("missing leading learner audio is unmeasured before the first provider frame", async () => {
  let phase = "create_workers";
  const c = await audioCommunity(evm, "leading-gap", [
    {
      words: sung(manifest, ["line-03", "line-04"], 4500),
    },
  ]).catch((cause) => {
    throw new Error(`leading_audio_fixture:${phase}`, { cause });
  });
  let failure: Error | undefined;
  try {
    phase = "open_attempt";
    const a = await c.attempt();
    phase = "purchase_segments";
    await c.payAll(a);
    phase = "drop_leading_audio";
    await c.sing(a.socket, a, 0, 4500, { drop: true });
    phase = "send_remaining_audio";
    await c.sing(a.socket, a, 4500, 22500);
    phase = "wait_for_provider_delivery";
    await c.waitForProviderChunks(180);
    phase = "finish_and_read_result";
    const result = await finish(c, a);
    phase = "assert_outcomes";
    assert.deepEqual(
      result.lines.map((line) => line.status),
      ["unmeasured", "unmeasured", "assessed", "assessed"],
    );
    assert.ok(result.lines.slice(0, 2).every((line) => line.scoreBps === null));
    phase = "read_provider_count";
    assert.equal((await c.simulator()).minted, 1);
  } catch (cause) {
    failure = new Error(`leading_audio_fixture:${phase}`, { cause });
    throw failure;
  } finally {
    try {
      await c.dispose();
    } catch (cause) {
      if (failure)
        throw new AggregateError(
          [failure, cause],
          "leading_audio_fixture:cleanup_after_failure",
        );
      throw new Error("leading_audio_fixture:cleanup", { cause });
    }
  }
});

test("a fresh page capture client resumes the Worker audio cursor without rejected leading frames", async () => {
  const c = await audioCommunity(evm, "fresh-page", [
    { words: sung(manifest, ALL) },
  ]);
  let client: KaraokeOperatorAudioClient | undefined;
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 4500);
    await c.waitForProviderChunks(45);
    const rejoined = await c.reconnect(a);
    const messages: Record<string, unknown>[] = [];
    const errors: string[] = [];
    client = new KaraokeOperatorAudioClient({
      ticketId: a.ticket.body.ticketId,
      openSocket: () => ({
        send: (data) => rejoined.ws.send(data),
        close: (code, reason) => rejoined.ws.close(code, reason),
        addEventListener(
          type: "message" | "close" | "error",
          listener: (event: any) => void,
        ) {
          rejoined.ws.addEventListener(type, listener);
          // openAttempt already consumed this real, authenticated ready packet.
          // Deliver that exact packet to the freshly constructed browser client.
          if (type === "message")
            queueMicrotask(() =>
              listener({ data: JSON.stringify(rejoined.ready) }),
            );
        },
      }),
      onMessage: (message) => messages.push(message),
      onError: (error) => errors.push(error.code),
    });
    client.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    client.setCaptureAnchor({ captureMs: 0, songMs: 4500, playbackRate: 1 });
    client.pushAudio(new ArrayBuffer(3200), 100);
    let sequence = 0;
    for (let i = 0; i < 100; i++) {
      const [row] = await c.state(`audioRelay:${a.ticket.body.ticketId}`);
      sequence = (row?.value as { lastSequence: number }).lastSequence;
      if (
        sequence === 46 ||
        errors.length ||
        messages.some((m) => m.type === "error")
      )
        break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(sequence, 46, JSON.stringify({ messages, errors }));
    const log = await c.waitForProviderChunks(46);
    assert.equal(log.minted, 1);
    assert.deepEqual(errors, []);
    assert.equal(
      messages.some((m) => m.type === "error"),
      false,
    );
  } finally {
    client?.close();
    await c.dispose();
  }
});

test("commits the provider never acknowledges time out as unmeasured lines", async () => {
  const c = await audioCommunity(evm, "silent-provider", [
    { words: sung(manifest, ALL), ignoreCommits: true },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["unmeasured", "unmeasured", "unmeasured", "unmeasured"],
    );
    assert.deepEqual(await storedWords(c, a), []);
  } finally {
    await c.dispose();
  }
});

test("words count when the song-end timer ends the take before the learner finishes", async () => {
  // In real time the operator's timer ends the take at the song's end, often
  // during the instrumental's outro, before the learner's finish arrives.
  const c = await audioCommunity(evm, "timer-first", [
    { words: sung(manifest, ALL) },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    // Audio stops after the last word but before the last line's end, so that
    // line is committed only by the learner's finish, after the timer.
    await c.sing(a.socket, a, 0, 21800);
    const ticketId = a.ticket.body.ticketId,
      ended = async () =>
        (
          (await c.state(`attempt:${ticketId}`))[0]?.value as {
            ended?: { status: string } | null;
          }
        ).ended;
    // Earlier lines reached the scorer while the take was still being sung.
    assert.ok((await storedWords(c, a)).length > 0);
    await c.at(
      a.start.body.startedAt + Math.ceil(songEndMs(a.manifest) / 1000) + 1,
    );
    assert.equal((await ended())?.status, "completed");
    a.socket.send({ type: "finish" });
    const expected = a.manifest.lines.flatMap((line) => line.words);
    for (let i = 0; i < 100; i++) {
      if ((await storedWords(c, a)).length === expected.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await c.at(c.now() + PAYMENT_GRACE_S);
    const result = await c.result(ticketId);
    assert.equal(result.status, 200, JSON.stringify(result.value));
    assert.deepEqual(
      result.value.body.lines.map((l) => l.status),
      ["assessed", "assessed", "assessed", "assessed"],
    );
    assert.deepEqual(
      (await storedWords(c, a)).map((w) => w.text),
      expected.map((w) => w.text),
    );
  } finally {
    await c.dispose();
  }
});

test("a seek after the provider gave up leaves its lines unmeasured, never silent", async () => {
  // Without a credential the relay gives up on every line at the first frame.
  const c = await audioCommunity(
    evm,
    "gave-up-seek",
    [{ words: sung(manifest, ALL) }],
    null,
  );
  try {
    const a = await c.attempt();
    await c.payAll(a);
    await c.sing(a.socket, a, 0, 3000);
    a.socket.send({ type: "audio_seek", songMs: 0 });
    await c.sing(a.socket, a, 0, 22500);
    const result = await finish(c, a);
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["unmeasured", "unmeasured", "unmeasured", "unmeasured"],
    );
  } finally {
    await c.dispose();
  }
});

test("a transcript that returns after the learner's socket closed still counts", async () => {
  // The provider answers each commit 0.8 s late, well inside the relay's 2 s
  // acknowledgement limit; the learner leaves at once.
  const c = await audioCommunity(evm, "late-transcript", [
    { words: sung(manifest, ALL), commitDelayMs: 800 },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    const leftAt = c.now();
    await c.sing(a.socket, a, 0, 4500);
    a.socket.close();
    const heard = a.manifest.lines
      .filter((l) => l.lineId === "line-01" || l.lineId === "line-02")
      .flatMap((l) => l.words.map((w) => w.text));
    for (let i = 0; i < 60; i++) {
      if ((await storedWords(c, a)).length >= heard.length) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.deepEqual(
      (await storedWords(c, a)).map((w) => w.text),
      heard,
    );
    // The learner never returns: the take ends after the reconnect window.
    await c.at(leftAt + RECONNECT_WINDOW_S + 1);
    await c.at(c.now() + PAYMENT_GRACE_S);
    const result = await c.result(a.ticket.body.ticketId);
    assert.equal(result.status, 200, JSON.stringify(result.value));
    assert.equal(result.value.body.status, "abandoned");
    assert.deepEqual(
      result.value.body.lines.map((l) => l.status),
      ["assessed", "assessed", "unattempted", "unattempted"],
    );
  } finally {
    await c.dispose();
  }
});

test("the ticket's participant is the member whose daily speech limit applies", async () => {
  const c = await audioCommunity(
    evm,
    "member-limit",
    [{ words: [] }, { words: [] }],
    undefined,
    {
      speechAdmission: JSON.stringify({
        communityId: "0x" + "a".repeat(64),
        keyGeneration: "fixture-1",
        dailyUnits: 10,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 0,
        perAccountDailyUnits: 1,
      }),
    },
  );
  try {
    let latest: Awaited<ReturnType<typeof c.attempt>>;
    const take = async (index: number) => {
      const a = (latest = await c.attempt(index));
      await c.sing(a.socket, a, 0, 300);
      const id = a.ticket.body.ticketId;
      for (let i = 0; i < 200; i++) {
        const streams = await c.state(`karaokeSpeechDispatch:karaoke:${id}:`),
          relay = (await c.state(`audioRelay:${id}`))[0]?.value as
            | { terminal: unknown }
            | undefined;
        if (streams.some((s) => (s.value as { outcome: string }).outcome === "succeeded"))
          return "started";
        if (relay?.terminal) {
          // The learner's own connection says why, once.
          for (let n = 0; n < 20; n++) {
            const frame = (await a.socket.next()) as { type: string; code?: string };
            if (frame.type === "error") return frame.code;
          }
          return "silent";
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return "undecided";
    };
    assert.equal(await take(5), "started");
    // A member has one open ticket at a time. The first take ends, and the
    // member's own session hands in its signed result, which closes the ticket.
    const first = latest!;
    await finish(c, first);
    const handedIn = await post<{ error?: string }>(
      c.runtime.mf,
      "community",
      "/qualify",
      { result: (await c.result(first.ticket.body.ticketId)).value },
      first.session,
    );
    assert.deepEqual([handedIn.status, handedIn.value.error], [400, "not_qualified"]);
    assert.equal(await take(5), "speech_member_daily_limit_reached");
    assert.equal((await c.simulator()).minted, 1);
    assert.equal(await take(6), "started");
    assert.equal((await c.simulator()).minted, 2);
  } finally {
    await c.dispose();
  }
});

// The member's own limit, and the community's day outside what is kept for Study.
for (const [code, dailyUnits, perAccountDailyUnits] of [
  ["speech_member_daily_limit_reached", 10, 1],
  ["speech_budget_exhausted", 2, 2],
] as const)
test(`${code} when the stream reconnects during a pause is told at once, and once`, async () => {
  const c = await audioCommunity(
    evm,
    `paused-limit-${dailyUnits}`,
    [{ words: [], dropAfterChunks: 3 }],
    undefined,
    {
      speechAdmission: JSON.stringify({
        communityId: "0x" + "a".repeat(64),
        keyGeneration: "fixture-1",
        dailyUnits,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 0,
        perAccountDailyUnits,
      }),
    },
  );
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 300);
    a.socket.send({ type: "audio_pause" });
    // No more audio is sent. The stream dropped and its replacement was refused.
    assert.deepEqual(await a.socket.next(), {
      type: "error",
      code,
    });
    // Singing again does not repeat it: the next answer is to the later frame.
    await c.sing(a.socket, a, 300, 500);
    a.socket.send({ type: "words" });
    assert.deepEqual(await a.socket.next(), {
      type: "error",
      code: "operator_transcription_only",
    });
    assert.equal((await c.simulator()).minted, 1);
  } finally {
    await c.dispose();
  }
});
