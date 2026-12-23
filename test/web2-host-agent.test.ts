/** Offline tests and failure cases for Linux Web2 host managed key agent
 * (deploy/linux/web2-host-agent.ts and deploy/linux/web2-host-agent-cli.ts).
 *
 * Failure analysis (verified fail-closed below):
 * 1. Config/trust mismatch: issuerDigest !== canonicalPublicKeyIdentity(trust),
 *    signingKeyFile does not derive trust.spki, non-0600 or non-48-byte PKCS8,
 *    or non-32-byte keyAuthenticationFile -> refused before opening lease/socket.
 * 2. Bootstrap/policy mismatch: invalid signatures, unpinned successor,
 *    installationId or artifact/source digest mismatch -> refused.
 * 3. Key custody / alias violation: served key path or (dev,ino) aliases
 *    signingKeyFile, keyAuthenticationFile, config/policy files, another key,
 *    or overlaps captured roots -> web2_agent_key_alias_refused / overlap error.
 * 4. Control/socket isolation: controlDirectory overlaps binding/agent/signing
 *    or captured roots; pre-existing socket at cfg.socket refuses without
 *    unlinking stale sockets (web2_agent_socket_exists).
 * 5. Signing admissions: only exact generation-specific Web2 purposes derived from
 *    verified bootstrap+policy; permittedProfileDigests is empty (arbitrary
 *    profile signing denied by managed-key-channel).
 * 6. Systemd unit: rejects root user, user/linger paths, arbitrary non-
 *    /etc/systemd/system roots, unsafe argv, extra injected lines, writable
 *    dirs/files, or broken enablement symlink; proves staged vs live without
 *    executing systemd.
 * 7. CLI: rejects duplicate or incompatible flags and redacts top-level errors.
 * 8. Killed agent: SIGKILL or a power loss leaves its lock and socket, and every
 *    later start refuses. A start may clear both only when the owner is proven
 *    dead; a running or stopped agent, a lock of another kind and anything else
 *    at the socket path stay as they were.
 * 9. Hangup: a closed terminal ends the agent without cleanup.
 * 10. Slow disk: checking the release outlasts the start limit of systemd, or a
 *    stop during the check is ignored until the process is killed.
 * 11. Stop during a signing: the lock is released while the request still runs,
 *    the stop outlasts systemd's limit, or something is signed after it.
 * 12. The process ends after a signed record got its name and before its
 *    temporary name is gone: that record can never be read or signed again.
 * 13. A start fails while a request never ends: the process stays and keeps the
 *    lock, because that failure is wrapped in the one of the start.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { access, chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { canonical } from "../packages/community/common.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  signRecord,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../deploy/linux/managed-key-channel.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { applyWeb2LiveToGraph } from "../deploy/linux/web2-live-release.ts";
import { deriveMaintenanceTransition } from "../deploy/linux/web2-maintenance-transition.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import {
  emitWeb2HostAgentUnit,
  renderWeb2HostAgentSystemdUnit,
  resolveWeb2HostAgentConfig,
  startWeb2HostAgent,
  validateWeb2HostAgentSystemdUnit,
  verifyWeb2HostAgentUnitEnabled,
  type Web2HostAgentConfig,
} from "../deploy/linux/web2-host-agent.ts";
import {
  parseWeb2HostAgentArgs,
  redactAgentCliError,
  runWeb2HostAgentCli,
} from "../deploy/linux/web2-host-agent-cli.ts";

// Root-only Linux CI shards (harness/ci/run-root-tests.mjs with isolation:"process")
// execute each test file as uid=0. Drop privileges permanently to a real non-root
// fixture identity before any fixtures run so production's non-root
// systemd guard stays unweakened and every test runs genuinely as non-root.
let fixtureTempParent: string | undefined;
if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
  assert(
    typeof process.setgroups === "function" &&
      typeof process.setgid === "function" &&
      typeof process.setuid === "function",
    "expected POSIX privilege drop primitives in root test worker",
  );
  // Match the fresh-host CLI fixture. The child needs to read this private
  // checkout after the drop, so prefer the non-root caller or checkout owner.
  const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
  const checkout = await lstat(dirname(import.meta.dirname));
  const account = [caller, checkout].find(({ uid, gid }) =>
    Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0
  ) ?? { uid: 65534, gid: 65534 };
  process.setgroups([]);
  process.setgid(account.gid);
  process.setuid(account.uid);
  assert.equal(process.getegid?.(), account.gid);
  assert.equal(process.geteuid?.(), account.uid);
  assert.notEqual(process.getuid(), 0, "expected non-root uid after privilege drop");
  assert.notEqual(process.geteuid?.(), 0, "expected non-root euid after privilege drop");
  const droppedUser = userInfo().username;
  assert(
    droppedUser !== "root" && /^[a-z_][a-z0-9_-]{0,31}$/.test(droppedUser),
    "expected valid non-root userInfo after privilege drop",
  );
  const hostedRootShard =
    Boolean(process.env.TEST_SHARD) &&
    typeof process.env.PIRATE_TEST_RUN_PARENT === "string" &&
    /^\/run\/pirate-root-tests\.[^/\s]+(?:\/|$)/.test(process.env.PIRATE_TEST_RUN_PARENT);
  if (hostedRootShard) {
    for (const candidate of [tmpdir(), dirname(tmpdir())]) {
      try {
        await access(candidate, constants.R_OK | constants.W_OK | constants.X_OK);
        fixtureTempParent = candidate;
        break;
      } catch {
        // Root-private CI TMPDIR is 0700; fall back to its traversable parent
      }
    }
    assert(fixtureTempParent, "expected traversable temp parent in hosted root shard");
  }
}

const SHA = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function makeEd25519Key(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64"),
  };
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return { trust, pkcs8, issuerDigest: canonicalPublicKeyIdentity(trust) };
}

async function createImmutableReleaseTree(releaseRoot: string): Promise<Web2BootstrapRelease> {
  const relFiles: Record<string, string> = {
    "toolchain/node": "#!/bin/sh\nexit 0\n",
    "toolchain/node_modules/tsx/package.json": JSON.stringify({ name: "tsx", version: "4.20.6" }),
    "toolchain/node_modules/tsx/dist/loader.mjs": "export {};\n",
    "wizard/index.html": "<!doctype html><title>Wizard</title>\n",
    "application.mjs": "export {};\n",
    "queue.mjs": "export {};\n",
    "maintenance.mjs": "export {};\n",
    "database.worker.js": "export {};\n",
    "bucket.worker.js": "export {};\n",
    "object-entry.worker.js": "export {};\n",
    "shared.worker.js": "export {};\n",
    "zod.worker.js": "export {};\n",
    "assets.worker.mjs": "export {};\n",
    "asset-index.json": "{}\n",
    "egress-policy.worker.mjs": "export {};\n",
    "deny.worker.mjs": "export {};\n",
    "full-gateway.worker.mjs": "export {};\n",
    "full-startup.worker.mjs": "export {};\n",
    "selected-handler-observer.worker.mjs": "export {};\n",
    "maintenance.bootstrap.mjs": "export {};\n",
    "cold-reconcile.worker.mjs": "export {};\n",
    workerd: "stub-workerd\n",
    "workerd.capnp": "# stub\n",
    "full-launch.mjs": "export {};\n",
    "migration-plan.json": "[]\n",
    "source/package.json": JSON.stringify({ name: "pirate-operators", type: "module" }),
    "source/backend.ts": 'export { createWeb2BootstrapInputs } from "./deploy/linux/web2-production-bootstrap.ts";\n',
    "source/services/community-application.ts": "export {};\n",
    "source/services/linux-community.ts": "export {};\n",
    "source/deploy/linux/local-install-main.ts": "export {};\n",
    "source/deploy/linux/local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-local-installation.ts": "export {};\n",
    "source/deploy/linux/web2-launch.ts": "export {};\n",
    "source/deploy/linux/web2-service.ts": "export {};\n",
    "source/deploy/linux/web2-host-agent-cli.ts": "export {};\n",
    "source/deploy/linux/web2-runtime-binding.ts": "export {};\n",
    "source/packages/community/web2-native-business-binding.ts": "export {};\n",
  };
  const files: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  const dirs = new Set<string>([releaseRoot]);
  await mkdir(releaseRoot, { recursive: true, mode: 0o755 });
  for (const [rel, content] of Object.entries(relFiles)) {
    const full = join(releaseRoot, rel);
    let cur = dirname(full);
    while (cur.startsWith(releaseRoot)) {
      dirs.add(cur);
      if (cur === releaseRoot) break;
      cur = dirname(cur);
    }
    await mkdir(dirname(full), { recursive: true, mode: 0o755 });
    await writeFile(full, content, { mode: 0o444 });
    const digest = SHA(content);
    files[rel] = digest;
    if (rel.startsWith("source/")) sourceHashes[rel.slice(7)] = digest;
  }
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    await chmod(dir, 0o555);
  }
  return {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: files["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files,
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(files),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: "sha256:" + "c".repeat(64),
  };
}

async function thawTree(root: string): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  const walk = async (dir: string) => {
    await chmod(dir, 0o755).catch(() => {});
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else await chmod(full, 0o644).catch(() => {});
    }
  };
  await walk(root);
}

async function createAgentFixture(t: test.TestContext) {
  const root = await mkdtemp(join(fixtureTempParent ?? tmpdir(), "a-"));
  await chmod(root, 0o700);
  const releaseRoot = join(root, "r");
  t.after(async () => {
    await thawTree(releaseRoot).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const issuer = makeEd25519Key("agent-issuer-1");
  const bootstrapBody = await createImmutableReleaseTree(releaseRoot);

  const agentDir = join(root, "k");
  const agentControlDir = join(root, "ac");
  const signingDir = join(root, "s");
  const secretsDir = join(root, "sec");
  const hostDir = join(root, "h");
  const bindingDir = join(hostDir, "bind");
  const nativeDir = join(hostDir, "nat");
  const stateRootsDir = join(hostDir, "sr");
  const tlsDir = join(hostDir, "tls");
  const ingressDataDir = join(hostDir, "ing");
  for (const d of [
    agentDir,
    agentControlDir,
    signingDir,
    secretsDir,
    hostDir,
    bindingDir,
    nativeDir,
    stateRootsDir,
    tlsDir,
    ingressDataDir,
  ]) {
    await mkdir(d, { mode: 0o700 });
  }

  const signingKeyFile = join(secretsDir, "issuer.pkcs8.der");
  const authKeyFile = join(secretsDir, "auth.bin");
  const mediaKeyFile = join(secretsDir, "media.bin");
  const speechKeyFile = join(secretsDir, "speech.bin");
  const mediaKeyBytes = randomBytes(32);
  const speechKeyBytes = randomBytes(32);
  const authKeyBytes = randomBytes(32);
  await writeFile(signingKeyFile, issuer.pkcs8, { mode: 0o600 });
  await writeFile(authKeyFile, authKeyBytes, { mode: 0o600 });
  await writeFile(mediaKeyFile, mediaKeyBytes, { mode: 0o600 });
  await writeFile(speechKeyFile, speechKeyBytes, { mode: 0o600 });

  const caFile = join(tlsDir, "ca.pem");
  const execFile = join(tlsDir, "caddy");
  await writeFile(caFile, "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(execFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const installationId = "inst-agent-01";
  const nowMs = Date.now() - 1_000;
  const policyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: bootstrapBody.artifactDigest,
    bootstrapSourceDigest: bootstrapBody.sourceDigest,
    installationId,
    generation: 1,
    issuedAt: nowMs,
    expiresAt: nowMs + 10 * 365 * 86_400 * 1_000,
    origin: "https://community.example",
    hostFingerprint: "host-fp-agent-01",
    graph: {
      installationId,
      durableScope: "d".repeat(64),
      releaseRoot,
      requiredRoles: ["application", "queue", "maintenance"],
      actors: [],
      applicationBindings: [],
      secretBindings: [],
      maintenanceConfiguration: {
        version: 1,
        scope: "d".repeat(64),
        name: "maintenance",
        intervalSeconds: 300,
        retryDelaySeconds: 30,
        leaseMs: 120_000,
      },
      stateRoots: {
        configuration: bindingDir,
        database: join(stateRootsDir, "db"),
        objects: join(stateRootsDir, "obj"),
        jobs: join(stateRootsDir, "jobs"),
        scheduler: join(stateRootsDir, "sched"),
        readiness: join(stateRootsDir, "ready"),
      },
    } as unknown as Web2RuntimeBindingPolicy["graph"],
    target: { kind: "local-linux", installationId } as unknown as Web2RuntimeBindingPolicy["target"],
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin: "https://community.example",
      upstream: "https://127.0.0.1:18443",
      upstreamServerName: "community.example",
      upstreamCaFile: caFile,
      upstreamCaSha256: SHA(await readFile(caFile)),
      executable: execFile,
      executableSha256: SHA(await readFile(execFile)),
      configurationFile: join(hostDir, "ingress.caddy"),
      dataDirectory: ingressDataDir,
      httpPort: 8080,
      httpsPort: 8443,
      tls: { kind: "local-fixture-ca" },
    },
    currentAdmissionFile: join(bindingDir, "current-admission.json"),
    bindingDirectory: bindingDir,
    nativeRuntimeDirectory: nativeDir,
  };

  const bootstrapFile = join(hostDir, "signed-bootstrap.json");
  const bindingPolicyFile = join(hostDir, "signed-binding-policy.json");
  const signedBootstrap: SignedRecord<Web2BootstrapRelease> = signRecord(bootstrapBody, issuer.trust, issuer.pkcs8);
  const signedPolicy: SignedRecord<Web2RuntimeBindingPolicy> = signRecord(policyBody, issuer.trust, issuer.pkcs8);
  await writeFile(bootstrapFile, canonical(signedBootstrap) + "\n", { mode: 0o600 });
  await writeFile(bindingPolicyFile, canonical(signedPolicy) + "\n", { mode: 0o600 });

  const systemdRoot = join(root, "sys", "etc", "systemd", "system");
  const config: Web2HostAgentConfig = {
    schema: "pirate.linux-web2-host-agent/1",
    installationId,
    trust: issuer.trust,
    issuerDigest: issuer.issuerDigest,
    controlDirectory: agentControlDir,
    agentDirectory: agentDir,
    socket: join(agentDir, "a"),
    web2SigningDirectory: signingDir,
    keyAuthenticationFile: authKeyFile,
    signingKeyFile,
    bootstrapFile,
    bindingPolicyFile,
    registrationAuthority: {
      registrar: "0x1111111111111111111111111111111111111111",
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "300",
    },
    keys: [
      { ref: "media-vault-key", generation: 1, path: mediaKeyFile, bytes: 32 },
      { ref: "speech-vault-key", generation: 1, path: speechKeyFile, bytes: 32 },
    ],
    systemd: {
      unitName: "pirate-managed-key-agent.service",
      systemDirectory: systemdRoot,
      serviceUser: userInfo().username,
    },
  };

  const configFile = join(secretsDir, "agent-config.json");
  const writeCfg = async (cfg: Web2HostAgentConfig = config) => {
    await writeFile(configFile, canonical(cfg) + "\n", { mode: 0o600 });
    return configFile;
  };
  await writeCfg(config);

  return {
    root,
    agentDir,
    agentControlDir,
    secretsDir,
    systemdRoot,
    issuer,
    bootstrapBody,
    policyBody,
    authKeyBytes,
    mediaKeyBytes,
    mediaKeyFile,
    signingKeyFile,
    authKeyFile,
    config,
    configFile,
    writeCfg,
  };
}

test("the host agent refuses signed redirect directories inside its channel or key custody", async (t) => {
  const f = await createAgentFixture(t);
  const ingress = f.policyBody.ingress;
  ingress.tls = { kind: "public-acme", directory: "https://acme.example/directory" };
  ingress.httpsPort = 443;
  ingress.httpPort = 80;
  for (const parent of [f.agentDir, f.agentControlDir, f.secretsDir, f.config.web2SigningDirectory]) {
    ingress.hnsRedirect = await sharedLeaf(parent);
    const record = signRecord(f.policyBody, f.issuer.trust, f.issuer.pkcs8);
    await writeFile(f.config.bindingPolicyFile, canonical(record) + "\n");
    await assert.rejects(resolveWeb2HostAgentConfig(f.configFile), /web2_agent_directory_overlap_refused/);
  }
});

test("real managed key channel serve + authenticated secret read + profile signing denied + clean stop", async (t) => {
  const f = await createAgentFixture(t);
  let readySignaled = false;
  const running = await startWeb2HostAgent(f.configFile, {
    notifyReady: async () => {
      readySignaled = true;
    },
  });
  t.after(() => running.close().catch(() => {}));
  assert.equal(readySignaled, true);

  // Verify real managed-key-channel client exchange works
  const client = await createManagedKeyClient({
    socket: f.config.socket,
    installationId: f.config.installationId,
    authenticationKey: f.authKeyBytes,
    lease: running.lease,
    web2SigningDirectory: f.config.web2SigningDirectory,
  });
  t.after(() => client.dispose());

  let observed: Buffer | undefined;
  await client.withKey("media-vault-key", 1, async (secret) => {
    observed = Buffer.from(secret);
  });
  assert(observed && observed.equals(f.mediaKeyBytes));

  const release = {
    ...f.bootstrapBody,
    schema: "pirate.complete-linux-web2-release/1",
    requiredRoles: f.policyBody.graph.requiredRoles,
    graph: f.policyBody.graph,
  };
  const signedRelease = await client.signWeb2Record({ purpose: "full-release", generation: 1, body: release });
  assert.deepEqual(verifyRecord(signedRelease as SignedRecord<typeof release>, f.issuer.trust), release);

  const signedFiles = async () =>
    (await readdir(f.config.web2SigningDirectory)).filter(file => file.startsWith("web2-signed-")).sort();
  async function refuseRelease(channel: typeof client, generation: number, graph: object) {
    const before = await signedFiles();
    await assert.rejects(() => channel.signWeb2Record({
      purpose: "full-release", generation, body: { ...release, graph },
    }));
    assert.deepEqual(await signedFiles(), before);
  }
  await refuseRelease(client, 1, {
    ...release.graph,
    applicationBindings: [...release.graph.applicationBindings, { name: "LIVE_HOST_WALLET", text: "0x" + "34".repeat(20) }],
  });
  const transition = deriveMaintenanceTransition(f.policyBody, 60);
  await refuseRelease(client, 1, { ...release.graph, maintenancePredecessorConfiguration: transition.prior });

  // Real positive signWeb2Record for host-admission matching derived targetDigest
  const expectedTargetDigest = web2TargetDigest(
    f.policyBody.target,
    publicIngressFrom(f.policyBody.ingress),
    f.policyBody.nativeRuntimeDirectory,
  );
  const draft = {
    origin: f.policyBody.origin,
    enrollment: {
      installationId: "0x" + "1".repeat(64),
      communityId: "0x" + "2".repeat(64),
    },
  };
  const hostAdmissionBody = {
    schema: "pirate.linux-web2-host-admission/1",
    installationId: f.config.installationId,
    directoryInstallationId: "0x" + "1".repeat(64),
    communityId: "0x" + "2".repeat(64),
    generation: 1,
    issuedAt: f.policyBody.issuedAt,
    expiresAt: f.policyBody.expiresAt,
    hostFingerprint: f.policyBody.hostFingerprint,
    releaseArtifactDigest: f.bootstrapBody.artifactDigest,
    targetDigest: expectedTargetDigest,
    draftDigest: canonicalDigest(draft),
    revokedPlanIds: [],
  };
  const signedAdmission = (await client.signWeb2Record({
    purpose: "host-admission",
    generation: 1,
    body: hostAdmissionBody,
  })) as SignedRecord<typeof hostAdmissionBody>;
  assert.deepEqual(verifyRecord(signedAdmission, f.issuer.trust), hostAdmissionBody);

  // Mismatched targetDigest is refused by managed-key-channel
  await assert.rejects(() =>
    client.signWeb2Record({
      purpose: "host-admission",
      generation: 1,
      body: { ...hostAdmissionBody, targetDigest: "f".repeat(64) },
    }),
  );

  // Arbitrary profile signing is unconditionally denied (permittedProfileDigests is empty)
  await assert.rejects(
    () => client.signProfile({ installationId: f.config.installationId, generation: 1, profile: { x: 1 } }, 1),
  );

  // Clean shutdown closes server and releases dedicated agent control lease
  await running.close();
  await assert.rejects(() => lstat(join(f.agentControlDir, "active-web2-service.json")), /ENOENT/);

  // An installed agent must not silently follow a changed policy. Only
  // the separately pinned successor can use the staged upgrade admission.
  const previousUnit = await emitWeb2HostAgentUnit(f.configFile);
  const firstUnitText = await readFile(previousUnit.emittedUnitPath, "utf8");
  await writeFile(previousUnit.emittedUnitPath, "[Unit]\n");
  await assert.rejects(() => emitWeb2HostAgentUnit(f.configFile), /web2_agent_existing_material_mismatch/);
  await writeFile(previousUnit.emittedUnitPath, firstUnitText);
  const live = {
    schema: "pirate.web2-live-policy/1", enabled: true,
    hostWallet: "0x" + "12".repeat(20),
    swarmNodeUrl: "https://node.example.test/api",
    swarmGatewayUrl: "https://gateway.example.test/content",
    postageBatchId: "22".repeat(32),
    feedKeyFile: join(f.policyBody.bindingDirectory, "unused-feed.key"),
  } as const;
  const successor = {
    ...f.policyBody, live,
    generation: 2,
    target: { ...f.policyBody.target, maintenanceTransition: transition, livePolicyDigest: canonicalDigest(live) },
    graph: {
      ...f.policyBody.graph, maintenanceConfiguration: transition.successor,
      allowedOrigins: [new URL(live.swarmNodeUrl).origin],
    },
  };
  const successorTargetDigest = web2TargetDigest(
    successor.target, publicIngressFrom(successor.ingress), successor.nativeRuntimeDirectory,
  );
  const signed = signRecord(successor, f.issuer.trust, f.issuer.pkcs8);
  await writeFile(f.config.bindingPolicyFile, canonical(signed) + "\n", { mode: 0o600 });
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_policy_binding_mismatch/);
  const original = {
    schema: "pirate.linux-web2-install-plan/1", generation: 1,
    installationId: f.config.installationId, planId: "plan",
    durableScope: successor.graph.durableScope, hostFingerprint: successor.hostFingerprint,
    draft, registrationAuthority: f.config.registrationAuthority,
  };
  await writeFile(join(successor.bindingDirectory, "web2-original.json"),
    canonical(signRecord(original, f.issuer.trust, f.issuer.pkcs8)), { mode: 0o600 });
  await writeFile(successor.currentAdmissionFile, canonical(signedAdmission), { mode: 0o600 });
  const pins = {
    originalPlanDigest: canonicalDigest(original),
    priorPolicyDigest: canonicalDigest(signRecord(f.policyBody, f.issuer.trust, f.issuer.pkcs8)),
    successorPolicyDigest: canonicalDigest(signed),
    successorBootstrapDigest: canonicalDigest(JSON.parse(await readFile(f.config.bootstrapFile, "utf8"))),
    controllerApprovalDigest: canonicalDigest({ approval: "fixture" }),
  };
  const updated = { ...f.config, upgrade: pins };
  // A separately signed policy cannot opt in with the old, clock-only target.
  const uncommitted = signRecord({
    ...successor, target: { ...f.policyBody.target, maintenanceTransition: transition },
  }, f.issuer.trust, f.issuer.pkcs8);
  await writeFile(f.config.bindingPolicyFile, canonical(uncommitted) + "\n", { mode: 0o600 });
  await f.writeCfg({ ...updated, upgrade: { ...pins, successorPolicyDigest: canonicalDigest(uncommitted) } });
  const uncommittedRefused = () =>
    assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_live_selection_uncommitted/);
  await uncommittedRefused();

  // A legacy installation can carry the same Live policy forward only if it
  // was already present in the signed release for its admitted generation.
  const launchFile = join(successor.bindingDirectory, "web2-launch.json");
  const legacyGraph = {
    ...f.policyBody.graph, directoryRuntimeBinding: "{}",
    allowedOrigins: successor.graph.allowedOrigins,
  };
  const recordLaunch = async (graph: typeof legacyGraph) => {
    const launch = {
      schema: "pirate.linux-web2-launch/1", minimumGeneration: 1,
      currentAdmissionFile: successor.currentAdmissionFile,
      release: signRecord({ ...release, graph }, f.issuer.trust, f.issuer.pkcs8),
    };
    await writeFile(launchFile, canonical(launch) + "\n", { mode: 0o600 });
  };
  await recordLaunch(legacyGraph);
  await uncommittedRefused();
  await recordLaunch(applyWeb2LiveToGraph(legacyGraph, { ...live, postageBatchId: "33".repeat(32) }).graph);
  await uncommittedRefused();
  await recordLaunch(applyWeb2LiveToGraph(legacyGraph, live).graph);
  await resolveWeb2HostAgentConfig(f.configFile);
  await unlink(launchFile);
  await writeFile(f.config.bindingPolicyFile, canonical(signed) + "\n", { mode: 0o600 });
  await f.writeCfg({ ...updated, upgrade: { ...pins, successorPolicyDigest: canonicalDigest(f.policyBody) } });
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_policy_binding_mismatch/);
  const wrong = { ...updated, registrationAuthority: { ...updated.registrationAuthority, registrarRevision: "2" } };
  await f.writeCfg(wrong);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_upgrade_lineage_mismatch/);
  await f.writeCfg(updated);
  const resolved = await resolveWeb2HostAgentConfig(f.configFile);
  assert(resolved.admissions.some(a => a.generation === 1 && a.purpose === "publishing-activation"));
  const plan = resolved.admissions.find(a => a.purpose === "install-plan");
  assert(plan?.purpose === "install-plan" && plan.registeredPlan);
  assert.equal(plan.registeredPlan.currentAdmissionFile, join(successor.bindingDirectory, "web2-upgrade-admission.json"));
  assert.equal(plan.registeredPlan.boundRuntimeFile, join(successor.bindingDirectory, "web2-upgrade-bound-runtime.json"));
  const successorUnit = await emitWeb2HostAgentUnit(f.configFile);
  assert.notEqual(successorUnit.emittedUnitPath, previousUnit.emittedUnitPath);
  assert.equal(successorUnit.unitName, previousUnit.unitName);
  assert.equal((await emitWeb2HostAgentUnit(f.configFile)).emittedStatus, "reused");
  // What an attempt with another release, or one cut while writing, left behind.
  const unitText = await readFile(successorUnit.emittedUnitPath, "utf8");
  for (const left of [unitText.replace(/^ExecStart=.*$/m, "ExecStart=/another/release"), "", unitText.slice(0, 40)]) {
    await writeFile(successorUnit.emittedUnitPath, left);
    assert.equal((await emitWeb2HostAgentUnit(f.configFile)).emittedStatus, "created");
    assert.equal(await readFile(successorUnit.emittedUnitPath, "utf8"), unitText);
    assert.equal((await lstat(successorUnit.emittedUnitPath)).mode & 0o777, 0o600);
  }
  const upgraded = await startWeb2HostAgent(f.configFile);
  t.after(() => upgraded.close().catch(() => {}));
  const next = await createManagedKeyClient({
    socket: f.config.socket,
    installationId: f.config.installationId,
    authenticationKey: f.authKeyBytes,
    lease: upgraded.lease,
    web2SigningDirectory: f.config.web2SigningDirectory,
  });
  t.after(() => next.dispose());
  const body = { ...hostAdmissionBody, generation: 2, targetDigest: successorTargetDigest };
  const journalPath = join(successor.bindingDirectory, "web2-upgrade-journal.json");
  const restorePath = join(successor.bindingDirectory, "web2-restore-journal.json");
  const journal = {
    schema: "pirate.web2-state-preserving-upgrade-journal/1",
    phase: "prepared", installationId: f.config.installationId,
    durableScope: successor.graph.durableScope, previousGeneration: 1,
    targetGeneration: 2, targetDigest: successorTargetDigest, ...pins,
  };
  const denied = () => assert.rejects(() => next.signWeb2Record({ purpose: "host-admission", generation: 2, body }));
  await denied();
  for (const change of [
    { phase: "rolling_back" }, { phase: "staged" }, { phase: "completed" },
    { previousGeneration: 2 }, { targetGeneration: 3 }, { targetDigest: "x" },
    { installationId: "another" }, { durableScope: "another" },
    ...Object.keys(pins).map(k => ({ [k]: canonicalDigest({ other: k }) })),
  ]) {
    await writeFile(journalPath, canonical({ ...journal, ...change }), { mode: 0o600 });
    await denied();
  }
  await writeFile(journalPath, canonical(journal));
  await writeFile(restorePath, "{}", { mode: 0o600 });
  await denied();
  await unlink(restorePath);
  const base = { ...successor.graph, directoryRuntimeBinding: "{}", maintenancePredecessorConfiguration: transition.prior };
  const nextRelease = { ...release, graph: applyWeb2LiveToGraph(base, live).graph };
  await refuseRelease(next, 2, base);
  await refuseRelease(next, 2, { ...nextRelease.graph, secretBindings: [] });
  await refuseRelease(next, 2, { ...nextRelease.graph, allowedOrigins: [...base.allowedOrigins, "https://extra.example.test"] });
  await refuseRelease(next, 2, applyWeb2LiveToGraph(base, { ...live, postageBatchId: "33".repeat(32) }).graph);
  const signedNext = await next.signWeb2Record({ purpose: "full-release", generation: 2, body: nextRelease });
  assert.deepEqual(verifyRecord(signedNext as SignedRecord<typeof nextRelease>, f.issuer.trust), nextRelease);
  await refuseRelease(next, 2, { ...nextRelease.graph, maintenanceConfiguration: transition.prior });
  await refuseRelease(next, 2, successor.graph);

  for (const invalid of [
    { ...body, directoryInstallationId: "0x" + "f".repeat(64) },
    { ...body, communityId: "0x" + "f".repeat(64) },
    { ...body, draftDigest: "b".repeat(64) },
    { ...body, expiresAt: body.expiresAt + 1 },
    { ...body, issuedAt: body.issuedAt - 1 },
    { ...body, issuedAt: Date.now() + 60_000 },
    { ...body, revokedPlanIds: ["other"] },
  ]) {
    await assert.rejects(() => next.signWeb2Record({ purpose: "host-admission", generation: 2, body: invalid }));
  }
  const receipt = await next.signWeb2Record({ purpose: "host-admission", generation: 2, body });
  assert.deepEqual(verifyRecord(receipt as SignedRecord<typeof body>, f.issuer.trust), body);
  await assert.rejects(() => next.signWeb2Record({ purpose: "host-admission", generation: 1, body: hostAdmissionBody }));
  const stored = await readFile(f.config.bootstrapFile);
  const replaced = signRecord({ ...f.bootstrapBody, imageId: "sha256:" + "e".repeat(64) }, f.issuer.trust, f.issuer.pkcs8);
  await writeFile(f.config.bootstrapFile, canonical(replaced));
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_policy_binding_mismatch/);
  await assert.rejects(() => next.signWeb2Record({ purpose: "host-admission", generation: 2, body }));
  await writeFile(f.config.bootstrapFile, stored);
  await writeFile(successor.currentAdmissionFile, canonical(receipt));
  await assert.rejects(() => next.signWeb2Record({ purpose: "host-admission", generation: 2, body }));
  await upgraded.close();
  const steady = await resolveWeb2HostAgentConfig(f.configFile);
  assert.deepEqual(steady.admissions.map(a => a.purpose), ["publishing-activation"]);
});

test("custody and isolation failures: key aliases, stale socket, wrong issuer, and root overlap fail closed", async (t) => {
  const f = await createAgentFixture(t);

  // 1a. Hardlink to signingKeyFile (nlink=2) fails privateFile custody check; clean up in finally
  const hardlinkAlias = join(f.secretsDir, "alias-sign.bin");
  await link(f.signingKeyFile, hardlinkAlias);
  try {
    const hardlinkCfg = structuredClone(f.config);
    hardlinkCfg.keys.push({ ref: "leaked-hardlink", generation: 1, path: hardlinkAlias, bytes: 48 });
    await f.writeCfg(hardlinkCfg);
    await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /backend_private_file_required/);
  } finally {
    await unlink(hardlinkAlias).catch(() => {});
  }

  // 1b. Direct signingKeyFile path as a served key is refused as an alias
  const directAliasCfg = structuredClone(f.config);
  directAliasCfg.keys.push({ ref: "leaked-signing-key", generation: 1, path: f.signingKeyFile, bytes: 48 });
  await f.writeCfg(directAliasCfg);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_key_alias_refused/);

  // 2. Refuse served key aliasing keyAuthenticationFile
  const authAliasCfg = structuredClone(f.config);
  authAliasCfg.keys.push({ ref: "leaked-auth", generation: 1, path: f.authKeyFile, bytes: 32 });
  await f.writeCfg(authAliasCfg);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_key_alias_refused/);

  // 3. Refuse wrong issuerDigest
  const badIssuerCfg = structuredClone(f.config);
  badIssuerCfg.issuerDigest = "0".repeat(64);
  await f.writeCfg(badIssuerCfg);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_issuer_digest_mismatch/);

  // 4. Refuse controlDirectory or web2SigningDirectory overlapping agent/captured roots
  const overlapCtrl = structuredClone(f.config);
  overlapCtrl.controlDirectory = join(f.agentDir, "nested-ctrl");
  await mkdir(overlapCtrl.controlDirectory, { mode: 0o700 });
  await f.writeCfg(overlapCtrl);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_directory_overlap_refused/);

  const overlapSign = structuredClone(f.config);
  overlapSign.web2SigningDirectory = join(f.policyBody.bindingDirectory, "nested-sign");
  await mkdir(overlapSign.web2SigningDirectory, { mode: 0o700 });
  await f.writeCfg(overlapSign);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_directory_overlap_refused/);

  // 4b. Refuse invalid registrationAuthority and inactive policy window
  const badAuth = structuredClone(f.config);
  badAuth.registrationAuthority.registrarRevision = "0";
  await f.writeCfg(badAuth);
  await assert.rejects(() => resolveWeb2HostAgentConfig(f.configFile), /web2_agent_registration_authority_invalid/);

  await f.writeCfg(f.config);
  await assert.rejects(
    () => resolveWeb2HostAgentConfig(f.configFile, { now: () => f.policyBody.expiresAt + 1_000 }),
    /web2_agent_policy_window_inactive/,
  );

  // 4c. Failed notifyReady cleans up agent and releases dedicated control lease
  await assert.rejects(
    () =>
      startWeb2HostAgent(f.configFile, {
        notifyReady: async () => {
          throw new Error("notify_failed");
        },
      }),
    /notify_failed/,
  );
  await assert.rejects(() => lstat(join(f.agentControlDir, "active-web2-service.json")), /ENOENT/);

  // 5. Refuse pre-existing stale socket without unlinking it
  await f.writeCfg(f.config);
  await writeFile(f.config.socket, "stale\n", { mode: 0o600 });
  await assert.rejects(() => startWeb2HostAgent(f.configFile), /web2_agent_socket_exists/);
  assert.equal(await readFile(f.config.socket, "utf8"), "stale\n");
  await rm(f.config.socket);
});

test("systemd unit emit-unit, staged enablement verify-unit, Type=notify, mismatch refusal, and CLI guards", async (t) => {
  const f = await createAgentFixture(t);

  // Emit private unit via CLI
  const emitOut: string[] = [];
  const emitRes = await runWeb2HostAgentCli(["--action", "emit-unit", "--config", f.configFile], {
    stdout: (line) => emitOut.push(line),
  });
  assert.equal(emitRes.ok, true);
  const emitted = JSON.parse(emitOut.join(""));
  assert.equal(emitted.notifyType, "notify");
  const unitText = await readFile(emitted.emittedUnitPath, "utf8");
  assert(unitText.includes("Type=notify"));
  assert(unitText.includes("NotifyAccess=all"));
  assert(unitText.includes("StandardOutput=null"));
  assert(unitText.includes("WantedBy=multi-user.target"));
  assert(unitText.includes("web2-host-agent-cli.ts --action serve --config "));

  // Before admin installs unit, verify-unit reports enabled=false (staged)
  const preVerify = await verifyWeb2HostAgentUnitEnabled(f.configFile);
  assert.equal(preVerify.enabled, false);
  assert.equal(preVerify.enablementScope, "staged");
  assert.equal(preVerify.systemdExecuted, false);

  // Simulate admin installing unit and relative enablement symlink under staged /etc/systemd/system
  await mkdir(join(f.systemdRoot, "multi-user.target.wants"), { recursive: true, mode: 0o755 });
  const installedUnit = join(f.systemdRoot, "pirate-managed-key-agent.service");
  const enableLink = join(f.systemdRoot, "multi-user.target.wants", "pirate-managed-key-agent.service");
  await copyFile(emitted.emittedUnitPath, installedUnit);
  await chmod(installedUnit, 0o644);
  await symlink("../pirate-managed-key-agent.service", enableLink);

  const postVerify = await verifyWeb2HostAgentUnitEnabled(f.configFile);
  assert.equal(postVerify.enabled, true);
  assert.equal(postVerify.enablementScope, "staged");
  assert.equal(postVerify.systemdExecuted, false);
  assert.equal(postVerify.userLingerUsed, false);

  // Tampered installed unit fails closed
  await writeFile(installedUnit, unitText + "ExecStartPost=/bin/true\n", { mode: 0o644 });
  await assert.rejects(() => verifyWeb2HostAgentUnitEnabled(f.configFile), /web2_agent_systemd_unit_content_mismatch/);

  // Reject root user and user-linger paths
  assert.throws(
    () =>
      renderWeb2HostAgentSystemdUnit({
        installationId: f.config.installationId,
        unitName: "pirate-managed-key-agent.service",
        serviceUser: "root",
        execStart: "/a --import /b /c --action serve --config /d",
      }),
    /web2_agent_systemd_root_user_refused/,
  );
  assert.throws(
    () =>
      validateWeb2HostAgentSystemdUnit(unitText.replace("Type=notify", "Type=simple"), {
        installationId: f.config.installationId,
        unitName: "pirate-managed-key-agent.service",
        serviceUser: userInfo().username,
        execStart: emitted.execStart,
      }),
    /web2_agent_systemd_unit_content_mismatch/,
  );

  // CLI duplicate flags and error redaction
  assert.throws(
    () => parseWeb2HostAgentArgs(["--action", "emit-unit", "--config", "/a", "--config", "/b"]),
    /web2_agent_cli_duplicate_flag/,
  );
  assert.equal(redactAgentCliError(new Error("ENOENT: /secret/agent/config.json")), "web2_agent_failed");
  const errLines: string[] = [];
  const badCli = await runWeb2HostAgentCli(["--action", "verify-unit", "--config", "/nonexistent/secret.json"], {
    stderr: (line) => errLines.push(line),
  });
  assert.equal(badCli.ok, false);
  assert(!errLines.join("").includes("/nonexistent/secret.json"));
});

const AGENT_CLI = fileURLToPath(new URL("../deploy/linux/web2-host-agent-cli.ts", import.meta.url));
await access(AGENT_CLI, constants.R_OK);
await access(process.execPath, constants.X_OK);
type AgentFixture = Awaited<ReturnType<typeof createAgentFixture>>;
const lockFile = (f: AgentFixture) => join(f.agentControlDir, "active-web2-service.json");

function launchAgent(t: test.TestContext, f: AgentFixture, preload: string[] = []) {
  const child = spawn(
    process.execPath,
    [...preload, AGENT_CLI, "--action", "serve", "--config", f.configFile],
    { stdio: ["ignore", "pipe", "pipe"], ...(preload.length ? { env: { ...process.env, NOTIFY_SOCKET: "/unused" } } : {}) },
  );
  t.after(() => child.kill("SIGKILL"));
  let errors = "";
  child.stderr!.on("data", (chunk) => (errors += chunk));
  const exited = once(child, "exit");
  return { child, exited, errors: () => errors };
}

/** Only probe a socket if this start is expected to serve. */
async function serve(t: test.TestContext, f: AgentFixture, preload?: string[]) {
  const processHandle = launchAgent(t, f, preload);
  const { child, exited } = processHandle;
  while (child.exitCode === null && child.signalCode === null) {
    const owner = await readFile(lockFile(f), "utf8").then(JSON.parse).catch(() => null);
    if (owner?.holder.hostPid === child.pid && (await mediaKey(f).catch(() => null))) break;
    await delay(20);
  }
  return {
    ...processHandle,
    async end(signal: NodeJS.Signals) {
      child.kill(signal);
      return exited;
    },
  };
}
async function mediaKey(f: AgentFixture) {
  const client = await createManagedKeyClient({
    socket: f.config.socket,
    installationId: f.config.installationId,
    authenticationKey: f.authKeyBytes,
    lease: { assertHeld: async () => {} } as never,
  });
  try {
    return await client.withSecret("media-vault-key", 1, async (secret) => Buffer.from(secret));
  } finally {
    client.dispose();
  }
}
async function refusesToServe(t: test.TestContext, f: AgentFixture, expected: string) {
  // The socket may belong to the other listener. Never send it a key request.
  const { child, exited, errors } = launchAgent(t, f);
  const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    await exited;
  } finally {
    clearTimeout(timeout);
  }
  assert.equal(child.exitCode, 1);
  assert(errors().includes(JSON.stringify({ error: expected })), errors());
}
const identity = async (path: string) => {
  const { dev, ino, mode, ctimeMs } = await lstat(path);
  return { dev, ino, mode, ctimeMs };
};

test("a killed agent serves again, whichever part of its start or release left the lock", async (t) => {
  const f = await createAgentFixture(t);
  const left: Record<string, () => Promise<unknown>> = {
    "lock and socket": async () => {},
    "lock before the socket": () => rm(f.config.socket),
    // Releases before the owner kind wrote neither of these two fields.
    "untagged lock from an older release": async () => {
      const { ownerKind, bootId, ...older } = JSON.parse(await readFile(lockFile(f), "utf8"));
      assert.equal(ownerKind, "web2-host-agent");
      assert(bootId);
      await writeFile(lockFile(f), JSON.stringify(older) + "\n");
    },
    "lock from before a reboot": async () => {
      const lock = JSON.parse(await readFile(lockFile(f), "utf8"));
      await writeFile(lockFile(f), JSON.stringify({ ...lock, bootId: crypto.randomUUID() }) + "\n");
    },
  };
  let agent = await serve(t, f);
  for (const [what, change] of Object.entries(left)) {
    assert.equal(agent.child.exitCode, null, agent.errors());
    assert.deepEqual(await agent.end("SIGKILL"), [null, "SIGKILL"]);
    assert((await lstat(f.config.socket)).isSocket());
    await change();
    agent = await serve(t, f);
    assert.equal(agent.child.exitCode, null, what + "\n" + agent.errors());
    assert((await mediaKey(f)).equals(f.mediaKeyBytes), what);
  }
  // Every killed start keeps its own journal.
  const journals = (await readdir(f.agentControlDir)).filter((name) => name.startsWith("service-boot-"));
  assert.equal(journals.length, 5);
  assert.deepEqual(await agent.end("SIGTERM"), [0, null]);
  for (const path of [lockFile(f), f.config.socket]) await assert.rejects(lstat(path), { code: "ENOENT" });
});

test("a second agent leaves a running or stopped agent alone", async (t) => {
  const f = await createAgentFixture(t);
  const agent = await serve(t, f);
  const before = [await identity(lockFile(f)), await identity(f.config.socket)];
  await refusesToServe(t, f, "web2_service_control_owner_still_active");
  agent.child.kill("SIGSTOP");
  await refusesToServe(t, f, "web2_service_control_owner_still_active");
  agent.child.kill("SIGCONT");
  assert.deepEqual([await identity(lockFile(f)), await identity(f.config.socket)], before);
  assert((await mediaKey(f)).equals(f.mediaKeyBytes));
});

test("an agent start keeps a dead lock of another kind and anything but its dead socket", async (t) => {
  const f = await createAgentFixture(t);
  const socket = f.config.socket;
  await (await serve(t, f)).end("SIGKILL");
  const lock = await readFile(lockFile(f), "utf8");
  await writeFile(lockFile(f), JSON.stringify({ ...JSON.parse(lock), ownerKind: "web2-service" }) + "\n");
  let before = await identity(socket);
  await refusesToServe(t, f, "web2_service_control_lock_not_reclaimable");
  assert.deepEqual(await identity(socket), before);
  await writeFile(lockFile(f), lock);

  const refusesSocket = async () => {
    before = await identity(socket);
    await refusesToServe(t, f, "web2_agent_socket_exists");
    assert.deepEqual(await identity(socket), before);
    // The refused start gives its own lock back.
    await assert.rejects(lstat(lockFile(f)), { code: "ENOENT" });
  };
  await link(socket, join(f.agentDir, "second-name"));
  await refusesSocket();
  await rm(socket);
  await symlink(join(f.agentDir, "second-name"), socket);
  await refusesSocket();
  await rm(socket);
  const other = createServer((connection) => connection.destroy());
  other.listen(socket);
  await once(other, "listening");
  try {
    await refusesSocket();
  } finally {
    other.close();
    await once(other, "close");
  }
  // The last one was closed by its owner, so nothing is in the way any more.
  const agent = await serve(t, f);
  assert.equal(agent.child.exitCode, null, agent.errors());
});

test("SIGHUP stops the agent as SIGTERM does, even when the terminal is gone", async (t) => {
  const f = await createAgentFixture(t);
  for (const [signal, terminalLost] of [["SIGTERM", true], ["SIGHUP", false], ["SIGHUP", true]] as const) {
    const agent = await serve(t, f);
    assert.equal(agent.child.exitCode, null, agent.errors());
    if (terminalLost) for (const stream of [agent.child.stdout!, agent.child.stderr!]) stream.destroy();
    assert.deepEqual(await agent.end(signal), [0, null], signal);
    for (const path of [lockFile(f), f.config.socket]) await assert.rejects(lstat(path), { code: "ENOENT" });
  }
});

/** Checking this release takes far longer than any test waits. The file is sparse. */
async function slowRelease(f: AgentFixture) {
  const file = join(f.bootstrapBody.root, "workerd");
  await chmod(file, 0o644);
  await truncate(file, 256 * 1024 ** 3);
  await chmod(file, 0o444);
}

test("SIGTERM ends an agent that is still checking its release, before it takes the lock", { timeout: 60_000 }, async (t) => {
  const f = await createAgentFixture(t);
  await slowRelease(f);
  const { child, exited, errors } = launchAgent(t, f);
  while (!errors().includes('"phase":"start"')) {
    assert.equal(child.exitCode, null, errors());
    await delay(20);
  }
  child.kill("SIGTERM");
  const outcome = await Promise.race([exited, delay(10_000, "still running", { ref: false })]);
  assert.deepEqual(outcome, [0, null], errors());
  for (const path of [lockFile(f), f.config.socket]) await assert.rejects(lstat(path), { code: "ENOENT" });
});

test("a slow release check asks systemd for more start time", { timeout: 60_000 }, async (t) => {
  const f = await createAgentFixture(t);
  await slowRelease(f);
  const socket = join(dirname(f.configFile), "n");
  const receiver = spawn("python3", ["-c", `import socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); s.bind(sys.argv[1]); print("bound", flush=True)
while True: print(s.recv(4096).decode(), flush=True)`, socket], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => receiver.kill("SIGKILL"));
  let received = "";
  receiver.stdout!.on("data", (chunk) => (received += chunk));
  while (!received.includes("bound")) await delay(20);
  const before = process.env.NOTIFY_SOCKET;
  process.env.NOTIFY_SOCKET = socket;
  t.after(() => { if (before === undefined) delete process.env.NOTIFY_SOCKET; else process.env.NOTIFY_SOCKET = before; });
  const running = runWeb2HostAgentCli(["--action", "serve", "--config", f.configFile], { extendEveryMs: 200, stderr: () => {} });
  while ((received.match(/EXTEND_TIMEOUT_USEC=60000000/g) ?? []).length < 2) await delay(20);
  assert.doesNotMatch(received, /READY=1/);
  process.emit("SIGTERM");
  assert.deepEqual(await running, { ok: true, result: { stopped: true } });
});

test("SIGTERM during an endless signing keeps the lock, then aborts it in time for systemd", { timeout: 120_000 }, async (t) => {
  const f = await createAgentFixture(t);
  const agent = await serve(t, f);
  assert.equal(agent.child.exitCode, null, agent.errors());
  // The agent checks the release again before it signs. Give it an endless file.
  const file = join(f.bootstrapBody.root, "workerd"), original = join(f.root, "workerd");
  const mode = (await lstat(dirname(file))).mode & 0o777;
  await chmod(dirname(file), 0o755);
  await rename(file, original);
  await writeFile(file, "");
  await truncate(file, 256 * 1024 ** 3);
  await chmod(file, 0o444);
  await chmod(dirname(file), mode);
  const client = await createManagedKeyClient({
    socket: f.config.socket, installationId: f.config.installationId, authenticationKey: f.authKeyBytes,
    lease: { assertHeld: async () => {} } as never, web2SigningDirectory: f.config.web2SigningDirectory,
  });
  t.after(() => client.dispose());
  const refused = assert.rejects(client.signWeb2Record({ purpose: "full-release", generation: 1, body: {
    ...f.bootstrapBody, schema: "pirate.complete-linux-web2-release/1",
    requiredRoles: f.policyBody.graph.requiredRoles, graph: f.policyBody.graph,
  } }), /key_channel_/);
  const descriptors = `/proc/${agent.child.pid}/fd`;
  const reading = async () => (await Promise.all((await readdir(descriptors))
    .map((name) => readlink(join(descriptors, name)).catch(() => "")))).includes(file);
  while (!(await reading())) {
    assert.equal(agent.child.exitCode, null, agent.errors());
    await delay(20);
  }
  // The next start finds a good release. The signing still reads the endless file.
  await chmod(dirname(file), 0o755);
  await rename(original, file);
  await chmod(dirname(file), mode);

  const held = await identity(lockFile(f)), began = performance.now();
  agent.child.kill("SIGTERM");
  await refusesToServe(t, f, "web2_service_control_owner_still_active");
  assert.equal(agent.child.exitCode, null, "the signing is still running");
  assert.deepEqual(await identity(lockFile(f)), held);
  assert.deepEqual(await agent.exited, [0, null], agent.errors());
  const seconds = (performance.now() - began) / 1000;
  assert(seconds > 25 && seconds < 60, String(seconds));
  await refused;
  assert.deepEqual((await readdir(f.config.web2SigningDirectory)).filter((name) => !name.startsWith("web2-intent-")), []);
  const next = await serve(t, f);
  assert.equal(next.child.exitCode, null, next.errors());
  assert((await mediaKey(f)).equals(f.mediaKeyBytes));
  assert.deepEqual(await next.end("SIGTERM"), [0, null]);
});

/** An agent that stops at one exact point: the signed record has its name and
 * the temporary name is still there. Only the disk and systemd are replaced. */
async function stopBeforeUnlink(f: AgentFixture, how: "killed" | "stuck") {
  const file = join(f.root, how + ".cjs");
  await writeFile(file, `
const fs = require("node:fs/promises"), child = require("node:child_process");
const { dirname } = require("node:path"), { promisify } = require("node:util");
const unlink = fs.unlink, execFile = child.execFile, run = promisify(execFile);
let reached, point = new Promise((resolve) => { reached = resolve; });
fs.unlink = (path) => {
  if (dirname(String(path)) !== ${JSON.stringify(f.config.web2SigningDirectory)}) return unlink(path);
  if (${JSON.stringify(how)} === "killed") process.kill(process.pid, "SIGKILL");
  // A disk that does not answer keeps the process alive.
  setInterval(() => {}, 1000);
  reached();
  return new Promise(() => {});
};
child.execFile = (...args) => execFile(...args);
// systemd takes no message, and says so once the request is stuck.
child.execFile[promisify.custom] = (command, ...rest) => command === "/usr/bin/systemd-notify"
  ? point.then(() => { throw new Error("no systemd"); }) : run(command, ...rest);
require("node:module").syncBuiltinESMExports();
`, { mode: 0o600 });
  return ["--require", file];
}
function signRelease(f: AgentFixture) {
  return async () => {
    const client = await createManagedKeyClient({
      socket: f.config.socket, installationId: f.config.installationId, authenticationKey: f.authKeyBytes,
      lease: { assertHeld: async () => {} } as never, web2SigningDirectory: f.config.web2SigningDirectory,
    });
    try {
      return await client.signWeb2Record({ purpose: "full-release", generation: 1, body: {
        ...f.bootstrapBody, schema: "pirate.complete-linux-web2-release/1",
        requiredRoles: f.policyBody.graph.requiredRoles, graph: f.policyBody.graph,
      } });
    } finally {
      client.dispose();
    }
  };
}
async function signsAfterTheCut(t: test.TestContext, f: AgentFixture, sign: () => Promise<unknown>) {
  const names = async () => (await readdir(f.config.web2SigningDirectory)).filter((name) => !name.startsWith("web2-intent-"));
  const left = await names(), record = left.find((name) => name.startsWith("web2-signed-"));
  assert(record && left.length === 2, String(left));
  const path = join(f.config.web2SigningDirectory, record);
  assert.equal((await lstat(path)).nlink, 2);
  const next = await serve(t, f);
  assert.equal(next.child.exitCode, null, next.errors());
  verifyRecord(await sign() as SignedRecord<object>, f.issuer.trust);
  assert.deepEqual(await names(), [record]);
  assert.equal((await lstat(path)).nlink, 1);
  assert.deepEqual(await next.end("SIGTERM"), [0, null]);
}

test("a record whose signing was cut before its temporary name was gone can be signed again", { timeout: 60_000 }, async (t) => {
  const f = await createAgentFixture(t), sign = signRelease(f);
  const agent = await serve(t, f, await stopBeforeUnlink(f, "killed"));
  assert.equal(agent.child.exitCode, null, agent.errors());
  await assert.rejects(sign());
  assert.deepEqual(await agent.exited, [null, "SIGKILL"]);
  await signsAfterTheCut(t, f, sign);
});

test("a failed start ends its process even if a request never ends, and the next start takes over", { timeout: 120_000 }, async (t) => {
  const f = await createAgentFixture(t), sign = signRelease(f);
  const agent = await serve(t, f, await stopBeforeUnlink(f, "stuck"));
  assert.equal(agent.child.exitCode, null, agent.errors());
  const began = performance.now();
  await assert.rejects(sign());
  assert.deepEqual(await agent.exited, [1, null], agent.errors());
  const seconds = (performance.now() - began) / 1000;
  assert(seconds > 35 && seconds < 60, String(seconds));
  assert(agent.errors().includes('{"error":"web2_agent_startup_and_cleanup_failed"}'), agent.errors());
  assert((await lstat(lockFile(f))).isFile());
  await signsAfterTheCut(t, f, sign);
});
