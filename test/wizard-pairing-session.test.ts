import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { startPairedOperator } from "../deploy/linux/bootstrap-local-target.ts";
import {
  attachInteractivePairingTerminal,
  OPERATOR_SESSION_TTL_MS,
  MAX_PAIRING_ATTEMPTS,
  PAIRING_CODE_TTL_MS,
} from "../deploy/linux/paired-operator-session.ts";
import { availablePorts } from "./fixtures/linux-web2-installation.ts";
import {
  assertClean403,
  BOUNDED_WAIT_MS,
  createEchoRuntime,
  createGate,
  createManualClock,
  pairBrowser,
  withTimeout,
} from "./fixtures/wizard-pairing.ts";

test("pairing at hour 23 starts a full 30-day session (non-sliding), and cookie matches server timer", async (t) => {
  assert.equal(PAIRING_CODE_TTL_MS, 24 * 3_600_000);
  assert.equal(OPERATOR_SESSION_TTL_MS, 30 * 86_400_000);

  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-lifetime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const secret = randomBytes(32);
  const code = secret.toString("base64url");

  const paired = await startPairedOperator({
    installationId: "pairing-lifetime-host",
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret: secret,
    pairingNonceDirectory: root,
    clock,
    assertHeld: async () => {},
    createRuntime: async () => createEchoRuntime(),
  });
  t.after(() => paired.close());

  advance(23 * 3_600_000);
  const pairedAt = clock.now();
  const expectedExpiresAt = pairedAt + OPERATOR_SESSION_TTL_MS;
  const pairReply = await pairBrowser(paired.origin, code);
  assert.equal(pairReply.status, 303);
  assert.equal(pairReply.headers.get("location"), "/?setup=linux-web2");

  const setCookie = pairReply.headers.get("set-cookie");
  assert(setCookie, "Set-Cookie must be present");
  assert.match(
    setCookie,
    /^pirate_operator_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=2592000$/,
  );
  assert.equal(pairReply.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(pairReply.headers.get("x-pirate-session-started-at"), String(pairedAt));
  assert.equal(pairReply.headers.get("x-pirate-session-remaining-seconds"), "2592000");

  const cookie = setCookie.split(";")[0]!;
  assert.equal((await readdir(root)).length, 1);

  const replay = await pairBrowser(paired.origin, code);
  assertClean403(replay, await replay.text());

  // Returning the next day must not move the original deadline.
  advance(86_400_000);
  const mid = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assert.equal(mid.status, 200);
  assert.equal(mid.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(mid.headers.get("x-pirate-session-started-at"), String(pairedAt));
  assert.equal(mid.headers.get("x-pirate-session-remaining-seconds"), "2505600");

  // Past day 24.8, where one timer for the whole session would have fired at once.
  advance(29 * 86_400_000 - 1_000);
  const justBefore = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assert.equal(justBefore.status, 200);
  assert.equal(justBefore.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(justBefore.headers.get("x-pirate-session-remaining-seconds"), "1");

  // The fixed session ends at exactly 30 days.
  advance(1_000);
  const expiredApi = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assertClean403(expiredApi, await expiredApi.text());

  // Browser alone cannot open the pairing form or trigger a new pairing code.
  const expiredRoot = await fetch(paired.origin + "/", {
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assertClean403(expiredRoot, await expiredRoot.text());
});

test("pairing code enforces 24-hour expiry and 10-attempt cap, and reissuePairing zeroes prior session without restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-reissue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const initialSecret = randomBytes(32);

  const paired = await startPairedOperator({
    installationId: "pairing-reissue-host",
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret: initialSecret,
    pairingNonceDirectory: root,
    clock,
    assertHeld: async () => {},
    createRuntime: async () => createEchoRuntime(),
  });
  t.after(() => paired.close());

  for (let i = 0; i < 10; i++) {
    const bad = await pairBrowser(paired.origin, randomBytes(32).toString("base64url"));
    assertClean403(bad, await bad.text());
  }
  const eleventh = await pairBrowser(paired.origin, initialSecret.toString("base64url"));
  assertClean403(eleventh, await eleventh.text());

  const issued1 = await paired.reissuePairing();
  assert.equal(issued1.expiresAt, clock.now() + PAIRING_CODE_TTL_MS);
  assert.notEqual(issued1.pairingCode, initialSecret.toString("base64url"));

  advance(PAIRING_CODE_TTL_MS);
  const latePair = await pairBrowser(paired.origin, issued1.pairingCode);
  assertClean403(latePair, await latePair.text());

  const issued2 = await paired.reissuePairing();
  const form = await fetch(paired.origin + "/", { signal: AbortSignal.timeout(BOUNDED_WAIT_MS) });
  assert.equal(form.status, 200);
  assert.match(await form.text(), /action="\/pair"/);

  const pair1 = await pairBrowser(paired.origin, issued2.pairingCode);
  assert.equal(pair1.status, 303);
  const cookie1 = pair1.headers.get("set-cookie")!.split(";")[0]!;
  assert.equal(
    (await fetch(paired.origin + "/api/web2/state", { headers: { Cookie: cookie1 } })).status,
    200,
  );

  // Calling reissuePairing while Session 1 is active MUST immediately zero Session 1.
  const issued3 = await paired.reissuePairing();
  const oldSessionDenied = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie1 },
  });
  assertClean403(oldSessionDenied, await oldSessionDenied.text());

  const pair2 = await pairBrowser(paired.origin, issued3.pairingCode);
  assert.equal(pair2.status, 303);
  const cookie2 = pair2.headers.get("set-cookie")!.split(";")[0]!;
  assert.notEqual(cookie2, cookie1);
  assert.equal(
    (await fetch(paired.origin + "/api/web2/state", { headers: { Cookie: cookie2 } })).status,
    200,
  );
  const stillDenied = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie1 },
  });
  assertClean403(stillDenied, await stillDenied.text());
});

test("POST /pair re-checks pairing window and generation after async body read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const initialSecret = randomBytes(32);
  const initialCode = initialSecret.toString("base64url");

  const paired = await startPairedOperator({
    installationId: "pairing-race-host",
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret: initialSecret,
    pairingNonceDirectory: root,
    clock,
    assertHeld: async () => {},
    createRuntime: async () => createEchoRuntime(),
  });
  t.after(() => paired.close());

  const staleResult = await withTimeout(
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: frontPort,
          path: "/pair",
          method: "POST",
          headers: {
            Host: new URL(paired.origin).host,
            Origin: paired.origin,
            "Content-Type": "application/x-www-form-urlencoded",
          },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            body += chunk;
          });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      const encoded = new URLSearchParams({ code: initialCode }).toString();
      req.write(encoded.slice(0, 10));
      setTimeout(async () => {
        try {
          await paired.reissuePairing();
          req.end(encoded.slice(10));
        } catch (error) {
          reject(error);
        }
      }, 25);
    }),
    "stale POST /pair reply",
  );

  assert.equal(staleResult.status, 403);
  assert.equal(staleResult.body, '{"error":"operator_authorization_required"}');
});

test("late inner reply is not leaked to an expired or replaced session while the inner operation completes cleanly", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-late-reply-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const secret = randomBytes(32);
  const code = secret.toString("base64url");

  const gate = createGate("slow-op");
  let innerCompleted = false;

  const paired = await startPairedOperator({
    installationId: "pairing-late-reply-host",
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret: secret,
    pairingNonceDirectory: root,
    clock,
    assertHeld: async () => {},
    createRuntime: async () =>
      createEchoRuntime((url, respond) => {
        if (url === "/slow-op") {
          void gate.wait().then(() => {
            innerCompleted = true;
            respond();
          });
          return;
        }
        respond();
      }),
  });
  t.after(() => paired.close());

  const pair1 = await pairBrowser(paired.origin, code);
  assert.equal(pair1.status, 303);
  const cookie1 = pair1.headers.get("set-cookie")!.split(";")[0]!;

  const inflightPromise = fetch(paired.origin + "/slow-op", {
    headers: { Cookie: cookie1 },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  await gate.awaitEntered();

  advance(OPERATOR_SESSION_TTL_MS);
  const issued2 = await paired.reissuePairing();
  const pair2 = await pairBrowser(paired.origin, issued2.pairingCode);
  assert.equal(pair2.status, 303);

  gate.release();
  const lateResponse = await inflightPromise;
  const lateBody = await lateResponse.text();
  assert.equal(innerCompleted, true, "inner operation must complete cleanly");
  assertClean403(lateResponse, lateBody);
});

test("interactive foreground TTY terminal accepts only explicit pair command when both input and output are TTYs and never binds signals", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  output.isTTY = true;

  let reissues = 0;
  let written = "";
  output.setEncoding("utf8");
  output.on("data", (chunk) => {
    written += chunk;
  });

  const beforeSigusr1 = process.listenerCount("SIGUSR1");
  const detach = attachInteractivePairingTerminal({
    input,
    output,
    isStopped: () => false,
    reissuePairing: async () => {
      reissues += 1;
      return { pairingCode: `code-${reissues}`, expiresAt: Date.now() + PAIRING_CODE_TTL_MS };
    },
    onError: () => {
      assert.fail("unexpected terminal error");
    },
  });
  try {
    assert.equal(process.listenerCount("SIGUSR1"), beforeSigusr1, "must not bind SIGUSR1");

    input.write("\n   \nstatus\npair now\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reissues, 0);
    assert.equal(written, "");

    input.write("pair\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(reissues, 1);
    assert.match(written, /valid for 24 hours.*code-1/);
  } finally {
    detach();
  }

  for (const [inputTTY, outputTTY] of [
    [true, false],
    [false, true],
    [false, false],
  ] as const) {
    const nonInteractiveIn = new PassThrough() as PassThrough & { isTTY?: boolean };
    const nonInteractiveOut = new PassThrough() as PassThrough & { isTTY?: boolean };
    nonInteractiveIn.isTTY = inputTTY;
    nonInteractiveOut.isTTY = outputTTY;
    let count = 0;
    let outText = "";
    nonInteractiveOut.setEncoding("utf8");
    nonInteractiveOut.on("data", (chunk) => {
      outText += chunk;
    });
    const stop = attachInteractivePairingTerminal({
      input: nonInteractiveIn,
      output: nonInteractiveOut,
      isStopped: () => false,
      reissuePairing: async () => {
        count += 1;
        return { pairingCode: "must-not-print", expiresAt: Date.now() + PAIRING_CODE_TTL_MS };
      },
      onError: () => {},
    });
    nonInteractiveIn.write("pair\n");
    await new Promise((r) => setTimeout(r, 20));
    stop();
    assert.equal(count, 0);
    assert.equal(outText, "");
  }
});

test("browser document navigation on expired pairing or session returns clean 403 HTML recovery page while cross-site and non-navigation requests return clean 403 JSON", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-html-403-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2) as [number, number];
  const pairingSecret = randomBytes(32);
  const initialCode = pairingSecret.toString("base64url");

  const paired = await startPairedOperator({
    installationId: "pairing-html-403-host",
    frontPort,
    innerPort,
    setup: "linux-web2",
    pairingSecret,
    pairingNonceDirectory: root,
    clock,
    assertHeld: async () => {},
    createRuntime: async () => createEchoRuntime(),
  });
  t.after(() => paired.close());

  const assertCleanHtml403 = (res: Response, bodyText: string, refused?: string) => {
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "same-origin");
    if (refused) {
      // The code is what is wrong, so nothing is said about another browser.
      assert.match(bodyText, new RegExp(`<h1>${refused}</h1>`));
      assert.doesNotMatch(bodyText, /another browser/);
    } else {
      assert.match(bodyText, /Pairing code required/);
      assert.match(bodyText, /Only one browser can be connected at a time, and a private window counts as another one\./);
      assert.match(bodyText, /your setup is saved.*you need a new code/);
    }
    assert.match(bodyText, refused === "That code didn’t work" ? /<form method="post" action="\/pair">/ : /<a href="\/">Open pairing page<\/a>/);
    assert.equal(bodyText.includes("operator_authorization_required"), false);
    for (const name of res.headers.keys()) {
      assert(
        !name.toLowerCase().startsWith("x-pirate-session-"),
        `403 HTML must not expose session metadata header: ${name}`,
      );
    }
  };

  const rawRequest = (
    method: "GET" | "POST",
    path: string,
    headers: Record<string, string>,
    body?: string,
  ) =>
    withTimeout(
      new Promise<{ res: Response; text: string }>((resolve, reject) => {
        const reqHeaders: Record<string, string> = {
          Host: new URL(paired.origin).host,
          ...headers,
        };
        if (body !== undefined) {
          reqHeaders["Content-Type"] = "application/x-www-form-urlencoded";
          reqHeaders["Content-Length"] = String(Buffer.byteLength(body));
        }
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: frontPort,
            path,
            method,
            agent: false,
            headers: reqHeaders,
          },
          (incoming) => {
            let text = "";
            incoming.setEncoding("utf8");
            incoming.on("data", (chunk) => {
              text += chunk;
            });
            incoming.on("error", reject);
            incoming.on("end", () => {
              const outHeaders = new Headers();
              for (const [key, value] of Object.entries(incoming.headers)) {
                if (Array.isArray(value)) {
                  for (const item of value) outHeaders.append(key, item);
                } else if (value !== undefined) {
                  outHeaders.set(key, value);
                }
              }
              resolve({
                res: new Response(text, { status: incoming.statusCode ?? 0, headers: outHeaders }),
                text,
              });
            });
          },
        );
        req.setTimeout(BOUNDED_WAIT_MS, () => req.destroy(new Error(`rawRequest timeout: ${method} ${path}`)));
        req.on("error", reject);
        req.end(body);
      }),
      `rawRequest ${method} ${path}`,
    );

  const navHeaders = {
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-site": "same-origin",
    accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  const encodedInitialCode = new URLSearchParams({ code: initialCode }).toString();

  // The old address remains usable. Neither host may speak for the other.
  const numeric = `127.0.0.1:${frontPort}`, local = `localhost:${frontPort}`;
  assert.equal(paired.origin, "http://" + local);
  for (const host of [numeric, local]) {
    assert.equal((await rawRequest("GET", "/", { ...navHeaders, Host: host })).res.status, 200);
    const other = host === local ? numeric : local;
    const mixed = await rawRequest("POST", "/pair", { ...navHeaders, Host: host, Origin: "http://" + other }, encodedInitialCode);
    assertClean403(mixed.res, mixed.text);
  }
  for (const host of ["localhost", "localhost.:1", "localhost.example:" + frontPort, "LOCALHOST:" + frontPort,
    "[::1]:" + frontPort, "127.1:" + frontPort, "localhost:" + innerPort]) {
    const bad = await rawRequest("GET", "/", { ...navHeaders, Host: host });
    assertClean403(bad.res, bad.text);
  }

  // A wrong code says so, and the right one can be entered at once. The last
  // allowed wrong one says that no more are taken.
  const wrongCode = new URLSearchParams({ code: "wrong" }).toString();
  const enter = (body: string) => rawRequest("POST", "/pair", { ...navHeaders, Origin: paired.origin }, body);
  for (let tries = 1; tries < MAX_PAIRING_ATTEMPTS; tries++) {
    const wrong = await enter(wrongCode);
    assertCleanHtml403(wrong.res, wrong.text, "That code didn’t work");
  }
  const lastTry = await enter(wrongCode);
  assertCleanHtml403(lastTry.res, lastTry.text, "Too many tries");
  const lockedOut = await enter(encodedInitialCode);
  assertCleanHtml403(lockedOut.res, lockedOut.text, "Too many tries");
  const lockedRoot = await rawRequest("GET", "/", navHeaders);
  assertCleanHtml403(lockedRoot.res, lockedRoot.text, "Too many tries");

  // Expire the initial 30-minute pairing window.
  advance(PAIRING_CODE_TTL_MS);

  const expiredPostNav = await rawRequest(
    "POST",
    "/pair",
    { ...navHeaders, Origin: paired.origin },
    encodedInitialCode,
  );
  assertCleanHtml403(expiredPostNav.res, expiredPostNav.text, "Code expired");

  const expiredRootNav = await rawRequest("GET", "/", navHeaders);
  assertCleanHtml403(expiredRootNav.res, expiredRootNav.text, "Code expired");

  const expiredSetupNav = await rawRequest("GET", "/?setup=linux-web2", navHeaders);
  assertCleanHtml403(expiredSetupNav.res, expiredSetupNav.text, "Code expired");

  // A link clicked on another website is refused with words, and without the form.
  // A cross-site or originless POST /pair must still receive exact JSON 403.
  const crossSiteRoot = await rawRequest("GET", "/", {
    ...navHeaders,
    "sec-fetch-site": "cross-site",
  });
  assert.equal(crossSiteRoot.res.status, 403);
  assert.equal(crossSiteRoot.res.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(crossSiteRoot.text, /Paste the link into the address bar/);
  assert.doesNotMatch(crossSiteRoot.text, /<form|<script/);
  const crossSiteApi = await rawRequest("GET", "/api/web2/state", { ...navHeaders, "sec-fetch-site": "cross-site" });
  assertClean403(crossSiteApi.res, crossSiteApi.text);

  const crossSitePair = await rawRequest(
    "POST",
    "/pair",
    { ...navHeaders, "sec-fetch-site": "cross-site", Origin: paired.origin },
    encodedInitialCode,
  );
  assertClean403(crossSitePair.res, crossSitePair.text);

  const originlessPair = await rawRequest("POST", "/pair", navHeaders, encodedInitialCode);
  assertClean403(originlessPair.res, originlessPair.text);

  // Non-navigation fetch() and API paths must still receive exact JSON 403.
  const plainRootFetch = await fetch(paired.origin + "/", {
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assertClean403(plainRootFetch, await plainRootFetch.text());

  const plainPairFetch = await pairBrowser(paired.origin, initialCode);
  assertClean403(plainPairFetch, await plainPairFetch.text());

  const apiWithNavHeaders = await rawRequest("GET", "/api/web2/state", navHeaders);
  assertClean403(apiWithNavHeaders.res, apiWithNavHeaders.text);

  // Reissue, pair, then expire the 30-day operator session and verify navigation reload vs API.
  const reissued = await paired.reissuePairing();
  const pairedReply = await pairBrowser(paired.origin, reissued.pairingCode);
  assert.equal(pairedReply.status, 303);
  const oldCookie = pairedReply.headers.get("set-cookie")!.split(";")[0]!;

  advance(OPERATOR_SESSION_TTL_MS);

  const expiredReloadNav = await rawRequest("GET", "/?setup=linux-web2", {
    ...navHeaders,
    Cookie: oldCookie,
  });
  assertCleanHtml403(expiredReloadNav.res, expiredReloadNav.text);

  const expiredApiWithOldCookie = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: oldCookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assertClean403(expiredApiWithOldCookie, await expiredApiWithOldCookie.text());
});
