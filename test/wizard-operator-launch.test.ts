// The launch plan, the command and one whole joined run, on synthetic values.
//
// Ways this can fail, written before the code:
//  1. A plan other than the reviewed one is used, or its host policy was not
//     signed by the host issuer, has expired or names two installations.
//  2. The signed address is not one exact HTTPS origin, and something looser is
//     accepted in its place.
//  3. The private input supplies its own name, domain or signing origin, or asks
//     to resume an earlier setup.
//  4. The preflight bundle is not the reviewed file, or changes after the check.
//  5. The reviewed bundle describes another site, signing helper or Wizard, so a
//     green report says nothing about this launch.
//  6. A wrong song file is found only after all four approvals.
//  7. The DNS hold ends while the operator still waits for the record.
//  8. A host with another publisher receives the name or a key.
//  9. A setup that was already started is accepted as fresh.
// 10. A lost window after ready removes the profile, or a stop before it does not.
// 11. The parts pass alone but not together: pairing, a stale safe block,
//     preflight, the second pairing after a restart, the site tab and the drive.
// 12. The drive posts another file, posts twice, or clicks Enable Dance, a review
//     or a verdict.
// 13. Chromium offers to save a provider key, or runs without its sandbox.
//
// In the default tests the Wizard, the site and the drive are simulated. The plan
// check, signature, setup flow, guards, preflight rules, questions, records and
// both pairings are the real ones.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readLaunchPlan } from "../harness/wizard-operator-launch-plan.ts";
import { operatorOutput, parseLaunchInput, runOperatorLaunch, type OperatorLaunchOptions } from "../harness/wizard-operator-launch.ts";
import { OperatorRefusal } from "../harness/wizard-operator-pair-browser.ts";
import { signer } from "./fixtures/origin-signer.ts";
import {
  fakeWizard,
  greenReport,
  KEYS,
  loopbackHost,
  ORIGIN,
  POSTS,
  PUBLISHER,
  REPLIES,
  SIGNING,
  SIGNING_CHECK,
  STORAGE,
  temporaryDirectory,
  type Fake,
} from "./fixtures/wizard-operator-host.ts";
import {
  audioFiles,
  AUDIO,
  bundleFor,
  CODE,
  filesIn,
  HARD_STOP,
  HOST,
  issuer,
  NAME,
  operatorScript,
  planBody,
  PLANNED,
  policyBody,
  POSTED,
  privateText,
  savedPlan,
  SETUP,
  sha256,
  SIGNED_IN,
  simulatedDrive,
  sit,
  SITE,
  SITE_READY,
  SONG,
  START,
  toSignedIn,
  verified,
  withAnswerTool,
  worldOf,
  type Row,
  type Step,
} from "./fixtures/wizard-operator-launch.ts";

const ENTRY = fileURLToPath(new URL("../harness/wizard-operator-launch.ts", import.meta.url));
const refuses = (work: Promise<unknown>, reason: string, label?: string) =>
  assert.rejects(work, (error) => error instanceof OperatorRefusal && error.reason === reason, label);

// Plan ---------------------------------------------------------------------

test("the plan gives the sitting its address and identities from the signed host policy", async (t) => {
  const plan = await verified(t);
  assert.equal(plan.origin, SITE);
  assert.equal(plan.domain, "launch.example.test");
  // The stock registration plan derives the same community from the same key.
  assert.equal(plan.communityId, PLANNED.plan.profile.communityId);
  assert.equal(plan.publisher, PUBLISHER);
  assert.equal(plan.installationId, HOST);
});

test("a plan is refused unless it is the reviewed file with a live policy from the host issuer", async (t) => {
  const { path, approval } = await savedPlan(t);
  await refuses(readLaunchPlan(path, "0".repeat(64)), "identity_mismatch");
  const respaced = JSON.stringify(planBody(), null, 1);
  await refuses(readLaunchPlan(await privateText(await temporaryDirectory(t), "plan.json", respaced), approval), "identity_mismatch");

  const other = signer("synthetic-host-issuer");
  const signed = issuer.sign(policyBody());
  for (const [label, body] of Object.entries({
    "another issuer with the same key name": planBody({ hostPolicy: other.sign(policyBody()) }),
    "a body changed after signing": planBody({ hostPolicy: { ...signed, body: policyBody({ origin: "https://other.example.test" }) } }),
    "an expired policy": planBody({}, { expiresAt: Date.now() - 1 }),
    "a policy from the future": planBody({}, { issuedAt: Date.now() + 3_600_000 }),
    "another record type": planBody({}, { schema: "pirate.other/1" }),
    "two installations": planBody({}, { target: { installationId: "other-host" } }),
    "no community key": planBody({}, { preassignedCommunityKey: undefined }),
    "no publisher": planBody({}, { publisherCustody: undefined }),
    "a mixed-case publisher": planBody({}, { publisherCustody: { publisher: "0x" + "aB".repeat(20) } }),
    "an extra field": planBody({ origin: SITE }),
    "no bundle digest": planBody({ preflightBundleSha256: "" }),
    "a song without a stem": planBody({ song: { ...SONG, files: { mix: SONG.files.mix } } }),
  })) {
    const saved = await savedPlan(t, body);
    await refuses(readLaunchPlan(saved.path, saved.approval), "identity_mismatch", label);
  }
});

test("only one exact HTTPS origin is accepted, with no pattern or fallback", async (t) => {
  for (const origin of ["http://launch.example.test", SITE + "/", SITE + ":8443", SITE + "/path", "https://*.example.test",
    "https://LAUNCH.example.test", "https://user@launch.example.test", "https://launch", "https://203.0.113.10", "https://club.7", "https://club.0x1",
    "https://name.eth", [SITE], "", undefined]) {
    const saved = await savedPlan(t, planBody({}, { origin }));
    await refuses(readLaunchPlan(saved.path, saved.approval), "identity_mismatch", String(origin));
  }
  for (const signingOrigin of ["http://sign.example.test", SIGNING + "/", SITE]) {
    const saved = await savedPlan(t, planBody({ signingOrigin }));
    await refuses(readLaunchPlan(saved.path, saved.approval), "identity_mismatch", signingOrigin);
  }
});

// Command ------------------------------------------------------------------

const privateInput = (directory: string, preflightBundle: string, files = filesIn(directory)): Row => ({
  setup: { ...KEYS, handoffDirectory: directory }, files, preflightBundle, tester: "on_hold",
});

function runCli(args: string[], stdin: string) {
  return new Promise<{ code: number | null; output: string }>((done, fail) => {
    const child = spawn(process.execPath, [ENTRY, ...args], { env: { ...process.env, TMPDIR: "/tmp" } });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    child.stdin.on("error", () => {});
    child.once("error", fail);
    child.once("close", (code) => done({ code, output }));
    child.stdin.end(stdin);
  });
}

test("the command needs the approved plan, and the private input cannot name an address, identity or earlier run", async (t) => {
  const { path, approval } = await savedPlan(t);
  const at = (origin: string, digest: string) => ["--origin", origin, "--plan", path, "--approval", digest];
  const good = at(ORIGIN, approval);
  const valid = privateInput("/private-handoff", "/fixture/bundle.json");
  const setup = (change: Row) => ({ ...valid, setup: { ...valid.setup, ...change } });
  for (const [args, value, reason] of [
    [["--origin", ORIGIN], valid, "invalid_arguments"], [[...good, "--pairing-code", "fixture"], valid, "invalid_arguments"],
    [at(ORIGIN, "approval"), valid, "invalid_arguments"],
    [at("http://localhost.:8000", approval), valid, "invalid_origin"], [at("http://localhost:8000", approval), valid, "invalid_tmpdir"], [at("https://127.0.0.1:8000", approval), valid, "invalid_origin"],
    [at(SITE, approval), valid, "invalid_origin"],
    [at(ORIGIN, "f".repeat(64)), valid, "identity_mismatch"],
    [good, setup({ domain: "launch.example.test" }), "invalid_stdin"], [good, setup({ communityName: NAME }), "invalid_stdin"],
    [good, setup({ signingOrigin: SIGNING }), "invalid_stdin"], [good, setup({ filebaseKey: undefined }), "invalid_stdin"],
    [good, { ...valid, cookie: "fixture" }, "invalid_stdin"], [good, { ...valid, files: { mix: "/fixture/mix.mp3" } }, "invalid_stdin"],
    [good, { ...valid, preflightBundle: "relative.json" }, "invalid_stdin"],
    [good, { ...valid, tester: "ready" }, "invalid_stdin"], [good, { ...valid, tester: undefined }, "invalid_stdin"],
    // Only a fresh setup is supported.
    [good, { ...valid, resumeDirectory: "/private-handoff" }, "invalid_stdin"],
    // Everything before the temporary directory check has passed here.
    [good, valid, "invalid_tmpdir"],
  ] as const) {
    const { code, output } = await runCli([...args], JSON.stringify(value));
    assert.equal(code, 2, reason);
    assert.deepEqual(JSON.parse(output),
      { schema: "pirate.wizard-operator-launch-event/1", event: "blocked", step: "startup", reason });
  }
});

/** Runs the command with a plan that pins one bundle and an input that gives another. Nothing may open. */
async function refusedBeforeOpening(t: TestContext, given: { bundle?: string; pinned?: string; files?: ReturnType<typeof filesIn> }) {
  const { bundle = bundleFor(ORIGIN), pinned = bundle, files = await audioFiles(t) } = given;
  const plan = await verified(t, pinned);
  const unexpected = async (): Promise<never> => { throw Error("nothing may start"); };
  const directory = await temporaryDirectory(t);
  const path = await privateText(directory, "bundle.json", bundle);
  const events: Row[] = [];
  assert.equal(await runOperatorLaunch({ origin: ORIGIN, plan, disposed: new Promise(() => {}), makeProfile: unexpected,
    launch: unexpected, emit: (event) => { events.push(event); },
    input: parseLaunchInput(JSON.stringify(privateInput(directory, path, files)), plan) }), 3);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0]!.event, events[0]!.step], ["blocked", "startup"]);
  return events[0]!.reason;
}

test("an unreviewed preflight bundle is refused before a profile or window exists", async (t) => {
  const pinned = bundleFor(ORIGIN);
  for (const bundle of [bundleFor(ORIGIN, { rpc: { url: "https://other.example.test" } }), pinned + "\n"])
    assert.equal(await refusedBeforeOpening(t, { bundle, pinned }), "identity_mismatch");
});

test("a reviewed bundle for another site, signing helper or Wizard is refused before a profile or window exists", async (t) => {
  const helper = { signingOrigin: SIGNING, openerOrigin: ORIGIN };
  for (const [label, change] of Object.entries({
    "another site": { dns: { hostname: "other.example.test" } }, "no site": { dns: undefined },
    "another signing helper": { signingHelper: { ...helper, signingOrigin: "https://other.example.test" } },
    "another opener": { signingHelper: { ...helper, openerOrigin: "http://127.0.0.1:8001" } },
    "the site as opener": { signingHelper: { ...helper, openerOrigin: SITE } },
    "no opener": { signingHelper: { signingOrigin: SIGNING } }, "no signing helper": { signingHelper: undefined },
    "another Wizard": { wizard: { origin: "http://127.0.0.1:8001" } },
  })) assert.equal(await refusedBeforeOpening(t, { bundle: bundleFor(ORIGIN, change) }), "bundle_origin_mismatch", label);
});

test("a missing or different song file is refused before a profile or window exists", async (t) => {
  for (const [track, bytes] of Object.entries(AUDIO))
    assert.equal(await refusedBeforeOpening(t, { files: await audioFiles(t, { [track]: Buffer.from(bytes).reverse() }) }),
      "song_files_mismatch", track);
  assert.equal(await refusedBeforeOpening(t, { files: filesIn(await temporaryDirectory(t)) }), "song_files_mismatch");
});

// Whole runs ---------------------------------------------------------------

/** Runs the real command over this context, with the questions answered from the script. */
async function launch(t: TestContext, steps: Step[], options: {
  wizard?: Fake; origin?: string; view?: Row; files?: ReturnType<typeof filesIn>; tool?: boolean;
  withDispose?: (dispose: () => void) => void; duringDns?: () => Promise<void>;
} & Partial<Pick<OperatorLaunchOptions, "launch" | "drive">> = {}) {
  const { wizard, origin = ORIGIN, files = await audioFiles(t) } = options;
  const directory = await temporaryDirectory(t);
  const profile = join(directory, "browser-profile");
  await mkdir(profile, { mode: 0o700 });
  const plan = await verified(t, bundleFor(origin));
  const bundle = await privateText(directory, "bundle.json", bundleFor(origin));
  let dispose!: () => void;
  const disposed = new Promise<void>((done) => { dispose = done; });
  options.withDispose?.(dispose);
  const world = worldOf(options.view ?? wizard!.view);
  const script = operatorScript(directory, steps, world, dispose, options.tool ? withAnswerTool : undefined, options.duringDns);
  const input = parseLaunchInput(JSON.stringify(privateInput(directory, bundle, files)), plan);
  const code = await runOperatorLaunch({
    origin, plan, input, disposed, emit: script.emit, makeProfile: async () => profile, evaluate: greenReport as any,
    launch: options.launch ?? ((async () => wizard!.context) as any), drive: options.drive ?? simulatedDrive(world),
  });
  await script.settle();
  script.done();
  for (const secret of [...Object.values(KEYS), CODE, directory])
    assert(!JSON.stringify(script.events).includes(secret), "an event exposed private input");
  return { code, directory, profile, world, events: script.events };
}
const last = { closed: { event: "closed", step: "finish" }, kept: (reason: string) => ({ event: "kept", step: "sitting", reason }),
  blocked: (step: string, reason: string) => ({ event: "blocked", step, reason }) };

test("one joined run pairs, waits out a stale block, passes the preflight, pairs again, posts once and removes the profile", async (t) => {
  const wizard = fakeWizard({ signing: (attempt) => attempt === 1 ? REPLIES.stale : REPLIES.ready });
  const steps = [...toSignedIn, START, ["finish", POSTED] as Step].map((step): Step =>
    step[0] === "pair-again" ? ["pair-again", CODE, () => wizard.restart(CODE)] : step);
  // Every question is answered with the real answer command, as the operator does.
  const { code, directory, profile, world, events } = await launch(t, steps, { wizard, tool: true });
  assert.equal(code, 0, JSON.stringify(events.at(-1)));
  assert.deepEqual(events.at(-1), last.closed);
  assert.equal(existsSync(profile), false);
  // The setup writes, the repeated signing check, one second pairing and the page's check after it. Nothing is sent for the owner.
  assert.deepEqual(wizard.delivered, [...POSTS, SIGNING_CHECK, "/pair", SIGNING_CHECK].map((path) => "POST " + path));
  assert.equal(wizard.connectClicks(), 0);
  assert.deepEqual(wizard.opened, [SITE + "/#/community"]);
  assert.equal(world.drives.length, 1);
  // No record of the run holds a key, a code or a session token.
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const text = await readFile(join(entry.parentPath, entry.name), "utf8");
    for (const secret of [...Object.values(KEYS), CODE, "a".repeat(64)]) assert(!text.includes(secret), entry.name);
  }
  // Later reads use a private copy, so a change to the original cannot reach the preflight.
  assert.deepEqual(JSON.parse(await readFile(join(directory, "preflight-bundle.json"), "utf8")), JSON.parse(bundleFor(ORIGIN)));
  t.diagnostic(JSON.stringify(events));
});

test("the DNS hold still accepts its answer after a day", async (t) => {
  // Only the clock is moved. The hold's own polling keeps running in real time.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const wizard = fakeWizard();
  const { code, events } = await launch(t, [["connected", HARD_STOP]], { wizard, duringDns: async () => {
    await delay(50);
    t.mock.timers.setTime(Date.now() + 23 * 3_600_000);
    // Longer than one poll, so an expired hold would have ended by now.
    await delay(600);
  } });
  assert.equal(code, 0, JSON.stringify(events));
  assert.deepEqual(wizard.delivered, POSTS.map((path) => "POST " + path));
});

test("a host with another publisher receives the pairing code and nothing else", async (t) => {
  const wizard = fakeWizard();
  wizard.view.serverPublisher = { address: "0x" + "3".repeat(40) };
  const { code, profile, events } = await launch(t, [], { wizard });
  assert.equal(code, 3);
  assert.deepEqual(events.at(-1), last.blocked("pair", "identity_mismatch"));
  assert.deepEqual(wizard.delivered, ["POST /pair"]);
  assert.equal(existsSync(profile), false);
});

test("a setup that was already started is refused, because only a fresh one is supported", async (t) => {
  for (const [change, reason] of [
    [{ identity: { name: NAME } }, "identity_mismatch"], [{ installationApproved: true }, "existing_approved_install"],
    [{ installationUnconfirmed: true }, "mode_mismatch"], [{ registrationRetryRequired: true }, "mode_mismatch"],
  ] as const) {
    const wizard = fakeWizard();
    Object.assign(wizard.view, change);
    const { code, events } = await launch(t, [], { wizard });
    assert.equal(code, 3);
    assert.deepEqual(events.at(-1), last.blocked("pair", reason));
    assert.deepEqual(wizard.delivered, ["POST /pair"], JSON.stringify(change));
  }
});

test("losing the window or disposing of it before ready removes the profile", async (t) => {
  for (const reason of ["window_closed", "disposed"] as const) {
    let dispose = () => {};
    const wizard = fakeWizard({ arrive: { [STORAGE]: (w) => {
      if (reason === "disposed") dispose();
      else w.fire("close");
      // The page never answers again.
      return new Promise(() => {});
    } } });
    const { code, profile, events } = await launch(t, [], { wizard, withDispose: (given) => { dispose = given; } });
    assert.equal(code, 3);
    assert.deepEqual(events.at(-1), last.blocked("startup", reason));
    assert.equal(existsSync(profile), false);
  }
});

test("after ready only a complete ending removes the profile, and a lost window keeps it", async (t) => {
  const { enrollmentDisarmed: _omitted, ...open } = HARD_STOP;
  const declined = fakeWizard();
  const stopped = await launch(t, [["connected", open], ["connected", HARD_STOP]], { wizard: declined });
  assert.equal(stopped.code, 0);
  assert.deepEqual(stopped.events.filter((e) => e.event === "recheck"), [{ event: "recheck", step: "connected", reason: "answer_refused" }]);
  assert.deepEqual(stopped.events.at(-1), last.closed);
  assert.equal(existsSync(stopped.profile), false);

  const wizard = fakeWizard();
  const lost = await launch(t, [["connected", { ownerConnected: true }, () => wizard.fire("close")]], { wizard });
  assert.equal(lost.code, 4);
  assert.deepEqual(lost.events.at(-1), last.kept("window_closed"));
  assert.equal(existsSync(lost.profile), true);
  assert.deepEqual(JSON.parse(await readFile(join(lost.directory, "profile.json"), "utf8")), { path: lost.profile });
  for (const { delivered, connectClicks } of [declined, wizard]) {
    assert.deepEqual(delivered, POSTS.map((path) => "POST " + path), "nothing may be sent for the owner");
    assert.equal(connectClicks(), 0);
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
  for (const ending of [
    { event: "closed", step: "finish" },
    { event: "kept", step: "sitting", reason: "window_closed" },
    { event: "blocked", step: "domain_records", reason: "dns_not_verified" },
  ] as const) {
    const lines: string[] = [];
    const output = operatorOutput(new Writable({ write(chunk, _encoding, done) { lines.push(String(chunk)); done(); } }));
    output.print({ event: "ready", step: "connect_wallet" });
    output.print(ending);
    output.print({ event: "blocked", step: "startup", reason: "runtime_error" });
    assert.deepEqual(lines.map((line) => JSON.parse(line).event), ["ready", ending.event]);
    assert.equal(output.isLost(), false);
  }
});

// Real Chromium, synthetic pages -------------------------------------------

// Opt in with the Wizard app's Chromium. The site is answered inside the browser,
// and the audio files are synthetic bytes pinned by the plan.
const browser = { skip: process.env.WIZARD_OPERATOR_LAUNCH_BROWSER !== "1" && "set WIZARD_OPERATOR_LAUNCH_BROWSER=1 with Chromium installed" };
const chromium = () => createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test").chromium;
const LOOPBACK_ONLY = "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1";

/** Only the controls the drive may use, beside some it must never use. */
const PAGE = `<!doctype html><title>fixture</title><div data-shell-auth="authenticated"></div><main></main><script>
  const POST = "0x" + "a".repeat(64), main = document.querySelector("main");
  let clicks = [], stage = "community", attached = [], song = "processing";
  document.addEventListener("click", (e) => {
    const control = e.target.closest("button, a");
    if (control) clicks.push(control.textContent);
  }, true);
  const button = (name, act = () => {}) => { const b = document.createElement("button"); b.textContent = name; b.onclick = act; return b; };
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
    } else if (stage === "review") main.append(html("<p>${SONG.title}</p>"), button("Post", () => {
      stage = "posted"; render(); setTimeout(() => { song = "published"; render(); }, 1500);
    }));
    else {
      main.append(html('<div data-posted-song="job-1" data-posted-song-status="' + song + '">Your song</div>'));
      if (song === "published") main.append(html('<a href="/#song-' + POST + '">View song</a>'), button("Enable Dance"), button("Pass"));
    }
  }
  render();
</script>`;
const EXPECTED_CLICKS = ["Post", "Post a song", "Add audio for instrumental", "Add audio for vocals", "Next", "Post"];

/** Answers the launch site inside the browser and records any other address but the Wizard's. */
async function syntheticSite(context: any, wizard?: string) {
  const outside: string[] = [];
  context.on("request", (request: any) => {
    const url = request.url();
    if (/^(https?|wss?):/.test(url) && !url.startsWith(SITE + "/") && !(wizard && url.startsWith(wizard + "/"))) outside.push(url);
  });
  await context.route(SITE + "/**", (route: any) => route.fulfill({ contentType: "text/html", body: PAGE }));
  const clicks = (): Promise<string[]> => context.pages().at(-1).evaluate(() => (globalThis as any).eval("clicks"));
  return { outside, clicks };
}
async function siteOnly(t: TestContext) {
  const running = await chromium().launch({ headless: true, args: [LOOPBACK_ONLY] });
  t.after(() => running.close());
  const context = await running.newContext({ serviceWorkers: "block", viewport: { width: 1280, height: 900 } });
  await context.newPage();
  return { context, ...await syntheticSite(context) };
}

test("one joined run in real Chromium waits out a stale block, survives a lost forward and posts the pinned song once", browser, async (t) => {
  const host = await loopbackHost(t, 2);
  let site!: Awaited<ReturnType<typeof syntheticSite>>;
  let clicked: string[] = [];
  const { code, directory, events } = await launch(t, [
    ...SETUP.slice(0, 4),
    // The service stop also closes the forward. The operator opens it again before the same code works.
    ["pair-again", CODE, () => host.stop()], ["pair-again", CODE, () => host.start(CODE)],
    ...SETUP.slice(5), SITE_READY, SIGNED_IN, START,
    ["finish", POSTED, async () => { clicked = await site.clicks(); }],
  ], {
    origin: host.origin, view: host.view,
    drive: (await import("../harness/wizard-operator-launch-drive.ts")).runLaunchDrive,
    launch: (async (profile: string) => {
      const context = await chromium().launchPersistentContext(profile,
        { headless: true, serviceWorkers: "block", viewport: { width: 1280, height: 900 }, args: [LOOPBACK_ONLY] });
      site = await syntheticSite(context, host.origin);
      return context;
    }) as any,
  });
  assert.equal(code, 0, JSON.stringify(events));
  assert.deepEqual(events.flatMap((e) => e.event === "recheck" ? [e.reason] : []), ["connection_lost"]);
  assert.deepEqual(host.posts, [...POSTS, SIGNING_CHECK, SIGNING_CHECK, "/pair", SIGNING_CHECK]);
  assert.deepEqual(clicked, EXPECTED_CLICKS);
  assert.deepEqual(site.outside, []);
  const saved = JSON.parse(await readFile(join(directory, "drive-1-result.json"), "utf8"));
  assert.deepEqual([saved.code, saved.actions, saved.postId], ["completed", { post: "confirmed" }, "0x" + "a".repeat(64)]);
  t.diagnostic(JSON.stringify({ posts: host.posts, clicked, saved }));
});

test("the real drive clicks nothing when a file is not the pinned one", browser, async (t) => {
  // The command checks the files before the window opens. A file can still change after that.
  const { context, clicks, outside } = await siteOnly(t);
  const { events } = await sit(t, [...toSignedIn, ["after-drive", { again: false }], ["finish", HARD_STOP]],
    { real: { context, files: await audioFiles(t, { vocals: Buffer.from(AUDIO.vocals).reverse() }) } });
  assert.deepEqual(events.filter((e) => e.event === "drive"),
    [{ event: "drive", step: "drive", outcome: "stopped", code: "file_does_not_match_pin" }]);
  assert.deepEqual(await clicks(), []);
  assert.deepEqual(outside, []);
});

// Headed -------------------------------------------------------------------

// Opt in on the launch desktop with its TMPDIR. The host is simulated. This does
// not qualify the real Wizard, a wallet or a passkey.
const headed = { skip: process.env.WIZARD_OPERATOR_PAIR_HEADED !== "1" && "set WIZARD_OPERATOR_PAIR_HEADED=1 on a desktop" };
const PREFIX = "pirate-wizard-operator-launch-";
const profiles = async () => (await readdir(process.env.TMPDIR!)).filter((n) => n.startsWith(PREFIX)).sort();

/** The arguments of each running process that names this profile. */
async function browserArguments(profile: string) {
  const pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
  const commands = await Promise.all(pids.map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")));
  return commands.filter((command) => command.includes(profile)).map((command) => command.split(/[\0 ]/));
}

test("the real window keeps its sandbox, has no debugging port or password prompt, and keeps its profile when lost", headed, async (t) => {
  const { origin, posts, view } = await loopbackHost(t);
  const directory = await temporaryDirectory(t);
  const plan = await verified(t, bundleFor(origin));
  const bundle = await privateText(directory, "bundle.json", bundleFor(origin));
  const files = await audioFiles(t);
  const profile = await mkdtemp(join(process.env.TMPDIR!, PREFIX));
  t.after(() => rm(profile, { recursive: true, force: true }));
  let dispose!: () => void;
  const disposed = new Promise<void>((done) => { dispose = done; });
  // The first question after ready is left without an answer.
  const script = operatorScript(directory, [["connected", {}, () => new Promise(() => {})]], worldOf(view), dispose);
  const options = { origin, plan, disposed, evaluate: greenReport as any, makeProfile: async () => profile };
  const input = () => parseLaunchInput(JSON.stringify(privateInput(directory, bundle, files)), plan);
  let settled = false;
  const run = runOperatorLaunch({ ...options, input: input(), emit: script.emit }).finally(() => { settled = true; });
  while (!settled && !script.events.some((e) => e.event === "ready")) await delay(50);
  await delay(2_000);
  const open = !settled;
  const commands = await browserArguments(profile);
  dispose();
  assert.equal(await run, 4, JSON.stringify(script.events));
  assert(open, "the window must remain open after ready");
  assert(commands.length > 0, "the browser process must be observed");
  assert(commands.every((args) => !args.includes("--no-sandbox")), "the browser must keep its sandbox");
  assert(commands.flat().every((arg) => !arg.startsWith("--remote-debugging-port")), "no debugging port may be open");
  assert.deepEqual(posts, POSTS);
  // Chromium rewrites this file when it closes, so it shows what the run really used.
  const saved = JSON.parse(await readFile(join(profile, "Default", "Preferences"), "utf8"));
  assert.deepEqual([saved.credentials_enable_service, saved.profile.password_manager_enabled, saved.profile.password_manager_leak_detection],
    [false, false, false]);
  t.diagnostic(JSON.stringify({ posts, events: script.events.map((e) => e.event) }));
});

test("the command closes the real window and removes its profile when its reader goes away before ready", headed, async (t) => {
  const { origin, posts } = await loopbackHost(t);
  const directory = await temporaryDirectory(t);
  const plan = await savedPlan(t, planBody({ preflightBundleSha256: sha256(bundleFor(origin)) }));
  const bundle = await privateText(directory, "bundle.json", bundleFor(origin));
  const files = await audioFiles(t);
  const before = await profiles();
  const child = spawn(process.execPath, [ENTRY, "--origin", origin, "--plan", plan.path, "--approval", plan.approval]);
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
  child.stdin.end(JSON.stringify(privateInput(directory, bundle, files)));
  assert.equal(await exited, 3);
  assert.equal(errors, "");
  assert.deepEqual(await profiles(), before);
  assert(!posts.includes("/api/web2/dns-check"), "the DNS hold was never answered");
});
