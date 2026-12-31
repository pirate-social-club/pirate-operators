// Regressions for Wizard publishing-grant activation restart, pre-stop host
// admission buffer checks, durable restart recovery, single-flight observation,
// and loopback HTTPS /api/capabilities verification.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createPublicClient, createWalletClient, http, keccak256, recoverTypedDataAddress, stringToHex, type Hex } from "viem";
import {
  CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME, deployCommunityActivation,
} from "../harness/megaeth/deploy-community-activation.ts";
import {
  approvalAcceptedAt, authenticateWeb2InstallEnrollment, readWeb2InstallationDirectory, type Web2InstallPlan,
} from "../deploy/linux/web2-profile-authority.ts";
import { initializeWeb2NativeOriginal } from "../packages/community/web2-native-business-binding.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import linuxApplication from "../services/linux-community.ts";
import { applyCatalogObligations, applyNativeBusiness, communityRuntime } from "./community-runtime.ts";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect, createServer as createNetServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { canonical, CommunityError, hashJson, hashText } from "../packages/community/common.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  parseEnrollment,
  planDocument,
} from "../packages/community/hosted-enrollment.ts";
import { installationReadbackTypedData, parseInstallationReadbackProof } from "../packages/community/web2-installation-readback.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { web2PrivatePracticeActivationBodyFor } from "../packages/community/web2-private-practice-activation.ts";
import { speechRepairFixture } from "./karaoke-admission-repair1-fixture.ts";
import { renewalPractice } from "./fixtures/web2-renewal-practice.ts";
import { web2ActivationProposal } from "../apps/community-wizard/server/web2-activation-setup.ts";
import { readPracticeEvidence } from "../deploy/linux/web2-renewal-practice.ts";
import { buildWeb2PrivatePracticeFromPolicy, web2PrivatePracticeActorModules, web2PrivatePracticeRevisionBinding, type Web2PrivatePracticePolicySelection } from "../deploy/linux/web2-private-practice-release.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import {
  ownerGrantDigest,
  validateOwnerGrant,
} from "../packages/release/owner-grant.ts";
import { web2Admin, web2Controller } from "./fixtures/web2-first-song-chain.ts";
import {
  acquireOperation,
  hash,
  privateDirectory,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import { startPairedOperator } from "../deploy/linux/bootstrap-local-target.ts";
import {
  canonicalDigest,
  evidenceId,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { FullRelease } from "../deploy/linux/installed-release.ts";
import {
  createLocalController,
  type InstalledContainer,
  type InstalledTarget,
} from "../deploy/linux/local-target-controller.ts";
import {
  CAPABILITY_REQUEST_TIMEOUT_MS,
  inspectCommunityCapabilities,
  PUBLISHING_CAPABILITY_PROBE_BUDGET_MS,
  waitForPublishingCapabilities,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";
import { waitForFreshWeb2ServiceResume } from "../deploy/linux/web2-service.ts";
import {
  createWeb2Installation,
  type Web2InstallationHostInputs,
  type Web2InstalledService,
  publishingActivationAdmissionBufferMs,
  publishingActivationStartAdmissionBufferMs,
} from "../deploy/linux/web2-local-installation.ts";
import {
  retainWeb2Record,
  web2TargetDigest,
} from "../deploy/linux/web2-runtime-binding.ts";
import { web2ApplicationReleaseBody, type Web2NativeOriginal, type Web2NativeUpgrade } from "../packages/community/web2-native-business-binding.ts";

import {
  availablePorts,
  installationAuthorityFixture,
} from "./fixtures/linux-web2-installation.ts";
import {
  holdDistinctLoopbackPorts,
  leaseDistinctLoopbackPorts,
} from "./fixtures/distinct-loopback-ports.ts";
import {
  extractNonSecretErrorId,
  waitForUpstreamReady,
} from "./fixtures/web2-upgrade-installation.ts";
import { renewalInstallation } from "./fixtures/web2-renewal-installation.ts";
import type { Web2PublishingAttachment } from "../deploy/linux/web2-operator-inputs.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

const execute = promisify(execFile);

async function makeSelfSignedCert(
  dir: string,
  name: string,
  cn: string,
) {
  const keyPath = join(dir, `${name}.key`);
  const certPath = join(dir, `${name}.pem`);
  await execute(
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
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=DNS:${cn}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, maxBuffer: 65536 },
  );
  return {
    keyPath,
    certPath,
    key: await readFile(keyPath),
    cert: await readFile(certPath),
  };
}

async function restoreWritable(root: string) {
  async function walk(directory: string) {
    await chmod(directory, 0o700).catch(() => {});
    for (const entry of await readdir(directory, { withFileTypes: true }).catch(
      () => [],
    )) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) await walk(target);
      // chmod follows links, and some lead out of the test directory.
      else if (!entry.isSymbolicLink()) await chmod(target, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

interface DockerFixtureState {
  containerId: string;
  running: boolean;
  pid: number;
  startedAt: string;
  exitCode: number;
  paused?: boolean;
  restarting?: boolean;
  dead?: boolean;
  stopDelayMs?: number;
  loseStopReply?: boolean;
  startCount: number;
  stopCount: number;
  nextStartBootFailures?: number;
}

/** Executable local Docker stub pinned by SHA-256 for createLocalController /
 * createWeb2Installation tests. Records every command and updates state on disk. */
async function createDockerStub(
  root: string,
  spec: InstalledContainer,
  installationId: string,
  daemonId: string,
  initial: DockerFixtureState,
) {
  const statePath = join(root, "docker-state.json");
  const logPath = join(root, "docker-log.jsonl");
  const holdPath = join(root, "docker-hold");
  const configObj = {
    Labels: {
      "io.pirate.installation": installationId,
      "io.pirate.resource": spec.key,
    },
    Image: spec.imageId,
    Entrypoint: [spec.argv[0]],
    Cmd: spec.argv.slice(1),
  };
  spec.configurationDigest = canonicalDigest(configObj);
  await writeFile(statePath, JSON.stringify(initial, null, 2) + "\n", {
    mode: 0o600,
  });
  await writeFile(logPath, "", { mode: 0o600 });

  const scriptPath = join(root, "fake-docker.mjs");
  const script = `#!${process.execPath}
import { existsSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { hostname } from "node:os";

const STATE_PATH = ${JSON.stringify(statePath)};
const LOG_PATH = ${JSON.stringify(logPath)};
const SPEC = ${JSON.stringify({
    name: spec.name,
    imageId: spec.imageId,
    mounts: spec.mounts,
    configObj,
    daemonId,
    hostPid: process.pid,
  })};

// Strip --host <sock> --config <dir>
const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
appendFileSync(LOG_PATH, JSON.stringify({ cmd, at: Date.now() }) + "\\n");

const load = () => JSON.parse(readFileSync(STATE_PATH, "utf8"));
// Written beside it and renamed, so nobody reads half a file.
const save = (s) => {
  const next = STATE_PATH + "." + process.pid;
  writeFileSync(next, JSON.stringify(s, null, 2) + "\\n", { mode: 0o600 });
  renameSync(next, STATE_PATH);
};

if (cmd[0] === "info") {
  process.stdout.write(JSON.stringify({
    ID: SPEC.daemonId,
    Name: hostname(),
    OSType: "linux",
    Architecture: "x86_64",
    ServerVersion: "27.0.0-fixture",
    KernelVersion: "6.8.0-fixture",
    Driver: "overlay2",
    CgroupVersion: "2",
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  const s = load();
  process.stdout.write(s.containerId + "\\n");
} else if (cmd[0] === "inspect") {
  const held = ${JSON.stringify(holdPath + "ing")};
  let mine = false;
  try { renameSync(${JSON.stringify(holdPath)}, held); mine = true; } catch {}
  while (mine && existsSync(held)) await new Promise((r) => setTimeout(r, 20));
  const s = load();
  const row = {
    Id: s.containerId,
    Name: "/" + SPEC.name,
    Mounts: SPEC.mounts.map((m) => ({
      Source: m.source,
      Destination: m.target,
      RW: !m.readOnly,
    })),
    Image: SPEC.imageId,
    Config: SPEC.configObj,
    HostConfig: {
      Privileged: false,
      ReadonlyRootfs: true,
      PidMode: "",
      RestartPolicy: { Name: "no" },
      CapDrop: ["ALL"],
    },
    State: {
      Status: s.running ? "running" : "exited",
      Running: s.running,
      Paused: Boolean(s.paused),
      Restarting: Boolean(s.restarting),
      Dead: Boolean(s.dead),
      Pid: s.running ? s.pid : 0,
      ExitCode: s.exitCode,
      StartedAt: s.startedAt,
    },
  };
  process.stdout.write(JSON.stringify(row) + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "stop") {
  const s = load();
  if (s.stopDelayMs && s.stopDelayMs > 0) {
    await new Promise((r) => setTimeout(r, s.stopDelayMs));
  }
  const latest = load();
  latest.stopCount++;
  latest.running = false;
  latest.pid = 0;
  latest.exitCode = 0;
  const loseReply = latest.loseStopReply;
  delete latest.loseStopReply;
  save(latest);
  if (loseReply) process.exit(1);
  process.stdout.write(latest.containerId + "\\n");
} else if (cmd[0] === "container" && cmd[1] === "start") {
  const s = load();
  s.startCount++;
  s.running = true;
  s.pid = s.pid || ${process.pid};
  s.startedAt = new Date(Date.now() + s.startCount * 1000).toISOString();
  save(s);
  process.stdout.write(s.containerId + "\\n");
} else {
  process.stderr.write("unsupported fake docker command: " + cmd.join(" ") + "\\n");
  process.exit(1);
}
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  const sha256 = hash(await readFile(resolved));
  const readState = async () =>
    JSON.parse(await readFile(statePath, "utf8")) as DockerFixtureState;
  const writeState = async (next: DockerFixtureState) => {
    await writeFile(statePath + ".next", JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    await rename(statePath + ".next", statePath);
  };
  const readLogs = async () =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { cmd: string[]; at: number });
  return {
    docker: resolved,
    dockerSha256: sha256,
    statePath,
    readState,
    writeState,
    readLogs,
    /** The next question about the container gets no answer until it is released.
     * Later ones are answered. */
    async holdNextAnswer() {
      await writeFile(holdPath, "", { mode: 0o600 });
      return {
        held: () => existsSync(holdPath + "ing"),
        release: () => rm(holdPath + "ing", { force: true }),
      };
    },
  };
}

/** Pinned executable local HTTPS reverse proxy for startPublicIngress tests. */
async function createIngressProxyStub(
  root: string,
  ingressKeyPath: string,
  ingressCertPath: string,
  httpsPort: number,
  upstreamPort: number,
  upstreamCaPath: string,
  expectedHost: string,
) {
  const scriptPath = join(root, "fake-caddy.mjs");
  const script = `#!${process.execPath}
import { readFileSync } from "node:fs";
import { createServer, request as httpsRequest } from "node:https";

const key = readFileSync(${JSON.stringify(ingressKeyPath)});
const cert = readFileSync(${JSON.stringify(ingressCertPath)});
const ca = readFileSync(${JSON.stringify(upstreamCaPath)});

const server = createServer({ key, cert }, (req, res) => {
  if (req.headers.host !== ${JSON.stringify(expectedHost)}) {
    res.writeHead(421).end("wrong host");
    return;
  }
  const forward = httpsRequest(
    {
      hostname: "127.0.0.1",
      port: ${upstreamPort},
      servername: "upstream.test",
      ca,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, "x-pirate-setup-peer": req.socket.remoteAddress === "127.0.0.1" ? "loopback" : "external",
        host: ${JSON.stringify(expectedHost)} },
      timeout: 4000,
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    },
  );
  forward.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end("upstream error");
  });
  req.pipe(forward);
});
server.listen(${httpsPort}, "127.0.0.1");
const stop = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const resolved = await realpath(scriptPath);
  return {
    executable: resolved,
    executableSha256: hash(await readFile(resolved)),
  };
}

test("loopback HTTPS capability probe handles false-to-true warmup, >5s delayed true, persistent false, and distinct schema vs TLS failures", async (t) => {
  assert.ok(
    CAPABILITY_REQUEST_TIMEOUT_MS > 15_000,
    "per-request capability socket timeout must exceed the 15s managed /health timeout",
  );
  assert.equal(PUBLISHING_CAPABILITY_PROBE_BUDGET_MS, 60_000);

  const baseTmp = await realpath(process.env.TMPDIR ?? tmpdir());
  const root = await mkdtemp(join(baseTmp, "web2-caps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const pkiDir = join(dataDir, "pki", "authorities", "local");
  await mkdir(pkiDir, { recursive: true, mode: 0o700 });
  const trusted = await makeSelfSignedCert(root, "ingress", "community.test");
  const untrusted = await makeSelfSignedCert(root, "untrusted", "community.test");
  await writeFile(join(pkiDir, "root.crt"), trusted.cert, { mode: 0o600 });

  type ProbeMode =
    | "boot_and_warmup"
    | "delayed_true"
    | "many_songs_without_dance"
    | "persistent_false"
    | "string_true"
    | "wrong_schema"
    | "bad_json"
    | "http_500";
  let mode: ProbeMode = "boot_and_warmup";
  let seen = 0;
  let observedHost = "";
  let observedPath = "";
  let observedSni = "";

  const server = createHttpsServer(
    { key: trusted.key, cert: trusted.cert },
    (req, res) => {
      seen++;
      observedHost = String(req.headers.host ?? "");
      observedPath = String(req.url ?? "");
      observedSni = String(
        (req.socket as { servername?: string }).servername ?? "",
      );
      if (mode === "boot_and_warmup") {
        // 503 -> 502 -> HTTP 200 false/false (dependency warming) -> HTTP 200 true/false -> HTTP 200 true/true
        if (seen === 1) {
          res.writeHead(503).end("booting");
          return;
        }
        if (seen === 2) {
          res.writeHead(502).end("edge settling");
          return;
        }
        if (seen === 3) {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                schema: "pirate.community-capabilities/1",
                upload: false,
                publication: false,
              }),
            );
          return;
        }
        if (seen === 4) {
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                schema: "pirate.community-capabilities/1",
                upload: true,
                publication: false,
              }),
            );
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              schema: "pirate.community-capabilities/1",
              upload: true,
              publication: true,
            }),
          );
        return;
      }
      if (mode === "delayed_true") {
        // Delay 5.5s (> old 5s socket timeout) before returning HTTP 200 true/true.
        const timer = setTimeout(() => {
          if (res.writableEnded) return;
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                schema: "pirate.community-capabilities/1",
                upload: true,
                publication: true,
              }),
            );
        }, 5_500);
        res.once("close", () => clearTimeout(timer));
        return;
      }
      if (mode === "many_songs_without_dance") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              schema: "pirate.community-capabilities/1",
              upload: true,
              publication: true,
              danceSongs: {
                off: Array.from({ length: 10_000 }, (_, i) => "0x" + i.toString(16).padStart(64, "0")),
                unsupported: [],
              },
            }),
          );
        return;
      }
      if (mode === "persistent_false") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              schema: "pirate.community-capabilities/1",
              upload: false,
              publication: false,
            }),
          );
        return;
      }
      if (mode === "string_true") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              schema: "pirate.community-capabilities/1",
              upload: "true",
              publication: true,
            }),
          );
        return;
      }
      if (mode === "wrong_schema") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ schema: "unexpected/1", upload: true, publication: true }));
        return;
      }
      if (mode === "bad_json") {
        res.writeHead(200, { "content-type": "application/json" }).end("{not-json");
        return;
      }
      res.writeHead(500).end("internal error");
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((e) => (e ? reject(e) : resolve()));
      }),
  );
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  const [upstreamPort, httpPort] = await availablePorts(2, [addr.port]);
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: `https://community.test:${addr.port}`,
    upstream: `https://127.0.0.1:${upstreamPort}`,
    upstreamServerName: "upstream.test",
    upstreamCaFile: trusted.certPath,
    upstreamCaSha256: hash(trusted.cert),
    executable: process.execPath,
    executableSha256: hash(await readFile(process.execPath)),
    configurationFile: join(root, "Caddyfile"),
    dataDirectory: dataDir,
    httpPort,
    httpsPort: addr.port,
    tls: { kind: "local-fixture-ca" },
  };

  // 1. False-to-true warmup + 503/502 retries succeed within budget.
  let authorityChecks = 0;
  const caps = await waitForPublishingCapabilities(
    ingress,
    async () => {
      authorityChecks++;
    },
    5_000,
  );
  assert.deepEqual(caps, { upload: true, publication: true });
  assert.equal(seen, 5, "retried 503, 502, and warming false booleans until true/true");
  assert.equal(observedPath, "/api/capabilities");
  assert.equal(observedHost, `community.test:${addr.port}`);
  assert.equal(observedSni, "community.test");
  assert.ok(authorityChecks >= 6);

  // 2. Delayed true (>5s, matching slow managed /health) succeeds under default socket timeout.
  mode = "delayed_true";
  seen = 0;
  const delayed = await waitForPublishingCapabilities(ingress, async () => {}, 10_000);
  assert.deepEqual(delayed, { upload: true, publication: true });
  assert.equal(seen, 1, "single slow successful capability call completed without socket timeout");

  // The answer names each song with Dance off, so it grows with the songs.
  mode = "many_songs_without_dance";
  const many = await waitForPublishingCapabilities(ingress, async () => {}, 5_000);
  assert.deepEqual(many, { upload: true, publication: true });

  // 3. Persistent false booleans retry until budget expires, then fail closed as inactive.
  mode = "persistent_false";
  seen = 0;
  await assert.rejects(
    waitForPublishingCapabilities(ingress, async () => {}, 900),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_publishing_capabilities_inactive",
  );
  assert.ok(seen >= 2, `expected retries for persistent false booleans, saw ${seen}`);

  // 4. Schema / JSON errors fail immediately with distinct web2_publishing_capabilities_invalid (not retried).
  for (const invalidMode of ["string_true", "wrong_schema", "bad_json"] as const) {
    mode = invalidMode;
    seen = 0;
    await assert.rejects(
      waitForPublishingCapabilities(ingress, async () => {}, 2_000),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_publishing_capabilities_invalid",
      `expected distinct schema error for ${invalidMode}`,
    );
    assert.equal(seen, 1, `schema error ${invalidMode} must not retry`);
  }

  // 5. Non-200 HTTP 500 fails immediately as inactive.
  mode = "http_500";
  seen = 0;
  await assert.rejects(
    waitForPublishingCapabilities(ingress, async () => {}, 2_000),
    (err: unknown) =>
      err instanceof CommunityError &&
      err.code === "web2_publishing_capabilities_inactive",
  );
  assert.equal(seen, 1);

  // 6. Untrusted TLS certificate fails immediately with native TLS error (distinct from schema/inactive).
  server.closeAllConnections();
  server.setSecureContext({ key: untrusted.key, cert: untrusted.cert });
  await assert.rejects(
    waitForPublishingCapabilities(ingress, async () => {}, 2_000),
    (err: unknown) =>
      err instanceof Error &&
      !(err instanceof CommunityError) &&
      /self-signed|unable to verify|cert/i.test(err.message + " " + String((err as { code?: string }).code ?? "")),
  );
});

test("distinct loopback port allocation, early-503 delayed TLS readiness, and non-secret startup refusal", async (t) => {
  // 1. Distinct port allocation & held reservation prevent sibling collisions.
  const batchA = await availablePorts(4);
  assert.equal(new Set(batchA).size, 4);
  const batchB = await availablePorts(3, batchA);
  assert.equal(new Set([...batchA, ...batchB]).size, 7);

  const held = await holdDistinctLoopbackPorts(2);
  t.after(() => held.release());
  assert.equal(new Set(held.ports).size, 2);
  for (const port of held.ports) {
    const probe = createNetServer();
    await assert.rejects(
      new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(port, "127.0.0.1", () => resolve());
      }),
      { code: "EADDRINUSE" },
    );
    if (probe.listening) await new Promise<void>((r) => probe.close(() => r()));
  }
  await held.release();

  // 2. Delayed readiness: early HTTPS listener deterministically returns 503 on
  //    the first request, then 200 on the next request without ECONNREFUSED.
  const baseTmp = await realpath(process.env.TMPDIR ?? tmpdir());
  const root = await mkdtemp(join(baseTmp, "web2-ready-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cert = await makeSelfSignedCert(root, "delayed", "upstream.test");

  let requestCount = 0;
  let early503Count = 0;
  let always503 = false;
  const earlyHttps = createHttpsServer({ key: cert.key, cert: cert.cert }, (req, res) => {
    requestCount++;
    if (always503 || requestCount === 1) {
      early503Count++;
      res.writeHead(503, { "content-type": "application/json" }).end('{"error":"disposable_container_initializing"}');
      return;
    }
    if (req.url === "/.well-known/pirate-client.json") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    earlyHttps.once("error", reject);
    earlyHttps.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    earlyHttps.closeAllConnections();
    await new Promise<void>((r) => earlyHttps.close(() => r()));
  });
  const httpsAddr = earlyHttps.address();
  assert(httpsAddr && typeof httpsAddr !== "string");

  const readyRes = await waitForUpstreamReady(
    httpsAddr.port,
    cert.cert,
    "upstream.test",
    "community.test",
    5_000,
  );
  assert.equal(readyRes.status, 200);
  assert.equal(early503Count, 1);
  assert.equal(requestCount, 2);

  // 3. Startup refusal: dead container stops waitForUpstreamReady on the first
  //    liveness check and reports only allowlisted non-secret error IDs.
  const secretToken = "secret-session-token-must-never-leak-9f8e7d";
  const fakeLog = join(root, "container.log");
  await writeFile(
    fakeLog,
    `Error: listen EADDRINUSE: address already in use 127.0.0.1:12345\n  code: 'EADDRINUSE',\nCOOKIE=${secretToken}\n`,
    { mode: 0o600 },
  );
  assert.equal(extractNonSecretErrorId(await readFile(fakeLog, "utf8")), "EADDRINUSE");

  always503 = true;
  let aliveChecks = 0;
  await assert.rejects(
    waitForUpstreamReady(httpsAddr.port, cert.cert, "upstream.test", "community.test", 15_000, {
      checkAlive: async () => {
        aliveChecks++;
        throw new Error("container_exited");
      },
      logFile: fakeLog,
    }),
    /container_exited/,
  );
  assert.equal(aliveChecks, 1);

  await assert.rejects(
    waitForUpstreamReady(httpsAddr.port, cert.cert, "upstream.test", "community.test", 200, {
      logFile: fakeLog,
    }),
    (err: unknown) =>
      err instanceof Error &&
      err.message.includes("unexpected_status:503") &&
      err.message.includes("logErrorId=EADDRINUSE") &&
      !err.message.includes(secretToken),
  );
});

test("createLocalController.stopForRestart stops without entering permanent maintenance so start succeeds", async (t) => {
  const baseTmp = await realpath(process.env.TMPDIR ?? tmpdir());
  const root = await mkdtemp(join(baseTmp, "web2-ctrl-restart-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of [
    "control",
    "docker-config",
    "resources",
    "output",
    "maintenance",
  ]) {
    await mkdir(join(root, name), { mode: 0o700 });
  }
  const socket = join(root, "docker.sock");
  const sockServer = createNetServer();
  sockServer.listen(socket);
  await once(sockServer, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        sockServer.close((e) => (e ? reject(e) : resolve())),
      ),
  );
  const holder = await processIdentity(process.pid);
  assert(holder);
  const installationId = "ctrl-restart-fixture";
  const lease = await acquireOperation(
    join(root, "control"),
    "ctrl-restart",
    installationId,
    {},
    holder.pidNamespace,
  );
  const containerId = hash("restart-container-id");
  const spec: InstalledContainer = {
    key: "application",
    name: "fixture-web2-app",
    imageId: "sha256:" + hash("image"),
    configurationDigest: "",
    ingress: false,
    user: "1000:1000",
    argv: ["node", "launch.mjs"],
    roles: ["application"],
    network: hash("network"),
    ports: [],
    mounts: [],
  };
  const docker = await createDockerStub(root, spec, installationId, "daemon-1", {
    containerId,
    running: true,
    pid: process.pid,
    startedAt: "2026-12-05T10:00:00.000Z",
    exitCode: 0,
    startCount: 0,
    stopCount: 0,
  });
  await writeFile(
    join(root, "resources", evidenceId(spec.key) + ".json"),
    JSON.stringify({ id: containerId, key: spec.key }) + "\n",
    { mode: 0o600 },
  );
  const target: InstalledTarget = {
    installationId,
    daemonId: "daemon-1",
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket,
    dockerConfig: join(root, "docker-config"),
    stateRoot: root,
    maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"),
    outputDirectory: join(root, "output"),
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [],
    allowedWritableRoots: [],
    containers: [spec],
  };
  const controller = await createLocalController(target, lease);
  try {
    await controller.stopForRestart(
      AbortSignal.timeout(10_000),
      async () => {},
    );
    const afterStop = await docker.readState();
    assert.equal(afterStop.running, false);
    assert.equal(afterStop.stopCount, 1);
    await assert.rejects(
      lstat(join(root, "maintenance", "maintenance-guard.json")),
      { code: "ENOENT" },
      "stopForRestart must not write permanent maintenance-guard.json",
    );

    await controller.start(AbortSignal.timeout(10_000), async () => {});
    const afterStart = await docker.readState();
    assert.equal(afterStart.running, true);
    assert.equal(afterStart.startCount, 1);

    // Ambiguous Restarting state fails closed without issuing stop.
    await docker.writeState({ ...afterStart, restarting: true });
    await assert.rejects(
      controller.stopForRestart(AbortSignal.timeout(10_000), async () => {}),
      /web2_publishing_activation_state_ambiguous/,
    );
    assert.equal((await docker.readState()).stopCount, 1);
  } finally {
    await controller.dispose();
  }
});

async function hasAmbientCheckoutOrModules(dir: string) {
  for (let cur = dir; ; cur = dirname(cur)) {
    for (const name of [".git", "node_modules"]) {
      try {
        await lstat(join(cur, name));
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    if (dirname(cur) === cur) return false;
  }
}

async function releaseSafeTempRoot(preferred: string) {
  const candidates = [preferred, "/media/t42/codedrive/tmp", "/tmp"];
  for (const candidate of candidates) {
    try {
      const resolved = await realpath(candidate);
      if (!(await hasAmbientCheckoutOrModules(resolved))) return resolved;
    } catch {
      /* Try next candidate. */
    }
  }
  return preferred;
}

/** Full real createWeb2Installation harness (real chain authority, real signed
 * release + host admission, real createLocalController + Docker stub, real
 * startPublicIngress HTTPS reverse proxy + HTTPS upstream). */
export async function createInstallationHarness(
  t: TestContext,
  options: {
    application?: Awaited<ReturnType<typeof installationAuthorityFixture>>;
    approvalExpiresAt?: number;
    pendingRegistration?: boolean;
    primary?: { unavailable: boolean; badProbe: boolean; clientReads: number[] };
    offline?: Awaited<ReturnType<typeof renewalInstallation>>;
    practice?: Web2PrivatePracticePolicySelection;
    /** Let a first plan with activities be signed before safe, as a launch does. */
    initialSetup?: boolean;
  } = {},
) {
  const { offline } = options;
  const auth = offline ?? options.application ?? (await installationAuthorityFixture());
  if ("close" in auth && !options.application) t.after(auth.close);
  if ("chain" in auth && options.approvalExpiresAt !== undefined) {
    // Restore the actual pre-registration contract state and advance the safe
    // head past deployment. Hiding logs alone leaves a registered binding.
    assert.equal(await auth.chain.rpc("evm_revert", [auth.chain.beforeRegistration]), true);
    await auth.chain.rpc("anvil_mine", ["0x40", "0x0"]);
    const enrollment = parseEnrollment({
      schema: "pirate.hosted-enrollment/1",
      id: auth.draft.enrollment.enrollmentId,
      inviteId: null,
      allowanceId: null,
      expiresAt: options.approvalExpiresAt,
      policyHash: hashText("fixture policy"),
      noticeSha256: hashText("fixture notice"),
      plan: planDocument(auth.chain.original.plan),
    });
    auth.draft.enrollment.operations = options.pendingRegistration ? [{
      kind: "registration", state: "dispatched",
      transactionHash: auth.chain.original.transactionHash, receipt: null,
    }] : [];
    auth.draft.authorization = {
      enrollment: enrollmentDocument(enrollment),
      controllerSignature: await web2Controller.signTypedData(
        enrollmentTypedData(enrollment),
      ),
    };
  }

  const baseTmp = await releaseSafeTempRoot(
    await realpath(process.env.TMPDIR ?? tmpdir()),
  );
  const root = await mkdtemp(join(baseTmp, "web2-act-inst-"));
  t.after(async () => {
    await restoreWritable(root);
    await rm(root, { recursive: true, force: true });
  });

  const dirs = [
    "control",
    "docker-config",
    "resources",
    "output",
    "maintenance",
    "plan",
    "runtime",
    "ingress-data",
    "ingress-config",
    "certs",
  ];
  for (const name of dirs) await mkdir(join(root, name), { mode: 0o700 });
  const planDir = join(root, "plan");
  const runtimeDir = join(root, "runtime");
  if (options.practice?.dance) {
    options.practice.dance.rendererStateRoot = join(runtimeDir, "renderer");
    options.practice.learning!.karaokeOperator.stateRoot = join(runtimeDir, "operator");
  }
  const ingressDataDir = join(root, "ingress-data");
  await mkdir(join(ingressDataDir, "pki", "authorities", "local"), {
    recursive: true,
    mode: 0o700,
  });

  const upstreamCert = await makeSelfSignedCert(
    join(root, "certs"),
    "upstream",
    options.primary ? new URL(auth.draft.origin).hostname : "upstream.test",
  );
  const ingressCert = await makeSelfSignedCert(
    join(root, "certs"),
    "ingress",
    "community.test",
  );
  await writeFile(
    join(ingressDataDir, "pki", "authorities", "local", "root.crt"),
    ingressCert.cert,
    { mode: 0o600 },
  );

  let capabilitiesPayload: Record<string, unknown> = {
    schema: "pirate.community-capabilities/1",
    upload: false,
    publication: false,
  };
  let bootFailuresRemaining = 0;
  let capabilityWarmupFalseRemaining = 0;
  let activateOnStart = true;

  const upstreamServer = createHttpsServer(
    { key: upstreamCert.key, cert: upstreamCert.cert },
    (req, res) => {
      if (req.url === "/api/public/community") {
        if (bootFailuresRemaining > 0) {
          bootFailuresRemaining--;
          res.writeHead(503).end("booting");
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              communityId: auth.draft.enrollment.communityId,
            }),
          );
        return;
      }
      if (req.url === "/api/capabilities") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(capabilitiesPayload));
        return;
      }
      res.writeHead(404).end();
    },
  );
  upstreamServer.listen(0, "127.0.0.1");
  await once(upstreamServer, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) => {
        upstreamServer.closeAllConnections();
        upstreamServer.close((e) => (e ? reject(e) : resolve()));
      }),
  );
  const upAddr = upstreamServer.address();
  assert(upAddr && typeof upAddr !== "string");

  // The ingress starts seconds later. Reserve its ports until the test ends, so
  // that a parallel test file cannot listen on them first.
  const ingressPorts = await leaseDistinctLoopbackPorts(2, {
    exclude: [upAddr.port],
  });
  t.after(() => ingressPorts.release());
  const [httpsPort, httpPort] = ingressPorts.ports;
  const origin = `https://community.test:${httpsPort}`;
  // Align draft origin to our loopback HTTPS test port.
  const draft = structuredClone(auth.draft);
  (draft as { origin: string }).origin = origin;
  (draft.deployment as { origin: string }).origin = origin;
  (draft.configuration.app as { origin: string }).origin = origin;
  (draft.configuration.feed as { endpoint: string }).endpoint =
    origin + "/api/feed";
  // Override chain readback to return our origin-aligned draft config?
  // Instead, keep auth.draft.origin and configure ingress.origin === auth.draft.origin!
  const realOriginUrl = new URL(auth.draft.origin);
  const realHost = realOriginUrl.host;
  // Wait: generate ingress cert matching auth.draft.origin hostname!
  const draftHostname = realOriginUrl.hostname;
  const matchedIngressCert = await makeSelfSignedCert(
    join(root, "certs"),
    "matched-ingress",
    draftHostname,
  );
  await writeFile(
    join(ingressDataDir, "pki", "authorities", "local", "root.crt"),
    matchedIngressCert.cert,
    { mode: 0o600 },
  );

  const proxyStub = await createIngressProxyStub(
    root,
    matchedIngressCert.keyPath,
    matchedIngressCert.certPath,
    httpsPort,
    upAddr.port,
    upstreamCert.certPath,
    realHost,
  );
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: auth.draft.origin,
    upstream: `https://127.0.0.1:${upAddr.port}`,
    upstreamServerName: "upstream.test",
    upstreamCaFile: upstreamCert.certPath,
    upstreamCaSha256: hash(upstreamCert.cert),
    executable: proxyStub.executable,
    executableSha256: proxyStub.executableSha256,
    configurationFile: join(root, "ingress-config", "Caddyfile"),
    dataDirectory: ingressDataDir,
    httpPort,
    httpsPort,
    tls: { kind: "local-fixture-ca" },
  };

  // Build minimal immutable FullRelease tree.
  const keys = generateKeyPairSync("ed25519");
  const privateKey = keys.privateKey.export({ format: "der", type: "pkcs8" });
  const trust: TrustAnchor = offline?.joined ? offline.f.host.trust : {
    keyId: "web2-activation-test-key",
    spki: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64"),
  };
  const releaseRoot = join(root, "release");
  const files = new Map<string, Uint8Array>();
  const put = (path: string, text: string) =>
    files.set(path, new TextEncoder().encode(text));
  put("toolchain/node", "node-fixture\n");
  put("toolchain/node_modules/tsx/dist/loader.mjs", "export {}\n");
  put(
    "toolchain/node_modules/tsx/package.json",
    JSON.stringify({ name: "tsx", version: "4.20.6" }),
  );
  put("source/package.json", JSON.stringify({ type: "module" }));
  for (const path of [
    "source/backend.ts",
    "source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts",
    "source/deploy/linux/web2-local-installation.ts",
    "source/deploy/linux/web2-launch.ts",
    "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts",
    "source/packages/community/web2-native-business-binding.ts",
    "source/services/community-application.ts",
    "source/services/linux-community.ts",
  ]) {
    put(path, "// fixture\n");
  }
  if (options.practice)
    for (const module of web2PrivatePracticeActorModules({
      study: true, dance: !!options.practice.dance,
    })) put(module.output, "// fixture module\n");
  put("wizard/index.html", "<!doctype html>\n");
  for (const path of [
    "application.mjs",
    "queue.mjs",
    "maintenance.mjs",
    "database.worker.js",
    "bucket.worker.js",
    "object-entry.worker.js",
    "shared.worker.js",
    "zod.worker.js",
    "assets.worker.mjs",
    "asset-index.json",
    "egress-policy.worker.mjs",
    "deny.worker.mjs",
    "full-gateway.worker.mjs",
    "full-startup.worker.mjs",
    "selected-handler-observer.worker.mjs",
    "maintenance.bootstrap.mjs",
    "cold-reconcile.worker.mjs",
    "workerd",
    "workerd.capnp",
    "full-launch.mjs",
    "migration-plan.json",
  ]) {
    put(path, "// fixture module\n");
  }
  for (const [path, bytes] of files) {
    const dest = join(releaseRoot, path);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFile(dest, bytes, { mode: 0o600 });
  }
  const inventory: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  for (const [path, bytes] of files) {
    const d = createHash("sha256").update(bytes).digest("hex");
    inventory[path] = d;
    if (path.startsWith("source/") && !path.split("/").includes("node_modules"))
      sourceHashes[path.slice(7)] = d;
  }
  async function freeze(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) await freeze(target);
    }
    await chmod(directory, 0o555);
  }
  for (const path of files.keys()) await chmod(join(releaseRoot, path), 0o444);
  await freeze(releaseRoot);

  const installationId =
    offline?.first.selection.scope.hostInstallationId ?? "web2-activation-restart-fixture";
  const imageId = "sha256:" + "c".repeat(64);
  const fullReleaseBody: FullRelease = {
    schema: "pirate.complete-linux-web2-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: inventory["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files: Object.fromEntries(
      [...files.keys()].sort().map((k) => [k, inventory[k]!]),
    ),
    sourceHashes,
    requiredRoles: ["application"],
    graph: {
      installationId,
      durableScope: "d".repeat(64),
      releaseRoot,
      schemaPath: join(releaseRoot, "workerd.capnp"),
      socket: join(runtimeDir, "control.sock"),
      applicationBindings: [],
      actors: [],
      requiredRoles: ["application"],
      queueConfiguration: { scope: "d".repeat(64) },
      maintenanceConfiguration: { scope: "d".repeat(64) },
      directoryRuntimeBinding: canonical(auth.draft.deployment),
      allowedOrigins: [auth.draft.origin],
      secretBindings: [],
      listenAddress: `127.0.0.1:${upAddr.port}`,
      tls: {
        keyFile: upstreamCert.keyPath,
        certificateFile: upstreamCert.certPath,
      },
      migrationPlanFile: join(releaseRoot, "migration-plan.json"),
      probePlanFile: join(planDir, "probe-plan.json"),
      readbackKeyFile: join(planDir, "readback-key.json"),
      stateRoots: {
        configuration: planDir,
        database: runtimeDir,
        objects: runtimeDir,
        jobs: runtimeDir,
        scheduler: runtimeDir,
        readiness: runtimeDir,
      },
    },
    artifactDigest: "0x" + canonicalDigest(inventory),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId,
  };
  const issue = <T>(body: T) => offline?.joined
    ? offline.f.host.sign(body)
    : signRecord(body, trust, privateKey);
  const release = issue(fullReleaseBody);
  const applicationRelease = issue(web2ApplicationReleaseBody(fullReleaseBody));

  // Docker socket + fake docker executable.
  const socket = join(root, "docker.sock");
  const sockServer = createNetServer();
  sockServer.listen(socket);
  await once(sockServer, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        sockServer.close((e) => (e ? reject(e) : resolve())),
      ),
  );
  const daemonId = "daemon-activation-1";
  const containerId = hash("web2-app-container-id");
  const spec: InstalledContainer = {
    key: "application",
    name: "web2-community-app",
    imageId,
    configurationDigest: "",
    ingress: false,
    user: "1000:1000",
    argv: [
      join(releaseRoot, "toolchain/node"),
      join(releaseRoot, "full-launch.mjs"),
      join(planDir, "web2-launch.json"),
    ],
    roles: ["application"],
    network: hash("bridge-network"),
    ports: [{ ip: "127.0.0.1", host: upAddr.port, container: 8787 }],
    mounts: [],
  };
  const initialStartedAt = "2026-12-05T10:00:00.000Z";
  const docker = await createDockerStub(root, spec, installationId, daemonId, {
    containerId,
    running: true,
    pid: process.pid,
    startedAt: initialStartedAt,
    exitCode: 0,
    startCount: 0,
    stopCount: 0,
  });
  await writeFile(
    join(root, "resources", evidenceId(spec.key) + ".json"),
    JSON.stringify({ id: containerId, key: spec.key }) + "\n",
    { mode: 0o600 },
  );

  const machineId = (await readFile("/etc/machine-id", "utf8")).trim();
  const hostFingerprint = canonicalDigest({
    machineId,
    daemonId,
    installationId,
    stateRoot: root,
  });
  const target: InstalledTarget = {
    installationId,
    daemonId,
    docker: docker.docker,
    dockerSha256: docker.dockerSha256,
    socket,
    dockerConfig: join(root, "docker-config"),
    stateRoot: root,
    maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"),
    outputDirectory: join(root, "output"),
    cwd: root,
    environment: { HOME: process.env.HOME },
    hostWriters: [],
    allowedReadOnlyRoots: [],
    allowedWritableRoots: [runtimeDir],
    containers: [spec],
  };
  if (options.primary) {
    const { sharedLeaf } = await import("./fixtures/shared-ingress.ts");
    const entrance = await sharedLeaf(baseTmp, "DNS:" + draftHostname, draftHostname);
    t.after(() => rm(dirname(entrance.tlsCertFile), { recursive: true, force: true }));
    assert(process.env.PIRATE_CADDY_BINARY && process.env.PIRATE_CADDY_SHA256);
    Object.assign(ingress, {
      httpPort: 80, httpsPort: 443, upstreamServerName: draftHostname,
      executable: await realpath(process.env.PIRATE_CADDY_BINARY), executableSha256: process.env.PIRATE_CADDY_SHA256,
      configurationFile: join(planDir, "Caddyfile"),
      tls: { kind: "hns-primary", entrance, placement: { hostFingerprint, ipv4: "192.0.2.10", ipv6: null } },
    });
  }
  const targetDigest = web2TargetDigest(target, ingress, runtimeDir);

  let currentNowMs = offline?.initialMs ?? Date.now();
  let admissionExpiresAtMs = currentNowMs + 3_600_000;
  const admissionFile = join(
    root,
    offline ? "web2-host-admission.json" : "host-admission.json",
  );
  const writeAdmission = async (expiresAtMs: number) => {
    admissionExpiresAtMs = expiresAtMs;
    const body = {
      schema: "pirate.linux-web2-host-admission/1" as const,
      installationId,
      directoryInstallationId: auth.draft.enrollment.installationId,
      communityId: auth.draft.enrollment.communityId,
      generation: 1,
      issuedAt: currentNowMs - 60_000,
      expiresAt: expiresAtMs,
      hostFingerprint,
      releaseArtifactDigest: fullReleaseBody.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(auth.draft),
      revokedPlanIds: [] as string[],
    };
    await writeFile(
      admissionFile,
      canonical(issue(body)) + "\n",
      { mode: 0o600 },
    );
  };
  if (!offline) await writeAdmission(admissionExpiresAtMs);

  // Hook fake-docker start -> optionally flip capabilitiesPayload to active!
  // We observe startCount changes via a small poller or wrapper; even simpler:
  // wrap upstreamServer handler to inspect docker-state.json's startCount!
  // Revision two is event index one in fixtures/web2-directory.ts.
  const fixtureActivation = keccak256(stringToHex("v3-config-1"));
  let practiceProposal: Awaited<ReturnType<typeof web2ActivationProposal>>["sidecar"] | undefined;
  const probes: Array<{ path: string; status: number; body: string }> = [];
  /** How each question for the capabilities named itself. */
  const setupNonces: Array<string | string[] | undefined> = [];
  const finalReads: string[] = [];
  const finalFaults: ("boot" | "refuse" | "wrong")[] = [];
  let afterHealth = false;
  let applicationFetch: ((request: Request) => Promise<Response>) | undefined;
  let applicationTick: (() => Promise<void>) | undefined;
  upstreamServer.removeAllListeners("request");
  upstreamServer.on("request", (req, res) => {
    void (async () => {
      const state = await docker.readState();
      if (!state.running) {
        req.socket.destroy();
        return;
      }
      if (options.primary && req.url === "/.well-known/pirate-client.json") {
        options.primary.clientReads.push(performance.now());
        if (options.primary.unavailable) res.writeHead(503).end();
        else res.end(JSON.stringify({ schema: "pirate.community-client-config/1",
          communityId: auth.draft.enrollment.communityId, canonicalOrigin: auth.draft.origin }));
        return;
      }
      if (applicationFetch) {
        if (options.pendingRegistration && req.url?.startsWith("/.well-known/pirate-community.json") &&
            !probes.some(p => p.path === "/.well-known/pirate-community.json")) {
          const body = JSON.stringify({ error: "installation_readback_unavailable" });
          probes.push({ path: "/.well-known/pirate-community.json", status: 503, body });
          res.writeHead(503, { "content-type": "application/json" }).end(body);
          return;
        }
        const reply = await applicationFetch(new Request(realOriginUrl.origin + req.url,
          { headers: req.headers as Record<string, string> }));
        const body = await reply.text();
        probes.push({ path: req.url!.split("?")[0]!, status: reply.status, body });
        res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(body);
        return;
      }
      if (options.practice && req.url === "/health") {
        afterHealth = finalFaults.length > 0;
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({
            schema: "pirate.community-application/1",
            danceOwnerContextExpiresAt: practiceProposal?.expiresAtSeconds,
          }));
        return;
      }
      if (
        offline &&
        req.url?.startsWith("/.well-known/pirate-community.json?")
      ) {
        const fault = afterHealth ? finalFaults.shift() : undefined;
        if (afterHealth) finalReads.push(new URL(req.url, realOriginUrl).searchParams.get("nonce")!);
        afterHealth = fault === "boot" && finalReads.length === 1;
        if (fault === "boot" || fault === "refuse") {
          res.writeHead(503).end(fault === "boot" ? "" : '{"error":"community_authority_unavailable"}');
          return;
        }
        const response = await offline.readback(req.url, prepared.binding);
        if (options.primary?.badProbe) response.proof.nonce = `0x${"0".repeat(64)}`;
        if (fault === "wrong") response.proof.nonce = `0x${"0".repeat(64)}`;
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(response));
        return;
      }
      if (req.url === "/api/public/community") {
        if (bootFailuresRemaining > 0) {
          bootFailuresRemaining--;
          res.writeHead(503).end("booting");
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              communityId: auth.draft.enrollment.communityId,
            }),
          );
        return;
      }
      if (req.url === "/api/capabilities") {
        if (offline) offline.capabilities++;
        setupNonces.push(req.headers["x-pirate-setup-nonce"]);
        if (capabilityWarmupFalseRemaining > 0) {
          capabilityWarmupFalseRemaining--;
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(
              JSON.stringify({
                schema: "pirate.community-capabilities/1",
                upload: false,
                publication: false,
              }),
            );
          return;
        }
        const active =
          activateOnStart && state.startedAt !== initialStartedAt
            ? {
                schema: "pirate.community-capabilities/1",
                upload: true,
                publication: true,
                ...(options.practice
                  ? { study: true, studyRuntime: "private-v5", learningServiceMode: "internal" }
                  : {}),
              }
            : capabilitiesPayload;
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(active));
        return;
      }
      res.writeHead(404).end();
    })();
  });

  const holder = await processIdentity(process.pid);
  assert(holder);
  let onNowRead: (() => void) | undefined;
  const openService = async (wizardDirectory?: string) => {
    const controlDir = await mkdtemp(join(root, "lease-"));
    await privateDirectory(controlDir);
    const lease = await acquireOperation(
      controlDir,
      "web2-act",
      installationId,
      {},
      holder.pidNamespace,
    );
    const inputs: Web2InstallationHostInputs = {
      release,
      applicationRelease,
      trust,
      lease,
      target,
      ingress,
      chain: { ...auth.authority, initialSetup: options.initialSetup ?? (!!options.application && !options.practice) },
      ...(options.practice
        ? { privatePracticeTemplate: options.practice }
        : {}),
      ...(wizardDirectory ? { wizardDirectory } : {}),
      currentAdmissionFile: admissionFile,
      minimumGeneration: 1,
      planDirectory: planDir,
      hostFingerprint,
      nativeRuntimeDirectory: runtimeDir,
      now: () => {
        onNowRead?.();
        return currentNowMs;
      },
      signProfile: async (body) => issue(body),
    };
    const service = offline
      ? await offline.open(inputs, body => issue(body))
      : await createWeb2Installation(inputs);
    return { service, lease };
  };

  const activationFile = join(
    dirname(admissionFile),
    "web2-publishing-activation.json",
  );
  // Prepare the original install plan and seed web2-start-intent.json so the
  // container represents an already-installed running community service.
  const firstOpened = await openService();
  const firstService = firstOpened.service;
  const prepared = await firstService.prepare(auth.draft);
  const selection = {
    planId: prepared.planId,
    planDigest: prepared.planDigest,
  };
  await retainWeb2Record(planDir, "web2-start-intent", {
    ...selection,
    targetDigest,
    installationId,
  });

  const runtime = options.application && await communityRuntime();
  if (runtime) await applyCatalogObligations(runtime.db);
  if (runtime) {
    t.after(() => runtime.dispose());
    const original = nativeCanonical({
      schema: "pirate.web2-native-application-original/1",
      trust, durableScope: fullReleaseBody.graph.durableScope,
      record: JSON.parse(await readFile(join(planDir, "web2-original.json"), "utf8")),
      release: applicationRelease,
    });
    await applyNativeBusiness(runtime.db);
    await initializeWeb2NativeOriginal(runtime.db, original);
    const practice = options.practice ? buildWeb2PrivatePracticeFromPolicy(
      auth.draft.deployment, fullReleaseBody.graph.durableScope, options.practice,
    ) : undefined;
    const speech = options.practice?.learning && speechRepairFixture({
      communityId: auth.draft.enrollment.communityId, ...options.practice.learning.speechAdmission,
    });
    if (speech) t.after(() => speech.close());
    // As in web2-launch.ts, practice is bound only once Approval 4 is signed.
    const approved = () => existsSync(join(dirname(admissionFile), "web2-private-practice-activation.json"));
    const applicationEnv = async () => ({
      SPEECH_BUDGET: speech?.env.SPEECH_BUDGET,
      ...Object.fromEntries((approved() ? practice?.applicationBindings ?? [] : []).flatMap(
        b => b.text !== undefined ? [[b.name, b.text]] : [])),
      DB: runtime.db, MEDIA: runtime.media, JOBS: { send: async () => {} },
      ASSETS: { fetch: async () => new Response("fixture") },
      COMMUNITY_PIN_SERVICE: { fetch: async () => new Response(null, { status: 503 }) },
      COMMUNITY_NAME: auth.draft.name, PLAN_ID: auth.draft.deployment.planId,
      WEB2_DANCE_OWNER_CONTEXT_EXPIRES_AT: practiceProposal?.expiresAtSeconds.toString(),
      KARAOKE_OPERATOR: { fetch: async () => new Response(null, { status: 503 }) },
      KARAOKE_SIGNER_PRIVATE_KEY: "0x" + "11".repeat(32),
      DANCE_PRIVATE_V2_RENDERER: { fetch: async () => new Response(null, { status: 503 }) },
      APPLICATION_PROFILE_HASH: hashText("fixture"),
      COMMUNITY_DEPLOYMENT_PROFILE_JSON: JSON.stringify(auth.draft.deployment),
      NATIVE_APPLICATION_ORIGINAL_JSON: original,
      WEB2_PUBLISHING_ACTIVATION_JSON: await readFile(activationFile, "utf8"),
      COMMUNITY_PUBLISHER_PRIVATE_KEY: "0x" + "11".repeat(32),
    } as never);
    applicationFetch = async (request) => linuxApplication.fetch(request, await applicationEnv());
    applicationTick = async () => linuxApplication.scheduled({} as never, await applicationEnv());
  }
  const planForActivation = {
    installationId,
    generation: 1,
    planId: prepared.planId,
    draft: auth.draft,
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const cfg = auth.draft.configuration;
  const ownerWallet = cfg.controller;
  const grantDraft = {
    schema: "pirate.owner-publishing-grant/1" as const,
    sha256: ("0x" + "00".repeat(32)) as `0x${string}`,
    communityId: cfg.communityId,
    communityOrigin: auth.draft.origin,
    ownerWallet,
    policy: cfg.policies.admission,
    destination: {
      chainId: cfg.chainId,
      postsContract: cfg.postsContract,
      publisher: cfg.publisher,
    },
    validFrom: nowSec - 60,
    expiresAt: nowSec + 3600,
    limits: {
      songs: 3,
      pinAdds: 15,
      pinBytes: String(64 * 1024 * 1024),
      recognitionRequests: 12,
      postFeeWei: "90000000000000",
    },
  };
  const ownerGrant = validateOwnerGrant({
    ...grantDraft,
    sha256: ownerGrantDigest(grantDraft),
  });
  const grantScope = {
    schema: "pirate.web2-owner-grant-scope/1" as const,
    enrollmentId: auth.draft.enrollment.enrollmentId,
    installationId: cfg.installationId,
    hostInstallationId: installationId,
    deploymentDigest: hashJson(auth.draft.deployment) as `0x${string}`,
    communityId: cfg.communityId,
    origin: auth.draft.origin,
    controller: cfg.controller,
    ownerWallet,
    policy: cfg.policies.admission,
    chainId: 6343 as const,
    postsContract: cfg.postsContract,
    publisher: cfg.publisher,
  };
  const selBody = {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    scope: grantScope,
    grant: ownerGrant,
    admissionReference: "fixture-admission-ref",
  };
  const grantSelection = {
    ...selBody,
    selectionDigest: hashJson(selBody) as `0x${string}`,
  };
  const authBody = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId: cfg.communityId,
    ownerWallet,
    policy: cfg.policies.admission,
    validFrom: ownerGrant.validFrom,
    expiresAt: ownerGrant.expiresAt,
  };
  const ownerAuth = {
    authorization: authBody,
    signature: await web2Controller.signTypedData(
      ownerAuthorizationTypedData(authBody, cfg),
    ),
  };
  const attBody = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection: grantSelection,
    authorization: ownerAuth,
    custodyBindingDigest: hashText("fixture-custody-binding") as `0x${string}`,
  };
  const baseAttachment = {
    ...attBody,
    digest: hashJson(attBody) as `0x${string}`,
  };
  const writeSignedActivation = async (
    managedProfileGeneration?: number,
    attachment: Web2PublishingAttachment = baseAttachment,
  ) => {
    const body = web2PublishingActivationBodyFor({
      plan: planForActivation,
      attachment,
      ...(managedProfileGeneration !== undefined
        ? {
            managedProfileHash: hashText(
              `managed-profile-gen-${managedProfileGeneration}`,
            ) as `0x${string}`,
            managedProfileGeneration,
          }
        : {}),
    });
    const signed = issue(body);
    await writeFile(activationFile, canonical(signed) + "\n", { mode: 0o600 });
    return canonicalDigest(body);
  };

  return {
    root,
    planDir,
    issue,
    probes, setupNonces, finalFaults, finalReads, runtime, applicationFetch, applicationTick, ingress,
    activationFile,
    installationId,
    selection,
    docker,
    initialStartedAt,
    firstService,
    prepared,
    firstLease: firstOpened.lease,
    openService,
    writeAdmission,
    writeSignedActivation,
    /** Leave the records of a completed upgrade to generation 2 behind, as the
     * upgrade command does, and open the site from them. The signed activations
     * stay those of generation 1. */
    async completeUpgrade(change: (plan: Web2InstallPlan) => Web2InstallPlan = plan => plan) {
      const bound = JSON.parse(await readFile(join(planDir, "web2-bound-runtime.json"), "utf8")) as {
        release: typeof release; applicationRelease: typeof applicationRelease };
      const original = JSON.parse(await readFile(join(planDir, "web2-original.json"), "utf8")) as SignedRecord<Web2InstallPlan>;
      const durableScope = original.body.durableScope;
      const enrollment = await authenticateWeb2InstallEnrollment({ ...auth.authority,
        ...(options.practice ? { privatePracticeRevision: web2PrivatePracticeRevisionBinding(options.practice) } : {}),
      }, original.body.draft, undefined, approvalAcceptedAt(original.body));
      assert.equal(enrollment.schema, "pirate.linux-web2-enrollment-evidence/1");
      const originalNative: Web2NativeOriginal = { schema: "pirate.web2-native-application-original/1",
        record: original, release: bound.applicationRelease, trust, durableScope };
      const originalNativeDigest = nativeDigest(originalNative);
      const releaseSha256 = canonicalDigest(bound.release.body);
      const upgrade: Web2NativeUpgrade = { schema: "pirate.web2-native-application-upgrade/1",
        originalDigest: originalNativeDigest, previousGeneration: 1,
        previousPlanDigest: nativeDigest(original.body), previousReleaseSha256: releaseSha256, releaseSha256,
        record: issue(change({ ...original.body, generation: 2, enrollment })),
        release: bound.applicationRelease, trust, durableScope };
      const upgradeDigest = nativeDigest(upgrade);
      const save = (path: string, value: unknown) => writeFile(path, canonical(value) + "\n", { mode: 0o600 });
      await save(join(planDir, "web2-original-native.json"), originalNative);
      await save(join(planDir, "web2-upgrade.json"), upgrade);
      const about = { installationId, durableScope, originalDigest: originalNativeDigest, previousGeneration: 1, generation: 2,
        upgradeDigest, priorPolicyDigest: hash("prior policy"), successorPolicyDigest: hash("successor policy") };
      await save(join(planDir, "web2-upgrade-completed.json"), {
        schema: "pirate.web2-state-preserving-upgrade-completed/1", ...about, targetDigest: original.body.targetDigest });
      // Each call stands for the only finished update of the site.
      const opened = join(target.maintenanceDirectory, "backups/upgrade-opened");
      await rm(opened, { recursive: true, force: true });
      await mkdir(opened, { recursive: true, mode: 0o700 });
      await save(join(opened, "web2-upgrade-opened-" + upgradeDigest + ".json"),
        { schema: "pirate.web2-upgrade-opened/1", ...about, openedAt: "2026-12-28T00:00:00Z" });
      await save(join(planDir, "web2-launch.json"), { schema: "pirate.linux-web2-launch/1",
        release: bound.release, applicationRelease: bound.applicationRelease, trust,
        currentAdmissionFile: admissionFile, minimumGeneration: 2, privateRuntimeDirectory: runtimeDir,
        maintenanceDirectory: target.maintenanceDirectory, upgradeDigest });
      const { body: admission } = JSON.parse(await readFile(admissionFile, "utf8")) as { body: object };
      await save(admissionFile, issue({ ...admission, generation: 2 }));
      return async () => {
        const controlDir = await mkdtemp(join(root, "lease-"));
        await privateDirectory(controlDir);
        return createWeb2Installation({
          release: bound.release, applicationRelease: bound.applicationRelease, trust,
          lease: await acquireOperation(controlDir, "web2-act", installationId, {}, holder.pidNamespace),
          target, ingress, chain: { ...auth.authority },
          ...(options.practice ? { privatePracticeTemplate: options.practice } : {}),
          wizardDirectory: join(planDir, "wizard"), currentAdmissionFile: admissionFile, minimumGeneration: 2,
          planDirectory: planDir, hostFingerprint, nativeRuntimeDirectory: runtimeDir, now: () => currentNowMs,
          activeUpgrade: { upgrade, upgradeDigest, originalNativeDigest },
          // The records as they are now. The updater's own check needs its whole release.
          async completedUpgrade() {
            const read = async (name: string) => JSON.parse(await readFile(join(planDir, name), "utf8"));
            const now: Web2NativeUpgrade = await read("web2-upgrade.json"), native: Web2NativeOriginal = await read("web2-original-native.json");
            return { completed: await read("web2-upgrade-completed.json"), originalPlan: native.record.body, originalNative: native,
              originalNativeDigest: nativeDigest(native), upgrade: now, upgradePlan: now.record.body, upgradeDigest: nativeDigest(now),
              launch: await read("web2-launch.json") };
          },
          signProfile: async () => assert.fail("an upgraded site signs no profile"),
        });
      };
    },
    async retainPracticeApproval(restartElapsedMs: number) {
      assert(practiceProposal);
      await writeFile(join(planDir, "wizard", "web2-activation-sidecar.json"),
        canonical({...practiceProposal, confirmedOnChain:true, live:true,
          transactionHash:fixtureActivation, restartElapsedMs}) + "\n",
        {flag:"wx",mode:0o600});
    },
    async activatePractice(confirmed?: {uri:string; sha256:Hex; transactionHash:Hex; sidecar: NonNullable<typeof practiceProposal>}) {
      assert(options.practice?.learning);
      const pin = confirmed ?? await offline!.revisionTwo(options.practice.learning.contract);
      if (confirmed) practiceProposal = confirmed.sidecar;
      if (offline && options.practice.dance) {
        const { sidecar } = await web2ActivationProposal(offline.draft, {
          communityId: offline.draft.enrollment.communityId,
          directoryAddress: offline.draft.configuration.directory,
          learningRecords: options.practice.learning.contract,
          danceVerdicts: options.practice.dance.source.domain.verifier,
        }, 1700000000);
        assert.equal(sidecar.configurationSha256, pin.sha256);
        assert.equal(sidecar.configurationUri, pin.uri);
        practiceProposal = sidecar;
      }
      const body = web2PrivatePracticeActivationBodyFor({
        danceOwnerContextExpiresAtSeconds: practiceProposal?.expiresAtSeconds,
        plan: planForActivation,
        configurationRevision: 2,
        configurationUri: pin.uri,
        configurationSha256: pin.sha256,
        activationTransactionHash: confirmed?.transactionHash ?? fixtureActivation,
        privatePractice: options.practice,
      });
      const path = join(
        dirname(admissionFile),
        "web2-private-practice-activation.json",
      );
      await writeFile(
        path,
        canonical(issue(body)) + "\n",
        { mode: 0o600 },
      );
      return canonicalDigest(body);
    },
    setNow: (ms: number) => {
      currentNowMs = ms;
    },
    setOnNowRead: (fn?: () => void) => {
      onNowRead = fn;
    },
    setBootFailures: (n: number) => {
      bootFailuresRemaining = n;
    },
    setCapabilityWarmupFalse: (n: number) => {
      capabilityWarmupFalseRemaining = n;
    },
    setActivateOnStart: (v: boolean) => {
      activateOnStart = v;
    },
    setCapabilities: (payload: Record<string, unknown>) => {
      capabilitiesPayload = payload;
    },
    getNow: () => currentNowMs,
    draft: auth.draft,
    setChainNow: auth.setNow,
  };
}

test(
  "createWeb2Installation finishes an install it planned before the approval expired",
  { timeout: 120_000 },
  async (t) => {
    const now = Math.floor(Date.now() / 1000);
    const h = await createInstallationHarness(t, { approvalExpiresAt: now + 60 });
    t.after(() => h.firstService.shutdownService().catch(() => {}));
    h.setChainNow(BigInt(now + 120));
    const { service } = await h.openService();
    t.after(() => service.shutdownService().catch(() => {}));
    const again = await service.prepare(h.draft);
    assert.deepEqual(
      { planId: again.planId, planDigest: again.planDigest },
      h.selection,
    );
    // Without the signed plan, the same approval is refused.
    await rm(join(h.planDir, "web2-original.json"));
    await assert.rejects(
      service.prepare(h.draft),
      /install_enrollment_authorization_expired/,
    );
  },
);

for (const scenario of [3, 4, "recovery", "launch", "unreported"] as const) test(
  scenario === "unreported"
    ? "a start finds an Approval 4 on the chain whose transaction was never reported, failed or never landed, and acts on no other" :
  scenario === "launch"
    ? "a launch plan without a registration passes Approvals 3 and 4 while safe stays behind the registration" :
  "Approval " + (scenario === "recovery" ? "3 restart recovers a dispatched registration" :
    scenario + " restart verifies actual application without publishing the included configuration"),
  { timeout: 110_000 },
  async (t) => {
    const launch = scenario === "launch" || scenario === "unreported";
    const step = scenario === "recovery" || launch ? 3 : scenario;
    const app = await installationAuthorityFixture();
    t.after(app.close);
    const rpc = createPublicClient({ chain: app.chain.client.chain, transport: http(app.chain.deployment.rpcUrl), cacheTime: 0 });
    const practice = renewalPractice(app.draft, tmpdir());
    if (step === 4 || launch) {
      // A launch deploys both contracts before the community is registered.
      if (launch) assert.equal(await app.chain.rpc("evm_revert", [app.chain.beforeRegistration]), true);
      await app.chain.rpc("anvil_setNextBlockBaseFeePerGas", ["0x2540be400"]);
      await app.chain.rpc("evm_mine", []);
      await app.chain.rpc("anvil_setCode", [CANONICAL_CREATE2_FACTORY, CANONICAL_CREATE2_FACTORY_RUNTIME]);
      const activation = await deployCommunityActivation({
        rpcUrl: app.chain.deployment.rpcUrl,
        privateKey: ("0x" + "61".repeat(32)) as Hex,
        directory: app.draft.configuration.directory,
        posts: app.draft.configuration.postsContract,
        communityKey: app.chain.profile.communityKey,
        dryRun: false,
      });
      assert(activation.source);
      practice.learning!.contract = activation.source.pin.learningRecords;
      practice.dance!.source = activation.source;
      if (launch) app.chain.beforeRegistration = await app.chain.rpc("evm_snapshot");
    }
    const held = await app.chain.holdSafe(step === 3 ? 0n : undefined);
    const initial = await rpc.getBlock({ blockTag: "safe" });
    assert.equal(initial.number, held);
    const application = { ...app, authority: { ...app.authority, client: rpc,
      now: () => BigInt(Math.floor(Date.now() / 1000)) } };
    const h = await createInstallationHarness(t, {
      application, practice: step === 4 || launch ? practice : undefined,
      ...(launch ? { initialSetup: true } : {}),
      ...(scenario === "recovery" || launch ? {
        pendingRegistration: !launch, approvalExpiresAt: Math.floor(Date.now() / 1000) + 1800,
      } : {}),
    });
    t.after(() => h.firstService.shutdownService().catch(() => {}));
    let checkpoint: unknown = app.chain.beforeRegistration;
    if (scenario === "recovery" || launch) {
      checkpoint = await app.chain.rpc("evm_snapshot");
      const { rawTransaction, transactionHash } = app.chain.original;
      // The deployment above raised the base fee past this signed fee cap.
      if (launch) await app.chain.rpc("anvil_setNextBlockBaseFeePerGas", ["0xf4240"]);
      assert.equal(await app.chain.rpc("eth_sendRawTransaction", [rawTransaction]), transactionHash);
      await app.chain.rpc("evm_mine");
      assert.equal((await rpc.getTransactionReceipt({ hash: transactionHash })).status, "success");
      if (launch) assert.deepEqual(h.draft.enrollment.operations, []);
      else assert.equal(h.draft.enrollment.operations[0]!.receipt, null);
    }
    const originalPlan = JSON.parse(await readFile(join(h.planDir, "web2-original.json"), "utf8")).body;
    if (launch) assert.equal(originalPlan.enrollment.schema, "pirate.linux-web2-installation-authorization/1");
    assert.equal("includedBlock" in originalPlan.enrollment, step === 3);
    assert.equal("safeBlock" in originalPlan.enrollment, step === 4);
    const publishing = await h.writeSignedActivation(1);
    assert(h.applicationFetch);
    const record = JSON.parse(await readFile(h.activationFile, "utf8")).body;
    const probe = () => h.applicationFetch!(new Request(h.draft.origin + "/api/capabilities",
      { headers: { "X-Pirate-Setup-Peer": "loopback", "X-Pirate-Setup-Attachment": record.attachment.digest,
        "X-Pirate-Setup-Nonce": "4".repeat(64) } }));
    const checkProbe = async () => {
      const revision = (await readWeb2InstallationDirectory(
        { ...application.authority, initialSetup: true }, app.chain.profile)).config;
      const query = new URLSearchParams({ enrollmentId: h.draft.enrollment.enrollmentId,
        communityId: revision.communityId, installationId: revision.installationId, nonce: hashText("public") });
      const external = await h.applicationFetch!(new Request(
        h.draft.origin + "/.well-known/pirate-community.json?" + query,
        { headers: { "X-Pirate-Setup-Revision": hashJson(revision) } }));
      assert.equal(external.status, 503);
      const received = await external.json() as Record<string, unknown>;
      assert.equal(received.proof, undefined);
      assert.equal(received.configuration, undefined);
      const response = await probe();
      const body = await response.json() as Record<string, unknown>;
      assert.equal(response.status, 503, JSON.stringify(body));
      assert.equal(body.error, "community_registration_confirming");
      assert.match(String(body.proof), /^0x[a-f0-9]{64}$/);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(body.publication, undefined);
    };
    if (step === 3) {
      await checkProbe();
      const result = await h.firstService.activatePublishing!(h.selection, publishing);
      assert.equal(result.state, "running");
    }
    if (launch) {
      // A warm probe searches from the approval and fetches no document again.
      app.chain.logSearches.length = app.chain.documentReads.length = 0;
      assert.match(String((await (await probe()).json() as { proof?: string }).proof), /^0x[a-f0-9]{64}$/);
      assert(app.chain.logSearches.length > 0);
      assert(app.chain.logSearches.every(from => from >= BigInt(originalPlan.enrollment.includedBlock)));
      assert.deepEqual(app.chain.documentReads, []);
    }
    if (step === 4 || launch) {
      if (step === 4) {
        // Seed the previous Approval 3 receipt from this running test
        // container. The step 3 case exercises that restart directly.
        const prior = await h.docker.readState();
        await writeFile(join(h.planDir, "web2-publishing-activation-applied.json"), canonical({
          schema: "pirate.web2-publishing-activation-applied/1", ...h.selection,
          activationDigest: publishing,
          containers: [{ key: "application", id: prior.containerId, startedAt: prior.startedAt }],
        }), { flag: "wx", mode: 0o600 });
      }
      const { sidecar, rev2Bytes } = await web2ActivationProposal(app.draft, {
        learningRecords: practice.learning!.contract, communityId: app.draft.enrollment.communityId,
        danceVerdicts: practice.dance!.source.domain.verifier,
        directoryAddress: app.draft.configuration.directory,
      }, Math.floor(Date.now() / 1000));
      app.chain.contents.set(sidecar.configurationUri.slice(7), rev2Bytes);
      const wallet = createWalletClient({
        chain: app.chain.client.chain, account: web2Controller, transport: http(app.chain.deployment.rpcUrl),
      });
      const beforeApproval = await app.chain.rpc("evm_snapshot"), sent: Hex[] = [];
      for (const call of sidecar.batch.calls) {
        const hash = await wallet.sendTransaction({ to: call.address, data: call.data, value: 0n,
          // The lowered base fee is below the tip that the client would add.
          ...(launch ? { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n } : {}) });
        assert.equal((await rpc.waitForTransactionReceipt({ hash })).status, "success");
        sent.push(await app.chain.rpc("eth_getRawTransactionByHash", [hash]) as Hex);
      }
      const read = await readWeb2InstallationDirectory(
        { ...application.authority, initialSetup: true }, app.chain.profile);
      const { args, transactionHash } = read.configurationEvidence.log;
      // A stop before the server has signed the approval. The application was
      // started without it, so the start must not ask it for the new settings:
      // it opens the setup again, which then signs and restarts.
      await h.firstService.shutdownService();
      const wizard = join(h.planDir, "wizard");
      await mkdir(wizard, { recursive: true, mode: 0o700 });
      if (scenario === "unreported") {
        // The chain has the approval and safe covers it, but the sidecar is
        // still the one that was prepared. Waiting would change nothing.
        app.chain.releaseSafe();
        await app.chain.rpc("anvil_mine", ["0x40", "0x0"]);
        assert.equal(sidecar.transactionHash, null);
        const save = (value: object) => writeFile(join(wizard, "web2-activation-sidecar.json"),
          canonical(value) + "\n", { mode: 0o600 });
        // Another prepared approval is not the one on the chain.
        for (const other of [{ configurationSha256: hashText("other") }, { expiresAtSeconds: sidecar.expiresAtSeconds + 1 }]) {
          await save({ ...sidecar, ...other });
          const { service } = await h.openService(wizard);
          await assert.rejects(service.resumeOriginal(), { code: "install_current_authority_changed" });
          await service.shutdownService();
        }
        // The same approval from a second tab fails: the first one was in time.
        const failed = await wallet.sendTransaction({ to: sidecar.batch.calls[0]!.address, data: sidecar.batch.calls[0]!.data,
          value: 0n, gas: 3_000_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000_000n });
        assert.equal((await rpc.waitForTransactionReceipt({ hash: failed })).status, "reverted");
        const recorded = (hash: Hex) => ({ ...sidecar, transactionHash: hash, activationPending: true });
        for (const saved of [sidecar, recorded(failed), recorded(hashText("never landed"))]) {
          await save(saved);
          const { service: found } = await h.openService(wizard);
          t.after(() => found.shutdownService().catch(() => {}));
          assert.equal((await found.resumeOriginal())?.state, "running");
          await found.shutdownService();
        }
        // The same recorded transaction, while the chain has a second revision
        // with another owner, or with another contract.
        const first = structuredClone(app.chain.current()), contract = practice.learning!.contract;
        let checkpoint = beforeApproval;
        for (const change of [
          () => app.chain.transferController(web2Admin, contract),
          async () => {
            const other = await app.chain.deployLearningResultsV5();
            await app.chain.publishRevision(() => ({ ...first, configurationRevision: 2, learningRecords: other }));
          },
        ]) {
          assert.equal(await app.chain.rpc("evm_revert", [checkpoint]), true);
          checkpoint = await app.chain.rpc("evm_snapshot");
          await change();
          // A new process has read nothing of the chain before.
          application.authority.client = createPublicClient({ chain: app.chain.client.chain,
            transport: http(app.chain.deployment.rpcUrl), cacheTime: 0 });
          const { service } = await h.openService(wizard);
          await assert.rejects(service.resumeOriginal(), { code: "install_current_authority_changed" });
          await service.shutdownService();
        }
        // The start signs nothing. That stays with the page, which is open now.
        assert.equal(existsSync(join(dirname(h.activationFile), "web2-private-practice-activation.json")), false);
        return;
      }
      await writeFile(join(wizard, "web2-activation-sidecar.json"), canonical({ ...sidecar, transactionHash,
        confirmedOnChain: true, activationPending: true, live: false }) + "\n", { mode: 0o600 });
      const starts = (await h.docker.readState()).startCount;
      const { service: unsigned } = await h.openService(wizard);
      t.after(() => unsigned.shutdownService().catch(() => {}));
      const began = Date.now(), asked = h.probes.length;
      assert(await unsigned.resumeOriginal());
      assert(Date.now() - began < 30_000, "it does not wait for the application");
      assert.equal((await h.docker.readState()).startCount, starts);
      // The application without the approval vouches for nothing in between.
      for (const p of h.probes.splice(asked).filter(p => p.path === "/.well-known/pirate-community.json" && p.status !== 200)) {
        assert.equal(p.status, 503);
        assert.deepEqual(Object.keys(JSON.parse(p.body)), ["error"]);
      }
      const activation = await h.activatePractice({ uri: args.uri, sha256: args.sha256Digest, transactionHash, sidecar });
      await checkProbe();
      {
        // Its block is replaced after the signature. A start waits, as the
        // launcher does, until the same transactions are included again.
        await unsigned.shutdownService();
        assert.equal(await app.chain.rpc("evm_revert", [beforeApproval]), true);
        const { service: waiting } = await h.openService(wizard);
        const codes: unknown[] = [];
        await waitForFreshWeb2ServiceResume(async () => { await waiting.resumeOriginal(); }, {
          pollIntervalMs: 10, maxWaitMs: 60_000,
          onWait: ({ error }) => { codes.push((error as CommunityError).code); },
          sleep: async () => { if (codes.length === 1) for (const raw of sent) {
            await app.chain.rpc("eth_sendRawTransaction", [raw]);
            await app.chain.rpc("evm_mine");
          } },
        });
        assert.deepEqual(codes, ["web2_activation_transaction_pending"]);
        await waiting.shutdownService();
      }
      const { service: approved } = await h.openService(wizard);
      t.after(() => approved.shutdownService().catch(() => {}));
      const result = await approved.activatePrivatePractice!(h.selection, activation);
      assert.equal(result.state, "running");
      await assert.rejects(inspectCommunityCapabilities(h.ingress, undefined, 5_000, {
        attachment: record.attachment.digest, draftDigest: hashJson(h.draft),
        activationTransactionHash: hashText("wrong activation"),
        configurationSha256: args.sha256Digest, study: true, karaoke: true, dance: true,
      }), /application_boot_pending/);
      // The setup service stops and the permanent one starts from the same
      // files. Safe has not moved, so neither start may ask it.
      await approved.shutdownService();
      const stopped = await h.docker.readState();
      await h.docker.writeState({ ...stopped, running: false, pid: 0 });
      const { service: permanent } = await h.openService();
      t.after(() => permanent.shutdownService().catch(() => {}));
      await permanent.resumeOriginal();
      const reopened = await h.docker.readState();
      assert.equal(reopened.running, true);
      assert.equal(reopened.startCount, stopped.startCount + 1);
    }
    assert.equal((await rpc.getBlock({ blockTag: "safe" })).number, held);
    // Even a signed first-install readback cannot publish a speculative
    // configuration or supply registration evidence to an external consumer.
    const challenged = h.probes.filter(p => p.path === "/.well-known/pirate-community.json");
    if (scenario === "recovery") {
      const cold = challenged.shift()!;
      assert.equal(cold.status, 503);
      assert.equal(JSON.parse(cold.body).error, "installation_readback_unavailable");
    }
    assert.ok(challenged.length >= 2);
    for (const p of challenged) {
      assert.equal(p.status, 503);
      assert.equal(JSON.parse(p.body).configuration, undefined);
      assert.equal(JSON.parse(p.body).error, "community_registration_confirming");
      const { schema: _schema, signature, ...message } = parseInstallationReadbackProof(JSON.parse(p.body).proof);
      assert.notEqual((await recoverTypedDataAddress({
        ...installationReadbackTypedData(app.draft.configuration, message), signature,
      })).toLowerCase(), message.publisher);
    }
    const capabilities = h.probes.filter(p => p.path === "/api/capabilities");
    assert.ok(capabilities.length > 0);
    for (const p of capabilities) {
      assert.equal(p.status, 503);
      assert.match(JSON.parse(p.body).proof, /^0x[a-f0-9]{64}$/);
      assert.equal(JSON.parse(p.body).publication, undefined);
    }
    assert(h.runtime);
    assert.equal(await h.runtime.db.prepare(
      "SELECT revision FROM public_configurations WHERE revision>=?").bind(step - 2).first(), null);
    // Visitors see the site from the included block. A challenge signed by the
    // wallet of a member is accepted, and nothing was written to durable state.
    const site = (path: string, init?: RequestInit) => h.applicationFetch!(new Request(h.draft.origin + path, init));
    for (const path of ["/.well-known/pirate-client.json", "/api/public/community", "/api/feed", "/api/capabilities"]) {
      const open = await site(path);
      assert.equal(open.status, 200, `${path}: ${await open.clone().text()}`);
    }
    const signIn = async (path: string, body: unknown) => {
      const answer = await site(path, { method: "POST", body: JSON.stringify(body),
        headers: { origin: h.draft.origin, "content-type": "application/json" } });
      const value = await answer.json() as Record<string, any>;
      assert.equal(answer.status, 200, `${path}: ${JSON.stringify(value)}`);
      return value;
    };
    const challenge = await signIn("/api/auth/challenge", { address: web2Controller.address });
    const signedIn = await signIn("/api/auth/verify", { id: challenge.id,
      signature: await web2Controller.signMessage({ message: challenge.message }) });
    assert.equal(signedIn.authenticated, true);
    // Work in the background waits for the safe block. It must not act on the
    // configuration before this one, which would end a new post for good.
    await assert.rejects(h.applicationTick!(), /community_registration_confirming/);
    assert.equal(await h.runtime.db.prepare(
      "SELECT revision FROM public_configurations WHERE revision>=?").bind(step - 2).first(), null);
    // Remove the registration's canonical block. No cached startup proof
    // can attest the orphan, including on a second request to the same worker.
    assert.equal(await app.chain.rpc("evm_revert", [checkpoint]), true);
    const afterReorg = await probe();
    assert.equal(afterReorg.status, 503);
    assert.equal((await afterReorg.json() as {proof?:string}).proof, undefined);
  },
);

test(
  "createWeb2Installation enforces mutation-boundary buffer, exact activation reconciliation, single-flight, warmup, and real foreground beforeListen/resumeOriginal recovery",
  { timeout: 365_000 },
  async (t) => {
    const h = await createInstallationHarness(t);
    const services: Array<Awaited<ReturnType<typeof h.openService>>["service"]> = [
      h.firstService,
    ];
    t.after(async () => {
      for (const s of services) await s.shutdownService().catch(() => {});
    });

    const activationDigest = await h.writeSignedActivation(1);
    const fullBuffer = publishingActivationAdmissionBufferMs(false);
    const startBuffer = publishingActivationStartAdmissionBufferMs(false);
    assert.equal(fullBuffer, 45_000 + 45_000 + 180_000 + 60_000 + 30_000);
    assert.equal(startBuffer, 45_000 + 180_000 + 60_000 + 30_000);
    assert.equal(
      publishingActivationAdmissionBufferMs(true),
      45_000 + 45_000 + 210_000 + 60_000 + 30_000,
    );
    assert.equal(
      publishingActivationStartAdmissionBufferMs(true),
      45_000 + 210_000 + 60_000 + 30_000,
    );

    // 1. Pre-attach read-only checkPublishingActivation and activatePublishing both
    //    refuse BEFORE stopping container or persisting intent when buffer is short.
    await h.writeAdmission(h.getNow() + fullBuffer - 5_000);
    await assert.rejects(
      h.firstService.checkPublishingActivation!(h.selection),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_host_admission_buffer_insufficient",
    );
    await assert.rejects(
      h.firstService.activatePublishing!(h.selection, activationDigest),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_host_admission_buffer_insufficient",
    );
    assert.equal(
      (await h.docker.readState()).stopCount,
      0,
      "running container must remain untouched when admission buffer is insufficient",
    );
    await assert.rejects(
      lstat(join(h.planDir, "web2-publishing-activation-restart.json")),
      { code: "ENOENT" },
    );

    // 2. Mutation-boundary stop fence: admission starts adequate, then slips below
    //    fullBuffer right before Docker container stop spawns -> 0 stops issued.
    const boundaryExpiresAt = h.getNow() + fullBuffer + 10_000;
    await h.writeAdmission(boundaryExpiresAt);
    let nowReads = 0;
    // Advance clock once the pre-intent check has passed so stopForRestart's
    // mutation-boundary assertCurrent catches the shortfall before docker stop.
    h.setOnNowRead(() => {
      nowReads++;
      if (nowReads === 8) {
        h.setNow(boundaryExpiresAt - fullBuffer + 1_000);
      }
    });
    await assert.rejects(
      h.firstService.activatePublishing!(h.selection, activationDigest),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_host_admission_buffer_insufficient",
    );
    h.setOnNowRead(undefined);
    assert.equal(
      (await h.docker.readState()).stopCount,
      0,
      "mutation-boundary fence must abort before docker container stop runs",
    );

    // 3. Concurrent calls share one in-flight activation restart (1 stop, 1 start)
    //    and wait through slow 503 boot + false-to-true capability warmup.
    await h.writeAdmission(h.getNow() + 3_600_000);
    h.setBootFailures(2);
    h.setCapabilityWarmupFalse(2);
    const st = await h.docker.readState();
    await h.docker.writeState({ ...st, stopDelayMs: 300 });
    const [obsA, obsB] = await Promise.all([
      h.firstService.activatePublishing!(h.selection, activationDigest),
      h.firstService.activatePublishing!(h.selection, activationDigest),
    ]);
    assert.equal(obsA.state, "running");
    assert.equal(obsB.state, "running");
    const afterFirst = await h.docker.readState();
    assert.equal(afterFirst.stopCount, 1, "concurrent calls issue exactly 1 stop");
    assert.equal(afterFirst.startCount, 1, "concurrent calls issue exactly 1 start");
    assert.notEqual(afterFirst.startedAt, h.initialStartedAt);
    const appliedStat = await lstat(
      join(h.planDir, "web2-publishing-activation-applied.json"),
    );
    assert.equal(appliedStat.mode & 0o777, 0o600);
    await assert.rejects(
      lstat(join(h.planDir, "web2-publishing-activation-restart.json")),
      { code: "ENOENT" },
      "completed restart intent is cleared after durable applied receipt",
    );

    // 4. Exact activation reconciliation — Case A (already-applied exact digest):
    //    Re-activating the exact same activationDigest while the recorded
    //    container (id + StartedAt) is still running issues 0 stops and 0 starts.
    const obsRepeat = await h.firstService.activatePublishing!(
      h.selection,
      activationDigest,
    );
    assert.equal(obsRepeat.state, "running");
    const afterRepeat = await h.docker.readState();
    assert.equal(afterRepeat.stopCount, 1, "no unnecessary stop on already-applied exact activation");
    assert.equal(afterRepeat.startCount, 1, "no unnecessary start on already-applied exact activation");

    // 5. Exact activation reconciliation — Case B (new managed-profile generation
    //    digest v2 while /api/capabilities STILL returns true/true from v1):
    //    Even with a persisted v2 intent and unchanged StartedAt, true/true alone
    //    cannot skip the controlled restart!
    const activationDigestV2 = await h.writeSignedActivation(2);
    await writeFile(
      join(h.planDir, "web2-publishing-activation-restart.json"),
      canonical({
        schema: "pirate.web2-publishing-activation-restart/1",
        planId: h.selection.planId,
        planDigest: h.selection.planDigest,
        activationDigest: activationDigestV2,
        containers: [
          {
            key: "application",
            id: afterRepeat.containerId,
            running: true,
            startedAt: afterRepeat.startedAt,
          },
        ],
      }) + "\n",
      { mode: 0o600 },
    );
    await h.docker.writeState({ ...afterRepeat, stopDelayMs: 0 });
    // Capabilities are ALREADY returning upload:true, publication:true from v1!
    const obsV2 = await h.firstService.activatePublishing!(
      h.selection,
      activationDigestV2,
    );
    assert.equal(obsV2.state, "running");
    const afterV2 = await h.docker.readState();
    assert.equal(
      afterV2.stopCount,
      2,
      "new activation digest with unchanged StartedAt must restart even when prior capabilities are true",
    );
    assert.equal(afterV2.startCount, 2);
    assert.notEqual(afterV2.startedAt, afterRepeat.startedAt);
    const appliedV2 = JSON.parse(
      await readFile(
        join(h.planDir, "web2-publishing-activation-applied.json"),
        "utf8",
      ),
    ) as { activationDigest: string; containers: Array<{ startedAt: string }> };
    assert.equal(appliedV2.activationDigest, activationDigestV2);
    assert.equal(appliedV2.containers[0]!.startedAt, afterV2.startedAt);

    // Shut down first service to test real foreground startup recovery.
    await h.firstService.shutdownService();

    // 6. Real foreground startPairedOperator(beforeListen: () => resumeOriginal())
    //    after a crash between activation stop and start:
    //    (a) insufficient admission -> 0 starts, paired startup refuses;
    //    (b) adequate admission -> 1 start, 0 stops, readiness + capabilities verified.
    const activationDigestV3 = await h.writeSignedActivation(3);
    const curState = await h.docker.readState();
    await writeFile(
      join(h.planDir, "web2-publishing-activation-restart.json"),
      canonical({
        schema: "pirate.web2-publishing-activation-restart/1",
        planId: h.selection.planId,
        planDigest: h.selection.planDigest,
        activationDigest: activationDigestV3,
        containers: [
          {
            key: "application",
            id: curState.containerId,
            running: true,
            startedAt: curState.startedAt,
          },
        ],
      }) + "\n",
      { mode: 0o600 },
    );
    await h.docker.writeState({ ...curState, running: false, pid: 0 });
    const stopsBeforeCrash = curState.stopCount;
    const startsBeforeCrash = curState.startCount;

    const nonceDir = join(h.root, "pairing-nonces");
    await mkdir(nonceDir, { recursive: true, mode: 0o700 });
    const openPairedWithResume = async (
      opened: Awaited<ReturnType<typeof h.openService>>,
    ) => {
      // Both listen only after beforeListen has resumed the installation.
      const operatorPorts = await leaseDistinctLoopbackPorts(2);
      t.after(() => operatorPorts.release());
      const [frontPort, innerPort] = operatorPorts.ports;
      return startPairedOperator({
        installationId: h.installationId,
        frontPort,
        innerPort,
        pairingSecret: randomBytes(32),
        setup: "linux-web2",
        pairingNonceDirectory: nonceDir,
        assertHeld: () => opened.lease.assertHeld(),
        beforeListen: async () => {
          await opened.service.resumeOriginal();
        },
        createRuntime: async () => {
          const server = createHttpServer((_req, res) => {
            res.writeHead(200).end("ok");
          });
          return {
            server,
            async listen(port) {
              server.listen(port, "127.0.0.1");
              await once(server, "listening");
            },
            close: () =>
              server.listening
                ? new Promise<void>((resolve, reject) => {
                    server.closeAllConnections();
                    server.close((e) => (e ? reject(e) : resolve()));
                  })
                : Promise.resolve(),
          };
        },
      });
    };

    // (a) Insufficient start-only admission buffer during foreground resumeOriginal().
    const resumeShort = await h.openService();
    services.push(resumeShort.service);
    await h.writeAdmission(h.getNow() + startBuffer - 5_000);
    await assert.rejects(
      openPairedWithResume(resumeShort),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_host_admission_buffer_insufficient",
    );
    assert.equal(
      (await h.docker.readState()).startCount,
      startsBeforeCrash,
      "foreground resumeOriginal must see 0 starts when start-only buffer is insufficient",
    );
    await resumeShort.service.shutdownService();

    // (b) Adequate start-only admission buffer -> starts once and verifies readiness.
    const resumeOk = await h.openService();
    services.push(resumeOk.service);
    await h.writeAdmission(h.getNow() + 3_600_000);
    h.setActivateOnStart(true);
    const paired = await openPairedWithResume(resumeOk);
    t.after(() => paired.close().catch(() => {}));
    const afterForegroundResume = await h.docker.readState();
    assert.equal(
      afterForegroundResume.stopCount,
      stopsBeforeCrash,
      "foreground resumeOriginal issues 0 stops for already-stopped container",
    );
    assert.equal(
      afterForegroundResume.startCount,
      startsBeforeCrash + 1,
      "foreground resumeOriginal starts stopped container once",
    );
    await assert.rejects(
      lstat(join(h.planDir, "web2-publishing-activation-restart.json")),
      { code: "ENOENT" },
    );

    // 7. Foreground beforeListen/resumeOriginal with stale retained intent A
    //    and successor signed activation file B on disk:
    //    - Must NOT write an applied receipt for A
    //    - Must NOT stop or start justified by stale A
    //    - Must NOT strand the operator (startPairedOperator comes up cleanly)
    //    - Must refuse stale A on direct activatePublishing(..., A)
    //    - Must provide a valid path to activate verified B cleanly.
    const digestA = activationDigestV3;
    const digestB = await h.writeSignedActivation(4);
    assert.notEqual(digestA, digestB);
    await rm(join(h.planDir, "web2-publishing-activation-applied.json"), {
      force: true,
    });
    const preMismatchState = await h.docker.readState();
    await writeFile(
      join(h.planDir, "web2-publishing-activation-restart.json"),
      canonical({
        schema: "pirate.web2-publishing-activation-restart/1",
        planId: h.selection.planId,
        planDigest: h.selection.planDigest,
        activationDigest: digestA,
        containers: [
          {
            key: "application",
            id: preMismatchState.containerId,
            running: true,
            startedAt: preMismatchState.startedAt,
          },
        ],
      }) + "\n",
      { mode: 0o600 },
    );
    await paired.close();
    await resumeOk.service.shutdownService();

    const resumeMismatch = await h.openService();
    services.push(resumeMismatch.service);
    const pairedMismatch = await openPairedWithResume(resumeMismatch);
    t.after(() => pairedMismatch.close().catch(() => {}));
    const afterMismatchResume = await h.docker.readState();
    assert.equal(
      afterMismatchResume.stopCount,
      preMismatchState.stopCount,
      "foreground recovery must not stop container justified by stale intent A",
    );
    assert.equal(
      afterMismatchResume.startCount,
      preMismatchState.startCount,
      "foreground recovery must not start container justified by stale intent A",
    );
    await assert.rejects(
      lstat(join(h.planDir, "web2-publishing-activation-applied.json")),
      { code: "ENOENT" },
      "no applied receipt may be written for stale A",
    );
    // Calling activatePublishing with stale A fails closed against signed file B.
    await assert.rejects(
      resumeMismatch.service.activatePublishing!(h.selection, digestA),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_publishing_activation_changed",
    );
    assert.equal((await h.docker.readState()).stopCount, preMismatchState.stopCount);
    // Valid path to B: explicit activation with verified digest B restarts once
    // and writes an applied receipt bound to B.
    const obsBReady = await resumeMismatch.service.activatePublishing!(
      h.selection,
      digestB,
    );
    assert.equal(obsBReady.state, "running");
    const afterB = await h.docker.readState();
    assert.equal(afterB.stopCount, preMismatchState.stopCount + 1);
    assert.equal(afterB.startCount, preMismatchState.startCount + 1);
    assert.notEqual(afterB.startedAt, preMismatchState.startedAt);
    const appliedB = JSON.parse(
      await readFile(
        join(h.planDir, "web2-publishing-activation-applied.json"),
        "utf8",
      ),
    ) as { activationDigest: string; containers: Array<{ startedAt: string }> };
    assert.equal(appliedB.activationDigest, digestB);
    assert.equal(appliedB.containers[0]!.startedAt, afterB.startedAt);
    await assert.rejects(
      lstat(join(h.planDir, "web2-publishing-activation-restart.json")),
      { code: "ENOENT" },
    );

    // 8. Present malformed or wrong-plan restart intent must fail closed on
    //    resumeOriginal() rather than falling through to generic apply().
    await pairedMismatch.close();
    await resumeMismatch.service.shutdownService();
    const stoppedForBadIntent = await h.docker.readState();
    await h.docker.writeState({ ...stoppedForBadIntent, running: false, pid: 0 });
    for (const badIntent of [
      "{not-valid-json",
      canonical({
        schema: "pirate.web2-publishing-activation-restart/1",
        planId: "wrong-plan-id",
        planDigest: h.selection.planDigest,
        activationDigest: digestB,
        containers: [],
      }),
    ]) {
      await writeFile(
        join(h.planDir, "web2-publishing-activation-restart.json"),
        badIntent + "\n",
        { mode: 0o600 },
      );
      const badResume = await h.openService();
      services.push(badResume.service);
      await assert.rejects(
        badResume.service.resumeOriginal(),
        (err: unknown) =>
          err instanceof CommunityError &&
          err.code === "web2_publishing_activation_state_ambiguous",
      );
      assert.equal(
        (await h.docker.readState()).startCount,
        stoppedForBadIntent.startCount,
        "malformed or wrong-plan restart intent must not fall through to apply()",
      );
      await badResume.service.shutdownService();
    }
    await rm(join(h.planDir, "web2-publishing-activation-restart.json"), {
      force: true,
    });
    await h.docker.writeState({ ...stoppedForBadIntent, running: true, pid: process.pid });

    // 9. Ambiguous container state (Restarting) fails closed with 0 stops / 0 starts.
    const digestV5 = await h.writeSignedActivation(5);
    const resumeFinal = await h.openService();
    services.push(resumeFinal.service);
    await h.docker.writeState({ ...stoppedForBadIntent, running: true, pid: process.pid, restarting: true });
    await assert.rejects(
      resumeFinal.service.activatePublishing!(h.selection, digestV5),
      (err: unknown) =>
        err instanceof CommunityError &&
        err.code === "web2_publishing_activation_state_ambiguous",
    );
    const finalState = await h.docker.readState();
    assert.equal(finalState.stopCount, stoppedForBadIntent.stopCount);
    assert.equal(finalState.startCount, stoppedForBadIntent.startCount);

    // 10. Pre-install legitimate path (no web2-start-intent.json, no signed
    //     activation file): checkPublishingActivation, activatePublishing, and
    //     resumeOriginal succeed without touching Docker.
    await h.docker.writeState({ ...finalState, restarting: false });
    await rm(join(h.planDir, "web2-start-intent.json"));
    await rm(h.activationFile, { force: true });
    await h.writeAdmission(h.getNow() + 30_000);
    await resumeFinal.service.checkPublishingActivation!(h.selection);
    const preInstallObs = await resumeFinal.service.activatePublishing!(
      h.selection,
      digestV5,
    );
    assert.equal(preInstallObs.state, "unavailable");
    assert.equal((await h.docker.readState()).stopCount, finalState.stopCount);
  },
);

test(
  "Wizard HTTP flow persists grantAttached before fallible file activation, checks admission pre-attach, reports phase-neutral buffer copy, and lets reloaded tabs observe without a second restart",
  { timeout: 120_000 },
  async () => {
    let preCheckShouldFail = true;
    let fileActivateCalls = 0;
    let activateCalls = 0;
    let releaseLastCall: (() => void) | undefined;
    let enteredLastCall: (() => void) | undefined;
    const lastEntered = new Promise<void>((resolve) => {
      enteredLastCall = resolve;
    });
    const lastGate = new Promise<void>((resolve) => {
      releaseLastCall = resolve;
    });

    const f = await hostedWizardFixture({
      publishing: true,
      scriptedInstallation: true,
      activation: async (attachment) => {
        fileActivateCalls++;
        if (fileActivateCalls === 1) {
          throw new Error("simulated local activation file signing failure");
        }
        return attachment.digest;
      },
      checkPublishingActivation: async () => {
        if (preCheckShouldFail) {
          throw new CommunityError("web2_host_admission_buffer_insufficient", 409);
        }
      },
      activatePublishing: async (selection, digest) => {
        assert.ok(digest.length > 0);
        activateCalls++;
        if (activateCalls === 1) {
          // Time ran short AFTER managed grant attach succeeded (could be pre-stop or pre-start).
          throw new CommunityError("web2_host_admission_buffer_insufficient", 409);
        }
        if (activateCalls === 2) {
          throw new CommunityError("web2_publishing_capabilities_inactive", 503);
        }
        enteredLastCall?.();
        await lastGate;
        return {
          ...selection,
          installationId: "wizard-host-fixture",
          state: "running",
        };
      },
    });
    try {
      let view = await f.send("prepare", f.prepareInput);
      view = await f.send("authorize", {
        signature: await f.sign(view.challenge!),
      });
      await f.install();
      await f.mine();
      view = await f.send("reconcile", {});
      assert.equal(
        view.enrollment?.operations.some(
          (op) => op.kind === "registration" && op.state === "consumed",
        ),
        true,
      );

      view = await f.send("publishing-prepare", {
        ownerWallet: f.prepareInput.controller,
        rolesReviewed: true,
      });
      view = await f.send("publishing-authorize", {
        signature: await f.sign(view.publishing!.typedData),
        requestDigest: view.publishing!.requestDigest,
        reviewed: true,
      });
      assert.equal(view.publishing?.authorized, true);
      assert.equal(view.publishing?.attached, false);
      assert.equal(view.publishing?.grantAttached, false);

      // 1. Pre-attach admission check refuses BEFORE calling managed grant attach.
      const preBlocked = await f.post("publishing-attach", {});
      assert.equal(preBlocked.status, 409);
      assert.equal(preBlocked.body.code, "web2_host_admission_buffer_insufficient");
      assert.doesNotMatch(
        String(preBlocked.body.error),
        /renew host admission/i,
        "must not instruct operator to run nonexistent admission renewal",
      );
      assert.equal(f.attachmentEffects(), 0, "no managed grant attach before admission check passes");
      assert.equal(fileActivateCalls, 0);
      assert.equal(activateCalls, 0);
      const afterPreBlock = await f.state();
      assert.equal(afterPreBlock.publishing?.grantAttached, false);
      assert.equal(afterPreBlock.publishing?.attached, false);
      assert.equal(afterPreBlock.publishing?.pending, false);

      // 2. Local file activation fails AFTER managed grant attach succeeded ->
      //    grantAttached is STILL persisted true, attached stays false, pending stays true.
      preCheckShouldFail = false;
      const fileFailed = await f.post("publishing-attach", {});
      assert.equal(fileFailed.status, 502);
      assert.equal(f.attachmentEffects(), 1, "managed grant attached once");
      assert.equal(fileActivateCalls, 1);
      assert.equal(activateCalls, 0);
      await f.restart();
      const afterFileFail = await f.state();
      assert.equal(afterFileFail.publishing?.grantAttached, true);
      assert.equal(afterFileFail.publishing?.activationPending, true);
      assert.equal(afterFileFail.publishing?.attached, false);
      assert.equal(afterFileFail.publishing?.pending, true);

      // 3. Reconcile succeeds on local file write without a second managed grant attach,
      //    then hits post-attach admission shortfall -> phase-neutral truthful copy,
      //    grant remains retained.
      const postShort = await f.post("publishing-reconcile", {});
      assert.equal(postShort.status, 409);
      assert.equal(postShort.body.code, "web2_publishing_attached_admission_insufficient");
      assert.doesNotMatch(
        String(postShort.body.error),
        /running service was left untouched/i,
        "post-attach buffer error can occur at pre-start after stop; wording must be phase-neutral",
      );
      assert.doesNotMatch(String(postShort.body.error), /renew host admission/i);
      assert.equal(f.attachmentEffects(), 1, "reconcile must not issue another managed grant attach");
      assert.equal(fileActivateCalls, 2);
      assert.equal(activateCalls, 1);

      await f.restart();
      const afterRestart = await f.state();
      assert.equal(afterRestart.publishing?.grantAttached, true);
      assert.equal(afterRestart.publishing?.activationPending, true);
      assert.equal(afterRestart.publishing?.attached, false);
      assert.equal(afterRestart.publishing?.pending, true);

      // 4. Reconcile hits capability failure -> grant stays retained, no second grant attach.
      const capFail = await f.post("publishing-reconcile", {});
      assert.equal(capFail.status, 503);
      assert.equal(capFail.body.code, "web2_publishing_capabilities_inactive");
      assert.equal(f.attachmentEffects(), 1);
      assert.equal(activateCalls, 2);
      const afterCapFail = await f.state();
      assert.equal(afterCapFail.publishing?.grantAttached, true);
      assert.equal(afterCapFail.publishing?.activationPending, true);
      assert.equal(afterCapFail.publishing?.attached, false);
      assert.equal(afterCapFail.publishing?.pending, true);

      // 5. Reconcile enters slow restart + capability wait; reload observes without
      //    a second restart and duplicate POST is rejected.
      const inFlight = f.post("publishing-reconcile", {});
      await lastEntered;

      const reloaded = await f.state();
      assert.equal(reloaded.busy, true);
      assert.equal(reloaded.publishing?.grantAttached, true);
      assert.equal(reloaded.publishing?.activationPending, true);
      assert.equal(reloaded.publishing?.pending, true);
      assert.equal(reloaded.publishing?.attached, false);

      const duplicate = await f.post("publishing-reconcile", {});
      assert.equal(duplicate.status, 409);
      assert.equal(duplicate.body.code, "web2_revision_changed");
      assert.equal(activateCalls, 3);

      releaseLastCall?.();
      const finished = await inFlight;
      assert.equal(finished.status, 200, JSON.stringify(finished.body));
      const settled = await f.state();
      assert.equal(settled.busy, false);
      assert.equal(settled.publishing?.grantAttached, true);
      assert.equal(settled.publishing?.activationPending, false);
      assert.equal(settled.publishing?.attached, true);
      assert.equal(settled.publishing?.pending, false);
      assert.equal(f.attachmentEffects(), 1, "managed grant attached exactly once total");
      assert.equal(activateCalls, 3);
    } finally {
      releaseLastCall?.();
      await f.close();
    }
  },
);

test(
  "install-first renewal recovers signed B after A expires and rechecks the applied instance",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const h = await createInstallationHarness(t, { offline });
    let service = h.firstService;
    t.after(() => service.shutdownService());
    const reopen = async () => {
      await service.shutdownService();
      service = (await h.openService()).service;
    };
    const { selection, docker } = h;
    const original = join(h.planDir, "web2-original.json");
    const applied = join(h.planDir, "web2-publishing-activation-applied.json");
    const intent = join(h.planDir, "web2-publishing-activation-restart.json");
    const read = async (file: string) =>
      JSON.parse(await readFile(file, "utf8"));
    const snapshot = await readFile(original);
    const plan = (await read(original)).body;
    assert.equal(
      plan.enrollment.schema,
      "pirate.linux-web2-installation-authorization/1",
    );
    assert.deepEqual(plan.draft.enrollment.operations, []);
    assert(!Object.hasOwn(plan, "publishingAttachmentDigest"));
    const counts = async (stops: number, starts: number) => {
      const state = await docker.readState();
      assert.deepEqual([state.stopCount, state.startCount], [stops, starts]);
      return state;
    };
    const receipt = async (
      activationDigest: string,
      state: DockerFixtureState,
    ) => {
      assert.deepEqual(await read(applied), {
        schema: "pirate.web2-publishing-activation-applied/1",
        ...selection,
        activationDigest,
        containers: [
          {
            key: "application",
            id: state.containerId,
            startedAt: state.startedAt,
          },
        ],
      });
      await assert.rejects(lstat(intent), { code: "ENOENT" });
    };

    const bound = await read(join(h.planDir, "web2-bound-runtime.json"));
    assert(!Object.hasOwn(bound.intent, "publishingAttachment"));
    assert.deepEqual(bound.release.body.graph.applicationBindings, [
      { name: "COMMUNITY_NAME", text: h.draft.name },
      { name: "PLAN_ID", text: h.draft.deployment.planId },
      { name: "WEB2_PUBLISHING_ACTIVATION_JSON", file: h.activationFile },
    ]);
    offline.register();
    const wizard = join(h.planDir, "wizard");
    await offline.retainFirst(wizard);
    const sidecar = join(wizard, "web2-signing-sidecar.json");
    const retainedA = await readFile(sidecar);
    const firstGrant = offline.first.selection.grant;
    assert(
      firstGrant.validFrom * 1000 <= h.getNow() &&
        h.getNow() < firstGrant.expiresAt * 1000,
    );
    const a = await h.writeSignedActivation(1, offline.first);
    assert.equal(
      (await service.activatePublishing!(selection, a)).state,
      "running",
    );
    const prior = await counts(1, 1);
    await receipt(a, prior);
    const receiptA = await readFile(applied);

    const nextGrant = offline.second.selection.grant;
    assert.notEqual(firstGrant.sha256, nextGrant.sha256);
    assert.equal(firstGrant.expiresAt, nextGrant.validFrom);
    assert.deepEqual(firstGrant.limits, nextGrant.limits);
    const now = nextGrant.validFrom + 1;
    offline.setNow(BigInt(now));
    h.setNow(now * 1000);
    assert(now > Number(plan.enrollment.expiresAt));
    assert(now > firstGrant.expiresAt && now < nextGrant.expiresAt);
    await reopen();
    await service.resumeOriginal();
    assert.equal((await service.status(selection)).state, "running");
    await service.checkPublishingActivation!(selection);
    // Grant B replaces only the activation file. Neither the managed profile
    // generation nor the immutable plan changes.
    const b = await h.writeSignedActivation(1, offline.second);
    assert.notEqual(a, b);
    const signedB = await readFile(h.activationFile);
    assert.deepEqual(
      (await read(h.activationFile)).body.attachment,
      offline.second,
    );
    await reopen();
    await service.resumeOriginal();
    await receipt(a, prior);
    await assert.rejects(service.activatePublishing!(selection, a), {
      code: "web2_publishing_activation_changed",
    });
    const changed = await read(h.activationFile);
    changed.signature =
      (changed.signature[0] === "A" ? "B" : "A") + changed.signature.slice(1);
    await writeFile(h.activationFile, canonical(changed));
    await assert.rejects(service.activatePublishing!(selection, b), {
      code: "web2_publishing_activation_changed",
    });
    await writeFile(h.activationFile, signedB);
    await counts(1, 1);
    await assert.rejects(lstat(intent), { code: "ENOENT" });

    await docker.writeState({ ...prior, loseStopReply: true });
    await assert.rejects(
      service.activatePublishing!(selection, b),
      /backend_command_failed_or_custody_uncertain/,
    );
    assert.equal((await counts(2, 1)).running, false);
    const pending = await read(intent);
    assert.deepEqual(pending, {
      schema: "pirate.web2-publishing-activation-restart/1",
      ...selection,
      activationDigest: b,
      containers: [
        {
          key: "application",
          id: prior.containerId,
          running: true,
          startedAt: prior.startedAt,
        },
      ],
    });
    const unchanged = async () => {
      assert.deepEqual(await read(intent), pending);
      assert.deepEqual(await readFile(applied), receiptA);
    };
    await unchanged();

    await reopen();
    const beforeRecovery = offline.capabilities;
    offline.wrongPublisher = true;
    await assert.rejects(
      service.resumeOriginal(),
      /actual_application_installation_changed/,
    );
    assert.equal(offline.capabilities, beforeRecovery);
    const restarted = await counts(2, 2);
    assert.notEqual(restarted.startedAt, prior.startedAt);
    await unchanged();

    await reopen();
    offline.wrongPublisher = false;
    h.setActivateOnStart(false);
    h.setCapabilities({
      schema: "pirate.community-capabilities/1",
      upload: true,
      publication: "true",
    });
    await assert.rejects(service.resumeOriginal(), {
      code: "web2_publishing_capabilities_invalid",
    });
    await counts(2, 2);
    await unchanged();

    await reopen();
    const beforeWarmup = offline.capabilities;
    h.setCapabilityWarmupFalse(1);
    h.setActivateOnStart(true);
    await service.resumeOriginal();
    assert.equal((await service.status(selection)).state, "running");
    assert(offline.capabilities >= beforeWarmup + 2);
    await receipt(b, restarted);
    await counts(2, 2);
    const receiptB = await readFile(applied);
    await reopen();
    await service.resumeOriginal();
    const beforeReplay = offline.capabilities;
    assert.equal(
      (await service.activatePublishing!(selection, b)).state,
      "running",
    );
    assert(offline.capabilities > beforeReplay);
    assert.deepEqual(await readFile(applied), receiptB);
    await counts(2, 2);

    // Same ID and signed B. A stale receipt cannot vouch for this instance.
    const stale = await read(applied);
    stale.containers[0].startedAt = prior.startedAt;
    await writeFile(applied, canonical(stale));
    await reopen();
    await service.resumeOriginal();
    assert.equal(
      (await service.activatePublishing!(selection, b)).state,
      "running",
    );
    const second = await counts(3, 3);
    assert.notEqual(second.startedAt, restarted.startedAt);
    await receipt(b, second);
    assert.notDeepEqual(await readFile(applied), receiptB);
    assert.deepEqual(await readFile(h.activationFile), signedB);
    assert.deepEqual(await readFile(original), snapshot);
    assert.deepEqual(await readFile(sidecar), retainedA);
    assert.equal(offline.providerCalls, 0);
    t.diagnostic(
      JSON.stringify({
        stops: second.stopCount,
        starts: second.startCount,
        publisherProbes: offline.probes,
        capabilityProbes: offline.capabilities,
        unexpectedCalls: offline.providerCalls,
        originalUnchanged: true,
        signingSidecarUnchanged: true,
        secondReceiptChanged: true,
      }),
    );
  },
);

test(
  "alternating restarts retain both publishing and practice digests for the running instances",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const practice = renewalPractice(offline.draft, tmpdir());
    const h = await createInstallationHarness(t, { offline, practice });
    const service = h.firstService;
    t.after(() => service.shutdownService());
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    const receipt = async (name: string) =>
      JSON.parse(
        await readFile(
          join(h.planDir, "web2-" + name + "-activation-applied.json"),
          "utf8",
        ),
      );
    const a = await h.writeSignedActivation(1, offline.first);
    assert.equal(
      (await service.activatePublishing!(h.selection, a)).state,
      "running",
    );
    const original = await receipt("publishing");
    assert(!Object.hasOwn(original, "privatePracticeActivationDigest"));
    const opposite = join(
      h.planDir,
      "web2-private-practice-activation-restart.json",
    );
    await writeFile(opposite, "null\n", { mode: 0o600 });
    await assert.rejects(service.activatePublishing!(h.selection, a), {
      code: "web2_private_practice_activation_state_ambiguous",
    });
    await rm(opposite);
    const verifyInstalledPair = async (digest:string) => {
      const original = JSON.parse(await readFile(join(h.planDir,"web2-original.json"),"utf8"));
      const evidence = await readPracticeEvidence({
        policy:offline.binding.policy,
        trust:offline.binding.trust,
        wizardDirectory:join(h.planDir,"wizard")
      },original.body);
      assert(evidence?.pair);
      const state = await h.docker.readState();
      assert.equal(state.running,true);
      evidence.pair.verify(await readFile(join(h.planDir,"web2-publishing-activation-applied.json"),"utf8"),
        digest,[{key:"application",id:state.containerId,startedAt:state.startedAt}]);
      await evidence.stable();
    };
    const pp = await h.activatePractice();
    // A file staged on disk cannot be attested by restarting a different feature.
    const prior = await readFile(h.activationFile);
    await h.writeSignedActivation(2, offline.first);
    await assert.rejects(service.activatePrivatePractice!(h.selection, pp), {
      code: "web2_activation_companion_changed",
    });
    assert.equal((await h.docker.readState()).stopCount, 1);
    await writeFile(h.activationFile, prior);
    assert.equal(
      (await service.activatePrivatePractice!(h.selection, pp)).state,
      "running",
    );
    const applied = await receipt("private-practice");
    assert.equal(applied.activationDigest, pp);
    assert.notEqual(
      applied.containers[0].startedAt,
      original.containers[0].startedAt,
    );
    assert.equal(applied.publishingActivationDigest, a);
    await assert.rejects(verifyInstalledPair(a));
    // The fixture supplies the Wizard confirmation only. Both receipts come
    // directly from the installer and the instance comes from the controller.
    await h.retainPracticeApproval(applied.restartElapsedMs);
    await verifyInstalledPair(a);
    const now = offline.second.selection.grant.validFrom + 1;
    offline.setNow(BigInt(now));
    h.setNow(now * 1000);
    const b = await h.writeSignedActivation(2, offline.second);
    const ppFile = join(
      dirname(h.activationFile),
      "web2-private-practice-activation.json",
    );
    const retained = await readFile(ppFile);
    await rm(ppFile);
    await assert.rejects(service.activatePublishing!(h.selection, b), {
      code: "install_current_authority_changed",
    });
    // Even a stale rev-1 Directory read cannot erase the applied receipt.
    const restore = offline.staleDirectory();
    await assert.rejects(service.activatePublishing!(h.selection, b), {
      code: "web2_activation_companion_changed",
    });
    assert.deepEqual(await receipt("publishing"), original);
    restore();
    await writeFile(ppFile, retained, { mode: 0o600 });
    await assert.rejects(service.activatePrivatePractice!(h.selection, pp), {
      code: "web2_activation_companion_changed",
    });
    assert.equal((await h.docker.readState()).stopCount, 2);
    const before = await h.docker.readState();
    await h.docker.writeState({ ...before, loseStopReply: true });
    await assert.rejects(
      service.activatePublishing!(h.selection, b),
      /backend_command_failed_or_custody_uncertain/,
    );
    const fence = join(h.planDir, "web2-publishing-activation-restart.json");
    const pending = JSON.parse(await readFile(fence, "utf8"));
    assert.equal(pending.privatePracticeActivationDigest, pp);
    await writeFile(
      fence,
      canonical({
        ...pending,
        privatePracticeActivationDigest: "a".repeat(64),
      }) + "\n",
    );
    await assert.rejects(service.activatePublishing!(h.selection, b), {
      code: "web2_activation_companion_changed",
    });
    assert.equal((await h.docker.readState()).startCount, 2);
    await writeFile(fence, canonical(pending) + "\n");
    assert.equal(
      (await service.activatePublishing!(h.selection, b)).state,
      "running",
    );
    const promoted = await receipt("publishing");
    assert.equal(promoted.activationDigest, b);
    assert.equal(promoted.privatePracticeActivationDigest, pp);
    await verifyInstalledPair(b);
    assert.notEqual(
      promoted.containers[0].startedAt,
      applied.containers[0].startedAt,
    );
    const after = await h.docker.readState();
    assert.equal(
      (await service.activatePrivatePractice!(h.selection, pp)).state,
      "running",
    );
    assert.equal((await h.docker.readState()).startCount, after.startCount);
    await verifyInstalledPair(b);
    for (const feature of ["publishing", "private-practice"] as const) {
      const previous = await h.docker.readState();
      const ordinary = {
        ...previous,
        startedAt: new Date(Date.parse(previous.startedAt) + 1).toISOString(),
      };
      await h.docker.writeState(ordinary);
      await verifyInstalledPair(b);
      const activate = () => feature === "publishing"
        ? service.activatePublishing!(h.selection, b)
        : service.activatePrivatePractice!(h.selection, pp);
      await h.docker.writeState({ ...ordinary, containerId: "e".repeat(64) });
      await assert.rejects(verifyInstalledPair(b));
      await assert.rejects(activate);
      await h.docker.writeState(ordinary);
      assert.equal((await activate()).state, "running");
      const fresh = await h.docker.readState();
      assert.equal(fresh.stopCount, previous.stopCount + 1);
      assert.equal(fresh.startCount, previous.startCount + 1);
      assert.notEqual(fresh.startedAt, ordinary.startedAt);
      const saved = await receipt(feature);
      assert.equal(saved.containers[0].startedAt, fresh.startedAt);
      if (feature === "private-practice") {
        await rm(join(h.planDir, "wizard", "web2-activation-sidecar.json"));
        await h.retainPracticeApproval(saved.restartElapsedMs);
      }
      await verifyInstalledPair(b);
    }
    const stopped = await h.docker.readState();
    await h.docker.writeState({ ...stopped, running: false, pid: 0 });
    assert.equal((await service.activatePublishing!(h.selection, b)).state, "running");
    const resumed = await h.docker.readState();
    assert.equal(resumed.stopCount, stopped.stopCount);
    assert.equal(resumed.startCount, stopped.startCount + 1);
    await verifyInstalledPair(b);
    assert.equal(offline.providerCalls, 0);
  },
);

// Ways an address that opens before approval 2 can do harm:
// 1. A port in use stops the preparation, or the later installation.
// 2. It starts a container or records a start that nobody approved.
// 3. The installation starts a second ingress beside it.
// 4. It outlives a setup that ends without the approval.
// 5. It opens again for an installation that was already started.
test(
  "a prepared installation opens its address early, and installation goes on with the same ingress",
  { timeout: 120_000 },
  async (t) => {
    const h = await createInstallationHarness(t);
    let service = h.firstService as Web2InstalledService;
    t.after(() => service.shutdownService().catch(() => {}));
    const intent = join(h.planDir, "web2-start-intent.json"), saved = await readFile(intent);
    const before = await h.docker.readState();
    const { httpsPort } = h.ingress;
    const reachable = () => new Promise<boolean>((resolve) => {
      const socket = connect(httpsPort, "127.0.0.1", () => { socket.destroy(); resolve(true); });
      socket.once("error", () => resolve(false));
    });
    assert.equal(await service.openPublicAddress(h.selection), false);
    await rm(intent);

    const other = createNetServer();
    await new Promise<void>((resolve) => other.listen(httpsPort, "127.0.0.1", resolve));
    assert.equal(await service.openPublicAddress(h.selection), false);
    await new Promise((resolve) => other.close(resolve));

    assert.equal(await service.openPublicAddress(h.selection), true);
    assert.equal(await reachable(), true);
    assert.deepEqual(await h.docker.readState(), before);
    await assert.rejects(lstat(intent), { code: "ENOENT" });
    await service.shutdownService();
    assert.equal(await reachable(), false);

    service = (await h.openService()).service as Web2InstalledService;
    assert.equal(await service.openPublicAddress(h.selection), true);
    await writeFile(intent, saved, { mode: 0o600 });
    // A second ingress could not listen on this port.
    assert.equal((await service.apply(h.selection)).state, "running");
    assert.equal(await service.openPublicAddress(h.selection), false);
  },
);

// Ways the first setup can fail when approval 3 leaves its restart to approval 4:
// 1. The restart refuses, because publishing has no receipt of its own yet.
// 2. It writes one receipt only, so renewal and upgrade refuse the site later.
// 3. A lost Docker reply, or a stop between the two receipts, cannot be resumed.
// 4. The site is started again between the approvals and does not come back.
// 5. A site that has a receipt gets a staged publishing file attested, or an
//    unreadable receipt is taken for none.
test(
  "the first setup restarts once, and that restart attests publishing and practice",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const practice = renewalPractice(offline.draft, tmpdir());
    const h = await createInstallationHarness(t, { offline, practice });
    let service = h.firstService;
    t.after(() => service.shutdownService().catch(() => {}));
    const reopen = async () => {
      await service.shutdownService();
      service = (await h.openService()).service;
    };
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    const file = (name: string) => join(h.planDir, "web2-" + name + "-activation-applied.json");
    const read = async (name: string) => JSON.parse(await readFile(file(name), "utf8"));
    const absent = (name: string) => assert.rejects(lstat(file(name)), { code: "ENOENT" });

    const publishing = await h.writeSignedActivation(1, offline.first);
    const between = await h.docker.readState();
    await h.docker.writeState({ ...between, running: false, pid: 0 });
    await reopen();
    await service.resumeOriginal();
    assert.equal((await service.status(h.selection)).state, "running");
    await absent("publishing");

    const study = await h.activatePractice();
    for (const name of ["publishing", "private-practice"]) {
      await writeFile(file(name), "null\n", { mode: 0o600 });
      await assert.rejects(service.activatePrivatePractice!(h.selection, study),
        { code: "web2_activation_companion_changed" });
      await rm(file(name));
    }
    const before = await h.docker.readState();
    await h.docker.writeState({ ...before, loseStopReply: true });
    await assert.rejects(service.activatePrivatePractice!(h.selection, study),
      /backend_command_failed_or_custody_uncertain/);
    await absent("publishing");
    await absent("private-practice");
    const fence = join(h.planDir, "web2-private-practice-activation-restart.json");
    const intent = await readFile(fence, "utf8");
    await reopen();
    // The chain changes after the start. The wait asks only this server, so the
    // full check that follows it has to refuse, and nothing is attested.
    const resumed = service.resumeOriginal();
    resumed.catch(() => {});
    while ((await h.docker.readState()).startCount === before.startCount)
      await new Promise((resolve) => setTimeout(resolve, 5));
    offline.register(false);
    await assert.rejects(resumed);
    await absent("publishing");
    await absent("private-practice");
    offline.register();
    await reopen();
    await service.resumeOriginal();
    assert.equal((await service.status(h.selection)).state, "running");
    const after = await h.docker.readState();
    assert.deepEqual([after.stopCount - before.stopCount, after.startCount - before.startCount], [1, 1]);

    const containers = [{ key: "application", id: after.containerId, startedAt: after.startedAt }];
    assert.deepEqual(await read("publishing"), {
      schema: "pirate.web2-publishing-activation-applied/1", ...h.selection,
      activationDigest: publishing, privatePracticeActivationDigest: study, containers,
    });
    const applied = await read("private-practice");
    assert.deepEqual([applied.activationDigest, applied.publishingActivationDigest, applied.containers],
      [study, publishing, containers]);

    // The process ended after the first receipt.
    await rm(file("private-practice"));
    await writeFile(fence, intent, { mode: 0o600 });
    await reopen();
    await service.resumeOriginal();
    assert.equal((await service.status(h.selection)).state, "running");
    await h.retainPracticeApproval((await read("private-practice")).restartElapsedMs);
    const original = JSON.parse(await readFile(join(h.planDir, "web2-original.json"), "utf8"));
    const evidence = await readPracticeEvidence({ policy: offline.binding.policy,
      trust: offline.binding.trust, wizardDirectory: join(h.planDir, "wizard") }, original.body);
    assert(evidence?.pair);
    evidence.pair.verify(await readFile(file("publishing"), "utf8"), publishing, containers);

    // Asking again for either changes nothing.
    await service.activatePublishing!(h.selection, publishing);
    await service.activatePrivatePractice!(h.selection, study);
    assert.equal((await h.docker.readState()).startCount, after.startCount);
    assert.equal(offline.providerCalls, 0);
  },
);

test("approval 4 retries only a booting final read, once, with a fresh proof challenge", { timeout: 365_000 }, async t => {
  const offline = await renewalInstallation();
  const h = await createInstallationHarness(t, { offline, practice: renewalPractice(offline.draft, tmpdir()) });
  t.after(() => h.firstService.shutdownService().catch(() => {}));
  offline.register();
  await offline.retainFirst(join(h.planDir, "wizard"));
  await h.writeSignedActivation(1, offline.first);
  const study = await h.activatePractice();
  const activate = () => h.firstService.activatePrivatePractice!(h.selection, study);
  const before = await h.docker.readState();
  const logs: unknown[][] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => logs.push(args));
  h.finalFaults.push("boot", "boot");
  await assert.rejects(activate, { code: "web2_activation_readback_pending", status: 503 });
  assert.equal(h.finalReads.length, 2);
  assert.equal(new Set(h.finalReads).size, 2);
  const failures = logs.flat().filter((row: any) => row?.step === "proof");
  assert.equal(failures.length, 2);
  for (const entry of failures as { elapsedMs: number }[]) {
    assert.ok(entry.elapsedMs >= 0);
    assert.deepEqual(entry, { step: "proof", elapsedMs: entry.elapsedMs, httpStatus: 503, code: "application_boot_pending" });
  }
  for (const fault of ["wrong", "refuse"] as const) {
    h.finalReads.length = 0;
    h.finalFaults.push(fault);
    await assert.rejects(activate, { code: "web2_activation_readback_refused", status: 409 });
    assert.equal(h.finalReads.length, 1);
  }
  h.finalReads.length = 0;
  h.finalFaults.push("boot");
  await activate();
  assert.equal(new Set(h.finalReads).size, 2);
  assert.equal((await h.docker.readState()).startCount, before.startCount + 1);
});

// The service stops after approval 4 is signed and before the restart record.
// Ways the next start can fail:
// 1. It asks the application, which was started before the approval, for the
//    new settings, and setup stays down until the safe block has them.
// 2. It takes the application as it is, and Study never starts.
// 3. It restarts again at every start.
test(
  "a start after a stop just before the restart record of approval 4 finishes that restart once",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const h = await createInstallationHarness(t, { offline, practice: renewalPractice(offline.draft, tmpdir()) });
    let service = h.firstService;
    t.after(() => service.shutdownService().catch(() => {}));
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    const publishing = await h.writeSignedActivation(1, offline.first);
    const study = await h.activatePractice();
    const before = await h.docker.readState();
    for (let start = 0; start < 2; start++) {
      await service.shutdownService();
      service = (await h.openService()).service;
      await service.resumeOriginal();
      assert.equal((await service.status(h.selection)).state, "running");
      const after = await h.docker.readState();
      assert.deepEqual([after.stopCount - before.stopCount, after.startCount - before.startCount], [1, 1]);
    }
    for (const [name, digest] of [["publishing", publishing], ["private-practice", study]])
      assert.equal(JSON.parse(await readFile(join(h.planDir, `web2-${name}-activation-applied.json`), "utf8")).activationDigest, digest);
  },
);

// Ways an upgraded site with Study can fail to start again:
// 1. The signed activation of generation 1 is compared with the active plan of
//    generation 2, so every start refuses it before the public address opens.
// 2. Only the start is repaired, and the observation or a later restart refuses.
// 3. The comparison is dropped, and an activation signed for another plan passes.
// 4. The upgraded plan carries another draft than the one that was activated.
test(
  "an upgraded site starts, answers and restarts with the Study activation of its first generation",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const practice = renewalPractice(offline.draft, tmpdir());
    const h = await createInstallationHarness(t, { offline, practice });
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    const publishing = await h.writeSignedActivation(1, offline.first);
    // What the site keeps for its pages never decides about an activation. No
    // registration is confirming here, and every question is still the setup's.
    const asksFresh = async (name: string, activate: () => Promise<unknown>) => {
      const from = h.setupNonces.length;
      await activate();
      const asked = h.setupNonces.slice(from);
      assert.ok(asked.length > 0, name);
      for (const nonce of asked) assert.match(String(nonce), /^[a-f0-9]{64}$/, name);
      assert.equal(new Set(h.setupNonces).size, h.setupNonces.length, name);
    };
    await asksFresh("publishing alone", () => h.firstService.activatePublishing!(h.selection, publishing));
    const study = await h.activatePractice();
    await asksFresh("private practice", () => h.firstService.activatePrivatePractice!(h.selection, study));
    await h.firstService.shutdownService();

    const open = await h.completeUpgrade();
    let service = await open();
    t.after(() => service.shutdownService().catch(() => {}));
    const reopen = async () => {
      await service.shutdownService();
      service = await open();
    };
    const file = join(dirname(h.activationFile), "web2-private-practice-activation.json");
    const signed = await readFile(file);
    const plan = JSON.parse(await readFile(join(h.planDir, "web2-upgrade.json"), "utf8")).record.body;
    assert.equal(plan.generation, 2);
    assert.equal(JSON.parse(signed.toString()).body.generation, 1);

    // The Wizard may still name the plan that its owner reviewed.
    const active = { planId: plan.planId, planDigest: canonicalDigest(plan) };
    const failures: string[] = [];
    const step = async (name: string, action: () => Promise<unknown>) => {
      try {
        const seen = await action() as { state?: string; reason?: string } | undefined | void;
        if (seen && seen.state !== "running") failures.push(`${name}: ${seen.state} ${seen.reason}`);
      } catch (error) {
        failures.push(`${name}: ${(error as { code?: string }).code ?? String(error)}`);
      }
    };
    await step("start", () => service.resumeOriginal());
    await step("observation", () => service.status(active));
    await step("observation by the first plan", () => service.status(h.selection));
    await step("publishing check", () => service.checkPublishingActivation!(active));
    await step("Study check", () => service.checkPrivatePracticeActivation!(active));
    await step("publishing restart", () => service.activatePublishing!(active, publishing));
    await step("Study restart", () => service.activatePrivatePractice!(active, study));
    const stopped = await h.docker.readState();
    await h.docker.writeState({ ...stopped, running: false, pid: 0 });
    await reopen();
    await step("start of a stopped container", () => service.resumeOriginal());
    // The owner's next publishing grant replaces the first one.
    const next = offline.second.selection.grant.validFrom + 1;
    offline.setNow(BigInt(next));
    h.setNow(next * 1000);
    const renewed = await h.writeSignedActivation(2, offline.second);
    await step("publishing renewal", () => asksFresh("publishing beside private practice",
      () => service.activatePublishing!(active, renewed)));
    assert.deepEqual(failures, []);
    assert.equal((await h.docker.readState()).running, true);
    assert.deepEqual(await readFile(file), signed);

    // An activation for the active generation is not the one the owner signed.
    const { body } = JSON.parse(signed.toString());
    await writeFile(file, canonical(h.issue({ ...body, generation: 2 })) + "\n");
    await reopen();
    await assert.rejects(service.resumeOriginal(), { code: "web2_private_practice_activation_changed" });
    await writeFile(file, signed);

    const drifted = await h.completeUpgrade(p => ({ ...p,
      draft: { ...p.draft, enrollment: { ...p.draft.enrollment, operations: offline.consumed } } }));
    await service.shutdownService();
    service = await drifted();
    await assert.rejects(service.resumeOriginal(), /original_web2_draft_changed/);
    assert.equal(offline.providerCalls, 0);
  },
);

test(
  "an upgraded site without Study starts and answers",
  { timeout: 365_000 },
  async (t) => {
    const offline = await renewalInstallation();
    const h = await createInstallationHarness(t, { offline });
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    await h.firstService.activatePublishing!(h.selection, await h.writeSignedActivation(1, offline.first));
    await h.firstService.shutdownService();
    const service = await (await h.completeUpgrade())();
    t.after(() => service.shutdownService().catch(() => {}));
    assert.equal((await service.resumeOriginal())?.state, "running");
    assert.equal((await service.status(h.selection)).state, "running");
  },
);

test(
  "joined renewal applies the promoted grant with the installer and recovers a lost stop reply",
  { timeout: 180000 },
  async (t) => {
    const { joinedRenewal } = await import("./fixtures/web2-renewal-joined.ts");
    await joinedRenewal(t, createInstallationHarness);
  },
);

test(
  "an activation restart has no clock across its Docker commands",
  { timeout: 120_000 },
  async (t) => {
    const h = await createInstallationHarness(t);
    t.after(() => h.firstService.shutdownService().catch(() => {}));
    const activationDigest = await h.writeSignedActivation(1);
    await h.writeAdmission(h.getNow() + 3_600_000);
    // A stalled disk outlasts any such clock, so let those of 45 s expire at once.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) => ms === 45_000 ? AbortSignal.abort() : timeout(ms));
    const observed = await h.firstService.activatePublishing!(h.selection, activationDigest);
    assert.equal(observed.state, "running");
    const { stopCount, startCount } = await h.docker.readState();
    assert.deepEqual([stopCount, startCount], [1, 1]);
  },
);

// The service's watcher and an approval want the same lock. Ways it can go wrong:
// 1. The approval is refused because the watcher is looking at that moment.
// 2. A second operation is let in as well, or waits behind the first.
// 3. A watcher that hangs holds the approval for minutes.
// 4. A refused approval has changed something, or cannot be repeated.
async function approvalWhileWatcherLooks(t: TestContext, approval: 3 | 4) {
  const offline = approval === 4 ? await renewalInstallation() : undefined;
  const h = await createInstallationHarness(t, offline
    ? { offline, practice: renewalPractice(offline.draft, tmpdir()) } : {});
  if (offline) {
    offline.register();
    await offline.retainFirst(join(h.planDir, "wizard"));
    await h.writeSignedActivation(1, offline.first);
  }
  const application = spawn("sleep", ["600"], { stdio: "ignore" });
  t.after(() => { application.kill("SIGKILL"); });
  await once(application, "spawn");
  await h.docker.writeState({ ...(await h.docker.readState()), pid: application.pid! });
  await h.firstService.shutdownService();
  const { service } = await h.openService();
  t.after(() => service.shutdownService().catch(() => {}));
  await service.resumeOriginal();
  const digest = offline ? await h.activatePractice() : await h.writeSignedActivation(1);

  // Somebody restarts the container. The watcher sees another process and asks Docker.
  const before = await h.docker.readState();
  const { held, release } = await h.docker.holdNextAnswer();
  t.after(release);
  await h.docker.writeState({ ...before, pid: process.pid });
  application.kill("SIGKILL");
  const deadline = Date.now() + 30_000;
  while (!held()) {
    assert(Date.now() < deadline, "the watcher did not look");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const kind = offline ? "private-practice" : "publishing";
  const record = (name: string) => join(h.planDir, `web2-${kind}-activation-${name}.json`);
  const restarts = async () => {
    const { stopCount, startCount } = await h.docker.readState();
    return [stopCount - before.stopCount, startCount - before.startCount];
  };
  return {
    service, selection: h.selection, release, record, restarts,
    activate: () => offline ? service.activatePrivatePractice!(h.selection, digest)
      : service.activatePublishing!(h.selection, digest),
    async appliedOnce() {
      assert.equal(JSON.parse(await readFile(record("applied"), "utf8")).activationDigest, digest);
      assert.deepEqual(await restarts(), [1, 1]);
    },
  };
}
const inProgress = /web2_installation_operation_in_progress/;

test(
  "approval 4 waits for the service's own watcher",
  { timeout: 365_000 },
  async (t) => {
    const { activate, release, appliedOnce } = await approvalWhileWatcherLooks(t, 4);
    const activation = activate();
    activation.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await release();
    assert.equal((await activation).state, "running");
    await appliedOnce();
  },
);

test(
  "of two operations that wait for the service's own watcher only the first goes on",
  { timeout: 365_000 },
  async (t) => {
    const { service, selection, activate, release, appliedOnce } = await approvalWhileWatcherLooks(t, 3);
    const both = Promise.allSettled([activate(), service.checkPublishingActivation!(selection)]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await release();
    const [first, second] = await both;
    assert(first.status === "fulfilled", String((first as PromiseRejectedResult).reason));
    assert.equal(first.value.state, "running");
    assert(second.status === "rejected", "the second operation ran as well");
    assert.match(String(second.reason), inProgress);
    await appliedOnce();
  },
);

test(
  "approval 4 is refused after a short wait for a watcher that hangs, and the same approval then finishes",
  { timeout: 365_000 },
  async (t) => {
    const { activate, release, record, restarts, appliedOnce } = await approvalWhileWatcherLooks(t, 4);
    const asked = performance.now();
    await assert.rejects(activate(), inProgress);
    const waited = performance.now() - asked;
    assert(waited > 9_000 && waited < 60_000, `it waited ${Math.round(waited)} ms`);
    assert.deepEqual(await restarts(), [0, 0]);
    for (const name of ["restart", "applied"]) await assert.rejects(lstat(record(name)), { code: "ENOENT" });
    await release();
    assert.equal((await activate()).state, "running");
    await appliedOnce();
  },
);

// The production proof callback must notice a registration without a page.
// A failed observation must leave the child running. A lost child must be
// replaced even though the application's PID never changed.
test("primary Handshake service recovers its listener after registration", { timeout: 180_000 }, async t => {
  const preload = "--import=" + new URL("./fixtures/primary-service-key.ts", import.meta.url).href;
  if (!process.execArgv.includes(preload)) {
    const { lowPortNamespace } = await import("./fixtures/low-port-namespace.ts");
    const run = await lowPortNamespace(t, 170_000);
    if (!run) return t.skip("this host does not allow a private network namespace");
    const tap = await run(80, "--test", "--test-isolation=none", "--test-reporter=tap",
      "--test-name-pattern=^primary Handshake service", preload, import.meta.filename);
    assert.match(tap, /# pass 1\b/);
    return;
  }
  const { issue, trust: registrar } = await import("./fixtures/primary-service-key.ts");
  const { acceptPrimaryApproval } = await import("../deploy/linux/primary-admission.ts");
  const { request } = await import("node:https");
  const { setTimeout: pause } = await import("node:timers/promises");
  const offline = await renewalInstallation(), primary = { unavailable: false, badProbe: false, clientReads: [] as number[] };
  // Node runs teardown hooks in registration order. Stop the listener
  // before the harness removes its ready marker and lease directory.
  let service: Awaited<ReturnType<typeof createInstallationHarness>>["firstService"];
  t.after(() => service?.shutdownService());
  const h = await createInstallationHarness(t, { offline, primary });
  service = h.firstService;
  const { ingress } = h, { origin, tls } = ingress;
  assert(tls.kind === "hns-primary" && tls.placement);
  const { communityId, installationId, enrollmentId } = offline.draft.enrollment;
  const ids = { communityId, installationId, enrollmentId };
  const ca = await readFile(tls.entrance.tlsCertFile);
  const read = () => new Promise<number>((resolve, reject) => {
    request({ hostname: "127.0.0.1", port: 443, localAddress: "127.0.0.2", path: "/api/public/community",
      servername: tls.entrance.hnsHostname, headers: { Host: tls.entrance.hnsHostname }, ca,
      agent: false, signal: AbortSignal.timeout(3000) }, res => {
      res.resume();
      res.once("end", () => resolve(res.statusCode!));
    }).once("error", reject).end();
  });
  const wait = async (done: () => Promise<boolean>) => {
    for (let i = 0; i < 300; ++i) {
      if (await done()) return;
      await pause(100);
    }
    assert.fail("listener never recovered");
  };
  const processes = async () => {
    const rows = [];
    for (const file of await readdir(h.firstLease.directory)) {
      if (!file.endsWith(".json")) continue;
      const row = JSON.parse(await readFile(join(h.firstLease.directory, file), "utf8"));
      if (row.phase === "public-ingress-process") rows.push(row.facts.identity);
    }
    return rows;
  };
  const application = spawn("sleep", ["300"], { stdio: "ignore" });
  t.after(() => { application.kill(); });
  await once(application, "spawn");
  await h.docker.writeState({ ...(await h.docker.readState()), pid: application.pid! });
  assert.equal((await service.apply(h.selection)).state, "running");
  assert.equal(await read(), 503);
  assert(offline.probes > 0 && primary.clientReads.length === 0);
  const [original] = await processes();
  assert(original);
  await assert.rejects(service.collector.read(), { message: "member_gate_closed" });
  await assert.rejects(service.collector.live(), { message: "member_gate_closed" });
  offline.register();
  primary.unavailable = true;
  await acceptPrimaryApproval(ingress, ids, issue({ schema: "pirate.hns-primary-approval/1", origin, ...ids,
    ...tls.placement, spkiSha256: tls.entrance.allowedSpkiSha256[0], issuedAt: 1700000000, sequence: 1 }));
  await wait(async () => primary.clientReads.length >= 3);
  const [first, second, third] = primary.clientReads;
  assert(second! - first! >= 1800 && third! - second! >= 3800, JSON.stringify(primary.clientReads));
  assert.equal(await read(), 503);
  primary.unavailable = false;
  await wait(async () => await read() === 200);
  // Supply the upgrade command with the same signed records as the running service.
  const { trust, bootstrap, policy } = offline.binding;
  const current = join(h.root, "service.json"), runtimeProfileFile = join(h.root, "profile.json");
  const wizardDirectory = join(h.planDir, "wizard");
  const save = (file: string, value: object) => writeFile(file, JSON.stringify(value), { mode: 0o600 });
  await mkdir(join(h.root, "service-secrets"), { mode: 0o700 });
  await save(current, { trust, release: bootstrap, runtimeProfileFile });
  await save(runtimeProfileFile, { wizardDirectory, frontPort: 4100, innerPort: 4101 });
  await save(join(h.root, "service-secrets/backend.json"), {
    bindingPolicy: policy, wizardDirectory, controlDirectory: h.firstLease.directory, dns: { serverIpv4: tls.placement.ipv4 },
  });
  const preflight = async (expected: "unreadable" | "approved") => {
    const before = await h.docker.readState();
    await promisify(execFile)("/usr/bin/python3", ["-I", "-B", join(import.meta.dirname, "fixtures/primary-upgrade-preflight.py"),
      current, h.installationId, expected, process.execPath, preload],
    { env: { ...process.env, TEST_REGISTRAR_SPKI: registrar.spki } });
    assert.deepEqual(await h.docker.readState(), before);
    assert.deepEqual(await processes(), [original]);
    assert.deepEqual(await processIdentity(original.hostPid), original);
  };
  await preflight("approved");
  const approval = join(wizardDirectory, "primary-approval.json");
  await chmod(approval, 0);
  try {
    await preflight("unreadable");
    assert.equal(await read(), 200);
  } finally { await chmod(approval, 0o600); }
  assert.equal(await read(), 200);
  primary.unavailable = true;
  assert.equal((await service.status(h.selection)).state, "unavailable");
  assert.equal(await read(), 200);
  primary.unavailable = false;
  assert.equal((await service.status(h.selection)).state, "running");
  // The watch rechecks files when the application changes PID. A temporary
  // denial is reported without terminating the child holding the open files.
  await chmod(tls.entrance.tlsCertFile, 0);
  await h.docker.writeState({ ...(await h.docker.readState()), pid: process.pid });
  application.kill();
  await pause(6500);
  assert.equal(await read(), 200);
  await chmod(tls.entrance.tlsCertFile, 0o600);
  // A failed first proof on restart leaves the same listener available.
  primary.badProbe = true;
  const before = offline.probes;
  await assert.rejects(service.apply(h.selection));
  assert(offline.probes > before);
  primary.badProbe = false;
  assert.equal(await read(), 200);
  assert.deepEqual(await processes(), [original]);
  assert.deepEqual(await processIdentity(original.hostPid), original);
  const stat = await readFile("/proc/" + original.hostPid + "/stat", "utf8");
  assert.equal(Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), process.pid);
  process.kill(original.hostPid, "SIGKILL");
  await wait(async () => await read().catch(() => 0) === 200);
  const children = await processes();
  assert.equal(children.length, 2);
  assert.notDeepEqual(children[1], original);
  assert.equal((await h.docker.readState()).startCount, 0);
  // A failed check of the newly started application during activation can
  // be repeated without stopping the edge or restarting the container again.
  await offline.retainFirst(join(h.planDir, "wizard"));
  const digest = await h.writeSignedActivation(1, offline.first);
  primary.unavailable = true;
  const reads = primary.clientReads.length;
  await assert.rejects(service.activatePublishing!(h.selection, digest));
  assert(primary.clientReads.length > reads);
  assert.equal(await read(), 200);
  primary.unavailable = false;
  assert.equal((await service.activatePublishing!(h.selection, digest)).state, "running");
  assert.deepEqual(await processes(), children);
  assert.equal((await h.docker.readState()).startCount, 1);
  // The collector's source reads this same installation and changes nothing.
  await assert.rejects(service.collector.read(), { message: "practice_not_activated" });
  const practice = ["web2-private-practice-activation.json", "web2-private-practice-activation-applied.json"];
  await writeFile(join(dirname(h.activationFile), practice[0]!), "{}\n", { mode: 0o600 });
  await writeFile(join(h.planDir, practice[1]!), "{}\n", { mode: 0o600 });
  const reading = await service.collector.read();
  await service.collector.live();
  const bytes = service.collector.bytes();
  // One list of names and eight files, then the approval's own and its certificate.
  assert.equal(bytes.length, 14);
  assert(bytes.some(b => b.toString() === "{}\n"));
  assert.equal(reading.record.body.planId, h.selection.planId);
  assert.deepEqual(reading.practice, { text: "{}\n", applied: "{}\n" });
  const later = spawn("sleep", ["300"], { stdio: "ignore" });
  t.after(() => { later.kill(); });
  await once(later, "spawn");
  await h.docker.writeState({ ...(await h.docker.readState()), pid: later.pid! });
  const state = await h.docker.readState(), seen = await service.collector.inspect(t.signal);
  assert.deepEqual(seen.running, [{ key: "application", id: state.containerId, startedAt: state.startedAt }]);
  assert.equal(seen.alive(), true);
  // Only this very start counts, or that Docker has no such container.
  const [now] = seen.running, ended = (change: object) => service.collector.ended({ ...now!, ...change }, t.signal);
  assert.deepEqual([await ended({}), await ended({ key: "another" }), await ended({ startedAt: "2020-01-01T00:00:00Z" }),
    await ended({ id: "9".repeat(64) })], [false, false, true, true]);
  await assert.rejects(ended({ id: "9".repeat(12) }), /container_id_invalid/);
  await assert.rejects(service.collector.ended(now!, AbortSignal.abort()));
  const gone = once(later, "exit");
  later.kill();
  await gone;
  assert.equal(seen.alive(), false);
  assert.equal((await h.docker.readState()).startCount, 1);

  // The service after a finished update reads the update that it started with.
  assert.equal(reading.upgrade, undefined);
  await service.shutdownService();
  const records = [join(dirname(h.activationFile), practice[0]!), join(h.planDir, practice[1]!)];
  for (const file of records) await rm(file);
  const next = spawn("sleep", ["300"], { stdio: "ignore" });
  t.after(() => { next.kill(); });
  await once(next, "spawn");
  await h.docker.writeState({ ...(await h.docker.readState()), pid: next.pid! });
  service = await (await h.completeUpgrade())();
  assert.equal((await service.resumeOriginal())?.state, "running");
  for (const file of records) await writeFile(file, "{}\n", { mode: 0o600 });
  const updated = await service.collector.read(), launch = JSON.parse(await readFile(join(h.planDir, "web2-launch.json"), "utf8"));
  assert.equal(updated.upgrade?.active.upgradeDigest, launch.upgradeDigest);
  assert.equal(updated.upgrade?.active.upgrade.record.body.generation, 2);
  assert.equal(updated.record.body.generation, 1);
  assert.notEqual(updated.bytes, reading.bytes);
  // Another finished update belongs to the service that comes after this one.
  await h.completeUpgrade(p => ({ ...p,
    draft: { ...p.draft, enrollment: { ...p.draft.enrollment, operations: offline.consumed } } }));
  await assert.rejects(service.collector.read(), { message: "installation_upgraded" });
});
