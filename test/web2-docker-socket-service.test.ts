/** Failure modes written down before the code:
 * 1. A fresh host's unit lacks the socket's group, grants more than it, or
 *    needs an extra setting to get it.
 * 2. The key agent unit gains the group.
 * 3. A host provisioned by the previous release stops matching its commitment
 *    or its installed unit, including when commitment.json has to be rebuilt.
 * 4. Readback starts to depend on Docker running, or follows a changed group.
 * 5. A configured value adds a line to the unit.
 * 6. A service without access takes the control lease, so every restart leaves
 *    another evidence directory.
 * 7. A stopped Docker daemon is reported as denied access. */
import assert from "node:assert/strict";
import { provisionApplication, provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { canonical } from "../packages/community/common.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import { renderWeb2HostAgentSystemdUnit } from "../deploy/linux/web2-host-agent.ts";
import {
  emitAndCheckSystemdSystemUnit,
  renderSystemdSystemUnit,
  runWeb2HostProvision,
  type Web2HostProvisionConfig,
} from "../deploy/linux/web2-host-provision.ts";
import {
  launchWeb2LocalInstallation,
  runWeb2ServiceCli,
  type Web2LocalInstallationConfiguration,
} from "../deploy/linux/web2-service.ts";

// Root CI shards run each file as uid 0, and root ignores socket permissions.
// Use the same fixture identity as web2-host-provision.test.ts.
if (process.platform === "linux" && process.getuid?.() === 0) {
  process.setgroups!([]);
  process.setgid!(65534);
  process.setuid!(65534);
}
const tempParent = [tmpdir(), dirname(tmpdir())].find((path) => {
  try { accessSync(path, constants.W_OK | constants.X_OK); return true; } catch { return false; }
});

const SHA = (text: string) => createHash("sha256").update(text).digest("hex");
const ISSUED_AT = 1_765_800_000_000;
const EXPIRES_AT = ISSUED_AT + 86_400_000;
const INSTALLATION = "inst-docker-socket-01";
const UNIT = "pirate-web2-docker-socket.service";

function anchor(keyId: string): { trust: TrustAnchor; privateKey: Uint8Array } {
  const keys = generateKeyPairSync("ed25519");
  return {
    trust: { keyId, spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64") },
    privateKey: new Uint8Array(keys.privateKey.export({ format: "der", type: "pkcs8" })),
  };
}

/** The unit written out by hand. Without a runtime directory these are the
 * exact bytes that earlier releases emitted, with or without a group. */
const unitText = (execStart: string, group?: number, runtime?: string) => [
  "[Unit]",
  `Description=Pirate Web2 Host Service (${INSTALLATION})`,
  ...["After", "Wants"].map((key) =>
    `${key}=network-online.target ${runtime ? "docker.socket docker.service " : ""}pirate-managed-key-agent.service`),
  "",
  "[Service]",
  "Type=simple",
  "LimitNOFILE=65536",
  `User=${userInfo().username}`,
  ...(group === undefined ? [] : [`SupplementaryGroups=${group}`]),
  ...(runtime === undefined ? [] : [
    `RuntimeDirectory=${runtime.slice("/run/".length)}`,
    "RuntimeDirectoryMode=0700",
    "RuntimeDirectoryPreserve=yes",
  ]),
  `ExecStart=${execStart}`,
  "StandardOutput=null",
  "StandardError=journal",
  "Restart=on-failure",
  "RestartSec=5",
  "Environment=PATH=/usr/bin:/bin",
  "UMask=0077",
  "",
  "[Install]",
  "WantedBy=multi-user.target",
  "",
].join("\n");

async function socketFixture(t: TestContext) {
  assert(tempParent, "expected a writable temp parent");
  const root = await realpath(await mkdtemp(join(tempParent, "d-")));
  const socket = join(root, "s");
  let connections = 0, bytes = 0, markClosed: () => void = () => {};
  const firstClosed = new Promise<void>((resolve) => { markClosed = resolve; });
  const server: Server = createServer((peer) => {
    connections += 1;
    peer.on("data", (chunk) => { bytes += chunk.length; });
    peer.on("error", () => {});
    peer.on("close", () => markClosed());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  await chmod(socket, 0o660);
  // Closing the server also removes its socket file.
  const stopDocker = () => new Promise<void>((resolve) => { server.close(() => resolve()); });
  t.after(async () => {
    await stopDocker();
    await rm(root, { recursive: true, force: true });
  });
  return { root, socket, stopDocker, firstClosed, traffic: () => ({ connections, bytes }) };
}

async function provisionFixture(t: TestContext) {
  const docker = await socketFixture(t);
  const { root, socket } = docker;
  const issuer = anchor("docker-socket-issuer"), managed = anchor("docker-socket-managed");
  const privateRoot = join(root, "h"), tls = join(privateRoot, "tls"), agentDir = join(root, "k");
  const releaseRoot = join(root, "r"), systemDirectory = join(root, "sys", "etc", "systemd", "system");
  for (const dir of [privateRoot, tls, agentDir]) await mkdir(dir, { mode: 0o700 });
  const put = async (path: string, body: string | Buffer, mode = 0o600) => {
    await writeFile(path, body, { mode });
    return path;
  };
  const upstreamCa = await put(join(tls, "upstream.pem"), "upstream ca\n");
  const canonicalCa = await put(join(tls, "canonical.pem"), "canonical ca\n");
  const cert = await put(join(tls, "cert.pem"), "server cert\n");
  const key = await put(join(tls, "key.pem"), "server key\n");
  const ingressExec = await put(join(tls, "ingress"), "#!/bin/sh\nexit 0\n", 0o700);

  // prepare and status read this inventory. They never open the release tree.
  const files = Object.fromEntries([
    "toolchain/node",
    "toolchain/node_modules/tsx/package.json",
    "toolchain/node_modules/tsx/dist/loader.mjs",
    "wizard/index.html",
    "source/package.json",
    "source/backend.ts",
    "source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts",
    "source/deploy/linux/web2-local-installation.ts",
    "source/deploy/linux/web2-launch.ts",
    "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-service-boot.ts",
    "source/deploy/linux/web2-runtime-binding.ts",
    "source/packages/community/web2-native-business-binding.ts",
  ].map((path) => [path, SHA(path)]));
  const directories = {
    serviceDirectory: join(privateRoot, "service"),
    controlDirectory: join(privateRoot, "control"),
    wizardDirectory: join(privateRoot, "wizard"),
    pairingNonceDirectory: join(privateRoot, "pairing"),
    bindingDirectory: join(privateRoot, "binding"),
    nativeRuntimeDirectory: await provisionRuntime(t),
    web2SigningDirectory: join(privateRoot, "signing"),
    provisionStateDirectory: join(privateRoot, "provision"),
  };
  const publisherCustody = { keyReference: "publisher", generation: 1, publisher: "0x" + "55".repeat(20) };
  const origin = "https://community.example";
  const config = {
    schema: "pirate.linux-web2-host-provision/1",
    installationId: INSTALLATION,
    issuerDigest: canonicalPublicKeyIdentity(issuer.trust),
    trust: issuer.trust,
    managedInputsTrust: managed.trust,
    roles: {
      requiredRoles: ["application"],
      media: { keyRef: "media", keyGeneration: 1 },
      speech: { keyRef: "speech", keyGeneration: 1 },
      publisherCustody,
    },
    directories,
    keyAuthenticationFile: await put(join(privateRoot, "key-auth.bin"), randomBytes(32)),
    keyAgentSocket: join(agentDir, "a"),
    managedInputsFile: join(privateRoot, "managed.json"),
    rpcTransportUrl: "https://rpc.testnet.example",
    signingOrigin: origin,
    dns: { serverIpv4: "203.0.113.10" },
    tls: {
      upstreamCaFile: upstreamCa,
      upstreamCaSha256: SHA("upstream ca\n"),
      canonicalIngressCaFile: canonicalCa,
      canonicalIngressCaSha256: SHA("canonical ca\n"),
      canonicalIngressPort: 8443,
      ingressExecutable: ingressExec,
      ingressExecutableSha256: SHA("#!/bin/sh\nexit 0\n"),
    },
    runtime: { frontPort: 19401, innerPort: 19402 },
    wizard: { notice: "", deployment: {}, configuration: {}, policy: {} },
    bootstrapBody: {
      schema: "pirate.linux-web2-bootstrap-release/1",
      sourceHead: "a".repeat(40),
      sourceTree: "b".repeat(40),
      root: releaseRoot,
      sourceRoot: join(releaseRoot, "source"),
      execution: {
        node: "toolchain/node",
        nodeSha256: files["toolchain/node"],
        nodeVersion: "v24.18.1",
        loader: "toolchain/node_modules/tsx/dist/loader.mjs",
        tsxVersion: "4.20.6",
        backend: "source/backend.ts",
      },
      files,
      sourceHashes: {},
      artifactDigest: "0x" + canonicalDigest(files),
      sourceDigest: "0x" + canonicalDigest({}),
      imageId: "sha256:" + "c".repeat(64),
    },
    bindingPolicyBody: {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: "0x" + canonicalDigest(files),
      bootstrapSourceDigest: "0x" + canonicalDigest({}),
      installationId: INSTALLATION,
      generation: 1,
      issuedAt: ISSUED_AT,
      expiresAt: EXPIRES_AT,
      origin,
      hostFingerprint: "host-fp",
      graph: {
        installationId: INSTALLATION,
        applicationBindings: [], secretBindings: [], actors: [],
        releaseRoot,
        requiredRoles: ["application"],
        tls: { certificateFile: cert, keyFile: key },
        stateRoots: {
          configuration: directories.bindingDirectory,
          ...Object.fromEntries(["database", "objects", "jobs", "scheduler", "readiness"]
            .map((name) => [name, join(privateRoot, "state-" + name)])),
        },
      },
      target: {
        installationId: INSTALLATION, socket,
        ...provisionApplication(releaseRoot, "sha256:" + "c".repeat(64), directories.bindingDirectory, directories.nativeRuntimeDirectory),
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin,
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "community.example",
        upstreamCaFile: upstreamCa,
        upstreamCaSha256: SHA("upstream ca\n"),
        executable: ingressExec,
        executableSha256: SHA("#!/bin/sh\nexit 0\n"),
        configurationFile: join(privateRoot, "ingress.caddy"),
        dataDirectory: join(privateRoot, "ingress-data"),
        httpPort: 8080,
        httpsPort: 8443,
        tls: { kind: "local-fixture-ca" },
      },
      publisherCustody,
      currentAdmissionFile: join(directories.bindingDirectory, "admission.json"),
      bindingDirectory: directories.bindingDirectory,
      nativeRuntimeDirectory: directories.nativeRuntimeDirectory,
    },
    systemd: {
      unitName: UNIT,
      systemDirectory,
      serviceUser: userInfo().username,
    },
  } as unknown as Web2HostProvisionConfig;
  const configFile = join(privateRoot, "host-provision.json");
  const save = () => writeFile(configFile, canonical(config) + "\n", { mode: 0o600 });
  await save();

  const execStart = [
    join(releaseRoot, "toolchain/node"),
    "--import",
    join(releaseRoot, "toolchain/node_modules/tsx/dist/loader.mjs"),
    join(releaseRoot, "source/deploy/linux/web2-service-boot.ts"),
    join(directories.serviceDirectory, "web2-local-installation.json"),
  ].join(" ");
  const commitmentFile = join(directories.provisionStateDirectory, "commitment.json");

  /** The commitment format that existing hosts recorded, built here from its
   * parts so this test does not ask the renderer for its own answer. */
  const commitmentFor = (unitSha256: string) => canonicalDigest({
    schema: "pirate.web2-host-provision-commitment/1",
    installationId: INSTALLATION,
    issuerDigest: config.issuerDigest,
    bootstrapCandidateDigest: canonicalDigest(config.bootstrapBody),
    bindingPolicyCandidateDigest: canonicalDigest(config.bindingPolicyBody),
    tlsBindingDigest: canonicalDigest({
      origin,
      upstreamCaSha256: SHA("upstream ca\n"),
      canonicalIngressCaSha256: SHA("canonical ca\n"),
      canonicalIngressPort: 8443,
      ingressExecutableSha256: SHA("#!/bin/sh\nexit 0\n"),
      serverCertSha256: SHA("server cert\n"),
    }),
    runtimeBindingDigest: canonicalDigest({
      runtimeProfile: {
        schema: "pirate.linux-web2-runtime/1",
        installationId: INSTALLATION,
        backendConfigurationFile: join(releaseRoot, "source/backend.ts"),
        wizardDirectory: directories.wizardDirectory,
        pairingNonceDirectory: directories.pairingNonceDirectory,
        frontPort: 19401,
        innerPort: 19402,
      },
      systemd: { execStart, unitSha256 },
    }),
  });
  const writeCommitment = async (unitSha256: string, extra: Record<string, unknown> = {}) => {
    await mkdir(directories.provisionStateDirectory, { recursive: true, mode: 0o700 });
    const commitmentDigest = commitmentFor(unitSha256);
    await writeFile(commitmentFile, canonical({
      schema: "pirate.web2-host-provision-commitment-record/1",
      installationId: INSTALLATION,
      issuerDigest: config.issuerDigest,
      commitmentDigest,
      policyIssuedAt: ISSUED_AT,
      policyExpiresAt: EXPIRES_AT,
      recordedAt: ISSUED_AT,
      ...extra,
    }) + "\n", { mode: 0o600 });
    return commitmentDigest;
  };
  const installUnit = async (text: string) => {
    const wants = join(systemDirectory, "multi-user.target.wants");
    await mkdir(wants, { recursive: true, mode: 0o755 });
    await writeFile(join(systemDirectory, UNIT), text);
    await chmod(join(systemDirectory, UNIT), 0o644);
    await symlink("../" + UNIT, join(wants, UNIT));
  };
  const run = async (action: "prepare" | "status") =>
    (await runWeb2HostProvision(configFile, action, { now: () => ISSUED_AT })) as {
      commitmentDigest: string;
      dockerSocketGid?: number | null;
      systemdUnit: { enabled: boolean; unitSha256: string } | null;
    };
  return { ...docker, config, save, execStart, commitmentFile, writeCommitment, installUnit, run };
}

test("a fresh host's unit grants only the socket's group and reads back while Docker is stopped", async (t) => {
  const f = await provisionFixture(t);
  const { gid } = await lstat(f.socket);
  const runtimeDirectory = f.config.directories.nativeRuntimeDirectory;
  const expected = unitText(f.execStart, gid, runtimeDirectory);
  const prepared = await f.run("prepare");
  assert.equal(prepared.dockerSocketGid, gid, "the signer can see the chosen group");

  const emitted = await emitAndCheckSystemdSystemUnit({
    installationId: INSTALLATION,
    provisionStateDirectory: f.config.directories.provisionStateDirectory,
    config: f.config.systemd!,
    execStart: f.execStart,
    dockerSocketGid: gid,
    runtimeDirectory,
    writePrivateUnit: true,
  });
  assert.equal(await readFile(emitted.emittedUnitPath, "utf8"), expected);

  await f.installUnit(expected);
  await f.stopDocker();
  const status = await f.run("status");
  assert.equal(status.commitmentDigest, prepared.commitmentDigest);
  assert.equal(status.systemdUnit?.enabled, true);
  assert.equal(status.systemdUnit?.unitSha256, SHA(expected));
  // A write action must see the live socket again.
  await assert.rejects(f.run("prepare"), /web2_provision_docker_socket_unavailable/);
  assert.deepEqual(f.traffic(), { connections: 0, bytes: 0 }, "provisioning never connects");
});

test("the unit recreates its private runtime directory after a reboot and never stops with Docker or the agent", () => {
  const input = {
    installationId: INSTALLATION, unitName: UNIT, serviceUser: userInfo().username,
    keyAgentUnit: "pirateagent-a.service", execStart: "/release/node /release/boot.ts",
  };
  const unit = renderSystemdSystemUnit({ ...input, runtimeDirectory: "/run/pirateweb/a.1_b-2" });
  const lines = unit.split("\n"), values = (key: string) =>
    lines.filter((line) => line.startsWith(key + "=")).map((line) => line.slice(key.length + 1));
  assert.deepEqual(values("RuntimeDirectory"), ["pirateweb/a.1_b-2"]);
  assert.deepEqual(values("RuntimeDirectoryMode"), ["0700"]);
  // Containers keep the directory mounted while the service is stopped.
  assert.deepEqual(values("RuntimeDirectoryPreserve"), ["yes"]);
  assert.deepEqual(values("User"), [userInfo().username]);
  for (const key of ["After", "Wants"])
    assert.deepEqual(values(key), ["network-online.target docker.socket docker.service pirateagent-a.service"]);
  assert.doesNotMatch(unit, /^(?:Requires|Requisite|BindsTo|PartOf|PropagatesStopTo|Upholds)=/m);

  for (const runtimeDirectory of [
    "/run", "/run/", "/var/run/a", "/runtime/a", "run/a", "/run/a/", "/run//a", "/run/../etc", "/run/a/../b",
    "/run/.a", "/run/a/.b", "/run/-a", "/run/a b", "/run/a:b", "/run/%i", "/run/a\\x20", "/run/a\"b",
    "/run/a\nUser=root", "/run/private", "/run/private/a", "/run/user", "/run/user/1000",
  ]) assert.throws(
    () => renderSystemdSystemUnit({ ...input, runtimeDirectory }),
    /web2_provision_systemd_runtime_directory_invalid/, JSON.stringify(runtimeDirectory),
  );
});

test("the key agent reports readiness and depends on neither Docker nor the web service", () => {
  const unit = renderWeb2HostAgentSystemdUnit({
    installationId: INSTALLATION, unitName: "pirateagent-a.service",
    serviceUser: userInfo().username, execStart: "/release/node /release/agent.ts",
  });
  // Type=notify makes the web unit's After= wait for a listening socket.
  assert.match(unit, /^Type=notify$/m);
  assert.match(unit, /^After=local-fs\.target$/m);
  assert.doesNotMatch(unit, /docker\.(?:service|socket)|RuntimeDirectory|^(?:Wants|Requires|Before|BindsTo|PartOf)=/m);
});

test("the key agent unit has no supplementary group", () => {
  const unit = renderWeb2HostAgentSystemdUnit({
    installationId: INSTALLATION,
    unitName: "pirate-managed-key-agent.service",
    serviceUser: userInfo().username,
    execStart: "/release/node /release/agent.ts",
  });
  assert.doesNotMatch(unit, /^(?:Supplementary)?Groups?=/m);
});

test("a host provisioned by the previous release keeps its unit, commitment and readback", async (t) => {
  const f = await provisionFixture(t);
  const previous = unitText(f.execStart);
  const recorded = await f.writeCommitment(SHA(previous));
  await f.installUnit(previous);

  const prepared = await f.run("prepare");
  assert.equal(prepared.commitmentDigest, recorded);
  assert.equal(prepared.dockerSocketGid, null);
  const status = await f.run("status");
  assert.equal(status.commitmentDigest, recorded);
  assert.equal(status.systemdUnit?.enabled, true);
  assert.equal(status.systemdUnit?.unitSha256, SHA(previous));
});

test("a lost commitment record is rebuilt with the group of the unit already emitted", async (t) => {
  for (const [withGroup, withRuntime] of [[false, false], [true, false], [true, true]]) {
    const f = await provisionFixture(t);
    const gid = withGroup ? (await lstat(f.socket)).gid : undefined;
    const runtime = withRuntime ? f.config.directories.nativeRuntimeDirectory : undefined;
    const emitted = unitText(f.execStart, gid, runtime);
    const recorded = await f.writeCommitment(SHA(emitted));
    await writeFile(join(f.config.directories.provisionStateDirectory, UNIT), emitted, { mode: 0o600 });
    await rm(f.commitmentFile);

    assert.equal((await f.run("status")).commitmentDigest, recorded);
    const prepared = await f.run("prepare");
    assert.equal(prepared.commitmentDigest, recorded);
    assert.equal(prepared.dockerSocketGid, gid ?? null);
    const rebuilt = await readPrivateJSON<Record<string, unknown>>(f.commitmentFile);
    assert.equal(rebuilt.commitmentDigest, recorded);
    assert.equal(rebuilt.dockerSocketGid, gid);
    assert.equal(rebuilt.unitRuntimeDirectory, runtime);
  }
});

test("a changed group and an edited commitment record are refused", async (t) => {
  const f = await provisionFixture(t);
  const other = (await lstat(f.socket)).gid + 1;
  await f.writeCommitment(SHA(unitText(f.execStart, other)), { dockerSocketGid: other });
  await assert.rejects(f.run("prepare"), /web2_provision_docker_socket_group_changed/);

  // Removing the group must not turn a new host into a previous-release host.
  const record = await readPrivateJSON<Record<string, unknown>>(f.commitmentFile);
  delete record.dockerSocketGid;
  await writeFile(f.commitmentFile, canonical(record) + "\n", { mode: 0o600 });
  await assert.rejects(f.run("status"), /web2_provision_prior_commitment_mismatch/);
});

test("a committed runtime directory cannot be dropped or redirected", async (t) => {
  const f = await provisionFixture(t);
  await f.run("prepare");
  const record = await readPrivateJSON<Record<string, unknown>>(f.commitmentFile);
  assert.equal(record.unitRuntimeDirectory, f.config.directories.nativeRuntimeDirectory);
  const save = (value: object) => writeFile(f.commitmentFile, canonical(value) + "\n", { mode: 0o600 });
  await save({ ...record, unitRuntimeDirectory: "/run/other" });
  await assert.rejects(f.run("status"), /web2_provision_native_runtime_dir_mismatch/);
  const { unitRuntimeDirectory: _, ...dropped } = record;
  await save(dropped);
  await assert.rejects(f.run("status"), /web2_provision_prior_commitment_mismatch/);
});

test("an unusable socket or group is refused before a commitment is recorded", async (t) => {
  const f = await provisionFixture(t);
  const target = f.config.bindingPolicyBody.target as { socket: string };
  const link = join(f.root, "link"), file = join(f.root, "file");
  await symlink(f.socket, link);
  await writeFile(file, "");
  for (const path of [link, file, "relative.sock", f.socket + "\nUser=root"]) {
    target.socket = path;
    await f.save();
    await assert.rejects(f.run("prepare"), /web2_provision_docker_socket_invalid/, JSON.stringify(path));
  }
  target.socket = f.socket;
  await f.save();
  await chmod(f.socket, 0o600);
  await assert.rejects(f.run("prepare"), /web2_provision_docker_socket_group_refused/);
  await assert.rejects(lstat(f.commitmentFile), { code: "ENOENT" });

  for (const gid of [0, -1, 1.5, 0xffff_ffff, "999\nUser=root"])
    assert.throws(() => renderSystemdSystemUnit({
      installationId: INSTALLATION,
      unitName: UNIT,
      serviceUser: userInfo().username,
      execStart: f.execStart,
      dockerSocketGid: gid as number,
    }), /web2_provision_docker_socket_group_refused/, JSON.stringify(gid));
});

/** The real service launch. Its release record is signed by another issuer, so
 * a start that passes the socket check stops at release verification, which
 * comes before the control lease. */
const PAST_SOCKET_CHECK = /record_issuer_mismatch/;
async function serviceStart(root: string, target: unknown) {
  const issuer = anchor("docker-socket-service"), other = anchor("other-issuer");
  const serviceDirectory = join(root, "service"), controlDirectory = join(root, "control");
  await mkdir(join(serviceDirectory, "service-secrets"), { recursive: true, mode: 0o700 });
  await mkdir(controlDirectory, { mode: 0o700 });
  const body: Record<string, unknown> = target === undefined ? {} : { target };
  const policy = signRecord(body, issuer.trust, issuer.privateKey);
  const save = () => writeFile(
    join(serviceDirectory, "service-secrets", "backend.json"),
    JSON.stringify({ controlDirectory, bindingPolicy: policy }),
    { mode: 0o600 },
  );
  await save();
  const config = {
    schema: "pirate.web2-local-installation/1",
    release: signRecord({}, other.trust, other.privateKey),
    trust: issuer.trust,
    runtimeProfileFile: join(serviceDirectory, "unused.json"),
  } as unknown as Web2LocalInstallationConfiguration;
  const configurationFile = join(serviceDirectory, "web2-local-installation.json");
  return {
    policy,
    save,
    configurationFile,
    start: async () => { await launchWeb2LocalInstallation(config, configurationFile); },
    controlEntries: () => readdir(controlDirectory),
  };
}

test("a service without access reports one named status line and leaves no control evidence", async (t) => {
  const f = await socketFixture(t);
  await chmod(f.socket, 0o000);
  const service = await serviceStart(f.root, { socket: f.socket });
  const lines: string[] = [], exits: number[] = [];
  for (let restart = 0; restart < 2; restart += 1)
    await runWeb2ServiceCli(service.configurationFile, {
      run: service.start,
      writeStderr: (chunk, onDone) => { lines.push(chunk); onDone(); },
      exit: (code) => { exits.push(code); },
    });
  assert.equal(lines.length, 2);
  for (const line of lines)
    assert.match(line, /^web2_docker_socket_access_denied: [^\n]*SupplementaryGroups=[^\n]*this unit only[^\n]*foreground start[^\n]*\n$/);
  assert.deepEqual(exits, [1, 1]);
  assert.deepEqual(await service.controlEntries(), []);
  assert.deepEqual(f.traffic(), { connections: 0, bytes: 0 });
  assert.equal((await lstat(f.socket)).mode & 0o777, 0, "the socket mode is unchanged");
});

test("a service with access connects once, sends nothing and continues", async (t) => {
  const f = await socketFixture(t);
  const service = await serviceStart(f.root, { socket: f.socket });
  await assert.rejects(service.start(), PAST_SOCKET_CHECK);
  await f.firstClosed;
  assert.deepEqual(f.traffic(), { connections: 1, bytes: 0 });
});

test("a stopped Docker daemon or a policy without a socket keeps its existing handling", async (t) => {
  const stopped = await socketFixture(t);
  await stopped.stopDocker();
  await assert.rejects((await serviceStart(stopped.root, { socket: stopped.socket })).start(), PAST_SOCKET_CHECK);
  const unselected = await socketFixture(t);
  await assert.rejects((await serviceStart(unselected.root, undefined)).start(), PAST_SOCKET_CHECK);
});

test("a policy whose signature does not match is refused before any connect", async (t) => {
  const f = await socketFixture(t);
  const service = await serviceStart(f.root, { socket: "/other.sock" });
  service.policy.body.target = { socket: f.socket };
  await service.save();
  await assert.rejects(service.start(), /record_signature_invalid/);
  assert.deepEqual(f.traffic(), { connections: 0, bytes: 0 });
});
