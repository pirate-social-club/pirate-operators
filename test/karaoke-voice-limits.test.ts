// Behavioral integration checks for Karaoke per-take audio length and rate
// limits. Every case drives the real operator Durable Object, WebSocket
// handler, relay and ElevenLabs simulator on the deterministic virtual clock so
// results never wait in real time or depend on machine speed.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { songEndMs } from "../packages/protocol/payments.ts";
import { encodeKaraokeBinaryFrame } from "../packages/karaoke/binary-codec.ts";
import { startChain, stopChain, type Chain } from "./payments-fixture.ts";
import {
  AUDIO_MANIFEST,
  audioCommunity,
  finishAudioAttempt,
  sungAudioWords,
} from "./karaoke-audio-fixture.ts";

let evm: Chain;
before(async () => {
  evm = await startChain(19091);
});
after(async () => {
  await stopChain(evm);
});

const frameBytes = (
  ticketId: string,
  attemptId: string,
  sequence: number,
  durationMs: number,
  songStartMs: number,
  songEndMsValue: number,
) =>
  encodeKaraokeBinaryFrame({
    protocolVersion: 1,
    sessionId: ticketId,
    attemptId,
    sequence,
    type: "audio_chunk",
    chunkId: sequence,
    pcm16: new ArrayBuffer(durationMs * 32),
    sampleRate: 16000,
    songStartMs,
    songEndMs: songEndMsValue,
  });

async function expectAudioError(
  socket: {
    send(value: unknown): void;
    next(): Promise<Record<string, unknown>>;
  },
  expected: string,
): Promise<void> {
  // Follow the audio frame with a control frame that always elicits an error
  // reply, so missing rejection fails immediately instead of waiting on a timer.
  socket.send({ type: "words" });
  const errors: string[] = [];
  for (let i = 0; i < 30; i++) {
    const frame = await socket.next();
    if (frame.type !== "error") continue;
    const code = String(frame.code);
    if (code === "operator_transcription_only") break;
    errors.push(code);
  }
  assert.deepEqual(errors, [expected]);
}

test("faster-than-real-time bursts stop after the reserve and stay bounded across reconnect and restart", async () => {
  const c = await audioCommunity(
    evm,
    "rate-limit",
    [{ words: [] }, { words: [] }],
    undefined,
    { serviceMode: "internal" },
  );
  try {
    const a = await c.attempt();
    const ticketId = a.ticket.body.ticketId;
    const attemptId = a.start.body.attemptId;
    let seq = 0;
    const sendMs = (
      socket: { ws: { send(data: ArrayBuffer): void } },
      durationMs: number,
      startMs = 0,
      endMs = 0,
    ) => {
      seq += 1;
      socket.ws.send(
        frameBytes(ticketId, attemptId, seq, durationMs, startMs, endMs),
      );
    };

    // Two 5-second frames fill the 10-second reserve at elapsed = 0.
    sendMs(a.socket, 5_000, 0, 0);
    sendMs(a.socket, 5_000, 0, 0);
    await c.waitForProviderChunks(2);

    // One more 100 ms frame at elapsed = 0 exceeds the rate reserve and never reaches the provider.
    sendMs(a.socket, 100, 0, 0);
    await expectAudioError(a.socket, "audio_rate_exceeded");
    const beforeAdvance = await c.simulator();
    assert.equal(
      beforeAdvance.streams.reduce((sum, s) => sum + s.audioMs, 0),
      10_000,
    );

    // Reconnecting on a fresh socket does not reset the rate budget.
    const rejoined = await c.reconnect(a);
    sendMs(rejoined, 100, 0, 0);
    await expectAudioError(rejoined, "audio_rate_exceeded");

    // Advancing the take clock by 4 seconds allows a 4-second catch-up burst, no more.
    await c.at(a.start.body.startedAt + 4);
    sendMs(rejoined, 4_000, 0, 0);
    await c.waitForProviderChunks(3);
    sendMs(rejoined, 100, 0, 0);
    await expectAudioError(rejoined, "audio_rate_exceeded");
    const beforeRestart = await c.simulator();
    assert.equal(
      beforeRestart.streams.reduce((sum, s) => sum + s.audioMs, 0),
      14_000,
    );

    // Restarting the operator preserves sent audio accounting across restore
    // and never opens a fresh provider stream for a refused burst frame.
    await c.restart();
    const afterRestart = await c.reconnect(a);
    sendMs(afterRestart, 100, 0, 0);
    await expectAudioError(afterRestart, "audio_rate_exceeded");

    const afterRestartLog = await c.simulator();
    assert.equal(afterRestartLog.minted, 0);
    assert.equal(
      afterRestartLog.streams.reduce((sum, s) => sum + s.audioMs, 0),
      0,
    );
  } finally {
    await c.dispose();
  }
});

test("total audio per take never exceeds song length plus grace, even after seeking back", async () => {
  const c = await audioCommunity(
    evm,
    "length-limit",
    [{ words: [] }],
    undefined,
    { serviceMode: "internal" },
  );
  try {
    const a = await c.attempt();
    const ticketId = a.ticket.body.ticketId;
    const attemptId = a.start.body.attemptId;
    const songLengthMs = songEndMs(a.manifest);
    const maxAudioMs = songLengthMs + 5_000;

    // Move near the song end so rate allowance (21 s + 10 s = 31 s) exceeds total cap (27 s).
    await c.at(a.start.body.startedAt + Math.ceil(songLengthMs / 1000) - 1);

    let seq = 0;
    let sentMs = 0;
    const push = (durationMs: number, songStart: number, songEnd: number) => {
      seq += 1;
      a.socket.ws.send(
        frameBytes(ticketId, attemptId, seq, durationMs, songStart, songEnd),
      );
    };

    // Send 10 seconds, seek back to 0, then fill right up to songLengthMs + 5 s.
    push(5_000, 0, 5_000);
    push(5_000, 5_000, 10_000);
    sentMs += 10_000;
    a.socket.send({ type: "audio_seek", songMs: 0 });
    while (sentMs < maxAudioMs) {
      const chunkMs = Math.min(5_000, maxAudioMs - sentMs);
      push(chunkMs, 0, chunkMs);
      sentMs += chunkMs;
    }
    await c.waitForProviderChunks(seq);

    // One more 100 ms frame past song length + 5 s is refused and never forwarded.
    push(100, 0, 100);
    await expectAudioError(a.socket, "audio_duration_exceeded");
    const log = await c.simulator();
    assert.equal(
      log.streams.reduce((sum, s) => sum + s.audioMs, 0),
      maxAudioMs,
    );
  } finally {
    await c.dispose();
  }
});

test("an honest singer on a slow connection with stalls and reconnect finishes with every line assessed", async () => {
  const c = await audioCommunity(evm, "slow-phone", [
    {
      words: [
        ...sungAudioWords(AUDIO_MANIFEST, ["line-01", "line-02", "line-03"]),
        // The real browser drops [12_000, 15_000) during a disconnect and never
        // replays it, so line-04 arrives 3 s earlier on the provider clock.
        ...sungAudioWords(AUDIO_MANIFEST, ["line-04"], 3_000),
      ],
    },
  ]);
  try {
    const a = await c.attempt();
    await c.payAll(a);
    const ticketId = a.ticket.body.ticketId;
    const attemptId = a.start.body.attemptId;
    let seq = 0;
    const sendRange = async (
      socket: { ws: { send(data: ArrayBuffer): void } },
      fromMs: number,
      toMs: number,
    ) => {
      for (let ms = fromMs; ms < toMs; ms += 100) {
        seq += 1;
        socket.ws.send(frameBytes(ticketId, attemptId, seq, 100, ms, ms + 100));
      }
      await c.waitForProviderChunks(seq);
    };

    // Sings normally 0..4 s, stalls 8 s on a slow line, then flushes 4..12 s at once.
    await sendRange(a.socket, 0, 4_000);
    await c.at(a.start.body.startedAt + 12);
    await sendRange(a.socket, 4_000, 12_000);

    // Connection drops at 12 s and reconnects 3 s later; sound from the gap
    // [12_000, 15_000) is lost, matching KaraokeOperatorAudioClient, and the
    // singer resumes at 15 s through song end.
    a.socket.ws.close();
    for (let i = 0; i < 100; i++) {
      const row = (await c.state(`attempt:${ticketId}`))[0].value as {
        disconnectedAt: number | null;
      };
      if (row.disconnectedAt !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
      if (i === 99) assert.fail("socket_close_not_processed");
    }
    await c.at(a.start.body.startedAt + 15);
    const rejoined = await c.reconnect(a);
    assert.equal(rejoined.ready.resumed, true);
    assert.equal(rejoined.ready.audioSequence, seq);
    await c.at(a.start.body.startedAt + 21);
    await sendRange(rejoined, 15_000, 22_500);

    const log = await c.simulator();
    assert.equal(
      log.streams.reduce((sum, s) => sum + s.audioMs, 0),
      19_500,
    );
    const result = await finishAudioAttempt(c, a, rejoined);
    assert.equal(result.status, "completed");
    assert.deepEqual(
      result.lines.map((l) => l.status),
      ["assessed", "assessed", "assessed", "assessed"],
    );
  } finally {
    await c.dispose();
  }
});
