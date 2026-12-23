/** Failure modes written down before the code:
 * 1. Pairing completes while renewal awaits the lease check, and renewal then
 *    logs that browser out or issues another code.
 * 2. A request at the expiry instant clears the code and its timer, so nothing
 *    ever renews it.
 * 3. Ten bad attempts bring a new code early, or the new code keeps the count.
 * 4. Renewal starts again when the 30-day session ends.
 * 5. A code goes to a journal, pipe, terminal, /dev/null, or to a file that
 *    others can read or that has another name.
 * 6. A code goes to a deleted file that nobody can read.
 * 7. Shutdown leaves the interval running, crashes, or a late lease check
 *    still issues or writes a code.
 * 8. A lease failure ends renewal, repeats in the log, or logs a code.
 * 9. Renewal works alone, but the service never starts it or never stops it.
 *
 * The proxy, session state, renewal and output files are real. Only the clock
 * and the lease are controlled. The last tests run the real service entry in a
 * child process with its own stdout, and use the default clock. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, closeSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { startPairedOperator } from "../deploy/linux/bootstrap-local-target.ts";
import { OPERATOR_SESSION_TTL_MS, PAIRING_CODE_TTL_MS, PAIRING_LOCKOUT_MS } from "../deploy/linux/paired-operator-session.ts";
import { startUnattendedPairingRenewal } from "../deploy/linux/web2-service.ts";
import { availablePorts } from "./fixtures/linux-web2-installation.ts";
import { createEchoRuntime, createGate, createManualClock, pairBrowser, withTimeout } from "./fixtures/wizard-pairing.ts";

const CHECK_MS = 5;
const LINE = /^Private pairing code \(expires ([^)]+)\): ([A-Za-z0-9_-]{43})$/;

async function until(ready: () => boolean, label: string) {
  const deadline = performance.now() + 5_000;
  while (!ready()) {
    assert(performance.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** Every complete renewed line. A torn or merged line fails here. */
function renewedCodes(text: string) {
  const lines = text.split("\n");
  assert.equal(lines.pop(), "", "output must end with a complete line");
  return lines.filter((line) => line.includes("(expires ")).map((line) => {
    const match = LINE.exec(line);
    assert(match, "renewed line has an unexpected form");
    return { expiresAt: match[1]!, code: match[2]! };
  });
}

/** Opens as systemd's StandardOutput=file: does, without O_APPEND. */
function openPrivate(t: TestContext, path: string) {
  const fd = openSync(path, "w", 0o600);
  t.after(() => closeSync(fd));
  return fd;
}

async function start(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wizard-pairing-renewal-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { clock, advance } = createManualClock();
  const [frontPort, innerPort] = await availablePorts(2);
  const secret = randomBytes(32);
  const initialCode = secret.toString("base64url");
  let lease: () => Promise<void> = async () => {};
  const paired = await startPairedOperator({
    installationId: "pairing-renewal", frontPort: frontPort!, innerPort: innerPort!, setup: "linux-web2",
    pairingSecret: secret, pairingNonceDirectory: root, clock,
    assertHeld: () => lease(),
    createRuntime: async () => createEchoRuntime(),
  });
  t.after(() => paired.close());
  const outputFile = join(root, "stdout");
  const errors: string[] = [];
  let checks = 0;
  return {
    root, clock, advance, paired, initialCode, outputFile, errors,
    setLease(next: () => Promise<void>) { lease = next; },
    renew(fd: number) {
      const stop = startUnattendedPairingRenewal({
        session: {
          pairingRenewal: () => { checks += 1; return paired.pairingRenewal(); },
          renewExpiredPairing: (canIssue) => paired.renewExpiredPairing(canIssue),
        },
        writeError: (text) => { errors.push(text); },
        intervalMs: CHECK_MS,
        fd,
      });
      t.after(stop);
      return stop;
    },
    /** Returns after several further checks have run. */
    async moreChecks() {
      const target = checks + 5;
      await until(() => checks >= target, "more renewal checks");
    },
    checks: () => checks,
    written: () => readFileSync(outputFile, "utf8"),
    session: (cookie: string) => fetch(paired.origin + "/api/web2/state", { headers: { Cookie: cookie } }),
  };
}

const cookieOf = (reply: Response) => reply.headers.get("set-cookie")!.split(";")[0]!;

test("pairing that completes during the lease check keeps its session, and renewal returns null", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS - 1);
  // The renewal enters its lease check before the code has expired or paired.
  const gate = createGate("renewal lease");
  s.setLease(() => gate.wait());
  const renewal = s.paired.renewExpiredPairing(() => true);
  await gate.awaitEntered();
  s.setLease(async () => {});
  const reply = await pairBrowser(s.paired.origin, s.initialCode);
  assert.equal(reply.status, 303);
  s.advance(1);
  gate.release();
  assert.equal(await renewal, null);
  assert.equal((await s.session(cookieOf(reply))).status, 200, "the paired browser must stay signed in");

  const before = s.checks();
  s.renew(openPrivate(t, s.outputFile));
  await until(() => s.checks() > before, "first check");
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 10));
  assert.equal(s.checks(), before + 1, "a paired service ends the interval");
  assert.equal(s.written(), "");
});

test("a request exactly at expiry clears the code, and renewal still issues one working code with its expiry", async (t) => {
  const s = await start(t);
  const fd = openPrivate(t, s.outputFile);
  writeSync(fd, `Private pairing code: ${s.initialCode}\n`);
  // Move only the wall clock, so the request and not the expiry timer finds it.
  const now = s.clock.now;
  const expiry = now() + PAIRING_CODE_TTL_MS;
  s.clock.now = () => expiry;
  assert.equal((await fetch(s.paired.origin + "/")).status, 403);
  s.renew(fd);
  await until(() => s.written().includes("(expires "), "renewed code");
  await s.moreChecks();
  const first = renewedCodes(s.written());
  assert.equal(first.length, 1, "one code for each window");
  assert.equal(first[0]!.expiresAt, new Date(expiry + PAIRING_CODE_TTL_MS).toISOString());

  s.clock.now = () => expiry + PAIRING_CODE_TTL_MS;
  await until(() => renewedCodes(s.written()).length === 2, "second renewed code");
  assert(s.written().startsWith(`Private pairing code: ${s.initialCode}\n`), "earlier output is kept");
  const last = renewedCodes(s.written()).at(-1)!;
  for (const old of [s.initialCode, first[0]!.code])
    assert.equal((await pairBrowser(s.paired.origin, old)).status, 403, "only the last code is valid");
  assert.equal((await pairBrowser(s.paired.origin, last.code)).status, 303);
});

test("ten bad attempts bring a new code after 30 minutes and not before, and it starts a new count", async (t) => {
  const s = await start(t);
  s.renew(openPrivate(t, s.outputFile));
  const bad = async () => {
    const reply = await pairBrowser(s.paired.origin, randomBytes(32).toString("base64url"));
    assert.equal(reply.status, 403);
  };
  for (let i = 0; i < 10; i++) await bad();
  assert.equal((await pairBrowser(s.paired.origin, s.initialCode)).status, 403, "the limit was reached");
  await s.moreChecks();
  assert.equal(PAIRING_LOCKOUT_MS, 30 * 60_000);
  s.advance(PAIRING_LOCKOUT_MS - 1);
  await s.moreChecks();
  assert.equal(s.written(), "", "no code before the lockout ends");

  s.advance(1);
  await until(() => s.written() !== "", "renewed code");
  for (let i = 0; i < 9; i++) await bad();
  const [renewed] = renewedCodes(s.written());
  assert.equal((await pairBrowser(s.paired.origin, renewed!.code)).status, 303, "nine failures leave one attempt");
  s.advance(PAIRING_LOCKOUT_MS);
  assert.equal(await s.paired.renewExpiredPairing(() => true), null, "the tenth attempt paired, so no code follows");
});

test("ten bad attempts near the end of a code do not delay the next one", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS - 60_000);
  for (let i = 0; i < 10; i++)
    assert.equal((await pairBrowser(s.paired.origin, randomBytes(32).toString("base64url"))).status, 403);
  s.advance(60_000 - 1);
  assert.equal(s.paired.pairingRenewal(), "waiting");
  s.advance(1);
  assert.equal(s.paired.pairingRenewal(), "due");
});

test("renewal never resumes after the 30-day session ends", async (t) => {
  const s = await start(t);
  const reply = await pairBrowser(s.paired.origin, s.initialCode);
  assert.equal(reply.status, 303);
  s.advance(OPERATOR_SESSION_TTL_MS + PAIRING_CODE_TTL_MS);
  assert.equal((await s.session(cookieOf(reply))).status, 403, "the session has ended");
  assert.equal(await s.paired.renewExpiredPairing(() => true), null);
  s.renew(openPrivate(t, s.outputFile));
  await until(() => s.checks() > 0, "first check");
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 10));
  assert.equal(s.checks(), 1, "the interval has ended");
  assert.equal(s.written(), "");

  // A code requested at a terminal later must not restart it either.
  await s.paired.reissuePairing();
  s.advance(PAIRING_CODE_TTL_MS);
  assert.equal(await s.paired.renewExpiredPairing(() => true), null);
});

/** A refused output must leave the service without a new code, not merely hide it. */
async function assertRefused(s: Awaited<ReturnType<typeof start>>, fd: number, name: string) {
  const before = s.checks();
  const stop = s.renew(fd);
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 10));
  assert.equal(s.checks(), before, `${name} started a renewal timer`);
  stop();
  assert.equal(s.paired.pairingRenewal(), "due", `${name}: no code was issued`);
  assert.equal((await fetch(s.paired.origin + "/")).status, 403, name);
  assert.deepEqual(s.errors, [], name);
}

test("an output that is not one private regular file gets no code", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS);

  const nullFd = openSync("/dev/null", "w");
  t.after(() => closeSync(nullFd));
  await assertRefused(s, nullFd, "/dev/null");

  // A socket, as the journal gives a service.
  const received: Buffer[] = [];
  const server = createServer((peer) => peer.on("data", (bytes) => received.push(bytes)));
  server.listen(join(s.root, "journal.sock"));
  await once(server, "listening");
  const socket = connect(join(s.root, "journal.sock"));
  await once(socket, "connect");
  t.after(() => { socket.destroy(); server.close(); });
  await assertRefused(s, (socket as Socket & { _handle: { fd: number } })._handle.fd, "socket");

  const child = spawn("cat", { stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => child.kill());
  child.stdout.on("data", (bytes) => received.push(bytes));
  await assertRefused(s, (child.stdin as unknown as { _handle: { fd: number } })._handle.fd, "pipe");
  assert.equal(Buffer.concat(received).length, 0);

  const fd = openPrivate(t, s.outputFile);
  for (const mode of [0o640, 0o604, 0o644, 0o700]) {
    chmodSync(s.outputFile, mode);
    await assertRefused(s, fd, mode.toString(8));
  }
  chmodSync(s.outputFile, 0o600);
  linkSync(s.outputFile, s.outputFile + ".second");
  await assertRefused(s, fd, "second name");
  unlinkSync(s.outputFile + ".second");
  const uid = process.getuid!();
  const getuid = process.getuid;
  process.getuid = () => uid + 1;
  try {
    await assertRefused(s, fd, "another owner");
  } finally {
    process.getuid = getuid;
  }
  assert.equal(s.written(), "");

  s.renew(fd);
  await until(() => s.written() !== "", "code once the file is private again");
  assert.equal(renewedCodes(s.written()).length, 1);
});

test("a deleted output file gets no code, also when it is deleted during the lease check", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS);
  const fd = openPrivate(t, s.outputFile);
  const gate = createGate("renewal lease");
  s.setLease(() => gate.wait());
  const stop = s.renew(fd);
  await gate.awaitEntered();
  unlinkSync(s.outputFile);
  s.setLease(async () => {});
  gate.release();
  const atDeletion = s.checks();
  await until(() => s.checks() > atDeletion, "recheck after deletion");
  const after = s.checks();
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 10));
  assert.equal(s.checks(), after, "a deleted output file ends renewal");
  stop();
  await assertRefused(s, fd, "deleted");
  assert.equal(readFileSync(`/proc/self/fd/${fd}`, "utf8"), "");
});

test("stopping during the lease check ends the interval, and the late check issues and writes nothing", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS);
  for (const outcome of ["held", "lost"] as const) {
    const gate = createGate("renewal lease");
    let settled = false;
    s.setLease(async () => {
      await gate.wait();
      settled = true;
      assert(outcome === "held", "lease lost");
    });
    const stop = s.renew(openPrivate(t, s.outputFile));
    await gate.awaitEntered();
    stop();
    stop();
    const before = s.checks();
    gate.release();
    await until(() => settled, "late lease check");
    await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 10));
    assert.equal(s.checks(), before, "no check after stop");
    assert.equal(s.paired.pairingRenewal(), "due", "no code was issued");
    assert.equal(s.written(), "");
    assert.deepEqual(s.errors, []);
  }
  s.setLease(async () => {});
  await s.paired.close();
  assert.equal(await s.paired.renewExpiredPairing(() => true), null);
});

test("a lease failure is reported once without a code, and renewal continues when the lease is held again", async (t) => {
  const s = await start(t);
  s.advance(PAIRING_CODE_TTL_MS);
  s.setLease(async () => { throw new Error(`lease lost ${s.initialCode}`); });
  s.renew(openPrivate(t, s.outputFile));
  await until(() => s.errors.length > 0, "error text");
  await s.moreChecks();
  assert.equal(s.errors.length, 1, "repeated failures are not repeated in the log");
  assert(!s.errors[0]!.includes(s.initialCode));
  assert.equal(s.written(), "");
  s.setLease(async () => {});
  await until(() => s.written() !== "", "renewed code");
  const [renewed] = renewedCodes(s.written());
  assert(!s.errors.join("").includes(renewed!.code));
});

/** A clean stop reports the time of each step in one line, and nothing else. */
function onlyStopLine(stderr: string) {
  assert.match(
    stderr,
    /^\{"event":"web2-service-stop","ms":\{"renewal":\d+,"ingress":\d+,"setup":\d+,"renderer":\d+,"telegram":\d+,"speech":\d+,"storage":\d+,"control":\d+\}\}\n$/,
  );
}

/** Runs the real service entry with the given stdout. */
async function service(t: TestContext, stdout: (root: string) => number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wizard-pairing-service-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [front, inner] = await availablePorts(2);
  const fd = stdout(root);
  const child = spawn(
    process.execPath,
    [new URL("./fixtures/pairing-renewal-service.ts", import.meta.url).pathname, root, String(front), String(inner), String(CHECK_MS)],
    { stdio: ["ignore", fd, "pipe", "ipc"] },
  );
  closeSync(fd);
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (text) => { stderr += text; });
  const messages: Array<Record<string, unknown>> = [];
  child.on("message", (message) => messages.push(message as Record<string, unknown>));
  const origin = `http://127.0.0.1:${front}`;
  const form = async () => (await fetch(origin + "/").catch(() => null))?.status;
  const deadline = performance.now() + 20_000;
  while ((await form()) !== 200) {
    assert(performance.now() < deadline && child.exitCode === null, `service did not start: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return {
    origin, form,
    async tell(message: { advance?: number; holdLease?: boolean }) {
      const count = messages.filter((m) => m.applied).length;
      child.send(message);
      await until(() => messages.filter((m) => m.applied).length > count, "child reply");
    },
    leaseWaiting: () => messages.some((m) => m.leaseWaiting),
    async stop() {
      child.kill("SIGTERM");
      return withTimeout(exited, "service exit");
    },
    stderr: () => stderr,
  };
}

test("the detached service renews into its private stdout until pairing, then stops cleanly", { timeout: 60_000 }, async (t) => {
  let output = "";
  const s = await service(t, (root) => openSync((output = join(root, "stdout")), "w", 0o600));
  const written = () => readFileSync(output, "utf8");
  await until(() => written().endsWith("\n"), "initial output");
  const initial = written();
  assert.match(initial, /\nPrivate pairing code: [A-Za-z0-9_-]{43}\n$/);
  // The owner only opens a link: the same code, after #, on the line before.
  const links = () => written().split("\n").filter((line) => line.startsWith("Then open "));
  assert.deepEqual(links(), [`Then open ${s.origin}/#${/code: (\S+)\n$/.exec(initial)![1]}`]);
  await s.tell({ advance: PAIRING_CODE_TTL_MS });
  await until(() => written() !== initial, "renewed code");
  assert(written().startsWith(initial));
  const [renewed] = renewedCodes(written());
  assert.equal(links().at(-1), `Then open ${s.origin}/#${renewed!.code}`);
  assert.equal((await pairBrowser(s.origin, renewed!.code)).status, 303);
  const settled = written();
  await s.tell({ advance: OPERATOR_SESSION_TTL_MS + PAIRING_CODE_TTL_MS });
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 20));
  assert.equal(written(), settled, "no code after pairing");
  // Exit by itself, and not by the signal, shows that no interval remains.
  assert.deepEqual(await s.stop(), [0, null]);
  onlyStopLine(s.stderr());
});

test("the service stops cleanly while renewal waits for the lease", { timeout: 60_000 }, async (t) => {
  let output = "";
  const s = await service(t, (root) => openSync((output = join(root, "stdout")), "w", 0o600));
  await until(() => readFileSync(output, "utf8").endsWith("\n"), "initial output");
  const initial = readFileSync(output, "utf8");
  await s.tell({ holdLease: true, advance: PAIRING_CODE_TTL_MS });
  await until(s.leaseWaiting, "renewal lease check");
  assert.deepEqual(await s.stop(), [0, null]);
  assert.equal(readFileSync(output, "utf8"), initial);
  onlyStopLine(s.stderr());
});

test("a permanent service with stdout on /dev/null never issues a replacement", { timeout: 60_000 }, async (t) => {
  const s = await service(t, () => openSync("/dev/null", "w"));
  await s.tell({ advance: PAIRING_CODE_TTL_MS });
  await new Promise((resolve) => setTimeout(resolve, CHECK_MS * 20));
  assert.equal(await s.form(), 403);
  assert.deepEqual(await s.stop(), [0, null]);
  onlyStopLine(s.stderr());
});
