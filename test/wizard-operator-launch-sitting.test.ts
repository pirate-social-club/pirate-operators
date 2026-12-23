// The launch sitting after ready, with simulated host state, pages, second
// pairing and drive result. Questions, answers, records and checks are the real
// ones. This does not qualify a wallet or the real site.
//
// Ways this can fail, written before the code:
//  1. The host shows another community, publisher, address, signing origin or
//     installation, and an approval is still released.
//  2. An approval is released with too little time left or after the owner
//     already approved, Approval 1 waits for arming, or Approval 2 is released
//     before this enrollment is armed and the page reads registration as open.
//  3. The signers were never compared by a person, or the operator is never
//     shown both addresses.
//  4. Approval 3 is released although no person compared the publishing limits.
//  5. Approval 3 is released while the limits are not delivered, not valid now,
//     for someone else, or already prepared.
//  6. The owner approves other limits, dates or another request than the ones
//     that were compared, and setup goes on.
//  7. The services may stop before the registration settles, or while a click
//     could still prepare publishing.
//  8. The site opens before the publisher is funded and the main unit runs, or
//     the drive starts at another address.
//  9. A mistyped start answer ends the only drive.
// 10. A post that may have happened is repeated or can only end as a hard stop.
// 11. A stop leaves the enrollment service open, or an ending claims a post that
//     was never attempted.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LaunchStop } from "../harness/wizard-operator-launch-drive.ts";
import {
  ARMED,
  CODE,
  COMPARED,
  connectedView,
  deliveredTerms,
  driveResult,
  HARD_STOP,
  nowSeconds,
  PLANNED,
  POSTED,
  preparedPublishing,
  SETUP,
  SIGNED_IN,
  sit,
  SITE,
  SITE_READY,
  START,
  toSignedIn,
  type Row,
  type Step,
  type World,
} from "./fixtures/wizard-operator-launch.ts";

const OTHER_ENROLLMENT = "0x" + "f".repeat(64);
const OTHER_ADDRESS = "0x" + "5".repeat(40);
const indexOf = (step: string) => SETUP.findIndex(([name]) => name === step);
const upTo = (step: string) => SETUP.slice(0, indexOf(step));
const usual = (step: string) => SETUP[indexOf(step)]![1];
const factsOf = async (directory: string, request: string): Promise<Row> =>
  JSON.parse(await readFile(join(directory, request + ".json"), "utf8")).facts;
const set = (change: Row) => (w: World) => { Object.assign(w.view, change); };
const select = (change: Row) => (w: World) => { w.view.selection = { ...w.view.selection, ...change }; };
const publish = (change: Row) => (w: World) => { w.view.publishing = { ...w.view.publishing, ...change }; };

/** Runs setup up to one question with a change, expects one refusal, then stops. */
async function refusedAt(t: TestContext, step: string, change: (w: World) => void = () => {}, answer = usual(step)) {
  const { world, rechecks } = await sit(t, [...upTo(step), [step, answer, change], [step, HARD_STOP]]);
  assert.deepEqual(world.opened, [], "the site must not open");
  assert.equal(rechecks.length, 1);
  return rechecks[0];
}

test("every pause is held in order, the site opens last, and the sitting ends after one post", async (t) => {
  const { plan, world, events, site, directory, rechecks } = await sit(t, [...SETUP,
    ["confirm-top-up", { publisherFunded: true, siteStarted: false }, (w) => assert.deepEqual(w.opened, [])],
    ["confirm-top-up", { publisherFunded: false, siteStarted: true }, (w) => assert.deepEqual(w.opened, [])],
    SITE_READY, SIGNED_IN, START,
    ["finish", { ...POSTED, verdictStored: true }], ["finish", { ...POSTED, danceEnabled: true }],
    ["finish", { ...POSTED, signedOut: false }], ["finish", POSTED]]);
  assert.deepEqual(world.codes, [CODE]);
  assert.deepEqual(world.lockedAfter, ["before-delivery"], "the tab is locked before the code is asked for");
  assert.deepEqual(world.opened, [SITE + "/#/community"]);
  assert.equal(world.drives.length, 1);
  assert.equal(world.drives[0]!.page, site);
  assert.equal(world.drives[0]!.origin, SITE);
  assert.deepEqual(world.drives[0]!.song, plan.song);
  assert.deepEqual(rechecks, Array(5).fill("answer_refused"));
  assert.deepEqual(events.filter((e) => e.event === "drive"), [{ event: "drive", step: "drive", outcome: "completed", code: "completed" }]);
  // The code reaches the tool only in memory.
  for (const file of await readdir(directory, { withFileTypes: true }))
    if (file.isFile()) assert(!(await readFile(join(directory, file.name), "utf8")).includes(CODE), file.name);
  assert(!JSON.stringify(events).includes(CODE));
});

test("the owner can decline at the first question, before anything has been clicked", async (t) => {
  const { world, events } = await sit(t, [["connected", HARD_STOP]]);
  assert.deepEqual(events.map((e) => e.event), ["hold"]);
  assert.deepEqual([world.opened, world.drives, world.codes, world.lockedAfter], [[], [], [], []]);
});

test("no question accepts a hard stop that does not say the enrollment service is disarmed", async (t) => {
  const { enrollmentDisarmed: _omitted, ...silent } = HARD_STOP;
  const open: Row[] = [silent, { ...HARD_STOP, enrollmentDisarmed: false }, { ...HARD_STOP, enrollmentDisarmed: "unknown" }];
  const refusedFirst = (step: string): Step[] => [...open.map((answer): Step => [step, answer]), [step, HARD_STOP]];
  for (const before of [...SETUP.map(([step]) => [upTo(step), step] as const), [SETUP, "confirm-top-up"] as const,
    [[...SETUP, SITE_READY], "signed-in"] as const, [[...toSignedIn, START], "finish"] as const]) {
    const [steps, step] = before;
    const { rechecks } = await sit(t, [...steps, ...refusedFirst(step)]);
    assert.deepEqual(rechecks, Array(open.length).fill("answer_refused"), step);
  }
});

test("a person must compare the signers, the limits and the batch before Approvals 1, 3 and 4", async (t) => {
  for (const [step, field] of [["prepared", "signersCompared"], ["before-publishing", "termsCompared"],
    ["before-activation", "batchCompared"]] as const) {
    const { [field]: _omitted, ...silent } = usual(step) as Row;
    for (const answer of [silent, { ...silent, [field]: false }])
      assert.equal(await refusedAt(t, step, () => {}, answer), "answer_refused", step);
  }
});

test("Approval 3 is released only while the delivered limits are on the page and nothing is prepared", async (t) => {
  const terms = (change: Row) => set({ publishingTerms: deliveredTerms(change) });
  for (const [change, reason] of [
    [set({ publishingDelivery: "waiting", publishingTerms: undefined }), "publishing_not_delivered"],
    [set({ publishingDelivery: undefined }), "publishing_not_delivered"],
    [set({ publishingTerms: undefined }), "publishing_not_delivered"],
    [terms({ expiresAt: nowSeconds() - 1 }), "publishing_not_valid_now"],
    [terms({ validFrom: nowSeconds() + 600 }), "publishing_not_valid_now"],
    // The host's own clock decides when it is later.
    [(w: World) => { w.hostTime = deliveredTerms().expiresAt; }, "publishing_not_valid_now"],
    [terms({ ownerWallet: OTHER_ADDRESS }), "identity_mismatch"],
    [terms({ communityId: "0x" + "c".repeat(64) }), "identity_mismatch"],
    [terms({ destination: { ...deliveredTerms().destination, publisher: OTHER_ADDRESS } }), "identity_mismatch"],
    [set({ publishing: preparedPublishing() }), "publishing_too_early"],
    // Nothing of the activation may have started.
    [(w: World) => { w.view.activation = { ...w.view.activation, prepared: true }; }, "setup_not_at_this_step"],
    [set({ busy: true }), "setup_not_at_this_step"], [set({ observation: { state: "starting" } }), "setup_not_at_this_step"],
  ] as [(w: World) => void, string][]) assert.equal(await refusedAt(t, "before-publishing", change), reason);
  // It can be given again once the delivery has arrived.
  const { rechecks } = await sit(t, [...upTo("before-publishing"),
    ["before-publishing", usual("before-publishing"), set({ publishingDelivery: "waiting", publishingTerms: undefined })],
    ["before-publishing", usual("before-publishing"), set({ publishingDelivery: "ready", publishingTerms: deliveredTerms() })],
    ["before-activation", HARD_STOP]]);
  assert.deepEqual(rechecks, ["publishing_not_delivered"]);
});

test("the approved limits, dates and request must be the ones that were compared", async (t) => {
  const { authorization, selection } = preparedPublishing();
  const { limits, expiresAt } = deliveredTerms();
  const other = (change: Row) => {
    const { selection, authorization, requestDigest } = preparedPublishing(deliveredTerms(change));
    return { selection, authorization, requestDigest };
  };
  for (const step of ["before-activation", "setup-finished"])
    for (const change of [
      // Another set of terms that agrees with itself.
      other({ limits: { ...limits, songs: 4 } }), other({ expiresAt: expiresAt + 86_400 }), other({ ownerWallet: OTHER_ADDRESS }),
      // The compared limits, with another date, owner or request beside them.
      { authorization: { ...authorization, expiresAt: expiresAt + 86_400 } },
      { authorization: { ...authorization, ownerWallet: OTHER_ADDRESS } },
      { requestDigest: "0x" + "c".repeat(64) }, { selection: null }, { authorization: null }, { requestDigest: null },
    ]) assert.equal(await refusedAt(t, step, publish(change)), "publishing_terms_changed", step + JSON.stringify(change));
  assert.equal(await refusedAt(t, "setup-finished", publish({ selection: { ...selection, selectionDigest: "0x" + "c".repeat(64) } })),
    "publishing_terms_changed");
});

test("no approval is released while the host shows an identity outside the plan", async (t) => {
  const changes: ((w: World) => void)[] = [
    select({ origin: "https://other.example.test" }), select({ communityId: "0x" + "c".repeat(64) }), select({ name: "Other" }),
    // The host agrees with itself here, but not with the signed policy.
    (w) => { select({ publisher: OTHER_ADDRESS })(w); w.view.serverPublisher = { address: OTHER_ADDRESS }; },
    (w) => select({ controller: w.view.serverPublisher.address })(w),
    set({ signingOrigin: "https://other.example.test" }),
  ];
  for (const [step] of SETUP) {
    if (step === "pair-again") continue;
    for (const change of changes) assert.equal(await refusedAt(t, step, change), "identity_mismatch", step);
  }
  assert.equal(await refusedAt(t, "before-install", (w) => { w.view.installPlan = { ...w.view.installPlan, installationId: "other-host" }; }),
    "identity_mismatch");
});

test("no approval is released while funding or an earlier approval is wrong", async (t) => {
  for (const step of ["connected", "prepared"]) {
    for (const [change, reason] of [
      [{ fundingAvailable: true }, "funding_required"],
      [{ policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "1" } }, "funding_required"],
      [{ enrollment: { operations: [{ kind: "topup", state: "planned" }] } }, "funding_required"],
      // The owner approved before being told to.
      [{ controllerAuthorized: true, enrollmentStep: "install" }, "setup_not_at_this_step"],
      [{ challenge: null }, "setup_not_at_this_step"],
      [{ approvalExpired: true }, "approval_expired"],
    ] as const) assert.equal(await refusedAt(t, step, set(change)), reason, step + JSON.stringify(change));
  }
  for (const change of [
    { controllerAuthorized: false, enrollmentStep: "approve" }, { installationApproved: true }, { installPlan: null },
    { enrollment: { operations: [{ kind: "registration", state: "planned" }] } },
  ]) assert.equal(await refusedAt(t, "before-install", set(change)), "setup_not_at_this_step", JSON.stringify(change));
});

test("Approval 1 is released unarmed, and Approval 2 only once this exact enrollment is armed and open", async (t) => {
  // Registration must not be open while the owner decides on Approval 1.
  for (const answer of [{ ...COMPARED, enrollmentArmed: true }, { ...COMPARED, enrollmentArmed: false }, { ...COMPARED, gasBalanceWei: 1 }])
    assert.equal(await refusedAt(t, "prepared", () => {}, answer), "answer_refused");
  assert.equal(await refusedAt(t, "before-install", () => {}, { ...ARMED, enrollmentId: OTHER_ENROLLMENT }), "identity_mismatch");
  // An answer that does not say it is armed, or names no exact ID, is not accepted at all.
  for (const answer of [{ enrollmentId: PLANNED.id }, { ...ARMED, enrollmentArmed: false }, { ...ARMED, enrollmentId: "0xEE" }])
    assert.equal(await refusedAt(t, "before-install", () => {}, answer), "answer_refused");
  // The operator's word is not enough. The page must have read it too.
  for (const [registrationService, reason] of [["closed", "registration_closed"], [undefined, "registration_closed"],
    ["outdated", "registration_service_outdated"]] as const)
    assert.equal(await refusedAt(t, "before-install", set({ registrationService })), reason);
  const { rechecks } = await sit(t, [...upTo("before-install"), ["before-install", ARMED, set({ registrationService: "closed" })],
    ["before-install", ARMED, set({ registrationService: "open" })], ["before-delivery", HARD_STOP]]);
  assert.deepEqual(rechecks, ["registration_closed"]);
  const otherPlan = (v: Row) => { v.installPlan = { ...v.installPlan, planId: "web2-" + "f".repeat(64) }; };
  const otherMessage = (v: Row) => { v.challenge.message.enrollmentId = OTHER_ENROLLMENT; };
  for (const change of [
    otherMessage, otherPlan,
    // Both agree with each other, but not with what was offered.
    (v: Row) => { otherMessage(v); otherPlan(v); },
    // A renewal can only move the end later.
    (v: Row) => { v.challenge.message.expiresAt = String(Number(v.challenge.message.expiresAt) - 1); },
    (v: Row) => { v.selection = { ...v.selection, controller: OTHER_ADDRESS }; },
  ]) assert.equal(await refusedAt(t, "before-install", (w) => change(w.view)), "identity_mismatch");
});

test("Approval 1 needs 900 seconds and Approval 2 needs 600, by the later of the two clocks", async (t) => {
  for (const [step, needed] of [["prepared", 900], ["before-install", 600]] as const) {
    const left = (seconds: number) => (w: World) => { w.hostTime = Number(w.view.challenge.message.expiresAt) - seconds; };
    assert.equal(await refusedAt(t, step, left(needed - 1)), "approval_time_short");
    // The host no longer flags the expiry once the owner has signed.
    assert.equal(await refusedAt(t, step, left(0)), "approval_expired");
    const next = SETUP[indexOf(step) + 1]![0];
    const enough = await sit(t, [...upTo(step), [step, usual(step), left(needed)], [next, HARD_STOP]]);
    assert.deepEqual(enough.rechecks, []);
  }
  // A host clock that is behind, or absent, cannot extend it past this clock.
  for (const hostTime of [1, undefined])
    assert.equal(await refusedAt(t, "prepared", (w) => {
      w.hostTime = hostTime;
      w.view.challenge.message.expiresAt = String(nowSeconds() - 1);
    }), "approval_expired");
  for (const expiresAt of [undefined, 1_900_000_000, "soon", "0", "9".repeat(20)])
    assert.equal(await refusedAt(t, "connected", (w) => { w.view.challenge.message.expiresAt = expiresAt; }), "setup_not_at_this_step");
});

test("an unsigned approval that is being renewed is a wait, before and after it was offered", async (t) => {
  const endsIn = (seconds: number) => (w: World) => {
    const at = nowSeconds() + seconds;
    w.view.challenge.message.expiresAt = String(at);
    w.view.approvalRenewal = { at, due: seconds <= 0 };
  };
  const renewed = (w: World) => {
    w.view.challenge.message.expiresAt = String(nowSeconds() + 7_200);
    delete w.view.approvalRenewal;
  };
  const waited = await sit(t, [
    ...upTo("connected"),
    ["connected", usual("connected"), endsIn(0)], ["connected", usual("connected"), renewed],
    ["prepared", usual("prepared"), endsIn(600)], ["prepared", usual("prepared"), endsIn(0)],
    ["prepared", usual("prepared"), renewed],
    // Renewed once more after it was offered, and signed after that.
    ["before-install", ARMED, (w) => { w.view.challenge.message.expiresAt = String(nowSeconds() + 9_000); }],
    ["before-delivery", HARD_STOP],
  ]);
  assert.deepEqual(waited.rechecks, ["approval_renewing", "approval_renewing", "approval_renewing"]);
  // The host does not renew this one, so waiting would not help.
  assert.equal(await refusedAt(t, "prepared", (w) => { endsIn(600)(w); delete w.view.approvalRenewal; }), "approval_time_short");
  assert.equal(await refusedAt(t, "connected", (w) => { endsIn(0)(w); w.view.approvalExpired = true; }), "approval_expired");
});

test("the operator gets the enrollment, both signers and the time left, and no event carries them", async (t) => {
  const { world, events, directory } = await sit(t, [...upTo("before-delivery"), ["before-delivery", HARD_STOP]]);
  const expiresAt = Number(world.view.challenge.message.expiresAt);
  const { controller, publisher } = world.view.selection;
  assert.deepEqual({ ...await factsOf(directory, "prepared-1"), secondsLeft: 0 },
    { enrollmentId: PLANNED.id, controller, publisher, expiresAt, secondsLeft: 0 });
  for (const request of ["prepared-1", "before-install-1", "before-delivery-1"]) {
    const facts = await factsOf(directory, request);
    assert.equal(facts.expiresAt, expiresAt, request);
    assert(facts.secondsLeft > 2_600 && facts.secondsLeft <= 2_700, request);
  }
  for (const address of [controller, publisher]) assert(!JSON.stringify(events).includes(address));
});

test("the operator's balance read must cover at least the recorded gas cost", async (t) => {
  for (const gasBalanceWei of ["0", "1109999999999"])
    assert.equal(await refusedAt(t, "prepared", () => {}, { ...COMPARED, gasBalanceWei }), "gas_too_low");
  const { rechecks } = await sit(t, [...upTo("prepared"), ["prepared", { ...COMPARED, gasBalanceWei: "1110000000000" }],
    ["before-install", HARD_STOP]]);
  assert.deepEqual(rechecks, []);
});

test("the plan, the controller and the registration must stay the same across the restart", async (t) => {
  for (const step of ["before-delivery", "before-publishing", "before-activation", "setup-finished"])
    for (const change of [
      (w: World) => { w.view.installPlan = { ...w.view.installPlan, planDigest: "c".repeat(64) }; },
      select({ controller: OTHER_ADDRESS }),
    ]) assert.equal(await refusedAt(t, step, change), "identity_mismatch", step);
  for (const step of ["before-publishing", "before-activation"])
    assert.equal(await refusedAt(t, step, (w) => { w.view.enrollment.operations[0].transactionHash = "0x" + "8".repeat(64); }),
      "identity_mismatch", step);
});

test("services are not cleared to stop before the registration settles or after publishing was prepared", async (t) => {
  for (const [change, reason] of [
    [{ enrollment: { operations: [{ kind: "registration", state: "dispatched" }] } }, "setup_not_at_this_step"],
    [{ observation: { state: "starting" } }, "setup_not_at_this_step"], [{ busy: true }, "setup_not_at_this_step"],
    [{ publishing: preparedPublishing() }, "publishing_too_early"],
  ] as const) assert.equal(await refusedAt(t, "before-delivery", set(change)), reason);
  // A click that lands between the check and the lock is still seen.
  assert.equal(await refusedAt(t, "before-delivery", (w) => { w.onLock = () => { w.view.publishing = preparedPublishing(); }; }),
    "publishing_too_early");
  assert.equal(await refusedAt(t, "before-publishing", set({ publishing: preparedPublishing() })), "publishing_too_early");
});

test("activation waits for attached publishing, and the site waits for a finished setup", async (t) => {
  for (const change of [
    (v: Row) => { v.publishing = { ...v.publishing, attached: false }; },
    (v: Row) => { v.publishing = { ...v.publishing, pending: true }; },
    (v: Row) => { v.publishing = null; },
    (v: Row) => { v.activation = { ...v.activation, transactionHash: "0x" + "9".repeat(64) }; },
    (v: Row) => { v.activation = null; },
  ]) assert.equal(await refusedAt(t, "before-activation", (w) => change(w.view)), "setup_not_at_this_step");
  for (const change of [
    (v: Row) => { v.busy = true; }, (v: Row) => { v.observation = { state: "starting" }; },
    (v: Row) => { v.activation = { ...v.activation, live: false, pending: true }; },
  ]) assert.equal(await refusedAt(t, "setup-finished", (w) => change(w.view)), "setup_not_finished");
});

test("an open wallet window or a failed state read refuses every pause", async (t) => {
  for (const [step] of SETUP) {
    if (step === "pair-again") continue;
    assert.equal(await refusedAt(t, step, (w) => { w.walletWindow = true; }), "unexpected_window", step);
    for (const [status, reason] of [[401, "session_ended"], [403, "session_ended"], [500, "connection_lost"]] as const)
      assert.equal(await refusedAt(t, step, (w) => { w.status = status; }), reason, step);
  }
});

test("a failed second pairing is asked again with its reason, and a hard stop can be given instead", async (t) => {
  const restart = (w: World) => { w.status = 403; };
  const again = await sit(t, [...upTo("pair-again"), ["pair-again", CODE, restart], ["pair-again", CODE], ["before-publishing", HARD_STOP]],
    { pairings: ["connection_lost"] });
  assert.deepEqual(again.rechecks, ["connection_lost"]);
  assert.equal((await factsOf(again.directory, "pair-again-2")).refused, "connection_lost");
  // A page that returns at another state is not accepted as reconnected. An
  // installation that is not running yet could otherwise continue by itself.
  for (const [change, reason] of [
    [set({ installPlan: null }), "identity_mismatch"],
    [set({ observation: null }), "setup_not_at_this_step"],
  ] as const) {
    const other = await sit(t, [...upTo("pair-again"), ["pair-again", CODE, change], ["pair-again", HARD_STOP]]);
    assert.deepEqual(other.rechecks, [reason]);
    assert.deepEqual(other.world.opened, []);
  }
});

test("the drive waits for sign-in at the exact address in a wide window with no extra window", async (t) => {
  for (const [change, reason] of [
    [{ address: "https://other.example.test/#/community" }, "wrong_address"], [{ address: SITE + "/#/publish" }, "wrong_address"],
    [{ address: "https://launch.example.test.other.test/#/community" }, "wrong_address"],
    [{ width: 1023 }, "window_too_narrow"], [{ walletWindow: true }, "unexpected_window"],
  ] as const) {
    const { world, rechecks } = await sit(t, [...SETUP, SITE_READY, [SIGNED_IN[0], SIGNED_IN[1], (w) => { Object.assign(w, change); }],
      ["signed-in", HARD_STOP]]);
    assert.deepEqual(rechecks, [reason]);
    assert.equal(world.drives.length, 0);
  }
});

test("a start answer with a wrong value is asked again and does not use up the drive", async (t) => {
  const good = START[1] as Row;
  const wrong: Row[] = [{ ...good, publisherFunded: false }, { ...good, noEarlierAttempt: "yes" }, { ...good, handle: "settled" },
    { ...good, extra: true }, { intendedOwnerSignedIn: true }];
  const { world, rechecks } = await sit(t, [...toSignedIn, ...wrong.map((answer): Step => ["confirm-start", answer]), START, ["finish", POSTED]]);
  assert.deepEqual(rechecks, Array(wrong.length).fill("answer_refused"));
  assert.equal(world.drives.length, 1);
});

test("a post that may have happened is never repeated and can still be recorded", async (t) => {
  for (const result of [
    driveResult("attempted_unconfirmed", "post_not_confirmed"),
    // The drive lost its evidence file, so it cannot say whether Post was clicked.
    new LaunchStop("evidence_not_kept"),
  ]) {
    const { world } = await sit(t, [...toSignedIn, ...(result instanceof Error ? [] : [START]), ["finish", POSTED]], { results: [result] });
    assert.equal(world.drives.length, 1);
  }
});

test("a second run is offered once, only when nothing was attempted, and is never recorded as posted", async (t) => {
  const early = driveResult("not_attempted", "handle_prompt");
  const again = await sit(t, [...toSignedIn, ["after-drive", { again: true }], SIGNED_IN, ["finish", POSTED], ["finish", HARD_STOP]],
    { results: [early, early] });
  assert.equal(again.world.drives.length, 2);
  assert.notEqual(again.world.drives[0]!.evidenceDirectory, again.world.drives[1]!.evidenceDirectory);
  assert.equal(again.world.opened.length, 1, "the same tab is used again");
  assert.deepEqual(again.rechecks, ["answer_refused"]);

  const blocked = await sit(t, [...toSignedIn, START, ["after-drive", { again: false }], ["finish", HARD_STOP]],
    { results: [driveResult("not_attempted", "post_not_available")] });
  assert.equal(blocked.world.drives.length, 1);
  // A hard stop here ends the sitting at once, without the final question.
  const stopped = await sit(t, [...toSignedIn, ["after-drive", HARD_STOP]], { results: [early] });
  assert.equal(stopped.world.drives.length, 1);
  // The files may already be uploaded here.
  const uploaded = await sit(t, [...toSignedIn, START, ["finish", HARD_STOP]], { results: [driveResult("not_attempted", "upload_not_confirmed")] });
  assert.equal(uploaded.world.drives.length, 1);
});

test("an internal failure after ready leaves only an agreed hard stop", async (t) => {
  const { rechecks } = await sit(t, [...SETUP, SITE_READY, ["finish", POSTED], ["finish", HARD_STOP]],
    { newPage: async () => { throw Error("fixture"); } });
  assert.deepEqual(rechecks, ["runtime_error", "answer_refused"]);
});

test("the simulated host starts where the stock enrollment code leaves a connected owner", () => {
  assert.equal(connectedView().challenge.message.enrollmentId, PLANNED.id);
});
