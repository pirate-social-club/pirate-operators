// The page load of the second pairing while the forward is down.
//
// Ways this can fail, written before the code:
//  1. A failed load is reported before the browser's error page is in place, so
//     that page interrupts the load for the next answer.
//  2. The second of two failed loads is taken as settled, because the tab still
//     shows the error page of the first.
//  3. Another frame or an ordinary page ends the wait too early.
//  4. No error page comes and the tool never answers, or leaves its listener.
//  5. The wait loads the page again, or types or sends the code.
//  6. The reply to a sent code is lost and the tool sends the code again.
//
// The default tests use a fake tab whose error page arrives when the test says
// so. The last test uses real headless Chromium with a simulated loopback host.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate as turn } from "node:timers/promises";
import { secondPairing } from "../harness/wizard-operator-pair-again.ts";
import type { OperatorContext } from "../harness/wizard-operator-pair-browser.ts";
import { loopbackHost } from "./fixtures/wizard-operator-host.ts";

const ORIGIN = "http://127.0.0.1:8000";
const ERROR_PAGE = "chrome-error://chromewebdata/";
const OWNER_CLICK = "POST /api/web2/publishing-prepare";
const CODE = "fixture-code";
const good = async () => null;

/** A tab where a failed load is followed by an error page, which interrupts any load that has begun by then. */
function tab(stepTimeoutMs = 10_000) {
  const listeners = new Map<string, Set<(value: any) => void>>();
  const guards: ((route: any) => Promise<void>)[] = [];
  const service = { down: true, losesReply: false };
  const loads: string[] = [];
  const typed: string[] = [];
  const delivered: string[] = [];
  let address = ORIGIN + "/";
  let errorPageDue = false;
  let form = false;
  const on = (event: string, fn: (value: any) => void) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(fn));
  };
  const off = (event: string, fn: (value: any) => void) => listeners.get(event)?.delete(fn);
  const navigated = (url: string, parent: unknown = null) =>
    listeners.get("framenavigated")?.forEach((fn) => fn({ url: () => url, parentFrame: () => parent }));
  async function send(entry: string) {
    const [method, path] = entry.split(" ") as [string, string];
    const request = { method: () => method, url: () => ORIGIN + path };
    listeners.get("request")?.forEach((fn) => fn(request));
    let sent = guards.length === 0;
    await guards.at(-1)?.({ request: () => request, continue: async () => { sent = true; }, abort: async () => {} });
    if (sent) delivered.push(entry);
    return sent;
  }
  const page = {
    on, off, url: () => address, isClosed: () => false, bringToFront: async () => {},
    goto: async (url: string) => {
      loads.push(url);
      if (errorPageDue) throw Error("interrupted by another navigation");
      if (service.down) {
        errorPageDue = true;
        throw Error("net::ERR_EMPTY_RESPONSE");
      }
      address = url;
      form = true;
      navigated(url);
    },
    locator: () => ({ count: async () => Number(form), first: () => ({ fill: async (value: string) => { typed.push(value); } }) }),
    getByRole: () => ({
      count: async () => Number(!form),
      first: () => ({ textContent: async () => "Turn on publishing" }),
      click: async () => {
        if (!(await send("POST /pair"))) return;
        if (service.losesReply) throw Error("the reply was lost");
        form = false;
      },
    }),
  };
  const context = {
    on, off, pages: () => [page], newPage: async () => { throw Error("no new page"); },
    route: async (_url: string, fn: (route: any) => Promise<void>) => { guards.push(fn); },
    unroute: async (_url: string, fn: (route: any) => Promise<void>) => { guards.splice(guards.indexOf(fn), 1); },
  } as unknown as OperatorContext;
  return {
    service, loads, typed, delivered, send, navigated,
    pairing: secondPairing({ origin: ORIGIN, context, stepTimeoutMs, pollIntervalMs: 1 }),
    errorPageArrives() {
      assert(errorPageDue, "a load must have failed first");
      errorPageDue = false;
      address = ERROR_PAGE;
      navigated(ERROR_PAGE);
    },
    watching: () => listeners.get("framenavigated")?.size ?? 0,
  };
}

/** Starts one answer and lets it run as far as it can without the error page. */
async function waiting(fake: ReturnType<typeof tab>) {
  let reason: string | null | undefined;
  const result = fake.pairing.pair(CODE, good).then((given) => (reason = given));
  for (let i = 0; i < 20; i++) await turn();
  return { result, answered: () => reason !== undefined };
}

test("each failed load is reported only once its error page is in place, and the next answer then pairs", async () => {
  const fake = tab();
  await fake.pairing.lock();
  // Twice, because the tab already shows an error page the second time.
  for (const loads of [1, 2]) {
    const { result, answered } = await waiting(fake);
    assert.equal(answered(), false, "the next answer could still collide with the error page");
    fake.errorPageArrives();
    assert.equal(await result, "connection_lost");
    assert.equal(fake.loads.length, loads, "one answer must load the page only once");
    assert.deepEqual([fake.typed, fake.delivered], [[], []], "the code must stay unused");
    assert.equal(await fake.send(OWNER_CLICK), false, "the tab must stay locked");
  }
  fake.service.down = false;
  assert.equal(await fake.pairing.pair(CODE, good), null);
  assert.deepEqual(fake.loads, Array(3).fill(ORIGIN + "/"));
  assert.deepEqual([fake.typed, fake.delivered], [[CODE], ["POST /pair"]]);
  assert.equal(fake.watching(), 0);
});

test("another frame or an ordinary page does not count as the error page", async () => {
  const fake = tab();
  const { result, answered } = await waiting(fake);
  fake.navigated(ERROR_PAGE, {});
  fake.navigated(ORIGIN + "/");
  for (let i = 0; i < 20; i++) await turn();
  assert.equal(answered(), false);
  fake.errorPageArrives();
  assert.equal(await result, "connection_lost");
});

test("a failed load without an error page still ends, after one load and with nothing sent", async () => {
  const fake = tab(50);
  await fake.pairing.lock();
  assert.equal(await fake.pairing.pair(CODE, good), "connection_lost");
  assert.deepEqual([fake.loads.length, fake.typed, fake.delivered], [1, [], []]);
  assert.equal(fake.watching(), 0, "the listener must not stay behind");
  assert.equal(await fake.send(OWNER_CLICK), false);
});

test("a lost reply to a sent code never sends or loads again by itself", async () => {
  const fake = tab();
  Object.assign(fake.service, { down: false, losesReply: true });
  assert.equal(await fake.pairing.pair(CODE, good), "pairing_unconfirmed");
  for (let i = 0; i < 20; i++) await turn();
  assert.deepEqual([fake.loads.length, fake.typed, fake.delivered], [1, [CODE], ["POST /pair"]]);
  assert.equal(await fake.send(OWNER_CLICK), false, "the tab must stay locked");
});

// Real Chromium, synthetic pages -------------------------------------------

const browser = { skip: process.env.WIZARD_OPERATOR_LAUNCH_BROWSER !== "1" && "set WIZARD_OPERATOR_LAUNCH_BROWSER=1 with Chromium installed" };

test("real Chromium pairs after two failed loads in a row, with one load and at most one code for each answer", browser, async (t) => {
  const host = await loopbackHost(t);
  // The simulated host opens at Turn on publishing once the installation runs.
  host.view.observation = { state: "running" };
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const running = await chromium.launch({ headless: true, args: ["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1"] });
  t.after(() => running.close());
  const context = await running.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const requests: string[] = [];
  let errorPages = 0;
  context.on("request", (request: any) => requests.push(request.method() + " " + request.url()));
  page.on("framenavigated", (frame: any) => { if (frame.url() === ERROR_PAGE) errorPages++; });
  const pairing = secondPairing({ origin: host.origin, context, stepTimeoutMs: 10_000 });
  const pairs = () => host.posts.filter((path) => path === "/pair").length;

  // The simulated host accepts any code until it has been restarted.
  assert.equal(await pairing.pair("first-code", good), null);
  assert.equal(pairs(), 1);
  await pairing.lock();
  host.stop();
  for (const failed of [1, 2]) {
    requests.length = 0;
    assert.equal(await pairing.pair(CODE, good), "connection_lost");
    assert.deepEqual(requests, ["GET " + host.origin + "/"], "one answer must load the page only once");
    // Without this event the tool would have waited for its limit instead.
    assert.equal(errorPages, failed, "Chromium must report each error page before the refusal");
    assert.equal(pairs(), 1, "the code must stay unused");
  }
  host.start(CODE);
  requests.length = 0;
  assert.equal(await pairing.pair(CODE, good), null);
  assert.equal(pairs(), 2);
  assert(requests.every((request) => request.split(" ")[1]!.startsWith(host.origin + "/")), "every request must stay on the one origin");
  assert.equal(errorPages, 2);
  t.diagnostic(JSON.stringify({ posts: host.posts, requests, errorPages }));
});
