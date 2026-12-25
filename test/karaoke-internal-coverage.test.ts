import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { startChain, stopChain, type Chain } from "./payments-fixture.ts";
import {
  audioCommunity,
  AUDIO_MANIFEST,
  sungAudioWords,
  storedAudioWords,
} from "./karaoke-audio-fixture.ts";
import {
  PAYMENT_GRACE_S,
  RECONNECT_WINDOW_S,
  songEndMs,
} from "../packages/protocol/payments.ts";
import type { KaraokeRelaySnapshot } from "../packages/karaoke/audio-relay.ts";
import type { SimulatedStream } from "../harness/karaoke-elevenlabs-simulator.ts";
import {
  INTERNAL_COMPLETION_GRACE_S,
  type Attempt as StoredAttempt,
} from "../services/karaoke-result.ts";
let evm: Chain;
before(async () => {
  evm = await startChain(19079);
});
after(async () => {
  await stopChain(evm);
});
const internal = (label: string, streams: SimulatedStream[]) =>
  audioCommunity(evm, label, streams, undefined, { serviceMode: "internal" });
type C = Awaited<ReturnType<typeof internal>>;
type A = Awaited<ReturnType<C["attempt"]>>;
async function resolved(c: C, a: A, ms: number) {
  for (let i = 0; i < 100; i++) {
    const r = (await c.state(`audioRelay:${a.ticket.body.ticketId}`))[0]
      ?.value as KaraokeRelaySnapshot | undefined;
    if ((r?.resolvedThroughMs ?? 0) >= ms) return r!;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error("provider_coverage_not_resolved");
}
async function terminal(c: C, a: A, at?: number) {
  await c.at(
    at ??
      a.start.body.startedAt +
        Math.ceil(songEndMs(a.manifest) / 1000) +
        INTERNAL_COMPLETION_GRACE_S +
        PAYMENT_GRACE_S +
        1,
  );
  const row = (await c.state(`attempt:${a.ticket.body.ticketId}`))[0].value as {
    finalized: boolean;
  };
  assert.equal(
    row.finalized,
    true,
    "the actual alarm must finalize before a result request",
  );
  const result = await c.result(a.ticket.body.ticketId);
  assert.equal(result.status, 200, JSON.stringify(result.value));
  assert.equal(result.value.body.serviceMode, "internal");
  assert.deepEqual(result.value.body.billing, []);
  return result.value.body;
}

test("internal alarm finalization without any frames is unmeasured and calls no provider", async () => {
  const c = await internal("no-audio", []);
  try {
    const a = await c.attempt();
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("unmeasured"),
    );
    assert.ok(r.lines.every((l) => l.scoreBps === null));
    assert.equal(r.rewardScoreBps, null);
    assert.equal((await c.simulator()).minted, 0);
  } finally {
    await c.dispose();
  }
});

test("an acknowledged partial prefix keeps its words but cannot grade the missing remainder", async () => {
  const c = await internal("partial-prefix", [
    { words: [{ text: "sing", start: 0.2, end: 0.8 }] },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 900);
    await c.waitForProviderChunks(9);
    a.socket.send({ type: "audio_pause" });
    await resolved(c, a, 900);
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("unmeasured"),
    );
    assert.ok(r.lines.every((l) => l.scoreBps === null));
    assert.equal((await storedAudioWords(c, a)).length, 1);
  } finally {
    await c.dispose();
  }
});

test("a fully acknowledged line keeps its grade while the missing tail is unmeasured", async () => {
  const c = await internal("covered-prefix", [
    { words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]) },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 2000);
    await resolved(c, a, 2000);
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["assessed", "unmeasured", "unmeasured", "unmeasured"],
    );
    assert.equal((await storedAudioWords(c, a)).length, 2);
  } finally {
    await c.dispose();
  }
});

test("fully acknowledged no-word audio remains measured silence", async () => {
  const c = await internal("measured-silence", [{ words: [] }]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 22000);
    await resolved(c, a, 22000);
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("silent"),
    );
    assert.equal(r.unmeasuredCount, 0);
    assert.equal(r.rewardScoreBps, 0);
  } finally {
    await c.dispose();
  }
});

test("resolved coverage and words survive an actual Worker restart", async () => {
  const c = await internal("restored-prefix", [
    { words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]) },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 2000);
    await resolved(c, a, 2000);
    await c.restart();
    const socket = await c.reconnect(a);
    assert.equal(socket.ready.resumed, true);
    assert.equal(socket.ready.audioSequence, 20);
    const r = await terminal(c, a);
    assert.equal(r.status, "completed");
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["assessed", "unmeasured", "unmeasured", "unmeasured"],
    );
    assert.equal((await storedAudioWords(c, a)).length, 2);
  } finally {
    await c.dispose();
  }
});

// A lost connection before the end breaks the take off unless the singer returns
// in time or the song was already heard to near its end. A singer who stays
// connected completes as in batch 30 even when sound arrives late.
const statusOf = async (c: C, a: A) => (await terminal(c, a)).status;
const nominalOf = (a: A) => a.start.body.startedAt + Math.ceil(songEndMs(a.manifest) / 1000);
const sungFrom = async (c: C, at = 3) => {
  const a = await c.attempt();
  await c.at(a.start.body.startedAt + at);
  await c.sing(a.socket, a, 0, 2000);
  await resolved(c, a, 2000);
  return a;
};
const prefix = () => [{ words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]) }];

test("a take that a restart cut off is broken off when its singer does not return", async () => {
  const c = await internal("restart-no-return", prefix());
  try {
    const a = await sungFrom(c);
    await c.restart();
    const r = await terminal(c, a);
    assert.equal(r.status, "abandoned");
    assert.equal(r.performanceEndedAt, a.start.body.startedAt + 3);
    assert.equal(r.lines[0].status, "assessed");
  } finally {
    await c.dispose();
  }
});

test("a take is broken off too when the server is back only after the song's end", async () => {
  const c = await internal("restart-after-end", prefix());
  try {
    const a = await sungFrom(c);
    const nominal = a.start.body.startedAt + Math.ceil(songEndMs(a.manifest) / 1000);
    await c.at(nominal + 1);
    await c.restart();
    assert.equal(await statusOf(c, a), "abandoned");
  } finally {
    await c.dispose();
  }
});

test("a full take with late sound over a connection that stays completes", async () => {
  const c = await internal("late-sound-connected", prefix());
  try {
    const a = await sungFrom(c);
    const nominal = nominalOf(a);
    const r = await terminal(c, a);
    assert.equal(r.status, "completed");
    assert.equal(r.performanceEndedAt, nominal);
    assert.equal(r.endedAt, nominal + INTERNAL_COMPLETION_GRACE_S);
    assert.equal(r.lines[0].status, "assessed");
    assert.notEqual(r.lastAudioAt, null);
  } finally {
    await c.dispose();
  }
});

test("first words that settle after the song-end deadline still record lastAudioAt bounded by performanceEndedAt", async () => {
  const c = await internal("late-first-commit", [
    {
      words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]),
      holdCommits: true,
    },
  ]);
  try {
    const a = await c.attempt();
    const nominal = nominalOf(a);
    await c.at(nominal + INTERNAL_COMPLETION_GRACE_S - 1);
    await c.sing(a.socket, a, 0, 2000);
    for (let i = 0; i < 100; i++) {
      const stream = (await c.simulator()).streams[0];
      if ((stream?.heldCommits ?? 0) >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail(await c.deliveryDiagnostics(a));
    }
    assert.deepEqual(await storedAudioWords(c, a), []);
    await c.at(nominal + INTERNAL_COMPLETION_GRACE_S);
    const before = (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
      .value as StoredAttempt;
    assert.equal(before.ended?.status, "completed");
    assert.equal(before.ended?.performanceEndedAt, nominal);
    assert.equal(before.lastAudioAt, null);
    assert.equal((await c.releaseProviderCommits()).released, 1);
    await resolved(c, a, 2000);
    for (let i = 0; i < 100; i++) {
      if ((await storedAudioWords(c, a)).length > 0) break;
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail("late_words_not_stored");
    }
    const r = await terminal(c, a);
    assert.equal(r.status, "completed");
    assert.equal(r.performanceEndedAt, nominal);
    assert.equal(r.lines[0].status, "assessed");
    assert.equal(r.lastAudioAt, nominal);
  } finally {
    await c.dispose();
  }
});

test("a connection lost before the end that comes back in time completes with late sound", async () => {
  const c = await internal("lost-connection-returns", prefix());
  try {
    const a = await sungFrom(c);
    a.socket.ws.close();
    for (let i = 0; i < 100; i++) {
      const row = (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
        .value as { disconnectedAt: number | null };
      if (row.disconnectedAt !== null) break;
      await new Promise((r) => setTimeout(r, 25));
      if (i === 99) assert.fail("socket_close_not_processed");
    }
    await c.at(nominalOf(a) - 5);
    assert.equal((await c.reconnect(a)).ready.resumed, true);
    const r = await terminal(c, a);
    assert.equal(r.status, "completed");
    assert.equal(r.performanceEndedAt, nominalOf(a));
    assert.equal(r.lines[0].status, "assessed");
  } finally {
    await c.dispose();
  }
});

// The provider's answer for 900 ms comes only with the pause, so it was handled.
const pausedAt3 = async (c: C) => {
  const a = await c.attempt();
  await c.at(a.start.body.startedAt + 3);
  await c.sing(a.socket, a, 0, 900);
  await c.waitForProviderChunks(9);
  a.socket.send({ type: "audio_pause" });
  await resolved(c, a, 900);
  return a;
};
const firstWord = { words: [{ text: "sing", start: 0.2, end: 0.8 }] };

// After a pause the page goes on where it stopped, so the song's end is reached late.
const resumedTo = async (c: C, endMs: number) => {
  const a = await pausedAt3(c);
  await c.at(nominalOf(a) - 1);
  await c.sing(a.socket, a, 900, endMs);
  for (let i = 0; i < 100; i++) {
    const relay = (await c.state(`audioRelay:${a.ticket.body.ticketId}`))[0]
      ?.value as KaraokeRelaySnapshot | undefined;
    if (relay?.lastAudioEndMs === endMs) return a;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("frames_after_pause_not_processed");
};

test("a singer who goes on after a short pause completes the take", async () => {
  const c = await internal("paused-and-resumed", [firstWord, { words: [] }]);
  try {
    assert.equal(await statusOf(c, await resumedTo(c, 13_000)), "completed");
  } finally {
    await c.dispose();
  }
});

for (const [when, back] of [["right after", 1], ["just before", -1]] as const)
  test(`a take sung to its end stays completed when the server restarts ${when}`, async () => {
    const c = await internal(`restart-after-singing${back}`, [
      { words: sungAudioWords(AUDIO_MANIFEST, AUDIO_MANIFEST.lines.map((l) => l.lineId)) },
    ]);
    try {
      const a = await c.attempt();
      const duration = songEndMs(a.manifest), nominal = nominalOf(a);
      await c.at(nominal - 1);
      await c.sing(a.socket, a, 0, duration);
      await resolved(c, a, duration);
      await c.at(nominal + back);
      await c.restart();
      const r = await terminal(c, a);
      assert.equal(r.status, "completed");
      assert.equal(r.performanceEndedAt, Math.min(nominal, nominal + back));
    } finally {
      await c.dispose();
    }
  });

test("abandonment preserves a covered line and separates missing measurement from unreached lines", async () => {
  const c = await internal("abandoned-prefix", [
    { words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]) },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 2000);
    await resolved(c, a, 2000);
    await c.at(a.start.body.startedAt + 3);
    a.socket.ws.close();
    for (let i = 0; i < 100; i++) {
      const row = (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
        .value as { disconnectedAt: number | null };
      if (row.disconnectedAt !== null) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const r = await terminal(
      c,
      a,
      a.start.body.startedAt + 3 + RECONNECT_WINDOW_S + PAYMENT_GRACE_S + 1,
    );
    assert.equal(r.status, "abandoned");
    assert.equal(r.performanceEndedAt, a.start.body.startedAt + 3);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["assessed", "unmeasured", "unattempted", "unattempted"],
    );
  } finally {
    await c.dispose();
  }
});

test("late final audio fits the bounded ingress grace without moving the performance or payment cutoff", async () => {
  const c = await internal("late-final-frame", [
    {
      words: sungAudioWords(
        AUDIO_MANIFEST,
        AUDIO_MANIFEST.lines.map((l) => l.lineId),
      ),
    },
  ]);
  try {
    const a = await c.attempt();
    const durationMs = songEndMs(a.manifest);
    const nominal = a.start.body.startedAt + Math.ceil(durationMs / 1000);
    await c.sing(a.socket, a, 0, durationMs - 100);
    await resolved(c, a, a.manifest.lines.at(-2)!.endMs);
    // Model floor-second start at +999 ms, a 100 ms capture/flush and 500 ms
    // delivery independently. The real handler then receives at this second.
    const arrivalMs =
      a.start.body.startedAt * 1000 + 999 + durationMs + 100 + 500;
    const arrivalSecond = Math.floor(arrivalMs / 1000);
    assert.equal(arrivalSecond, nominal + 1);
    await c.at(arrivalSecond);
    const pending = (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
      .value as StoredAttempt;
    assert.equal(pending.ended, null);
    await c.sing(a.socket, a, durationMs - 100, durationMs + 100);
    await resolved(c, a, durationMs);
    a.socket.send({ type: "finish" });
    for (let i = 0; i < 100; i++) {
      const ended = (
        (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
          .value as StoredAttempt
      ).ended;
      if (ended) {
        assert.equal(ended.endedAt, arrivalSecond);
        assert.equal(ended.performanceEndedAt, nominal);
        assert.equal(ended.paymentDeadline, nominal + PAYMENT_GRACE_S);
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail("explicit_finish_not_processed");
    }
    const r = await terminal(c, a, nominal + PAYMENT_GRACE_S);
    assert.equal(r.performanceEndedAt, nominal);
    assert.equal(r.status, "completed");
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("assessed"),
    );
  } finally {
    await c.dispose();
  }
});

test("the completion decision grace is finite and does not invent missing measurement", async () => {
  const c = await internal("bounded-final-frame", []);
  try {
    const a = await c.attempt();
    const nominal =
      a.start.body.startedAt + Math.ceil(songEndMs(a.manifest) / 1000);
    await c.at(nominal + INTERNAL_COMPLETION_GRACE_S);
    const ended = (
      (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
        .value as StoredAttempt
    ).ended!;
    assert.equal(ended.status, "completed");
    assert.equal(ended.performanceEndedAt, nominal);
    assert.equal(ended.endedAt, nominal + INTERNAL_COMPLETION_GRACE_S);
    assert.equal(ended.paymentDeadline, nominal + PAYMENT_GRACE_S);
    const r = await terminal(c, a, nominal + PAYMENT_GRACE_S);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("unmeasured"),
    );
    assert.ok(r.lines.every((l) => l.scoreBps === null));
    assert.equal((await c.simulator()).minted, 0);
  } finally {
    await c.dispose();
  }
});

test("genuine early finish keeps its earlier performance and payment cutoff", async () => {
  const c = await internal("early-finish", []);
  try {
    const a = await c.attempt();
    const finish = a.start.body.startedAt + 3;
    await c.at(finish);
    a.socket.send({ type: "finish" });
    // Process finish before advancing the clock; the normal state route only reads.
    for (let i = 0; i < 100; i++) {
      if (
        (
          (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
            .value as StoredAttempt
        ).ended
      )
        break;
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail("explicit_finish_not_processed");
    }
    const r = await terminal(c, a, finish + PAYMENT_GRACE_S);
    assert.equal(r.performanceEndedAt, finish);
    assert.equal(r.endedAt, finish);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["unmeasured", "unmeasured", "unattempted", "unattempted"],
    );
  } finally {
    await c.dispose();
  }
});

test("a valid late-open ticket still expires before completion and rejects later audio", async () => {
  const c = await internal("hard-ticket-expiry", []);
  try {
    const a = await c.attempt(5, async (signed) =>
      c.at(signed.body.expiresAt - 1),
    );
    assert.equal(a.start.body.startedAt, a.ticket.body.expiresAt - 1);
    const expiry = a.ticket.body.expiresAt;
    await c.at(expiry);
    const ended = (
      (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
        .value as StoredAttempt
    ).ended!;
    assert.equal(ended.status, "expired");
    assert.equal(ended.endedAt, expiry);
    assert.equal(ended.performanceEndedAt, expiry);
    await c.sing(a.socket, a, 0, 100);
    const r = await terminal(c, a, expiry + PAYMENT_GRACE_S);
    assert.equal(r.performanceEndedAt, expiry);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["unmeasured", "unattempted", "unattempted", "unattempted"],
    );
    assert.equal((await c.simulator()).minted, 0);
  } finally {
    await c.dispose();
  }
});

test("disconnect after the nominal cutoff keeps a fully measured run completed", async () => {
  const c = await internal("post-cutoff-close", [
    {
      words: sungAudioWords(
        AUDIO_MANIFEST,
        AUDIO_MANIFEST.lines.map((l) => l.lineId),
      ),
    },
  ]);
  try {
    const a = await c.attempt();
    const duration = songEndMs(a.manifest);
    const nominal = a.start.body.startedAt + Math.ceil(duration / 1000);
    await c.sing(a.socket, a, 0, duration + 100);
    await resolved(c, a, duration);
    await c.at(nominal + 1);
    a.socket.ws.close();
    for (let i = 0; i < 100; i++) {
      if (
        (
          (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
            .value as StoredAttempt
        ).disconnectedAt ===
        nominal + 1
      )
        break;
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail("socket_close_not_processed");
    }
    const r = await terminal(c, a, nominal + PAYMENT_GRACE_S);
    assert.equal(r.status, "completed");
    assert.equal(r.performanceEndedAt, nominal);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("assessed"),
    );
  } finally {
    await c.dispose();
  }
});

test("pre-cutoff disconnect stays abandoned and cannot resume after the cutoff", async () => {
  const c = await internal("pre-cutoff-resume", []);
  try {
    const a = await c.attempt();
    const nominal =
      a.start.body.startedAt + Math.ceil(songEndMs(a.manifest) / 1000);
    await c.at(nominal - 1);
    a.socket.ws.close();
    for (let i = 0; i < 100; i++) {
      if (
        (
          (await c.state(`attempt:${a.ticket.body.ticketId}`))[0]
            .value as StoredAttempt
        ).disconnectedAt ===
        nominal - 1
      )
        break;
      await new Promise((r) => setTimeout(r, 20));
      if (i === 99) assert.fail("socket_close_not_processed");
    }
    await c.at(nominal + 1);
    assert.deepEqual(await c.reconnect(a), {
      refused: { error: "attempt_closed" },
    });
    const r = await terminal(c, a, nominal + PAYMENT_GRACE_S);
    assert.equal(r.status, "abandoned");
    assert.equal(r.performanceEndedAt, nominal - 1);
    assert.equal(r.endedAt, nominal);
    assert.equal((await c.simulator()).minted, 0);
  } finally {
    await c.dispose();
  }
});

test("received audio without provider acknowledgement is never measured silence", async () => {
  const c = await internal("unacknowledged-audio", [
    { words: [], ignoreCommits: true },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 22000);
    await c.waitForProviderChunks(220);
    const state = await resolved(c, a, 2000);
    assert.ok(
      state.failedLineIds.includes("line-01"),
      "a timeout frontier carries its failure evidence",
    );
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      Array(4).fill("unmeasured"),
    );
  } finally {
    await c.dispose();
  }
});

test("a fresh provider stream cannot measure the unacknowledged tail lost in a restart", async () => {
  const c = await internal("lost-restart-tail", [
    {
      words: sungAudioWords(AUDIO_MANIFEST, ["line-01"]),
      answerCommits: 1,
    },
  ]);
  try {
    const a = await c.attempt();
    await c.sing(a.socket, a, 0, 2000);
    await resolved(c, a, 2000);
    await c.sing(a.socket, a, 2000, 4500);
    await c.waitForProviderChunks(45);
    const prior = (await c.state(`audioRelay:${a.ticket.body.ticketId}`))[0]
      .value as KaraokeRelaySnapshot;
    assert.equal(prior.resolvedThroughMs, 2000);
    assert.equal(prior.lastAudioEndMs, 4500);
    assert.deepEqual(
      prior.failedLineIds,
      [],
      "restart happens before the old acknowledgement timeout",
    );
    await c.restart();
    const socket = await c.reconnect(a);
    assert.equal(socket.ready.audioSequence, 45);
    await c.sing(socket, a, 4500, 5000);
    const restored = await resolved(c, a, 4900);
    assert.ok(restored.failedLineIds.includes("line-02"));
    const r = await terminal(c, a);
    assert.deepEqual(
      r.lines.map((l) => l.status),
      ["assessed", "unmeasured", "unmeasured", "unmeasured"],
    );
  } finally {
    await c.dispose();
  }
});
