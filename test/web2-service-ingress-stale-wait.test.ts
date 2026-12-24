import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  isTransientStaleSafeIngressError,
  waitForCommunityIngress,
  type CommunityIngressWaitObservation,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";
import {
  DEFAULT_STALE_SAFE_MAX_WAIT_MS,
  DEFAULT_STALE_SAFE_POLL_MS,
} from "../deploy/linux/web2-launch.ts";
import {
  isStaleSafeError,
  WEB2_STALE_SAFE_MAX_WAIT_MS,
  WEB2_STALE_SAFE_POLL_INTERVAL_MS,
  WEB2_STALE_SAFE_WAITING_CODE,
} from "../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingInputs } from "../deploy/linux/web2-runtime-binding.ts";
import {
  isTransientStaleSafeServiceError,
  runWeb2ServiceCli,
  waitForFreshWeb2ServiceResume,
  Web2ServiceStartupFailure,
  WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS,
  WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS,
  type Web2ServiceStaleSafeWaitEvent,
  type Web2ServiceStaleSafeWaitOptions,
} from "../deploy/linux/web2-service.ts";
import { CommunityError } from "../packages/community/common.ts";

const execFileAsync = promisify(execFile);

function staleCausedError(code: string, status = 503): CommunityError {
  const error = new CommunityError(code, status);
  error.cause = {
    reason: "safe_block_stale",
    evaluatedAt: 200n,
    safeBlockAgeSeconds: 121n,
  };
  return error;
}

const STALE_CAUSED_CODES = [
  "install_safe_view_unavailable",
  "install_directory_unavailable",
  "install_authority_expired_during_read",
] as const;

interface BootstrapStubState {
  retainedCalls: number;
  createInstallationCalls: number;
  resumeCalls: number;
  shutdownCalls: number;
  receivedScopes: unknown[];
  onRetained: (scope: unknown) => Promise<Record<string, unknown> | null>;
  onResumeOriginal: (scope: unknown) => Promise<void>;
}

const BOOTSTRAP_STUB_KEY = "__pirateC5bBootstrapStubs";

function bootstrapStubRegistry(): Map<string, BootstrapStubState> {
  const g = globalThis as Record<string, unknown>;
  let map = g[BOOTSTRAP_STUB_KEY] as Map<string, BootstrapStubState> | undefined;
  if (!map) {
    map = new Map();
    g[BOOTSTRAP_STUB_KEY] = map;
  }
  return map;
}

async function loadStubbedWeb2Service(
  t: TestContext,
  tag: string,
  state: BootstrapStubState,
) {
  const registry = bootstrapStubRegistry();
  registry.set(tag, state);
  t.after(() => {
    registry.delete(tag);
  });

  const serviceUrl = new URL(
    `../deploy/linux/web2-service.ts?c5b=${encodeURIComponent(tag)}`,
    import.meta.url,
  );
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === serviceUrl.href) {
        if (specifier === "./web2-runtime-binding.ts") {
          const source = `
            const state = globalThis[${JSON.stringify(BOOTSTRAP_STUB_KEY)}].get(${JSON.stringify(tag)});
            export const createInstalledArtifactVerificationScope = () => ({ kind: "stub-scope" });
            export const optionalWeb2Record = async () => null;
            export const createWeb2RuntimeBinder = async () => ({
              async retained(_fence, _opts, scope) {
                state.retainedCalls++;
                return state.onRetained(scope);
              },
              async checkReselection() { throw new Error("unused"); },
              async bind() { throw new Error("unused"); },
            });
          `;
          return {
            shortCircuit: true,
            url: "data:text/javascript," + encodeURIComponent(source),
          };
        }
        if (specifier === "./web2-local-installation.ts") {
          const source = `
            const state = globalThis[${JSON.stringify(BOOTSTRAP_STUB_KEY)}].get(${JSON.stringify(tag)});
            export const createWeb2Installation = async () => {
              state.createInstallationCalls++;
              return {
                async resumeOriginal(scope) {
                  state.resumeCalls++;
                  state.receivedScopes.push(scope);
                  return state.onResumeOriginal(scope);
                },
                async close() {},
                async shutdownService() {
                  state.shutdownCalls++;
                },
              };
            };
          `;
          return {
            shortCircuit: true,
            url: "data:text/javascript," + encodeURIComponent(source),
          };
        }
      }
      return next(specifier, context);
    },
  });
  t.after(() => {
    hooks.deregister();
  });

  return (await import(
    serviceUrl.href
  )) as typeof import("../deploy/linux/web2-service.ts");
}

function makeStubBindingInputs(
  bindingDirectory: string,
  assertHeld: () => Promise<void>,
): Web2RuntimeBindingInputs {
  return {
    policy: {
      body: {
        bindingDirectory,
      },
    },
    lease: {
      installationId: "c5b-test-installation",
      assertHeld,
    },
  } as unknown as Web2RuntimeBindingInputs;
}

async function createUpstreamFixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c5b-ingress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "config", "data"]) {
    await mkdir(join(root, name), { mode: 0o700 });
  }

  const keyPath = join(root, "trusted.key");
  const certPath = join(root, "trusted.pem");
  await execFileAsync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=upstream.test",
      "-addext",
      "subjectAltName=DNS:upstream.test",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, maxBuffer: 65_536 },
  );
  const trusted = {
    key: await readFile(keyPath),
    cert: await readFile(certPath),
    path: certPath,
  };

  let requestCount = 0;
  let responder: () => { status: number; body: Record<string, unknown> } = () => ({
    status: 503,
    body: { error: "booting" },
  });

  const upstream = createHttpsServer(
    { key: trusted.key, cert: trusted.cert },
    (req, res) => {
      requestCount++;
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/public/community") {
        const reply = responder();
        res.writeHead(reply.status).end(JSON.stringify(reply.body));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not_found" }));
    },
  );
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        upstream.close((error) => (error ? reject(error) : resolve())),
      ),
  );

  const address = upstream.address();
  assert(address && typeof address !== "string");

  const holder = await processIdentity(process.pid);
  assert(holder);
  const lease = await acquireOperation(
    join(root, "control"),
    "ingress-stale-wait",
    "ingress-stale-wait-fixture",
    {},
    holder.pidNamespace,
  );

  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: "https://community.test:443",
    upstream: `https://127.0.0.1:${address.port}`,
    upstreamServerName: "upstream.test",
    upstreamCaFile: trusted.path,
    upstreamCaSha256: hash(trusted.cert),
    executable: "/usr/bin/true",
    executableSha256: "0".repeat(64),
    configurationFile: join(root, "config", "Caddyfile"),
    dataDirectory: join(root, "data"),
    httpPort: 80,
    httpsPort: 443,
    tls: { kind: "local-fixture-ca" },
  };

  return {
    ingress,
    lease,
    requests: () => requestCount,
    setResponder: (
      next: () => { status: number; body: Record<string, unknown> },
    ) => {
      responder = next;
    },
  };
}

test("stale-safe error classifiers match only HTTP 503 web2_safe_block_stale or cause.reason safe_block_stale and share the 600_000ms cap", () => {
  assert.equal(WEB2_STALE_SAFE_POLL_INTERVAL_MS, 5_000);
  assert.equal(WEB2_STALE_SAFE_MAX_WAIT_MS, 600_000);
  assert.equal(DEFAULT_STALE_SAFE_POLL_MS, 5_000);
  assert.equal(DEFAULT_STALE_SAFE_MAX_WAIT_MS, 600_000);
  assert.equal(WEB2_SERVICE_STALE_SAFE_POLL_INTERVAL_MS, 5_000);
  assert.equal(WEB2_SERVICE_STALE_SAFE_MAX_WAIT_MS, 600_000);

  const explicit = new CommunityError("web2_safe_block_stale", 503);
  const explicitStatusCode = Object.assign(new Error("web2_safe_block_stale"), {
    statusCode: 503,
    code: "web2_safe_block_stale",
  });
  for (const ok of [
    explicit,
    explicitStatusCode,
    ...STALE_CAUSED_CODES.map((code) => staleCausedError(code)),
    Object.assign(new Error("install_directory_unavailable"), {
      statusCode: 503,
      code: "install_directory_unavailable",
      cause: { reason: "safe_block_stale" },
    }),
  ]) {
    assert.equal(isStaleSafeError(ok), true);
    assert.equal(isTransientStaleSafeServiceError(ok), true);
    assert.equal(isTransientStaleSafeIngressError(ok), true);
  }

  for (const nonStale of [
    // Non-stale ambiguous 503 codes without cause.reason === "safe_block_stale" must fail closed.
    new CommunityError("install_directory_unavailable", 503),
    new CommunityError("install_safe_view_unavailable", 503),
    new CommunityError("install_authority_expired_during_read", 503),
    new CommunityError("web2_activation_directory_unavailable", 503),
    new CommunityError("safe_block_stale", 503),
    // Wrong HTTP status even with stale code or stale cause.
    new CommunityError("web2_safe_block_stale", 403),
    new CommunityError("web2_safe_block_stale", 409),
    staleCausedError("install_directory_unavailable", 403),
    staleCausedError("install_directory_unavailable", 409),
    Object.assign(new Error("install_directory_unavailable"), {
      cause: { reason: "safe_block_stale" },
    }),
    // Other terminal errors and non-objects.
    new CommunityError("original_web2_runtime_unavailable", 503),
    new CommunityError("install_posts_source_changed", 503),
    new CommunityError("install_chain_reorganized", 503),
    new CommunityError("install_current_authority_changed", 409),
    new CommunityError("original_authority_revoked", 403),
    new Error("original_authority_revoked"),
    null,
    undefined,
    "web2_safe_block_stale",
  ]) {
    assert.equal(isStaleSafeError(nonStale), false);
    assert.equal(isTransientStaleSafeServiceError(nonStale), false);
    assert.equal(isTransientStaleSafeIngressError(nonStale), false);
  }
});

test("waitForFreshWeb2ServiceResume waits with injected clock, bounds deadline, cancels, and fails closed", async () => {
  // 1. Waits through transient stale-safe 503 errors and recovers once fresh.
  let clock = 1_000;
  let attempts = 0;
  let heldChecks = 0;
  const waits: Web2ServiceStaleSafeWaitEvent[] = [];
  const sleepDurations: number[] = [];

  const recovered = await waitForFreshWeb2ServiceResume(
    async () => {
      attempts++;
      if (attempts === 1) {
        throw staleCausedError("install_safe_view_unavailable");
      }
      if (attempts === 2) {
        throw new CommunityError("web2_safe_block_stale", 503);
      }
      return "fresh-proof";
    },
    {
      pollIntervalMs: 5_000,
      maxWaitMs: 12_000,
      nowMs: () => clock,
      sleep: async (ms) => {
        sleepDurations.push(ms);
        clock += ms;
      },
      assertHeld: async () => {
        heldChecks++;
      },
      onWait: (event) => {
        waits.push(event);
      },
    },
  );
  assert.equal(recovered, "fresh-proof");
  assert.equal(attempts, 3);
  assert.equal(heldChecks, 3);
  assert.deepEqual(sleepDurations, [5_000, 5_000]);
  assert.equal(waits.length, 2);
  assert.equal(waits[0]!.delayMs, 5_000);
  assert.equal(waits[1]!.remainingMs, 7_000);

  // 2. Stops at maxWaitMs deadline when perpetually stale with named waiting state 503 web2_waiting_network_confirmation.
  clock = 0;
  attempts = 0;
  const boundedSleeps: number[] = [];
  await assert.rejects(
    waitForFreshWeb2ServiceResume(
      async () => {
        attempts++;
        throw staleCausedError("install_directory_unavailable");
      },
      {
        pollIntervalMs: 5_000,
        maxWaitMs: 12_000,
        nowMs: () => clock,
        sleep: async (ms) => {
          boundedSleeps.push(ms);
          clock += ms;
        },
      },
    ),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.deepEqual(error.cause, {
        reason: "safe_block_stale",
        waitedMs: 12_000,
        budgetMs: 12_000,
        lastCode: "install_directory_unavailable",
      });
      return true;
    },
  );
  assert.deepEqual(boundedSleeps, [5_000, 5_000, 2_000]);
  assert.equal(attempts, 4);

  // 3. Cancels cleanly on AbortSignal mid-wait with zero extra attempts.
  const controller = new AbortController();
  attempts = 0;
  await assert.rejects(
    waitForFreshWeb2ServiceResume(
      async () => {
        attempts++;
        throw staleCausedError("install_directory_unavailable");
      },
      {
        pollIntervalMs: 5_000,
        maxWaitMs: 60_000,
        signal: controller.signal,
        sleep: async (_ms, signal) => {
          controller.abort(new Error("service_shutdown_requested"));
          signal?.throwIfAborted();
        },
      },
    ),
    /service_shutdown_requested/,
  );
  assert.equal(attempts, 1);

  // 4. Stops immediately with zero retry when assertHeld fails after sleep.
  attempts = 0;
  heldChecks = 0;
  await assert.rejects(
    waitForFreshWeb2ServiceResume(
      async () => {
        attempts++;
        throw staleCausedError("install_authority_expired_during_read");
      },
      {
        pollIntervalMs: 100,
        maxWaitMs: 10_000,
        sleep: async () => {},
        assertHeld: async () => {
          heldChecks++;
          if (heldChecks === 2) throw new Error("lease_lost_while_waiting");
        },
      },
    ),
    /lease_lost_while_waiting/,
  );
  assert.equal(attempts, 1);
  assert.equal(heldChecks, 2);

  // 5. Fails closed immediately with zero retry on non-stale 503, revocation, or config drift.
  for (const fatal of [
    new CommunityError("install_directory_unavailable", 503),
    new CommunityError("install_safe_view_unavailable", 503),
    new CommunityError("web2_activation_directory_unavailable", 503),
    new CommunityError("install_current_authority_changed", 409),
    new CommunityError("original_authority_revoked", 403),
    new CommunityError("install_posts_source_changed", 503),
  ]) {
    let calls = 0;
    let slept = 0;
    await assert.rejects(
      waitForFreshWeb2ServiceResume(
        async () => {
          calls++;
          throw fatal;
        },
        {
          pollIntervalMs: 100,
          maxWaitMs: 10_000,
          sleep: async () => {
            slept++;
          },
        },
      ),
      (err) => err === fatal,
    );
    assert.equal(calls, 1);
    assert.equal(slept, 0);
  }
});

test("waitForFreshWeb2ServiceResume works with real referenced timer and cancels cleanly", { timeout: 10_000 }, async () => {
  let attempts = 0;
  const started = Date.now();
  const result = await waitForFreshWeb2ServiceResume(
    async () => {
      attempts++;
      if (attempts <= 2) {
        throw staleCausedError("install_safe_view_unavailable");
      }
      return "real-timer-recovered";
    },
    {
      pollIntervalMs: 20,
      maxWaitMs: 2_000,
    },
  );
  assert.equal(result, "real-timer-recovered");
  assert.equal(attempts, 3);
  assert(Date.now() - started >= 30, "real timer must actually wait between attempts");

  const abortController = new AbortController();
  let abortedAttempts = 0;
  setTimeout(() => abortController.abort(new Error("real_timer_abort")), 25);
  await assert.rejects(
    waitForFreshWeb2ServiceResume(
      async () => {
        abortedAttempts++;
        throw new CommunityError("web2_safe_block_stale", 503);
      },
      {
        pollIntervalMs: 500,
        maxWaitMs: 5_000,
        signal: abortController.signal,
      },
    ),
    /real_timer_abort/,
  );
  assert.equal(abortedAttempts, 1);
});

test("createWeb2BootstrapInstallation resumeOriginal waits through stale-safe 503, preserves scope, and fails closed", { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "c5b-bootstrap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Injected clock recovery + scope preservation.
  let clock = 0;
  const waitLog: Web2ServiceStaleSafeWaitEvent[] = [];
  let leaseChecks = 0;
  const stub1: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      if (stub1.resumeCalls <= 2) {
        throw staleCausedError("install_safe_view_unavailable");
      }
    },
  };
  const serviceMod1 = await loadStubbedWeb2Service(t, "injected-clock", stub1);
  const startupScope = { kind: "startup-scope-marker" } as never;
  const inst1 = await serviceMod1.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {
      leaseChecks++;
    }),
    dir,
    undefined,
    undefined,
    {
      pollIntervalMs: 5_000,
      maxWaitMs: 30_000,
      nowMs: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      onWait: (event) => waitLog.push(event),
    } satisfies Web2ServiceStaleSafeWaitOptions,
  );
  await inst1.resumeOriginal(startupScope);
  assert.equal(stub1.resumeCalls, 3);
  assert.equal(stub1.retainedCalls, 3);
  assert.equal(stub1.createInstallationCalls, 1);
  assert.equal(leaseChecks, 3);
  assert.equal(waitLog.length, 2);
  assert.deepEqual(stub1.receivedScopes, [
    startupScope,
    startupScope,
    startupScope,
  ]);
  await inst1.shutdownService();
  assert.equal(stub1.shutdownCalls, 1);

  // 2. Short real timer recovery without injected sleep.
  const stub2: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      if (stub2.resumeCalls === 1) {
        throw new CommunityError("web2_safe_block_stale", 503);
      }
    },
  };
  const serviceMod2 = await loadStubbedWeb2Service(t, "real-timer", stub2);
  const inst2 = await serviceMod2.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {}),
    dir,
    undefined,
    undefined,
    { pollIntervalMs: 20, maxWaitMs: 2_000 },
  );
  await inst2.resumeOriginal();
  assert.equal(stub2.resumeCalls, 2);
  await inst2.shutdownService();

  // 3. Lease loss after sleep stops immediately with zero extra resume attempts.
  let lease3Checks = 0;
  const stub3: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      throw staleCausedError("install_safe_view_unavailable");
    },
  };
  const serviceMod3 = await loadStubbedWeb2Service(t, "lease-loss", stub3);
  const inst3 = await serviceMod3.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {
      lease3Checks++;
      if (lease3Checks === 2) throw new Error("operation_lease_lost");
    }),
    dir,
    undefined,
    undefined,
    { pollIntervalMs: 10, maxWaitMs: 2_000, sleep: async () => {} },
  );
  await assert.rejects(inst3.resumeOriginal(), /operation_lease_lost/);
  assert.equal(stub3.resumeCalls, 1);
  assert.equal(lease3Checks, 2);
  await inst3.shutdownService();

  // 4. Revocation / drift fails closed immediately with zero retry.
  const stub4: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      throw new CommunityError("install_current_authority_changed", 409);
    },
  };
  const serviceMod4 = await loadStubbedWeb2Service(t, "revocation", stub4);
  const inst4 = await serviceMod4.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {}),
    dir,
    undefined,
    undefined,
    { pollIntervalMs: 10, maxWaitMs: 2_000, sleep: async () => {} },
  );
  await assert.rejects(
    inst4.resumeOriginal(),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.status === 409 &&
      error.code === "install_current_authority_changed",
  );
  assert.equal(stub4.resumeCalls, 1);
  await inst4.shutdownService();

  // 5. AbortSignal cancels waiting resumeOriginal cleanly.
  const abortController = new AbortController();
  const stub5: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      throw staleCausedError("install_directory_unavailable");
    },
  };
  const serviceMod5 = await loadStubbedWeb2Service(t, "abort-signal", stub5);
  const inst5 = await serviceMod5.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {}),
    dir,
    abortController.signal,
    undefined,
    { pollIntervalMs: 500, maxWaitMs: 5_000 },
  );
  setTimeout(() => abortController.abort(new Error("sigterm_abort")), 25);
  await assert.rejects(inst5.resumeOriginal(), /sigterm_abort/);
  assert.equal(stub5.resumeCalls, 1);
  await inst5.shutdownService();
});

test("waitForCommunityIngress waits and recovers on transient stale-safe 503 before probe", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "81".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));

  let checks = 0;
  let observed: CommunityIngressWaitObservation | undefined;
  const ready = await waitForCommunityIngress(
    f.ingress,
    communityId,
    async () => {
      await f.lease.assertHeld();
      checks++;
      if (checks === 1) {
        throw staleCausedError("install_safe_view_unavailable");
      }
      if (checks === 2) {
        throw new CommunityError("web2_safe_block_stale", 503);
      }
    },
    undefined,
    {
      waitBudget: { startupWaitMs: 5_000 },
      observe: (obs) => {
        observed = obs;
      },
    },
  );

  assert.equal(ready.outcome, "ready");
  assert.equal(ready.last?.class, "ready");
  assert.equal(ready.attempts, 1);
  assert.equal(f.requests(), 1, "must not probe upstream while pre-probe authority is stale");
  assert.equal(ready.timing.assertCurrentCalls, 4);
  assert(ready.timing.sleepMs > 0, "must record sleepMs while waiting for freshness");
  assert(ready.timing.firstTlsMs !== null);
  assert(ready.timing.firstHttpMs !== null);
  assert.deepEqual(ready, observed);
});

test("waitForCommunityIngress waits and recovers on transient stale-safe 503 after probe without marking ready early", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "82".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));

  let checks = 0;
  const observations: CommunityIngressWaitObservation[] = [];
  const ready = await waitForCommunityIngress(
    f.ingress,
    communityId,
    async () => {
      await f.lease.assertHeld();
      checks++;
      // Call 1: pre-probe #1 (fresh), Call 2: post-probe #1 (stale)
      // Call 3: pre-probe #2 (fresh), Call 4: post-probe #2 (stale)
      // Call 5: pre-probe #3 (fresh), Call 6: post-probe #3 (fresh)
      if (checks === 2) {
        throw staleCausedError("install_authority_expired_during_read");
      }
      if (checks === 4) {
        throw staleCausedError("install_directory_unavailable");
      }
    },
    undefined,
    {
      waitBudget: { startupWaitMs: 5_000 },
      observe: (obs) => {
        observations.push(obs);
      },
    },
  );

  assert.equal(observations.length, 1, "must never call finish/observe early");
  assert.equal(ready.outcome, "ready");
  assert.equal(ready.last?.class, "ready");
  assert.equal(ready.attempts, 3, "must re-probe upstream until post-probe checkCurrent succeeds");
  assert.equal(f.requests(), 3);
  assert.equal(ready.timing.assertCurrentCalls, 6);
  assert(ready.timing.sleepMs > 0);
  assert(ready.timing.probeMs >= 0);
  assert(ready.timing.assertCurrentMs >= 0);
  assert(ready.timing.firstTlsMs !== null);
  assert(ready.timing.firstHttpMs !== null);
});

test("waitForCommunityIngress stops at waitBudget deadline with named waiting state when perpetually stale and resumes cleanly once fresh", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "83".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));

  // 1. Perpetually stale before probe -> outcome 'waiting_network_confirmation' + 503 web2_waiting_network_confirmation.
  let preObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
        throw staleCausedError("install_safe_view_unavailable");
      },
      undefined,
      {
        waitBudget: { startupWaitMs: 450 },
        observe: (obs) => {
          preObs = obs;
        },
      },
    ),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.equal(
        (error.cause as { reason?: unknown } | undefined)?.reason,
        "safe_block_stale",
      );
      return true;
    },
  );
  assert(preObs);
  assert.equal(preObs.outcome, "waiting_network_confirmation");
  assert.equal(preObs.last?.class, "safe_block_stale");
  assert.equal(preObs.last?.errorCode, "install_safe_view_unavailable");
  assert.equal(preObs.attempts, 0);
  assert.equal(f.requests(), 0);
  assert(preObs.timing.assertCurrentCalls >= 2);
  assert(preObs.timing.sleepMs > 0);

  // 2. Perpetually stale after probe (never marks ready) -> outcome 'waiting_network_confirmation'.
  let postChecks = 0;
  let postObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
        postChecks++;
        if (postChecks % 2 === 0) {
          throw new CommunityError("web2_safe_block_stale", 503);
        }
      },
      undefined,
      {
        waitBudget: { startupWaitMs: 450 },
        observe: (obs) => {
          postObs = obs;
        },
      },
    ),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.equal(
        (error.cause as { reason?: unknown } | undefined)?.reason,
        "safe_block_stale",
      );
      return true;
    },
  );
  assert(postObs);
  assert.equal(postObs.outcome, "waiting_network_confirmation");
  assert.equal(postObs.last?.class, "safe_block_stale");
  assert.equal(postObs.last?.errorCode, "web2_safe_block_stale");
  assert(postObs.attempts >= 1);
  assert(postObs.timing.sleepMs > 0);

  // 3. Once safe advances, next waitForCommunityIngress call succeeds cleanly.
  const resumed = await waitForCommunityIngress(
    f.ingress,
    communityId,
    async () => {
      await f.lease.assertHeld();
    },
    undefined,
    { waitBudget: { startupWaitMs: 5_000 } },
  );
  assert.equal(resumed.outcome, "ready");
});

test("waitForCommunityIngress fails closed immediately with zero retry on revocation, 403, or 409", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "84".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));

  // 1. Before probe: 403 revocation.
  let preChecks = 0;
  let preObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
        preChecks++;
        throw new CommunityError("original_authority_revoked", 403);
      },
      undefined,
      {
        waitBudget: { startupWaitMs: 5_000 },
        observe: (obs) => {
          preObs = obs;
        },
      },
    ),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.status === 403 &&
      error.code === "original_authority_revoked",
  );
  assert.equal(preChecks, 1);
  assert.equal(f.requests(), 0);
  assert(preObs);
  assert.equal(preObs.outcome, "error");
  assert.equal(preObs.timing.assertCurrentCalls, 1);
  assert.equal(preObs.timing.sleepMs, 0);

  // 2. After probe: 409 authority drift.
  let postChecks = 0;
  let postObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
        postChecks++;
        if (postChecks === 2) {
          throw new CommunityError("install_current_authority_changed", 409);
        }
      },
      undefined,
      {
        waitBudget: { startupWaitMs: 5_000 },
        observe: (obs) => {
          postObs = obs;
        },
      },
    ),
    (error: unknown) =>
      error instanceof CommunityError &&
      error.status === 409 &&
      error.code === "install_current_authority_changed",
  );
  assert.equal(postChecks, 2);
  assert.equal(f.requests(), 1);
  assert(postObs);
  assert.equal(postObs.outcome, "error");
  assert.equal(postObs.timing.assertCurrentCalls, 2);
  assert.equal(postObs.timing.sleepMs, 0);

  // 3. Non-stale ambiguous 503 codes (no cause.reason:'safe_block_stale') fail closed with zero retry.
  for (const code of [
    "install_directory_unavailable",
    "install_safe_view_unavailable",
    "web2_activation_directory_unavailable",
  ]) {
    let nonStaleChecks = 0;
    let nonStaleObs: CommunityIngressWaitObservation | undefined;
    await assert.rejects(
      waitForCommunityIngress(
        f.ingress,
        communityId,
        async () => {
          await f.lease.assertHeld();
          nonStaleChecks++;
          throw new CommunityError(code, 503);
        },
        undefined,
        {
          waitBudget: { startupWaitMs: 5_000 },
          observe: (obs) => {
            nonStaleObs = obs;
          },
        },
      ),
      (error: unknown) =>
        error instanceof CommunityError &&
        error.status === 503 &&
        error.code === code,
    );
    assert.equal(nonStaleChecks, 1, `zero retry for non-stale ${code}`);
    assert(nonStaleObs);
    assert.equal(nonStaleObs.outcome, "error");
    assert.equal(nonStaleObs.timing.assertCurrentCalls, 1);
    assert.equal(nonStaleObs.timing.sleepMs, 0);
  }
});

test("service start and ingress hold age 601-700s then recover, and beyond-600_000ms service wait resumes without repeating installation", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "c5b-600s-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1) Service start: hold safe age 601-660s for 60s (12 x 5s virtual polls), then advance safeTimestamp -> recovers.
  let clockMs = 0;
  let safeTs = 1_000;
  let nowSec = safeTs + 601;
  const stub60s: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      if (nowSec - safeTs > 600) {
        throw staleCausedError("install_safe_view_unavailable");
      }
    },
  };
  const serviceMod60s = await loadStubbedWeb2Service(t, "hold-60s", stub60s);
  const inst60s = await serviceMod60s.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {}),
    dir,
    undefined,
    undefined,
    {
      pollIntervalMs: WEB2_STALE_SAFE_POLL_INTERVAL_MS,
      maxWaitMs: WEB2_STALE_SAFE_MAX_WAIT_MS,
      nowMs: () => clockMs,
      sleep: async (ms) => {
        clockMs += ms;
        nowSec += Math.floor(ms / 1_000);
        if (clockMs >= 60_000) {
          safeTs = nowSec;
        }
      },
    },
  );
  await inst60s.resumeOriginal();
  assert.equal(clockMs, 60_000);
  assert.equal(stub60s.resumeCalls, 13);
  assert.equal(stub60s.createInstallationCalls, 1);
  await inst60s.shutdownService();

  // 2) Service start beyond full 600_000ms budget -> 503 web2_waiting_network_confirmation, then resumes WITHOUT recreating installation.
  let clockBeyondMs = 0;
  let fresh = false;
  const stubBeyond: BootstrapStubState = {
    retainedCalls: 0,
    createInstallationCalls: 0,
    resumeCalls: 0,
    shutdownCalls: 0,
    receivedScopes: [],
    onRetained: async () => ({ planDirectory: dir }),
    onResumeOriginal: async () => {
      if (!fresh) {
        throw staleCausedError("install_directory_unavailable");
      }
    },
  };
  const serviceModBeyond = await loadStubbedWeb2Service(
    t,
    "beyond-600s",
    stubBeyond,
  );
  const instBeyond = await serviceModBeyond.createWeb2BootstrapInstallation(
    makeStubBindingInputs(dir, async () => {}),
    dir,
    undefined,
    undefined,
    {
      nowMs: () => clockBeyondMs,
      sleep: async (ms) => {
        clockBeyondMs += ms;
      },
    },
  );
  await assert.rejects(
    instBeyond.resumeOriginal(),
    (error: unknown) => {
      assert(error instanceof CommunityError);
      assert.equal(error.status, 503);
      assert.equal(error.code, WEB2_STALE_SAFE_WAITING_CODE);
      assert.deepEqual(error.cause, {
        reason: "safe_block_stale",
        waitedMs: 600_000,
        budgetMs: 600_000,
        lastCode: "install_directory_unavailable",
      });
      return true;
    },
  );
  assert.equal(clockBeyondMs, 600_000);
  assert.equal(stubBeyond.createInstallationCalls, 1);

  // Advance safe to fresh -> next resumeOriginal succeeds without repeating createWeb2Installation.
  fresh = true;
  await instBeyond.resumeOriginal();
  assert.equal(
    stubBeyond.createInstallationCalls,
    1,
    "resuming after named waiting state must not recreate installation",
  );
  await instBeyond.shutdownService();

  // 3) Ingress path: hold safe age > 600s across polls then advance safeTimestamp -> recovers to ready.
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "85".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));
  let ingressSafeTs = 1_000;
  let ingressNowSec = ingressSafeTs + 601;
  let ingressPolls = 0;
  const ingressReady = await waitForCommunityIngress(
    f.ingress,
    communityId,
    async () => {
      await f.lease.assertHeld();
      ingressPolls++;
      if (ingressPolls <= 3) {
        ingressNowSec += 20;
        if (ingressNowSec - ingressSafeTs > 600) {
          throw staleCausedError("install_safe_view_unavailable");
        }
      }
      ingressSafeTs = ingressNowSec;
    },
    undefined,
    { waitBudget: { startupWaitMs: 5_000 } },
  );
  assert.equal(ingressReady.outcome, "ready");
  assert(ingressReady.timing.sleepMs > 0);
  assert.equal(f.requests(), 1);
});

test("runWeb2ServiceCli prints terse waiting line and calls exit(1) on stderr completion on exhausted 600s stale-safe wait, and rethrows all other errors untouched", { timeout: 15_000 }, async (t) => {
  // (a) In-process check: exhausted 600s stale-safe wait calls writeStderr then exit(1) in callback.
  let clockMs = 0;
  let capturedStderr = "";
  const exitCodes: number[] = [];
  const events: string[] = [];
  let receivedConfigPath: string | undefined;

  await runWeb2ServiceCli("/var/lib/pirate/web2-local-installation.json", {
    run: async (configPath) => {
      receivedConfigPath = configPath;
      await waitForFreshWeb2ServiceResume(
        async () => {
          throw staleCausedError("install_directory_unavailable");
        },
        {
          nowMs: () => clockMs,
          sleep: async (ms) => {
            clockMs += ms;
          },
        },
      );
    },
    writeStderr: (chunk, onDone) => {
      events.push("write");
      capturedStderr += chunk;
      onDone();
    },
    exit: (code) => {
      events.push(`exit:${code}`);
      exitCodes.push(code);
    },
  });

  assert.equal(receivedConfigPath, "/var/lib/pirate/web2-local-installation.json");
  assert.equal(clockMs, WEB2_STALE_SAFE_MAX_WAIT_MS);
  assert.equal(
    capturedStderr,
    "Waiting for network confirmation; service will retry startup.\n",
  );
  assert.equal(capturedStderr.includes("at "), false, "must not print a stack trace");
  assert.deepEqual(exitCodes, [1]);
  assert.deepEqual(events, ["write", "exit:1"]);

  // (b) Real child process with a referenced open handle (setInterval 60s, NOT unref'd):
  //     proves real default stderr callback + real process.exit(1) terminates promptly with code 1.
  const serviceUrl = new URL("../deploy/linux/web2-service.ts", import.meta.url).href;
  const authorityUrl = new URL(
    "../deploy/linux/web2-profile-authority.ts",
    import.meta.url,
  ).href;
  const childScript = `
    import { runWeb2ServiceCli } from ${JSON.stringify(serviceUrl)};
    import { createStaleSafeWaitingError } from ${JSON.stringify(authorityUrl)};
    setInterval(() => {}, 60_000);
    await runWeb2ServiceCli("/var/lib/pirate/web2-local-installation.json", {
      run: async () => {
        throw createStaleSafeWaitingError({
          waitedMs: 600_000,
          budgetMs: 600_000,
          lastCode: "install_directory_unavailable",
        });
      },
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  });
  let childStderr = "";
  child.stderr.on("data", (chunk: Buffer | string) => {
    childStderr += String(chunk);
  });
  const [exitCode, exitSignal] = (await once(child, "close", {
    signal: AbortSignal.timeout(8_000),
  })) as [number | null, NodeJS.Signals | null];
  assert.equal(exitCode, 1, "child must exit with code 1 despite referenced open handle");
  assert.equal(exitSignal, null);
  assert.equal(
    childStderr,
    "Waiting for network confirmation; service will retry startup.\n",
  );
  assert.equal(childStderr.includes("at "), false);
  assert.equal(childStderr.includes("CommunityError"), false);

  // (c) Non-waiting errors (Web2ServiceStartupFailure, non-stale 503, 409, wrong-status waiting code)
  //     are rethrown untouched with empty stderr and zero exit calls.
  const nonWaitingErrors: unknown[] = [
    new CommunityError("install_directory_unavailable", 503),
    new CommunityError("install_current_authority_changed", 409),
    new Web2ServiceStartupFailure(
      [new Error("startup_failed"), new Error("cleanup_failed")],
      async () => {},
    ),
    new CommunityError(WEB2_STALE_SAFE_WAITING_CODE, 409),
  ];

  for (const terminal of nonWaitingErrors) {
    let stderr = "";
    const codes: number[] = [];
    await assert.rejects(
      runWeb2ServiceCli("/var/lib/pirate/web2-local-installation.json", {
        run: async () => {
          throw terminal;
        },
        writeStderr: (chunk, onDone) => {
          stderr += chunk;
          onDone();
        },
        exit: (code) => {
          codes.push(code);
        },
      }),
      (error: unknown) => error === terminal,
    );
    assert.equal(stderr, "");
    assert.deepEqual(codes, []);
  }
});

// The checks before each question no longer read the chain. Ways this can fail:
// 1. The application stays silent because the safe block is too old, and the
//    wait ends as a plain timeout that nobody waits for again.
// 2. The block was too old, became new just before the end, and the
//    application had no time left to start: again a plain timeout.
// 3. An application that is broken is reported as a network that is slow.
// 4. A refusal of the full check during the silence hides the timeout.
// 5. Lost ownership is reported as a slow network.
test("waitForCommunityIngress names a safe block that is too old when the application stays silent", { timeout: 30_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "85".repeat(32);
  const wait = async (check: (full: boolean) => Promise<unknown>, silentChainLookMs?: number) => {
    let observed: CommunityIngressWaitObservation | undefined;
    const error = await waitForCommunityIngress(f.ingress, communityId, check, undefined, {
      waitBudget: { startupWaitMs: 900, silentChainLookMs }, observe: (value) => { observed = value; },
    }).then(() => undefined, (reason: unknown) => reason as Error & { code?: unknown });
    return { error, outcome: observed?.outcome };
  };
  const stale = () => new CommunityError("web2_safe_block_stale", 503);

  const old = await wait(async (full) => { if (full) throw stale(); });
  assert.equal(old.error?.code, WEB2_STALE_SAFE_WAITING_CODE);
  assert(isStaleSafeError(old.error));
  assert.equal(old.outcome, "waiting_network_confirmation");

  let looks = 0;
  const late = await wait(async (full) => { if (full && ++looks === 1) throw stale(); }, 200);
  assert.equal(late.error?.code, WEB2_STALE_SAFE_WAITING_CODE);

  for (const refusal of [undefined, new CommunityError("install_authority_revoked", 409)]) {
    const broken = await wait(async (full) => { if (full && refusal) throw refusal; }, 200);
    assert.equal(broken.error?.name, "TimeoutError");
    assert.equal(broken.outcome, "deadline_exceeded");
  }
  const lost = await wait(async (full) => { throw full ? stale() : new Error("operation_lease_lost"); });
  assert.match(String(lost.error), /operation_lease_lost/);

  // The next attempt goes on with the same application.
  f.setResponder(() => ({ status: 200, body: { communityId } }));
  assert.equal((await wait(async () => {})).outcome, "ready");
});
