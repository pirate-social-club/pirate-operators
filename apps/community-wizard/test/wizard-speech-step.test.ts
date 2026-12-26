import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommunityError } from "../../../packages/community/common.ts";
import { createWizardServer } from "../server/http.ts";
import type { Web2Setup } from "../server/web2-setup.ts";
import { isWeb2SessionEnded } from "../src/setup/setup-failure.ts";
import { ownerNeeds } from "../src/setup/owner-needs.ts";
import { saveRefusal } from "../src/setup/save-refusal.ts";
import { speechValue } from "../src/setup/settings-values.ts";
import {
  checksSavedSpeechFirst,
  confirmsSpeechSave,
  opensSpeechFirst,
  speechErrorText,
  speechShownError,
} from "../src/setup/speech-step.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

// Ways replacing the ElevenLabs key can fail the operator:
// 1. A replacement that was never answered reads as saved because the earlier
//    key is.
// 2. A refused replacement leaves the operator checking a save that cannot
//    have landed, or its refusal is hidden.
// 3. A cut-off reply is taken for an answer.
// 4. A refusal that names a fix is shown as a wrong key.
// The browser tests cover the pages and the retries.

const ok = { state: "saved", observation: { outcome: "ok" }, definitiveObservation: { outcome: "ok" } };
const unanswered = { busy: false, entered: false, requested: true, saved: ok };

test("an earlier saved key never answers for an unanswered replacement", () => {
  assert.equal(speechShownError(unanswered), "unconfirmed");
  assert.equal(confirmsSpeechSave(unanswered), true);
  // Nor does a key ElevenLabs has since declined hide the question.
  const declined = { state: "saved", definitiveObservation: { outcome: "declined" } };
  assert.equal(speechShownError({ ...unanswered, saved: declined }), "unconfirmed");
  // A live page asks again after a reload, until the operator leaves it.
  const opens = (pending: string | null, left: string | null, live = true) => opensSpeechFirst({ live, pending, left });
  assert.equal(opens("a", null), true);
  assert.equal(opens("a", "a"), false);
  assert.equal(opens("b", "a"), true);
  assert.equal(opens(null, null), false);
  assert.equal(opens("a", null, false), false);
});

test("the next press saves what was entered, and checks only an unanswered save", () => {
  assert.equal(confirmsSpeechSave({ ...unanswered, entered: true }), false);
  assert.equal(speechShownError({ ...unanswered, entered: true }), undefined);
  assert.equal(confirmsSpeechSave({ ...unanswered, requested: false }), false);
  assert.equal(confirmsSpeechSave({ ...unanswered, busy: true }), false);

  const settled = { message: "Refused.", code: "speech_credential_key_invalid", settled: true };
  const unsettled = { message: "This step did not complete.", settled: false };
  assert.equal(confirmsSpeechSave({ ...unanswered, error: settled }), false);
  assert.equal(confirmsSpeechSave({ ...unanswered, error: unsettled }), true);
  assert.equal(speechShownError({ ...unanswered, error: unsettled }), unsettled);
  for (const error of ["empty", "not-saved", "unreachable", { declined: { reason: "invalid_key" } }] as const) {
    assert.equal(confirmsSpeechSave({ ...unanswered, requested: false, error }), false);
    assert.equal(speechShownError({ ...unanswered, requested: false, error }), error);
  }
});

test("a saved key that could not be checked is checked first, unless it was refused or another is entered", () => {
  const unchecked = { state: "saved", observation: { outcome: "unavailable" } };
  const state = { busy: false, entered: false, requested: false, saved: unchecked };
  assert.equal(checksSavedSpeechFirst(state), true);
  assert.equal(checksSavedSpeechFirst({ ...state, error: "unreachable" }), true);
  assert.equal(checksSavedSpeechFirst({ ...state, entered: true }), false);
  assert.equal(checksSavedSpeechFirst({ ...state, requested: true }), false);
  assert.equal(checksSavedSpeechFirst({ ...state, saved: ok }), false);
  const refused = { ...unchecked, definitiveObservation: { outcome: "declined" } };
  assert.equal(checksSavedSpeechFirst({ ...state, saved: refused, error: "unreachable" }), false);
});

test("each refusal says what to fix, about the entered key or the saved one", () => {
  const said = (reason: "invalid_key" | "missing_permission" | "no_credits" | "refused", missing?: never[] | string[]) =>
    [false, true].map(
      (saved) => speechErrorText({ declined: { reason, ...(missing ? { missing } : {}) } as never, saved }).message,
    );
  assert.deepEqual(said("invalid_key"), [
    "That key didn’t work. Copy it again.",
    "ElevenLabs declined the saved key. Enter a new one.",
  ]);
  assert.deepEqual(said("missing_permission", ["forced_alignment", "speech_to_text"]), [
    "That key needs Speech to Text and Forced Alignment. Turn them on in ElevenLabs.",
    "The saved key needs Speech to Text and Forced Alignment. Turn them on in ElevenLabs.",
  ]);
  assert.equal(said("missing_permission", ["user_read"])[0], "That key needs User read. Turn it on in ElevenLabs.");
  assert.equal(
    said("missing_permission", ["user_read", "speech_to_text", "forced_alignment"])[0],
    "That key needs Speech to Text, Forced Alignment and User read. Turn them on in ElevenLabs.",
  );
  assert.deepEqual(said("no_credits"), Array(2).fill("Your ElevenLabs account is out of credits."));
  // A saved key's refusal is shown again after a reload.
  const refusal = { reason: "missing_permission", missing: ["speech_to_text"] } as const;
  const shown = speechShownError({
    busy: false,
    entered: false,
    requested: false,
    saved: {
      state: "saved",
      observation: { outcome: "unavailable" },
      definitiveObservation: { outcome: "declined", refusal: { ...refusal, missing: [...refusal.missing] } },
    },
  });
  assert.match(speechErrorText(shown!).message, /^The saved key needs Speech to Text\./);
});

test("only a whole, coded refusal through the real HTTP layer settles a save", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wizard-speech-step-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let refusal: Error = new CommunityError("speech_credential_generation_changed", 409);
  const web2 = {
    snapshot: () => ({ schema: "pirate.web2-wizard-view/1", revision: 1, phase: "running", busy: false, recipients: [] }),
    async send() {
      throw refusal;
    },
    async settled() {},
  } as unknown as Web2Setup;
  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const client = (cut = (body: string) => body) =>
    createWeb2WizardClient(async (input, init) => {
      const reply = await fetch(`${origin}${String(input)}`, {
        ...init,
        headers: { ...(init?.headers as Record<string, string>), Origin: origin },
      });
      return new Response(cut(await reply.text()), { status: reply.status });
    });
  const snapshot = await client().state();
  const apiKey = "sk_fixture_replacement_key";
  const refused = async (cut?: (body: string) => string) => {
    const error = await client(cut)
      .send("speech-save", { apiKey, requestId: "a".repeat(32), baseGeneration: 1 }, snapshot)
      .then(() => assert.fail("the save was refused"), (e: unknown) => e);
    assert.equal(isWeb2SessionEnded(error), false);
    const shown = saveRefusal(error);
    assert.ok(!JSON.stringify(shown ?? null).includes(apiKey));
    return shown;
  };

  assert.deepEqual(await refused(), {
    message: "The key was changed in another tab. Enter it again.",
    code: "speech_credential_generation_changed",
    settled: true,
  });
  assert.equal((await refused((body) => body.slice(0, -1)))?.settled, false);
  refusal = new CommunityError("speech_credential_key_invalid", 400);
  assert.equal((await refused())?.message, "That doesn’t look like an ElevenLabs key. Copy it again.");
  // The runner failed part way: the save may have landed.
  refusal = new CommunityError("speech_credential_unavailable", 503);
  assert.equal((await refused())?.settled, false);
  refusal = new Error(`disk failed while writing ${apiKey}`);
  const failed = await refused();
  assert.equal(failed?.settled, false);
  assert.equal(failed?.code, undefined);

  // A reply cut off inside a 200 is no answer at all.
  const whole = JSON.stringify({ available: true, csrf: "a".repeat(64), view: { revision: 1 } });
  for (const body of [whole.slice(0, -1), "", null]) {
    const cut = createWeb2WizardClient(async () => new Response(body, { status: 200 }));
    const error = await cut
      .send("speech-save", { apiKey, requestId: "a".repeat(32), baseGeneration: 1 }, JSON.parse(whole))
      .then(() => assert.fail("the reply was incomplete"), (e: unknown) => e);
    assert.equal(saveRefusal(error), undefined);
  }
});

test("live speech refusal surfaces in Settings and on the speech page in English and Arabic, and GET /api/web2/state refreshes speech", async (t) => {
  assert.deepEqual(speechValue("saved", true), { text: "Connected" });
  assert.deepEqual(speechValue("saved", true, false, true), { text: "Connected" });
  assert.deepEqual(speechValue("saved", true, true, false), { text: "Speech was refused", warning: true });
  assert.deepEqual(speechValue("saved", true, true, true), { text: "رُفضت خدمة الكلام", warning: true });
  assert.deepEqual(speechValue("saved", false, false, false), { text: "Needs attention", warning: true });
  assert.deepEqual(speechValue("empty", false, true, false), { text: "Not connected" });

  assert.deepEqual(
    ownerNeeds({
      mediaStorage: null,
      ensMirror: null,
      speechCredential: { state: "saved", generation: 1, observation: { outcome: "ok", checkedAt: 1 }, refusedAt: 1000 },
    }),
    ["speech"],
  );
  assert.deepEqual(
    ownerNeeds({
      mediaStorage: null,
      ensMirror: null,
      speechCredential: { state: "saved", generation: 1, observation: { outcome: "ok", checkedAt: 1 } },
    }),
    [],
  );

  const liveRefused = speechShownError({
    busy: false,
    entered: false,
    requested: false,
    saved: { ...ok, refusedAt: 1000 },
  });
  assert.equal(liveRefused, "live-refused");
  assert.deepEqual(speechErrorText(liveRefused!, false), {
    message: "Speech was refused. Check your credits or limit at ElevenLabs first, or replace the key.",
    inField: false,
  });
  assert.deepEqual(speechErrorText(liveRefused!, true), {
    message: "رُفضت خدمة الكلام. تحقّق أولًا من رصيدك أو الحد المسموح به في ElevenLabs، أو استبدل المفتاح.",
    inField: false,
  });
  // A durable declined check still shows its specific refusal reason ahead of live-refused.
  assert.deepEqual(
    speechShownError({
      busy: false,
      entered: false,
      requested: false,
      saved: { state: "saved", definitiveObservation: { outcome: "declined", refusal: { reason: "no_credits" } }, refusedAt: 1000 },
    }),
    { declined: { reason: "no_credits" }, saved: true },
  );

  // GET /api/web2/state refreshes speech before composing the snapshot.
  const dir = await mkdtemp(join(tmpdir(), "wizard-speech-refresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let refreshed = 0;
  let refusedAt: number | undefined;
  const web2 = {
    async refreshSpeech() {
      refreshed++;
      refusedAt = 1_700_000_000_000;
    },
    snapshot: () => ({
      schema: "pirate.web2-wizard-view/1",
      revision: 1,
      phase: "running",
      busy: false,
      recipients: [],
      speechCredential: {
        state: "saved",
        generation: 1,
        observation: { outcome: "ok", checkedAt: 1 },
        ...(refusedAt !== undefined ? { refusedAt } : {}),
      },
    }),
    async send() {
      throw new Error("no action expected");
    },
    async settled() {},
  } as unknown as Web2Setup;
  const server = createWizardServer(
    undefined,
    dir,
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const reply = await fetch(`http://127.0.0.1:${address.port}/api/web2/state`);
  assert.equal(reply.status, 200);
  const body = (await reply.json()) as { view: { speechCredential?: { refusedAt?: number } } };
  assert.equal(refreshed, 1);
  assert.equal(body.view.speechCredential?.refusedAt, 1_700_000_000_000);
});
