import test from "node:test";
import assert from "node:assert/strict";
import {
  KaraokeAudioRelay,
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_BUFFER_FRAMES,
  reconnectBackoffMs,
  type KaraokeRelaySnapshot,
} from "../packages/karaoke/audio-relay.ts";
import type { KaraokeStreamingSttAdapter } from "../packages/karaoke/stt-adapter.ts";

const frame = (sequence: number, songStartMs: number, songEndMs: number) => ({
  protocolVersion: 1 as const,
  sessionId: "session",
  attemptId: "attempt",
  sequence,
  type: "audio_chunk" as const,
  chunkId: sequence,
  pcm16: new ArrayBuffer(3200),
  sampleRate: 16000 as const,
  songStartMs,
  songEndMs,
});
function fixture(
  restore?: KaraokeRelaySnapshot,
  start: () => Promise<void> = async () => {},
) {
  let saved: KaraokeRelaySnapshot | undefined;
  const relay = new KaraokeAudioRelay({
    sessionId: "session",
    attemptId: "attempt",
    lines: [
      { lineId: "first", startMs: 0, endMs: 2000 },
      { lineId: "gap", startMs: 2500, endMs: 4500 },
      { lineId: "last", startMs: 5000, endMs: 7000 },
    ],
    // No recognition in these boundary checks. The integration test exercises
    // real Worker sockets, provider commits, word mapping and final grading.
    createAdapter: () => ({
      streamGeneration: "fixture",
      start,
      sendPcm16: async () => {},
      commit: async () => null,
      close: async () => {},
    }),
    restore,
    persist: (snapshot) => {
      saved = snapshot;
    },
  });
  return {
    relay,
    lastSnapshot: () => saved,
    snapshot: () => JSON.parse(JSON.stringify(saved!)) as KaraokeRelaySnapshot,
  };
}

test("a restored unresolved prefix and later audio gap retain failure evidence", async () => {
  const first = fixture();
  await first.relay.audio(frame(1, 0, 2000));
  const restored = fixture(first.snapshot());
  await first.relay.close();
  try {
    await restored.relay.audio(frame(2, 4500, 4600));
    assert.deepEqual(restored.relay.drain().failedLineIds, ["first", "gap"]);
    restored.relay.seek(0);
    await restored.relay.audio(frame(3, 0, 100));
    assert.deepEqual(restored.snapshot().failedLineIds, ["first", "gap"]);
    assert.deepEqual(restored.relay.drain().failedLineIds, []);
  } finally {
    await restored.relay.close();
  }
});

test("a read-only snapshot drain does not preempt a live provider's pending acknowledgement", async () => {
  const original = fixture();
  await original.relay.audio(frame(1, 0, 2000));
  const restored = new KaraokeAudioRelay({
    sessionId: "session",
    attemptId: "attempt",
    lines: [{ lineId: "first", startMs: 0, endMs: 2000 }],
    createAdapter: null,
    restore: original.snapshot(),
  });
  try {
    assert.deepEqual(restored.drain().failedLineIds, []);
    assert.equal(restored.measuredThroughMs, 0);
  } finally {
    await original.relay.close();
    await restored.close();
  }
});

test("the accepted audio cursor is durable while provider startup is still pending", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(undefined, () => pending);
  const audio = f.relay.audio(frame(1, 0, 100));
  try {
    assert.equal(f.lastSnapshot()?.lastSequence, 1);
    assert.equal(f.lastSnapshot()?.lastAudioEndMs, 100);
  } finally {
    release();
    await audio;
    await f.relay.close();
  }
});

test("contiguous audio and explicit forward and backward seeks invent no gap failure", async () => {
  const { relay } = fixture();
  try {
    await relay.audio(frame(1, 0, 1000));
    await relay.audio(frame(2, 1000, 2000));
    relay.seek(5000);
    await relay.audio(frame(3, 5000, 5100));
    relay.seek(0);
    await relay.audio(frame(4, 0, 100));
    assert.deepEqual(relay.drain().failedLineIds, []);
  } finally {
    await relay.close();
  }
});

test("a fresh missing prefix is unmeasured while an initial explicit seek is deliberate", async () => {
  const fresh = fixture(),
    seeking = fixture();
  try {
    await fresh.relay.audio(frame(46, 4500, 4600));
    assert.deepEqual(fresh.relay.drain().failedLineIds, ["first", "gap"]);
    seeking.relay.seek(4500);
    await seeking.relay.audio(frame(46, 4500, 4600));
    assert.deepEqual(seeking.relay.drain().failedLineIds, []);
  } finally {
    await fresh.relay.close();
    await seeking.relay.close();
  }
});

test("an unknown legacy boundary cannot be filled by a fresh provider stream", async () => {
  const original = fixture();
  await original.relay.audio(frame(1, 0, 2000));
  const snapshot = original.snapshot();
  delete snapshot.lastAudioEndMs;
  delete snapshot.resolvedThroughMs;
  await original.relay.close();
  const restored = fixture(snapshot);
  try {
    await restored.relay.audio(frame(2, 4500, 4600));
    assert.deepEqual(restored.relay.drain().failedLineIds, ["first", "gap"]);
    await restored.relay.audio(frame(3, 6300, 6400));
    assert.deepEqual(restored.relay.drain().failedLineIds, ["last"]);
  } finally {
    await restored.relay.close();
  }
});

test("a missing received boundary preserves the recorded provider resolution frontier", async () => {
  const original = fixture();
  await original.relay.audio(frame(1, 0, 2000));
  const snapshot = original.snapshot();
  // Explicit acknowledged-coverage provenance for this snapshot boundary case.
  snapshot.resolvedThroughMs = 2000;
  delete snapshot.lastAudioEndMs;
  await original.relay.close();
  const restored = fixture(snapshot);
  try {
    await restored.relay.audio(frame(2, 4500, 4600));
    assert.deepEqual(restored.relay.drain().failedLineIds, ["gap"]);
    assert.equal(restored.relay.measuredThroughMs, 2000);
  } finally {
    await restored.relay.close();
  }
});

test("uncommitted audio before a provider drop is marked unmeasured before reconnect moves the frontier", async () => {
  let saved: KaraokeRelaySnapshot | undefined;
  let streamNumber = 0;
  let releaseReconnect!: () => void;
  const adapters: Array<{
    generation: string;
    onMessage: Parameters<KaraokeStreamingSttAdapter["start"]>[0]["onMessage"];
    onUnexpectedClose?: () => void;
    sent: number[];
    hasCommit: () => boolean;
    ackLastCommit: (words?: { text: string; startMs: number; endMs: number }[]) => Promise<void>;
  }> = [];
  const relay = new KaraokeAudioRelay({
    sessionId: "session",
    attemptId: "attempt",
    lines: [
      { lineId: "first", startMs: 0, endMs: 2000 },
      { lineId: "gap", startMs: 2500, endMs: 4500 },
      { lineId: "last", startMs: 5000, endMs: 7000 },
    ],
    delay: () =>
      new Promise<void>((resolve) => {
        releaseReconnect = resolve;
      }),
    persist: (snapshot) => {
      saved = snapshot;
    },
    createAdapter: () => {
      const generation = `gen-${++streamNumber}`;
      let lastEndMs = 0;
      let commitSeq = 0;
      let lastCommit: { commitId: string; frontierMs: number } | null = null;
      const entry = {
        generation,
        onMessage: null as unknown as Parameters<KaraokeStreamingSttAdapter["start"]>[0]["onMessage"],
        onUnexpectedClose: undefined as (() => void) | undefined,
        sent: [] as number[],
        hasCommit: () => lastCommit !== null,
        ackLastCommit: async (words: { text: string; startMs: number; endMs: number }[] = []) => {
          assert.ok(lastCommit);
          const commit = lastCommit;
          lastCommit = null;
          await entry.onMessage({
            event: {
              protocolVersion: 1,
              sessionId: "session",
              attemptId: "attempt",
              sequence: ++commitSeq,
              deliveredAtAudioMs: commit.frontierMs,
              type: "stt_final",
              text: words.map((w) => w.text).join(" "),
              words: words.map((w) => ({
                ...w,
                confidence: 1,
                final: true,
                source: "stt" as const,
              })),
            },
            commit: {
              commitId: commit.commitId,
              streamGeneration: generation,
              coverageMs: commit.frontierMs,
            },
          });
        },
      };
      return {
        streamGeneration: generation,
        start: async (input) => {
          entry.onMessage = input.onMessage;
          entry.onUnexpectedClose = input.onUnexpectedClose;
          adapters.push(entry);
        },
        sendPcm16: async (f) => {
          lastEndMs = Math.max(lastEndMs, f.songEndMs);
          entry.sent.push(f.sequence);
        },
        commit: async () => {
          lastCommit = { commitId: `c-${generation}-${lastEndMs}`, frontierMs: lastEndMs };
          return { ...lastCommit, streamGeneration: generation };
        },
        close: async () => {},
      };
    },
  });
  try {
    // Line 1 is committed and confirmed.
    await relay.audio(frame(1, 0, 2000));
    await adapters[0]!.ackLastCommit([{ text: "hello", startMs: 200, endMs: 600 }]);
    assert.equal(relay.measuredThroughMs, 2000);
    assert.deepEqual(saved?.failedLineIds, []);

    // Part of line 2 ("gap") is sent to stream 1, still before line 2 ends so no commit exists.
    await relay.audio(frame(2, 2000, 3500));
    assert.equal(relay.measuredThroughMs, 2000);

    // Stream 1 drops before line 2 commits. reconnect() marks "gap" unmeasured immediately.
    adapters[0]!.onUnexpectedClose?.();
    assert.deepEqual(saved?.failedLineIds, ["gap"]);

    // Trailing audio of line 2 arrives during reconnect, then stream 2 opens and commits 4500 with 0 words.
    await relay.audio(frame(3, 3500, 4500));
    releaseReconnect();
    for (let i = 0; i < 200 && (adapters.length < 2 || !adapters[1]!.hasCommit()); i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(adapters.length, 2);
    await adapters[1]!.ackLastCommit([]);
    assert.equal(relay.measuredThroughMs, 4500);

    // Line 3 is sung and confirmed normally; only "gap" is marked unmeasured.
    await relay.audio(frame(4, 4500, 7000));
    await adapters[1]!.ackLastCommit([{ text: "world", startMs: 5200, endMs: 5600 }]);
    assert.equal(relay.measuredThroughMs, 7000);
    assert.deepEqual(saved?.failedLineIds, ["gap"]);
  } finally {
    await relay.close();
  }
});

test("a break cleanly between lines marks no line failed, while reconnect buffer overflow marks dropped audio", async () => {
  let saved: KaraokeRelaySnapshot | undefined;
  let onDrop: (() => void) | undefined;
  let releaseReconnect!: () => void;
  let ackFirst!: () => Promise<void>;
  const relay = new KaraokeAudioRelay({
    sessionId: "session",
    attemptId: "attempt",
    lines: [
      { lineId: "first", startMs: 0, endMs: 2000 },
      { lineId: "gap", startMs: 2500, endMs: 4500 },
      { lineId: "last", startMs: 50000, endMs: 52000 },
    ],
    maxAudioMs: 1_000_000,
    delay: () =>
      new Promise<void>((resolve) => {
        releaseReconnect = resolve;
      }),
    persist: (snapshot) => {
      saved = snapshot;
    },
    createAdapter: () => ({
      streamGeneration: "g1",
      start: async (input) => {
        onDrop = input.onUnexpectedClose;
        ackFirst = async () => {
          await input.onMessage({
            event: {
              protocolVersion: 1,
              sessionId: "session",
              attemptId: "attempt",
              sequence: 1,
              deliveredAtAudioMs: 2000,
              type: "stt_final",
              text: "ok",
              words: [],
            },
            commit: { commitId: "c1", streamGeneration: "g1", coverageMs: 2000 },
          });
        };
      },
      sendPcm16: async () => {},
      commit: async () => ({ commitId: "c1", streamGeneration: "g1", frontierMs: 2000 }),
      close: async () => {},
    }),
  });
  try {
    await relay.audio(frame(1, 0, 2000));
    await ackFirst();
    await relay.audio(frame(2, 2000, 2400));
    onDrop?.();
    assert.deepEqual(saved?.failedLineIds, []);

    // First buffered frame covers "gap" contiguously; overflowing the buffer
    // drops it and marks "gap" unmeasured only when overflow actually happens.
    await relay.audio(frame(3, 2400, 4500));
    assert.deepEqual(saved?.failedLineIds, []);
    for (let i = 0; i < MAX_RECONNECT_BUFFER_FRAMES - 1; i++)
      await relay.audio(frame(4 + i, 4500 + i * 10, 4510 + i * 10));
    assert.deepEqual(saved?.failedLineIds, []);
    await relay.audio(
      frame(
        3 + MAX_RECONNECT_BUFFER_FRAMES,
        4500 + (MAX_RECONNECT_BUFFER_FRAMES - 1) * 10,
        4510 + (MAX_RECONNECT_BUFFER_FRAMES - 1) * 10,
      ),
    );
    assert.deepEqual(saved?.failedLineIds, ["gap"]);
  } finally {
    await relay.close();
    releaseReconnect?.();
  }
});

test("first connection retries with reconnect backoff and stops at MAX_RECONNECT_ATTEMPTS", async () => {
  const delays: number[] = [];
  let starts = 0;
  const relay = new KaraokeAudioRelay({
    sessionId: "session",
    attemptId: "attempt",
    lines: [{ lineId: "first", startMs: 0, endMs: 2000 }],
    delay: async (ms) => {
      delays.push(ms);
    },
    createAdapter: () => ({
      streamGeneration: null,
      start: async () => {
        starts++;
        throw new Error("temporary_failure");
      },
      sendPcm16: async () => {},
      commit: async () => null,
      close: async () => {},
    }),
  });
  try {
    await relay.audio(frame(1, 0, 100));
    for (let i = 0; i < 200 && relay.terminal === null; i++) await Promise.resolve();
    assert.equal(starts, MAX_RECONNECT_ATTEMPTS);
    assert.deepEqual(
      delays,
      Array.from({ length: MAX_RECONNECT_ATTEMPTS - 1 }, (_, i) =>
        reconnectBackoffMs(i + 1),
      ),
    );
    assert.equal(relay.terminal, "stt_reconnect_failed");
    await relay.audio(frame(2, 100, 200));
    assert.equal(starts, MAX_RECONNECT_ATTEMPTS);
  } finally {
    await relay.close();
  }
});
