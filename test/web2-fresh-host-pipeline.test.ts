// Offline interoperability. Run checkout CLIs with disposable issuance, real
// leases and a Unix socket. Release bytes, OCI evidence, registration and TLS
// are fixtures. No installed code runs and there is no running host service.
// Never install a unit, contact a provider or start the application here.
import assert from "node:assert/strict";
import { provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { bytesToHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hash } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, canonicalPublicKeyIdentity, readPrivateJSON, verifyRecord,
  type SignedRecord, type TrustAnchor } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../deploy/linux/managed-key-channel.ts";
import type { Web2HostAgentConfig, Web2HostAgentUnitProof } from "../deploy/linux/web2-host-agent.ts";
import type { Web2HostInspectionReport } from "../deploy/linux/web2-host-inspect.ts";
import type { Web2HostIssuerPublic, signWeb2HostProvisionAttempt } from "../deploy/linux/web2-host-issuer.ts";
import type { Web2HostProvisionConfig, runWeb2HostProvision } from "../deploy/linux/web2-host-provision.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import { createWeb2ManagedServiceInputs, type InstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { PINNED_WEB2_IMAGE_BASE, renderWeb2ImageRecipe } from "../deploy/linux/web2-release-build.ts";
import type { packWeb2ReleaseShipment } from "../deploy/linux/web2-release-shipment.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";
import { acquireWeb2ServiceControl } from "../deploy/linux/web2-service-lease.ts";
import type { Recipient, deliver } from "../harness/managed-install-host.ts";
import { hashJson, hashText } from "../packages/community/common.ts";
import { parsePolicyDocument, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { renewalFixture } from "./fixtures/web2-publishing-renewal.ts";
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
  assert.notEqual(process.getegid?.(), 0);
  assert.match(parent, /^\/[A-Za-z0-9_/-]*$/, "shipment requires a dot-free temporary parent");
  assert(Buffer.byteLength(join(parent, "p-XXXXXX/k/socket/temporary")) < 108, "short TMPDIR required");
  await access(process.execPath, constants.X_OK);
  for (const kind of ["issuer", "provision", "agent", "inspect", "shipment", "delivery"] as const) {
    await access(cli(kind), constants.R_OK);
  }
  return mkdtemp(join(parent, "p-"));
}

const execute = promisify(execFile);
const linux = join(import.meta.dirname, "../deploy/linux");
const cli = (kind: "issuer" | "provision" | "agent" | "inspect" | "shipment" | "delivery") =>
  join(linux, kind === "shipment" ? "web2-release-shipment.ts" :
    kind === "delivery" ? "web2-managed-delivery-cli.ts" : "web2-host-" + kind + "-cli.ts");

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

const pin = async (file: string) => hash(await readFile(file));
async function put(file: string, value: unknown) {
  const data = JSON.stringify(value) + "\n";
  await writeFile(file, data, { mode: 0o600, flag: "wx" });
  return hash(data);
}

// Adapt the transport inputs from web2-release-shipment.test.ts. This is one
// inert tree with duplicate archive bytes and simulated build and smoke evidence.
async function shipment(root: string, release: string, binding: string) {
  const primary = join(root, "first"), paired = join(root, "second"), result = join(root, "result");
  const save = join(root, "save"), output = join(root, "shipment");
  for (const dir of [primary, paired, result, save]) await mkdir(dir, { mode: 0o700 });
  async function tar(dir: string, file: string, ...entries: string[]) {
    await execute("/usr/bin/tar", ["--format=gnu", "--sort=name", "--owner=0", "--group=0",
      "--numeric-owner", "--mtime=@0", "-cf", file, "-C", dir, ...entries], options(root));
    await chmod(file, 0o600);
    return pin(file);
  }
  const imageConfig = { User: "1000:1000", Entrypoint: [join(release, "toolchain/node")],
    Cmd: [join(release, "full-launch.mjs"), join(binding, "web2-launch.json")] };
  const id = await put(join(save, "config.json"), { os: "linux", architecture: "amd64", config: imageConfig });
  const imageId = "sha256:" + id;
  const projection = join(root, "inspect.json");
  const inspectSha256 = await put(projection, { Id: imageId, Os: "linux", Architecture: "amd64", ...imageConfig });
  const identity = { sourceHead: "a".repeat(40), sourceTree: "b".repeat(40), profile: "web2-first-song/1" };
  const stage = join(primary, "release");
  // Discard this fixture envelope. Only the issuer CLI signs the retained host records.
  const pair = generateKeyPairSync("ed25519");
  const der = pair.privateKey.export({ type: "pkcs8", format: "der" });
  const { body } = await createImmutableReleaseTree(stage, identity.sourceHead, identity.sourceTree, imageId,
    {}, "gen1", { keyId: "fixture", spki: pair.publicKey.export({ type: "spki", format: "der" }).toString("base64") },
    der, undefined, { "source/deploy/linux/web2-service-boot.ts": "export {};\n",
      "source/deploy/linux/web2-host-agent-cli.ts": "export {};\n",
      "source/package-lock.json": "{}", "toolchain/ca-certificates.crt": "inert" },
  ).finally(() => der.fill(0));
  await chmod(join(stage, "source/backend.ts"), 0o400);
  await chmod(join(stage, "workerd"), 0o555);
  const { files, sourceHashes, execution, artifactDigest, sourceDigest } = body;
  const modes: Record<string, string> = {};
  for (const path of Object.keys(files)) modes[path] = ((await lstat(join(stage, path))).mode & 0o777).toString(8).padStart(4, "0");
  const archive = join(result, "release-primary.tar");
  const archivePin = await tar(primary, archive, "release");
  await copyFile(archive, join(result, "release-paired.tar"), constants.COPYFILE_EXCL);
  await copyFile(archive, join(save, "layer.tar"), constants.COPYFILE_EXCL);
  await put(join(save, "manifest.json"), [{ Config: "config.json", RepoTags: null, Layers: ["layer.tar"] }]);
  const imageTar = join(root, "image.tar");
  const imageSha256 = await tar(save, imageTar, "manifest.json", "config.json", "layer.tar");
  async function inventory(dir: string) {
    const inventorySha256 = await put(join(dir, "build-inputs.json"),
      { ...identity, node: { path: dir, sha256: execution.nodeSha256 } });
    await put(join(dir, "built-artifacts.json"), { inventorySha256, files, sourceHashes, execution,
      output: join(dir, "release"), releaseSchema: "pirate.complete-linux-web2-release/1",
      dockerExecuted: false, qualification: "UNRUN" });
    return inventorySha256;
  }
  const recipe = { imageBase: PINNED_WEB2_IMAGE_BASE, uid: 1000, gid: 1000,
    installedReleasePath: release, planDirectory: binding };
  const manifestSha256 = await put(join(result, "release-build-manifest.json"), {
    schema: "pirate.linux-web2-release-build-manifest/1", ...identity,
    artifactDigest, sourceDigest, fileModesDigest: canonicalDigest(modes), migrationPlanSha256: files["migration-plan.json"],
    lockfiles: { root: files["source/package-lock.json"], web: hash("web"), communityWizard: hash("wizard") },
    reproducibleBuild: {
      primaryOperationId: "one", pairedOperationId: "two", rawInventorySha256Identical: false,
      primaryRawInventorySha256: await inventory(primary), pairedRawInventorySha256: await inventory(paired),
      normalizedBuildInputsIdentical: true, normalizedBuildInputsDigest: hash("paired"),
      archiveBytesIdentical: true, primaryArchiveSha256: archivePin, pairedArchiveSha256: archivePin,
      fileCount: Object.keys(files).length,
    },
    oci: { ...recipe, mode: "build-and-smoke", executed: true, caSmokePassed: true, imageId,
      qualification: "OCI_BUILD_AND_CA_SMOKE_PASSED", dockerfileSha256: hash(renderWeb2ImageRecipe(recipe)) },
  });
  const receiver = "web2-release-shipment-cli.py", receiverSha256 = await pin(join(linux, receiver));
  const config = join(root, "pack.json");
  await put(config, { primary, paired, result, output, imageTar, imageSha256, manifestSha256, receiverSha256,
    sourceHead: identity.sourceHead, sourceTree: identity.sourceTree });
  const packed = await invoke<Awaited<ReturnType<typeof packWeb2ReleaseShipment>>>(root, "shipment", "--config", config);
  assert.equal(packed.imageId, imageId);
  const { shipmentSha256 } = packed;
  const bootstrap = join(output, "bootstrap-body.json");
  const expected = { shipmentSha256, imageId, imageSha256, fileCount: Object.keys(files).length,
    bootstrapSha256: await pin(bootstrap), daemonChecked: false };
  async function receive(action: "verify" | "import" | "check", provision?: { path: string; sha256: string }) {
    assert.equal(await pin(join(output, receiver)), receiverSha256);
    assert.equal(await pin(join(output, "shipment.json")), shipmentSha256);
    const args = provision ? [provision.path, provision.sha256, projection, inspectSha256] : [];
    const { stdout } = await execute("/usr/bin/python3", ["-I", "-B", join(output, receiver),
      action, output, shipmentSha256, ...args], options(root));
    assert.deepEqual(JSON.parse(stdout), { action, ...expected,
      ...(provision && { provisionSha256: provision.sha256, inspectSha256, storeMode: "classic" }) });
  }
  await receive("verify");
  const bootstrapBody = await readPrivateJSON<Web2BootstrapRelease>(bootstrap);
  assert.deepEqual(bootstrapBody, { ...body, root: release, sourceRoot: join(release, "source") });
  return { bootstrapBody, receive, shipmentSha256 };
}

// Simulate the registered original and operator seal, independently of the
// host issuer. The machine-to-seal flow is covered in managed-install.test.ts.
async function syntheticRegistration(root: string, publisher: `0x${string}`) {
  const source = join(root, "incoming");
  const credential = randomBytes(32).toString("base64url");
  await writeFile(source, credential, { mode: 0o600, flag: "wx" });
  const fixture = await renewalFixture(credential, { publisher });
  const now = fixture.clock.now;
  const { body } = fixture.installed(fixture.config("offline-admission", now - 30, now + 3600));
  const policy = { ...policyDocument(parsePolicyDocument(body.publisherPolicy)),
    controllerInitialWei: "0", publisherInitialWei: "0" };
  const custody = { keyReference: "publisher", generation: 1, publisher, installationId: body.installationId };
  const original = body.registration.body;
  const registration = fixture.service.sign({ ...original,
    custody: { ...custody, custodyBindingDigest: hashJson(custody) },
    credential: { ...original.credential, keyReference: "service-auth" },
  });
  const record = fixture.host.sign({ ...body, registration, publisherPolicy: policy,
    managedProfileGeneration: 1, managedProfileHash: hashText("offline managed profile") });
  const packet = { commitment: hashJson({ registration: hashJson(registration), profile: record.body.managedProfileHash }),
    initialized: hashText("simulated initialization"), record };
  const packetFile = join(root, "sealed.json");
  await put(packetFile, packet);
  return { policy, source, trust: fixture.host.trust, record, packetFile,
    commitment: packet.commitment, sealDigest: hashJson(packet) };
}

async function syntheticHost(root: string, issuer: Web2HostIssuerPublic, nativeRuntimeDirectory: string) {
  const state = join(root, "host"), roleDirectory = join(root, "roles"), channel = join(root, "k");
  const release = join(root, "release"), binding = join(state, "binding");
  for (const path of [state, roleDirectory, join(channel, "socket"), join(channel, "control"), join(root, "out")]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await mkdir(join(state, "maintenance"), { mode: 0o700 });
  for (const role of ["channel", "media", "speech"]) {
    await writeFile(join(roleDirectory, role + ".bin"), randomBytes(32), { mode: 0o600 });
  }
  const key = randomBytes(32);
  const publisher = privateKeyToAccount(bytesToHex(key)).address.toLowerCase() as `0x${string}`;
  await writeFile(join(roleDirectory, "publisher.bin"), key, { mode: 0o600, flag: "wx" }).finally(() => key.fill(0));
  const delivery = await syntheticRegistration(root, publisher);
  const shipmentInputs = await shipment(root, release, binding);
  const { bootstrapBody } = shipmentInputs;
  async function inert(name: string) {
    const file = join(state, name);
    await writeFile(file, name, { mode: 0o600 });
    return file;
  }
  const installationId = delivery.record.body.installationId, scope = hash("scope");
  const rpc = "https://rpc.example";
  const host = provisionConfig({
    issuer, managedInputsTrust: delivery.trust, bootstrapBody, state, channel, roleDirectory,
    serviceUser: userInfo().username, systemDirectory: join(root, "staged/etc/systemd/system"),
    publisher,
    rpcTransportUrl: rpc, signingOrigin: "https://sign.example",
    runtime: { frontPort: 19501, innerPort: 19502 }, dns: { serverIpv4: "203.0.113.10" },
    canonicalCa: { file: await inert("canonical.pem"), sha256: hash("canonical.pem") },
    wizard: {
      notice: "Offline test", configuration: {}, policy: delivery.policy,
      deployment: { chainId: 6343, rpcUrl: rpc, ipfsGateways: ["https://gateway.example"] },
    },
    binding: {
      currentAdmissionFile: join(binding, "current-admission.json"),
      nativeRuntimeDirectory, hostFingerprint: hash("host"),
      graph: {
        installationId, durableScope: scope, releaseRoot: release, schemaPath: join(release, "workerd.capnp"),
        stateRoots: { configuration: binding, database: join(state, "db"), objects: join(state, "objects"),
          jobs: join(state, "jobs"), scheduler: join(state, "scheduler"), readiness: join(state, "ready") },
        socket: join(state, "native.sock"), applicationBindings: [], actors: [],
        requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
        queueConfiguration: { scope }, maintenanceConfiguration: { scope },
        allowedOrigins: [], secretBindings: [], listenAddress: "0.0.0.0:8443",
        tls: { certificateFile: await inert("cert.pem"), keyFile: await inert("tls.key") },
        migrationPlanFile: join(release, "migration-plan.json"), probePlanFile: join(binding, "probe"),
        readbackKeyFile: join(roleDirectory, "readback"),
      },
      target: {
        installationId, daemonId: "offline", docker: join(state, "docker"), dockerSha256: hash("docker"),
        socket: join(state, "docker.sock"), dockerConfig: join(state, "docker-config"),
        stateRoot: state, maintenanceDirectory: join(state, "maintenance"), resourceDirectory: join(state, "resources"),
        outputDirectory: join(state, "output"), cwd: state, environment: {}, hostWriters: [],
        containers: [{
          key: "application", name: "offline", roles: ["application"], ingress: true, network: "offline",
          imageId: bootstrapBody.imageId, user: "1000:1000", configurationDigest: hash("offline container"),
          argv: [join(release, "toolchain/node"), join(release, "full-launch.mjs"), join(binding, "web2-launch.json")],
          mounts: [
            { source: binding, target: binding, readOnly: true },
            { source: nativeRuntimeDirectory, target: nativeRuntimeDirectory, readOnly: false },
          ],
          ports: [{ ip: "127.0.0.1", host: 18443, container: 8443 }],
        }],
        allowedReadOnlyRoots: [release, binding], allowedWritableRoots: [state, nativeRuntimeDirectory],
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
  return { host, shipmentInputs, delivery };
}

type ProvisionResult = Awaited<ReturnType<typeof runWeb2HostProvision>>;
type Prepared = Extract<ProvisionResult, { signingRequests: unknown }>;
type Provisioned = Extract<ProvisionResult, { receipt: unknown }>;
type Issued = Awaited<ReturnType<typeof signWeb2HostProvisionAttempt>>;

type Delivery = Awaited<ReturnType<typeof syntheticRegistration>>;

async function deliverToStoppedHost(root: string, provisioned: Provisioned, delivery: Delivery) {
  const paths = provisioned.diagnostics.paths;
  const { cfg, bootstrapBody, bindingPolicy, policy } =
    await validateProductionWeb2BootstrapConfiguration(await readPrivateJSON(paths.backend));
  const runtime = bindingPolicy.nativeRuntimeDirectory;
  assert.deepEqual(bindingPolicy.target.containers[0]!.mounts.filter(m => m.target === runtime),
    [{ source: runtime, target: runtime, readOnly: false }]);
  const report = await invoke<Web2HostInspectionReport>(root, "inspect", paths.localInstallation);
  assert.equal(report.readOnly, true);
  assert.equal(report.chainReadEnabled, false);
  assert.equal(report.safeHead.status, "offline_not_checked");
  assert.equal(report.installation.installationId, cfg.installationId);
  assert.equal(report.installation.releaseArtifactDigest, bootstrapBody.artifactDigest);
  assert.equal(report.installation.communityId, null);
  assert.equal(report.ownerWindow.activationGrant.present, false);
  assert.equal(report.leases.controlLock.present, false);
  assert.equal(report.journals.wizardOriginal.present, false);
  const registration = delivery.record.body.registration.body;
  assert.equal(registration.scope.origin, report.installation.origin);
  const custody = { ...bindingPolicy.publisherCustody, installationId: cfg.installationId };
  assert.deepEqual(registration.custody, { ...custody, custodyBindingDigest: hashJson(custody) });
  assert.deepEqual(policyDocument(policy), delivery.policy);
  assert.equal(policy.controllerInitialWei, "0");
  assert.equal(policy.publisherInitialWei, "0");

  // The application was never started. Only the foreground agent and test
  // control lease ran. Their shutdown was checked before this attestation.
  const handbackFile = join(root, "handback.json");
  const handback = { schema: "pirate.managed-install-handback/1", installationId: cfg.installationId,
    serviceStopped: true, agentStopped: true, leaseReleased: true,
    evidenceDigest: hashJson({ inspection: report, provision: provisioned.receipt }) };
  const credentialFile = join(dirname(cfg.keyAuthenticationFile), "service-auth.bin");
  const { credential } = registration;
  const recipient: Recipient = { installationId: cfg.installationId, inputsTrust: cfg.managedInputsTrust,
    source: delivery.source, credentialFile, managedInputsFile: cfg.managedInputsFile, credential,
    stopped: true, handbackFile, handbackDigest: hashJson(handback) };
  const receiver = join(root, "receiver.json");
  const receive = (target = recipient) => invoke<Awaited<ReturnType<typeof deliver>>>(root, "delivery",
    "--action", "deliver", "--config", receiver, "--commitment", hashJson(target),
    "--packet", delivery.packetFile, "--seal-digest", delivery.sealDigest);
  // Pin even the incomplete handback correctly so the refusal depends on the stop evidence.
  const incomplete = { ...handback, agentStopped: false };
  const denied = { ...recipient, handbackDigest: hashJson(incomplete) };
  await put(receiver, denied);
  await put(handbackFile, incomplete);
  await assert.rejects(receive(denied), { code: 1, stdout: "", stderr: '{"error":"install_handback_changed"}\n' });
  const destinations = [credentialFile, cfg.managedInputsFile];
  for (const file of destinations) await assert.rejects(lstat(file), { code: "ENOENT" });
  await writeFile(handbackFile, JSON.stringify(handback));
  await writeFile(receiver, JSON.stringify(recipient));
  const receipt = await receive();
  assert.deepEqual(receipt, { commitment: delivery.commitment, sealDigest: delivery.sealDigest,
    handbackDigest: recipient.handbackDigest, recordDigest: hashJson(delivery.record), credentialDigest: hashJson(credential) });
  const retained = async () => Promise.all(destinations.map(async file => {
    const stat = await lstat(file);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(stat.nlink, 1);
    return { ino: stat.ino, sha256: await pin(file) };
  }));
  const first = await retained();
  assert.equal(first[0].sha256, await pin(delivery.source));
  assert.deepEqual(await readPrivateJSON(cfg.managedInputsFile), delivery.record);
  assert.deepEqual(await receive(), receipt);
  assert.deepEqual(await retained(), first);
  return { receipt, role: { ref: credential.keyReference, generation: credential.generation,
    path: credentialFile, bytes: (await lstat(delivery.source)).size } };
}

async function exerciseSocket(root: string, agent: Web2HostAgentConfig, file: string, backendPath: string,
  delivery: Delivery, phase: "before" | "after" | "awaiting") {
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
        const { scope, credential, custody } = delivery.record.body.registration.body;
        if (phase === "awaiting") {
          await assert.rejects(client.withSecret(credential.keyReference, 1, async () => true), /install_handover_required/);
        } else if (phase === "after") {
          const currentInstalled = () => readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(cfg.managedInputsFile);
          const { publisher } = await createWeb2ManagedServiceInputs({ record: await currentInstalled(),
            trust: cfg.managedInputsTrust, key: client, lease: control.lease, now: Date.now, currentInstalled,
            transport: async () => assert.fail("offline readback must not contact the managed service") });
          assert.deepEqual(await publisher.selected(), { address: custody.publisher, custodyBindingDigest: custody.custodyBindingDigest });
          const digest = await client.withSecret(credential.keyReference, credential.generation,
            async bytes => "0x" + hash(bytes));
          assert.equal(digest, credential.sha256);
        } else {
          const body = {
            schema: "pirate.linux-web2-host-admission/1",
            installationId: cfg.installationId, generation: 1,
            directoryInstallationId: scope.installationId, communityId: scope.communityId,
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
          await assert.rejects(sign(hash("unapproved target")), /web2_record_signing_denied/);
          assert.deepEqual(await signedFiles(), []);
          const signed = await sign(body.targetDigest) as SignedRecord<typeof body>;
          assert.deepEqual(verifyRecord(signed, cfg.trust), body);
          assert.deepEqual(await signedFiles(), ["web2-signed-" + canonicalDigest(signed) + ".json"]);
        }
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
  await assert.rejects(lstat(join(cfg.controlDirectory, "active-web2-service.json")), { code: "ENOENT" });
}

test("fresh host CLIs share issuer trust, provisioned records and a supervised signing socket", async t => {
  const root = await fixtureRoot();
  const docker = createServer(peer => peer.destroy());
  t.after(async () => {
    if (docker.listening) await new Promise<void>(resolve => docker.close(() => resolve()));
    await restoreWritable(root);
    await rm(root, { recursive: true, force: true });
  });

  assert.equal((await lstat(root)).mode & 0o777, 0o700);
  const issuerDir = join(root, "issuer");
  const issuerArgs = ["--issuer-dir", issuerDir];
  const initialized = await invoke<Web2HostIssuerPublic>(root, "issuer", "--action", "init", ...issuerArgs,
    "--key-id", "fresh-host", ...["release", "host", "k", "roles", "out"].flatMap(name =>
      ["--exclude-root", join(root, name)]));
  const issuer = await invoke<Web2HostIssuerPublic>(root, "issuer", "--action", "public", ...issuerArgs);
  assert.deepEqual(Object.keys(issuer).sort(), ["issuerDigest", "schema", "trust"]);
  assert.deepEqual(issuer, initialized);
  assert.equal(issuer.issuerDigest, canonicalPublicKeyIdentity(issuer.trust));

  const { host, shipmentInputs, delivery } = await syntheticHost(root, issuer, await provisionRuntime(t));
  // Provisioning reads only the ownership and mode of this stand-in for Docker.
  const dockerSocket = host.bindingPolicyBody.target.socket;
  await new Promise<void>((resolve, reject) => {
    docker.once("error", reject);
    docker.listen(dockerSocket, resolve);
  });
  await chmod(dockerSocket, 0o660);
  const { gid } = await lstat(dockerSocket);
  const hostFile = join(root, "host.json");
  const input = { path: hostFile, sha256: await put(hostFile, host) };
  await shipmentInputs.receive("import", input);
  const prepared = await invoke<Prepared>(root, "provision", "--action", "prepare", "--config", hostFile);
  assert.equal(prepared.issuerDigest, issuer.issuerDigest);
  assert.equal(prepared.dockerSocketGid, gid);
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
  const groupLines = async (file: string) =>
    (await readFile(file, "utf8")).split("\n").filter(line => /^(Supplementary)?Groups?=/.test(line));
  assert.deepEqual(await groupLines(service.emittedUnitPath), ["SupplementaryGroups=" + gid]);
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
  assert.deepEqual(await groupLines(unit.emittedUnitPath), [], "the key agent gets no Docker access");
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
  await shipmentInputs.receive("check", input);
  const { backend } = second.diagnostics.paths;
  const { cfg, bootstrapBody } = await validateProductionWeb2BootstrapConfiguration(await readPrivateJSON(backend));
  assert.deepEqual(bootstrapBody, host.bootstrapBody);
  assert.equal(cfg.managedInputsFile, host.managedInputsFile);
  assert.deepEqual(cfg.managedInputsTrust, host.managedInputsTrust);
  await exerciseSocket(root, config, agentFile, backend, delivery, "before");
  const { role, receipt } = await deliverToStoppedHost(root, second, delivery);
  config.keys.push(role);
  await writeFile(agentFile, JSON.stringify(config));
  const rechecked = await invoke<Web2HostAgentUnitProof>(root, "agent", "--action", "verify-unit", ...agentArgs);
  assert.equal(rechecked.unitSha256, checked.unitSha256);
  assert.equal(rechecked.enabled, true);
  assert.equal(rechecked.enablementScope, "staged");
  assert.equal(rechecked.systemdExecuted, false);
  await exerciseSocket(root, config, agentFile, backend, delivery, "after");
  // Opting in cannot authorize an old stopped-host delivery with no attended evidence.
  const guarded = { ...config, keys: [...config.keys.slice(0, -1), {
    ...role, attended: { managedInputsFile: cfg.managedInputsFile, inputsTrust: cfg.managedInputsTrust },
  }] };
  await writeFile(agentFile, JSON.stringify(guarded));
  await exerciseSocket(root, guarded, agentFile, backend, delivery, "awaiting");
  await writeFile(agentFile, JSON.stringify(config));
  t.diagnostic(JSON.stringify({ shipmentSha256: shipmentInputs.shipmentSha256, daemonChecked: false,
    bootstrapRecordDigest: second.receipt.bootstrapRecordDigest, sealDigest: receipt.sealDigest,
    recordDigest: receipt.recordDigest, syntheticRegistration: true, systemdExecuted: rechecked.systemdExecuted, serviceStarted: false }));
});
