// The second pairing in the same tab. The first tests use a simulated page. The
// headed test restarts the real paired operator service behind real Chromium,
// with a simulated setup page and no wallet.
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secondPairing } from "../harness/wizard-operator-pair-again.ts";
import { bindOperatorBrowser, type OperatorContext } from "../harness/wizard-operator-pair-browser.ts";

const ORIGIN = "http://127.0.0.1:8000";
const SIGNING_CHECK = "POST /api/web2/signing-preflight";
const OWNER_CLICK = "POST /api/web2/publishing-prepare";

interface Service {
  /** The service has restarted and serves its form. */
  restarted: boolean;
  /** The SSH forward closed with the old service and is not open again yet. */
  unreachable: boolean;
  code: string;
  /** Where the page opens after a correct code. */
  heading: string;
  /** What the page sends by itself when it opens. */
  sends: string[];
}

/** A tab where the newest route handler decides, as in Playwright. */
function tab(service: Service) {
  const guards: ((route: any) => Promise<void>)[] = [];
  const listeners = new Map<string, Set<(value: any) => void>>();
  const delivered: string[] = [];
  let shown = "Turn on publishing";
  let form = false;
  let typed = "";
  let windows = 1;
  const on = (event: string, fn: (value: any) => void) => {
    listeners.set(event, (listeners.get(event) ?? new Set()).add(fn));
  };
  const off = (event: string, fn: (value: any) => void) => listeners.get(event)?.delete(fn);
  async function send(entry: string) {
    const [method, path] = entry.split(" ") as [string, string];
    const request = { method: () => method, url: () => new URL(path, ORIGIN).href };
    listeners.get("request")?.forEach((fn) => fn(request));
    let sent = guards.length === 0;
    await guards.at(-1)?.({ request: () => request, continue: async () => { sent = true; }, abort: async () => {} });
    if (sent) delivered.push(entry);
    return sent;
  }
  const page = {
    on, off, url: () => ORIGIN + "/", isClosed: () => false, bringToFront: async () => {},
    goto: async () => {
      if (service.unreachable) throw Error("net::ERR_CONNECTION_REFUSED");
      form = service.restarted;
    },
    locator: () => ({ count: async () => Number(form), first: () => ({ fill: async (value: string) => { typed = value; } }) }),
    getByRole: (role: string, query: { name?: string }) => ({
      count: async () => Number(role !== "heading" || !form),
      first: () => ({ textContent: async () => shown }),
      click: async () => {
        assert.equal(query.name, "Connect", "only the pairing button may be clicked");
        if (!(await send("POST /pair"))) return;
        form = false;
        const correct = typed === service.code;
        shown = correct ? service.heading : "Pairing code required";
        if (correct) for (const entry of service.sends) await send(entry);
      },
    }),
  };
  const context = {
    on, off, pages: () => Array(windows).fill(page), newPage: async () => { throw Error("no new page"); },
    route: async (_url: string, fn: (route: any) => Promise<void>) => { guards.push(fn); },
    unroute: async (_url: string, fn: (route: any) => Promise<void>) => { guards.splice(guards.indexOf(fn), 1); },
  };
  return { context: context as unknown as OperatorContext, delivered, send, guards, typed: () => typed,
    setWindows: (count: number) => { windows = count; } };
}

function setup(change: Partial<Service> = {}) {
  const service: Service = { restarted: true, unreachable: false, code: "right", heading: "Turn on publishing",
    sends: [SIGNING_CHECK], ...change };
  const page = tab(service);
  return { service, ...page, pairing: secondPairing({ origin: ORIGIN, context: page.context, stepTimeoutMs: 50, pollIntervalMs: 1 }) };
}
const good = async () => null;

test("one code reconnects the same tab and returns normal control to the owner", async () => {
  // The page may send its signing check before or after the tool looks.
  for (const sends of [[SIGNING_CHECK], []]) {
    const { pairing, delivered, send, guards } = setup({ sends });
    assert.equal(await pairing.pair("right", good), null);
    assert.deepEqual(delivered, ["POST /pair", ...sends]);
    assert.equal(guards.length, 0);
    assert(await send(OWNER_CLICK), "the owner's own step must pass afterwards");
  }
});

test("an early click on a locked tab sends nothing and does not prevent the pairing", async () => {
  const { pairing, delivered, send, guards } = setup();
  await pairing.lock();
  await pairing.lock();
  assert.equal(guards.length, 1, "a repeated lock must not leave a second guard behind");
  assert.equal(await send(OWNER_CLICK), false);
  assert.equal(await send("GET https://sign.example/operator-signing"), false, "a wallet window must not load");
  assert.deepEqual(delivered, []);
  assert.equal(await pairing.pair("right", good), null);
  assert.deepEqual(delivered, ["POST /pair", SIGNING_CHECK]);
  assert(await send(OWNER_CLICK), "the lock must be gone after the pairing");
});

test("a forward that closed with the service leaves the code unused and the tab locked", async () => {
  const { service, pairing, delivered, send, typed } = setup({ unreachable: true });
  await pairing.lock();
  assert.equal(await pairing.pair("right", good), "connection_lost");
  assert.equal(typed(), "", "the code must not be entered anywhere");
  assert.equal(await send(OWNER_CLICK), false);
  assert.deepEqual(delivered, []);
  // The same code still works once the forward is open again.
  service.unreachable = false;
  assert.equal(await pairing.pair("right", good), null);
  assert.deepEqual(delivered, ["POST /pair", SIGNING_CHECK]);
});

test("no code is sent when the service has not restarted or another window is open", async () => {
  const { service, pairing, delivered, setWindows } = setup({ restarted: false });
  assert.equal(await pairing.pair("right", good), "pairing_form_unavailable");
  setWindows(2);
  service.restarted = true;
  assert.equal(await pairing.pair("right", good), "unexpected_window");
  assert.deepEqual(delivered, []);
  // The same code still works once the cause is gone.
  setWindows(1);
  assert.equal(await pairing.pair("right", good), null);
});

test("a refused code or a wrong page keeps the tab guarded until a later pairing succeeds", async () => {
  for (const [change, code, reason] of [
    [{}, "wrong", "pairing_refused"],
    [{ heading: "Connect your wallet" }, "right", "wrong_setup_page"],
    [{ heading: "Register your community" }, "right", "wrong_setup_page"],
    [{ heading: "Connect speech" }, "right", "wrong_setup_page"],
  ] as const) {
    const { service, pairing, send } = setup(change);
    assert.equal(await pairing.pair(code, good), reason);
    assert.equal(await send(OWNER_CLICK), false, "the guard must stay closed");
    service.heading = "Turn on publishing";
    assert.equal(await pairing.pair("right", good), null);
    assert(await send(OWNER_CLICK));
  }
  const { pairing, send } = setup();
  assert.equal(await pairing.pair("right", async () => "identity_mismatch"), "identity_mismatch");
  assert.equal(await send(OWNER_CLICK), false);
});

test("a page that acts by itself after the restart is blocked", async () => {
  for (const entry of ["POST /api/web2/reconcile", "POST /api/web2/install", OWNER_CLICK,
    "POST /api/web2/activation-prepare", SIGNING_CHECK]) {
    const { pairing, delivered } = setup({ sends: [SIGNING_CHECK, entry] });
    assert.equal(await pairing.pair("right", good), "forbidden_request", entry);
    assert.deepEqual(delivered, ["POST /pair", SIGNING_CHECK], entry);
  }
});

// Headed -------------------------------------------------------------------

const headed = { skip: process.env.WIZARD_OPERATOR_PAIR_HEADED !== "1" && "set WIZARD_OPERATOR_PAIR_HEADED=1 on a desktop" };

async function temporary(t: TestContext, name: string) {
  const directory = realpathSync(await mkdtemp(join(tmpdir(), name)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

test("real Chromium pairs again after the real pairing service restarts, in the same tab", headed, async (t) => {
  const { startPairedOperator } = await import("../deploy/linux/bootstrap-local-target.ts");
  const nonces = await temporary(t, "operator-nonces-");
  const [frontPort, innerPort] = [await freePort(), await freePort()];
  const origin = "http://127.0.0.1:" + frontPort;
  const posts: string[] = [];
  const html = `<!doctype html><h1>Turn on publishing</h1><button>Review limits</button><script>
    const post = (action) => fetch("/api/web2/" + action, { method: "POST", body: "{}" });
    post("signing-preflight");
    document.querySelector("button").onclick = () => post("publishing-prepare");</script>`;
  async function start(fill: number) {
    const secret = Buffer.alloc(32, fill);
    const operator = await startPairedOperator({
      installationId: "fixture", frontPort, innerPort, pairingSecret: secret, pairingNonceDirectory: nonces,
      setup: "linux-web2", assertHeld: async () => {},
      createRuntime: async ({ authorize }) => {
        const server = createServer((req, res) => void (async () => {
          await authorize(req, req.method === "GET" ? "read" : "write");
          if (req.method === "POST") posts.push(req.url!);
          const state = req.url === "/api/web2/state";
          res.setHeader("content-type", state || req.method === "POST" ? "application/json" : "text/html");
          if (state) res.setHeader("X-Pirate-Server-Time-Seconds", "1800000000");
          res.end(state ? JSON.stringify({ available: true, csrf: "a".repeat(64), view: { schema: "pirate.web2-wizard-view/1" } })
            : req.method === "POST" ? "{}" : html);
        })().catch(() => res.destroy()));
        return { server, listen: (port) => new Promise((done) => server.listen(port, "127.0.0.1", done)),
          close: () => new Promise<void>((done) => server.close(() => done())) };
      },
    });
    return { operator, code: secret.toString("base64url") };
  }

  const first = await start(1);
  const { chromium } = createRequire(new URL("../apps/community-wizard/package.json", import.meta.url))("@playwright/test");
  const context = await chromium.launchPersistentContext(await temporary(t, "operator-profile-"),
    { headless: false, chromiumSandbox: true, serviceWorkers: "block" });
  t.after(() => context.close());
  const page = context.pages()[0];
  const pairing = secondPairing({ origin, context, stepTimeoutMs: 10_000 });
  assert.equal(await pairing.pair(first.code, good), null);
  const reader = await bindOperatorBrowser(origin, context);
  await reader.unbind();
  const status = async () => {
    const read = await reader.readState();
    if (read.ok) assert.equal(read.snapshot.serverTimeSeconds, 1_800_000_000, "the host clock must reach the tool");
    return read.ok ? 200 : read.status;
  };
  assert.equal(await status(), 200);

  const review = page.getByRole("button", { name: "Review limits", exact: true });
  await pairing.lock();
  await review.click();
  await first.operator.close();
  const second = await start(2);
  t.after(() => second.operator.close());
  assert.equal(await status(), 403, "the old session must not survive the restart");
  assert.equal(await pairing.pair(first.code, good), "pairing_refused");
  assert.equal(await pairing.pair(second.code, good), null);
  assert.equal(await status(), 200);
  assert.deepEqual(context.pages(), [page], "the same single tab must still be open");
  assert(!posts.includes("/api/web2/publishing-prepare"), "the click on the locked tab must not have been sent");

  const prepared = page.waitForResponse(origin + "/api/web2/publishing-prepare");
  await review.click();
  await prepared;
  assert.equal(posts.filter((path) => path === "/api/web2/publishing-prepare").length, 1);
  t.diagnostic(JSON.stringify({ posts }));
});
