import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { bindOperatorBrowser, type OperatorContext } from "../harness/wizard-operator-pair-browser.ts";
import {
  parseOperatorInput,
  runOperatorPairFlow,
  type OperatorEvent,
  type OperatorFlowOptions,
} from "../harness/wizard-operator-pair-flow.ts";
import { operatorOutput, runOperatorPair } from "../harness/wizard-operator-pair.ts";

const ENTRY = fileURLToPath(new URL("../harness/wizard-operator-pair.ts", import.meta.url));
const ORIGIN = "http://127.0.0.1:8000";
const SIGNING = "https://sign.example";
// Public test values. None is a credential for any service.
const PRIVATE = {
  pairingCode: "fixture-pairing-code",
  communityName: "Fixture community",
  domain: "songs.example.test",
  signingOrigin: SIGNING,
  filebaseKey: "fixture-storage-key",
  elevenLabsKey: "fixture-speech-key",
};
const POSTS = [
  "/pair",
  "/api/web2/identity-save",
  "/api/web2/dns-select",
  "/api/web2/dns-check",
  "/api/web2/storage-save",
  "/api/web2/speech-save",
  "/api/web2/signing-preflight",
];
const SCREENS = [
  { heading: "Name your community", label: "Community name", button: "Continue", action: "identity-save" },
  { heading: "Domains", button: "Add Web2 domain" },
  { heading: "Add a domain", label: "Domain", button: "Continue", action: "dns-select" },
  { heading: "Connect your domain", button: "Check", action: "dns-check" },
  { heading: "Domains", button: "Continue" },
  { heading: "Connect storage", label: "Filebase key", button: "Save", action: "storage-save" },
  { heading: "Connect speech", label: "ElevenLabs key", button: "Save", action: "speech-save" },
  { heading: "Connect your wallet", button: "Connect wallet" },
];
const NAME = 0;
const RECORDS = 3;
const STORAGE = 5;
const SPEECH = 6;
const WALLET = 7;

type View = Record<string, any>;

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

// Host state only. Setup effects are simulated, with no provider or wallet.
function host() {
  const view: View = {
    schema: "pirate.web2-wizard-view/1", revision: 4, phase: "empty", busy: false,
    signingOrigin: SIGNING, selection: null, communityAddress: null, observation: null, publishing: null,
    installPlan: null, enrollment: null, installationApproved: false, installationUnconfirmed: false,
    registrationRetryRequired: false, installationAvailable: true, controllerAuthorized: false,
    fundingAvailable: false, fundingAuthorized: false, activation: null, notice: "fixture",
    serverPublisher: { address: "0x" + "2".repeat(40) },
    policy: { chainId: 6343, controllerInitialWei: "0", publisherInitialWei: "0" },
    dns: { selection: null, control: "pending", challenge: null, serverIpv4: "203.0.113.10" },
    mediaStorage: { state: "missing" }, speechCredential: { state: "missing" },
  };
  function apply(action: string, value: string) {
    if (action === "identity-save") {
      view.identity = { name: value };
      view.revision++;
    }
    if (action === "dns-select")
      view.dns = { ...view.dns, selection: { hostname: value, name: view.identity.name },
        challenge: { txtName: "_pirate-challenge." + value, value: "fixture-challenge", expiresAt: Date.now() + 600_000 } };
    if (action === "dns-check")
      view.dns = { ...view.dns, control: "verified", verifiedHostname: view.dns.selection.hostname,
        routing: "answers", routingAddresses: ["203.0.113.10"] };
    if (action === "storage-save") view.mediaStorage = { state: "saved" };
    if (action === "speech-save") view.speechCredential = { state: "saved" };
  }
  return { view, apply };
}
type Host = ReturnType<typeof host>;

/** Where the real page opens after pairing, from activeScreen in web2-wizard.tsx. */
function openingScreen(view: View) {
  if (!view.dns.selection) return NAME;
  if (view.dns.control !== "verified") return RECORDS;
  if (view.mediaStorage.state !== "saved") return STORAGE;
  return view.speechCredential.state !== "saved" ? SPEECH : WALLET;
}

async function handoffDirectory(t: TestContext) {
  const directory = realpathSync(await mkdtemp(join(tmpdir(), "operator-pair-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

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

interface Fake {
  view: View;
  delivered: string[];
  context: OperatorContext;
  /** The reply to a state read. */
  state: { status: number; schema: string; available: boolean };
  atDns(): void;
  send(method: string, target: string): Promise<boolean>;
  fire(event: string, value?: unknown): void;
  connectClicks(): number;
  connectReady(): boolean;
}
interface FakeOptions {
  /** A host left by an earlier run. Omit for an untouched one. */
  host?: Host;
  arrive?: Record<number, (w: Fake) => unknown>;
  connect?: boolean;
  /** An alert that is already on the page when it opens. */
  openingAlert?: boolean;
  /** The service receives this action and declines it, so the page stays with an alert. */
  declines?: string;
  /** A heading shown in place of the usual one on a screen. */
  headings?: Record<number, string>;
  atDns?: (w: Fake) => void;
}

/** A page transport where a request reaches the host only if its route continues. */
function fakeWizard(options: FakeOptions = {}): Fake {
  const { view, apply } = options.host ?? host();
  const listeners = new Map<string, Set<(value: any) => void>>();
  const delivered: string[] = [];
  const state = { status: 200, schema: "pirate.web2-wizard-view/1", available: true };
  let guard: ((route: any) => Promise<void>) | undefined;
  let index = -1;
  let opened = -1;
  let typed = "";
  let connect = false;
  let connectClicks = 0;
  let alert = false;

  const on = (event: string, fn: (value: any) => void) => {
    const current = listeners.get(event) ?? new Set<(value: any) => void>();
    listeners.set(event, current.add(fn));
  };
  const off = (event: string, fn: (value: any) => void) => listeners.get(event)?.delete(fn);
  const fire = (event: string, value?: unknown) => listeners.get(event)?.forEach((fn) => fn(value));

  async function send(method: string, target: string) {
    const url = new URL(target, ORIGIN).href;
    const request = { method: () => method, url: () => url };
    fire("request", request);
    let sent = !guard;
    await guard?.({ request: () => request, continue: async () => { sent = true; }, abort: async () => {} });
    if (sent) delivered.push(method + " " + target);
    return sent;
  }
  async function click(name: string) {
    if (index < 0) {
      assert.equal(name, "Connect");
      if (!(await send("POST", "/pair"))) return;
      index = opened = openingScreen(view);
    } else {
      const { button, action } = SCREENS[index]!;
      assert.equal(name, button);
      if (index === WALLET) {
        connectClicks++;
        return;
      }
      if (action) {
        if (!(await send("POST", "/api/web2/" + action))) return;
        if (options.declines === action) {
          alert = true;
          return;
        }
        apply(action, typed);
      }
      index++;
    }
    await options.arrive?.[index]?.(wizard);
    if (index === WALLET) connect = (await send("POST", "/api/web2/signing-preflight")) && options.connect !== false;
  }
  const page = {
    on, off, url: () => ORIGIN + "/", isClosed: () => false, goto: async () => {}, bringToFront: async () => {},
    waitForLoadState: async () => {},
    locator: (selector: string) => ({
      count: async () => selector.startsWith("form") ? Number(index < 0)
        : Number(alert || (Boolean(options.openingAlert) && index >= 0 && index === opened)),
      first: () => ({ fill: async (value: string) => { typed = value; } }),
    }),
    getByLabel: (label: string) => ({ first: () => ({ fill: async (value: string) => {
      assert.equal(label, SCREENS[index]!.label);
      typed = value;
    } }) }),
    getByRole: (role: string, query: { name?: string }) => ({
      first: () => ({ textContent: async () => options.headings?.[index] ?? SCREENS[index]?.heading ?? null }),
      count: async () => (role === "button" && query.name === "Connect wallet" && index !== WALLET ? 0 : 1),
      isVisible: async () => index === WALLET,
      isEnabled: async () => connect,
      click: () => click(query.name!),
    }),
  };
  const context = {
    on, off, pages: () => [page], newPage: async () => page, close: async () => {},
    route: async (_url: string, fn: (route: any) => Promise<void>) => { guard = fn; },
    unroute: async (_url: string, fn: unknown) => { if (guard === fn) guard = undefined; },
    request: { get: async () => ({
      ok: () => state.status === 200, status: () => state.status, headers: () => ({}), dispose: async () => {},
      json: async () => ({ available: state.available, csrf: "a".repeat(64),
        view: { ...structuredClone(view), schema: state.schema } }),
    }) },
  };
  const wizard: Fake = { view, delivered, state, send, fire, context: context as unknown as OperatorContext,
    atDns: () => options.atDns?.(wizard), connectClicks: () => connectClicks, connectReady: () => connect };
  return wizard;
}

async function drive(t: TestContext, wizard: Fake, change: Partial<ReturnType<typeof input>> = {},
  flow: Partial<OperatorFlowOptions> = {}) {
  const directory = await handoffDirectory(t);
  const { events, emit } = operator(directory, wizard.atDns);
  const reason = await runOperatorPairFlow({
    origin: ORIGIN, input: { ...input(directory), ...change }, emit,
    session: await bindOperatorBrowser(ORIGIN, wizard.context), secondPreflight: async () => {},
    stepTimeoutMs: 100, handoffTimeoutMs: 1_000, pollIntervalMs: 1, ...flow,
  });
  assert.equal(wizard.connectClicks(), 0);
  assert.equal(events.some((e) => e.event === "ready"), reason === null);
  for (const secret of [...Object.values(PRIVATE), directory, "fixture-challenge"])
    assert(!JSON.stringify(events).includes(secret), "an event exposed private input");
  return { reason, events, directory };
}

test("a fresh setup with zero initial funding stops at Connect wallet and returns normal control", async (t) => {
  const wizard = fakeWizard();
  const { reason, events, directory } = await drive(t, wizard);
  assert.equal(reason, null);
  assert.deepEqual(events.at(-1), { event: "ready", step: "connect_wallet" });
  assert.deepEqual(events.filter((e) => e.event === "hold").map((e) => e.step), ["dns"]);
  assert.deepEqual(wizard.delivered, POSTS.map((path) => "POST " + path));
  assert.equal(wizard.view.selection, null);

  // No record of the run holds a key or the pairing code.
  for (const file of await readdir(directory)) {
    const text = await readFile(join(directory, file), "utf8");
    for (const key of [PRIVATE.pairingCode, PRIVATE.filebaseKey, PRIVATE.elevenLabsKey, "a".repeat(64)])
      assert(!text.includes(key), file);
  }

  // After handoff the owner's popup and preparation are no longer intercepted.
  wizard.fire("page", {});
  assert(await wizard.send("GET", SIGNING + "/operator-signing"));
  assert(await wizard.send("POST", "/api/web2/prepare"));
});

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
    for (const [screen, writes] of [[NAME, 1], [1, 2], [RECORDS, 3], [STORAGE, 4], [SPEECH, 5], [WALLET, 6]] as const) {
      const wizard = fakeWizard({ arrive: { [screen]: (w) => Object.assign(w.view, change) } });
      const { reason } = await drive(t, wizard);
      assert.equal(reason, "funding_required", `${label} at screen ${screen}`);
      assert.deepEqual(wizard.delivered, POSTS.slice(0, writes).map((path) => "POST " + path), `${label} at screen ${screen}`);
    }
  }
});

/** Stops a real run on arrival at one screen, and returns what it left behind. */
async function stoppedAt(t: TestContext, screen: number) {
  const left = host();
  const { reason, directory } = await drive(t, fakeWizard({ host: left, arrive: { [screen]: (w) => w.fire("page", {}) } }));
  assert.equal(reason, "unexpected_window");
  return { left, directory };
}

test("a run stopped after any saved step resumes from that step without repeating a later write", async (t) => {
  for (const [screen, remaining] of [
    [1, POSTS.slice(1)], // Only the name was saved. The page offers no way on except saving it again.
    [RECORDS, POSTS.slice(3)], [4, POSTS.slice(4)], [STORAGE, POSTS.slice(4)], [SPEECH, POSTS.slice(5)],
    [WALLET, POSTS.slice(6)],
  ] as const) {
    const { left, directory } = await stoppedAt(t, screen);
    const wizard = fakeWizard({ host: left });
    const { reason } = await drive(t, wizard, {}, { resumeDirectory: directory });
    assert.equal(reason, null, `screen ${screen}`);
    assert.deepEqual(wizard.delivered, ["/pair", ...remaining].map((path) => "POST " + path), `screen ${screen}`);
  }
});

test("a resumed run can itself be stopped and resumed", async (t) => {
  const { left, directory } = await stoppedAt(t, RECORDS);
  const second = await drive(t, fakeWizard({ host: left, arrive: { [SPEECH]: (w) => w.fire("page", {}) } }), {},
    { resumeDirectory: directory });
  assert.equal(second.reason, "unexpected_window");
  const third = fakeWizard({ host: left });
  assert.equal((await drive(t, third, {}, { resumeDirectory: second.directory })).reason, null);
  assert.deepEqual(third.delivered, ["/pair", ...POSTS.slice(5)].map((path) => "POST " + path));
});

test("a resume after a failed domain check waits past the alert left on the page", async (t) => {
  const { left, directory } = await stoppedAt(t, RECORDS);
  left.view.dns.control = "mismatch";
  assert.equal((await drive(t, fakeWizard({ host: left, openingAlert: true }), {}, { resumeDirectory: directory })).reason, null);
});

test("a saved setup is refused without the stopped run's own matching record", async (t) => {
  const { left, directory } = await stoppedAt(t, STORAGE);
  const setup = () => ({ ...left, view: structuredClone(left.view) });
  const refused = async (wizard: Fake, expected: string, change = {}, flow: Partial<OperatorFlowOptions> = { resumeDirectory: directory }) => {
    const { reason } = await drive(t, wizard, change, flow);
    assert.equal(reason, expected);
    return wizard.delivered;
  };
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "identity_mismatch", {}, {}), ["POST /pair"]);
  // A different request or an unusable record is refused before the code is spent.
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "identity_mismatch", { communityName: "Other" }), []);
  const empty = await handoffDirectory(t);
  assert.deepEqual(await refused(fakeWizard({ host: setup() }), "handoff_unverified", {}, { resumeDirectory: empty }), []);

  for (const [label, change] of [
    ["a key nobody sent through this tool", { mediaStorage: { state: "saved" } }],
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
    const wizard = fakeWizard({ arrive: { [STORAGE]: (w) => Object.assign(w.view, change) } });
    assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
    assert(!wizard.delivered.includes("POST /api/web2/storage-save"), JSON.stringify(change));
  }
});

test("a failed state read stops setup before the next key", async (t) => {
  for (const [change, expected] of [
    [{ status: 401 }, "session_ended"], [{ status: 403 }, "session_ended"], [{ status: 500 }, "connection_lost"],
    [{ schema: "pirate.web2-wizard-view/2" }, "connection_lost"], [{ available: false }, "connection_lost"],
  ] as const) {
    // At the first screen this is also what a rejected pairing code looks like.
    for (const [screen, writes] of [[NAME, 1], [STORAGE, 4]] as const) {
      const wizard = fakeWizard({ arrive: { [screen]: (w) => Object.assign(w.state, change) } });
      assert.equal((await drive(t, wizard)).reason, expected, JSON.stringify(change));
      assert.deepEqual(wizard.delivered, POSTS.slice(0, writes).map((path) => "POST " + path));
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
    const after = fakeWizard({ arrive: { 4: change } });
    assert.equal((await drive(t, after)).reason, "dns_not_verified");
    assert(!after.delivered.includes("POST /api/web2/storage-save"));
  }
});

test("a disabled Connect wallet button or an unusable handoff directory never becomes ready", async (t) => {
  assert.equal((await drive(t, fakeWizard({ connect: false }))).reason, "step_timeout");
  const wizard = fakeWizard();
  assert.equal((await drive(t, wizard, { handoffDirectory: "/missing-operator-pair" })).reason, "handoff_unverified");
  assert.deepEqual(wizard.delivered, [], "the one-use code must remain unspent");
});

// The whole command --------------------------------------------------------

// The sitting accepts only the domain that the approved drive is pinned to.
const sittingInput = (directory: string) => ({
  setup: { ...PRIVATE, domain: "rehearsal-v1.hnsnode.dev", handoffDirectory: directory },
  files: { mix: "/fixture/mix.mp3", vocals: "/fixture/vocals.mp3", instrumental: "/fixture/instrumental.mp3" },
  preflightBundle: "/fixture/preflight-bundle.json",
  tester: "on_hold" as const,
});
function writeBundle(directory: string, origin: string) {
  const bundle = join(directory, "bundle.json");
  writeFileSync(bundle, JSON.stringify({ wizard: { origin } }), { mode: 0o600 });
  return bundle;
}

const EVALUATED = "2026-12-16T12:00:00.000Z";
/** A green report that makes the one Wizard read the stock evaluator makes. */
const greenReport = async (bundle: any, options: any) => {
  await options.fetch(bundle.wizard.origin + "/api/web2/state");
  return {
    ok: true, exitCode: 0 as const, evaluatedAtIso: EVALUATED, refusals: [], waiting: [],
    rows: ["lifetimes", "signing_helper", "enrollment", "rpc", "dns"].map((section) => ({ section, check: "fixture" }))
      .concat([{ section: "wizard_providers", check: "storage_provider" }, { section: "wizard_providers", check: "speech_provider" }])
      .map((row) => ({ ...row, status: "PASS" as const, detail: "" })),
  };
};

/** Answers the DNS hold and the preflight question, and calls back at every other one. */
function attended(directory: string, atHold: (step: string, answer: (value: object) => void) => void) {
  const { events, emit } = operator(directory);
  return {
    events,
    emit(event: OperatorEvent) {
      emit(event);
      if (event.event !== "hold" || event.step === "dns") return;
      const answer = (value: object) => writeFileSync(join(directory, event.request + "-ready.json"),
        JSON.stringify({ checkpoint: event.checkpoint, answer: value }), { mode: 0o600 });
      if (event.step === "preflight") answer({ firstRecorded: true, secondRecorded: true, evaluatedAtIso: EVALUATED });
      else atHold(event.step, answer);
    },
  };
}

test("after ready only a complete hard stop removes the profile, and a lost window keeps it", async (t) => {
  const open = { ending: "hard_stop", ownerAgreed: true, songSettled: true, verdictSettled: true, signedOut: false };
  for (const [ends, code, last] of [
    [true, 0, { event: "closed", step: "finish" }],
    [false, 4, { event: "kept", step: "sitting", reason: "window_closed" }],
  ] as const) {
    const directory = await handoffDirectory(t);
    const profile = join(directory, "browser-profile");
    await mkdir(profile);
    const wizard = fakeWizard();
    let holds = 0;
    const { events, emit } = attended(directory, (step, answer) => {
      assert.equal(step, "connected", "the owner declines before choosing anything");
      assert(existsSync(profile), "the profile must exist while the sitting is open");
      // The first answer leaves out the enrollment service, so the window must stay.
      if (++holds === 1) answer(open);
      else if (ends) answer({ ...open, enrollmentDisarmed: true });
      else wizard.fire("close");
    });
    assert.equal(await runOperatorPair({
      origin: ORIGIN, disposed: new Promise(() => {}), emit, makeProfile: async () => profile,
      launch: (async () => wizard.context) as any, evaluate: greenReport as any,
      input: { ...sittingInput(directory), setup: input(directory), preflightBundle: writeBundle(directory, ORIGIN) },
    }), code);
    assert.equal(holds, 2);
    assert.deepEqual(events.filter((e) => e.event === "recheck"), [{ event: "recheck", step: "connected", reason: "answer_refused" }]);
    assert.deepEqual(events.at(-1), last);
    assert.equal(existsSync(profile), !ends);
    assert.equal(wizard.connectClicks(), 0);
    assert.deepEqual(wizard.delivered, POSTS.map((path) => "POST " + path), "nothing may be sent for the owner");
  }
});

function runCli(args: string[], stdin: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env: { ...process.env, ...env } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", fail);
    child.once("close", (code) => done({ code, output }));
    child.stdin.end(stdin);
  });
}

test("the command accepts only a loopback origin and exact private input, and repeats neither", async () => {
  const valid = sittingInput("/private-handoff");
  const setup = (change: object) => ({ ...valid, setup: { ...valid.setup, ...change } });
  const origin = ["--origin", ORIGIN];
  for (const [args, value, reason] of [
    [["--origin", "http://localhost:8000"], valid, "invalid_origin"],
    [["--origin", "https://127.0.0.1:8000"], valid, "invalid_origin"],
    [["--origin", ORIGIN + "/?code=" + PRIVATE.pairingCode], valid, "invalid_origin"],
    [[], valid, "invalid_arguments"],
    [[...origin, "--pairing-code", PRIVATE.pairingCode], valid, "invalid_arguments"],
    [origin, setup({ mode: "returning" }), "invalid_stdin"],
    [origin, setup({ command: "true" }), "invalid_stdin"],
    [origin, setup({ filebaseKey: undefined }), "invalid_stdin"],
    [origin, setup({ domain: "name.eth" }), "invalid_stdin"],
    [origin, setup({ domain: "songs.example.test" }), "invalid_stdin"],
    [origin, setup({ signingOrigin: "http://sign.example" }), "invalid_stdin"],
    [origin, setup({ signingOrigin: SIGNING + "/path" }), "invalid_stdin"],
    [origin, { ...valid, cookie: "fixture" }, "invalid_stdin"],
    [origin, { ...valid, files: { mix: "/fixture/mix.mp3" } }, "invalid_stdin"],
    [origin, { ...valid, preflightBundle: "relative.json" }, "invalid_stdin"],
    [origin, { ...valid, resumeDirectory: "/private-handoff" }, "invalid_stdin"],
    // This release has no learner review.
    [origin, { ...valid, tester: "ready" }, "invalid_stdin"],
    [origin, { ...valid, tester: undefined }, "invalid_stdin"],
    [origin, valid, "invalid_tmpdir"],
  ] as const) {
    const { code, output } = await runCli([...args], JSON.stringify(value), { TMPDIR: "/tmp" });
    assert.equal(code, 2, reason);
    assert.deepEqual(JSON.parse(output), {
      schema: "pirate.wizard-operator-pair-event/4", event: "blocked", step: "startup", reason,
    });
  }
});

test("a lost reader requests disposal once and receives no further event", async () => {
  for (const synchronous of [false, true]) {
    let writes = 0;
    const output = operatorOutput(new Writable({
      write(_chunk, _encoding, done) {
        writes++;
        const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
        if (synchronous) throw error;
        done(error);
      },
    }));
    assert.equal(output.isLost(), false);
    output.print({ event: "progress", step: "pair" });
    await output.closed;
    assert.equal(output.isLost(), true);
    output.print({ event: "blocked", step: "startup", reason: "disposed" });
    assert.equal(writes, 1);
  }
});

test("a cleanup failure cannot add a second terminal event", () => {
  for (const last of [
    { event: "closed", step: "finish" },
    { event: "kept", step: "sitting", reason: "window_closed" },
    { event: "blocked", step: "domain_records", reason: "dns_not_verified" },
  ] as const) {
    const lines: string[] = [];
    const output = operatorOutput(new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }));
    output.print({ event: "ready", step: "connect_wallet" });
    output.print(last);
    output.print({ event: "blocked", step: "startup", reason: "runtime_error" });
    assert.deepEqual(lines.map((line) => JSON.parse(line).event), ["ready", last.event]);
    assert.equal(output.isLost(), false);
  }
});

// Headed -------------------------------------------------------------------

/** A loopback host serving the same screens to a real page. */
async function loopbackHost(t: TestContext) {
  const { view, apply } = host();
  const posts: string[] = [];
  const script = `
    const screens = ${JSON.stringify(SCREENS)}; let index = 0;
    const post = (action, value = "") => fetch("/api/web2/" + action, { method: "POST", body: value });
    async function render() {
      const s = screens[index];
      document.body.innerHTML = "<h1></h1>" + (s.label ? "<label><span></span><input></label>" : "") + "<button></button>";
      document.querySelector("h1").textContent = s.heading;
      if (s.label) document.querySelector("span").textContent = s.label;
      const button = document.querySelector("button");
      button.textContent = s.button;
      if (index === ${WALLET}) { button.disabled = true; await post("signing-preflight"); button.disabled = false; }
      button.onclick = async () => {
        if (index === ${WALLET}) { window.open("about:blank"); return post("prepare"); }
        if (s.action) await post(s.action, document.querySelector("input")?.value);
        index++; render();
      };
    }
    render();`;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const paired = req.headers.cookie?.includes("paired=1");
    if (req.method === "POST") {
      posts.push(req.url!);
      if (req.url === "/pair") {
        res.writeHead(303, { location: "/", "set-cookie": "paired=1; HttpOnly; SameSite=Strict; Path=/" }).end();
        return;
      }
      apply(req.url!.slice("/api/web2/".length), body);
      res.end("{}");
    } else if (req.url === "/api/web2/state") {
      res.writeHead(paired ? 200 : 401, { "content-type": "application/json" })
        .end(JSON.stringify({ available: true, csrf: "a".repeat(64), view }));
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(paired
        ? `<!doctype html><body></body><script>${script}</script>`
        : `<!doctype html><form method="post" action="/pair"><input name="code"><button>Connect</button></form>`);
    }
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { origin: "http://127.0.0.1:" + (server.address() as AddressInfo).port, posts };
}

// Opt in on a desktop with the external TMPDIR and the Wizard app's Chromium.
// The host is simulated. This does not qualify the real Wizard or a wallet.
const headed = { skip: process.env.WIZARD_OPERATOR_PAIR_HEADED !== "1" && "set WIZARD_OPERATOR_PAIR_HEADED=1 on a desktop" };

const profiles = async () =>
  (await readdir(process.env.TMPDIR!)).filter((n) => n.startsWith("pirate-wizard-operator-pair-")).sort();

/** The arguments of each running process that names this profile. */
async function browserArguments(profile: string) {
  const pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const commands = await Promise.all(pids.map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  return commands.filter((command) => command.includes(profile)).map((command) => command.split(/[\0 ]/));
}

test("real Chromium stays open after ready, has no debugging port and keeps its profile when lost", headed, async (t) => {
  const { origin, posts } = await loopbackHost(t);
  const directory = await handoffDirectory(t);
  const { events, emit } = attended(directory, () => {});
  const profile = await mkdtemp(join(process.env.TMPDIR!, "pirate-wizard-operator-pair-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let dispose!: () => void;
  const disposed = new Promise<void>((resolve) => { dispose = resolve; });
  let settled = false;
  const run = runOperatorPair({
    origin, disposed, emit, makeProfile: async () => profile, evaluate: greenReport as any,
    input: { ...sittingInput(directory), setup: input(directory), preflightBundle: writeBundle(directory, origin) },
  }).finally(() => { settled = true; });
  while (!settled && !events.some((e) => e.event === "ready")) await delay(50);
  await delay(2_000);
  const open = !settled;
  const commands = await browserArguments(profile);
  dispose();
  assert.equal(await run, 4, JSON.stringify(events));
  assert(open, "the window must remain open after ready");
  assert(commands.length > 0, "the browser process must be observed");
  assert(commands.every((args) => !args.includes("--no-sandbox")), "the browser must keep its sandbox");
  assert(commands.flat().every((arg) => !arg.startsWith("--remote-debugging-port")), "no debugging port may be open");
  assert((await readdir(profile)).length > 0, "the profile must be kept");
  assert.deepEqual(posts, POSTS);
  t.diagnostic(JSON.stringify({ posts, events: events.map((e) => e.event) }));
});

test("the command closes real Chromium and removes its profile when its reader goes away before ready", headed, async (t) => {
  const { origin, posts } = await loopbackHost(t);
  const directory = await handoffDirectory(t);
  const before = await profiles();
  const child = spawn(process.execPath, [ENTRY, "--origin", origin]);
  t.after(() => child.kill("SIGTERM"));
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  child.stdin.on("error", () => {});
  // The first event proves the run started. A later event then meets a closed pipe.
  child.stdout.once("data", () => child.stdout.destroy());
  const exited = new Promise<number | null>((done, fail) => {
    child.once("error", fail);
    child.once("exit", done);
  });
  child.stdin.end(JSON.stringify({ ...sittingInput(directory), preflightBundle: writeBundle(directory, origin) }));
  assert.equal(await exited, 3);
  assert.equal(errors, "");
  assert.deepEqual(await profiles(), before);
  assert(!posts.includes("/api/web2/dns-check"), "the DNS hold was never answered");
});

test("real Chromium delivers the owner's own click and popup after handoff", headed, async (t) => {
  const { origin, posts } = await loopbackHost(t);
  const directory = await handoffDirectory(t);
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const context = await chromium.launchPersistentContext(await handoffDirectory(t), { headless: false, chromiumSandbox: true, serviceWorkers: "block" });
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
