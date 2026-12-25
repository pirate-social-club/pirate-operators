import test from "node:test";
import assert from "node:assert/strict";
import {
  makeStudyTranscriber,
  MAX_STUDY_SPEECH_RESPONSE_BYTES,
  StudySpeechError,
  STUDY_SPEECH_ENDPOINT,
} from "../packages/study/speech-transcriber.ts";

import { elevenLabsMissingPermission, elevenLabsRefusal } from "./fixtures/elevenlabs.ts";

const audio = new Uint8Array([1, 2, 3]);
const refusedBy = async (reply: () => Response, timeoutMs?: number) =>
  makeStudyTranscriber("sk_fixture_key", async () => reply(), timeoutMs)
    .transcribe(audio, "audio/webm", "en")
    .then(
      () => assert.fail("the recording was refused"),
      (error: unknown) => {
        assert.ok(error instanceof StudySpeechError);
        return error;
      },
    );
test("Scribe transport pins model, retention, server credential and language without disclosing the reference", async () => {
  const transcriber = makeStudyTranscriber(
    "local-fixture-key",
    async (input, init) => {
      assert.equal(input, STUDY_SPEECH_ENDPOINT);
      assert.equal(init?.redirect, "manual");
      assert.equal(
        new Headers(init?.headers).get("xi-api-key"),
        "local-fixture-key",
      );
      const form = init?.body as FormData;
      assert.equal(form.get("model_id"), "scribe_v2");
      assert.equal(form.get("language_code"), "en");
      assert.equal(form.get("timestamps_granularity"), "word");
      assert.equal(form.get("reference"), null);
      return Response.json({
        text: "Hold me close",
        language_code: "en",
        language_probability: 0.99,
      });
    },
  );
  assert.equal(transcriber.providerRetention, "stored");
  assert.deepEqual(await transcriber.transcribe(audio, "audio/webm", "en-US"), {
    text: "Hold me close",
    language: "en",
    languageConfidence: 0.99,
  });
});
test("provider refusals and uncertain outcomes remain distinct, including malformed successful responses", async () => {
  for (const [status, outcome] of [
    [429, "known_failed"],
    [401, "known_failed"],
    [503, "unknown"],
    [408, "unknown"],
  ] as const) {
    await assert.rejects(
      makeStudyTranscriber(
        "fixture",
        async () => new Response("not retained", { status }),
      ).transcribe(audio, "audio/webm", "und"),
      (e: unknown) => e instanceof StudySpeechError && e.outcome === outcome,
    );
  }
  for (const body of [
    "not json",
    JSON.stringify({ text: "x".repeat(4097) }),
    JSON.stringify({ text: "x", language_probability: 2 }),
    "null",
  ]) {
    await assert.rejects(
      makeStudyTranscriber(
        "fixture",
        async () => new Response(body),
      ).transcribe(audio, "audio/webm", "und"),
      StudySpeechError,
    );
  }
});
test("body deadline cancels stalled streams and byte limits stop oversized provider output", async () => {
  let cancelled = false;
  await assert.rejects(
    makeStudyTranscriber(
      "fixture",
      async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        ),
      20,
    ).transcribe(audio, "audio/webm", "en"),
    /speech_timeout/,
  );
  assert.equal(cancelled, true);
  cancelled = false;
  await assert.rejects(
    makeStudyTranscriber(
      "fixture",
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(MAX_STUDY_SPEECH_RESPONSE_BYTES + 1));
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    ).transcribe(audio, "audio/webm", "en"),
    /speech_invalid_response/,
  );
  assert.equal(cancelled, true);
});

test("a refusal keeps ElevenLabs' status and known code, and nothing else it said", async () => {
  const provider = async (reply: () => Response) => (await refusedBy(reply)).provider;
  assert.deepEqual(await provider(() => elevenLabsRefusal(401, "invalid_api_key")), {
    httpStatus: 401,
    code: "invalid_api_key",
  });
  assert.deepEqual(await provider(() => elevenLabsMissingPermission("speech_to_text")), {
    httpStatus: 401,
    code: "missing_permissions",
    missing: ["speech_to_text"],
  });
  assert.deepEqual(await provider(() => elevenLabsRefusal(403, "missing_permissions")), {
    httpStatus: 403,
    code: "missing_permissions",
  });
  // The newer error shape, and the bare string ElevenLabs sometimes sends.
  assert.deepEqual(
    await provider(() =>
      Response.json(
        { detail: { type: "payment_required", code: "insufficient_credits", request_id: "r" } },
        { status: 402 },
      ),
    ),
    { httpStatus: 402, code: "insufficient_credits" },
  );
  assert.deepEqual(await provider(() => Response.json({ detail: "quota_exceeded" }, { status: 401 })), {
    httpStatus: 401,
    code: "quota_exceeded",
  });

  // Whatever else it wrote, an unknown code included, is dropped.
  const secret = "sk_fixture_key of owner@example.test";
  for (const reply of [
    () => elevenLabsRefusal(400, secret, secret),
    () => elevenLabsRefusal(400, "sk_fixture_key", secret),
    () => new Response(`<html>${secret}</html>`, { status: 400 }),
    () => Response.json({ detail: [{ msg: secret }] }, { status: 400 }),
    () => Response.json({ detail: { status: "invalid_api_key".repeat(2000) } }, { status: 400 }),
    () => Response.json(null, { status: 400 }),
    () => new Response(null, { status: 400 }),
  ])
    assert.deepEqual(await provider(reply), { httpStatus: 400 });

  // What members see does not change.
  const refused = await refusedBy(() => elevenLabsRefusal(401, "invalid_api_key"));
  assert.deepEqual([refused.code, refused.message, refused.outcome], [
    "speech_unavailable",
    "speech_unavailable",
    "known_failed",
  ]);
  const limited = await refusedBy(() => elevenLabsRefusal(429, "too_many_concurrent_requests"));
  assert.deepEqual([limited.code, limited.provider?.code], ["speech_rate_limited", "too_many_concurrent_requests"]);
  // ElevenLabs transcribed nothing it was not paid for.
  assert.equal((await refusedBy(() => elevenLabsRefusal(402, "payment_required"))).outcome, "known_failed");
  const trouble = await refusedBy(() => new Response(null, { status: 503 }));
  assert.deepEqual([trouble.outcome, trouble.provider], ["unknown", { httpStatus: 503 }]);
});

test("a refusal whose detail never finishes arriving is still that refusal", async () => {
  let cancelled = false;
  const refused = await refusedBy(
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"detail":'));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 401 },
      ),
    30,
  );
  assert.deepEqual(
    [refused.code, refused.outcome, refused.provider],
    ["speech_unavailable", "known_failed", { httpStatus: 401 }],
  );
  assert.equal(cancelled, true);
});
