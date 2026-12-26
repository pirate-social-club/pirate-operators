import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { checkElevenLabsAccess } from "../deploy/linux/community-speech-access.ts";
import {
  createCommunitySpeechCredential,
  type CommunitySpeechCredentialInputs,
} from "../deploy/linux/community-speech-credential.ts";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import {
  fetchCommunitySpeechSocket,
  listenCommunitySpeech,
} from "../deploy/linux/community-speech-socket.ts";
import { createWeb2SpeechSetup } from "../apps/community-wizard/server/web2-speech-setup.ts";
import {
  elevenLabsAccepts,
  elevenLabsInvalidKey,
  elevenLabsMissingPermission,
  elevenLabsRefusal,
} from "./fixtures/elevenlabs.ts";

// Ways checking the community's ElevenLabs key can fail the operator:
// 1. A key that cannot transcribe or align is accepted, and Study or Karaoke
//    then fails for members: also when ElevenLabs only failed to say no.
// 2. The silent recording is refused for its content, and a good key is
//    declined for it.
// 3. A restricted or unfunded key reads as a wrong key, so the operator copies
//    it again instead of fixing it.
// 4. Trouble at ElevenLabs reads as a declined key.
// 5. A refusal, or the state kept from it, carries the key or anything else
//    ElevenLabs wrote.
// 6. A declined replacement disturbs the key in use.

const KEY = "sk_fixture_community_key";
const USER = "/v1/user";
const TOKEN = "/v1/single-use-token/realtime_scribe";
const TRANSCRIBE = "/v1/speech-to-text";
const ALIGN = "/v1/forced-alignment";

type Replies = Partial<Record<string, () => Response>>;

/** ElevenLabs accepting the key, except where `replies` says otherwise. */
function elevenLabs(replies: Replies) {
  const asked: string[] = [];
  return {
    asked,
    send: async (request: Request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      return replies[pathname]?.() ?? elevenLabsAccepts(request);
    },
  };
}
const check = (replies: Replies) => checkElevenLabsAccess(KEY, elevenLabs(replies).send);

test("a key is accepted only after ElevenLabs lets it do everything Study and Karaoke need", async () => {
  const provider = elevenLabs({});
  assert.equal((await checkElevenLabsAccess(KEY, provider.send)).state, "ok");
  assert.deepEqual(provider.asked, [USER, TOKEN, TRANSCRIBE, ALIGN]);
});

test("the real requests carry the key and a recording ElevenLabs can read", async (t) => {
  const seen: Array<{ method: string; path: string; key: string | null; form: FormData | null }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const type = req.headers["content-type"];
    seen.push({
      method: req.method!,
      path: req.url!,
      key: (req.headers["xi-api-key"] as string) ?? null,
      form: type ? await new Response(body, { headers: { "content-type": type } }).formData() : null,
    });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ subscription: { tier: "starter" }, token: "single-use-fixture" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const outcome = await checkElevenLabsAccess(KEY, undefined, `http://127.0.0.1:${port}/v1/user`);
  assert.equal(outcome.state, "ok");
  assert.deepEqual(
    seen.map(({ method, path }) => `${method} ${path}`),
    [`GET ${USER}`, `POST ${TOKEN}`, `POST ${TRANSCRIBE}?enable_logging=true`, `POST ${ALIGN}`],
  );
  assert.ok(seen.every(({ key }) => key === KEY));
  for (const { form } of seen.slice(2)) {
    const file = form!.get("file") as File;
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.equal(file.type, "audio/wav");
    assert.equal(bytes.toString("latin1", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    // One second at 16 kHz, 16-bit mono.
    assert.equal(bytes.length, 44 + 32_000);
  }
  assert.equal(seen[2]!.form!.get("model_id"), "scribe_v2");
  assert.equal(seen[3]!.form!.get("text"), "hello");
});

/** ElevenLabs refusing one field of the request. */
const refusedField = (loc: unknown, msg: unknown) =>
  Response.json({ detail: [{ type: "value_error", loc, msg }] }, { status: 422 });
const noSpeech = () => refusedField(["body", "file"], "Value error, no speech detected in the file");

test("a silent recording refused for its content does not decline the key", async () => {
  for (const path of [TRANSCRIBE, ALIGN])
    assert.equal((await check({ [path]: noSpeech })).state, "ok", path);
  assert.equal(
    (await check({
      [TRANSCRIBE]: () => elevenLabsRefusal(400, "audio_too_short"),
      [ALIGN]: () => elevenLabsRefusal(422, "invalid_audio"),
    })).state,
    "ok",
  );
  assert.equal((await check({ [ALIGN]: () => elevenLabsRefusal(400, "invalid_content") })).state, "ok");
  // Unless what it refuses is the key.
  assert.deepEqual(await check({ [TRANSCRIBE]: () => elevenLabsRefusal(400, "quota_exceeded") }), {
    state: "declined",
    reason: "no_credits",
  });
});

const unexplained = [
  () => new Response(null),
  () => Response.json({ detail: "Bad request" }),
  () => Response.json({ detail: [{ loc: ["body", "file"], msg: "field required" }] }),
  () => elevenLabsRefusal(200, "invalid_parameters"),
  () => elevenLabsRefusal(200, "file_too_large"),
  () => refusedField(["body", "model_id"], "no speech model by that name"),
  () => refusedField(["body", "file"], null),
  () => refusedField("file", "no speech"),
  () => refusedField(["file"], "no speech"),
  () => refusedField(["query", "file"], "no speech"),
  () => refusedField(["body", "file", "name"], "no speech"),
  () => Response.json({ detail: [] }),
  () => Response.json({ detail: [null] }),
  () => Response.json({ detail: "no speech in file" }),
  () => Response.json({ detail: [{ loc: ["body", "text"], msg: "field required" }, { loc: ["body", "file"], msg: "no speech" }] }),
];
const refuses = (status: number, reply: () => Response) => () => new Response(reply().body, { status });

test("an unexplained refusal of the recording proves nothing about the key", async () => {
  for (const path of [TRANSCRIBE, ALIGN])
    for (const status of [400, 413, 415, 422])
      for (const [index, reply] of unexplained.entries())
        assert.deepEqual(
          await check({ [path]: refuses(status, reply) }),
          { state: "unavailable" },
          `${path} ${status} ${index}`,
        );
  // Only the status ElevenLabs uses for it.
  for (const path of [TRANSCRIBE, ALIGN])
    for (const status of [400, 413, 415, 500])
      assert.deepEqual(await check({ [path]: refuses(status, noSpeech) }), { state: "unavailable" });
});

test("the realtime token, which takes no recording, is never excused by one", async () => {
  for (const status of [400, 413, 415, 422])
    for (const reply of [
      ...unexplained,
      noSpeech,
      () => elevenLabsRefusal(200, "audio_too_short"),
      () => elevenLabsRefusal(200, "invalid_audio"),
      () => elevenLabsRefusal(200, "invalid_content"),
    ])
      assert.deepEqual(await check({ [TOKEN]: refuses(status, reply) }), { state: "unavailable" });
});

test("success without the answer asked for proves nothing about the key", async () => {
  for (const body of ["", "not json", "null", "[]", "{}", '{"token":""}', '{"token":" "}', '{"token":7}'])
    assert.deepEqual(await check({ [TOKEN]: () => new Response(body) }), { state: "unavailable" }, body);
  for (const path of [TOKEN, TRANSCRIBE, ALIGN])
    for (const reply of [() => new Response(null, { status: 204 }), () => new Response("")])
      assert.deepEqual(await check({ [path]: reply }), { state: "unavailable" }, path);
});

test("each refusal says what its owner has to fix", async () => {
  const declined = async (replies: Replies, expected: object) =>
    assert.deepEqual(await check(replies), { state: "declined", ...expected });

  await declined({ [USER]: elevenLabsInvalidKey }, { reason: "invalid_key" });
  await declined({ [USER]: () => new Response("<html>", { status: 401 }) }, { reason: "invalid_key" });
  // A key deleted during the check.
  await declined({ [ALIGN]: elevenLabsInvalidKey }, { reason: "invalid_key" });

  await declined(
    { [ALIGN]: () => elevenLabsMissingPermission("forced_alignment") },
    { reason: "missing_permission", missing: ["forced_alignment"] },
  );
  await declined(
    { [TRANSCRIBE]: () => elevenLabsMissingPermission("speech_to_text") },
    { reason: "missing_permission", missing: ["speech_to_text"] },
  );
  // Every missing permission in one visit, also when ElevenLabs names none.
  await declined(
    {
      [USER]: () => elevenLabsMissingPermission("user_read"),
      [TOKEN]: () => elevenLabsMissingPermission("speech_to_text"),
      [ALIGN]: () => new Response("", { status: 403 }),
    },
    { reason: "missing_permission", missing: ["user_read", "speech_to_text", "forced_alignment"] },
  );
  await declined(
    { [TRANSCRIBE]: () => new Response("", { status: 401 }) },
    { reason: "missing_permission", missing: ["speech_to_text"] },
  );

  for (const reply of [
    () => elevenLabsRefusal(401, "quota_exceeded"),
    () => elevenLabsRefusal(402, "payment_required"),
    () => new Response("", { status: 402 }),
  ]) {
    await declined({ [USER]: reply }, { reason: "no_credits" });
    await declined({ [TRANSCRIBE]: reply }, { reason: "no_credits" });
  }
  await declined({ [TOKEN]: () => elevenLabsRefusal(401, "detected_unusual_activity") }, { reason: "refused" });
});

test("trouble at ElevenLabs never declines a key", async () => {
  for (const path of [USER, TOKEN, TRANSCRIBE, ALIGN]) {
    for (const status of [302, 404, 429, 500, 503])
      assert.deepEqual(await check({ [path]: () => new Response(null, { status }) }), { state: "unavailable" }, `${path} ${status}`);
    assert.deepEqual(
      await check({ [path]: () => elevenLabsRefusal(429, "system_busy") }),
      { state: "unavailable" },
    );
    const lost = await check({
      [path]: () => {
        throw new TypeError("fetch failed");
      },
    });
    assert.deepEqual(lost, { state: "unavailable" });
  }
  for (const body of ["", "not json", "[]", "null"])
    assert.equal((await check({ [USER]: () => new Response(body) })).state, "unavailable");
  // What the operator can already fix is still said.
  assert.deepEqual(
    await check({
      [TOKEN]: () => elevenLabsMissingPermission("speech_to_text"),
      [ALIGN]: () => new Response(null, { status: 503 }),
    }),
    { state: "declined", reason: "missing_permission", missing: ["speech_to_text"] },
  );
});

/** A vault over a real private directory. */
async function vault(t: TestContext, send: (request: Request) => Promise<Response>) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "community-speech-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const masterKey = Buffer.alloc(32, 7);
  const speech = await createCommunitySpeechCredential({
    directory,
    lease: { assertHeld: async () => {} },
    channel: {
      withKey: (_ref: string, _generation: number, use: (key: Buffer) => unknown) => use(masterKey),
    },
    keyRef: "speech-key",
    keyGeneration: 1,
    installationId: "installation-fixture",
    send,
  } as unknown as CommunitySpeechCredentialInputs);
  const setup = createWeb2SpeechSetup({ speech });
  return {
    speech,
    setup,
    async everythingKept() {
      const files = await Promise.all((await readdir(directory)).map((name) => readFile(join(directory, name), "utf8")));
      return files.join("\n");
    },
  };
}

test("a declined replacement keeps the key in use and says why, without keeping what ElevenLabs wrote", async (t) => {
  const good = "sk_fixture_first_key", restricted = "sk_fixture_second_key";
  let savedKeyReply: (() => Response) | undefined;
  const { speech, setup, everythingKept } = await vault(t, async (request) => {
    const key = request.headers.get("xi-api-key");
    const { pathname } = new URL(request.url);
    if (key === good) return (pathname === ALIGN && savedKeyReply?.()) || elevenLabsAccepts(request);
    // A careless provider error that repeats the key and the account.
    if (pathname === USER) return elevenLabsAccepts(request);
    return elevenLabsRefusal(
      401,
      "missing_permissions",
      `Key ${key} of owner@example.test is missing the permission speech_to_text`,
    );
  });
  const save = (apiKey: string, requestId: string, baseGeneration: number | null) =>
    setup.act("speech-save", { apiKey, requestId, baseGeneration });

  assert.deepEqual(await save(good, "a".repeat(32), null), {
    action: "speech-save",
    state: "saved",
    generation: 1,
    recovered: false,
  });
  const refused = await save(restricted, "b".repeat(32), 1);
  assert.deepEqual(refused, {
    action: "speech-save",
    state: "declined",
    reason: "missing_permission",
    missing: ["speech_to_text"],
  });
  assert.equal(await speech.useApiKey(async (key) => key), good);
  assert.deepEqual(await setup.act("speech-reconcile", { requestId: "b".repeat(32) }), {
    action: "speech-reconcile",
    state: "not-saved",
  });
  assert.equal((await setup.read())?.definitiveObservation?.outcome, "ok");

  // The saved key loses a permission: that is remembered for the next visit.
  savedKeyReply = () =>
    elevenLabsRefusal(401, "missing_permissions", `Key ${good} is missing the permission forced_alignment`);
  const checked = await setup.act("speech-check", {});
  assert.deepEqual(checked, {
    action: "speech-check",
    state: "declined",
    reason: "missing_permission",
    missing: ["forced_alignment"],
  });
  // A later check that cannot reach ElevenLabs does not forget it.
  savedKeyReply = () => new Response(null, { status: 503 });
  assert.deepEqual(await setup.act("speech-check", {}), { action: "speech-check", state: "unavailable" });
  const view = await setup.read();
  assert.equal(view?.observation?.outcome, "unavailable");
  assert.deepEqual(view?.definitiveObservation?.refusal, {
    reason: "missing_permission",
    missing: ["forced_alignment"],
  });
  savedKeyReply = undefined;
  assert.deepEqual(await setup.act("speech-check", {}), { action: "speech-check", state: "ok" });
  assert.equal((await setup.read())?.definitiveObservation?.refusal, undefined);

  const said = JSON.stringify([refused, checked, view]) + (await everythingKept());
  for (const secret of [good, restricted, "owner@example.test", "missing the permission"])
    assert.equal(said.includes(secret), false, secret);
});

test("a save ElevenLabs never answered keeps nothing", async (t) => {
  const { setup } = await vault(t, async () => {
    throw new TypeError("fetch failed");
  });
  assert.deepEqual(await setup.act("speech-save", { apiKey: KEY, requestId: "c".repeat(32), baseGeneration: null }), {
    action: "speech-save",
    state: "unavailable",
  });
  assert.deepEqual(await setup.read(), { state: "empty" });
});

test("after a lost reply a speech key counts as saved only if it is the active generation", async (t) => {
  const first = "sk_fixture_speech_gen1", second = "sk_fixture_speech_gen2";
  const { setup } = await vault(t, async (request) => elevenLabsAccepts(request));
  const r1 = "1".repeat(32), r2 = "2".repeat(32);

  assert.deepEqual(await setup.act("speech-save", { apiKey: first, requestId: r1, baseGeneration: null }), {
    action: "speech-save",
    state: "saved",
    generation: 1,
    recovered: false,
  });
  assert.deepEqual(await setup.act("speech-reconcile", { requestId: r1 }), {
    action: "speech-reconcile",
    state: "saved",
    generation: 1,
  });

  // Another window replaces the key with generation 2.
  assert.deepEqual(await setup.act("speech-save", { apiKey: second, requestId: r2, baseGeneration: 1 }), {
    action: "speech-save",
    state: "saved",
    generation: 2,
    recovered: false,
  });
  assert.deepEqual(await setup.act("speech-reconcile", { requestId: r2 }), {
    action: "speech-reconcile",
    state: "saved",
    generation: 2,
  });
  assert.deepEqual(await setup.act("speech-reconcile", { requestId: r1 }), {
    action: "speech-reconcile",
    state: "not-saved",
  });
  await assert.rejects(
    setup.act("speech-save", { apiKey: first, requestId: r1, baseGeneration: null }),
    /speech_credential_generation_changed/,
  );
});

test("web2-speech-setup reads live refusals from speech /status and says nothing new when unread", async (t) => {
  const secretKey = "sk_fixture_live_speech_key";
  let clock = Date.UTC(2026, 11, 26, 10, 0, 0);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "speech-st-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "vault"), { mode: 0o700 });
  const masterKey = Buffer.alloc(32, 9);
  const speech = await createCommunitySpeechCredential({
    directory: join(directory, "vault"),
    lease: { assertHeld: async () => {} },
    channel: {
      withKey: (_ref: string, _generation: number, use: (key: Buffer) => unknown) => use(masterKey),
    },
    keyRef: "speech-key",
    keyGeneration: 1,
    installationId: "installation-fixture",
    now: () => Math.floor(clock / 1000),
    send: async (request: Request) => elevenLabsAccepts(request),
  } as unknown as CommunitySpeechCredentialInputs);

  await speech.checkAndSave({ requestId: "a".repeat(32), apiKey: secretKey, baseGeneration: null });

  let upstreamReply: () => Response = () => Response.json({ text: "ok" });
  const listener = await listenCommunitySpeech(
    join(directory, "readback"),
    communitySpeechService({
      vault: speech,
      now: () => clock,
      send: async () => upstreamReply(),
    }),
  );
  t.after(() => listener.close());

  const overSocket = (request: Request) => fetchCommunitySpeechSocket(listener.socketPath, request);
  const setup = createWeb2SpeechSetup({ speech, speechService: overSocket });

  // No refusal yet.
  assert.equal((await setup.read())?.refusedAt, undefined);

  // Live speech refusal surfaces refusedAt in setup.read() without leaking the key.
  clock += 5_000;
  upstreamReply = () => new Response("payment required", { status: 402 });
  const failed = await overSocket(
    new Request("https://api.elevenlabs.io/v1/speech-to-text?enable_logging=true", { method: "POST" }),
  );
  assert.equal(failed.status, 402);
  const refusedView = await setup.read();
  assert.equal(refusedView?.state, "saved");
  assert.equal(refusedView?.refusedAt, clock);
  assert.equal(JSON.stringify(refusedView).includes(secretKey), false);

  // A passing recheck clears the refusal reported by /status.
  clock += 10_000;
  assert.deepEqual(await setup.act("speech-check", {}), { action: "speech-check", state: "ok" });
  assert.equal((await setup.read())?.refusedAt, undefined);

  // Unreadable /status (non-200, invalid JSON, thrown transport error) says nothing new.
  for (const broken of [
    async () => new Response("unavailable", { status: 503 }),
    async () => new Response("not-json", { status: 200 }),
    async () => {
      throw new Error("ECONNREFUSED");
    },
  ]) {
    const fallbackSetup = createWeb2SpeechSetup({ speech, speechService: broken });
    const view = await fallbackSetup.read();
    assert.equal(view?.state, "saved");
    assert.equal(view?.refusedAt, undefined);
  }
});
