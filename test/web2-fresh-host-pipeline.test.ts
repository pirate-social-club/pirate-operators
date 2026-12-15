// Offline interoperability. Exercise the real CLI processes, signatures, service
// leases and socket. The release bytes and ingress files are inert fixtures.
// Never install a unit, contact a provider or start the application here.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { hash } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON, verifyRecord,
  type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../deploy/linux/managed-key-channel.ts";
import type { Web2HostAgentConfig, Web2HostAgentUnitProof } from "../deploy/linux/web2-host-agent.ts";
import type { Web2HostIssuerPublic, signWeb2HostProvisionAttempt } from "../deploy/linux/web2-host-issuer.ts";
import type { Web2HostProvisionConfig, runWeb2HostProvision } from "../deploy/linux/web2-host-provision.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { createImmutableReleaseTree, restoreWritable } from "./fixtures/web2-upgrade-installation.ts";

async function fixtureRoot() {
  // The root shard isolates each test file in its own process. Both units
  // require a real non-root service identity, including for the child CLIs.
  let parent = tmpdir();
  if (process.getuid?.() === 0) {
    // The sudo caller can traverse the runner's private checkout and Node
    // toolchain. For direct root runs prefer the checkout owner.
    const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
    const checkout = await lstat(dirname(import.meta.dirname));
    const account = [caller, checkout].find(({ uid, gid }) =>
      Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0
    ) ?? { uid: 65534, gid: 65534 };
    process.setgroups!([]);
    process.setgid!(account.gid);
    process.setuid!(account.uid);
    assert.equal(process.getegid?.(), account.gid);
    assert.equal(process.geteuid?.(), account.uid);
    if (process.env.TEST_SHARD && process.env.PIRATE_TEST_RUN_PARENT?.startsWith("/run/pirate-root-tests.")) {
      try { await access(parent, constants.R_OK | constants.W_OK | constants.X_OK); }
      catch { parent = dirname(parent); }
    }
  }
  assert.notEqual(process.geteuid?.(), 0);
  await access(process.execPath, constants.X_OK);
  for (const kind of ["issuer", "provision", "agent"] as const) {
    await access(cli(kind), constants.R_OK);
  }
  return mkdtemp(join(parent, "p-"));
}

const execute = promisify(execFile);
const cli = (kind: "issuer" | "provision" | "agent") =>
  join(import.meta.dirname, "../deploy/linux/web2-host-" + kind + "-cli.ts");

function options(root: string) {
  return {
    cwd: root, env: { TMPDIR: root, PATH: "/usr/bin:/bin" },
    timeout: 60_000, killSignal: "SIGKILL" as const, encoding: "utf8" as const,
  };
}

async function invoke<T>(root: string, kind: Parameters<typeof cli>[0], ...args: string[]): Promise<T> {
  const { stdout } = await execute(process.execPath, [cli(kind), ...args], options(root));
  return JSON.parse(stdout);
}

async function stageUnit(system: string, unit: { emittedUnitPath: string; unitName: string; unitSha256: string }) {
  const wants = join(system, "multi-user.target.wants");
  await mkdir(wants, { recursive: true, mode: 0o755 });
  const installed = join(system, unit.unitName);
  assert.equal(hash(await readFile(unit.emittedUnitPath)), unit.unitSha256);
  await copyFile(unit.emittedUnitPath, installed, constants.COPYFILE_EXCL);
  await symlink("../" + unit.unitName, join(wants, unit.unitName));
}


// Row 3. Supply verified release inventory, actual graph, target and enrollment
// policy. Use absolute service-account paths. Omit priorCommitment on first use.
export function provisionConfig(input: {
  issuer: Web2HostIssuerPublic;
  managedInputsTrust: TrustAnchor;
  bootstrapBody: Web2BootstrapRelease;
  binding: Omit<Web2HostProvisionConfig["bindingPolicyBody"],
    "schema" | "generation" | "bootstrapArtifactDigest" | "bootstrapSourceDigest" |
    "installationId" | "origin" | "bindingDirectory" | "publisherCustody">;
  state: string;
  channel: string;
  roleDirectory: string;
  systemDirectory: string;
  serviceUser: string;
  publisher: string;
  rpcTransportUrl: string;
  signingOrigin: string;
  dns: Web2HostProvisionConfig["dns"];
  runtime: Web2HostProvisionConfig["runtime"];
  canonicalCa: { file: string; sha256: string };
  wizard: Web2HostProvisionConfig["wizard"] & { policy: ReturnType<typeof policyDocument> };
}) {
  const { issuer, binding, bootstrapBody, state } = input;
  const { graph, ingress } = binding;
  const serviceDirectory = join(state, "service");
  const publisherCustody = { keyReference: "publisher", generation: 1, publisher: input.publisher };
  return {
    schema: "pirate.linux-web2-host-provision/1",
    installationId: graph.installationId,
    issuerDigest: issuer.issuerDigest,
    trust: issuer.trust,
    managedInputsTrust: input.managedInputsTrust,
    roles: {
      requiredRoles: graph.requiredRoles,
      media: { keyRef: "media", keyGeneration: 1 },
      speech: { keyRef: "speech", keyGeneration: 1 },
      publisherCustody,
    },
    directories: {
      serviceDirectory,
      controlDirectory: join(state, "control"),
      wizardDirectory: join(state, "wizard"),
      pairingNonceDirectory: join(state, "pairing"),
      bindingDirectory: graph.stateRoots.configuration!,
      nativeRuntimeDirectory: binding.nativeRuntimeDirectory,
      web2SigningDirectory: join(input.channel, "handoff"),
      provisionStateDirectory: join(state, "provision"),
    },
    keyAuthenticationFile: join(input.roleDirectory, "channel.bin"),
    keyAgentSocket: join(input.channel, "socket", "agent"),
    managedInputsFile: join(serviceDirectory, "service-secrets", "managed-inputs.json"),
    rpcTransportUrl: input.rpcTransportUrl,
    signingOrigin: input.signingOrigin,
    dns: input.dns,
    tls: {
      upstreamCaFile: ingress.upstreamCaFile,
      upstreamCaSha256: ingress.upstreamCaSha256,
      canonicalIngressCaFile: input.canonicalCa.file,
      canonicalIngressCaSha256: input.canonicalCa.sha256,
      canonicalIngressPort: ingress.httpsPort,
      ingressExecutable: ingress.executable,
      ingressExecutableSha256: ingress.executableSha256,
      serverCertFile: graph.tls.certificateFile,
      serverKeyFile: graph.tls.keyFile,
    },
    runtime: input.runtime,
    wizard: input.wizard,
    bootstrapBody,
    bindingPolicyBody: {
      ...binding,
      schema: "pirate.web2-runtime-binding-policy/1",
      generation: 1,
      installationId: graph.installationId,
      origin: ingress.origin,
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      bindingDirectory: graph.stateRoots.configuration!,
      publisherCustody,
    },
    systemd: {
      serviceUser: input.serviceUser,
      systemDirectory: input.systemDirectory,
      unitName: "pirate-web2.service",
      keyAgentUnit: "pirate-web2-agent.service",
    },
    temporaryAgent: { socket: join(input.channel, "socket", "temporary") },
  } satisfies Web2HostProvisionConfig;
}

// Row 6. Retain the original external signed envelopes. Supply all captured
// roots and a separate private control directory for the permanent agent.
export function agentConfig(host: ReturnType<typeof provisionConfig>, input: {
  issuerDir: string;
  controlDirectory: string;
  bootstrapFile: string;
  bindingPolicyFile: string;
  capturedRoots: string[];
}) {
  const { media, speech, publisherCustody } = host.roles;
  const { registrar, registrarRevision, maxSafeBlockAgeSeconds } = host.wizard.policy;
  const roleDirectory = dirname(host.keyAuthenticationFile);
  return {
    schema: "pirate.linux-web2-host-agent/1",
    installationId: host.installationId,
    trust: host.trust,
    issuerDigest: host.issuerDigest,
    controlDirectory: input.controlDirectory,
    agentDirectory: dirname(host.keyAgentSocket),
    socket: host.keyAgentSocket,
    web2SigningDirectory: host.directories.web2SigningDirectory,
    keyAuthenticationFile: host.keyAuthenticationFile,
    signingKeyFile: join(input.issuerDir, "issuer-ed25519.pkcs8.der"),
    bootstrapFile: input.bootstrapFile,
    bindingPolicyFile: input.bindingPolicyFile,
    registrationAuthority: {
      registrar, registrarRevision, maxSafeBlockAgeSeconds: String(maxSafeBlockAgeSeconds),
    },
    keys: [
      { ref: media.keyRef, generation: media.keyGeneration, path: join(roleDirectory, "media.bin"), bytes: 32 },
      { ref: speech.keyRef, generation: speech.keyGeneration, path: join(roleDirectory, "speech.bin"), bytes: 32 },
      { ref: publisherCustody.keyReference, generation: publisherCustody.generation,
        path: join(roleDirectory, "publisher.bin"), bytes: 32 },
    ],
    capturedRoots: input.capturedRoots,
    systemd: {
      unitName: host.systemd.keyAgentUnit,
      systemDirectory: host.systemd.systemDirectory,
      serviceUser: host.systemd.serviceUser,
    },
  } satisfies Web2HostAgentConfig;
}

function minimalPolicyDoc() {
  return policyDocument({
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "pilot-fresh-host",
    serviceOrigin: "https://hosted.example",
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x2222222222222222222222222222222222222222",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: "a".repeat(40),
      deploymentBlock: 1n,
    },
    registrar: "0x1111111111111111111111111111111111111111",
    funder: "0x3333333333333333333333333333333333333333",
    registrarRevision: "1",
    noticeSha256: ("0x" + "4".repeat(64)) as `0x${string}`,
    inviteMaxSeconds: 3600,
    challengeSeconds: 600,
    maxSafeBlockAgeSeconds: 300,
    broadcastRetrySeconds: 60,
    maxBroadcastAttempts: 3,
    registrationGas: "500000",
    topupGas: "100000",
    maxFeePerGas: "1000000000",
    maxPriorityFeePerGas: "100000000",
    extraFeeCeiling: "0",
    extraFeeField: "none",
    globalCeiling: "1000000000000000000",
    communityCeiling: "100000000000000000",
    recipientCeiling: "50000000000000000",
    controllerInitialWei: "10000000000000000",
    publisherInitialWei: "10000000000000000",
  });
}

async function syntheticHost(root: string, issuer: Web2HostIssuerPublic) {
  const state = join(root, "host"), roleDirectory = join(root, "roles"), channel = join(root, "k");
  const release = join(root, "release"), binding = join(state, "binding");
  for (const path of [state, roleDirectory, join(channel, "socket"), join(channel, "control"), join(root, "out")]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  for (const role of ["channel", "media", "speech", "publisher"]) {
    await writeFile(join(roleDirectory, role + ".bin"), randomBytes(32), { mode: 0o600 });
  }

  // Discard the fixture envelope. Only the CLI signs the retained host records.
  const pair = generateKeyPairSync("ed25519");
  const managedInputsTrust = {
    keyId: "managed-inputs", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const fixtureDer = pair.privateKey.export({ type: "pkcs8", format: "der" });
  const { body: bootstrapBody } = await createImmutableReleaseTree(
    release, "a".repeat(40), "b".repeat(40), "sha256:" + hash("image"), {}, "gen1",
    managedInputsTrust, fixtureDer, undefined,
    { "source/deploy/linux/web2-service-boot.ts": "export {};\n",
      "source/deploy/linux/web2-host-agent-cli.ts": "export {};\n" },
  ).finally(() => fixtureDer.fill(0));
  async function inert(name: string) {
    const file = join(state, name);
    await writeFile(file, name, { mode: 0o600 });
    return file;
  }
  const installationId = "fresh-host-01", scope = hash("scope");
  const rpc = "https://rpc.example";
  return provisionConfig({
    issuer, managedInputsTrust, bootstrapBody, state, channel, roleDirectory,
    serviceUser: userInfo().username, systemDirectory: join(root, "staged/etc/systemd/system"),
    publisher: "0x5555555555555555555555555555555555555555",
    rpcTransportUrl: rpc, signingOrigin: "https://sign.example",
    runtime: { frontPort: 19501, innerPort: 19502 }, dns: { serverIpv4: "203.0.113.10" },
    canonicalCa: { file: await inert("canonical.pem"), sha256: hash("canonical.pem") },
    wizard: {
      notice: "Offline test", configuration: {}, policy: minimalPolicyDoc(),
      deployment: { chainId: 6343, rpcUrl: rpc, ipfsGateways: ["https://gateway.example"] },
    },
    binding: {
      currentAdmissionFile: join(binding, "current-admission.json"),
      nativeRuntimeDirectory: join(state, "native"), hostFingerprint: hash("host"),
      graph: {
        installationId, durableScope: scope, releaseRoot: release, schemaPath: join(release, "workerd.capnp"),
        stateRoots: { configuration: binding, database: join(state, "db"), objects: join(state, "objects"),
          jobs: join(state, "jobs"), scheduler: join(state, "scheduler"), readiness: join(state, "ready") },
        socket: join(state, "native.sock"), applicationBindings: [], actors: [],
        requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
        queueConfiguration: { scope }, maintenanceConfiguration: { scope },
        allowedOrigins: [], secretBindings: [], listenAddress: "127.0.0.1:18443",
        tls: { certificateFile: await inert("cert.pem"), keyFile: await inert("tls.key") },
        migrationPlanFile: join(release, "migration-plan.json"), probePlanFile: join(binding, "probe"),
        readbackKeyFile: join(roleDirectory, "readback"),
      },
      target: {
        installationId, daemonId: "offline", docker: join(state, "docker"), dockerSha256: hash("docker"),
        socket: join(state, "docker.sock"), dockerConfig: join(state, "docker-config"),
        stateRoot: state, maintenanceDirectory: join(state, "maintenance"), resourceDirectory: join(state, "resources"),
        outputDirectory: join(state, "output"), cwd: state, environment: {}, containers: [], hostWriters: [],
        allowedReadOnlyRoots: [release], allowedWritableRoots: [state],
      },
      ingress: {
        schema: "pirate.linux-public-ingress/1", origin: "https://community.example",
        upstream: "https://127.0.0.1:18443", upstreamServerName: "community.example",
        upstreamCaFile: await inert("up.pem"), upstreamCaSha256: hash("up.pem"),
        executable: await inert("ingress"), executableSha256: hash("ingress"),
        configurationFile: join(state, "caddy.conf"), dataDirectory: join(state, "ingress-data"),
        httpPort: 80, httpsPort: 443, tls: { kind: "public-acme", directory: "https://acme.example/directory" },
      },
    },
  });
}

type ProvisionResult = Awaited<ReturnType<typeof runWeb2HostProvision>>;
type Prepared = Extract<ProvisionResult, { signingRequests: unknown }>;
type Provisioned = Extract<ProvisionResult, { receipt: unknown }>;
type Issued = Awaited<ReturnType<typeof signWeb2HostProvisionAttempt>>;

async function exerciseSocket(root: string, agent: Web2HostAgentConfig, file: string, backendPath: string) {
  const { cfg, bindingPolicy, bootstrapBody } = await validateProductionWeb2BootstrapConfiguration(
    await readPrivateJSON(backendPath),
  );
  const control = await acquireWeb2ServiceControl(cfg.controlDirectory, cfg.installationId);
  try {
    // Run the real foreground command without systemd. Do not inherit a notify socket.
    const serving = execute(process.execPath, [cli("agent"), "--action", "serve", "--config", file], options(root));
    const exited = serving.then(() => true, () => true);
    const leasePath = join(agent.controlDirectory, "active-web2-service.json");
    try {
      const deadline = Date.now() + 30_000;
      for (;;) {
        const stat = await lstat(cfg.keyAgent.socket).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
        if (stat?.isSocket() && (stat.mode & 0o777) === 0o600) break;
        if (await Promise.race([exited, delay(40, false)])) {
          await serving;
          assert.fail("agent exited before socket readiness");
        }
        assert(Date.now() < deadline, "managed socket readiness timed out");
      }
      assert((await lstat(leasePath)).isFile());
      const auth = await readFile(cfg.keyAuthenticationFile);
      const client = await createManagedKeyClient({
        ...cfg.keyAgent, installationId: cfg.installationId, authenticationKey: auth, lease: control.lease,
      }).finally(() => auth.fill(0));
      try {
        const body = {
          schema: "pirate.linux-web2-host-admission/1",
          installationId: cfg.installationId, generation: 1,
          directoryInstallationId: "0x" + hash("installation"), communityId: "0x" + hash("community"),
          issuedAt: bindingPolicy.issuedAt, expiresAt: bindingPolicy.expiresAt,
          hostFingerprint: bindingPolicy.hostFingerprint, releaseArtifactDigest: bootstrapBody.artifactDigest,
          targetDigest: web2TargetDigest(bindingPolicy.target, bindingPolicy.ingress, bindingPolicy.nativeRuntimeDirectory),
          draftDigest: hash("draft"), revokedPlanIds: [],
        };
        const sign = (targetDigest: string) => client.signWeb2Record({
          purpose: "host-admission", generation: 1, body: { ...body, targetDigest },
        });
        // A denied request must create no signed file and leave the same agent usable.
        const handoff = cfg.keyAgent.web2SigningDirectory;
        const signedFiles = async () => (await readdir(handoff)).filter(name => name.startsWith("web2-signed-"));
        await assert.rejects(sign(hash("unapproved target")), /key_channel_incomplete/);
        assert.deepEqual(await signedFiles(), []);
        const signed = await sign(body.targetDigest) as SignedRecord<typeof body>;
        assert.deepEqual(verifyRecord(signed, cfg.trust), body);
        assert.deepEqual(await signedFiles(), ["web2-signed-" + canonicalDigest(signed) + ".json"]);
      } finally {
        client.dispose();
      }
    } finally {
      if (serving.child.exitCode === null && serving.child.signalCode === null) serving.child.kill("SIGTERM");
      assert.equal((await serving).stdout, "");
    }
    for (const path of [cfg.keyAgent.socket, leasePath]) {
      await assert.rejects(lstat(path), { code: "ENOENT" });
    }
    await control.lease.assertHeld();
  } finally {
    await control.closeControl();
  }
}

test("fresh host CLIs share issuer trust, provisioned records and a supervised signing socket", async t => {
  const root = await fixtureRoot();
  t.after(async () => {
    await restoreWritable(join(root, "release"));
    await rm(root, { recursive: true, force: true });
  });

  const issuerDir = join(root, "issuer");
  const issuerArgs = ["--issuer-dir", issuerDir];
  const initialized = await invoke<Web2HostIssuerPublic>(root, "issuer", "--action", "init", ...issuerArgs,
    "--key-id", "fresh-host", ...["release", "host", "k", "roles", "out"].flatMap(name =>
      ["--exclude-root", join(root, name)]));
  const issuer = await invoke<Web2HostIssuerPublic>(root, "issuer", "--action", "public", ...issuerArgs);
  assert.deepEqual(Object.keys(issuer).sort(), ["issuerDigest", "schema", "trust"]);
  assert.deepEqual(issuer, initialized);
  assert.equal(issuer.issuerDigest, canonicalPublicKeyIdentity(issuer.trust));

  const host = await syntheticHost(root, issuer);
  const hostFile = join(root, "host.json");
  await writeFile(hostFile, JSON.stringify(host), { mode: 0o600, flag: "wx" });
  const prepared = await invoke<Prepared>(root, "provision", "--action", "prepare", "--config", hostFile);
  assert.equal(prepared.issuerDigest, issuer.issuerDigest);
  assert.notEqual(prepared.commitmentDigest, issuer.issuerDigest);
  assert.deepEqual(Object.keys(prepared.signingRequests).sort(), ["binding-policy", "bootstrap"]);
  const issued = await invoke<Issued>(root, "issuer", "--action", "sign", ...issuerArgs,
    "--provision-config", hostFile, "--attempt", prepared.attemptId, "--commitment", prepared.commitmentDigest,
    "--bootstrap-out", join(root, "out/bootstrap.json"), "--binding-policy-out", join(root, "out/policy.json"));
  assert.deepEqual(issued.files, { bootstrap: "created", bindingPolicy: "created" });

  const provision = () => invoke<Provisioned>(root, "provision", "--action", "provision",
    "--config", hostFile, "--attempt", prepared.attemptId, "--bootstrap-signature", issued.paths.bootstrapOut,
    "--binding-policy-signature", issued.paths.bindingPolicyOut);
  const first = await provision();
  assert.equal(first.receipt.commitmentDigest, prepared.commitmentDigest);
  assert.equal(first.receipt.bootstrapRecordDigest, issued.digests.bootstrapRecordDigest);
  assert.equal(first.receipt.bindingPolicyRecordDigest, issued.digests.bindingPolicyRecordDigest);
  assert.equal(first.diagnostics.temporaryAgentShutdown?.confirmed, true);
  const service = first.diagnostics.systemdUnit;
  assert(service && !service.enabled);
  assert.equal(service.keyAgentUnit, host.systemd.keyAgentUnit);
  await stageUnit(host.systemd.systemDirectory, service);

  const config = agentConfig(host, {
    issuerDir, controlDirectory: join(root, "k/control"),
    bootstrapFile: issued.paths.bootstrapOut, bindingPolicyFile: issued.paths.bindingPolicyOut,
    capturedRoots: [join(root, "host"), host.bootstrapBody.root],
  });
  const agentFile = join(root, "agent.json");
  await writeFile(agentFile, JSON.stringify(config), { mode: 0o600, flag: "wx" });
  const agentArgs = ["--config", agentFile];
  const unit = await invoke<Pick<Web2HostAgentUnitProof, "unitName" | "emittedUnitPath" | "unitSha256">>(
    root, "agent", "--action", "emit-unit", ...agentArgs,
  );
  assert.equal(unit.unitName, service.keyAgentUnit);
  await stageUnit(host.systemd.systemDirectory, unit);
  const checked = await invoke<Web2HostAgentUnitProof>(root, "agent", "--action", "verify-unit", ...agentArgs);
  assert.equal(checked.enabled, true);
  assert.equal(checked.enablementScope, "staged");
  assert.equal(checked.unitSha256, unit.unitSha256);
  assert.equal(checked.systemdExecuted, false);
  assert(checked.execStart.endsWith("web2-host-agent-cli.ts --action serve --config " + agentFile));
  const second = await provision();
  assert.deepEqual(second.receipt, first.receipt);
  assert.deepEqual(second.readiness.pendingReasons, ["systemd_unit_staged_only"]);
  await exerciseSocket(root, config, agentFile, second.diagnostics.paths.backend);
});
