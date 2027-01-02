import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CommunityError, hashText } from "../../../packages/community/common.ts";
import { enrollmentTypedData, policyHash } from "../../../packages/community/hosted-enrollment.ts";
import { parseWeb2ProfileDocument } from "../../../packages/community/web2-directory.ts";
import { prepareWeb2Registration } from "../../../packages/community/web2-registration-chain.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2DnsSetup } from "../server/web2-dns-setup.ts";
import { createWeb2Setup, type Web2Setup, type Web2SetupInputs } from "../server/web2-setup.ts";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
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

test("songs-only setup reaches approval without speech while unknown or speech-consuming choices fail closed", async (t) => {
  const base = await wizardInputs();
  const controllerAddress = "0x1111111111111111111111111111111111111111" as const;
  const publisherAddress = "0x2222222222222222222222222222222222222222" as const;
  const serverPublisher = {
    address: publisherAddress,
    custodyBindingDigest: ("0x" + "b".repeat(64)) as `0x${string}`,
  };
  const publisherProof = {
    selected: async () => serverPublisher,
  } as unknown as Web2SetupInputs["publisherProof"];
  const okStorage = {
    status: async () => ({
      generation: 1,
      savedAt: 1,
      check: { pinCount: 1, responseSha256: "a".repeat(64), checkedAt: 1 },
      observation: { outcome: "ok", checkedAt: 1, pinCount: 1 },
    }),
  } as unknown as Web2SetupInputs["mediaStorage"];
  const emptySpeech = { status: async () => null } as unknown as Web2SetupInputs["speechCredential"];
  const savedSpeech = {
    status: async () => ({
      generation: 1,
      savedAt: 1,
      check: { checkedAt: 1 },
      observation: { outcome: "ok", checkedAt: 1 },
      definitiveObservation: { outcome: "ok", checkedAt: 1 },
    }),
  } as unknown as Web2SetupInputs["speechCredential"];

  async function openSetup(overrides: Partial<Web2SetupInputs>) {
    const dir = await mkdtemp(join(tmpdir(), "wizard-speech-policy-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const hostname = "songs.example";
    let txtRecords: string[][] = [];
    const resolver = {
      resolveTxt: async () => txtRecords,
      resolve4: async () => ["203.0.113.10"],
      resolve6: async () => [],
    };
    const dns = await createWeb2DnsSetup({ directory: dir, serverIpv4: "203.0.113.10", resolver });
    const setup = await createWeb2Setup(dir, {
      ...base,
      serviceHomeMatched: true,
      signingOrigin: "https://signing.fixture.example",
      publisherProof,
      mediaStorage: okStorage,
      dns,
      async pinConfiguration() {},
      async transport(url, init) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (String(url).endsWith("/prepare")) {
          const plan = prepareWeb2Registration(
            parseWeb2ProfileDocument(body.profile),
            body.config,
            body.uri,
            base.policy.registrar,
            BigInt(base.policy.registrarRevision),
          );
          const id = hashText(`hosted-enrollment:${plan.commitment}`);
          const expiresAt = Math.floor(Date.now() / 1000) + base.policy.challengeSeconds;
          const enrollment = {
            schema: "pirate.hosted-enrollment/1" as const,
            id,
            inviteId: null,
            allowanceId: null,
            expiresAt,
            policyHash: policyHash(base.policy),
            noticeSha256: base.policy.noticeSha256,
            plan,
          };
          const typedData = JSON.parse(
            JSON.stringify(enrollmentTypedData(enrollment), (_k, v) => (typeof v === "bigint" ? String(v) : v)),
          );
          return new Response(
            JSON.stringify({
              schema: "pirate.hosted-enrollment/1",
              enrollmentId: id,
              expiresAt,
              typedData,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ operations: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
      ...overrides,
    });
    // Verify DNS control for songs.example so prepare reaches the speech gate.
    const selected = await setup.send("dns-select", { name: "Harbor Songs", hostname });
    const challenge = selected.dns!.challenge!;
    txtRecords = [[challenge.value]];
    await setup.send("dns-check", { hostname, challenge: challenge.value });
    return { setup, publisherAddress, controllerAddress };
  }

  // 1. Confirmed songs-only (speechRequired: false) with no speech vault reaches Approval 1.
  const songsOnly = await openSetup({ speechRequired: false, speechCredential: undefined });
  assert.equal(songsOnly.setup.snapshot().speechRequired, false);
  assert.equal(songsOnly.setup.snapshot().speechCredential, null);
  const prepared = await songsOnly.setup.send("prepare", {
    revision: songsOnly.setup.snapshot().revision,
    controller: songsOnly.controllerAddress,
    publisher: songsOnly.publisherAddress,
    noticeAccepted: true,
  });
  assert.equal(prepared.speechRequired, false);
  assert.equal(prepared.speechCredential, null);
  assert.equal(prepared.enrollmentStep, "approve");
  assert.equal(prepared.approvalBlock, undefined);
  assert.ok(prepared.challenge !== null);

  // 2. Confirmed songs-only still enforces storage and signed home gates.
  const badStorage = await openSetup({
    speechRequired: false,
    speechCredential: undefined,
    mediaStorage: { status: async () => null, isReturning: () => false } as unknown as Web2SetupInputs["mediaStorage"],
  });
  await assert.rejects(
    () =>
      badStorage.setup.send("prepare", {
        revision: badStorage.setup.snapshot().revision,
        controller: badStorage.controllerAddress,
        publisher: badStorage.publisherAddress,
        noticeAccepted: true,
      }),
    (error: unknown) => error instanceof CommunityError && error.code === "web2_storage_check_required",
  );
  const badHome = await openSetup({
    speechRequired: false,
    speechCredential: undefined,
    serviceHomeMatched: false,
  });
  await assert.rejects(
    () =>
      badHome.setup.send("prepare", {
        revision: badHome.setup.snapshot().revision,
        controller: badHome.controllerAddress,
        publisher: badHome.publisherAddress,
        noticeAccepted: true,
      }),
    (error: unknown) => error instanceof CommunityError && error.code === "web2_signed_home_required",
  );

  // 3. Confirmed songs-only preserves an already-saved speech credential in the view, while omitting an empty vault.
  const songsOnlyEmptyVault = await openSetup({ speechRequired: false, speechCredential: emptySpeech });
  assert.equal(songsOnlyEmptyVault.setup.snapshot().speechRequired, false);
  assert.equal(songsOnlyEmptyVault.setup.snapshot().speechCredential, null);
  const songsOnlySavedVault = await openSetup({ speechRequired: false, speechCredential: savedSpeech });
  assert.equal(songsOnlySavedVault.setup.snapshot().speechRequired, false);
  assert.equal(songsOnlySavedVault.setup.snapshot().speechCredential?.state, "saved");

  // 4. Unknown / omitted choice (speechRequired: undefined) fails closed even when no vault is configured.
  const unknownNoVault = await openSetup({ speechRequired: undefined, speechCredential: undefined });
  assert.equal(unknownNoVault.setup.snapshot().speechRequired, true);
  assert.equal(unknownNoVault.setup.snapshot().speechCredential, null);
  await assert.rejects(
    () =>
      unknownNoVault.setup.send("prepare", {
        revision: unknownNoVault.setup.snapshot().revision,
        controller: unknownNoVault.controllerAddress,
        publisher: unknownNoVault.publisherAddress,
        noticeAccepted: true,
      }),
    (error: unknown) => error instanceof CommunityError && error.code === "speech_credential_unavailable",
  );

  const unknownEmptyVault = await openSetup({ speechRequired: undefined, speechCredential: emptySpeech });
  assert.equal(unknownEmptyVault.setup.snapshot().speechRequired, true);
  assert.deepEqual(unknownEmptyVault.setup.snapshot().speechCredential, { state: "empty" });
  await assert.rejects(
    () =>
      unknownEmptyVault.setup.send("prepare", {
        revision: unknownEmptyVault.setup.snapshot().revision,
        controller: unknownEmptyVault.controllerAddress,
        publisher: unknownEmptyVault.publisherAddress,
        noticeAccepted: true,
      }),
    (error: unknown) => error instanceof CommunityError && error.code === "web2_speech_credential_required",
  );

  // 5. Speech-consuming activation always requires speech even if speechRequired: false is passed.
  const withActivation = await openSetup({
    speechRequired: false,
    speechCredential: emptySpeech,
    activation: {
      template: { schema: "pirate.web2-private-practice-template/1" },
      chain: {
        deployment: base.policy.deployment,
        registrar: base.policy.registrar,
        registrarRevision: BigInt(base.policy.registrarRevision),
        maxSafeBlockAgeSeconds: BigInt(base.policy.maxSafeBlockAgeSeconds),
        now: () => Math.floor(Date.now() / 1000),
        send: async () => { throw new Error("unexpected chain call"); },
      },
    } as unknown as Web2SetupInputs["activation"],
  });
  assert.equal(withActivation.setup.snapshot().speechRequired, true);
  await assert.rejects(
    () =>
      withActivation.setup.send("prepare", {
        revision: withActivation.setup.snapshot().revision,
        controller: withActivation.controllerAddress,
        publisher: withActivation.publisherAddress,
        noticeAccepted: true,
      }),
    (error: unknown) => error instanceof CommunityError && error.code === "web2_speech_credential_required",
  );
});
