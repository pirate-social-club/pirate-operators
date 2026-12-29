import test from "node:test";
import assert from "node:assert/strict";
import {
  KaraokeAudioRelay,
  MAX_RECONNECT_ATTEMPTS,
  reconnectBackoffMs,
  TERMINAL_CALLBACK_TIMEOUT_MS,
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
import { FORGIVEN_MEMBER_KARAOKE_UNITS } from "../services/study-speech-admission.ts";
import { forgiveFailedKaraokeTake } from "../services/study-speech-reservation.ts";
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

// Failure modes for bounded failed-take forgiveness (perAccountDailyUnits + FORGIVEN_MEMBER_KARAOKE_UNITS):
// 1. 30 failing takes in a row cause more than perAccountDailyUnits + 5 paid starts.
// 2. 10 concurrent failing takes race past the per-day cap + forgiven cap.
// 3. Restarting the relay mid-take resets the retry counter and allows unbounded starts.
// 4. A lost resolve (start stuck in 'dispatched') is forgiven instead of staying charged.
// 5. Calling forgiveness twice, or on a take with a succeeded start, forgives extra units.
test("bounded failed-take forgiveness caps paid starts at daily units plus forgiven limit across sequential, concurrent, restart and lost-answer failures", async () => {
  const member = "0x" + "1".repeat(40);
  const dailyMember = 10;
  const maxPaid = dailyMember + FORGIVEN_MEMBER_KARAOKE_UNITS;
  const countPaidStarts = (db: ReturnType<typeof speechRepairFixture>["db"]) =>
    Number(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM speech_reservations WHERE state IN ('reserved','dispatched','succeeded','unknown')",
          )
          .get() as { n: number }
      ).n,
    );

  // 1. 30 failing takes one after another.
  {
    const f = speechRepairFixture({
      dailyUnits: 200,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
      perAccountDailyUnits: dailyMember,
    });
    let calls = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      calls++;
      return new Response(null, { status: 503 });
    });
    try {
      for (let t = 1; t <= 30; t++) {
        const ticketId = `seq-${t}`;
        const relay = new KaraokeAudioRelay({
          sessionId: ticketId,
          attemptId: `attempt-${ticketId}`,
          lines: [],
          delay: async () => {},
          onTerminal: () =>
            forgiveFailedKaraokeTake(f.env, ticketId).then(() => undefined),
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
        await relay.audio(audio(1));
        await ready(() => relay.terminal !== null);
        await relay.close();
        // Calling forgiveness a second time is idempotent.
        assert.deepEqual(await forgiveFailedKaraokeTake(f.env, ticketId), {
          forgiven: 0,
        });
        if (t === 1) {
          // Take 1 made 5 uncertain starts: 1 stays charged to member, 4 forgiven, 5 to site.
          assert.equal(calls, MAX_RECONNECT_ATTEMPTS);
          assert.equal(Boolean(f.admission.get("karaoke:seq-1:stream:1")?.memberDigest), true);
          for (let s = 2; s <= MAX_RECONNECT_ATTEMPTS; s++) {
            const row = f.admission.get(`karaoke:seq-1:stream:${s}`);
            assert.equal(row?.state, "unknown");
            assert.equal(row?.memberDigest, undefined);
            assert.equal(Boolean(row?.forgivenMemberDigest), true);
          }
        }
      }
      assert.equal(calls, maxPaid, "30 sequential failing takes must never exceed daily + forgiven");
      assert.equal(countPaidStarts(f.db), maxPaid);
      assert.equal(f.admission.hasCapacity("website-karaoke", 199 - maxPaid), true);
      assert.equal(f.admission.hasCapacity("website-karaoke", 200 - maxPaid), false);
    } finally {
      f.close();
    }
  }

  // 2. 10 failing takes at once (concurrent).
  {
    const f = speechRepairFixture({
      dailyUnits: 200,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
      perAccountDailyUnits: dailyMember,
    });
    let calls = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      calls++;
      return new Response(null, { status: 503 });
    });
    try {
      const relays = Array.from({ length: 10 }, (_, idx) => {
        const ticketId = `conc-${idx + 1}`;
        return new KaraokeAudioRelay({
          sessionId: ticketId,
          attemptId: `attempt-${ticketId}`,
          lines: [],
          delay: async () => {},
          onTerminal: () =>
            forgiveFailedKaraokeTake(f.env, ticketId).then(() => undefined),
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
      });
      await Promise.all(
        relays.map(async (relay) => {
          await relay.audio(audio(1));
          await ready(() => relay.terminal !== null);
          await relay.close();
        }),
      );
      assert.ok(calls <= maxPaid, `concurrent paid starts ${calls} must be <= ${maxPaid}`);
      assert.equal(countPaidStarts(f.db), calls);
    } finally {
      f.close();
    }
  }

  // 3. Restart at every step on a single ticket (relay snapshot restored each time).
  {
    const f = speechRepairFixture({
      dailyUnits: 200,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
      perAccountDailyUnits: dailyMember,
    });
    let calls = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      calls++;
      return new Response(null, { status: 503 });
    });
    try {
      let saved: KaraokeRelaySnapshot | undefined;
      for (let step = 1; step <= 25; step++) {
        const relay = new KaraokeAudioRelay({
          sessionId: "restart-ticket",
          attemptId: "attempt-restart",
          lines: [],
          restore: saved,
          persist: (snapshot) => {
            saved = structuredClone(snapshot);
          },
          // Never complete reconnect inside one instance: simulate DO eviction after stream 1.
          delay: () => new Promise<void>(() => {}),
          onTerminal: () =>
            forgiveFailedKaraokeTake(f.env, "restart-ticket").then(() => undefined),
          createAdapter: () =>
            admittedKaraokeAdapter({
              env: f.env,
              store: f.store,
              ticketId: "restart-ticket",
              member,
              learnerGeneration: 1,
              apiKey: "fixture-key",
              admissionRequired: true,
              connect,
            }),
        });
        await relay.audio(audio(step));
        await relay.close();
      }
      // Every restart charged the member before sending; no forgiveness ran before terminal,
      // and once terminal hit the member limit, at most FORGIVEN_MEMBER_KARAOKE_UNITS extras
      // were forgiven. Total paid starts stay <= daily + forgiven.
      assert.ok(calls <= maxPaid, `restart paid starts ${calls} must be <= ${maxPaid}`);
      assert.equal(countPaidStarts(f.db), calls);
    } finally {
      f.close();
    }
  }

  // 4. Lost answer (resolve fails / start remains 'dispatched') and succeeded take:
  //    neither may be forgiven.
  {
    const f = speechRepairFixture({
      dailyUnits: 50,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
      perAccountDailyUnits: dailyMember,
    });
    const baseBudget = f.env.SPEECH_BUDGET!;
    let dropResolve = false;
    const lossyEnv: typeof f.env = {
      ...f.env,
      SPEECH_BUDGET: {
        getByName(name: string) {
          const inner = baseBudget.getByName(name);
          return {
            ...inner,
            resolve: async (...args: Parameters<typeof inner.resolve>) => {
              if (dropResolve) throw new Error("simulated lost budget resolve");
              return inner.resolve(...args);
            },
          };
        },
      } as unknown as typeof f.env.SPEECH_BUDGET,
    };
    let attempt = 0;
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      attempt++;
      if (attempt === 2) dropResolve = true;
      return new Response(null, { status: 503 });
    });
    try {
      const relay = new KaraokeAudioRelay({
        sessionId: "lost-answer",
        attemptId: "attempt-lost",
        lines: [],
        delay: async () => {},
        onTerminal: () =>
          forgiveFailedKaraokeTake(lossyEnv, "lost-answer").then(() => undefined),
        createAdapter: () =>
          admittedKaraokeAdapter({
            env: lossyEnv,
            store: f.store,
            ticketId: "lost-answer",
            member,
            learnerGeneration: 1,
            apiKey: "fixture-key",
            admissionRequired: true,
            connect,
          }),
      });
      await relay.audio(audio(1));
      await ready(() => relay.terminal !== null);
      await relay.close();
      // Stream 2 remained 'dispatched' because its resolve was lost -> 0 forgiven, member stays charged.
      assert.equal(f.admission.get("karaoke:lost-answer:stream:2")?.state, "dispatched");
      for (let i = 1; i <= MAX_RECONNECT_ATTEMPTS; i++) {
        assert.equal(
          Boolean(f.admission.get(`karaoke:lost-answer:stream:${i}`)?.memberDigest),
          true,
        );
      }

      // A take where stream 1 is uncertain and stream 2 succeeds is never forgiven.
      let okAttempt = 0;
      const okConnect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
        if (init?.method === "POST") return Response.json({ token: "tok" });
        okAttempt++;
        if (okAttempt === 1) return new Response(null, { status: 503 });
        return Object.assign(new Response(null), { webSocket: new SimulatedSocket() });
      });
      const okRelay = new KaraokeAudioRelay({
        sessionId: "retry-succeeded",
        attemptId: "attempt-ok",
        lines: [],
        delay: async () => {},
        createAdapter: () =>
          admittedKaraokeAdapter({
            env: f.env,
            store: f.store,
            ticketId: "retry-succeeded",
            member,
            learnerGeneration: 1,
            apiKey: "fixture-key",
            admissionRequired: true,
            connect: okConnect,
          }),
      });
      await okRelay.audio(audio(1));
      await ready(() => okAttempt === 2);
      assert.deepEqual(await forgiveFailedKaraokeTake(f.env, "retry-succeeded"), {
        forgiven: 0,
      });
      await okRelay.close();
    } finally {
      f.close();
    }
  }

  // 5. If forgiveness stalls, close() waits at most TERMINAL_CALLBACK_TIMEOUT_MS (2s)
  //    and leaves the starts charged.
  {
    const f = speechRepairFixture({
      dailyUnits: 50,
      websiteStudyReservedUnits: 1,
      telegramTrialUnits: 0,
      perAccountDailyUnits: dailyMember,
    });
    const connect = makeElevenLabsKaraokeSocketConnect(async (_req, init) => {
      if (init?.method === "POST") return Response.json({ token: "tok" });
      return new Response(null, { status: 503 });
    });
    let timeoutMs = -1;
    let triggerTimeout: (() => void) | null = null;
    try {
      const relay = new KaraokeAudioRelay({
        sessionId: "stalled-forgive",
        attemptId: "attempt-stalled",
        lines: [],
        delay: async () => {},
        setTimer: (cb, ms) => {
          timeoutMs = ms;
          triggerTimeout = cb;
          return 1;
        },
        clearTimer: () => {},
        onTerminal: () => new Promise<void>(() => {}),
        createAdapter: () =>
          admittedKaraokeAdapter({
            env: f.env,
            store: f.store,
            ticketId: "stalled-forgive",
            member,
            learnerGeneration: 1,
            apiKey: "fixture-key",
            admissionRequired: true,
            connect,
          }),
      });
      await relay.audio(audio(1));
      await ready(() => relay.terminal !== null);
      const closing = relay.close();
      await ready(() => triggerTimeout !== null);
      assert.equal(timeoutMs, TERMINAL_CALLBACK_TIMEOUT_MS);
      triggerTimeout!();
      await closing;
      for (let i = 1; i <= MAX_RECONNECT_ATTEMPTS; i++) {
        assert.equal(
          Boolean(f.admission.get(`karaoke:stalled-forgive:stream:${i}`)?.memberDigest),
          true,
        );
      }
    } finally {
      f.close();
    }
  }
});
