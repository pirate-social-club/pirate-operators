// The setup flow before Connect wallet and its transport guard, on a simulated
// host. The launch command has its own tests.
//
// Ways the repeated signing check can fail, written before the code:
//  1. A stale safe block ends the run, although the page only waits for a fresh one.
//  2. The check is repeated after another error, a lost reply or a success.
//  3. A repeat is sent to a host whose setup changed since the last one.
//  4. One stale reply lets two checks through, or lets another write repeat.
//  5. The extra checks hide another write from the final proof.
//  6. The wait for a fresh block ends too early, or never ends.
//  7. A page without the retry no longer works with its single check.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { bindOperatorBrowser, OperatorRefusal } from "../harness/wizard-operator-pair-browser.ts";
import {
  parseOperatorInput,
  runOperatorPairFlow,
  type OperatorEvent,
  type OperatorFlowOptions,
} from "../harness/wizard-operator-pair-flow.ts";
import {
  ADDRESSES,
  fakeWizard,
  host,
  KEYS,
  loopbackHost,
  NAME,
  ORIGIN,
  POSTS,
  RECORDS,
  REPLIES,
  SIGNING,
  SIGNING_CHECK,
  SPEECH,
  STORAGE,
  temporaryDirectory,
  WALLET,
  type Fake,
  type View,
} from "./fixtures/wizard-operator-host.ts";

const PRIVATE = { ...KEYS, communityName: "Fixture community", domain: "songs.example.test", signingOrigin: SIGNING };

// Each of these alone means that zero initial funding is not proven.
const FUNDED: [string, View][] = [
  ["controller", { policy: { chainId: 6343, controllerInitialWei: "1", publisherInitialWei: "0" } }],
  ["publisher", { policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "1" } }],
  ["both roles", { policy: { chainId: 6343, controllerInitialWei: "1000", publisherInitialWei: "1000" } }],
  ["missing controller amount", { policy: { chainId: 6343, publisherInitialWei: "0" } }],
  ["missing publisher amount", { policy: { chainId: 6343, controllerInitialWei: "0" } }],
  ["allowance", { fundingAvailable: true }],
  ["missing allowance field", { fundingAvailable: undefined }],
];

function input(directory: string) {
  return parseOperatorInput(JSON.stringify({ ...PRIVATE, handoffDirectory: directory }));
}

/** Record events and answer the DNS hold as the operator would. */
function operator(directory: string, atDns = () => {}) {
  const events: OperatorEvent[] = [];
  return {
    events,
    emit(event: OperatorEvent) {
      events.push(event);
      if (event.event !== "hold" || event.step !== "dns") return;
      atDns();
      writeFileSync(join(directory, "dns-ready.json"), JSON.stringify({ checkpoint: event.checkpoint }), { mode: 0o600 });
    },
  };
}

async function drive(t: TestContext, wizard: Fake, change: Partial<ReturnType<typeof input>> = {},
  flow: Partial<OperatorFlowOptions> = {}) {
  const directory = await temporaryDirectory(t);
  const { events, emit } = operator(directory, wizard.atDns);
  const reason = await runOperatorPairFlow({
    origin: ORIGIN, input: { ...input(directory), ...change }, emit,
    session: await bindOperatorBrowser(ORIGIN, wizard.context), secondPreflight: async () => {},
    stepTimeoutMs: 100, connectTimeoutMs: 100, handoffTimeoutMs: 1_000, pollIntervalMs: 1, ...flow,
  });
  assert.equal(wizard.connectClicks(), 0);
  assert.equal(events.some((e) => e.event === "ready"), reason === null);
  for (const secret of [...Object.values(PRIVATE), directory, "fixture-challenge"])
    assert(!JSON.stringify(events).includes(secret), "an event exposed private input");
  return { reason, events, directory };
}

const posted = (paths: readonly string[]) => paths.map((path) => "POST " + path);

test("a fresh setup with zero initial funding stops at Connect wallet and returns normal control", async (t) => {
  // A page without the retry sends one signing check, and it must still be enough.
  const wizard = fakeWizard({ retries: "never" });
  const { reason, events, directory } = await drive(t, wizard);
  assert.equal(reason, null);
  assert.deepEqual(events.at(-1), { event: "ready", step: "connect_wallet" });
  assert.deepEqual(events.filter((e) => e.event === "hold").map((e) => e.step), ["dns"]);
  assert.deepEqual(wizard.delivered, posted(POSTS));
  assert.equal(wizard.view.selection, null);

  // No record of the run holds a key or the pairing code.
  for (const file of await readdir(directory)) {
    const text = await readFile(join(directory, file), "utf8");
    for (const key of [...Object.values(KEYS), "a".repeat(64)]) assert(!text.includes(key), file);
  }

  // After handoff the owner's popup and preparation are no longer intercepted.
  wizard.fire("page", {});
  assert(await wizard.send("GET", SIGNING + "/operator-signing"));
  assert(await wizard.send("POST", "/api/web2/prepare"));
});

// Signing check ------------------------------------------------------------

test("a stale safe block is waited out with only the page's own signing check repeated", async (t) => {
  // Three waits of 60 ms are longer than an ordinary step may take here.
  const wizard = fakeWizard({ retryMs: 60, signing: (attempt) => attempt <= 3 ? REPLIES.stale : REPLIES.ready });
  const { reason } = await drive(t, wizard, {}, { connectTimeoutMs: 10_000 });
  assert.equal(reason, null);
  assert.deepEqual(wizard.delivered, posted([...POSTS, ...Array(3).fill(SIGNING_CHECK)]));
  assert(await wizard.send("POST", "/api/web2/prepare"), "the owner's own step must pass afterwards");
});

test("a safe block that never becomes fresh ends as a timeout without a handover", async (t) => {
  const wizard = fakeWizard({ signing: () => REPLIES.stale });
  const { reason, events } = await drive(t, wizard);
  assert.equal(reason, "step_timeout");
  assert.deepEqual(events.at(-1), { event: "blocked", step: "connect_wallet", reason: "step_timeout" });
  assert.deepEqual(wizard.delivered.slice(0, POSTS.length), posted(POSTS));
  assert(wizard.delivered.length > POSTS.length);
  assert(wizard.delivered.slice(POSTS.length).every((sent) => sent === "POST " + SIGNING_CHECK));
  assert.equal(await wizard.send("POST", "/api/web2/prepare"), false, "the guard must stay closed");
});

test("no other reply allows a second signing check", async (t) => {
  for (const [label, reply] of Object.entries(REPLIES)) {
    if (reply === REPLIES.stale || reply === REPLIES.ready) continue;
    const insistent = fakeWizard({ signing: () => reply, retries: "always" });
    assert.equal((await drive(t, insistent)).reason, "forbidden_request", label);
    assert.deepEqual(insistent.delivered, posted(POSTS), label);

    const stopped = fakeWizard({ signing: () => reply });
    assert.equal((await drive(t, stopped)).reason, "signing_unavailable", label);
    assert.deepEqual(stopped.delivered, posted(POSTS), label);
  }
  // A success ends the permission, also when it followed a stale block.
  for (const stale of [0, 2]) {
    const wizard = fakeWizard({ signing: (attempt) => attempt <= stale ? REPLIES.stale : REPLIES.ready });
    const { reason } = await drive(t, wizard, {}, { secondPreflight: async () => {
      assert.equal(await wizard.send("POST", SIGNING_CHECK), false);
    } });
    assert.equal(reason, "forbidden_request");
    assert.deepEqual(wizard.delivered, posted([...POSTS, ...Array(stale).fill(SIGNING_CHECK)]));
  }
});

test("the host is checked again before every repeated signing check", async (t) => {
  for (const [change, expected] of [
    [{ signingOrigin: "https://other.example" }, "identity_mismatch"],
    [{ serverPublisher: { address: "0x" + "3".repeat(40) } }, "identity_mismatch"],
    [{ revision: 9 }, "identity_mismatch"],
    [{ selection: { name: PRIVATE.communityName } }, "mode_mismatch"],
    [{ fundingAvailable: true }, "funding_required"],
  ] as const) {
    const wizard: Fake = fakeWizard({ signing: (attempt) => {
      // Asked for the second check, so the first one has already been answered.
      if (attempt === 2) Object.assign(wizard.view, change);
      return REPLIES.stale;
    } });
    assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
    assert.deepEqual(wizard.delivered, posted(POSTS), JSON.stringify(change));
  }
});

test("one stale reply never allows two signing checks at once or another write", async () => {
  const refused = (error: unknown) => error instanceof OperatorRefusal && error.reason === "forbidden_request";
  const twice = fakeWizard();
  const session = await bindOperatorBrowser(ORIGIN, twice.context);
  session.armSigningCheck(async () => {});
  assert(await twice.send("POST", SIGNING_CHECK, REPLIES.stale));
  const together = await Promise.all([1, 2].map(() => twice.send("POST", SIGNING_CHECK, REPLIES.stale)));
  assert(together.filter(Boolean).length <= 1);
  assert.throws(() => session.check(), refused);

  const other = fakeWizard();
  const strict = await bindOperatorBrowser(ORIGIN, other.context);
  strict.arm("/api/web2/storage-save");
  strict.armSigningCheck(async () => {});
  assert(await other.send("POST", "/api/web2/storage-save", REPLIES.stale));
  assert(await other.send("POST", SIGNING_CHECK, REPLIES.stale));
  assert.equal(await other.send("POST", "/api/web2/storage-save"), false);
  assert.throws(() => strict.check(), refused);

  // A check armed in the ordinary way, as after the restart, is still sent once.
  const single = fakeWizard();
  const plain = await bindOperatorBrowser(ORIGIN, single.context);
  plain.arm(SIGNING_CHECK);
  assert(await single.send("POST", SIGNING_CHECK, REPLIES.stale));
  assert.equal(await single.send("POST", SIGNING_CHECK), false);
});

test("repeated signing checks do not hide another write from the final proof", async (t) => {
  // The observer saw this write, but the guard was never asked about it.
  const unrouted = { method: () => "POST", url: () => ORIGIN + "/api/web2/prepare" };
  const wizard: Fake = fakeWizard({ signing: (attempt) => {
    if (attempt === 2) wizard.fire("request", unrouted);
    return attempt <= 2 ? REPLIES.stale : REPLIES.ready;
  } });
  assert.equal((await drive(t, wizard)).reason, "forbidden_request");
});

// Setup --------------------------------------------------------------------

test("the second preflight runs at the held wallet page and nothing is handed over before it passes", async (t) => {
  const wizard = fakeWizard();
  let calls = 0;
  const passed = await drive(t, wizard, {}, { secondPreflight: async () => {
    calls++;
    assert(wizard.connectReady(), "Connect wallet must already be enabled");
    assert.equal(wizard.view.speechCredential.state, "saved");
    assert.equal(wizard.delivered.length, POSTS.length);
  } });
  assert.equal(passed.reason, null);
  assert.equal(calls, 1);

  const refused = fakeWizard();
  assert.equal((await drive(t, refused, {}, { secondPreflight: async () => { throw Error("not green"); } })).reason, "runtime_error");
  assert.equal(await refused.send("POST", "/api/web2/prepare"), false, "the guard must stay closed");

  for (const [label, change] of FUNDED) {
    const changed = fakeWizard();
    const { reason } = await drive(t, changed, {}, { secondPreflight: async () => { Object.assign(changed.view, change); } });
    assert.equal(reason, "funding_required", label);
  }
  // The owner chose Connect wallet before being told the window is ready.
  const clicked = fakeWizard();
  const early = await drive(t, clicked, {}, { secondPreflight: async () => { await clicked.send("POST", "/api/web2/prepare"); } });
  assert.equal(early.reason, "forbidden_request");
  assert(!clicked.delivered.includes("POST /api/web2/prepare"));
});

test("initial funding for either role is refused before any setup action", async (t) => {
  for (const [label, change] of FUNDED) {
    const wizard = fakeWizard();
    Object.assign(wizard.view, change);
    const { reason, events } = await drive(t, wizard);
    assert.equal(reason, "funding_required", label);
    assert.deepEqual(events.at(-1), { event: "blocked", step: "pair", reason: "funding_required" }, label);
    assert.deepEqual(wizard.delivered, ["POST /pair"], label);
  }
});

test("initial funding that appears midway stops setup before the next write", async (t) => {
  for (const [label, change] of FUNDED) {
    for (const [screen, writes] of [[NAME, 1], [STORAGE, 2], [ADDRESSES, 3], [RECORDS, 4], [SPEECH, 5], [WALLET, 6]] as const) {
      const wizard = fakeWizard({ arrive: { [screen]: (w) => Object.assign(w.view, change) } });
      const { reason } = await drive(t, wizard);
      assert.equal(reason, "funding_required", `${label} at screen ${screen}`);
      assert.deepEqual(wizard.delivered, posted(POSTS.slice(0, writes)), `${label} at screen ${screen}`);
    }
  }
});

// The flow can continue a stopped setup. The launch command never uses this.

/** Stops a real run on arrival at one screen, and returns what it left behind. */
async function stoppedAt(t: TestContext, screen: number) {
  const left = host();
  const { reason, directory } = await drive(t, fakeWizard({ host: left, arrive: { [screen]: (w) => w.fire("page", {}) } }));
  assert.equal(reason, "unexpected_window");
  return { left, directory };
}

test("a run stopped after any saved step resumes from that step without repeating a later write", async (t) => {
  for (const [screen, remaining] of [
    [STORAGE, POSTS.slice(2)], [ADDRESSES, POSTS.slice(3)], [RECORDS, POSTS.slice(4)],
    [RECORDS + 1, POSTS.slice(5)], [SPEECH, POSTS.slice(5)],
    [WALLET, POSTS.slice(6)],
  ] as const) {
    const { left, directory } = await stoppedAt(t, screen);
    const wizard = fakeWizard({ host: left });
    const { reason } = await drive(t, wizard, {}, { resumeDirectory: directory });
    assert.equal(reason, null, `screen ${screen}`);
    assert.deepEqual(wizard.delivered, posted(["/pair", ...remaining]), `screen ${screen}`);
  }
});

test("a resumed run can itself be stopped and resumed", async (t) => {
  const { left, directory } = await stoppedAt(t, RECORDS);
  const second = await drive(t, fakeWizard({ host: left, arrive: { [SPEECH]: (w) => w.fire("page", {}) } }), {},
    { resumeDirectory: directory });
  assert.equal(second.reason, "unexpected_window");
  const third = fakeWizard({ host: left });
  assert.equal((await drive(t, third, {}, { resumeDirectory: second.directory })).reason, null);
  assert.deepEqual(third.delivered, posted(["/pair", ...POSTS.slice(5)]));
});

test("a resume after a failed domain check waits past the alert left on the page", async (t) => {
  const { left, directory } = await stoppedAt(t, RECORDS);
  left.view.dns.control = "mismatch";
  assert.equal((await drive(t, fakeWizard({ host: left, openingAlert: true }), {}, { resumeDirectory: directory })).reason, null);
});

test("a saved setup is refused without the stopped run's own matching record", async (t) => {
  const { left, directory } = await stoppedAt(t, RECORDS);
  const setup = () => ({ ...left, view: structuredClone(left.view) });
  const refused = async (wizard: Fake, expected: string, change = {}, flow: Partial<OperatorFlowOptions> = { resumeDirectory: directory }) => {
    const { reason } = await drive(t, wizard, change, flow);
    assert.equal(reason, expected);
    return wizard.delivered;
  };
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "identity_mismatch", {}, {}), ["POST /pair"]);
  // A different request or an unusable record is refused before the code is spent.
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "identity_mismatch", { communityName: "Other" }), []);
  const empty = await temporaryDirectory(t);
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "handoff_unverified", {}, { resumeDirectory: empty }), []);

  for (const [label, change] of [
    ["a key nobody sent through this tool", { speechCredential: { state: "saved" } }],
    ["another publisher", { serverPublisher: { address: "0x" + "3".repeat(40) } }],
    ["another policy", { policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0", registrarRevision: "10" } }],
    ["another name", { identity: { name: "Other" } }],
    ["community images", { identity: { name: PRIVATE.communityName, images: { avatar: "fixture" } } }],
  ] as const) {
    const changed = setup();
    Object.assign(changed.view, change);
    const wizard = fakeWizard({ host: changed });
    // setup() shares the original apply function, so nothing may be applied here.
    assert.deepEqual(await refused(wizard, "identity_mismatch"), ["POST /pair"], label);
  }
  const connected = setup();
  connected.view.selection = { name: PRIVATE.communityName };
  assert.deepEqual(await refused(fakeWizard({ host: connected }), "mode_mismatch"), ["POST /pair"]);
});

test("no forbidden request leaves the page and even a blocked attempt prevents handoff", async (t) => {
  for (const action of ["prepare", "resume-prepare", "authorize", "redeem", "reconcile", "topup",
    "registration-status", "installation-prepare", "install", "installation-reselect", "publishing-prepare",
    "publishing-attach", "activation-prepare", "activation-confirm", "telegram-connect", "dns-clear",
    "storage-check", "identity-save", "speech-save"]) {
    const path = "/api/web2/" + action;
    const wizard = fakeWizard({ arrive: { [WALLET]: (w) => w.send("POST", path) } });
    const { reason } = await drive(t, wizard);
    assert.equal(reason, "forbidden_request", action);
    assert.equal(wizard.delivered.filter((sent) => sent === "POST " + path).length, POSTS.includes(path) ? 1 : 0, action);
  }
  for (const [method, target] of [["GET", SIGNING + "/operator-signing"], ["PUT", "/api/web2/dns-check"],
    ["POST", "/api/deploy"], ["POST", "/api/web2/signing-preflight?again"], ["POST", "/pair"]] as const) {
    const wizard = fakeWizard({ arrive: { [STORAGE]: (w) => w.send(method, target) } });
    assert.equal((await drive(t, wizard)).reason, "forbidden_request", target);
    assert.equal(wizard.delivered.filter((sent) => sent === method + " " + target).length, target === "/pair" ? 1 : 0);
  }
  for (const [event, reason] of [["page", "unexpected_window"], ["websocket", "forbidden_request"]] as const) {
    const wizard = fakeWizard({ arrive: { [WALLET]: (w) => w.fire(event, {}) } });
    assert.equal((await drive(t, wizard)).reason, reason, event);
  }
});

test("a request seen by the observer but missed by the guard still prevents handoff", async (t) => {
  const unrouted = { method: () => "POST", url: () => ORIGIN + "/api/web2/prepare" };
  const wizard = fakeWizard({ arrive: { [WALLET]: (w) => w.fire("request", unrouted) } });
  assert.equal((await drive(t, wizard)).reason, "forbidden_request");
});

test("a stale setup or the wrong host is refused before any setup action", async (t) => {
  for (const [change, expected] of [
    [{ identity: { name: PRIVATE.communityName } }, "identity_mismatch"],
    [{ dns: { selection: { hostname: PRIVATE.domain, name: PRIVATE.communityName } } }, "identity_mismatch"],
    [{ mediaStorage: { state: "saved" } }, "identity_mismatch"],
    [{ speechCredential: { state: "saved" } }, "identity_mismatch"],
    [{ selection: { name: PRIVATE.communityName } }, "mode_mismatch"],
    [{ enrollment: { operations: [] } }, "mode_mismatch"], [{ phase: "prepared" }, "mode_mismatch"],
    [{ installationApproved: true }, "existing_approved_install"],
    [{ installationUnconfirmed: true }, "mode_mismatch"], [{ registrationRetryRequired: true }, "mode_mismatch"],
    [{ controllerAuthorized: true }, "mode_mismatch"], [{ fundingAuthorized: true }, "mode_mismatch"],
    [{ busy: true }, "mode_mismatch"], [{ serverPublisher: null }, "mode_mismatch"],
    [{ installationAvailable: false }, "mode_mismatch"],
    [{ policy: { chainId: 1, controllerInitialWei: "0", publisherInitialWei: "0" } }, "mode_mismatch"],
    [{ signingOrigin: null }, "identity_mismatch"], [{ signingOrigin: "https://other.example" }, "identity_mismatch"],
  ] as const) {
    const wizard = fakeWizard();
    Object.assign(wizard.view, change);
    assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
    assert.deepEqual(wizard.delivered, ["POST /pair"], JSON.stringify(change));
  }
});

test("a host that changes during setup receives no further key", async (t) => {
  for (const [change, expected] of [
    [{ signingOrigin: "https://other.example" }, "identity_mismatch"],
    [{ serverPublisher: { address: "0x" + "3".repeat(40) } }, "identity_mismatch"],
    [{ revision: 9 }, "identity_mismatch"], [{ identity: { name: "Other" } }, "identity_mismatch"],
    [{ notice: "other" }, "identity_mismatch"], [{ selection: { name: PRIVATE.communityName } }, "mode_mismatch"],
    [{ controllerAuthorized: true }, "mode_mismatch"], [{ installationAvailable: false }, "mode_mismatch"],
    [{ policy: { chainId: 6343, controllerInitialWei: "2000", publisherInitialWei: "1000" } }, "funding_required"],
    // Funding stays zero here, so only the host identity check can refuse it.
    [{ policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0", registrarRevision: "10" } }, "identity_mismatch"],
  ] as const) {
    for (const [screen, save] of [[STORAGE, "storage-save"], [SPEECH, "speech-save"]] as const) {
      const wizard = fakeWizard({ arrive: { [screen]: (w) => Object.assign(w.view, change) } });
      assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
      assert(!wizard.delivered.includes("POST /api/web2/" + save), JSON.stringify(change));
    }
  }
});

test("a failed state read stops setup before the next key", async (t) => {
  for (const [change, expected] of [
    [{ status: 401 }, "session_ended"], [{ status: 403 }, "session_ended"], [{ status: 500 }, "connection_lost"],
    [{ schema: "pirate.web2-wizard-view/2" }, "connection_lost"], [{ available: false }, "connection_lost"],
  ] as const) {
    // At the first screen this is also what a rejected pairing code looks like.
    for (const [screen, writes] of [[NAME, 1], [STORAGE, 2], [SPEECH, 5]] as const) {
      const wizard = fakeWizard({ arrive: { [screen]: (w) => Object.assign(w.state, change) } });
      assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
      assert.deepEqual(wizard.delivered, posted(POSTS.slice(0, writes)));
    }
  }
});

test("a declined check or a stopped page ends setup with its own reason", async (t) => {
  for (const [declines, expected] of [
    ["dns-check", "dns_not_verified"], ["storage-save", "storage_rejected"], ["speech-save", "speech_rejected"],
  ] as const) {
    const wizard = fakeWizard({ declines });
    assert.equal((await drive(t, wizard)).reason, expected);
    assert.equal(wizard.delivered.at(-1), "POST /api/web2/" + declines, "a declined write is never repeated");
  }
  for (const [heading, expected] of [
    ["Setup stopped", "setup_stopped"], ["Lost connection to your server", "connection_lost"],
    ["Setup session ended", "session_ended"], ["Setup can’t continue", "cant_continue"],
    ["This server isn’t ready", "cant_continue"],
  ] as const)
    assert.equal((await drive(t, fakeWizard({ headings: { [STORAGE]: heading } }))).reason, expected);
});

test("a domain challenge or server address that changes around the check is refused", async (t) => {
  const otherChallenge = (w: Fake) => { w.view.dns.challenge = { ...w.view.dns.challenge, value: "other-challenge" }; };
  const during = fakeWizard({ atDns: otherChallenge });
  assert.equal((await drive(t, during)).reason, "handoff_unverified");
  assert(!during.delivered.includes("POST /api/web2/dns-check"), "the check must not be sent");

  for (const change of [
    otherChallenge,
    (w: Fake) => Object.assign(w.view.dns, { serverIpv4: "203.0.113.11", routingAddresses: ["203.0.113.11"] }),
  ]) {
    const after = fakeWizard({ arrive: { [RECORDS + 1]: change } });
    assert.equal((await drive(t, after)).reason, "dns_not_verified");
    assert(!after.delivered.includes("POST /api/web2/speech-save"));
  }
});

test("a disabled Connect wallet button or an unusable handoff directory never becomes ready", async (t) => {
  assert.equal((await drive(t, fakeWizard({ connect: false }))).reason, "step_timeout");
  const wizard = fakeWizard();
  assert.equal((await drive(t, wizard, { handoffDirectory: "/missing-operator-pair" })).reason, "handoff_unverified");
  assert.deepEqual(wizard.delivered, [], "the one-use code must remain unspent");
});

// Opt in on a desktop with the Wizard app's Chromium. The host is simulated.
const headed = { skip: process.env.WIZARD_OPERATOR_PAIR_HEADED !== "1" && "set WIZARD_OPERATOR_PAIR_HEADED=1 on a desktop" };

test("real Chromium delivers the owner's own click and popup after handoff", headed, async (t) => {
  const { origin, posts } = await loopbackHost(t);
  const directory = await temporaryDirectory(t);
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const context = await chromium.launchPersistentContext(await temporaryDirectory(t), { headless: false, chromiumSandbox: true, serviceWorkers: "block" });
  t.after(() => context.close());
  const reason = await runOperatorPairFlow({ origin, input: input(directory), emit: operator(directory).emit,
    session: await bindOperatorBrowser(origin, context), secondPreflight: async () => {} });
  assert.equal(reason, null);
  assert.deepEqual(posts, POSTS);
  const page = context.pages()[0];
  const popup = page.waitForEvent("popup");
  const prepared = page.waitForResponse(origin + "/api/web2/prepare");
  await page.getByRole("button", { name: "Connect wallet", exact: true }).click();
  await Promise.all([popup, prepared]);
  assert.deepEqual(posts, [...POSTS, "/api/web2/prepare"]);
});
