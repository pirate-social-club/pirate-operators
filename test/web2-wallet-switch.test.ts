// Ways changing the wallet before Approval 1 can fail:
// 1. A signed or later step is forgotten, so an approval or installation is lost.
// 2. A field added later is not considered, and the clear drops it silently.
// 3. The clear keeps part of the old choice, so the next wallet is refused, or it
//    drops the community name, the domain or the images.
// 4. A refusal still changes the saved file or its revision.
// 5. A reserved name is released here while its reservation names the old wallet.
// 6. The services file names a wallet, and another one is prepared or approved.
// 7. The services file's wallet never reaches the setup server.
// 8. MOSS is not signed out, so it silently returns the same account.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { createWeb2WizardClient } from "../apps/community-wizard/src/web2-api.ts";
import { createWeb2Wallet } from "../apps/community-wizard/src/web2-wallet.ts";
import { createWeb2Journal, selectionClearable, type Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { unsignedInstallationPlanCommitment } from "../packages/community/web2-installation-commitment.ts";
import { a, h } from "./fixtures/web2-directory.ts";
import { roles } from "./fixtures/web2-hosted-origin.ts";
import { firstWallet, secondWallet, walletSwitchFixture } from "./fixtures/web2-wallet-switch.ts";

test("an unsigned wallet choice clears, survives a restart and accepts another wallet", async (t) => {
  const f = await walletSwitchFixture(t);
  let setup = await f.open();
  assert.equal(setup.snapshot().walletChangeAvailable, false);
  await assert.rejects(f.send(setup, "selection-clear"), { code: "web2_wallet_change_unavailable" });

  const before = await f.prepare(setup, firstWallet);
  assert.equal(before.selection?.controller, firstWallet);
  assert.equal(before.walletChangeAvailable, true);
  await assert.rejects(f.send(setup, "selection-clear", { extra: true }));
  await assert.rejects(setup.send("selection-clear", { revision: before.revision - 1 }), { code: "web2_revision_changed" });
  assert.equal(setup.snapshot().selection?.controller, firstWallet);

  const cleared = await f.send(setup, "selection-clear");
  assert.equal(cleared.selection, null);
  assert.equal(cleared.challenge, null);
  assert.equal(cleared.phase, "empty");
  assert.equal(cleared.revision, before.revision + 1);
  assert.equal(cleared.identity?.name, "Harbor lights");
  assert.equal(cleared.dns?.control, "verified");
  const saved = await f.read();
  for (const field of ["request", "plan", "deployment", "prepared"]) assert.equal(saved[field], null, field);
  assert.equal(saved.phase, "empty");

  // An approval signed in another tab for the old wallet arrives too late.
  await assert.rejects(setup.send("authorize", { revision: before.revision, signature: "0x01" }), { code: "web2_revision_changed" });
  setup = await f.open();
  assert.equal(setup.snapshot().selection, null);
  const after = await f.prepare(setup, secondWallet);
  assert.equal(after.selection?.controller, secondWallet);
  assert.equal((after.challenge as { message: { controller: string } }).message.controller, secondWallet);
  assert.equal((await f.send(setup, "authorize", { signature: "0x01" })).controllerAuthorized, true);
});

/** One saved value for each later field, with the fields it cannot be saved without. */
async function laterValues(f: Awaited<ReturnType<typeof walletSwitchFixture>>) {
  const store = await createWeb2Journal(f.directory, f.inputs.policy, f.inputs.hostInstallationId, () => f.state.now);
  const { journal } = store;
  journal.controllerSignature = "0x01";
  const installDraft = store.enrollmentDraft();
  journal.controllerSignature = null;
  const { enrollment, configuration: c } = installDraft;
  const planId = "web2-" + enrollment.enrollmentId.slice(2);
  const binding = {
    generation: 1, planId, durableScope: "a".repeat(64), releaseArtifactDigest: h("b"), releaseSourceDigest: h("c"),
    targetDigest: "d".repeat(64), hostFingerprint: "fixture",
  };
  const installPlan = {
    planId, planDigest: "e".repeat(64), installationId: f.inputs.hostInstallationId!, binding,
    summary: {
      communityId: c.communityId, origin: c.app.origin, name: c.app.label, controller: c.controller, publisher: c.publisher,
      registrationTransaction: null, verifiedListing: false, namesEnabled: false, learningEnabled: false, danceEnabled: false,
    },
  };
  const installationCommitment = {
    schema: "pirate.web2-installation-plan-commitment/1",
    ...unsignedInstallationPlanCommitment({ ...binding, enrollmentId: enrollment.enrollmentId,
      communityId: enrollment.communityId, installationId: enrollment.installationId }),
    controllerSignature: "0x01",
  };
  const registered = { ...enrollment, operations: [{ kind: "registration", state: "consumed", transactionHash: h("f"), receipt: null }] };
  return {
    pending: { pending: "reconcile" },
    controllerSignature: { controllerSignature: "0x01" },
    recipientProofs: { recipientProofs: [{ recipient: firstWallet, signature: "0x01" }] },
    enrollment: { enrollment },
    installDraft: { installDraft },
    installPlan: { installPlan, installDraft },
    installationCommitment: { installationCommitment, installPlan, installDraft },
    observation: {
      observation: { planId, planDigest: installPlan.planDigest, installationId: installPlan.installationId, state: "prepared" },
      installPlan, installDraft,
    },
    installationReselection: {
      installationReselection: { previousPlanDigest: "1".repeat(64), previousGeneration: 1, registrationTransaction: h("f"),
        policyDigest: "2".repeat(64), binding: { ...binding, generation: 2 } },
      enrollment: registered,
    },
  } satisfies Record<string, object>;
}

// Primary preparation is deliberately unavailable. Use the same saved installation
// stages as the wallet checks below, with a synthetic primary request.
const primaryChoice = { hostnameMode: "hns-primary", hostname: "community.example" } as const;

test("a saved primary keeps the same wallet and host through recovery of a running installation", async (t) => {
  const f = await walletSwitchFixture(t);
  const prepared = await f.prepare(await f.open(), firstWallet);
  const original = await f.read();
  assert.equal(original.request.origin, "https://community.example");
  assert.deepEqual(Object.keys(original.request).sort(), ["controller", "name", "origin", "publisher"]);
  const stages = await laterValues(f);
  const request = { ...original.request, ...primaryChoice, hostInstallationId: "test-host" };
  const running = {
    ...original, ...stages.controllerSignature, ...stages.installationCommitment,
    ...stages.observation, observation: { ...stages.observation.observation, state: "running" },
    phase: "running", request,
  };
  const host = { dns: undefined, primaryChoice };
  await writeFile(f.journal, JSON.stringify(running) + "\n");
  const bytes = await readFile(f.journal);
  const view = (await f.open(host)).snapshot();
  assert.deepEqual(view.primaryChoice, primaryChoice);
  assert.deepEqual(view.selection, prepared.selection);
  assert.equal(view.observation?.state, "running");
  assert.equal(view.walletChangeAvailable, false);
  assert.deepEqual(await readFile(f.journal), bytes);

  // A legacy reconcile marker makes the order observable. Only the matching
  // installation may recover it, and the rewritten request must still reopen.
  await writeFile(f.journal, JSON.stringify({ ...running, pending: "reconcile" }) + "\n");
  const pending = await readFile(f.journal);
  const changed = { code: "web2_original_selection_changed" };
  await assert.rejects(f.open(), changed);
  await assert.rejects(f.open({ ...host, primaryChoice: { ...primaryChoice, hostname: "other.example" } }), changed);
  assert.deepEqual(await readFile(f.journal), pending);
  assert.equal((await f.open(host)).snapshot().registrationRetryRequired, true);
  const recovered = await f.read();
  assert.equal(recovered.pending, "redeem");
  assert.deepEqual(recovered.request, request);
  assert.deepEqual((await f.open(host)).snapshot().selection, prepared.selection);
});

test("before an install plan exists a saved primary still requires the exact original host and mode", async (t) => {
  const f = await walletSwitchFixture(t);
  await f.prepare(await f.open(), firstWallet);
  const original = await f.read();
  const request = { ...original.request, ...primaryChoice, hostInstallationId: "test-host" };
  const effects: string[] = [];
  const publisher = f.inputs.publisherProof!;
  f.inputs.publisherProof = { ...publisher, selected: async () => { effects.push("publisher"); return publisher.selected(); } };
  f.inputs.publishingDelivery = async () => { effects.push("delivery"); return "waiting"; };
  const before = [f.attempts.length, f.pins.length, f.preparations.length, f.drafts.length];
  const save = async (fields: object) => {
    const bytes = JSON.stringify({ ...original, request: fields }) + "\n";
    await writeFile(f.journal, bytes);
    return bytes;
  };
  const bytes = await save(request);
  await assert.rejects(f.open({ primaryChoice, hostInstallationId: "another-host" }), /web2_original_unreadable/);
  await assert.rejects(f.open({ primaryChoice, hostInstallationId: undefined }), /web2_host_identity_required/);
  await assert.rejects(f.open({ primaryChoice: JSON.parse('{"hostname":"community.example"}') }), /hns_primary_selection_invalid/);
  await assert.rejects(f.open({ primaryChoice: JSON.parse('{"hostnameMode":"dns","hostname":"community.example"}') }), /hns_primary_selection_invalid/);
  assert.equal(await readFile(f.journal, "utf8"), bytes);
  for (const changes of [
    { hostnameMode: undefined }, { hostnameMode: "dns" }, { hostnameMode: null },
    { hostname: undefined }, { hostname: "other.example" }, { origin: "https://other.example" },
    { hostInstallationId: undefined }, { hostInstallationId: "another-host" },
    { originOperationId: h("1") },
  ]) {
    const malformed = await save({ ...request, ...changes });
    await assert.rejects(f.open({ primaryChoice }), /web2_original_unreadable/);
    assert.equal(await readFile(f.journal, "utf8"), malformed);
  }
  assert.deepEqual(effects, []);
  assert.deepEqual([f.attempts.length, f.pins.length, f.preparations.length, f.drafts.length], before);
  await save(request);
  assert.deepEqual((await f.open({ primaryChoice })).snapshot().primaryChoice, primaryChoice);
});

const LATER = ["pending", "controllerSignature", "recipientProofs", "enrollment", "installDraft", "installPlan",
  "installationCommitment", "observation", "installationReselection"] as const;

for (const field of LATER)
  test(`a saved ${field} keeps the wallet choice`, async (t) => {
    const f = await walletSwitchFixture(t);
    await f.prepare(await f.open(), firstWallet);
    const original = await f.read() as Journal;
    assert.equal(selectionClearable(original), true);
    const values = await laterValues(f);
    // The field alone refuses, whatever else is saved.
    const own = (values[field] as Record<string, unknown>)[field];
    assert.equal(selectionClearable({ ...original, [field]: own } as Journal), false);
    // The running server refuses it from a journal that it accepts on start.
    await writeFile(f.journal, JSON.stringify({ ...original, ...values[field] }) + "\n");
    const setup = await f.open(), bytes = await readFile(f.journal, "utf8"), { revision } = setup.snapshot();
    assert.equal(setup.snapshot().walletChangeAvailable, false);
    await assert.rejects(f.send(setup, "selection-clear"), { code: "web2_wallet_change_unavailable" });
    assert.equal(await readFile(f.journal, "utf8"), bytes);
    assert.equal(setup.snapshot().revision, revision);
    assert.equal(setup.snapshot().selection?.controller, firstWallet);
  });

test("the later fields above are all of them, and an unknown one refuses", async (t) => {
  const f = await walletSwitchFixture(t);
  await f.prepare(await f.open(), firstWallet);
  const original = await f.read() as Journal;
  const nullable = Object.entries(original).filter(([, value]) => value === null).map(([name]) => name);
  assert.deepEqual(nullable.sort(), [...LATER].sort());
  assert.equal(selectionClearable({ ...original, laterStep: {} } as unknown as Journal), false);
});

test("a rejected approval keeps the wallet choice", async (t) => {
  const f = await walletSwitchFixture(t);
  await f.prepare(await f.open(), firstWallet);
  const original = await f.read();
  await writeFile(f.journal, JSON.stringify({ ...original, rejectedAuthorizations: [{ controller: "0x01", recipients: null }] }) + "\n");
  const setup = await f.open(), bytes = await readFile(f.journal, "utf8");
  assert.equal(setup.snapshot().walletChangeAvailable, false);
  await assert.rejects(f.send(setup, "selection-clear"), { code: "web2_wallet_change_unavailable" });
  assert.equal(await readFile(f.journal, "utf8"), bytes);
});

test("a real approval, an interrupted preparation and a reserved name keep the wallet choice", async (t) => {
  const signed = await walletSwitchFixture(t);
  let setup = await signed.open();
  await signed.prepare(setup, firstWallet);
  await signed.send(setup, "authorize", { signature: "0x01" });
  await assert.rejects(signed.send(setup, "selection-clear"), { code: "web2_wallet_change_unavailable" });
  assert.equal((await signed.read()).controllerSignature, "0x01");

  const interrupted = await walletSwitchFixture(t);
  setup = await interrupted.open();
  interrupted.state.dropPrepare = true;
  // A lost reply is not an error here: the step stays pending.
  assert.equal((await interrupted.prepare(setup, firstWallet)).walletChangeAvailable, false);
  assert.equal((await interrupted.read()).pending, "prepare");
  await assert.rejects(interrupted.send(setup, "selection-clear"), { code: "web2_wallet_change_unavailable" });
  interrupted.state.dropPrepare = false;
  assert.equal((await interrupted.send(setup, "resume-prepare")).walletChangeAvailable, true);

  const { hostedOriginFixture } = await import("./fixtures/web2-hosted-origin.ts");
  const reserved = await hostedOriginFixture(t);
  assert.equal((await reserved.prepare({ kind: "ens", name: "sound.eth" })).walletChangeAvailable, false);
  await assert.rejects(reserved.send("selection-clear"), { code: "web2_wallet_change_unavailable" });
});

test("the wallet in the services file is the only one prepared or approved", async (t) => {
  const f = await walletSwitchFixture(t);
  // An unsigned choice from before the services file named a wallet.
  await f.prepare(await f.open(), secondWallet);
  const setup = await f.open({ controller: firstWallet });
  assert.equal(setup.snapshot().requiredController, firstWallet);
  const bytes = await readFile(f.journal, "utf8"), requests = f.preparations.length, pins = f.pins.length;
  await assert.rejects(f.send(setup, "authorize", { signature: "0x01" }), { code: "web2_controller_not_selected" });
  await assert.rejects(f.send(setup, "redeem", { signature: "0x01" }), { code: "web2_controller_not_selected" });
  await assert.rejects(f.send(setup, "resume-prepare"), { code: "web2_controller_not_selected" });
  assert.equal(await readFile(f.journal, "utf8"), bytes);
  await f.send(setup, "selection-clear");
  const empty = await readFile(f.journal, "utf8");
  await assert.rejects(f.prepare(setup, secondWallet), { code: "web2_controller_not_selected" });
  assert.equal(await readFile(f.journal, "utf8"), empty);
  assert.deepEqual([f.preparations.length, f.pins.length], [requests, pins]);
  assert.equal((await f.prepare(setup, firstWallet)).selection?.controller, firstWallet);
  await assert.rejects(f.open({ controller: "not-an-address" }), { code: "web2_controller_address_invalid" });
});

test("both refusals reach the page as plain sentences", async (t) => {
  const f = await walletSwitchFixture(t);
  const local = await f.serve(await f.open({ controller: firstWallet }));
  const client = createWeb2WizardClient(async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set("Origin", local);
    return fetch(new URL(String(path), local), { ...init, headers });
  });
  const state = await client.state();
  await assert.rejects(client.send("prepare", { controller: secondWallet, publisher: roles.publisher, noticeAccepted: true }, state), {
    status: 409, code: "web2_controller_not_selected",
    message: "This server is set up for a different wallet. Connect that wallet to continue.",
  });
  await assert.rejects(client.send("selection-clear", {}, state), {
    status: 409, code: "web2_wallet_change_unavailable",
    message: "The wallet can’t be changed anymore. Continue with the wallet you connected.",
  });
});

test("choosing another wallet signs out of MOSS before it connects", async () => {
  const calls: string[] = [];
  let ended = "disconnected", chosen: object = { status: "connected", address: a("6"), network: "testnet" };
  const wallet = createWeb2Wallet(async () => ({
    async initialise() { calls.push("initialise"); },
    async disconnect() { calls.push("disconnect"); return { status: ended }; },
    async connect() { calls.push("connect"); return chosen; },
    async signData() { return assert.fail("unexpected signing"); },
  }));
  assert.deepEqual(await wallet.connectAnother!(), { address: secondWallet, network: "testnet" });
  assert.deepEqual(calls, ["initialise", "disconnect", "connect"]);
  chosen = { status: "cancelled" };
  await assert.rejects(wallet.connectAnother!(), /web2_wallet_connection_cancelled/);
  calls.length = 0;
  ended = "connected";
  await assert.rejects(wallet.connectAnother!(), /web2_wallet_disconnect_failed/);
  assert.deepEqual(calls, ["initialise", "disconnect"]);
});
