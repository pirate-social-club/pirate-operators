import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { CommunityError } from "../../../packages/community/common.ts";
import {
  OPERATOR_SIGNING_MANIFEST_PATH,
  OPERATOR_SIGNING_MANIFEST_SCHEMA,
  SUPPORTED_SIGNING_PURPOSES,
} from "../../../packages/community-setup/operator-signing-preflight.ts";
import { wizardInputs } from "../../../test/fixtures/web2-wizard-inputs.ts";
import { createWizardServer } from "../server/http.ts";
import { createWeb2Setup } from "../server/web2-setup.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";
import { MOSS_WINDOW_PROTOCOL } from "../src/web2-moss-window.ts";
import { createWeb2SigningWindow } from "../src/web2-signing-window.ts";

test("default signing-preflight probe verifies manifest, closure pin, byte cap, HTML 200, and client HTTP dispatch against an actual HTTP route", async (t) => {
  const signingOrigin = "https://signing.fixture.example";
  const goodPin = "0x" + "ab".repeat(32);
  let mode: "fail-503" | "oversized" | "legacy" | "ok" = "fail-503";
  let manifestHits = 0;
  let htmlHits = 0;
  let lastOpenerParam: string | null = null;

  const signingServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === OPERATOR_SIGNING_MANIFEST_PATH) {
      manifestHits++;
      if (mode === "fail-503") {
        res.writeHead(503, { "content-type": "text/plain" }).end("upstream down");
        return;
      }
      if (mode === "oversized") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("x".repeat(70_000));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          schema: OPERATOR_SIGNING_MANIFEST_SCHEMA,
          origin: signingOrigin,
          closureSha256: goodPin,
          supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
          files: [
            {
              path: "/operator-signing",
              sha256: "0x" + "11".repeat(32),
              contentType: "text/html",
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === "/operator-signing") {
      htmlHits++;
      lastOpenerParam = url.searchParams.get("openerOrigin");
      if (mode === "legacy" && lastOpenerParam?.startsWith("http://localhost:")) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Sign</title>");
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => signingServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => signingServer.close(() => resolve())));
  const { port: signingPort } = signingServer.address() as AddressInfo;

  const transport: typeof fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    assert(raw.startsWith(signingOrigin), `unexpected probe origin: ${raw}`);
    const localUrl = `http://127.0.0.1:${signingPort}${raw.slice(signingOrigin.length)}`;
    return globalThis.fetch(localUrl, init);
  };

  const directory = await mkdtemp(join(tmpdir(), "pirate-wizard-signing-preflight-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const inputs = await wizardInputs();
  const web2 = await createWeb2Setup(directory, {
    ...inputs,
    signingOrigin,
    signingClosureSha256: goodPin,
    signingPreflightTransport: transport,
  });
  const wizardServer = createWizardServer(
    undefined,
    fileURLToPath(new URL("../dist", import.meta.url)),
    { infisical: false, cloudflare: false },
    { web2, authorizeWeb2: async () => {} },
  );
  await new Promise<void>((resolve) => wizardServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => wizardServer.close(() => resolve())));
  const { port: wizardPort } = wizardServer.address() as AddressInfo;
  const wizardOrigin = `http://127.0.0.1:${wizardPort}`;

  await assert.rejects(
    () => web2.send("signing-preflight", { openerOrigin: wizardOrigin }),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_signing_unavailable" && err.status === 503,
  );
  assert.equal(manifestHits, 1);
  assert.equal(htmlHits, 0);

  mode = "oversized";
  await assert.rejects(
    () => web2.send("signing-preflight", { openerOrigin: wizardOrigin }),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_signing_unavailable" && err.status === 503,
  );
  assert.equal(manifestHits, 2);
  assert.equal(htmlHits, 0);

  mode = "ok";
  const view = await web2.send("signing-preflight", { openerOrigin: wizardOrigin });
  assert.equal(view.signingOrigin, signingOrigin);
  assert.equal(manifestHits, 3);
  assert.equal(htmlHits, 1);
  assert.equal(lastOpenerParam, wizardOrigin);

  // Verify real createWeb2WizardClient runtime actions dispatch over HTTP.
  const client = createWeb2WizardClient((input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      headers.set("origin", wizardOrigin);
    }
    return globalThis.fetch(raw.startsWith("http") ? raw : `${wizardOrigin}${raw}`, { ...init, headers });
  });
  const snap = await client.state();
  const checked = await client.send("signing-preflight", { openerOrigin: wizardOrigin }, snap);
  assert.equal(checked.view.signingOrigin, signingOrigin);
  assert.equal(manifestHits, 4);
  assert.equal(htmlHits, 2);

  const local = "http://localhost:" + wizardPort;
  const state = "/api/web2/state";
  for (const [host, other] of [[local, wizardOrigin], [wizardOrigin, local]] as const) {
    assert.equal((await fetch(host + state, { headers: { origin: other } })).status, 403);
    assert.equal((await fetch(host + state, { headers: { origin: host } })).status, 200);
  }
  mode = "legacy";
  await assert.rejects(() => web2.send("signing-preflight", { openerOrigin: local }),
    (err: unknown) => err instanceof CommunityError && err.code === "web2_signing_unavailable");
  assert.equal(lastOpenerParam, local, "never claim a numeric opener for a localhost page");
  assert.equal((await web2.send("signing-preflight", { openerOrigin: wizardOrigin })).signingOrigin, signingOrigin);
  mode = "ok";
  assert.equal((await web2.send("signing-preflight", { openerOrigin: local })).signingOrigin, signingOrigin);
  assert.equal(lastOpenerParam, local);
});


test("createWeb2SigningWindow rejects connected zero-address with web2_wallet_window_protocol_changed and preserves ready-close vs short timeout priority", async (t) => {
  const signingOrigin = "https://signing.fixture.example";
  const openerOrigin = "http://127.0.0.1:43123";
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let postedRequests: Array<Record<string, unknown>> = [];
  let popupClosedCount = 0;
  let activePopup: { closed: boolean; close(): void; postMessage(msg: unknown, origin: string): void } | null = null;

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { origin: openerOrigin },
    addEventListener(type: string, fn: (event: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    open() {
      const popup = {
        closed: false,
        close() {
          if (!this.closed) {
            this.closed = true;
            popupClosedCount++;
          }
        },
        postMessage(msg: unknown) {
          postedRequests.push(msg as Record<string, unknown>);
        },
      };
      activePopup = popup;
      return popup;
    },
  };
  t.after(() => {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  });

  const emitMessage = (data: unknown) => {
    for (const fn of [...(listeners.get("message") ?? [])]) {
      fn({ source: activePopup, origin: signingOrigin, data });
    }
  };

  // 1. connected with zero-address must reject with web2_wallet_window_protocol_changed and close popup.
  const w1 = createWeb2SigningWindow({ signingOrigin });
  const p1 = w1.connect();
  emitMessage({ protocol: MOSS_WINDOW_PROTOCOL, kind: "ready" });
  assert.equal(postedRequests.length, 1);
  const req1 = postedRequests[0]!;
  emitMessage({
    protocol: MOSS_WINDOW_PROTOCOL,
    kind: "response",
    channel: req1.channel,
    requestDigest: req1.requestDigest,
    purpose: "connect",
    network: "testnet",
    status: "connected",
    address: "0x" + "0".repeat(40),
  });
  await assert.rejects(() => p1, /web2_wallet_window_protocol_changed/);
  assert.equal(popupClosedCount, 1);

  // 2. Explicit short timeoutMs (<=10s) without readyTimeoutMs preserves web2_wallet_window_timeout priority.
  postedRequests = [];
  const w2 = createWeb2SigningWindow({ signingOrigin, timeoutMs: 120 });
  await assert.rejects(() => w2.connect(), /web2_wallet_window_timeout/);
  assert.equal(popupClosedCount, 2);

  // 3. Readiness deadline closes unready popup and rejects with web2_wallet_signing_unavailable.
  const w3 = createWeb2SigningWindow({ signingOrigin, timeoutMs: 20_000, readyTimeoutMs: 120 });
  await assert.rejects(() => w3.connect(), /web2_wallet_signing_unavailable/);
  assert.equal(popupClosedCount, 3);
});

test("createWeb2SigningWindow waits past 30 minutes after ready, retains 10s ready timeout and closed-window detection", async (t) => {
  const signingOrigin = "https://signing.fixture.example";
  const prevWindow = (globalThis as { window?: unknown }).window;
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  let popupClosed = false;
  let popupCloseCount = 0;
  let currentPopup: {
    closed: boolean;
    close(): void;
    postMessage(): void;
  };
  const fakeWindow = {
    location: { origin: "http://127.0.0.1:4173" },
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    open() {
      popupClosed = false;
      currentPopup = {
        get closed() {
          return popupClosed;
        },
        close() {
          popupClosed = true;
          popupCloseCount++;
        },
        postMessage() {},
      };
      return currentPopup;
    },
  };
  (globalThis as { window?: unknown }).window = fakeWindow;
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    // 1) After ready, default window has no 30-minute cutoff and settles when closed.
    const wallet = createWeb2SigningWindow({ signingOrigin });
    let settled = false;
    const pending = wallet.connect().then(
      () => {
        settled = true;
        return "connected";
      },
      (err: unknown) => {
        settled = true;
        return err instanceof Error ? err.message : String(err);
      },
    );
    for (const fn of listeners.get("message") ?? []) {
      fn({ source: currentPopup!, origin: signingOrigin, data: { protocol: MOSS_WINDOW_PROTOCOL, kind: "ready" } });
    }
    t.mock.timers.tick(31 * 60_000);
    await Promise.resolve();
    assert.equal(settled, false);

    popupClosed = true;
    t.mock.timers.tick(100);
    assert.equal(await pending, "web2_wallet_window_cancelled");

    // 2) Without ready, 10s ready deadline still fails closed and closes the popup.
    const closesBefore = popupCloseCount;
    const unready = wallet.connect();
    t.mock.timers.tick(10_000);
    await assert.rejects(unready, /web2_wallet_signing_unavailable/);
    assert.equal(popupCloseCount, closesBefore + 1);
  } finally {
    t.mock.timers.reset();
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});
