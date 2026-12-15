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
  PAIRING_CODE_TTL_MS,
} from "../deploy/linux/paired-operator-session.ts";
import { availablePort } from "./fixtures/linux-web2-installation.ts";
import {
  assertClean403,
  BOUNDED_WAIT_MS,
  createEchoRuntime,
  createGate,
  createManualClock,
  pairBrowser,
  withTimeout,
} from "./fixtures/wizard-pairing.ts";

test("pairing code expires after 5 minutes, session lasts 1 full hour from pairing (non-sliding), and cookie matches server timer", async (t) => {
  assert.equal(PAIRING_CODE_TTL_MS, 5 * 60_000);
  assert.equal(OPERATOR_SESSION_TTL_MS, 60 * 60_000);

  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-lifetime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const frontPort = await availablePort();
  const innerPort = await availablePort();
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

  // Pair 4 minutes after proxy listen.
  advance(4 * 60_000);
  const pairedAt = clock.now();
  const expectedExpiresAt = pairedAt + OPERATOR_SESSION_TTL_MS;
  const pairReply = await pairBrowser(paired.origin, code);
  assert.equal(pairReply.status, 303);
  assert.equal(pairReply.headers.get("location"), "/?setup=linux-web2");

  const setCookie = pairReply.headers.get("set-cookie");
  assert(setCookie, "Set-Cookie must be present");
  assert.match(
    setCookie,
    /^pirate_operator_session=[a-f0-9]{64}; HttpOnly; SameSite=Strict; Path=\/; Max-Age=3600$/,
  );
  assert.equal(pairReply.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(pairReply.headers.get("x-pirate-session-started-at"), String(pairedAt));
  assert.equal(pairReply.headers.get("x-pirate-session-remaining-seconds"), "3600");

  const cookie = setCookie.split(";")[0]!;
  assert.equal((await readdir(root)).length, 1);

  const replay = await pairBrowser(paired.origin, code);
  assertClean403(replay, await replay.text());

  // At +55m after pairing, session is still valid; activity must NOT slide the deadline.
  advance(55 * 60_000);
  const mid = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assert.equal(mid.status, 200);
  assert.equal(mid.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(mid.headers.get("x-pirate-session-started-at"), String(pairedAt));
  assert.equal(mid.headers.get("x-pirate-session-remaining-seconds"), "300");

  // At +59m59s after pairing (63m59s after listen), session is still valid.
  advance(4 * 60_000 + 59_000);
  const justBefore = await fetch(paired.origin + "/api/web2/state", {
    headers: { Cookie: cookie },
    signal: AbortSignal.timeout(BOUNDED_WAIT_MS),
  });
  assert.equal(justBefore.status, 200);
  assert.equal(justBefore.headers.get("x-pirate-session-expires-at"), String(expectedExpiresAt));
  assert.equal(justBefore.headers.get("x-pirate-session-remaining-seconds"), "1");

  // At exactly +60m00s after pairing, server timer and deadline expire the session.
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

test("pairing code enforces 5-minute expiry and 10-attempt cap, and reissuePairing zeroes prior session without restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wizard-pairing-reissue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const frontPort = await availablePort();
  const innerPort = await availablePort();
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
  const frontPort = await availablePort();
  const innerPort = await availablePort();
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
            Host: `127.0.0.1:${frontPort}`,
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
  const frontPort = await availablePort();
  const innerPort = await availablePort();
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
    assert.match(written, /code-1/);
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
