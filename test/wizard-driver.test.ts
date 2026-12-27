import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkHazardState,
  classifyInitialState,
  parseDriverArgs,
  parseDriverInput,
  validateExternalTmpdir,
  validateLoopbackOrigin,
  type DriverEvent,
} from "../harness/wizard-driver-protocol.ts";
import { sendSanitizedNotification } from "../harness/wizard-driver-notify.ts";
import { runWizardDriver } from "../harness/wizard-driver.ts";

const EXTERNAL_TMPDIR = process.env.TMPDIR;
const DRIVER_ENTRY = fileURLToPath(new URL("../harness/wizard-driver.ts", import.meta.url));
const VALID_COMMUNITY_ID = `0x${"ab".repeat(32)}`;

function runCli(args: string[], stdinText: string, envOverrides: Record<string, string | undefined> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [DRIVER_ENTRY, ...args], {
      env: { ...process.env, TMPDIR: EXTERNAL_TMPDIR, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.once("error", reject);
    child.once("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(stdinText);
  });
}

function parseJsonl(stdout: string): DriverEvent[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DriverEvent);
}

function assertNoRawLeaks(serialized: string, forbidden: string[]) {
  for (const secret of forbidden) {
    assert.equal(serialized.includes(secret), false, "leaked raw value in driver output");
  }
}

test("strict loopback origin rejects normalization aliases and non-loopback forms", () => {
  assert.equal(validateLoopbackOrigin("http://localhost:4321"), "http://localhost:4321");
  assert.equal(validateLoopbackOrigin("http://127.0.0.1:4321"), "http://127.0.0.1:4321");
  for (const bad of [
    "http://127.0.0.1:4321/",
    "HTTP://127.0.0.1:4321",
    "http://127.0.0.1:04321",
    "http://0x7f000001:4321",
    "http://localhost.:4321",
    "http://localhost:04321",
    "https://127.0.0.1:4321",
    "http://[::1]:4321",
    "http://127.0.0.1:4321/path",
    "http://127.0.0.1:4321/?query=secret",
    "http://127.0.0.1",
    "http://user:pass@127.0.0.1:4321",
  ]) {
    assert.throws(() => validateLoopbackOrigin(bad), `expected rejection for ${bad}`);
  }
});

test("CLI args reject --headless and unknown flags; stdin requires explicit mode and returning handoff before pairing", async () => {
  assert.throws(() => parseDriverArgs(["--origin", "http://127.0.0.1:4321", "--headless"]));
  assert.throws(() => parseDriverArgs(["--origin", "http://127.0.0.1:4321", "--unknown"]));
  assert.throws(() => parseDriverArgs(["--origin", "http://127.0.0.1:4321", "--pairing-code", "x"]));
  assert.deepEqual(parseDriverArgs(["--origin", "http://127.0.0.1:4321", "--sound"]), {
    origin: "http://127.0.0.1:4321",
    sound: true,
    promptTimeoutMs: 1_800_000,
    stepTimeoutMs: 960_000,
    pollIntervalMs: 1_000,
  });

  assert.equal(
    parseDriverArgs(["--origin", "http://127.0.0.1:4321", "--prompt-timeout-ms", "5000"]).promptTimeoutMs,
    5000,
  );

  // Explicit mode required before pairing.
  assert.throws(() => parseDriverInput(JSON.stringify({ pairingCode: "abc123" })));
  // Returning requires confirmed upgradeHandoff + expectedCommunityId before pairing.
  assert.throws(() => parseDriverInput(JSON.stringify({ pairingCode: "abc123", mode: "returning" })));
  assert.throws(() =>
    parseDriverInput(
      JSON.stringify({
        pairingCode: "abc123",
        mode: "returning",
        upgradeHandoff: { confirmed: true },
      }),
    ),
  );
  assert.throws(() =>
    parseDriverInput(
      JSON.stringify({
        pairingCode: "abc123",
        mode: "fresh",
        upgradeHandoff: { confirmed: true, expectedCommunityId: VALID_COMMUNITY_ID },
      }),
    ),
  );

  const validReturning = parseDriverInput(
    JSON.stringify({
      pairingCode: "abc123",
      mode: "returning",
      upgradeHandoff: { confirmed: true, expectedCommunityId: VALID_COMMUNITY_ID },
    }),
  );
  assert.equal(validReturning.mode, "returning");
  assert.equal(validReturning.upgradeHandoff?.expectedCommunityId, VALID_COMMUNITY_ID);

  await assert.rejects(() => validateExternalTmpdir("/tmp"));
  await assert.rejects(() => validateExternalTmpdir("/usr"));
  await assert.rejects(() => validateExternalTmpdir(undefined));
  await assert.rejects(() => validateExternalTmpdir(`${EXTERNAL_TMPDIR}/`));

  const badOriginCli = await runCli(
    ["--origin", "http://127.0.0.1:8791/?secret=RAW_QUERY_LEAK"],
    JSON.stringify({ pairingCode: "RAW_PAIRING_SECRET_123", mode: "fresh" }),
  );
  assert.equal(badOriginCli.code, 2);
  assert.equal(parseJsonl(badOriginCli.stdout).at(-1)?.reason, "invalid_origin");
  assertNoRawLeaks(badOriginCli.stdout + badOriginCli.stderr, ["RAW_QUERY_LEAK", "RAW_PAIRING_SECRET_123"]);

  const badTmpCli = await runCli(
    ["--origin", "http://127.0.0.1:8791"],
    JSON.stringify({ pairingCode: "RAW_PAIRING_SECRET_456", mode: "fresh", handoffDirectory: "/private" }),
    { TMPDIR: "/tmp" },
  );
  assert.equal(badTmpCli.code, 2);
  assert.equal(parseJsonl(badTmpCli.stdout).at(-1)?.reason, "invalid_tmpdir");
  assertNoRawLeaks(badTmpCli.stdout + badTmpCli.stderr, ["RAW_PAIRING_SECRET_456"]);

  const missingModeCli = await runCli(
    ["--origin", "http://127.0.0.1:8791"],
    JSON.stringify({ pairingCode: "RAW_PAIRING_SECRET_789" }),
  );
  assert.equal(missingModeCli.code, 2);
  assert.equal(parseJsonl(missingModeCli.stdout).at(-1)?.reason, "invalid_stdin");
  assertNoRawLeaks(missingModeCli.stdout + missingModeCli.stderr, ["RAW_PAIRING_SECRET_789"]);
});

test("classification and hazard guards refuse existing approved installs, uncertain effects, and offline recovery", () => {
  const cleanFresh = {
    busy: false,
    phase: "empty",
    selection: null,
    communityAddress: null,
    observation: null,
    publishing: null,
    installPlan: null,
    enrollment: null,
    installationAvailable: true,
    installationApproved: false,
    installationUnconfirmed: false,
    registrationRetryRequired: false,
  };
  assert.equal(classifyInitialState(cleanFresh, "fresh"), null);
  assert.equal(classifyInitialState({ ...cleanFresh, phase: "setup" }, "fresh"), "mode_mismatch");
  assert.equal(classifyInitialState(cleanFresh, "returning"), "mode_mismatch");
  assert.equal(
    classifyInitialState({ ...cleanFresh, installationApproved: true }, "fresh"),
    "existing_approved_install",
  );
  assert.equal(
    checkHazardState({ ...cleanFresh, installationUnconfirmed: true }, null, false),
    "unconfirmed_installation_effect",
  );
  assert.equal(
    checkHazardState({ ...cleanFresh, registrationRetryRequired: true }, null, false),
    "unconfirmed_registration_effect",
  );
  assert.equal(
    checkHazardState({ ...cleanFresh, installationReselectionAvailable: true }, null, false),
    "offline_upgrade_or_recovery",
  );
  assert.equal(checkHazardState(cleanFresh, "Setup stopped", false), "setup_stopped");
  assert.equal(checkHazardState(cleanFresh, "The registration service needs an update", false), "registration_service_outdated");

  const returningLive = {
    ...cleanFresh,
    selection: { communityId: VALID_COMMUNITY_ID, name: "C", origin: "https://c.invalid" },
    observation: { state: "running" },
    phase: "running",
    publishing: { live: true, authorized: true, attached: true, renewal: null },
    activation: { live: true },
  };
  assert.equal(classifyInitialState(returningLive, "returning"), null);
  assert.equal(checkHazardState({ ...returningLive, fundingAvailable: true }, null, false), null);
  const noPractice = { ...returningLive, activation: null };
  assert.equal(classifyInitialState(noPractice, "returning"), "offline_upgrade_or_recovery");
  assert.equal(classifyInitialState(noPractice, "returning", false), null);
  assert.equal(classifyInitialState(returningLive, "returning", false), "offline_upgrade_or_recovery");
  assert.equal(
    classifyInitialState({ ...cleanFresh, policy: { controllerInitialWei: "1" } }, "fresh"),
    "funding_required",
  );
  assert.equal(classifyInitialState(returningLive, "fresh"), "mode_mismatch");
  for (const change of [
    { busy: true },
    { observation: null },
    { publishing: null },
    { activation: { live: false } },
    { phase: "unknown" },
  ]) {
    assert.equal(
      classifyInitialState({ ...returningLive, ...change }, "returning"),
      "offline_upgrade_or_recovery",
    );
  }
});

test("sanitized notification helper uses static payloads via injected command runner", async () => {
  const calls: Array<{ command: string; args: string[] }> = [];
  const ok = await sendSanitizedNotification(
    {
      title: "Pirate Wizard: approval 1 of 3",
      body: "Approve community registration and enrollment with your controller wallet.",
      sound: true,
    },
    async (command, args) => {
      calls.push({ command, args });
      return true;
    },
  );
  assert.equal(ok, true);
  assert.ok(calls.some((c) => c.command === "notify-send"));
  assert.ok(calls.length >= 2);
});

async function reserveLoopbackPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok, fail) => s.once("error", fail).listen(0, "127.0.0.1", ok));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((ok) => s.close(() => ok()));
  return port;
}

test("real paired Wizard runtime proof: fresh UI steps and returning mismatch mutation block", async (t) => {
  const scratchDir = process.env.WIZARD_DRIVER_SCRATCH;
  const dist = process.env.WIZARD_DRIVER_DIST;
  if (!scratchDir && !dist) {
    t.skip("Opt-in real Wizard runtime proof requires built Wizard dist and Playwright Chromium");
    return;
  }
  assert(scratchDir && dist);
  const externalTmp = await validateExternalTmpdir(EXTERNAL_TMPDIR);
  const { startPairedOperator } = await import("../deploy/linux/bootstrap-local-target.ts");
  const { wizardInputs } = await import("./fixtures/web2-wizard-inputs.ts");
  const { createWeb2WizardRuntime } = await import("../apps/community-wizard/server/web2-runtime.ts");
  const { createWeb2DnsSetup } = await import("../apps/community-wizard/server/web2-dns-setup.ts");

  const startRealPaired = async () => {
    const directory = await mkdtemp(join(scratchDir, "driver-test-"));
    const dnsDir = join(directory, "dns");
    const nonceDir = join(directory, "nonces");
    await mkdir(dnsDir, { mode: 0o700 });
    await mkdir(nonceDir, { mode: 0o700 });
    const inputs = await wizardInputs();
    const dns = await createWeb2DnsSetup({
      directory: dnsDir,
      serverIpv4: "203.0.113.10",
      resolver: {
        async resolveTxt() {
          const val = dns.snapshot().challenge?.value;
          return val ? [[val]] : [];
        },
        async resolve4() {
          return ["203.0.113.10"];
        },
        async resolve6() {
          return [];
        },
      },
    });
    const frontPort = await reserveLoopbackPort();
    let innerPort = await reserveLoopbackPort();
    while (frontPort === innerPort) innerPort = await reserveLoopbackPort();
    const secret = randomBytes(32);
    const posts: string[] = [];
    let stateReads = 0;
    // An empty vault that accepts a key without calling a provider.
    let stored: object | null = null;

    const paired = await startPairedOperator({
      installationId: inputs.hostInstallationId ?? "wizard-driver-test",
      frontPort,
      innerPort,
      setup: "linux-web2",
      pairingSecret: secret,
      pairingNonceDirectory: nonceDir,
      assertHeld: async () => {},
      createRuntime: async (authorization) => {
        const runtime = await createWeb2WizardRuntime({
          ...inputs,
          mediaStorage: {
            status: async () => stored,
            async checkAndSave() {
              const check = { pinCount: 0, responseSha256: "a".repeat(64), checkedAt: 1 };
              stored = { generation: 1, savedAt: 1, check, observation: { outcome: "ok", checkedAt: 1 } };
              return { state: "saved", generation: 1, recovered: false };
            },
          } as never,
          speechCredential: { status: async () => null } as never,
          directory,
          dist,
          dns,
          authorization,
          custody: { assertHeld: async () => {} },
        });
        runtime.server.on("request", (req) => {
          if (req.method === "GET" && req.url === "/api/web2/state") stateReads += 1;
          if (req.method === "POST") posts.push(req.url ?? "");
        });
        return runtime;
      },
    });
    const pairingCode = secret.toString("base64url");
    secret.fill(0);
    return {
      origin: paired.origin,
      pairingCode,
      nonceDir,
      directory,
      posts,
      getStateReads: () => stateReads,
      async close() {
        await paired.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  };

  // 1. Returning mode against a fresh runtime: MUST pair once and block with ZERO POST /api/web2/* mutations.
  const mismatchServer = await startRealPaired();
  const beforeProfiles = new Set(
    (await readdir(externalTmp)).filter((n) => n.startsWith("pirate-wizard-driver-profile-")),
  );
  try {
    const events: DriverEvent[] = [];
    const code = await runWizardDriver({
      origin: mismatchServer.origin,
      externalTmpdir: externalTmp,
      promptTimeoutMs: 5_000,
      stepTimeoutMs: 10_000,
      pollIntervalMs: 100,
      input: {
        pairingCode: mismatchServer.pairingCode,
        mode: "returning",
        upgradeHandoff: { confirmed: true, expectedCommunityId: VALID_COMMUNITY_ID },
      },
      emit: (e) => events.push(e),
      notify: async () => true,
    });
    assert.equal(code, 3);
    assert.equal((await readdir(mismatchServer.nonceDir)).length, 1);
    assert.ok(mismatchServer.getStateReads() >= 1);
    assert.deepEqual(mismatchServer.posts, [], "returning mismatch must forbid all /api/web2 POST mutations");
    assert.equal(events.at(-1)?.event, "blocked");
    assert.equal(events.at(-1)?.reason, "mode_mismatch");
    assertNoRawLeaks(JSON.stringify(events), [mismatchServer.pairingCode, VALID_COMMUNITY_ID]);
  } finally {
    await mismatchServer.close();
  }

  // 2. Fresh mode against real compiled Wizard page: exercises Name -> Storage -> Addresses -> Add domain -> Connect domain -> Speech.
  const freshServer = await startRealPaired();
  try {
    const events: DriverEvent[] = [];
    const communityName = "RAW_FRESH_COMMUNITY_909";
    const domain = "songs-909.example.test";
    const filebaseKey = "RAW_FRESH_STORAGE_909";
    const code = await runWizardDriver({
      origin: freshServer.origin,
      externalTmpdir: externalTmp,
      promptTimeoutMs: 5_000,
      stepTimeoutMs: 10_000,
      pollIntervalMs: 150,
      input: {
        pairingCode: freshServer.pairingCode,
        mode: "fresh",
        communityName,
        domain,
        handoffDirectory: freshServer.directory,
        filebaseKey,
      },
      emit(e) {
        events.push(e);
        if (e.event === "hold" && e.step === "dns") {
          assert.deepEqual(freshServer.posts,
            ["/api/web2/identity-save", "/api/web2/storage-save", "/api/web2/dns-select"]);
          const evidence = readFileSync(join(freshServer.directory, "dns.json"), "utf8");
          assert(evidence.includes("_pirate-challenge." + domain));
          assert(evidence.includes("pirate-verify="));
          writeFileSync(join(freshServer.directory, "dns-ready.json"),
            JSON.stringify({ checkpoint: e.checkpoint }), { mode: 0o600 });
        }
      },
      notify: async () => true,
    });
    assert.equal(code, 3, "should stop at Connect speech when elevenLabsKey is omitted");
    assert.equal((await readdir(freshServer.nonceDir)).length, 1);
    assert.deepEqual(freshServer.posts, [
      "/api/web2/identity-save",
      "/api/web2/storage-save",
      "/api/web2/dns-select",
      "/api/web2/dns-check",
    ]);
    assert.equal(events.at(-1)?.event, "blocked");
    assert.equal(events.at(-1)?.step, "speech");
    assert.equal(events.at(-1)?.reason, "missing_input");
    assertNoRawLeaks(JSON.stringify(events), [freshServer.pairingCode, communityName, domain, filebaseKey, "pirate-verify="]);
  } finally {
    await freshServer.close();
  }

  const leftoverProfiles = (await readdir(externalTmp)).filter(
    (n) => n.startsWith("pirate-wizard-driver-profile-") && !beforeProfiles.has(n),
  );
  assert.deepEqual(leftoverProfiles, [], "ephemeral browser profile must be removed after each run");
});
