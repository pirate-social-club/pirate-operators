import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { arch, hostname, platform, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  acquireOperation,
  hash,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import {
  createLocalController,
  type InstalledTarget,
} from "../deploy/linux/local-target-controller.ts";
import {
  waitForCommunityIngress,
  type CommunityIngressWaitObservation,
  type PublicIngress,
} from "../deploy/linux/public-ingress.ts";

const execFileAsync = promisify(execFile);

interface DockerInfoStubState {
  daemonId: string;
  name: string;
  osType: string;
  architecture: string;
  serverVersion: string;
  kernelVersion: string;
  driver: string;
  cgroupVersion: string;
}

async function createControllerFixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c4-inspect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "docker-config", "resources", "output"]) {
    await mkdir(join(root, name), { mode: 0o700 });
  }

  const socket = join(root, "docker.sock");
  const server = createNetServer();
  server.listen(socket);
  await once(server, "listening");
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );

  const daemonId = "fixture-daemon-c4";
  const statePath = join(root, "docker-info-state.json");
  const logPath = join(root, "docker-cmd-log.jsonl");
  const initialState: DockerInfoStubState = {
    daemonId,
    name: hostname(),
    osType: "linux",
    architecture: "x86_64",
    serverVersion: "27.0.0-fixture",
    kernelVersion: "6.8.0-fixture",
    driver: "overlay2",
    cgroupVersion: "2",
  };
  await writeFile(statePath, JSON.stringify(initialState, null, 2) + "\n", {
    mode: 0o600,
  });
  await writeFile(logPath, "", { mode: 0o600 });

  const scriptPath = join(root, "fake-docker.mjs");
  const script = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";

const STATE_PATH = ${JSON.stringify(statePath)};
const LOG_PATH = ${JSON.stringify(logPath)};

const args = process.argv.slice(2);
let i = 0;
while (i < args.length && (args[i] === "--host" || args[i] === "--config")) i += 2;
const cmd = args.slice(i);
appendFileSync(LOG_PATH, JSON.stringify({ cmd }) + "\\n");

if (cmd[0] === "info") {
  const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));
  process.stdout.write(JSON.stringify({
    ID: state.daemonId,
    Name: state.name,
    OSType: state.osType,
    Architecture: state.architecture,
    ServerVersion: state.serverVersion,
    KernelVersion: state.kernelVersion,
    Driver: state.driver,
    CgroupVersion: state.cgroupVersion,
  }));
} else if (cmd[0] === "container" && cmd[1] === "ls") {
  process.stdout.write("");
} else {
  process.stderr.write("unexpected docker stub command: " + cmd.join(" ") + "\\n");
  process.exit(1);
}
`;
  await writeFile(scriptPath, script, { mode: 0o700 });
  const docker = await realpath(scriptPath);

  const holder = await processIdentity(process.pid);
  assert(holder);
  const lease = await acquireOperation(
    join(root, "control"),
    "inspect-timing-fixture",
    "inspect-timing-fixture",
    {},
    holder.pidNamespace,
  );

  const target: InstalledTarget = {
    installationId: "inspect-timing-fixture",
    daemonId,
    docker,
    dockerSha256: hash(await readFile(docker)),
    socket,
    dockerConfig: join(root, "docker-config"),
    stateRoot: root,
    maintenanceDirectory: join(root, "maintenance"),
    resourceDirectory: join(root, "resources"),
    outputDirectory: join(root, "output"),
    cwd: root,
    environment: { HOME: process.env.HOME || root },
    hostWriters: [],
    allowedReadOnlyRoots: [],
    allowedWritableRoots: [],
    containers: [
      {
        key: "application",
        name: "fixture-app",
        imageId: "sha256:" + hash("image"),
        configurationDigest: hash("configuration"),
        ingress: false,
        user: "1000:1000",
        argv: ["fixture"],
        roles: ["application"],
        network: hash("network"),
        ports: [],
        mounts: [],
      },
    ],
  };

  const writeInfoState = async (next: DockerInfoStubState) => {
    await writeFile(statePath, JSON.stringify(next, null, 2) + "\n", {
      mode: 0o600,
    });
  };
  const readCommands = async () =>
    (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as { cmd: string[] }).cmd);

  return { lease, target, initialState, writeInfoState, readCommands };
}

async function createUpstreamFixture(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "c4-ingress-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["control", "config", "data"]) {
    await mkdir(join(root, name), { mode: 0o700 });
  }

  async function createCert(name: string) {
    const keyPath = join(root, name + ".key");
    const certPath = join(root, name + ".pem");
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
    return {
      key: await readFile(keyPath),
      cert: await readFile(certPath),
      path: certPath,
    };
  }

  const trusted = await createCert("trusted");
  const untrusted = await createCert("untrusted");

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
    "ingress-timing",
    "ingress-timing-fixture",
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
    useTrustedCert: (useTrusted: boolean) => {
      const pair = useTrusted ? trusted : untrusted;
      upstream.setSecureContext({ key: pair.key, cert: pair.cert });
    },
  };
}

test("inspectHost invokes docker info once per call and refreshes without caching across calls", async (t) => {
  const f = await createControllerFixture(t);
  const controller = await createLocalController(f.target, f.lease);
  try {
    const first = await controller.inspectHost(AbortSignal.timeout(15_000));
    const commandsAfterFirst = await f.readCommands();
    const infoAfterFirst = commandsAfterFirst.filter((cmd) => cmd[0] === "info");

    assert.equal(
      infoAfterFirst.length,
      1,
      "inspectHost must invoke docker info exactly once per call",
    );
    assert.equal(first.runtime.dockerVersion, "27.0.0-fixture");
    assert.equal(first.runtime.kernelVersion, "6.8.0-fixture");
    assert.equal(first.runtime.storageDriver, "overlay2");
    assert.equal(first.runtime.cgroupVersion, "2");
    assert.equal(
      first.supported,
      platform() === "linux" && arch() === "x64",
    );
    assert(first.operatingSystem.length > 0);
    assert.match(first.fingerprint, /^[a-f0-9]{64}$/);

    await f.writeInfoState({
      ...f.initialState,
      serverVersion: "27.0.1-fixture",
    });

    const second = await controller.inspectHost(AbortSignal.timeout(15_000));
    const commandsAfterSecond = await f.readCommands();
    const infoAfterSecond = commandsAfterSecond.filter(
      (cmd) => cmd[0] === "info",
    );

    assert.equal(
      infoAfterSecond.length,
      2,
      "a second inspectHost call must run a fresh docker info check",
    );
    assert.equal(
      second.runtime.dockerVersion,
      "27.0.1-fixture",
      "engine metadata must not be cached across separate inspectHost calls",
    );
  } finally {
    await controller.dispose();
  }
});

test("inspectHost rejects daemon ID mismatch and hostname mismatch", async (t) => {
  const f = await createControllerFixture(t);
  const controller = await createLocalController(f.target, f.lease);
  try {
    await f.writeInfoState({
      ...f.initialState,
      daemonId: "different-daemon-id",
    });
    await assert.rejects(
      controller.inspectHost(AbortSignal.timeout(15_000)),
      /actual_daemon_changed/,
    );

    await f.writeInfoState({
      ...f.initialState,
      name: "wrong-host.invalid",
    });
    await assert.rejects(
      controller.inspectHost(AbortSignal.timeout(15_000)),
      /actual_daemon_changed/,
    );

    const commands = await f.readCommands();
    const infoCalls = commands.filter((cmd) => cmd[0] === "info");
    assert.equal(infoCalls.length, 2);
  } finally {
    await controller.dispose();
  }
});

test("waitForCommunityIngress populates timing breakdown across 503 to 200 readiness", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "55".repeat(32);
  let calls = 0;
  f.setResponder(() => {
    calls++;
    if (calls <= 2) return { status: 503, body: { error: "booting" } };
    return { status: 200, body: { communityId } };
  });

  let refreshes = 0;
  let observed: CommunityIngressWaitObservation | undefined;
  const ready = await waitForCommunityIngress(
    f.ingress,
    communityId,
    async () => {
      await f.lease.assertHeld();
      refreshes++;
    },
    undefined,
    {
      observe: (obs) => {
        observed = obs;
      },
    },
  );

  assert.equal(ready.schema, "pirate.community-ingress-wait-observation/1");
  assert.equal(ready.outcome, "ready");
  assert.equal(ready.attempts, 3);
  assert.equal(ready.retryable.applicationBootPending, 2);
  assert(observed);
  assert.deepEqual(ready, observed);

  assert.ok(ready.timing, "timing breakdown must be present on observation");
  assert.deepEqual(Object.keys(ready.timing).sort(), [
    "assertCurrentCalls",
    "assertCurrentMs",
    "firstHttpMs",
    "firstTlsMs",
    "probeMs",
    "sleepMs",
  ]);
  assert.equal(ready.timing.assertCurrentCalls, refreshes);
  assert(
    ready.timing.assertCurrentCalls >= 3,
    "assertCurrent must run before each attempt and after success",
  );
  assert.equal(ready.timing.assertCurrentCalls, 4);
  assert(
    Number.isInteger(ready.timing.assertCurrentMs) &&
      ready.timing.assertCurrentMs >= 0,
  );
  assert(Number.isInteger(ready.timing.probeMs) && ready.timing.probeMs >= 0);
  assert(Number.isInteger(ready.timing.sleepMs) && ready.timing.sleepMs >= 0);
  assert(
    ready.timing.firstTlsMs !== null &&
      Number.isInteger(ready.timing.firstTlsMs) &&
      ready.timing.firstTlsMs >= 0,
  );
  assert(
    ready.timing.firstHttpMs !== null &&
      Number.isInteger(ready.timing.firstHttpMs) &&
      ready.timing.firstHttpMs >= 0,
  );
  assert(ready.timing.firstTlsMs <= ready.elapsedMs);
  assert(ready.timing.firstHttpMs <= ready.elapsedMs);
});

test("waitForCommunityIngress preserves immediate revocation refusal and records timing", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "66".repeat(32);
  f.setResponder(() => ({ status: 503, body: { error: "booting" } }));

  const beforeRequests = f.requests();
  let checks = 0;
  let revokedObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
        if (++checks === 2) throw new Error("original_authority_revoked");
      },
      undefined,
      {
        observe: (obs) => {
          revokedObs = obs;
        },
      },
    ),
    /original_authority_revoked/,
  );

  assert.equal(
    f.requests(),
    beforeRequests + 1,
    "revocation before attempt 2 must stop further upstream probes immediately",
  );
  assert(revokedObs);
  assert.equal(revokedObs.schema, "pirate.community-ingress-wait-observation/1");
  assert.equal(revokedObs.outcome, "error");
  assert.equal(revokedObs.attempts, 1);
  assert.ok(revokedObs.timing);
  assert.equal(revokedObs.timing.assertCurrentCalls, 2);
  assert(
    Number.isInteger(revokedObs.timing.assertCurrentMs) &&
      revokedObs.timing.assertCurrentMs >= 0,
  );
  assert(
    Number.isInteger(revokedObs.timing.probeMs) &&
      revokedObs.timing.probeMs >= 0,
  );
  assert(
    Number.isInteger(revokedObs.timing.sleepMs) &&
      revokedObs.timing.sleepMs >= 0,
  );
  assert(
    revokedObs.timing.firstTlsMs !== null &&
      Number.isInteger(revokedObs.timing.firstTlsMs) &&
      revokedObs.timing.firstTlsMs >= 0,
  );
  assert(
    revokedObs.timing.firstHttpMs !== null &&
      Number.isInteger(revokedObs.timing.firstHttpMs) &&
      revokedObs.timing.firstHttpMs >= 0,
  );
});

test("waitForCommunityIngress keeps firstTlsMs and firstHttpMs null on untrusted TLS refusal", { timeout: 20_000 }, async (t) => {
  const f = await createUpstreamFixture(t);
  const communityId = "0x" + "77".repeat(32);
  f.setResponder(() => ({ status: 200, body: { communityId } }));
  f.useTrustedCert(false);

  const beforeRequests = f.requests();
  let tlsObs: CommunityIngressWaitObservation | undefined;
  await assert.rejects(
    waitForCommunityIngress(
      f.ingress,
      communityId,
      async () => {
        await f.lease.assertHeld();
      },
      undefined,
      {
        observe: (obs) => {
          tlsObs = obs;
        },
      },
    ),
  );

  assert.equal(f.requests(), beforeRequests);
  assert(tlsObs);
  assert.equal(tlsObs.outcome, "error");
  assert.ok(tlsObs.timing);
  assert.equal(tlsObs.timing.assertCurrentCalls, 1);
  assert.equal(tlsObs.timing.firstTlsMs, null);
  assert.equal(tlsObs.timing.firstHttpMs, null);
  assert.equal(tlsObs.timing.sleepMs, 0);
  assert(
    Number.isInteger(tlsObs.timing.probeMs) && tlsObs.timing.probeMs >= 0,
  );
});
