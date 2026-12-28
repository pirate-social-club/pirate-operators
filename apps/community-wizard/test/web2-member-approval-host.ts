// Separate process for the fixture registrar pin, just as in primary-admission.
// The installed page reader and closed ingress are the fixture inputs here.
// The Wizard prepares, pins, submits and reopens its actual registration.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Web2SetupInputs } from "../server/web2-setup.ts";

const spki = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).toString("base64");
registerHooks({ resolve(name, context, resolve) {
  if (name.endsWith("/primary-registrar.ts")) return { shortCircuit: true,
    url: "data:text/javascript," + encodeURIComponent("export const primaryRegistrarKeys = " + JSON.stringify([{ keyId: "fixture", spki }])) };
  return resolve(name, context);
} });
const { createWizardServer } = await import("../server/http.ts");
const { hostedOriginFixture, roles } = await import("../../../test/fixtures/web2-hosted-origin.ts");
const { directoryInstanceId } = await import("../../../packages/community/shared-identity.ts");
const cleanups: (() => Promise<void>)[] = [];
const f = await hostedOriginFixture({ after(fn) { cleanups.unshift(fn); } });
f.inputs.hostedOrigin = undefined;
f.inputs.signingOrigin = "https://signing.fixture.example";
f.inputs.checkSigningOrigin = async () => {};
f.inputs.mediaStorage = {
  status: async () => ({ generation: 1, savedAt: 1,
    check: { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 },
    observation: { outcome: "ok", checkedAt: 1 } }),
} as unknown as Web2SetupInputs["mediaStorage"];
const primaryChoice = { hostnameMode: "hns-primary", hostname: "upstream.test" } as const;
const origin = "https://" + primaryChoice.hostname;
const key = ("0x" + "d".repeat(64)) as `0x${string}`;
const communityId = directoryInstanceId(6343, key);
function inputs(origins: string[]): Partial<Web2SetupInputs> {
  const phone = { origins, ipv4: "192.0.2.1", revision: 2, publicKey: Buffer.alloc(32, 248).toString("base64url") };
  return {
    dns: undefined, primaryChoice, preassignedCommunityKey: key,
    checkCommunityUnregistered: async id => assert.equal(id, communityId),
    primaryIngress: { origin, phone, configurationFile: join(f.directory, "config"),
      tls: { kind: "hns-primary", placement: { ipv4: phone.ipv4, ipv6: null, hostFingerprint: "1".repeat(64) } },
    } as Web2SetupInputs["primaryIngress"],
    ensMirror: { read: async () => null, readMemberPage: async () => ({
      installationId: "test-host", canonicalOrigin: origin, expectedCommunityId: communityId, generation: 2, phone,
    }) } as unknown as Web2SetupInputs["ensMirror"],
  };
}
process.on("disconnect", async () => { for (const close of cleanups) await close(); });
async function prepare(origins: string[]) {
  const selected = inputs(origins);
  const setup = await f.open(selected);
  const saved = await setup.send("identity-save", { revision: setup.snapshot().revision, name: "Studio" });
  await setup.send("prepare", { revision: saved.revision, ...roles, ...primaryChoice });
  if (origins.length === 1)
    await assert.rejects(f.open(inputs([...origins, origins[0] + ".limo"])), /named_member_revision_unsupported/);
  const reopened = await f.open(selected);
  const view = reopened.snapshot();
  assert(!view.communityAddress && !view.controllerAuthorized && view.challenge && !f.attempts.length);
  const submitted = JSON.parse(f.preparations.at(-1)!);
  assert.equal(submitted.uri, view.selection?.configurationUri);
  const server = createWizardServer(undefined, fileURLToPath(new URL("../dist/", import.meta.url)),
    { infisical: false, cloudflare: false }, { web2: reopened, authorizeWeb2: async () => {} });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.unshift(async () => server[Symbol.asyncDispose]());
  const address = server.address();
  assert(address && typeof address !== "string");
  process.send!({ url: "http://127.0.0.1:" + address.port, app: submitted.config.app, uri: submitted.uri, challenge: view.challenge });
}
const native = "https://site.eth";
async function draftJourney() {
  const { hashJson, hashText } = await import("../../../packages/community/common.ts");
  const selected = { ...inputs([native]), controller: roles.controller };
  let authorized = false;
  const authorizeReadback = async () => { if (!authorized) throw Error("not paired"); };
  const local = {
    ...selected, installation: undefined, mediaStorage: undefined, speechCredential: undefined,
    signingOrigin: undefined, ensMirror: undefined,
    primaryPlanning: { kind: "local" as const, authorizeReadback, readMemberPage: selected.ensMirror!.readMemberPage },
  };
  const planner = await f.open(local);
  const fresh = await f.open(local);
  const server = createWizardServer(undefined, fileURLToPath(new URL("../dist/", import.meta.url)),
    { infisical: false, cloudflare: false }, { web2: planner, authorizeWeb2: async () => {} });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const proceed = new Promise<void>(resolve => process.once("message", () => resolve()));
  process.send!({ url: "http://127.0.0.1:" + address.port });
  await proceed;
  await server[Symbol.asyncDispose]();
  const saved = await f.read();
  assert.equal(saved.revision, 3);
  await assert.rejects(fresh.send("identity-save", { revision: 0, name: "Pier" }), /web2_primary_draft_changed/);
  assert.deepEqual(await f.read(), saved);
  await fresh.settled();
  assert.deepEqual([saved.request, saved.plan, saved.deployment, saved.prepared, saved.pending], Array(5).fill(null));
  assert.equal(saved.phase, "empty");
  const revision = saved.revision;
  const body = { revision, ...roles, ...primaryChoice };
  for (const action of ["prepare", "resume-prepare", "signing-preflight", "storage-save"])
    await assert.rejects(planner.send(action, action === "prepare" ? body : { revision }), /web2_primary_review_required/);
  await planner.settled();
  await assert.rejects(f.open(selected), /web2_primary_review_required/);
  const reopened = await f.open(local);
  assert.equal(reopened.snapshot().selection, null);
  assert.equal(reopened.snapshot().challenge, null);
  await assert.rejects(reopened.send("selection-clear", { revision: revision - 1 }), /web2_revision_changed/);
  await assert.rejects(reopened.withPrimaryDraft(revision, async () => assert.fail()), /not paired/);
  authorized = true;
  const draft = await reopened.withPrimaryDraft(revision, async choice => {
    await assert.rejects(reopened.send("selection-clear", { revision }), /web2_revision_changed/);
    return choice;
  });
  assert.deepEqual(draft, saved.primaryDraft);
  assert(draft.choice);
  assert.equal(draft.choice.plan.config.communityId, communityId);
  assert.notEqual(draft.installationId, f.inputs.hostInstallationId);
  assert.deepEqual(draft.choice.plan.config.app, { label: "Harbor", origin, memberOrigins: [native] });
  assert.equal(draft.choice.enrollmentId, hashText("hosted-enrollment:" + draft.choice.plan.commitment));
  await reopened.settled();

  // Simulate a separate reader's decision. No candidate is passed to the reader.
  let binding = hashJson(draft);
  let registered = true;
  const installed = {
    ...selected, serviceHomeMatched: true,
    primaryPlanning: { kind: "reviewed" as const, authorizeReadback, readBinding: async () => binding },
    async checkCommunityUnregistered(id: string) {
      assert.equal(id, communityId);
      if (registered) throw Error("already registered");
    },
  };
  await assert.rejects(f.open({ ...installed, ...inputs([native, native + ".limo"]) }), /web2_primary_draft_changed/);
  await assert.rejects(f.open({ ...installed, serviceHomeMatched: false }), /web2_primary_review_required/);
  const conflicting = await f.open({ ...installed, checkCommunityUnregistered: async id => assert.equal(id, communityId) });
  const noStorage = await f.open({ ...installed, mediaStorage: undefined });
  await assert.rejects(noStorage.send("prepare", { ...body, revision: noStorage.snapshot().revision }),
    /web2_storage_check_required/);
  await noStorage.settled();
  // Another session advanced the journal while the old view was open.
  const afterStorage = await f.read();
  assert(afterStorage.revision > conflicting.snapshot().revision);
  await assert.rejects(conflicting.send("prepare", { ...body, revision: conflicting.snapshot().revision }),
    /web2_primary_draft_changed/);
  await assert.rejects(conflicting.send("selection-clear", { revision: conflicting.snapshot().revision }),
    /web2_original_unreadable/);
  assert.deepEqual(await f.read(), afterStorage);
  await conflicting.settled();
  const noSpeech = await f.open({ ...installed, speechCredential: undefined });
  await assert.rejects(noSpeech.send("prepare", { ...body, revision: noSpeech.snapshot().revision }),
    /speech_credential_unavailable/);
  await noSpeech.settled();
  const live = await f.open(installed);
  const prepareCurrent = (extra = {}) => live.send("prepare", { ...body, revision: live.snapshot().revision, ...extra });
  await assert.rejects(live.send("resume-prepare", { revision: live.snapshot().revision }),
    /web2_original_selection_changed/);
  await assert.rejects(prepareCurrent({ noticeAccepted: false }), /pilot_notice_required/);
  await assert.rejects(prepareCurrent({ controller: roles.publisher }), /web2_controller_not_selected/);
  await assert.rejects(prepareCurrent(), /already registered/);
  registered = false;
  binding = hashText("stale");
  await assert.rejects(prepareCurrent(), /web2_primary_review_required/);
  assert.deepEqual([f.pins, f.preparations, f.attempts, f.drafts], [[], [], [], []]);
  assert.equal((await f.read()).request, null);
  await live.settled();
  binding = hashJson(draft);
  // Withdraw review after adoption, before the first upload. A storage
  // replacement or reconciliation must not become a second way to pin.
  const ready = await f.open({
    ...installed,
    primaryPlanning: { ...installed.primaryPlanning, async readBinding() {
      return (await f.read()).pending === "prepare" ? null : binding;
    } },
  });
  await assert.rejects(ready.send("prepare", { ...body, revision: ready.snapshot().revision }),
    /web2_primary_review_required/);
  const adopted = await f.read();
  assert.equal(adopted.pending, "prepare");
  for (const action of ["storage-save", "storage-reconcile", "storage-check", "resume-prepare"])
    await assert.rejects(ready.send(action, { revision: ready.snapshot().revision }),
      /web2_primary_review_required/);
  assert.deepEqual(await f.read(), adopted);
  await ready.settled();
  const replacement = await f.open({
    ...installed,
    mediaStorage: {
      ...f.inputs.mediaStorage!,
      async checkAndSave({ beforeCommit, token }) {
        binding = hashText("withdrawn");
        await beforeCommit!({ token, generation: 2 });
        return assert.fail("replacement accepted");
      },
      async reconcile() {
        binding = hashText("withdrawn");
        return { state: "saved" as const, generation: 2 };
      },
    },
    configurationPins: {
      async stageWithToken() { return assert.fail("unreviewed upload"); },
      async commitGeneration() { return assert.fail("unreviewed commit"); },
      async isConfirmedAt() { return false; },
      async journal() { return null; },
    },
  });
  const requestId = "a".repeat(16);
  await assert.rejects(replacement.send("storage-save", { requestId, baseGeneration: 1, token: "fixture" }),
    /web2_primary_review_required/);
  binding = hashJson(draft);
  await assert.rejects(replacement.send("storage-reconcile", { requestId }), /web2_primary_review_required/);
  await replacement.settled();
  assert.deepEqual([f.pins, f.preparations], [[], []]);
  assert.deepEqual(await f.read(), adopted);
  binding = hashJson(draft);
  const resuming = await f.open(installed);
  // While the candidate lookup and generation commit are outstanding, an
  // independent resume must not retire the draft and make Clear available.
  const events: string[] = [];
  const contend = async () => {
    await assert.rejects(resuming.send("resume-prepare", { revision: resuming.snapshot().revision }),
      /web2_revision_changed/);
    assert.deepEqual(await f.read(), adopted);
    assert.equal(f.preparations.length, 0);
  };
  const storageInputs: Partial<Web2SetupInputs> = {
    ...installed,
    mediaStorage: {
      ...f.inputs.mediaStorage!,
      async checkAndSave({ beforeCommit, token }) {
        await beforeCommit!({ token, generation: 2 });
        events.push("saved");
        return { state: "saved" as const, generation: 2, recovered: false };
      },
      async reconcile() {
        events.push("reconcile");
        return { state: "saved" as const, generation: 2 };
      },
    },
    configurationPins: {
      async stageWithToken(doc) {
        assert.equal(doc.operationId, adopted.plan.commitment);
        await contend();
        events.push("upload");
        return { uri: doc.uri, byteLength: doc.bytes.length, sha256: doc.sha256,
          mediaType: "application/json" as const, retained: true, gateway: "fixture", verifiedAt: 1 };
      },
      async commitGeneration(entries, generation) {
        assert.equal(entries[0].operationId, adopted.plan.commitment);
        assert.equal(generation, 2);
        await contend();
        events.push("committed");
      },
      async isConfirmedAt() { return false; },
      async journal() { return null; },
    },
    async pinConfiguration() { events.push("fallback pin"); },
  };
  const staging = await f.open(storageInputs);
  const replaceBody = { requestId, baseGeneration: 1, token: "fixture" };
  await staging.send("storage-save", replaceBody);
  assert.deepEqual(events, ["upload", "saved", "committed"]);
  await staging.settled();
  f.state.dropPrepare = true;
  const lost = await resuming.send("resume-prepare", { revision: resuming.snapshot().revision });
  assert.equal(lost.phase, "unknown");
  assert.equal(lost.challenge, null);
  const pending = await f.read();
  assert.equal(pending.pending, "prepare");
  assert.deepEqual(pending.request, draft.choice.request);
  assert.deepEqual(pending.plan, draft.choice.plan);
  assert.deepEqual(pending.deployment, draft.choice.deployment);
  assert.equal(f.preparations.length, 1);
  assert.equal(JSON.parse(f.preparations[0]).hostnameMode, "hns-primary");
  assert.equal(JSON.parse(f.pins[0])[0], draft.choice.plan.commitment);
  await resuming.settled();
  f.state.dropPrepare = false;
  const { rename, readFile } = await import("node:fs/promises");
  const marker = join(f.directory, "web2-wizard-initialized.json");
  for (const path of [marker, f.journal]) {
    const interrupted = await f.open(installed);
    const original = await readFile(f.journal);
    await rename(path, path + ".held");
    try {
      await assert.rejects(interrupted.send("resume-prepare", { revision: interrupted.snapshot().revision }),
        /web2_primary_draft_changed|web2_original_unreadable/);
      await assert.rejects(readFile(path), { code: "ENOENT" });
      assert.deepEqual(await readFile(path === marker ? f.journal : path + ".held"), original);
    } finally {
      await rename(path + ".held", path);
      await interrupted.settled();
    }
  }
  assert.equal(f.pins.length, 1);
  assert.equal(f.preparations.length, 1);
  const oldPending = await f.open(installed);
  const retry = await f.open(installed);
  const prepared = await retry.send("resume-prepare", { revision: retry.snapshot().revision });
  assert.deepEqual(f.preparations, [f.preparations[0], f.preparations[0]]);
  assert.equal((await f.read()).prepared.enrollmentId, draft.choice.enrollmentId);
  assert(prepared.challenge && !prepared.controllerAuthorized && prepared.walletChangeAvailable);
  assert.equal((await f.read()).primaryDraft, null);
  const preparedBytes = await readFile(f.journal);
  const missing = await f.open(installed);
  const missingStorage = await f.open(storageInputs);
  await rename(marker, marker + ".held");
  try {
    await assert.rejects(f.open(installed), /web2_original_unreadable/);
    await assert.rejects(missing.send("registration-status", { revision: prepared.revision }),
      /web2_primary_draft_changed/);
    await assert.rejects(missingStorage.send("storage-save", replaceBody), /web2_primary_draft_changed/);
    assert.deepEqual(events, ["upload", "saved", "committed"]);
    await assert.rejects(readFile(marker), { code: "ENOENT" });
    assert.deepEqual(await readFile(f.journal), preparedBytes);
  } finally {
    await rename(marker + ".held", marker);
    await missing.settled();
    await missingStorage.settled();
  }
  const restarted = await f.open(installed);
  assert.deepEqual(restarted.snapshot().challenge, prepared.challenge);
  const oldPrepared = await f.open(installed);
  const oldStorage = await f.open(storageInputs);
  const oldReconcile = await f.open(storageInputs);
  const cleared = await restarted.send("selection-clear", { revision: prepared.revision });
  const { createWeb2Setup } = await import("../server/web2-setup.ts");
  const editing = await createWeb2Setup(f.directory + "/.", { ...f.inputs, ...local });
  // Pause at the last comparison boundary in this isolated fixture process.
  // Both writers have the same current revision until the real rename runs.
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  let compared = false;
  fs.rename = async (from, to) => {
    if (to === f.journal && !compared) {
      compared = true;
      await assert.rejects(editing.send("identity-save", { revision: cleared.revision, name: "Pier" }),
        /web2_revision_changed/);
      assert.equal((await f.read()).revision, cleared.revision);
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
  const renamed = await restarted.send("identity-save", { revision: cleared.revision, name: "Bay" })
    .finally(() => {
      fs.rename = rename;
      syncBuiltinESMExports();
    });
  assert(compared);
  await restarted.settled();
  await assert.rejects(editing.send("identity-save", { revision: cleared.revision, name: "Pier" }),
    /web2_primary_draft_changed/);
  await editing.settled();
  assert.equal(renamed.selection, null);
  const renamedOriginal = await readFile(f.journal);
  // Exercise both the setup that retired the draft and an independent reopen.
  for (const session of [retry, oldPrepared]) {
    await assert.rejects(session.send("registration-status", { revision: prepared.revision }),
      /web2_primary_draft_changed/);
    await assert.rejects(session.send("selection-clear", { revision: prepared.revision }),
      /web2_original_unreadable/);
    assert.deepEqual(await readFile(f.journal), renamedOriginal);
    await session.settled();
  }
  await assert.rejects(oldStorage.send("storage-save", replaceBody), /web2_primary_draft_changed/);
  await assert.rejects(oldReconcile.send("storage-reconcile", { requestId }), /web2_primary_draft_changed/);
  await oldReconcile.settled();
  assert.deepEqual(events, ["upload", "saved", "committed"]);
  await oldStorage.settled();
  await assert.rejects(oldPending.send("resume-prepare", { revision: oldPending.snapshot().revision }),
    /web2_primary_draft_changed/);
  assert.deepEqual(await readFile(f.journal), renamedOriginal);
  await oldPending.settled();
  const stale = await f.open(installed);
  assert.equal(stale.snapshot().revision, renamed.revision);
  assert.equal(stale.snapshot().challenge, null);
  assert.equal(stale.snapshot().selection, null);
  await assert.rejects(stale.send("prepare", { ...body, revision: stale.snapshot().revision }),
    /web2_primary_review_required/);
  const other = await stale.withPrimaryDraft(stale.snapshot().revision, async choice => choice);
  assert(other.choice);
  assert.equal(other.installationId, draft.installationId);
  assert.notEqual(other.choice.enrollmentId, draft.choice.enrollmentId);
  assert.equal(f.preparations.length, 2);
  await stale.settled();
  process.send!({ label: prepared.selection?.name, resumed: true, renamed: other.choice.request.name });
}
if (process.argv[2] === "draft") await draftJourney();
else {
  process.once("message", () => prepare([native, native + ".limo"]));
  await prepare([native]);
}
