import test from "node:test";
import assert from "node:assert/strict";
import {
  KaraokeAudioRelay,
  MAX_RECONNECT_ATTEMPTS,
  reconnectBackoffMs,
  type KaraokeRelaySnapshot,
} from "../packages/karaoke/audio-relay.ts";
import {
  communitySpeechService,
  SPEECH_LIMIT_HOLD_MS,
} from "../deploy/linux/community-speech-service.ts";
import {
  makeElevenLabsKaraokeSocketConnect,
  type KaraokeSttSocket,
} from "../packages/karaoke/elevenlabs-realtime.ts";
import {
  admittedKaraokeAdapter,
  type KaraokeSpeechDispatch,
} from "../services/karaoke-speech-adapter.ts";
import { digest } from "../packages/protocol/index.ts";
import { SPEECH_UNSENT_HEADER } from "../packages/alignment/speech-proxy.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";

class SimulatedSocket implements KaraokeSttSocket {
  private listeners = new Map<string, ((event: { data: string }) => void)[]>();
  sent: string[] = [];
  accept() {}
  send(data: string) {
    this.sent.push(data);
  }
  close() {}
  addEventListener(
    type: string,
    listener: ((event: { data: string }) => void) | (() => void),
  ) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  drop() {
    for (const listener of this.listeners.get("close") ?? [])
      listener({ data: "" });
  }
  emit(value: unknown) {
    for (const listener of this.listeners.get("message") ?? [])
      listener({ data: JSON.stringify(value) });
  }
}
const audio = (sequence: number) => ({
  protocolVersion: 1 as const,
  sessionId: "ticket-repair1",
  attemptId: "attempt-repair1",
  sequence,
  type: "audio_chunk" as const,
  chunkId: sequence,
  pcm16: new ArrayBuffer(32000),
  sampleRate: 16000 as const,
  songStartMs: (sequence - 1) * 1000,
  songEndMs: sequence * 1000,
});
const ready = async (predicate: () => boolean) => {
  for (let i = 0; i < 100 && !predicate(); i++)
    await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(
    predicate(),
    true,
    "controlled provider progress did not complete",
  );
};
const startInput = {
  sessionId: "ticket-repair1",
  attemptId: "attempt-repair1",
  initialSequence: 0,
  onMessage: async () => {},
};

test("configured admission follows the actual relay provider reconnect path with new durable identities, including restore", async () => {
  const f = speechRepairFixture();
  const sockets: SimulatedSocket[] = [];
  let tokenCalls = 0;
  const connect = makeElevenLabsKaraokeSocketConnect(async (_request, init) => {
    if (init?.method === "POST") {
      tokenCalls++;
      return Response.json({ token: "fixture-token" });
    }
    const socket = new SimulatedSocket();
    sockets.push(socket);
    return Object.assign(new Response(null), { webSocket: socket });
  });
  let saved: KaraokeRelaySnapshot | undefined;
  let reconnectWait: Promise<void> = Promise.resolve();
  let release!: () => void;
  const create = () =>
    admittedKaraokeAdapter({
      env: f.env,
      store: f.store,
      ticketId: "ticket-repair1",
      learnerGeneration: 7,
      apiKey: "fixture-key",
      admissionRequired: true,
      connect,
    });
  const make = (restore?: KaraokeRelaySnapshot) =>
    new KaraokeAudioRelay({
      sessionId: "ticket-repair1",
      attemptId: "attempt-repair1",
      lines: [],
      createAdapter: create,
      restore,
      persist: (snapshot) => {
        saved = structuredClone(snapshot);
      },
      delay: () => reconnectWait,
    });
  let relay = make();
  try {
    await relay.audio(audio(1));
    reconnectWait = new Promise((resolve) => {
      release = resolve;
    });
    sockets[0].drop();
    await relay.audio(audio(2)); // buffered during the controlled reconnect
    release();
    await ready(() => sockets.length === 2 && sockets[1].sent.length === 1);
    assert.equal(relay.terminal, null);
    await relay.pause();
    sockets[1].emit({
      message_type: "committed_transcript_with_timestamps",
      text: "home",
      words: [{ text: "home", start: 0, end: 0.5 }],
    });
    await ready(() => (saved?.words.length ?? 0) === 1);
    assert.equal(relay.drain().words[0].text, "home");
    const restore = structuredClone(saved!);
    await relay.close();
    relay = make(restore);
    await relay.audio(audio(3));
    assert.equal(tokenCalls, 3);
    assert.equal(
      f.store.get<number>("karaokeSpeechSequence:ticket-repair1"),
      3,
    );
    for (const ordinal of [1, 2, 3]) {
      const id = `karaoke:ticket-repair1:stream:${ordinal}`;
      assert.equal(f.admission.get(id)?.state, "succeeded");
      assert.equal(
        f.store.get<KaraokeSpeechDispatch>(`karaokeSpeechDispatch:${id}`)
          ?.learnerGeneration,
        7,
      );
      assert.equal(f.admission.dispatch(id).dispatch, false);
    }
    // Completed provider starts still consume non-website capacity.
    assert.throws(
      () =>
        f.admission.reserve({
          communityId: f.policy.communityId,
          keyGeneration: f.policy.keyGeneration,
          channel: "telegram-linked",
          requestId: "oversubscribed",
          payloadDigest: digest("fixture"),
          units: 4,
        }),
      /capacity_reserved/,
    );
    assert.equal(
      f.admission.reserve({
        communityId: f.policy.communityId,
        keyGeneration: f.policy.keyGeneration,
        channel: "website-study",
        requestId: "reserved-web",
        payloadDigest: digest("fixture"),
        units: 4,
      }).state,
      "reserved",
    );
  } finally {
    await relay.close();
    f.close();
  }
});

test("explicit token HTTP429 releases capacity with structured durable evidence and never opens a stream", async () => {
  const f = speechRepairFixture({
    dailyUnits: 2,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 1,
  });
  let calls = 0;
  const connect = makeElevenLabsKaraokeSocketConnect(async () => {
    calls++;
    return new Response("fixture refusal body must not be retained", {
      status: 429,
    });
  });
  try {
    const adapter = admittedKaraokeAdapter({
      env: f.env,
      store: f.store,
      ticketId: "refusal",
      learnerGeneration: 1,
      apiKey: "fixture-key",
      admissionRequired: true,
      connect,
    });
    await assert.rejects(adapter.start(startInput), /token_mint_failed_429/);
    assert.equal(calls, 1);
    const id = "karaoke:refusal:stream:1";
    assert.equal(f.admission.get(id)?.state, "refused");
    const record = f.store.get<KaraokeSpeechDispatch>(
      `karaokeSpeechDispatch:${id}`,
    )!;
    assert.deepEqual(record.evidence, {
      schema: "pirate.karaoke-token-refusal/1",
      phase: "token-mint",
      httpStatus: 429,
      providerStreamOpened: false,
      requestId: id,
    });
    assert.equal(f.admission.get(id)?.evidenceDigest, digest(record.evidence));
    assert.equal(
      JSON.stringify(record).includes("fixture refusal body"),
      false,
    );
    assert.equal(
      f.admission.reserve({
        communityId: f.policy.communityId,
        keyGeneration: f.policy.keyGeneration,
        channel: "telegram-trial",
        requestId: "trial-after-refusal",
        payloadDigest: digest("fixture"),
        units: 1,
      }).state,
      "reserved",
    );
  } finally {
    f.close();
  }
});

test("a refusal tells the operator why and the singer nothing", async (t) => {
  const f = speechRepairFixture();
  const said = t.mock.method(console, "error", () => {});
  const connect = makeElevenLabsKaraokeSocketConnect(async () =>
    Response.json(
      {
        detail: {
          status: "quota_exceeded",
          message: "Key sk_fixture of owner@example.test has no credits left.",
        },
      },
      { status: 402 },
    ),
  );
  let saved: KaraokeRelaySnapshot | undefined;
  const relay = new KaraokeAudioRelay({
    sessionId: "ticket-repair1",
    attemptId: "attempt-repair1",
    lines: [],
    createAdapter: () =>
      admittedKaraokeAdapter({
        env: f.env,
        store: f.store,
        ticketId: "unfunded",
        learnerGeneration: 1,
        apiKey: "fixture-key",
        admissionRequired: true,
        connect,
      }),
    persist: (snapshot) => {
      saved = structuredClone(snapshot);
    },
    delay: async () => {},
  });
  try {
    await relay.audio(audio(1));
    const id = "karaoke:unfunded:stream:1";
    const record = f.store.get<KaraokeSpeechDispatch>(
      `karaokeSpeechDispatch:${id}`,
    )!;
    assert.equal(record.outcome, "refused");
    assert.deepEqual(record.evidence, {
      schema: "pirate.karaoke-token-refusal/1",
      phase: "token-mint",
      httpStatus: 402,
      code: "quota_exceeded",
      providerStreamOpened: false,
      requestId: id,
    });
    // Refused before any singing was sent, so nothing is charged for it.
    assert.equal(f.admission.get(id)?.state, "refused");
    assert.deepEqual(JSON.parse(said.mock.calls[0]!.arguments[0]), {
      event: "karaoke_speech_refused",
      httpStatus: 402,
      code: "quota_exceeded",
    });
    const operator = JSON.stringify([record, said.mock.calls]);
    for (const secret of ["sk_fixture", "owner@example.test", "credits left"])
      assert.equal(operator.includes(secret), false, secret);
    const singer = JSON.stringify([relay.terminal, saved, relay.drain()]);
    assert.doesNotMatch(singer, /402|quota|token|credits|elevenlabs/i);
  } finally {
    await relay.close();
    f.close();
  }
});

test("upgrade uncertainty and post-stream provider loss remain charged", async () => {
  for (const opened of [false, true]) {
    const f = speechRepairFixture({
      dailyUnits: 2,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 1,
    });
    const socket = new SimulatedSocket();
    const connect = makeElevenLabsKaraokeSocketConnect(
      async (_request, init) => {
        if (init?.method === "POST")
          return Response.json({ token: "fixture-token" });
        if (!opened) throw Error("fixture upgrade response lost");
        return Object.assign(new Response(null), { webSocket: socket });
      },
    );
    const adapter = admittedKaraokeAdapter({
      env: f.env,
      store: f.store,
      ticketId: "uncertain",
      learnerGeneration: 1,
      apiKey: "fixture-key",
      admissionRequired: true,
      connect,
    });
    try {
      if (opened) {
        await adapter.start(startInput);
        socket.drop();
      } else await assert.rejects(adapter.start(startInput), /response lost/);
      assert.equal(
        f.admission.get("karaoke:uncertain:stream:1")?.state,
        opened ? "succeeded" : "unknown",
      );
      assert.throws(
        () =>
          f.admission.reserve({
            communityId: f.policy.communityId,
            keyGeneration: f.policy.keyGeneration,
            channel: "telegram-trial",
            requestId: "no-refund",
            payloadDigest: digest("fixture"),
            units: 1,
          }),
        /capacity_reserved/,
      );
    } finally {
      await adapter.close();
      f.close();
    }
  }
});

test("a stream that the host never asked for costs no unit, and its sound is unmeasured, not silent", async () => {
  const f = speechRepairFixture();
  let unsent = true;
  const delays: number[] = [];
  let releaseRetry!: () => void;
  const relay = new KaraokeAudioRelay({
    sessionId: "ticket-repair1",
    attemptId: "attempt-repair1",
    lines: [
      { lineId: "lost", startMs: 0, endMs: 900 },
      { lineId: "later", startMs: 1100, endMs: 1900 },
    ],
    delay: (ms) => {
      delays.push(ms);
      return new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
    },
    createAdapter: () =>
      admittedKaraokeAdapter({
        env: f.env,
        store: f.store,
        ticketId: "unsent",
        learnerGeneration: 1,
        admissionRequired: true,
        speechService: {
          fetch: async () =>
            new Response(null, {
              status: 503,
              headers: unsent ? { [SPEECH_UNSENT_HEADER]: "true" } : {},
            }),
        },
      }),
  });
  const state = (ordinal: number) =>
    f.admission.get(`karaoke:unsent:stream:${ordinal}`)?.state;
  try {
    await relay.audio(audio(1));
    assert.equal(state(1), "refused");
    assert.deepEqual(relay.drain().failedLineIds, ["lost"]);
    assert.deepEqual(delays, [reconnectBackoffMs(1)]);
    // Without that word from the host the provider may have been asked; a
    // frame arriving during backoff does not bypass the pause.
    unsent = false;
    await relay.audio(audio(2));
    assert.equal(state(2), undefined);
    releaseRetry();
    await ready(() => state(2) === "unknown");
    assert.equal(state(2), "unknown");
  } finally {
    await relay.close();
    releaseRetry?.();
    f.close();
  }
});

test("ambiguous token-mint server failures remain charged without guessing a refusal from error text", async () => {
  const f = speechRepairFixture();
  const connect = makeElevenLabsKaraokeSocketConnect(
    async () => new Response(null, { status: 503 }),
  );
  const adapter = admittedKaraokeAdapter({
    env: f.env,
    store: f.store,
    ticketId: "token-unknown",
    learnerGeneration: 1,
    apiKey: "fixture-key",
    admissionRequired: true,
    connect,
  });
  try {
    await assert.rejects(adapter.start(startInput), /token_mint_failed_503/);
    assert.equal(
      f.admission.get("karaoke:token-unknown:stream:1")?.state,
      "unknown",
    );
  } finally {
    await adapter.close();
    f.close();
  }
});

test("first connection backs off, caps at reconnect attempts, and ends at once on definite account refusals", async () => {
  // Temporary 429 upgrade refusal: backs off 250/500/1000/2000 ms, tries 5 times
  // total, spends 0 units, ends with stt_reconnect_failed, and stops on later frames.
  {
    const f = speechRepairFixture({
      dailyUnits: 2,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 1,
    });
    const delays: number[] = [];
    let upgrades = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      upgrades++;
      return Response.json(
        { detail: { code: "too_many_concurrent_requests" } },
        { status: 429 },
      );
    });
    const relay = new KaraokeAudioRelay({
      sessionId: "ticket-429",
      attemptId: "attempt-429",
      lines: [{ lineId: "l1", startMs: 0, endMs: 900 }],
      maxAudioMs: 60_000,
      delay: async (ms) => {
        delays.push(ms);
      },
      createAdapter: () =>
        admittedKaraokeAdapter({
          env: f.env,
          store: f.store,
          ticketId: "cap429",
          learnerGeneration: 1,
          apiKey: "fixture-key",
          admissionRequired: true,
          connect,
        }),
    });
    try {
      await relay.audio(audio(1));
      await ready(() => relay.terminal !== null);
      assert.equal(relay.terminal, "stt_reconnect_failed");
      assert.equal(upgrades, MAX_RECONNECT_ATTEMPTS);
      assert.deepEqual(
        delays,
        Array.from({ length: MAX_RECONNECT_ATTEMPTS - 1 }, (_, i) =>
          reconnectBackoffMs(i + 1),
        ),
      );
      for (let seq = 2; seq <= 8; seq++) await relay.audio(audio(seq));
      assert.equal(upgrades, MAX_RECONNECT_ATTEMPTS);
      for (let i = 1; i <= MAX_RECONNECT_ATTEMPTS; i++)
        assert.equal(f.admission.get(`karaoke:cap429:stream:${i}`)?.state, "refused");
      assert.equal(
        f.admission.reserve({
          communityId: f.policy.communityId,
          keyGeneration: f.policy.keyGeneration,
          channel: "telegram-trial",
          requestId: "free-after-429-upgrades",
          payloadDigest: digest("fixture"),
          units: 1,
        }).state,
        "reserved",
      );
    } finally {
      await relay.close();
      f.close();
    }
  }

  // Uncertain 503 upgrade failure: still capped at MAX_RECONNECT_ATTEMPTS instead of
  // retrying on every frame, and each uncertain attempt stays charged.
  {
    const f = speechRepairFixture({
      dailyUnits: 12,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 1,
    });
    const delays: number[] = [];
    let upgrades = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      upgrades++;
      return new Response(null, { status: 503 });
    });
    const relay = new KaraokeAudioRelay({
      sessionId: "ticket-503",
      attemptId: "attempt-503",
      lines: [],
      delay: async (ms) => {
        delays.push(ms);
      },
      createAdapter: () =>
        admittedKaraokeAdapter({
          env: f.env,
          store: f.store,
          ticketId: "cap503",
          learnerGeneration: 1,
          apiKey: "fixture-key",
          admissionRequired: true,
          connect,
        }),
    });
    try {
      await relay.audio(audio(1));
      await ready(() => relay.terminal !== null);
      assert.equal(relay.terminal, "stt_reconnect_failed");
      assert.equal(upgrades, MAX_RECONNECT_ATTEMPTS);
      assert.equal(delays.length, MAX_RECONNECT_ATTEMPTS - 1);
      for (let seq = 2; seq <= 8; seq++) await relay.audio(audio(seq));
      assert.equal(upgrades, MAX_RECONNECT_ATTEMPTS);
      for (let i = 1; i <= MAX_RECONNECT_ATTEMPTS; i++)
        assert.equal(f.admission.get(`karaoke:cap503:stream:${i}`)?.state, "unknown");
    } finally {
      await relay.close();
      f.close();
    }
  }

  // Definite account refusals (401, 403, 402, 400 quota_exceeded) at token-mint
  // or upgrade end at once on the first try with no delay and 0 units spent.
  for (const [label, atUpgrade, reply] of [
    ["token-401", false, () => new Response(null, { status: 401 })],
    ["token-403", false, () => new Response(null, { status: 403 })],
    ["upgrade-401", true, () => new Response(null, { status: 401 })],
    ["upgrade-403", true, () => new Response(null, { status: 403 })],
    [
      "upgrade-no-credits",
      true,
      () => Response.json({ detail: { status: "quota_exceeded" } }, { status: 400 }),
    ],
  ] as const) {
    const f = speechRepairFixture({
      dailyUnits: 2,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 1,
    });
    const delays: number[] = [];
    let calls = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") {
        if (!atUpgrade) {
          calls++;
          return reply();
        }
        return Response.json({ token: "tok" });
      }
      calls++;
      return reply();
    });
    const relay = new KaraokeAudioRelay({
      sessionId: `ticket-${label}`,
      attemptId: `attempt-${label}`,
      lines: [],
      delay: async (ms) => {
        delays.push(ms);
      },
      createAdapter: () =>
        admittedKaraokeAdapter({
          env: f.env,
          store: f.store,
          ticketId: label,
          learnerGeneration: 1,
          apiKey: "fixture-key",
          admissionRequired: true,
          connect,
        }),
    });
    try {
      await relay.audio(audio(1));
      assert.equal(calls, 1, label);
      assert.deepEqual(delays, [], label);
      assert.equal(relay.terminal, "stt_reconnect_failed", label);
      await relay.audio(audio(2));
      assert.equal(calls, 1, label);
      assert.equal(f.admission.get(`karaoke:${label}:stream:1`)?.state, "refused", label);
    } finally {
      await relay.close();
      f.close();
    }
  }
});

test("refused upgrade costs no unit while timed-out upgrade stays unknown and charged", { timeout: 5_000 }, async (t) => {
  for (const status of [401, 403, 429]) {
    const f = speechRepairFixture({
      dailyUnits: 2,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 1,
    });
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) =>
      init?.method === "POST"
        ? Response.json({ token: "tok" })
        : new Response("secret-upgrade-body", { status }),
    );
    const adapter = admittedKaraokeAdapter({
      env: f.env,
      store: f.store,
      ticketId: `up-${status}`,
      learnerGeneration: 1,
      apiKey: "fixture-key",
      admissionRequired: true,
      connect,
    });
    try {
      await assert.rejects(adapter.start(startInput), new RegExp(`upgrade_failed_${status}`));
      const id = `karaoke:up-${status}:stream:1`;
      assert.equal(f.admission.get(id)?.state, "refused");
      const record = f.store.get<KaraokeSpeechDispatch>(`karaokeSpeechDispatch:${id}`)!;
      assert.deepEqual(record.evidence, {
        schema: "pirate.karaoke-token-refusal/1",
        phase: "upgrade",
        httpStatus: status,
        providerStreamOpened: false,
        requestId: id,
      });
      assert.equal(JSON.stringify(record).includes("secret-upgrade-body"), false);
      assert.equal(
        f.admission.reserve({
          communityId: f.policy.communityId,
          keyGeneration: f.policy.keyGeneration,
          channel: "telegram-trial",
          requestId: `after-${status}`,
          payloadDigest: digest("fixture"),
          units: 1,
        }).state,
        "reserved",
      );
    } finally {
      await adapter.close();
      f.close();
    }
  }

  // Upgrade timeout stays unknown and consumes the unit.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = speechRepairFixture({
    dailyUnits: 2,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 1,
  });
  let startedUpgrade = false;
  const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
    if (init?.method === "POST") return Response.json({ token: "tok" });
    startedUpgrade = true;
    return new Promise<Response>(() => {});
  });
  const adapter = admittedKaraokeAdapter({
    env: f.env,
    store: f.store,
    ticketId: "up-timeout",
    learnerGeneration: 1,
    apiKey: "fixture-key",
    admissionRequired: true,
    connect,
  });
  try {
    const run = adapter.start(startInput).then(
      () => null,
      (error) => error,
    );
    for (let i = 0; i < 200 && !startedUpgrade; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(startedUpgrade, true);
    t.mock.timers.tick(20_000);
    const error = await run;
    assert.ok(error instanceof Error);
    assert.match(error.message, /upgrade_timeout/);
    assert.equal(f.admission.get("karaoke:up-timeout:stream:1")?.state, "unknown");
    assert.throws(
      () =>
        f.admission.reserve({
          communityId: f.policy.communityId,
          keyGeneration: f.policy.keyGeneration,
          channel: "telegram-trial",
          requestId: "after-timeout",
          payloadDigest: digest("fixture"),
          units: 1,
        }),
      /capacity_reserved/,
    );
  } finally {
    await adapter.close();
    f.close();
  }
});

test("refused upgrades reach communitySpeechService status and good tokens do not clear it", async () => {
  const f = speechRepairFixture();
  let clock = 1_700_000_000_000;
  let upgradeReply: () => Response = () => new Response(null, { status: 401 });
  const handler = communitySpeechService({
    vault: {
      async useApiKey<T>(use: (apiKey: string) => Promise<T>) {
        return use("fixture-key");
      },
    },
    now: () => clock,
    send: async () => Response.json({ token: "tok" }),
  });
  const speechService = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) =>
      handler(new Request(input, init)),
  };
  const status = async () =>
    (await (
      await speechService.fetch("https://api.elevenlabs.io/status", { method: "POST" })
    ).json()) as { refusedAt?: number };
  const connect = makeElevenLabsKaraokeSocketConnect(
    async () => upgradeReply(),
    { tokenFetch: (input, init) => speechService.fetch(input, init) },
  );
  const startOnce = (ticketId: string) =>
    admittedKaraokeAdapter({
      env: f.env,
      store: f.store,
      ticketId,
      learnerGeneration: 1,
      admissionRequired: true,
      speechService,
      connect,
    }).start(startInput);
  try {
    // Immediate notice on 401 upgrade refusal; good token does not clear it.
    await assert.rejects(startOnce("u401"), /upgrade_failed_401/);
    assert.deepEqual(await status(), { refusedAt: clock });
    await speechService.fetch("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", { method: "POST" });
    assert.deepEqual(await status(), { refusedAt: clock });

    // A succeeded upgrade clears the notice.
    upgradeReply = () => Object.assign(new Response(null), { webSocket: new SimulatedSocket() });
    await startOnce("u-ok1");
    assert.deepEqual(await status(), {});

    // Sustained 429 upgrade refusals across 2 minutes notify even with 200 token mints in between.
    upgradeReply = () => new Response(null, { status: 429 });
    clock += 1_000;
    const limitStart = clock;
    await assert.rejects(startOnce("u429-1"), /upgrade_failed_429/);
    assert.deepEqual(await status(), {});
    clock += SPEECH_LIMIT_HOLD_MS;
    await assert.rejects(startOnce("u429-2"), /upgrade_failed_429/);
    assert.deepEqual(await status(), { refusedAt: limitStart });
    await speechService.fetch("https://api.elevenlabs.io/v1/single-use-token/realtime_scribe", { method: "POST" });
    assert.deepEqual(await status(), { refusedAt: limitStart });

    upgradeReply = () => Object.assign(new Response(null), { webSocket: new SimulatedSocket() });
    await startOnce("u-ok2");
    assert.deepEqual(await status(), {});
  } finally {
    f.close();
  }
});

// Failure modes for per-take member charging when no start succeeds:
// 1. Five uncertain starts on one failed take lock a member out of their day.
// 2. Skipping member attribution also skips the site's paid budget cap.
// 3. A refused (0-cost) first start exempts the second start from member charging.
// 4. A member already at their daily limit bypasses the limit on a new take.
// 5. A take that succeeds on retry charges the member twice, or a later
//    post-success reconnect skips the member limit.
test("a failed take counts at most once against the member while every uncertain start stays charged to the site", async () => {
  const member = "0x" + "1".repeat(40);
  const f = speechRepairFixture({
    dailyUnits: 10,
    websiteStudyReservedUnits: 1,
    telegramTrialUnits: 0,
    perAccountDailyUnits: 2,
  });
  let mode: "503" | "429-then-ok" | "503-then-ok" = "503";
  let attempt = 0;
  const sockets: SimulatedSocket[] = [];
  const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
    if (init?.method === "POST") return Response.json({ token: "tok" });
    attempt++;
    if (mode === "503") return new Response(null, { status: 503 });
    if (mode === "429-then-ok" && attempt === 1)
      return new Response(null, { status: 429 });
    if (mode === "503-then-ok" && attempt === 1)
      return new Response(null, { status: 503 });
    const socket = new SimulatedSocket();
    sockets.push(socket);
    return Object.assign(new Response(null), { webSocket: socket });
  });
  const makeRelay = (ticketId: string) =>
    new KaraokeAudioRelay({
      sessionId: ticketId,
      attemptId: `attempt-${ticketId}`,
      lines: [],
      delay: async () => {},
      createAdapter: () =>
        admittedKaraokeAdapter({
          env: f.env,
          store: f.store,
          ticketId,
          member,
          learnerGeneration: 1,
          apiKey: "fixture-key",
          admissionRequired: true,
          connect,
        }),
    });
  try {
    // Take 1: 5 uncertain 503 starts -> 5 site units charged, only 1 member unit.
    const failed = makeRelay("take-failed");
    await failed.audio(audio(1));
    await ready(() => failed.terminal !== null);
    assert.equal(failed.terminal, "stt_reconnect_failed");
    assert.equal(attempt, MAX_RECONNECT_ATTEMPTS);
    for (let i = 1; i <= MAX_RECONNECT_ATTEMPTS; i++) {
      const row = f.admission.get(`karaoke:take-failed:stream:${i}`);
      assert.equal(row?.state, "unknown");
      assert.equal(Boolean(row?.memberDigest), i === 1, `stream ${i} member attribution`);
    }
    await failed.close();

    // Take 2: 429 refusal on stream 1 costs 0, so stream 2 still charges the member (2/2)
    // and succeeds. Site now has 6/9 non-study units used.
    mode = "429-then-ok";
    attempt = 0;
    const recovered = makeRelay("take-recovered");
    await recovered.audio(audio(1));
    await ready(() => sockets.length === 1);
    assert.equal(f.admission.get("karaoke:take-recovered:stream:1")?.state, "refused");
    const okRow = f.admission.get("karaoke:take-recovered:stream:2");
    assert.equal(okRow?.state, "succeeded");
    assert.equal(Boolean(okRow?.memberDigest), true);

    // Post-success reconnect on take 2 still checks the member limit (now 2/2 -> refused).
    sockets[0]!.drop();
    await ready(() => recovered.terminal !== null);
    assert.equal(recovered.terminal, "stt_speech_member_daily_limit_reached");
    await recovered.close();

    // Take 3: member is at 2/2, so a new take is refused immediately on stream 1.
    mode = "503-then-ok";
    attempt = 0;
    const blocked = makeRelay("take-blocked");
    await blocked.audio(audio(1));
    assert.equal(blocked.terminal, "stt_speech_member_daily_limit_reached");
    assert.equal(attempt, 0);
    await blocked.close();

    // Site budget still reflects all 5 uncertain starts + 1 succeeded start = 6 of 9 non-study units.
    assert.equal(f.admission.hasCapacity("website-karaoke", 3), true);
    assert.equal(f.admission.hasCapacity("website-karaoke", 4), false);

    // Another member: stream 1 is uncertain (1 member unit, 1 site unit), stream 2 succeeds
    // (0 extra member units, 1 extra site unit -> 1 member unit total, 2 site units total).
    const otherMember = "0x" + "2".repeat(40);
    mode = "503-then-ok";
    attempt = 0;
    const retryOk = new KaraokeAudioRelay({
      sessionId: "take-retry-ok",
      attemptId: "attempt-take-retry-ok",
      lines: [],
      delay: async () => {},
      createAdapter: () =>
        admittedKaraokeAdapter({
          env: f.env,
          store: f.store,
          ticketId: "take-retry-ok",
          member: otherMember,
          learnerGeneration: 1,
          apiKey: "fixture-key",
          admissionRequired: true,
          connect,
        }),
    });
    await retryOk.audio(audio(1));
    await ready(() => sockets.length === 2);
    assert.equal(f.admission.get("karaoke:take-retry-ok:stream:1")?.state, "unknown");
    assert.equal(Boolean(f.admission.get("karaoke:take-retry-ok:stream:1")?.memberDigest), true);
    assert.equal(f.admission.get("karaoke:take-retry-ok:stream:2")?.state, "succeeded");
    assert.equal(Boolean(f.admission.get("karaoke:take-retry-ok:stream:2")?.memberDigest), false);
    assert.equal(f.admission.hasCapacity("website-karaoke", 1), true);
    assert.equal(f.admission.hasCapacity("website-karaoke", 2), false);
    await retryOk.close();
  } finally {
    f.close();
  }
});
