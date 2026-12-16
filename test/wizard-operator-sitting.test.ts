// The sitting after ready, with simulated host state, pages and second pairing.
// Questions, answers, records, checks and profile handling are the real ones.
// Most tests also simulate the drive's result. One headed test runs the real r2
// drive on a simulated site. This does not qualify a wallet or the real site.
// The second pairing has its own test file.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJSON } from "../deploy/linux/backend-state.ts";
import { evaluateProvisioningInputsPreflight } from "../deploy/linux/web2-provisioning-preflight.ts";
import { RehearsalStop, type OwnerRehearsalResult, type runOwnerRehearsal } from "../harness/rehearsal-owner-attended-r2.ts";
import { OperatorRefusal, type OperatorSession } from "../harness/wizard-operator-pair-browser.ts";
import { sendCode } from "../harness/wizard-operator-pair-code.ts";
import type { OperatorEvent } from "../harness/wizard-operator-pair-flow.ts";
import { secondPreflight } from "../harness/wizard-operator-pair-preflight.ts";
import { operatorQuestions, pendingQuestion } from "../harness/wizard-operator-pair-record.ts";
import { runOperatorPair } from "../harness/wizard-operator-pair.ts";
import { COMMUNITY_PAGE, runSitting, type SittingContext } from "../harness/wizard-operator-sitting.ts";
import { enrollmentPlan, stockChallenge } from "./fixtures/wizard-operator-enrollment.ts";

type Row = Record<string, any>;
const ANSWER = fileURLToPath(new URL("../harness/wizard-operator-answer.ts", import.meta.url));
const ORIGIN = "http://127.0.0.1:8000";
const NAME = "Fixture community";
const SITE_ORIGIN = "https://rehearsal-v1.hnsnode.dev";
const CONTROLLER = `0x${"4".repeat(40)}` as const;
const PUBLISHER = `0x${"2".repeat(40)}` as const;
// The stock code derives the enrollment and builds its whole approval message.
const PLANNED = await enrollmentPlan({ controller: CONTROLLER, publisher: PUBLISHER }, { name: NAME, origin: SITE_ORIGIN });
const ENROLLMENT = PLANNED.id;
const OTHER_ENROLLMENT = "0x" + "f".repeat(64);
// A public test value in the shape of a pairing code.
const CODE = "fixture-code".padEnd(43, "A");
const FILES = { mix: "/fixture/mix.mp3", vocals: "/fixture/vocals.mp3", instrumental: "/fixture/instrumental.mp3" };
const NORMAL = { ending: "normal", ownerAgreed: true, songPublished: true, danceEnabled: true, verdictOnChain: true, signedOut: true };
const DEFERRED = { ending: "review_deferred", ownerAgreed: true, songPublished: true, danceEnabled: true, verdictStored: false, signedOut: true };
const HARD_STOP = { ending: "hard_stop", ownerAgreed: true, songSettled: true, verdictSettled: true, enrollmentDisarmed: true, signedOut: false };
const nowSeconds = () => Math.floor(Date.now() / 1000);

// The answer can be consumed before its writer finishes syncing the directory.
// Own each asynchronous response until the writer settles, then allow cleanup.
function answerWrites(asking: AbortController) {
  const pending: Promise<void>[] = [];
  const failures: unknown[] = [];
  return {
    track(write: Promise<unknown>) {
      pending.push(write.then(() => {}, (error) => {
        failures.push(error);
        asking.abort(error);
      }));
    },
    async finish() {
      await Promise.all(pending);
      if (failures.length) throw failures[0];
    },
  };
}

async function directoryFor(t: TestContext) {
  const directory = realpathSync(await mkdtemp(join(tmpdir(), "operator-sitting-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A host where the owner has connected and approved nothing. */
function connectedView(): Row {
  return {
    busy: false, phase: "prepared", fundingAvailable: false, fundingAuthorized: false, approvalExpired: false,
    controllerAuthorized: false, enrollmentStep: "approve", installationApproved: false, signingOrigin: "https://sign.example",
    policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0" },
    serverPublisher: { address: PUBLISHER },
    selection: { name: NAME, origin: SITE_ORIGIN, controller: CONTROLLER, publisher: PUBLISHER },
    challenge: stockChallenge(PLANNED, nowSeconds() + 3_600),
    installPlan: null, enrollment: null, observation: null, publishing: null,
    activation: { live: false, pending: false, waitingForSafeBlock: false, transactionHash: null, prepared: false, confirmedOnChain: false },
  };
}

/** What the owner's approval and the host work before each question change. */
const EFFECTS: Record<string, (v: Row) => void> = {
  "before-install": (v) => Object.assign(v, { controllerAuthorized: true, enrollmentStep: "install",
    installPlan: { planId: "web2-" + ENROLLMENT.slice(2), planDigest: "d".repeat(64) } }),
  "before-delivery": (v) => Object.assign(v, { phase: "running", enrollmentStep: "registered", installationApproved: true,
    observation: { state: "running" },
    enrollment: { operations: [{ kind: "registration", state: "consumed", transactionHash: "0x" + "7".repeat(64) }] } }),
  "before-activation": (v) => {
    v.publishing = { live: true, authorized: true, attached: true, pending: false };
    v.activation = { ...v.activation, prepared: true, batch: {}, requestDigest: "0x" + "6".repeat(64) };
  },
  "setup-finished": (v) => { v.activation = { ...v.activation, live: true, confirmedOnChain: true }; },
};

const driveResult = (change: Partial<OwnerRehearsalResult> = {}): OwnerRehearsalResult => ({
  outcome: "completed", code: "completed", submissionId: null, postId: null, mediaId: null, evidencePath: "/fixture",
  actions: { post: "confirmed", enableDance: "confirmed", verdict: "confirmed" }, ...change,
});

interface World {
  view: Row; walletWindow: boolean; address: string; width: number; opened: string[]; drives: Row[]; codes: string[];
  status: number;
  /** The host's own clock, when it sends one. */
  hostTime?: number;
  /** When the setup tab was locked, as the last question asked before it. */
  lockedAfter: string[];
  onLock?: () => void;
}
type Step = [step: string, answer: Row | string, change?: (w: World) => void];

/**
 * Each scripted step changes the world and answers the next question, which
 * must be the one named. The sitting ends when the script ends. A string is a
 * pairing code and takes the socket.
 */
async function sit(t: TestContext, steps: Step[], options: {
  results?: (OwnerRehearsalResult | Error)[]; pairings?: (string | null)[]; newPage?: () => Promise<never>;
  /** Use these in place of the simulated pages and drive. */
  real?: { context: SittingContext; files: typeof FILES };
} = {}) {
  const script = [...steps];
  const { results = [], pairings = [], real } = options;
  const directory = await directoryFor(t);
  const world: World = { view: connectedView(), walletWindow: false, address: COMMUNITY_PAGE, width: 1280, opened: [],
    drives: [], codes: [], status: 200, lockedAfter: [] };
  const events: OperatorEvent[] = [];
  const asking = new AbortController();
  t.after(() => asking.abort());
  const writes = answerWrites(asking);
  const reached = new Set<string>();
  let last = "";
  const site = {
    goto: async (url: string) => { world.opened.push(url); }, isClosed: () => false,
    url: () => world.address, evaluate: async () => world.width,
  };
  const context = {
    pages: () => ["setup", ...world.opened, ...(world.walletWindow ? ["wallet"] : [])],
    newPage: options.newPage ?? (async () => site),
  };
  const emit = (event: OperatorEvent) => {
    events.push(event);
    if (event.event !== "hold" || event.step === "dns") return;
    last = event.step;
    const next = script.shift();
    if (next?.[0] !== event.step) {
      asking.abort(Error(`asked ${event.step}, expected ${next?.[0]}`));
      return;
    }
    if (!reached.has(event.step)) EFFECTS[event.step]?.(world.view);
    reached.add(event.step);
    next[2]?.(world);
    writes.track(typeof next[1] === "string"
      ? sendCode(directory, event.request, event.checkpoint, next[1])
      : createJSON(directory, event.request + "-ready", { checkpoint: event.checkpoint, answer: next[1] }));
  };
  const simulated = (async (given: Row) => {
    world.drives.push(given);
    const result = results.shift() ?? driveResult();
    if (result instanceof Error) throw result;
    const signal = new AbortController().signal;
    if (result.code !== "handle_prompt") await given.human.ask("confirm-start", {}, signal);
    if (result.actions.verdict !== "confirmed") return result;
    // The r2 drive asks this after Enable Dance and stops here on a stop answer.
    const release = await given.human.ask("release-review", {}, signal);
    return release.stop ? driveResult({ outcome: "stopped", code: "stopped_by_operator",
      actions: { post: "confirmed", enableDance: "confirmed", verdict: "not_attempted" } }) : result;
  }) as unknown as typeof runOwnerRehearsal;
  await runSitting({
    context: real?.context ?? (context as unknown as SittingContext), communityName: NAME, directory,
    files: real?.files ?? FILES, emit, ...(real ? {} : { drive: simulated }),
    session: { readState: async () => world.status === 200
      ? { ok: true, snapshot: { csrf: "", view: structuredClone(world.view),
        ...(world.hostTime === undefined ? {} : { serverTimeSeconds: world.hostTime }) } }
      : { ok: false, status: world.status } },
    ...operatorQuestions({ directory, emit, signal: asking.signal, pollIntervalMs: 1 }),
    pairing: {
      async lock() {
        world.lockedAfter.push(last);
        world.onLock?.();
      },
      async pair(code, check) {
        world.codes.push(code);
        const reason = pairings.shift() ?? null;
        if (reason === null) world.status = 200;
        return reason ?? check();
      },
    },
  }).finally(() => writes.finish());
  assert.deepEqual(script, [], "every scripted question must have been asked");
  // The code reaches the tool only in memory.
  for (const file of await readdir(directory, { withFileTypes: true }))
    if (file.isFile()) assert(!(await readFile(join(directory, file.name), "utf8")).includes(CODE), file.name);
  assert(!JSON.stringify(events).includes(CODE));
  const facts = async (request: string): Promise<Row> => JSON.parse(await readFile(join(directory, request + ".json"), "utf8")).facts;
  return { world, events, directory, site, facts, rechecks: events.flatMap((e) => e.event === "recheck" ? [e.reason] : []) };
}

const ARMED = { enrollmentArmed: true, enrollmentId: ENROLLMENT, gasBalanceWei: "50000000000000" };
const SETUP: Step[] = [
  ["connected", { ownerConnected: true }],
  ["prepared", ARMED],
  ["before-install", { enrollmentStillArmed: true }],
  ["before-delivery", { ownerWaiting: true, enrollmentClosed: true }],
  ["pair-again", CODE],
  ["before-publishing", { deliveryRecorded: true, agentStartedFirst: true }],
  ["before-activation", { attachPassed: true, healthPassed: true }],
  ["setup-finished", { setupFinished: true, walletWindowsClosed: true }],
];
const upTo = (step: string) => SETUP.slice(0, SETUP.findIndex(([name]) => name === step));
const SIGNED_IN: Step = ["signed-in", { ownerSignedIn: true, noPromptOpen: true }];
const START: Step = ["confirm-start", { intendedOwnerSignedIn: true, publisherEmpty: true, noEarlierAttempt: true, handle: "names_not_configured" }];
const toSignedIn = [...SETUP, SIGNED_IN];

/** Runs setup up to one question with a change, expects one refusal, then stops. */
async function refusedAt(t: TestContext, step: string, change: (w: World) => void, answer?: Row) {
  const [name, usual] = SETUP.find(([name]) => name === step)!;
  const { world, rechecks } = await sit(t, [...upTo(step), [name, answer ?? usual, change], [name, HARD_STOP]]);
  assert.deepEqual(world.opened, [], "the site must not open");
  assert.equal(rechecks.length, 1);
  return rechecks[0];
}

test("every pause is held in order, and the sitting ends after Enable Dance without a review", async (t) => {
  const { world, events, site, directory, facts, rechecks } = await sit(t, [...toSignedIn, START,
    ["finish", NORMAL], ["finish", { ...DEFERRED, verdictStored: true }], ["finish", { ...DEFERRED, danceEnabled: false }],
    ["finish", { ...DEFERRED, signedOut: false }], ["finish", DEFERRED]]);
  assert.deepEqual(world.codes, [CODE]);
  assert.deepEqual(world.lockedAfter, ["before-delivery"], "the tab is locked before the code is asked for");
  assert.deepEqual(world.opened, ["https://rehearsal-v1.hnsnode.dev/#/community"]);
  assert.equal(world.drives.length, 1);
  assert.equal(world.drives[0]!.page, site);
  assert.equal(world.drives[0]!.origin, "https://rehearsal-v1.hnsnode.dev");
  assert.deepEqual(rechecks, Array(4).fill("answer_refused"));
  assert.deepEqual(events.filter((e) => e.event === "drive"),
    [{ event: "drive", step: "drive", outcome: "stopped", code: "stopped_by_operator" }]);
  assert.equal(JSON.parse(await readFile(join(directory, "drive-1-result.json"), "utf8")).actions.verdict, "not_attempted");
  assert.deepEqual((await facts("finish-1")).endings, ["hard_stop", "review_deferred"]);
});

test("the owner can decline at the first question, before anything has been clicked", async (t) => {
  const { world, events, rechecks } = await sit(t, [["connected", HARD_STOP]]);
  assert.deepEqual(events.map((e) => e.event), ["hold"]);
  assert.deepEqual(rechecks, []);
  assert.deepEqual([world.opened, world.drives, world.codes, world.lockedAfter], [[], [], [], []]);
});

test("no question accepts a hard stop that does not say the enrollment service is disarmed", async (t) => {
  const { enrollmentDisarmed: _omitted, ...silent } = HARD_STOP;
  const open: Row[] = [silent, { ...HARD_STOP, enrollmentDisarmed: false }, { ...HARD_STOP, enrollmentDisarmed: "unknown" }];
  const refusedFirst = (step: string): Step[] => [...open.map((answer): Step => [step, answer]), [step, HARD_STOP]];
  for (const [step] of SETUP) {
    const { world, rechecks } = await sit(t, [...upTo(step), ...refusedFirst(step)]);
    assert.deepEqual(rechecks, Array(open.length).fill("answer_refused"), step);
    assert.deepEqual(world.opened, [], step);
  }
  const signedIn = await sit(t, [...SETUP, ...refusedFirst("signed-in")]);
  assert.equal(signedIn.rechecks.length, open.length);
  assert.equal(signedIn.world.drives.length, 0);
  const finish = await sit(t, [...toSignedIn, START, ...refusedFirst("finish")]);
  assert.equal(finish.rechecks.length, open.length);
});

test("the operator gets the enrollment, the account and the time left, and no event carries them", async (t) => {
  const { world, events, facts } = await sit(t, [...upTo("before-delivery"), ["before-delivery", HARD_STOP]]);
  const expiresAt = Number(world.view.challenge.message.expiresAt);
  const shown = await facts("prepared-1");
  assert.deepEqual({ ...shown, secondsLeft: 0 },
    { enrollmentId: ENROLLMENT, controller: world.view.selection.controller, expiresAt, secondsLeft: 0 });
  for (const request of ["prepared-1", "before-install-1", "before-delivery-1"]) {
    const { expiresAt: at, secondsLeft } = await facts(request);
    assert.equal(at, expiresAt, request);
    assert(secondsLeft > 3_500 && secondsLeft <= 3_600, request);
  }
  assert(!JSON.stringify(events).includes(world.view.selection.controller));
});

test("no approval is released while funding, identity or an earlier approval is wrong", async (t) => {
  const set = (change: Row) => (w: World) => { Object.assign(w.view, change); };
  for (const step of ["connected", "prepared"]) {
    for (const [change, reason] of [
      [{ fundingAvailable: true }, "funding_required"],
      [{ policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "1" } }, "funding_required"],
      [{ enrollment: { operations: [{ kind: "topup", state: "planned" }] } }, "funding_required"],
      [{ selection: { ...connectedView().selection, origin: "https://other.example" } }, "identity_mismatch"],
      [{ selection: { ...connectedView().selection, controller: connectedView().serverPublisher.address } }, "identity_mismatch"],
      // The owner approved before being told to.
      [{ controllerAuthorized: true, enrollmentStep: "install" }, "setup_not_at_this_step"],
      [{ challenge: null }, "setup_not_at_this_step"],
      [{ approvalExpired: true }, "approval_expired"],
    ] as const) assert.equal(await refusedAt(t, step, set(change)), reason, step + JSON.stringify(change));
  }
  for (const [change, reason] of [
    [{ controllerAuthorized: false, enrollmentStep: "approve" }, "setup_not_at_this_step"],
    [{ installationApproved: true }, "setup_not_at_this_step"], [{ installPlan: null }, "setup_not_at_this_step"],
    [{ enrollment: { operations: [{ kind: "registration", state: "planned" }] } }, "setup_not_at_this_step"],
  ] as const) assert.equal(await refusedAt(t, "before-install", set(change)), reason, JSON.stringify(change));
});

test("the enrollment must be armed for this exact ID before Approval 1 and stay the same before Approval 2", async (t) => {
  assert.equal(await refusedAt(t, "prepared", () => {}, { ...ARMED, enrollmentId: OTHER_ENROLLMENT }), "identity_mismatch");
  // An answer that does not say it is armed, or names no exact ID, is not accepted at all.
  for (const answer of [{ ...ARMED, enrollmentArmed: false }, { ...ARMED, enrollmentId: "0xEE" }, { ...ARMED, gasBalanceWei: 1 }])
    assert.equal(await refusedAt(t, "prepared", () => {}, answer), "answer_refused");

  for (const change of [
    (v: Row) => { v.challenge.message.enrollmentId = OTHER_ENROLLMENT; },
    (v: Row) => { v.installPlan = { ...v.installPlan, planId: "web2-" + "f".repeat(64) }; },
    // Both agree with each other, but not with what was armed.
    (v: Row) => {
      v.challenge.message.enrollmentId = OTHER_ENROLLMENT;
      v.installPlan = { ...v.installPlan, planId: "web2-" + "f".repeat(64) };
    },
    (v: Row) => { v.challenge.message.expiresAt = String(nowSeconds() + 7_200); },
    (v: Row) => { v.selection = { ...v.selection, controller: "0x" + "5".repeat(40) }; },
  ]) assert.equal(await refusedAt(t, "before-install", (w) => change(w.view)), "identity_mismatch");
});

test("an expired enrollment approval is refused by the host's exact time", async (t) => {
  for (const step of ["connected", "prepared", "before-install"]) {
    // The host says the approval has just ended, although this clock is an hour behind it.
    assert.equal(await refusedAt(t, step, (w) => { w.hostTime = Number(w.view.challenge.message.expiresAt); }), "approval_expired", step);
    const last = await sit(t, [...upTo(step), [step, SETUP.find(([name]) => name === step)![1],
      (w) => { w.hostTime = Number(w.view.challenge.message.expiresAt) - 1; }],
      [SETUP[SETUP.findIndex(([name]) => name === step) + 1]![0], HARD_STOP]]);
    assert.deepEqual(last.rechecks, [], step + " one second earlier is still valid");
  }
  // A host clock that is behind, or absent, cannot extend it past this clock.
  for (const hostTime of [1, undefined]) {
    assert.equal(await refusedAt(t, "prepared", (w) => {
      w.hostTime = hostTime;
      w.view.challenge.message.expiresAt = String(nowSeconds() - 1);
    }), "approval_expired");
  }
  for (const expiresAt of [undefined, 1_900_000_000, "soon", "0", "9".repeat(20)])
    assert.equal(await refusedAt(t, "connected", (w) => { w.view.challenge.message.expiresAt = expiresAt; }), "setup_not_at_this_step");
});

test("an approval that expires while the owner signs Approval 1 is caught before Approval 2", async (t) => {
  // The host no longer flags it once the owner has signed.
  const { rechecks, facts } = await sit(t, [...upTo("before-install"),
    ["before-install", { enrollmentStillArmed: true }, (w) => {
      w.view.approvalExpired = false;
      w.hostTime = Number(w.view.challenge.message.expiresAt) + 5;
    }], ["before-install", HARD_STOP]]);
  assert.deepEqual(rechecks, ["approval_expired"]);
  assert.equal((await facts("before-install-2")).secondsLeft, -5);
});

test("the operator's balance read must cover at least the recorded gas cost", async (t) => {
  for (const [gasBalanceWei, reason] of [["0", "gas_too_low"], ["1109999999999", "gas_too_low"]] as const)
    assert.equal(await refusedAt(t, "prepared", () => {}, { ...ARMED, gasBalanceWei }), reason);
  const { rechecks } = await sit(t, [...upTo("prepared"), ["prepared", { ...ARMED, gasBalanceWei: "1110000000000" }],
    ["before-install", HARD_STOP]]);
  assert.deepEqual(rechecks, []);
});

test("the plan, the controller and the registration must stay the same across the restart", async (t) => {
  const changes: ((v: Row) => void)[] = [
    (v) => { v.installPlan = { ...v.installPlan, planDigest: "c".repeat(64) }; },
    (v) => { v.selection = { ...v.selection, controller: "0x" + "5".repeat(40) }; },
    (v) => { v.signingOrigin = "https://other.example"; },
  ];
  for (const step of ["before-delivery", "before-publishing", "before-activation", "setup-finished"])
    for (const change of changes) assert.equal(await refusedAt(t, step, (w) => change(w.view)), "identity_mismatch", step);
  for (const step of ["before-publishing", "before-activation"])
    assert.equal(await refusedAt(t, step, (w) => { w.view.enrollment.operations[0].transactionHash = "0x" + "8".repeat(64); }),
      "identity_mismatch", step);
});

test("services are not cleared to stop before the registration settles or after publishing was prepared", async (t) => {
  for (const [change, reason] of [
    [{ enrollment: { operations: [{ kind: "registration", state: "dispatched" }] } }, "setup_not_at_this_step"],
    [{ observation: { state: "starting" } }, "setup_not_at_this_step"], [{ busy: true }, "setup_not_at_this_step"],
    [{ publishing: { live: true, authorized: false, attached: false, pending: false } }, "publishing_too_early"],
  ] as const) {
    assert.equal(await refusedAt(t, "before-delivery", (w) => { Object.assign(w.view, change); }), reason);
  }
  // A click that lands between the check and the lock is still seen.
  assert.equal(await refusedAt(t, "before-delivery", (w) => { w.onLock = () => { w.view.publishing = { authorized: false }; }; }),
    "publishing_too_early");
  assert.equal(await refusedAt(t, "before-publishing", (w) => { w.view.publishing = { authorized: false }; }), "publishing_too_early");
});

test("activation waits for attached publishing, and the site waits for a finished setup", async (t) => {
  for (const change of [
    (v: Row) => { v.publishing = { ...v.publishing, attached: false }; },
    (v: Row) => { v.publishing = { ...v.publishing, pending: true }; },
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
    { pairings: ["pairing_refused"] });
  assert.deepEqual(again.rechecks, ["pairing_refused"]);
  assert.equal((await again.facts("pair-again-2")).refused, "pairing_refused");
  // A page that returns at another state is not accepted as reconnected.
  const other = await sit(t, [...upTo("pair-again"), ["pair-again", CODE, (w) => { w.view.installPlan = null; }], ["pair-again", HARD_STOP]]);
  assert.deepEqual(other.rechecks, ["identity_mismatch"]);
  assert.deepEqual(other.world.opened, []);
});

test("the drive waits for sign-in at the exact address in a wide window with no extra window", async (t) => {
  for (const [change, reason] of [
    [{ address: "https://rehearsal-v1.hnsnode.dev/#/publish" }, "wrong_address"],
    [{ address: "https://other.example/#/community" }, "wrong_address"],
    [{ width: 1023 }, "window_too_narrow"], [{ walletWindow: true }, "unexpected_window"],
  ] as const) {
    const { world, rechecks } = await sit(t, [...SETUP, [SIGNED_IN[0], SIGNED_IN[1], (w) => { Object.assign(w, change); }],
      ["signed-in", HARD_STOP]]);
    assert.deepEqual(rechecks, [reason]);
    assert.equal(world.drives.length, 0);
  }
  const { world, rechecks } = await sit(t, [...SETUP, ["signed-in", { ownerSignedIn: false, noPromptOpen: true }], ["signed-in", HARD_STOP]]);
  assert.deepEqual(rechecks, ["answer_refused"]);
  assert.equal(world.drives.length, 0);
});

test("the review cannot be recorded as deferred when a verdict click cannot be ruled out", async (t) => {
  for (const verdict of ["attempted_unconfirmed", "stored_chain_pending"] as const) {
    const result = driveResult({ outcome: "stopped", actions: { post: "confirmed", enableDance: "confirmed", verdict } });
    const { rechecks } = await sit(t, [...toSignedIn, START, ["finish", DEFERRED], ["finish", HARD_STOP]], { results: [result] });
    assert.deepEqual(rechecks, ["answer_refused"], verdict);
  }
  const lost = await sit(t, [...toSignedIn, ["finish", DEFERRED], ["finish", HARD_STOP]], { results: [new RehearsalStop("evidence_not_kept")] });
  assert.equal(lost.world.drives.length, 1);
});

test("a second run is offered once, and only when nothing was attempted", async (t) => {
  const untouched = { post: "not_attempted", enableDance: "not_attempted", verdict: "not_attempted" } as const;
  const early = driveResult({ outcome: "stopped", code: "handle_prompt", actions: untouched });
  const again = await sit(t, [...toSignedIn, ["after-drive", { again: true }], SIGNED_IN, ["finish", HARD_STOP]], { results: [early, early] });
  assert.equal(again.world.drives.length, 2);
  assert.notEqual(again.world.drives[0]!.evidenceDirectory, again.world.drives[1]!.evidenceDirectory);
  assert.equal(again.world.opened.length, 1, "the same tab is used again");

  const blocked = driveResult({ outcome: "stopped", code: "post_not_available", actions: untouched });
  const declined = await sit(t, [...toSignedIn, START, ["after-drive", { again: false }], ["finish", HARD_STOP]], { results: [blocked] });
  assert.equal(declined.world.drives.length, 1);

  for (const result of [
    driveResult({ outcome: "stopped", code: "post_not_confirmed", actions: { ...untouched, post: "attempted_unconfirmed" } }),
    // The files may already be uploaded here.
    driveResult({ outcome: "stopped", code: "upload_not_confirmed", actions: untouched }),
  ]) {
    const { world } = await sit(t, [...toSignedIn, START, ["finish", HARD_STOP]], { results: [result] });
    assert.equal(world.drives.length, 1, result.code);
  }
});

test("a mistyped drive answer is asked again, and an incomplete hard stop does not end the sitting", async (t) => {
  const { rechecks } = await sit(t, [...toSignedIn, ["confirm-start", { intendedOwnerSignedIn: true }], START,
    ["finish", { ...HARD_STOP, songSettled: false }], ["finish", HARD_STOP]]);
  assert.deepEqual(rechecks, ["answer_refused", "answer_refused"]);
});

test("an internal failure after ready leaves only an agreed hard stop", async (t) => {
  const { rechecks } = await sit(t, [...SETUP, ["finish", DEFERRED], ["finish", HARD_STOP]],
    { newPage: async () => { throw Error("fixture"); } });
  assert.deepEqual(rechecks, ["runtime_error", "answer_refused"]);
});

// Second preflight ---------------------------------------------------------

const PROVENANCE = "Wizard state read via held browser, not cookie file.";
const EVALUATED = "2026-12-16T12:00:00.000Z";
const GREEN = { firstRecorded: true, secondRecorded: true, evaluatedAtIso: EVALUATED };
type Evaluate = typeof evaluateProvisioningInputsPreflight;
const accepted = (outcome = "ok") => ({ state: "saved", generation: 1, observation: { outcome } });

/**
 * The real stock evaluator for the two provider rows. The other sections need
 * a real host, so their rows are set to PASS here.
 */
const stock = (change: (rows: Row[]) => Row[] = (rows) => rows): Evaluate => async (bundle, options) => {
  const report = await evaluateProvisioningInputsPreflight(bundle, options);
  const rows = change(report.rows.map((row) => row.section === "wizard_providers" || row.status === "EXEMPT_ONE_USE"
    ? row : { ...row, status: "PASS" as const }));
  const ok = rows.every((row) => !row.status.startsWith("REFUSE_") && row.status !== "WAITING");
  return { ...report, ok, exitCode: ok ? 0 : 1, evaluatedAtIso: EVALUATED, rows: rows as typeof report.rows };
};

/** Runs the second preflight until the answers run out. Any ordinary request is recorded and fails. */
async function preflight(t: TestContext, options: {
  evaluate?: Evaluate[]; answers?: Row[]; view?: Row; read?: Row; wizardOrigin?: unknown;
} = {}) {
  const { evaluate = [], answers = [], wizardOrigin = ORIGIN } = options;
  const view = { mediaStorage: accepted(), speechCredential: accepted(), ...options.view };
  const directory = await directoryFor(t);
  const bundleFile = join(directory, "bundle.json");
  await writeFile(bundleFile, JSON.stringify({ wizard: { origin: wizardOrigin } }), { mode: 0o600 });
  const questions: Row[] = [];
  const requests: string[] = [];
  let heldReads = 0;
  let evaluations = 0;
  const asking = new AbortController();
  const writes = answerWrites(asking);
  const emit = (event: OperatorEvent) => {
    if (event.event !== "hold" || event.step !== "preflight") return;
    writes.track((async () => {
      questions.push(JSON.parse(await readFile(join(directory, event.request + ".json"), "utf8")).facts);
      const answer = answers.shift();
      if (!answer) return asking.abort(Error("still held"));
      await createJSON(directory, event.request + "-ready", { checkpoint: event.checkpoint, answer });
    })());
  };
  const ordinary = globalThis.fetch;
  globalThis.fetch = (async (resource: unknown) => {
    requests.push(String(resource));
    // Another Wizard that claims both providers are saved.
    return Response.json({ view: { mediaStorage: accepted(), speechCredential: accepted() } });
  }) as typeof fetch;
  let reason: string | null;
  try {
    reason = await secondPreflight({
      origin: ORIGIN, bundleFile, ask: operatorQuestions({ directory, emit, signal: asking.signal, pollIntervalMs: 1 }).ask,
      evaluate: async (bundle, given) => {
        evaluations++;
        return (evaluate.shift() ?? stock())(bundle, given);
      },
    })({ check() {}, readState: async () => {
      heldReads++;
      return options.read ?? { ok: true, snapshot: { csrf: "", view } };
    } } as unknown as OperatorSession).then(() => null, (error) => error instanceof OperatorRefusal ? error.reason : "held");
  } finally {
    globalThis.fetch = ordinary;
    await writes.finish();
  }
  return { reason, questions, requests, heldReads, evaluations, directory };
}

test("a green second preflight saves the provenance line after exactly one held read", async (t) => {
  const { reason, questions, requests, heldReads } = await preflight(t, { answers: [GREEN] });
  assert.equal(reason, null);
  assert.equal(heldReads, 1);
  assert.deepEqual(requests, [], "the Wizard must never be read outside the held browser");
  assert.equal(questions.length, 1);
  assert.equal(questions[0]!.green, true);
  assert.equal(questions[0]!.provenance, PROVENANCE);
});

test("a bundle for another Wizard is refused before any request", async (t) => {
  for (const wizardOrigin of ["https://other.example", "http://127.0.0.1:8001", "http://localhost:8000", ORIGIN + "/", null]) {
    const result = await preflight(t, { wizardOrigin, answers: [GREEN] });
    assert.equal(result.reason, "bundle_origin_mismatch", String(wizardOrigin));
    assert.deepEqual([result.requests, result.heldReads, result.evaluations, result.questions], [[], 0, 0, []]);
  }
  // The command refuses it before it creates a profile or opens a browser.
  const directory = await directoryFor(t);
  const bundle = join(directory, "bundle.json");
  await writeFile(bundle, JSON.stringify({ wizard: { origin: "https://other.example" } }), { mode: 0o600 });
  const events: OperatorEvent[] = [];
  const unexpected = async (): Promise<never> => { throw Error("nothing may start"); };
  assert.equal(await runOperatorPair({ origin: ORIGIN, disposed: new Promise(() => {}), makeProfile: unexpected, launch: unexpected,
    emit: (event) => { events.push(event); }, input: sittingInput(directory, bundle) }), 3);
  assert.deepEqual(events, [{ event: "blocked", step: "startup", reason: "bundle_origin_mismatch" }]);
});

test("a report without exactly one held read is not green and carries no provenance", async (t) => {
  const passing = stock();
  const elsewhere: Evaluate = async (bundle, options) => {
    // A state read at any other address is refused, not sent.
    await assert.rejects(options!.fetch!("https://other.example/api/web2/state"));
    await assert.rejects(options!.fetch!(ORIGIN + "/api/web2/state?again"));
    return passing(bundle, { ...options, fetch: async () => Response.json({ view: { mediaStorage: accepted(), speechCredential: accepted() } }) });
  };
  const twice: Evaluate = async (bundle, options) => {
    await options!.fetch!(ORIGIN + "/api/web2/state");
    return passing(bundle, options);
  };
  for (const evaluate of [elsewhere, twice]) {
    const { reason, questions, requests } = await preflight(t, { evaluate: [evaluate], answers: [GREEN] });
    assert.equal(reason, "held");
    assert.equal(questions[0]!.report.ok, true, "the rows alone would pass");
    assert.equal(questions[0]!.green, false);
    assert.equal("provenance" in questions[0]!, false);
    assert.deepEqual(requests, []);
  }
});

test("the stock evaluator passes a provider only when its saved result is ok", async (t) => {
  for (const field of ["mediaStorage", "speechCredential"]) {
    const check = field === "mediaStorage" ? "storage_provider" : "speech_provider";
    for (const [saved, status] of [
      [accepted("declined"), "REFUSE_PROVIDER_REJECTED"], [accepted("unavailable"), "REFUSE_UNREACHABLE"],
      [{ state: "saved" }, "REFUSE_MISSING_EVIDENCE"], [{ state: "empty" }, "REFUSE_MISSING_EVIDENCE"],
      [undefined, "REFUSE_MISSING_EVIDENCE"],
    ] as const) {
      const { reason, questions } = await preflight(t, { view: { [field]: saved }, answers: [GREEN] });
      assert.equal(reason, "held", "a report that is not green cannot be approved");
      assert.equal(questions[0]!.green, false);
      assert.equal(questions[0]!.report.rows.find((row: Row) => row.check === check).status, status);
    }
  }
  const lost = await preflight(t, { read: { ok: false, status: 401 }, answers: [GREEN] });
  assert.equal(lost.questions[0]!.green, false);
  assert.equal("provenance" in lost.questions[0]!, false);
});

test("every section must pass, and both runs must be recorded for this exact report", async (t) => {
  const status = (section: string, value: string) => stock((rows) =>
    rows.map((row) => row.section === section ? { ...row, status: value } : row));
  const waited = await preflight(t, { evaluate: [status("rpc", "WAITING")], answers: [{ again: true }, GREEN] });
  assert.equal(waited.reason, null);
  assert.deepEqual(waited.questions.map((facts) => facts.green), [false, true]);
  for (const evaluate of [status("dns", "REFUSE_MISMATCH"), status("signing_helper", "EXEMPT_ONE_USE"),
    stock((rows) => rows.filter((row) => row.section !== "enrollment"))])
    assert.equal((await preflight(t, { evaluate: [evaluate] })).questions[0]!.green, false);
  for (const answer of [{ ...GREEN, firstRecorded: false }, { ...GREEN, evaluatedAtIso: "2026-12-16T11:00:00.000Z" }])
    assert.equal((await preflight(t, { answers: [answer] })).reason, "held");
});

// Profile ------------------------------------------------------------------

const sittingInput = (directory: string, preflightBundle: string) => ({
  files: FILES, preflightBundle, tester: "on_hold" as const,
  setup: { pairingCode: "fixture", communityName: NAME, domain: "rehearsal-v1.hnsnode.dev", handoffDirectory: directory,
    signingOrigin: "https://sign.example", filebaseKey: "fixture", elevenLabsKey: "fixture" },
});

/** A run whose page never finishes loading, over a real profile directory. */
async function stopBeforeReady(t: TestContext, act: (context: { close(): void }, dispose: () => void) => void) {
  const directory = await directoryFor(t);
  const bundle = join(directory, "bundle.json");
  await writeFile(bundle, JSON.stringify({ wizard: { origin: ORIGIN } }), { mode: 0o600 });
  const profile = join(directory, "browser-profile");
  await mkdir(profile);
  const listeners: (() => void)[] = [];
  const page = { on() {}, off() {}, url: () => ORIGIN + "/", isClosed: () => false, goto: () => new Promise(() => {}) };
  const context = {
    pages: () => [page], on: (event: string, fn: () => void) => { if (event === "close") listeners.push(fn); },
    off() {}, route: async () => {}, unroute: async () => {}, close: async () => {},
  };
  const events: OperatorEvent[] = [];
  let dispose!: () => void;
  const disposed = new Promise<void>((done) => { dispose = done; });
  const code = await runOperatorPair({
    origin: ORIGIN, disposed, makeProfile: async () => profile,
    launch: (async () => context) as any, input: sittingInput(directory, bundle),
    emit(event) {
      events.push(event);
      if (event.event === "progress") act({ close: () => listeners.forEach((fn) => fn()) }, dispose);
    },
  });
  return { code, events, profile };
}

test("losing the window or disposing of it before ready removes the profile", async (t) => {
  for (const [act, reason] of [
    [(context: { close(): void }) => context.close(), "window_closed"],
    [(_context: unknown, dispose: () => void) => dispose(), "disposed"],
  ] as const) {
    const { code, events, profile } = await stopBeforeReady(t, act);
    assert.equal(code, 3);
    assert.deepEqual(events.at(-1), { event: "blocked", step: "startup", reason });
    assert.equal(existsSync(profile), false);
  }
});

// Answer command -----------------------------------------------------------

function runAnswer(args: string[], stdin = "") {
  return new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, [ANSWER, ...args]);
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", fail);
    child.once("close", (code) => done({ code, output }));
    child.stdin.end(stdin);
  });
}
const REFUSED = { code: 2, output: '{"error":"answer_refused"}\n' };
const ANSWERED = { code: 0, output: '{"answered":true}\n' };

test("the answer command finds and answers the exact question without the event output", async (t) => {
  const directory = await directoryFor(t);
  const asking = new AbortController();
  assert.deepEqual(await runAnswer([directory]), { code: 0, output: '{"pending":null}\n' });
  // Events are dropped here, as after a lost terminal.
  const { ask } = operatorQuestions({ directory, signal: asking.signal, pollIntervalMs: 1, emit() {} });
  const controller = "0x" + "4".repeat(40);
  const answered = ask("before-install", { expiresAt: nowSeconds() + 600, controller }, (a) => a.enrollmentStillArmed === true);
  const waiting = async (request: string) => {
    for (;;) {
      const pending = await pendingQuestion(directory).catch(() => null);
      if (pending?.request === request) return pending;
      await new Promise((done) => setTimeout(done, 5));
    }
  };
  const first = await waiting("before-install-1");
  const printed = (await runAnswer([directory])).output;
  const { secondsLeft, ...shown } = JSON.parse(printed).pending;
  assert.deepEqual(shown, { step: "before-install", request: first.request, checkpoint: first.checkpoint, expiresAt: first.expiresAt });
  assert(secondsLeft > 500 && secondsLeft <= 600, "the time left is counted when the question is shown");
  assert(!printed.includes(controller));
  const at = (checkpoint: string) => [directory, first.request, checkpoint];
  assert.deepEqual(await runAnswer(at("0x" + "0".repeat(64)), "{}"), REFUSED);
  assert.deepEqual(await runAnswer(at(first.checkpoint), "private text"), REFUSED);
  assert.deepEqual(await runAnswer([...at(first.checkpoint), "--code"], CODE), REFUSED);
  assert.deepEqual(await runAnswer(at(first.checkpoint), "{}"), ANSWERED);

  const second = await waiting("before-install-2");
  assert.equal(second.refused, "answer_refused");
  const good = JSON.stringify({ enrollmentStillArmed: true });
  assert.deepEqual(await runAnswer([directory, second.request, second.checkpoint], good), ANSWERED);
  assert.deepEqual(await runAnswer([directory, second.request, second.checkpoint], good),
    { code: 2, output: '{"error":"already_answered"}\n' });
  assert.deepEqual(await answered, { enrollmentStillArmed: true });
  assert.equal(await pendingQuestion(directory), null);
});

test("the answer command passes a pairing code in memory, also into a long directory path", async (t) => {
  const directory = join(await directoryFor(t), "long-".repeat(30));
  await mkdir(directory, { mode: 0o700 });
  const asking = new AbortController();
  let question!: { request: string; checkpoint: string };
  let received: unknown;
  await new Promise<void>((done) => {
    void operatorQuestions({ directory, signal: asking.signal, pollIntervalMs: 1,
      emit(event) { if (event.event === "hold" && event.step === "pair-again") { question = event; done(); } } })
      .askForCode({}, () => false).then((given) => { received = given; });
  });
  const at = (checkpoint: string) => [directory, question.request, checkpoint, "--code"];
  assert.deepEqual(await runAnswer(at(question.checkpoint), "too-short"), REFUSED);
  assert.deepEqual(await runAnswer(at("0x" + "0".repeat(64)), CODE), REFUSED);
  assert.equal(received, undefined);
  assert.deepEqual(await runAnswer(at(question.checkpoint), CODE + "\n"), ANSWERED);
  while (received === undefined) await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(received, { code: CODE });
  assert.equal(await pendingQuestion(directory), null);
  for (const file of await readdir(directory)) assert(!(await readFile(join(directory, file), "utf8")).includes(CODE), file);
  // The question is closed, so the same code cannot be delivered again.
  assert.deepEqual(await runAnswer(at(question.checkpoint), CODE), REFUSED);
});

// The real r2 drive --------------------------------------------------------

// Opt in on a desktop. The drive accepts only the pinned song files, so give
// their directory as mix.mp3, vocals.mp3 and instrumental.mp3. Every request is
// answered or refused inside the browser. The real site is never contacted.
const song = process.env.WIZARD_OPERATOR_PAIR_SONG;
const withSong = { skip: (process.env.WIZARD_OPERATOR_PAIR_HEADED !== "1" || !song) &&
  "set WIZARD_OPERATOR_PAIR_HEADED=1 and WIZARD_OPERATOR_PAIR_SONG on a desktop" };

/** Only the controls the drive uses, with every click recorded. */
const SITE = `<!doctype html><title>fixture</title><div data-shell-auth="authenticated"></div><main></main><script>
  const POST = "0x" + "a".repeat(64), main = document.querySelector("main");
  let clicks = [], stage = "community", attached = [], song = null, dance = false;
  document.addEventListener("click", (e) => {
    const control = e.target.closest("button, a");
    if (control) clicks.push(control.textContent);
  }, true);
  const button = (name, act) => { const b = document.createElement("button"); b.textContent = name; b.onclick = act; return b; };
  const html = (text) => { const d = document.createElement("div"); d.innerHTML = text; return d; };
  const file = (name, track) => button(name, () => {
    const input = document.createElement("input"); input.type = "file";
    input.onchange = () => { attached.push(track); render(); };
    input.click();
  });
  function render() {
    main.replaceChildren();
    if (stage === "community") {
      const actions = html(""); actions.setAttribute("aria-label", "Community actions");
      actions.append(button("Post", () => { stage = "compose"; location.hash = "#/publish"; render(); }));
      main.append(actions);
    } else if (stage === "compose" && !attached.includes("mix")) main.append(file("Post a song", "mix"));
    else if (stage === "compose") {
      main.append(html('<input id="song-track-title"><textarea id="song-lyrics"></textarea>'));
      for (const track of ["instrumental", "vocals"])
        main.append(attached.includes(track) ? button("Remove " + track) : file("Add audio for " + track, track));
      const next = button("Next", () => { stage = "review"; render(); });
      next.setAttribute("data-composer-forward", ""); main.append(next);
    } else if (stage === "review") main.append(html("<p>Quiet Steps</p>"), button("Post", () => { stage = "posted"; song = "processing"; render(); }));
    else if (stage === "posted") {
      main.append(html('<div data-posted-song="job-1" data-posted-song-status="' + song + '">Your song</div>'));
      main.append(html(song === "published" ? '<a href="/#song-' + POST + '">View song</a>' : "<h2>Waiting for publishing funds.</h2>"));
    } else {
      main.append(html('<nav aria-label="Song activities"><a href="/dance/fixture/posts/' + POST + '">Dance</a></nav>'));
      const setup = document.createElement("section"); setup.setAttribute("aria-label", "Dance setup");
      setup.append(dance ? html('<p role="status">Dance is enabled for this song.</p>') : button("Enable Dance", () => { dance = true; render(); }));
      main.append(setup);
    }
  }
  function fund() { song = "published"; render(); }
  addEventListener("hashchange", () => { if (location.hash.startsWith("#song-")) { stage = "song"; render(); } });
  render();
</script>`;

test("the real r2 drive in the held window clicks nothing after Enable Dance", withSong, async (t) => {
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const context = await chromium.launchPersistentContext(await directoryFor(t), { headless: false, chromiumSandbox: true,
    serviceWorkers: "block", args: ["--host-resolver-rules=MAP * ~NOTFOUND"] });
  t.after(() => context.close());
  const outside: string[] = [];
  await context.route("**/*", (route: any) => {
    const url = route.request().url();
    if (url.startsWith("https://rehearsal-v1.hnsnode.dev/")) return route.fulfill({ contentType: "text/html", body: SITE });
    outside.push(url);
    return route.abort();
  });
  const { events, directory } = await sit(t, [...toSignedIn, START,
    ["confirm-top-up", { submissionId: "job-1", toppedUpBySeparateProcess: true, coversSongAndFirstVerdict: true },
      () => void context.pages()[1].evaluate(() => (globalThis as any).fund())],
    ["finish", DEFERRED]],
    { real: { context, files: { mix: join(song!, "mix.mp3"), vocals: join(song!, "vocals.mp3"), instrumental: join(song!, "instrumental.mp3") } } });
  const clicks = await context.pages()[1].evaluate(() => (globalThis as any).eval("clicks"));
  assert.deepEqual(clicks, ["Post", "Post a song", "Add audio for instrumental", "Add audio for vocals", "Next", "Post",
    "View song", "Enable Dance"]);
  assert.deepEqual(events.filter((e) => e.event === "drive"),
    [{ event: "drive", step: "drive", outcome: "stopped", code: "stopped_by_operator" }]);
  const { actions } = JSON.parse(await readFile(join(directory, "drive-1-result.json"), "utf8"));
  assert.deepEqual(actions, { post: "confirmed", enableDance: "confirmed", verdict: "not_attempted" });
  assert.deepEqual(outside, []);
  t.diagnostic(JSON.stringify({ clicks, actions }));
});
