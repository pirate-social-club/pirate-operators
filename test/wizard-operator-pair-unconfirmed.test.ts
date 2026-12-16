// The second pairing when nobody can tell whether the code was used.
//
// Ways this can fail, written before the code:
//  1. The reply to the code is lost and the operator is told that it is unused.
//  2. A click that reports an error is taken as not sent.
//  3. The page shows the browser's error page, and that is taken as another setup
//     stage although the state cannot be read.
//  4. The right page opens, but the state read fails and a code is asked for again.
//  5. The tab is released, or a later call loads the page or sends a code.
//  6. A failure before the click, or a known answer to the code, also ends the sitting.
//  7. The sitting asks for another code, offers another ending than a hard stop, or
//     does not show the reason.
//
// The default tests use a fake tab with the real pairing, sitting and questions.
// The last test uses real headless Chromium with a simulated loopback service.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { runLaunchSitting } from "../harness/wizard-operator-launch-sitting.ts";
import { secondPairing } from "../harness/wizard-operator-pair-again.ts";
import { operatorQuestions, pendingQuestion, type PendingQuestion } from "../harness/wizard-operator-pair-record.ts";
import { temporaryDirectory } from "./fixtures/wizard-operator-host.ts";
import {
  CODE,
  connectedView,
  filesIn,
  HARD_STOP,
  operatorScript,
  POSTED,
  SETUP,
  simulatedDrive,
  verified,
  worldOf,
  type Step,
  type World,
} from "./fixtures/wizard-operator-launch.ts";

const ORIGIN = "http://127.0.0.1:8000";
const ERROR_PAGE = "chrome-error://chromewebdata/";
const OWNER_CLICK = "POST /api/web2/publishing-prepare";
const UNCONFIRMED = "pairing_unconfirmed";
const good = async () => null;
const gives = (reason: string) => async () => reason;
const fails = async (): Promise<never> => { throw Error("the read was lost"); };

/** What goes wrong in the tab. Without a fault, every code opens Turn on publishing. */
interface Fault {
  down?: boolean;
  fillFails?: boolean;
  /** The click reports an error, before or after the code was sent. */
  clickFails?: "unsent" | "sent";
  /** What the page shows after the click. Null is a page without a heading, as the form is. */
  heading?: string | null;
  closes?: boolean;
  frontFails?: boolean;
}

function tab(fault: Fault = {}) {
  const listeners = new Map<string, Set<(value: any) => void>>();
  const guards: ((route: any) => Promise<void>)[] = [];
  const seen = { loads: 0, typed: [] as string[], delivered: [] as string[] };
  let current = fault;
  let form = false;
  let closed = false;
  let heading: string | null = "Turn on publishing";
  const on = (event: string, fn: (value: any) => void) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(fn));
  };
  const off = (event: string, fn: (value: any) => void) => listeners.get(event)?.delete(fn);
  async function send(entry: string) {
    const [method, path] = entry.split(" ") as [string, string];
    const request = { method: () => method, url: () => ORIGIN + path };
    listeners.get("request")?.forEach((fn) => fn(request));
    let sent = guards.length === 0;
    await guards.at(-1)?.({ request: () => request, continue: async () => { sent = true; }, abort: async () => {} });
    if (sent) seen.delivered.push(entry);
    return sent;
  }
  const page = {
    on, off, url: () => ORIGIN + "/", isClosed: () => closed,
    bringToFront: async () => { if (current.frontFails) throw Error("the window did not answer"); },
    goto: async () => {
      seen.loads++;
      if (current.down) {
        setImmediate(() => listeners.get("framenavigated")?.forEach((fn) => fn({ url: () => ERROR_PAGE, parentFrame: () => null })));
        throw Error("net::ERR_EMPTY_RESPONSE");
      }
      form = true;
      heading = null;
    },
    locator: () => ({ count: async () => Number(form), first: () => ({ fill: async (value: string) => {
      if (current.fillFails) throw Error("the field did not answer");
      seen.typed.push(value);
    } }) }),
    getByRole: () => ({
      count: async () => {
        if (closed) throw Error("the page is closed");
        return Number(heading !== null);
      },
      first: () => ({ textContent: async () => heading }),
      click: async () => {
        if (current.clickFails === "unsent") throw Error("the click timed out");
        if (!(await send("POST /pair"))) return;
        if (current.clickFails === "sent") throw Error("the reply was lost");
        heading = current.heading === undefined ? "Turn on publishing" : current.heading;
        form = heading === null;
        closed = current.closes === true;
      },
    }),
  };
  const context = {
    on, off, pages: () => [page], newPage: async () => { throw Error("no new page"); },
    route: async (_url: string, fn: (route: any) => Promise<void>) => { guards.push(fn); },
    unroute: async (_url: string, fn: (route: any) => Promise<void>) => { guards.splice(guards.indexOf(fn), 1); },
  } as any;
  return { context, seen, send, pairing: secondPairing({ origin: ORIGIN, context, stepTimeoutMs: 50, pollIntervalMs: 1 }),
    /** From now on every step would succeed. */
    repair() {
      current = {};
      closed = false;
    } };
}

test("an unclear outcome from the click on is final, keeps the tab locked and never loads or sends again", async () => {
  const error = "This site can’t be reached";
  for (const [label, fault, check, delivered] of [
    ["the click fails before sending", { clickFails: "unsent" }, good, 0],
    ["the reply is lost", { clickFails: "sent" }, good, 1],
    ["no new page arrives", { heading: null }, good, 1],
    ["an error page, and the state read is refused", { heading: error }, gives("connection_lost"), 1],
    ["an error page, and the state read throws", { heading: error }, fails, 1],
    ["an error page, and there is no session", { heading: error }, gives("session_ended"), 1],
    ["the right page, and the state read is refused", {}, gives("connection_lost"), 1],
    ["the right page, and the state read throws", {}, fails, 1],
    ["the window closes", { closes: true }, good, 1],
    ["the release fails", { frontFails: true }, good, 1],
  ] as [string, Fault, () => Promise<string | null>, number][]) {
    const fake = tab(fault);
    await fake.pairing.lock();
    assert.equal(await fake.pairing.pair(CODE, check), UNCONFIRMED, label);
    // A healthy connection after this stop cannot reopen the guard.
    fake.repair();
    assert.equal(await fake.pairing.pair("another-code", good), UNCONFIRMED, label);
    assert.deepEqual(fake.seen, { loads: 1, typed: [CODE], delivered: Array(delivered).fill("POST /pair") }, label);
    assert.equal(await fake.send("POST /pair"), false, label + ": no late form submission");
    assert.equal(await fake.send(OWNER_CLICK), false, label + ": the tab must stay locked");
  }
});

test("a late signing check cannot use the permission left by an uncertain click", async () => {
  // Make this the first request after the stop. An earlier blocked write would mask the problem.
  const fake = tab({ clickFails: "unsent" });
  await fake.pairing.lock();
  assert.equal(await fake.pairing.pair(CODE, good), UNCONFIRMED);
  fake.repair();
  assert.equal(await fake.send("POST /api/web2/signing-preflight"), false);
  assert.deepEqual(fake.seen.delivered, []);
});

test("a failure before the click, or a known answer to the code, keeps its reason and can be tried again", async () => {
  for (const [fault, check, reason, delivered] of [
    [{ down: true }, good, "connection_lost", 0],
    [{ fillFails: true }, good, "connection_lost", 0],
    [{ heading: "Pairing code required" }, fails, "pairing_refused", 1],
    // The state could be read with the new session, so the code was accepted.
    [{ heading: "Connect speech" }, gives("setup_not_at_this_step"), "wrong_setup_page", 1],
    [{}, gives("session_ended"), "session_ended", 1],
    [{}, gives("identity_mismatch"), "identity_mismatch", 1],
  ] as [Fault, () => Promise<string | null>, string, number][]) {
    const fake = tab(fault);
    await fake.pairing.lock();
    assert.equal(await fake.pairing.pair(CODE, check), reason);
    assert.equal(fake.seen.delivered.length, delivered, reason);
    assert.equal(await fake.send(OWNER_CLICK), false, reason);
    fake.repair();
    assert.equal(await fake.pairing.pair(delivered ? "fresh-code" : CODE, good), null, reason);
  }
});

/** The real sitting, questions and second pairing over the fake tab and a simulated host state. */
async function sitting(t: TestContext, fake: ReturnType<typeof tab>, steps: (directory: string) => Step[]) {
  const plan = await verified(t);
  const directory = await temporaryDirectory(t);
  const world = worldOf(connectedView());
  const asking = new AbortController();
  t.after(() => asking.abort());
  const script = operatorScript(directory, [...SETUP.slice(0, 4), ...steps(directory)], world, (error) => asking.abort(error));
  await runLaunchSitting({
    plan, directory, emit: script.emit, context: fake.context, pairing: fake.pairing,
    files: filesIn("/fixture"), drive: simulatedDrive(world),
    session: { readState: async () => world.status === 200
      ? { ok: true, snapshot: { csrf: "", view: structuredClone(world.view) } } : { ok: false, status: world.status } },
    ...operatorQuestions({ directory, emit: script.emit, signal: asking.signal, pollIntervalMs: 1 }),
  }).finally(() => script.settle());
  script.done();
  const names = await readdir(directory);
  for (const name of names) assert(!(await readFile(join(directory, name), "utf8")).includes(CODE), name + " holds the code");
  return { world, rechecks: script.events.flatMap((e) => e.event === "recheck" ? [[e.step, e.reason]] : []),
    asked: names.filter((name) => /^(pair-again|before-publishing|finish)-\d+\.json$/.test(name)).sort() };
}

test("after an unclear outcome the sitting shows the reason, asks for no code and accepts only a hard stop", async (t) => {
  const stateLost = (w: World) => { w.status = 500; };
  for (const [fault, change] of [[{ clickFails: "sent" }, () => {}], [{}, stateLost]] as [Fault, (w: World) => void][]) {
    const fake = tab(fault);
    let shown: PendingQuestion | null = null;
    const { world, rechecks, asked } = await sitting(t, fake, (directory) => [
      ["pair-again", CODE, change],
      ["finish", POSTED, async () => { shown = await pendingQuestion(directory); }],
      ["finish", HARD_STOP],
    ]);
    const { step, refused } = shown! as PendingQuestion;
    assert.deepEqual([step, refused], ["finish", UNCONFIRMED], "the answer tool must show the reason");
    assert.deepEqual(rechecks, [["pair-again", UNCONFIRMED], ["finish", "answer_refused"]]);
    assert.deepEqual(asked, ["finish-1.json", "finish-2.json", "pair-again-1.json"]);
    assert.deepEqual([fake.seen.typed, fake.seen.delivered], [[CODE], ["POST /pair"]]);
    assert.deepEqual([world.opened, world.drives], [[], []]);
    assert.equal(await fake.send(OWNER_CLICK), false, "the tab must stay locked");
  }
});

test("a connection lost before the click still asks again, and the same code then works", async (t) => {
  const fake = tab({ down: true });
  const { rechecks, asked } = await sitting(t, fake, () => [
    ["pair-again", CODE], ["pair-again", CODE, () => fake.repair()], ["before-publishing", HARD_STOP]]);
  assert.deepEqual(rechecks, [["pair-again", "connection_lost"]]);
  assert.deepEqual(asked, ["before-publishing-1.json", "pair-again-1.json", "pair-again-2.json"]);
  assert.deepEqual([fake.seen.typed, fake.seen.delivered], [[CODE], ["POST /pair"]]);
});

// Real Chromium, synthetic pages -------------------------------------------

const browser = { skip: process.env.WIZARD_OPERATOR_LAUNCH_BROWSER !== "1" && "set WIZARD_OPERATOR_LAUNCH_BROWSER=1 with Chromium installed" };

test("real Chromium sends the code once when the reply, or the page after it, is lost", browser, async (t) => {
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const running = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"] });
  t.after(() => running.close());
  for (const lost of ["reply", "page"]) {
    const posts: string[] = [];
    const server = createServer((req, res) => {
      // Each request gets its own connection. Chromium may resend a request by itself when a reused one closes.
      res.setHeader("connection", "close");
      if (req.method === "POST") {
        posts.push(req.url!);
        if (lost === "page") res.writeHead(303, { location: "/" }).end();
        else req.socket.destroy();
      } else if (posts.length > 0) req.socket.destroy();
      else res.setHeader("content-type", "text/html").end(
        '<!doctype html><form method="post" action="/pair"><input name="code"><button>Connect</button></form>');
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const context = await running.newContext({ serviceWorkers: "block" });
    await context.newPage();
    const pairing = secondPairing({ origin, context, stepTimeoutMs: 3_000 });
    assert.equal(await pairing.pair(CODE, gives("connection_lost")), UNCONFIRMED, lost);
    assert.equal(await pairing.pair(CODE, good), UNCONFIRMED, lost);
    assert.deepEqual(posts, ["/pair"], lost);
    t.diagnostic(JSON.stringify({ lost, posts }));
    await context.close();
  }
});
