import assert from "node:assert/strict";
import { provisionApplication, provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { validateProductionWeb2BootstrapConfiguration } from "../deploy/linux/web2-production-bootstrap.ts";
import { web2TargetDigest } from "../deploy/linux/web2-runtime-binding.ts";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { quicknetOffchainSource } from "../packages/rewards/quicknet-authority.ts";
import { quicknetRuntimePin } from "../packages/rewards/validation.ts";
import { rewardTestProfile } from "./manual-rewards-fixture.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { assertBeeContinuity, beeCheckPath, beeState, type BeePack } from "../deploy/linux/web2-bee-pack.ts";
import { stageBeePayload } from "../deploy/linux/web2-bee-payload.ts";
import { canonical } from "../packages/community/common.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import { acquireOperation } from "../deploy/linux/backend-state.ts";
import { communityTelegramSocket } from "../deploy/linux/community-release-path.ts";
import {
  fetchCommunityTelegramSocket,
  listenCommunityTelegram,
  verifyCommunityTelegramSocket,
  waitForCommunityTelegramSocket,
} from "../deploy/linux/community-telegram-socket.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import {
  confirmTemporaryAgentShutdown,
  defaultHostAdmissionWindow,
  defaultOwnerWindowMs,
  renderSystemdSystemUnit,
  resolveSystemdBootExecStart,
  runTemporaryKeyAgentVerification,
  runWeb2HostProvision,
  TEN_YEAR_OWNER_WINDOW_MS,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  validateSystemdSystemUnit,
  verifySystemdSystemUnitEnabled,
  type Web2HostProvisionConfig,
} from "../deploy/linux/web2-host-provision.ts";
import {
  parseWeb2HostProvisionArgs,
  redactCliError,
  runWeb2HostProvisionCli,
} from "../deploy/linux/web2-host-provision-cli.ts";

// Root-only Linux CI shards (harness/ci/run-root-tests.mjs with isolation:"process")
// execute each test file as uid=0. Drop privileges permanently to a real non-root
// fixture identity (65534/nobody) before any fixtures run so production's non-root
// systemd guard stays unweakened and every test runs genuinely as non-root.
let fixtureTempParent: string | undefined;
if (process.platform === "linux" && typeof process.getuid === "function" && process.getuid() === 0) {
  assert(
    typeof process.setgroups === "function" &&
      typeof process.setgid === "function" &&
      typeof process.setuid === "function",
    "expected POSIX privilege drop primitives in root test worker",
  );
  process.setgroups([]);
  process.setgid(65534);
  process.setuid(65534);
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

function makeEd25519Anchor(keyId: string): { trust: TrustAnchor; privateKey: Uint8Array; issuerDigest: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: (publicKey.export({ format: "der", type: "spki" }) as Buffer).toString("base64"),
  };
  return {
    trust,
    privateKey: new Uint8Array(privateKey.export({ format: "der", type: "pkcs8" }) as Buffer),
    issuerDigest: canonicalPublicKeyIdentity(trust),
  };
}

function minimalPolicyDoc() {
  return policyDocument({
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "pilot-fresh-host-test",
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
    "source/deploy/linux/web2-service-boot.ts": "export {};\n",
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
  // Freeze directories read-only deepest-first so verifyWeb2BootstrapRelease passes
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
  // Restore write bits so rm -rf succeeds cleanly in t.after
  const walk = async (dir: string) => {
    await chmod(dir, 0o755).catch(() => {});
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else await chmod(full, 0o644).catch(() => {});
    }
  };
  await walk(root);
}

async function createProvisionFixture(t: test.TestContext) {
  const root = await mkdtemp(join(fixtureTempParent ?? tmpdir(), "p-"));
  await chmod(root, 0o700);
  const releaseRoot = join(root, "r");
  t.after(async () => {
    await thawTree(releaseRoot).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const issuer = makeEd25519Anchor("host-issuer-test-1");
  const managedIssuer = makeEd25519Anchor("managed-inputs-test-1");
  const bootstrapBody = await createImmutableReleaseTree(releaseRoot);

  const privateRoot = join(root, "h");
  await mkdir(privateRoot, { mode: 0o700 });
  const keyAgentDir = join(root, "k");
  const tlsDir = join(privateRoot, "tls");
  const stateRootsDir = join(privateRoot, "state-roots");
  const bindingDirectory = join(privateRoot, "binding");
  const nativeRuntimeDirectory = await provisionRuntime(t);
  for (const dir of [keyAgentDir, tlsDir, stateRootsDir, bindingDirectory]) {
    await mkdir(dir, { mode: 0o700 });
  }

  const keyAuthFile = join(privateRoot, "key-auth.bin");
  await writeFile(keyAuthFile, randomBytes(32), { mode: 0o600 });

  const upstreamCaFile = join(tlsDir, "upstream-ca.pem");
  const canonicalCaFile = join(tlsDir, "canonical-ca.pem");
  const serverCertFile = join(tlsDir, "server-cert.pem");
  const serverKeyFile = join(tlsDir, "server-key.pem");
  const ingressExec = join(tlsDir, "caddy-stub");
  await writeFile(upstreamCaFile, "-----BEGIN CERTIFICATE-----\nTESTCA1\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(canonicalCaFile, "-----BEGIN CERTIFICATE-----\nTESTCA2\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(serverCertFile, "-----BEGIN CERTIFICATE-----\nTESTSRV\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(serverKeyFile, "EPHEMERAL-TEST-KEY-BYTES\n", { mode: 0o600 });
  await writeFile(ingressExec, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const upstreamCaSha256 = SHA(await readFile(upstreamCaFile));
  const canonicalCaSha256 = SHA(await readFile(canonicalCaFile));
  const ingressExecutableSha256 = SHA(await readFile(ingressExec));

  const installationId = "inst-fresh-host-01";
  const systemdRoot = join(root, "s", "etc", "systemd", "system");
  const serviceUser = userInfo().username;
  const tempAgentSocket = join(keyAgentDir, "t");

  const config: Web2HostProvisionConfig = {
    schema: "pirate.linux-web2-host-provision/1",
    installationId,
    issuerDigest: issuer.issuerDigest,
    trust: issuer.trust,
    managedInputsTrust: managedIssuer.trust,
    roles: {
      requiredRoles: ["application", "queue", "maintenance"],
      media: { keyRef: "media-vault-key", keyGeneration: 1 },
      speech: { keyRef: "speech-vault-key", keyGeneration: 1 },
      publisherCustody: {
        keyReference: "publisher-custody-key",
        generation: 1,
        publisher: "0x5555555555555555555555555555555555555555",
      },
    },
    directories: {
      serviceDirectory: join(privateRoot, "service"),
      controlDirectory: join(privateRoot, "control"),
      wizardDirectory: join(privateRoot, "wizard"),
      pairingNonceDirectory: join(privateRoot, "pairing-nonces"),
      bindingDirectory,
      nativeRuntimeDirectory,
      web2SigningDirectory: join(privateRoot, "web2-signing"),
      provisionStateDirectory: join(privateRoot, "provision-state"),
    },
    keyAuthenticationFile: keyAuthFile,
    keyAgentSocket: join(keyAgentDir, "a"),
    managedInputsFile: join(privateRoot, "service", "service-secrets", "managed-inputs.json"),
    rpcTransportUrl: "https://rpc.testnet.example",
    signingOrigin: "https://community.example",
    dns: { serverIpv4: "203.0.113.10" },
    tls: {
      upstreamCaFile,
      upstreamCaSha256,
      canonicalIngressCaFile: canonicalCaFile,
      canonicalIngressCaSha256: canonicalCaSha256,
      canonicalIngressPort: 8443,
      ingressExecutable: ingressExec,
      ingressExecutableSha256,
      serverCertFile,
      serverKeyFile,
    },
    runtime: { frontPort: 19401, innerPort: 19402 },
    wizard: {
      notice: "Fresh host test notice",
      deployment: {
        chainId: 6343,
        rpcUrl: "https://rpc.testnet.example",
        ipfsGateways: ["https://ipfs.filebase.io"],
      },
      configuration: {},
      policy: minimalPolicyDoc(),
    },
    bootstrapBody,
    bindingPolicyBody: {
      schema: "pirate.web2-runtime-binding-policy/1",
      bootstrapArtifactDigest: bootstrapBody.artifactDigest,
      bootstrapSourceDigest: bootstrapBody.sourceDigest,
      installationId,
      generation: 1,
      origin: "https://community.example",
      hostFingerprint: "host-fp-01",
      graph: {
        installationId,
        durableScope: "d".repeat(64),
        releaseRoot,
        requiredRoles: ["application", "queue", "maintenance"],
        applicationBindings: [], secretBindings: [], actors: [],
        tls: { certificateFile: serverCertFile, keyFile: serverKeyFile },
        stateRoots: {
          configuration: bindingDirectory,
          database: join(stateRootsDir, "database"),
          objects: join(stateRootsDir, "objects"),
          jobs: join(stateRootsDir, "jobs"),
          scheduler: join(stateRootsDir, "scheduler"),
          readiness: join(stateRootsDir, "readiness"),
        },
      } as unknown as Web2HostProvisionConfig["bindingPolicyBody"]["graph"],
      target: {
        kind: "local-linux", installationId,
        ...provisionApplication(releaseRoot, bootstrapBody.imageId, bindingDirectory, nativeRuntimeDirectory),
      } as unknown as Web2HostProvisionConfig["bindingPolicyBody"]["target"],
      ingress: {
        schema: "pirate.linux-public-ingress/1",
        origin: "https://community.example",
        upstream: "https://127.0.0.1:18443",
        upstreamServerName: "community.example",
        upstreamCaFile,
        upstreamCaSha256,
        executable: ingressExec,
        executableSha256: ingressExecutableSha256,
        configurationFile: join(privateRoot, "ingress.caddy"),
        dataDirectory: join(privateRoot, "ingress-data"),
        httpPort: 8080,
        httpsPort: 8443,
        tls: { kind: "local-fixture-ca" },
      },
      publisherCustody: {
        keyReference: "publisher-custody-key",
        generation: 1,
        publisher: "0x5555555555555555555555555555555555555555",
      },
      currentAdmissionFile: join(bindingDirectory, "current-admission.json"),
      bindingDirectory,
      nativeRuntimeDirectory,
    },
    systemd: {
      unitName: "pirate-web2-fresh-host.service",
      systemDirectory: systemdRoot,
      serviceUser,
    },
    temporaryAgent: { socket: tempAgentSocket },
  };

  const configPath = join(privateRoot, "host-provision.json");
  const writeConfig = async (cfg: Web2HostProvisionConfig = config) => {
    await writeFile(configPath, canonical(cfg) + "\n", { mode: 0o600 });
    return configPath;
  };
  await writeConfig(config);

  return { root, privateRoot, keyAgentDir, systemdRoot, issuer, managedIssuer, config, configPath, writeConfig };
}

for (const [slot, custody] of [
  ["privatePractice", "declared"],
  ["privatePractice", "deferred"],
  ["privatePracticeTemplate", "declared"],
  ["privatePracticeTemplate", "deferred"],
] as const) {
  test(`Quicknet ${slot} requires the ${custody} publisher as Karaoke issuer before any signing state`, async (t) => {
    const f = await createProvisionFixture(t);
    const { bindingPolicyBody: policy, roles, directories: d } = f.config;
    const address = (digit: string): `0x${string}` => `0x${digit.repeat(40)}`;
    roles.publisherCustody.publisher = address("A");
    const deferred = custody === "deferred";
    if (deferred) delete policy.publisherCustody;
    else policy.publisherCustody = { ...roles.publisherCustody };
    if (slot === "privatePracticeTemplate") policy.preassignedCommunityKey = `0x${"4".repeat(64)}`;

    const token = address("1");
    const controller = address("2");
    const selection: NonNullable<typeof policy.privatePractice> = {
      schema: "pirate.web2-private-practice-policy/1",
      learning: {
        study: true, karaoke: true, contract: address("3"), releaseHash: `0x${"5".repeat(64)}`,
        speechAdmission: {
          keyGeneration: "gen-1", dailyUnits: 50, websiteStudyReservedUnits: 10, telegramTrialUnits: 0,
        },
        speechBudget: { service: "operator", className: "SpeechBudget" },
        karaokeOperator: {
          service: "operator", address: address("6"), communityAddress: controller,
          paymentChainId: 6343, signatureChainId: 6343, paymentToken: token, rpcUrl: f.config.rpcTransportUrl,
          signerKeyFile: join(f.privateRoot, "karaoke.key"), operatorKeyFile: join(f.privateRoot, "operator.key"),
          quoteValidFrom: 1_700_000_000, quoteValidUntil: 2_000_000_000,
        },
      },
      rewards: {
        profile: {
          ...rewardTestProfile, mode: "quicknet-6343", ticketWallet: "", token, rpcUrl: f.config.rpcTransportUrl,
          programId: `0x${"9".repeat(64)}`,
          quicknet: {
            numerator: "1", denominator: "2", prizeAtomic: "500",
            delayMs: 600_000, sealMarginMs: 60_000, verifierCodeHash: quicknetRuntimePin,
          },
        },
      },
    };
    policy[slot] = selection;
    const operator = selection.learning!.karaokeOperator;
    const chooseIssuer = (issuer: typeof operator.issuerAddress) => {
      if (issuer) operator.issuerAddress = issuer;
      else delete operator.issuerAddress;
      selection.rewards!.profile.resultSourceHash = quicknetOffchainSource({
        operator: operator.address, issuer: issuer ?? roles.publisherCustody.publisher,
        contract: selection.learning!.contract, token,
      });
    };
    const collectSignature = t.mock.fn(async () => null);
    // The fixture already owns the binding and native runtime directories.
    // All signing events live under provisionStateDirectory/attempts.
    const absent = [
      d.serviceDirectory, d.controlDirectory, d.wizardDirectory, d.pairingNonceDirectory,
      d.web2SigningDirectory, d.provisionStateDirectory, policy.ingress.dataDirectory,
      ...Object.values(policy.graph.stateRoots).filter(path => path !== d.bindingDirectory),
    ];
    const originalAddress = operator.address;
    for (const [issuer, operatorAddress] of [
      [address("c"), originalAddress],
      [undefined, originalAddress],
      [address("a"), address("A")],
    ] as const) {
      operator.address = operatorAddress;
      chooseIssuer(issuer);
      await f.writeConfig();
      for (const action of ["prepare", "provision", "status"] as const) {
        await assert.rejects(runWeb2HostProvision(f.configPath, action, { collectSignature }),
          /web2_quicknet_publication_authority_conflict/);
        assert.equal(collectSignature.mock.callCount(), 0);
        for (const path of absent) await assert.rejects(lstat(path), { code: "ENOENT" });
      }
    }

    operator.address = originalAddress;
    const rewards = selection.rewards!;
    selection.rewards = {} as typeof rewards;
    await f.writeConfig();
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /web2_rewards_mode_unsupported/);
    await assert.rejects(lstat(d.provisionStateDirectory), { code: "ENOENT" });
    selection.rewards = rewards;

    // Same publisher, different hex casing. The operator remains distinct.
    chooseIssuer(address("a"));
    await f.writeConfig();
    const prepared = await runWeb2HostProvision(f.configPath, "prepare") as { signingRequests: Record<string, string> };
    const file = prepared.signingRequests["binding-policy"];
    assert(file);
    const request = await readPrivateJSON<{ body: typeof policy }>(file);
    assert.equal(Object.hasOwn(request.body, "publisherCustody"), !deferred);
    assert.deepEqual(request.body.publisherCustody, policy.publisherCustody);
    assert.deepEqual(request.body[slot], selection);
  });
}

test("shared ingress is proved before signing and bound through the installed backend", async (t) => {
  const f = await createProvisionFixture(t);
  const p = f.config.bindingPolicyBody;
  const h = await sharedLeaf(f.root);
  const tlsDir = dirname(h.tlsKeyFile);
  const ordinary = { ...p.ingress, httpPort: 80, httpsPort: 443,
    tls: { kind: "public-acme" as const, directory: "https://acme.example/directory" } };
  f.config.tls.canonicalIngressPort = 443;
  p.ingress = { ...ordinary, hnsRedirect: { ...h, tlsCertSha256: "0".repeat(64) } };
  await f.writeConfig();
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /hns_tls_cert_changed/);
  p.ingress = { ...ordinary, hnsRedirect: h };
  for (const field of ["controlDirectory", "serviceDirectory", "web2SigningDirectory",
    "wizardDirectory", "pairingNonceDirectory", "provisionStateDirectory"] as const) {
    const overlap = structuredClone(f.config);
    overlap.directories[field] = join(tlsDir, field);
    await f.writeConfig(overlap);
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
    await assert.rejects(lstat(overlap.directories[field]), { code: "ENOENT" });
  }
  for (const field of ["stateRoot", "maintenanceDirectory", "resourceDirectory",
    "outputDirectory", "dockerConfig"] as const) {
    const overlap = structuredClone(f.config);
    overlap.bindingPolicyBody.target[field] = tlsDir;
    await f.writeConfig(overlap);
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  }
  const channel = join(f.root, "channel-alias");
  await symlink(tlsDir, channel);
  await f.writeConfig({ ...f.config, keyAgentSocket: join(channel, "nested", "socket") });
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  const override = structuredClone(f.config);
  delete override.temporaryAgent;
  await f.writeConfig(override);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare", {
    temporaryAgent: { socket: join(channel, "override") },
  }), /shared_ingress_tls_exposed/);
  const nested = structuredClone(f.config);
  nested.bindingPolicyBody.ingress.hnsRedirect = await sharedLeaf(p.nativeRuntimeDirectory);
  await f.writeConfig(nested);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  const telegram = structuredClone(f.config);
  telegram.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed",
    stateRoot: join(tlsDir, "telegram"),
  };
  telegram.bindingPolicyBody.target.allowedWritableRoots.push(telegram.bindingPolicyBody.telegram.stateRoot);
  await f.writeConfig(telegram);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  const exposed = structuredClone(f.config);
  exposed.bindingPolicyBody.graph.secretBindings.push({ name: "OTHER_KEY", path: h.tlsKeyFile });
  await f.writeConfig(exposed);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  const mounted = structuredClone(f.config);
  mounted.bindingPolicyBody.target.containers[0].mounts.push({
    source: dirname(h.tlsKeyFile), target: "/redirect", readOnly: true,
  });
  await f.writeConfig(mounted);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /shared_ingress_tls_exposed/);
  await assert.rejects(lstat(join(f.config.directories.provisionStateDirectory, "commitment.json")),
    { code: "ENOENT" });
  await f.writeConfig();
  const attemptId = "shared-ingress";
  await runWeb2HostProvision(f.configPath, "prepare", { attemptId });
  await runWeb2HostProvision(f.configPath, "provision", {
    attemptId,
    collectSignature: async req => signRecord(req.body, f.issuer.trust, f.issuer.privateKey),
  });
  const backend = await readPrivateJSON<unknown>(
    join(f.config.directories.serviceDirectory, "service-secrets", "backend.json"),
  );
  const { cfg, bindingPolicy } = await validateProductionWeb2BootstrapConfiguration(backend);
  const ingress = publicIngressFrom(bindingPolicy.ingress);
  assert.deepEqual(ingress, p.ingress);
  const digest = web2TargetDigest(p.target, ingress, p.nativeRuntimeDirectory);
  assert.notEqual(digest, web2TargetDigest(p.target, ordinary, p.nativeRuntimeDirectory));
  const tampered = structuredClone(cfg);
  delete tampered.bindingPolicy.body.ingress.hnsRedirect;
  await assert.rejects(validateProductionWeb2BootstrapConfiguration(tampered), /record_signature_invalid/);
  const overlappingPolicy = signRecord({
    ...bindingPolicy, nativeRuntimeDirectory: tlsDir,
  }, f.issuer.trust, f.issuer.privateKey);
  await assert.rejects(validateProductionWeb2BootstrapConfiguration({
    ...cfg, bindingPolicy: overlappingPolicy,
  }), /shared_ingress_tls_exposed/);
  for (const patch of [
    { wizardDirectory: tlsDir }, { controlDirectory: f.root },
    { keyAgent: { ...cfg.keyAgent, web2SigningDirectory: tlsDir } },
    { keyAgent: { ...cfg.keyAgent, socket: join(tlsDir, "socket") } },
    { managedInputsFile: join(tlsDir, "inputs.json") },
  ]) {
    await assert.rejects(validateProductionWeb2BootstrapConfiguration({ ...cfg, ...patch }),
      /shared_ingress_tls_exposed/);
  }
  await assert.rejects(validateProductionWeb2BootstrapConfiguration({
    ...cfg, canonicalIngress: { ...cfg.canonicalIngress, port: 8443 },
  }), /shared_ingress_binding_changed/);
  await writeFile(h.tlsCertFile, await readFile((await sharedLeaf(f.privateRoot)).tlsCertFile));
  // Preparing refuses a leaf that a restart of the installed site only reports.
  const other = structuredClone(f.config);
  other.directories.provisionStateDirectory += "-again";
  await f.writeConfig(other);
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /hns_tls_cert_changed/);
  const report = t.mock.method(process.stderr, "write", () => true);
  assert.deepEqual((await validateProductionWeb2BootstrapConfiguration(cfg)).bindingPolicy, bindingPolicy);
  await rm(tlsDir, { recursive: true });
  assert.deepEqual((await validateProductionWeb2BootstrapConfiguration(cfg)).bindingPolicy, bindingPolicy);
  const reasons = report.mock.calls.map(call => JSON.parse(String(call.arguments[0])).reason);
  report.mock.restore();
  assert.deepEqual(reasons, ["hns_tls_cert_changed", "ENOENT"]);
  await assert.rejects(validateProductionWeb2BootstrapConfiguration({ ...cfg, wizardDirectory: tlsDir }), /shared_ingress_tls_exposed/);
  t.diagnostic("Validated shared ingress target " + digest);
});

test("the commitment names the exact ENS admission beside a shared HNS redirect, and a swapped file is refused before signing", async (t) => {
  const f = await createProvisionFixture(t), policy = f.config.bindingPolicyBody;
  const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", folder = join(f.root, "ens");
  await mkdir(folder, { mode: 0o700 });
  const file = join(folder, "admission.json");
  const record = (keyLabel: string) => JSON.stringify(signRecord({
    schema: "pirate.web2-ens-mirror-admission/1", installationId: f.config.installationId, canonicalOrigin: policy.origin,
    receipt: { schema: "pirate.listener-offline-check/1", canonicalOrigin: policy.origin, expectedCommunityId: "0x" + "1".repeat(64),
      sourceCommit: "c".repeat(40), rootCid: cid, carSha256: "d".repeat(64), releaseManifestSha256: "e".repeat(64) },
    carFile: join(folder, "site.car"),
    ensConfig: { rpcUrl: "https://ens-rpc.example", keyLabel, allowCreate: true },
  }, f.issuer.trust, f.issuer.privateKey));
  const approved = record("approved-listener"), swapped = record("another-listener");
  const put = async (text: string, mode = 0o600) => {
    await rm(file, { force: true });
    await writeFile(file, text, { mode });
    await chmod(file, mode);
  };
  f.config.tls.canonicalIngressPort = 443;
  policy.ingress = { ...policy.ingress, httpPort: 80, httpsPort: 443, hnsRedirect: await sharedLeaf(f.root),
    tls: { kind: "public-acme", directory: "https://acme.example/directory" } };
  f.config.ensMirrorAdmissionFile = file;
  const state = f.config.directories.provisionStateDirectory;
  const refused = async (reason: string) => {
    await f.writeConfig();
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), { message: reason });
    await assert.rejects(lstat(state), { code: "ENOENT" });
  };
  await put(approved);
  await refused("web2_provision_ens_mirror_admission_digest_required");
  policy.ensMirrorAdmissionSha256 = SHA(approved);
  await put(swapped);
  await refused("web2_provision_ens_mirror_admission_changed");

  await put(approved);
  await f.writeConfig();
  const attemptId = "both-names";
  const { commitmentDigest } = await runWeb2HostProvision(f.configPath, "prepare", { attemptId }) as { commitmentDigest: string };
  const provision = (sign = true) => runWeb2HostProvision(f.configPath, "provision", { attemptId,
    collectSignature: async req => sign ? signRecord(req.body, f.issuer.trust, f.issuer.privateKey) : assert.fail("signed too early") });
  for (const [damage, reason] of [[() => put(swapped), "changed"], [() => rm(file), "invalid"], [() => put(approved, 0o644), "invalid"]] as const) {
    await damage();
    await assert.rejects(provision(false), { message: "web2_provision_ens_mirror_admission_" + reason });
  }
  // Naming the other file in the policy is another commitment.
  await put(swapped);
  await f.writeConfig({ ...f.config, bindingPolicyBody: { ...policy, ensMirrorAdmissionSha256: SHA(swapped) } });
  await assert.rejects(provision(false), /web2_provision_prior_commitment_mismatch/);

  await put(approved);
  await f.writeConfig();
  const { receipt } = await provision() as { receipt: { commitmentDigest: string } };
  assert.equal(receipt.commitmentDigest, commitmentDigest);
  const backend = await readPrivateJSON<unknown>(join(f.config.directories.serviceDirectory, "service-secrets", "backend.json"));
  // The start's own check accepts every later fault, also beside the redirect.
  for (const damage of [() => put(approved), () => put(swapped), () => put(approved, 0o644), () => rm(file),
    () => symlink(join(folder, "nowhere"), file)]) {
    await damage();
    const { cfg, bindingPolicy } = await validateProductionWeb2BootstrapConfiguration(backend);
    assert.equal(cfg.ensMirrorAdmissionFile, file);
    assert.equal(bindingPolicy.ensMirrorAdmissionSha256, SHA(approved));
    assert.deepEqual(bindingPolicy.ingress.hnsRedirect, policy.ingress.hnsRedirect);
  }

  // Setup's next step provisions again, with its own node() and the packaged command.
  const again = async (cfg: Web2HostProvisionConfig = f.config) => {
    await writeFile(join(f.privateRoot, "provision.json"), canonical(cfg) + "\n", { mode: 0o600 });
    const linux = join(import.meta.dirname, "../deploy/linux");
    return JSON.parse((await promisify(execFile)("/usr/bin/python3", ["-I", "-B", "-c", `
import importlib.util, json, sys
from pathlib import Path
s = importlib.util.spec_from_file_location("setup", sys.argv[1] + "/web2-host-setup-cli.py"); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
class Machine(m.Host):
    def tools(self, release): return [sys.argv[2]], Path(sys.argv[1])
    def identity(self): return {}
setup = m.Setup(Machine(), {"hostname": "community.example"})
setup.release, setup.host = Path("/"), Path(sys.argv[3])
try: print(json.dumps(setup.provision("provision")))
except m.Stop as stop: print(json.dumps(stop.report))
`, linux, process.execPath, f.privateRoot])).stdout) as { receipt?: unknown; reason?: string };
  };
  const leaf = policy.ingress.hnsRedirect!.tlsCertFile, cert = await readFile(leaf);
  for (const [name, damage] of Object.entries<() => Promise<unknown>>({
    "admission path that leads nowhere": async () => undefined,
    "missing admission": () => rm(file),
    "another admission": () => put(swapped),
    "missing leaf": async () => { await put(approved); await rm(leaf); },
    "damaged leaf": () => writeFile(leaf, "damaged", { mode: 0o600 }),
    "both missing": async () => { await rm(leaf); await rm(file); },
  })) {
    await damage();
    assert.deepEqual((await again()).receipt, receipt, name);
  }
  // Everything else stays as strict as before, also while both names are off.
  const other = structuredClone(f.config);
  other.bindingPolicyBody.ensMirrorAdmissionSha256 = SHA(swapped);
  assert.equal((await again(other)).reason, "web2_provision_ens_mirror_admission_invalid");
  await put(swapped);
  await writeFile(leaf, cert, { mode: 0o600 });
  assert(!(await again(other)).receipt);
  await assert.rejects(runWeb2HostProvision(join(f.privateRoot, "provision.json"), "provision"), /web2_provision_prior_commitment_mismatch/);
  await rm(file);
  await rm(leaf);
  const exposed = structuredClone(f.config);
  exposed.directories.wizardDirectory = join(dirname(leaf), "wizard");
  assert.equal((await again(exposed)).reason, "shared_ingress_tls_exposed");
  const moved = structuredClone(f.config);
  moved.rpcTransportUrl = "https://another-rpc.testnet.example";
  assert(!(await again(moved)).receipt);
  await writeFile(f.config.tls.upstreamCaFile, "changed");
  assert.equal((await again()).reason, "web2_provision_tls_digest_mismatch");
});

test("provisioning rejects a private non-bootable runtime before creating any signing state", async (t) => {
  const f = await createProvisionFixture(t);
  const { directories, bindingPolicyBody } = f.config;
  assert(!f.privateRoot.startsWith("/run/"), "use a persistent fixture TMPDIR outside /run");
  directories.nativeRuntimeDirectory = bindingPolicyBody.nativeRuntimeDirectory = f.privateRoot;
  await f.writeConfig();
  for (const action of ["prepare", "provision", "status"] as const) {
    await assert.rejects(runWeb2HostProvision(f.configPath, action), /private_run_parent_required/);
    await assert.rejects(lstat(directories.provisionStateDirectory), { code: "ENOENT" });
    await assert.rejects(lstat(directories.serviceDirectory), { code: "ENOENT" });
  }
});

test("a runtime root must be writable at its signed path in the actual application container", async (t) => {
  const f = await createProvisionFixture(t);
  const runtime = f.config.directories.nativeRuntimeDirectory;
  const mount = { source: runtime, target: runtime, readOnly: false };
  for (const mounts of [
    [], [{ ...mount, readOnly: true }], [{ ...mount, source: f.privateRoot }],
    [{ ...mount, target: runtime + "-other" }], [mount, mount],
    [mount, { ...mount, target: runtime + "/shadow" }],
    [mount, { ...mount, target: "/run/" }],
  ]) {
    const cfg = structuredClone(f.config);
    const target = cfg.bindingPolicyBody.target;
    const app = target.containers[0]!;
    target.containers.push({ ...app, key: "other", roles: ["assets"], argv: ["other"] });
    app.mounts = [...app.mounts.filter(m => m.target !== runtime), ...mounts];
    await f.writeConfig(cfg);
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_native_runtime_mount_invalid/);
    await assert.rejects(lstat(cfg.directories.provisionStateDirectory), { code: "ENOENT" });
  }
  f.config.bindingPolicyBody.target.allowedWritableRoots = [runtime + "-other"];
  await f.writeConfig();
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_native_runtime_mount_invalid/);
  await assert.rejects(lstat(f.config.directories.provisionStateDirectory), { code: "ENOENT" });
});

test("end-to-end CLI flow: prepare, 10y ms window, external signing, systemd handoff, idempotent reuse", async (t) => {
  const f = await createProvisionFixture(t);
  const fixedNowMs = 1_765_800_000_000;

  // 1. Prepare writes signing requests, persists issuedAt once with 10-year ms window
  const prep = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-init-1",
    now: () => fixedNowMs,
  })) as {
    attemptId: string;
    issuerDigest: string;
    commitmentDigest: string;
    signingRequests: Record<string, string>;
  };
  assert.equal(prep.issuerDigest, f.issuer.issuerDigest);
  assert.notEqual(prep.commitmentDigest, prep.issuerDigest);
  assert(prep.signingRequests.bootstrap && prep.signingRequests["binding-policy"]);

  // Inspect generated binding-policy request: verify 10-year window in ms
  const bpReq = await readPrivateJSON<{ body: { issuedAt: number; expiresAt: number } }>(
    prep.signingRequests["binding-policy"]!,
  );
  assert.equal(bpReq.body.issuedAt, fixedNowMs);
  assert.equal(bpReq.body.expiresAt, fixedNowMs + TEN_YEAR_OWNER_WINDOW_SECONDS * 1_000);
  assert.equal(bpReq.body.expiresAt - bpReq.body.issuedAt, TEN_YEAR_OWNER_WINDOW_MS);

  // Also verify host admission default window helper and seconds-vs-ms refusal
  const adm = defaultHostAdmissionWindow({ issuedAt: fixedNowMs });
  assert.equal(adm.expiresAt, fixedNowMs + TEN_YEAR_OWNER_WINDOW_MS);
  assert.throws(() => defaultOwnerWindowMs(1_765_800_000), /web2_provision_owner_window_units_invalid/);

  // 2. Externally sign both requests (provisioning never manufactures signatures)
  const bootReq = await readPrivateJSON<{ body: unknown }>(prep.signingRequests.bootstrap!);
  const signedBoot = signRecord(bootReq.body, f.issuer.trust, f.issuer.privateKey);
  const signedBp = signRecord(bpReq.body, f.issuer.trust, f.issuer.privateKey);
  const bootSigFile = join(f.privateRoot, "signed-bootstrap.json");
  const bpSigFile = join(f.privateRoot, "signed-binding-policy.json");
  await writeFile(bootSigFile, canonical(signedBoot) + "\n", { mode: 0o600 });
  await writeFile(bpSigFile, canonical(signedBp) + "\n", { mode: 0o600 });

  // 3. Run CLI provision: succeeds, emits private systemd unit, reports staged enabled=false before admin install
  const out1: string[] = [];
  const res1 = await runWeb2HostProvisionCli(
    [
      "--config",
      f.configPath,
      "--action",
      "provision",
      "--attempt",
      "attempt-init-1",
      "--bootstrap-signature",
      bootSigFile,
      "--binding-policy-signature",
      bpSigFile,
    ],
    { stdout: (line) => out1.push(line) },
  );
  assert.equal(res1.ok, true);
  const parsed1 = JSON.parse(out1.join(""));
  assert.equal(parsed1.diagnostics.files.backend, "created");
  assert.equal(parsed1.diagnostics.files.runtimeProfile, "created");
  assert.equal(parsed1.diagnostics.files.localInstallation, "created");
  assert.equal(parsed1.diagnostics.files.receipt, "created");
  assert.equal(parsed1.diagnostics.temporaryAgentShutdown.confirmed, true);
  assert.equal(parsed1.diagnostics.systemdUnit.enabled, false);
  assert.equal(parsed1.readiness.ready, false);
  assert.deepEqual(parsed1.readiness.pendingReasons, ["systemd_unit_not_enabled"]);
  assert.equal(parsed1.diagnostics.systemdUnit.enablementScope, "staged");
  assert.equal(parsed1.diagnostics.systemdUnit.systemdExecuted, false);
  assert.equal(parsed1.diagnostics.systemdUnit.standardOutputSuppressed, true);

  // Verify emitted private unit prevents journald pairing-code capture
  const emittedText = await readFile(parsed1.diagnostics.systemdUnit.emittedUnitPath, "utf8");
  assert(emittedText.includes("StandardOutput=null"));
  assert(emittedText.includes("StandardError=journal"));
  assert(emittedText.includes("After=network-online.target docker.socket docker.service pirate-managed-key-agent.service"));
  assert(emittedText.includes("WantedBy=multi-user.target"));
  assert(emittedText.includes("web2-service-boot.ts"));

  // 4. Simulate privileged admin installing & enabling unit in staged /etc/systemd/system (relative symlink!)
  await mkdir(join(f.systemdRoot, "multi-user.target.wants"), { recursive: true, mode: 0o755 });
  const installedUnitPath = join(f.systemdRoot, "pirate-web2-fresh-host.service");
  const symlinkPath = join(f.systemdRoot, "multi-user.target.wants", "pirate-web2-fresh-host.service");
  await copyFile(parsed1.diagnostics.systemdUnit.emittedUnitPath, installedUnitPath);
  await chmod(installedUnitPath, 0o644);
  await symlink("../pirate-web2-fresh-host.service", symlinkPath);

  // 5. Idempotent rerun of provision with priorCommitment supplied on retry:
  // reuses all files + stable receipt, proves staged enablement
  f.config.priorCommitment = prep.commitmentDigest;
  await f.writeConfig(f.config);
  const out2: string[] = [];
  const res2 = await runWeb2HostProvisionCli(["--config", f.configPath, "--action", "provision"], {
    stdout: (line) => out2.push(line),
  });
  assert.equal(res2.ok, true);
  const parsed2 = JSON.parse(out2.join(""));
  assert.equal(parsed2.diagnostics.files.backend, "reused");
  assert.equal(parsed2.diagnostics.files.runtimeProfile, "reused");
  assert.equal(parsed2.diagnostics.files.localInstallation, "reused");
  assert.equal(parsed2.diagnostics.files.receipt, "reused");
  assert.equal(parsed2.diagnostics.priorCommitment, prep.commitmentDigest);
  assert.deepEqual(parsed2.diagnostics.reusedSignatures.sort(), ["binding-policy", "bootstrap"]);
  assert.equal(parsed2.diagnostics.systemdUnit.enabled, true);
  assert.equal(parsed2.readiness.ready, false);
  assert.deepEqual(parsed2.readiness.pendingReasons, ["systemd_unit_staged_only"]);
  assert.equal(parsed2.diagnostics.systemdUnit.enablementScope, "staged");
  assert.equal(parsed2.diagnostics.systemdUnit.systemdExecuted, false);
  assert.equal(parsed2.diagnostics.systemdUnit.userLingerUsed, false);
  assert.equal(parsed2.diagnostics.systemdUnit.emittedStatus, "reused");
  assert.deepEqual(parsed2.receipt, parsed1.receipt);

  // 6. Read-only status reports enabled staged systemd unit and confirmed temporary agent shutdown
  const out3: string[] = [];
  const res3 = await runWeb2HostProvisionCli(["--config", f.configPath, "--action", "status"], {
    stdout: (line) => out3.push(line),
  });
  assert.equal(res3.ok, true);
  const parsed3 = JSON.parse(out3.join(""));
  assert.equal(parsed3.systemdUnit.enabled, true);
  assert.equal(parsed3.systemdUnit.enablementScope, "staged");
  assert.equal(parsed3.temporaryAgentShutdown.confirmed, true);
  assert.equal(parsed3.readiness.ready, false);
  assert.deepEqual(parsed3.readiness.pendingReasons, [
    "status_read_only_reprovision_required",
    "systemd_unit_staged_only",
  ]);
});

test("durable resumable state preserves failed attempts, never manufactures signatures, and recovers signed-before-end", async (t) => {
  const f = await createProvisionFixture(t);
  const fixedNowMs = 1_765_800_100_000;
  f.config.bindingPolicyBody.issuedAt = fixedNowMs;
  f.config.bindingPolicyBody.expiresAt = fixedNowMs + TEN_YEAR_OWNER_WINDOW_MS;
  await f.writeConfig();

  // Missing signatures fail closed without manufacturing
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "provision", { attemptId: "attempt-missing", now: () => fixedNowMs }),
    /web2_provision_signature_required/,
  );
  const failedEnd = await readPrivateJSON<{ outcome: string; errorCode: string }>(
    join(f.config.directories.provisionStateDirectory, "attempts", "attempt-missing", "end-bootstrap.json"),
  );
  assert.equal(failedEnd.outcome, "failed");
  assert.equal(failedEnd.errorCode, "web2_provision_signature_required");

  // Attempt 2: valid bootstrap, bad binding-policy signature -> preserves failed attempt
  const wrongIssuer = makeEd25519Anchor("wrong-issuer");
  await assert.rejects(
    () =>
      runWeb2HostProvision(f.configPath, "provision", {
        attemptId: "attempt-partial",
        now: () => fixedNowMs,
        collectSignature: async (req) =>
          req.kind === "bootstrap"
            ? signRecord(req.body, f.issuer.trust, f.issuer.privateKey)
            : signRecord(req.body, wrongIssuer.trust, wrongIssuer.privateKey),
      }),
    /web2_provision_signature_invalid/,
  );

  // Verify attempt-missing and attempt-partial failed records remain untouched
  const partialFail = await readPrivateJSON<{ outcome: string; errorCode: string }>(
    join(f.config.directories.provisionStateDirectory, "attempts", "attempt-partial", "end-binding-policy.json"),
  );
  assert.equal(partialFail.outcome, "failed");

  // Simulate crash after writing signed-binding-policy.json before end-binding-policy.json
  const crashAttemptDir = join(f.config.directories.provisionStateDirectory, "attempts", "attempt-crash");
  await mkdir(crashAttemptDir, { mode: 0o700 });
  const commit = await readPrivateJSON<{ commitmentDigest: string }>(
    join(f.config.directories.provisionStateDirectory, "commitment.json"),
  );
  const bpBody = { ...f.config.bindingPolicyBody, issuedAt: fixedNowMs, expiresAt: fixedNowMs + TEN_YEAR_OWNER_WINDOW_MS };
  const signedBp = signRecord(bpBody, f.issuer.trust, f.issuer.privateKey);
  await writeFile(
    join(crashAttemptDir, "start-binding-policy.json"),
    canonical({
      schema: "pirate.web2-provision-signing-event/1",
      attemptId: "attempt-crash",
      kind: "binding-policy",
      phase: "start",
      at: fixedNowMs,
      issuerDigest: f.issuer.issuerDigest,
      commitmentDigest: commit.commitmentDigest,
      candidateDigest: canonicalDigest(bpBody),
    }) + "\n",
    { mode: 0o600 },
  );
  await writeFile(join(crashAttemptDir, "signed-binding-policy.json"), canonical(signedBp) + "\n", { mode: 0o600 });

  // Resume recovers interrupted signed-before-end safely and reuses both signatures without calling collectSignature
  let called = false;
  const recovered = (await runWeb2HostProvision(f.configPath, "provision", {
    now: () => fixedNowMs + 5000,
    collectSignature: async () => {
      called = true;
      return null;
    },
  })) as { diagnostics: { reusedSignatures: string[]; signingPairs: Array<{ attemptId: string; outcome: string }> } };
  assert.equal(called, false);
  assert.deepEqual(recovered.diagnostics.reusedSignatures.sort(), ["binding-policy", "bootstrap"]);
  assert(recovered.diagnostics.signingPairs.some((p) => p.attemptId === "attempt-missing" && p.outcome === "failed"));
  assert(recovered.diagnostics.signingPairs.some((p) => p.attemptId === "attempt-crash" && p.outcome === "signed"));
});

test("role identities, private dirs, TLS binding, issuer vs priorCommitment, and signing pair tampering fail closed", async (t) => {
  const f = await createProvisionFixture(t);

  // Duplicate role keyRef refused
  const dupRole = structuredClone(f.config);
  dupRole.roles.speech.keyRef = dupRole.roles.media.keyRef;
  await f.writeConfig(dupRole);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_role_key_ref_reused/);

  // Mismatched requiredRoles refused
  const badRoles = structuredClone(f.config);
  badRoles.roles.requiredRoles = ["application"];
  await f.writeConfig(badRoles);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_required_roles_mismatch/);

  // Issuer digest vs priorCommitment conflation refused
  const conflated = structuredClone(f.config);
  conflated.priorCommitment = f.issuer.issuerDigest;
  await f.writeConfig(conflated);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_provision_issuer_commitment_conflated/,
  );

  // Wrong issuerDigest refused
  const wrongIssuerDigest = structuredClone(f.config);
  wrongIssuerDigest.issuerDigest = "0".repeat(64);
  await f.writeConfig(wrongIssuerDigest);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_provision_issuer_digest_mismatch/,
  );

  // Missing graph.tls refused (no fallback)
  const noGraphTls = structuredClone(f.config);
  delete (noGraphTls.bindingPolicyBody.graph as { tls?: unknown }).tls;
  await f.writeConfig(noGraphTls);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_graph_tls_required/);

  // TLS CA digest mismatch refused
  const badTls = structuredClone(f.config);
  badTls.tls.canonicalIngressCaSha256 = "f".repeat(64);
  await f.writeConfig(badTls);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_tls_digest_mismatch/);

  // Loopback port conflict refused
  const badPorts = structuredClone(f.config);
  badPorts.runtime.innerPort = badPorts.runtime.frontPort;
  await f.writeConfig(badPorts);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_runtime_port_conflict/);

  // Binding directory mismatch vs graph.stateRoots.configuration refused
  const badBindDir = structuredClone(f.config);
  (badBindDir.bindingPolicyBody.graph.stateRoots as Record<string, string>).configuration = join(f.privateRoot, "other");
  await f.writeConfig(badBindDir);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_binding_dir_mismatch/);

  // Orphan signing end refused
  await f.writeConfig(f.config);
  await runWeb2HostProvision(f.configPath, "prepare", { attemptId: "attempt-ok", now: () => 1_765_800_000_000 });
  const orphanDir = join(f.config.directories.provisionStateDirectory, "attempts", "attempt-orphan");
  await mkdir(orphanDir, { mode: 0o700 });
  await writeFile(
    join(orphanDir, "end-bootstrap.json"),
    canonical({
      schema: "pirate.web2-provision-signing-event/1",
      attemptId: "attempt-orphan",
      kind: "bootstrap",
      phase: "end",
      at: 1_765_800_000_000,
      issuerDigest: f.issuer.issuerDigest,
      commitmentDigest: "1".repeat(64),
      candidateDigest: "2".repeat(64),
      outcome: "failed",
    }) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "status"), /web2_provision_signing_pair_invalid/);
});

test("temporary managed key agent shutdown confirmation and socket binding", async (t) => {
  const f = await createProvisionFixture(t);
  const sockPath = f.config.temporaryAgent!.socket;

  // Live listener refuses shutdown confirmation
  const live = createServer();
  await new Promise<void>((resolve) => live.listen(sockPath, resolve));
  t.after(() => new Promise<void>((resolve) => live.close(() => resolve())));
  await assert.rejects(
    () => confirmTemporaryAgentShutdown({ socket: sockPath }),
    /web2_provision_temporary_agent_still_running/,
  );

  // CLI override with arbitrary dead socket or disagreeing PID refused when config pins temporaryAgent
  await assert.rejects(
    () =>
      runWeb2HostProvision(f.configPath, "verify-shutdown", {
        temporaryAgent: { socket: join(f.keyAgentDir, "other.sock") },
      }),
    /web2_provision_temporary_agent_socket_mismatch/,
  );
  const pinnedPidCfg = structuredClone(f.config);
  pinnedPidCfg.temporaryAgent = { socket: sockPath, pid: 999991, startTicks: "12345" };
  await f.writeConfig(pinnedPidCfg);
  await assert.rejects(
    () =>
      runWeb2HostProvision(f.configPath, "verify-shutdown", {
        temporaryAgent: { pid: 999992, startTicks: "12345" },
      }),
    /web2_provision_temporary_agent_identity_mismatch/,
  );
  await f.writeConfig(f.config);

  await new Promise<void>((resolve) => live.close(() => resolve()));
  await unlink(sockPath).catch(() => {});

  // Real managed-key-channel.ts agent roundtrip + shutdown confirmation
  const leaseDir = join(f.privateRoot, "lease");
  const mediaKeyPath = join(f.privateRoot, "media-key.bin");
  const signingKeyPath = join(f.privateRoot, "ephemeral-sign.der");
  await mkdir(leaseDir, { mode: 0o700 });
  await writeFile(mediaKeyPath, randomBytes(32), { mode: 0o600 });
  await writeFile(signingKeyPath, f.issuer.privateKey, { mode: 0o600 });
  const { readlink } = await import("node:fs/promises");
  const pidNs = await readlink(`/proc/${process.pid}/ns/pid`);
  const lease = await acquireOperation(leaseDir, "op-temp-agent-check", f.config.installationId, { test: true }, pidNs);
  const authKey = await readFile(f.config.keyAuthenticationFile);
  const confirmation = await runTemporaryKeyAgentVerification({
    socket: sockPath,
    directory: f.keyAgentDir,
    installationId: f.config.installationId,
    authenticationKey: authKey,
    lease,
    keys: [{ ref: "media-vault-key", generation: 1, path: mediaKeyPath, bytes: 32 }],
    signingKeyFile: signingKeyPath,
    trust: f.issuer.trust,
    capturedRoots: [join(f.privateRoot, "state-roots")],
    probeKeyRef: { ref: "media-vault-key", generation: 1, bytes: 32 },
  });
  assert.equal(confirmation.confirmed, true);
  assert.equal(confirmation.socket, sockPath);
});

test("systemd validation rejects user linger, arbitrary temp roots, root user, unsafe argv, and CLI guards duplicate flags and redacts errors", async (t) => {
  const f = await createProvisionFixture(t);

  // Reject user systemd / linger paths
  const userCfg = structuredClone(f.config);
  userCfg.systemd!.systemDirectory = "/home/operator/.config/systemd/user";
  await f.writeConfig(userCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_provision_systemd_user_linger_refused/,
  );

  // Reject arbitrary temp dir without /etc/systemd/system suffix
  const arbCfg = structuredClone(f.config);
  arbCfg.systemd!.systemDirectory = join(f.root, "arbitrary-units");
  await f.writeConfig(arbCfg);
  await assert.rejects(() => runWeb2HostProvision(f.configPath, "prepare"), /web2_provision_systemd_root_invalid/);

  // Reject root user and malformed unit names (non-alphanumeric start or '..')
  assert.throws(
    () =>
      renderSystemdSystemUnit({
        installationId: f.config.installationId,
        unitName: "pirate-web2.service",
        serviceUser: "root",
        execStart: "/opt/node --import /opt/loader.mjs /opt/boot.ts /opt/cfg.json",
      }),
    /web2_provision_systemd_root_user_refused/,
  );
  for (const badUnit of [".hidden.service", "bad..unit.service"]) {
    assert.throws(
      () =>
        renderSystemdSystemUnit({
          installationId: f.config.installationId,
          unitName: badUnit,
          serviceUser: userInfo().username,
          execStart: "/opt/node --import /opt/loader.mjs /opt/boot.ts /opt/cfg.json",
        }),
      /web2_provision_systemd_unit_name_invalid/,
    );
  }

  // Reject unsafe argv characters
  assert.throws(
    () => resolveSystemdBootExecStart(f.config.bootstrapBody, "/var/lib/pirate/bad path/web2-local-installation.json"),
    /web2_provision_systemd_argv_unsafe/,
  );

  // Reject unit missing StandardOutput=null or containing injected line
  const validUnit = renderSystemdSystemUnit({
    installationId: f.config.installationId,
    unitName: "pirate-web2.service",
    serviceUser: userInfo().username,
    execStart: "/a --import /b /c /d",
  });
  assert.throws(
    () =>
      validateSystemdSystemUnit(validUnit + "ExecStartPost=/bin/true\n", {
        installationId: f.config.installationId,
        unitName: "pirate-web2.service",
        execStart: "/a --import /b /c /d",
        serviceUser: userInfo().username,
      }),
    /web2_provision_systemd_unit_content_mismatch/,
  );

  // CLI duplicate flag guard and incompatible option guard
  assert.throws(
    () => parseWeb2HostProvisionArgs(["--config", "/a", "--config", "/b", "--action", "status"]),
    /web2_provision_cli_duplicate_flag/,
  );
  assert.throws(
    () => parseWeb2HostProvisionArgs(["--config", "/a", "--action", "status", "--bootstrap-signature", "/s"]),
    /web2_provision_cli_incompatible_option/,
  );
  const parsedPidTicks = parseWeb2HostProvisionArgs([
    "--config",
    "/a",
    "--action",
    "verify-shutdown",
    "--temp-agent-pid",
    "4242",
    "--temp-agent-start-ticks",
    "9999",
  ]);
  assert.equal(parsedPidTicks.options.temporaryAgent?.pid, 4242);
  assert.equal(parsedPidTicks.options.temporaryAgent?.startTicks, "9999");

  // CLI error redaction never leaks secret paths or untrusted error messages
  assert.equal(redactCliError(new Error("ENOENT: /secret/private/path/token=123")), "web2_provision_failed");
  const errLines: string[] = [];
  const failed = await runWeb2HostProvisionCli(["--config", "/nonexistent/secret-path.json", "--action", "status"], {
    stderr: (line) => errLines.push(line),
  });
  assert.equal(failed.ok, false);
  assert(!errLines.join("").includes("/nonexistent/secret-path.json"));
});

test("telegram policy validation, 0700 stateRoot provisioning, and overlap/unwritable refusals", async (t) => {
  const f = await createProvisionFixture(t);
  const stateRootsDir = join(f.privateRoot, "state-roots");
  const telegramStateRoot = join(stateRootsDir, "telegram");

  // Disabled telegram policy remains unchanged and creates no telegram stateRoot
  const disabledCfg = structuredClone(f.config);
  disabledCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: false,
  };
  await f.writeConfig(disabledCfg);
  const disabledStatus = (await runWeb2HostProvision(f.configPath, "status")) as {
    directories: Record<string, string>;
  };
  assert.equal(disabledStatus.directories["stateRoot:telegram"], undefined);
  await assert.rejects(() => lstat(telegramStateRoot), /ENOENT/);

  // Invalid telegram policy (unknown field, non-HTTPS apiOrigin, and invalid schema) refused
  const unknownFieldCfg = structuredClone(f.config);
  unknownFieldCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
    extraField: "unexpected",
  } as unknown as Web2HostProvisionConfig["bindingPolicyBody"]["telegram"];
  await f.writeConfig(unknownFieldCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_telegram_policy_unknown_field:extraField/,
  );

  const nonHttpsOriginCfg = structuredClone(f.config);
  nonHttpsOriginCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
    apiOrigin: "http://telegram.example",
  };
  await f.writeConfig(nonHttpsOriginCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_telegram_api_origin_invalid/,
  );

  const invalidSchemaCfg = structuredClone(f.config);
  invalidSchemaCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/999",
    enabled: true,
  } as unknown as Web2HostProvisionConfig["bindingPolicyBody"]["telegram"];
  await f.writeConfig(invalidSchemaCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_telegram_policy_invalid/,
  );

  // Overlapping telegram.stateRoot refused against keyAgentDir, bootstrapBody.root, and checkedDirs
  for (const badStateRoot of [
    join(f.keyAgentDir, "telegram"),
    join(f.config.bootstrapBody.root, "telegram"),
    f.config.directories.wizardDirectory,
    join(stateRootsDir, "database", "telegram"),
  ]) {
    const overlapCfg = structuredClone(f.config);
    overlapCfg.bindingPolicyBody.telegram = {
      schema: "pirate.web2-telegram-policy/1",
      enabled: true,
      mode: "wizard-managed",
      stateRoot: badStateRoot,
    };
    await f.writeConfig(overlapCfg);
    await assert.rejects(
      () => runWeb2HostProvision(f.configPath, "prepare"),
      /web2_provision_directory_overlap_refused/,
    );
  }

  // Absent allowedWritableRoots fails closed when telegram.enabled is true
  const missingRootsCfg = structuredClone(f.config);
  delete (missingRootsCfg.bindingPolicyBody.target as unknown as { allowedWritableRoots?: unknown })
    .allowedWritableRoots;
  missingRootsCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
  };
  await f.writeConfig(missingRootsCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_provision_telegram_state_root_unwritable/,
  );

  // Unwritable telegram.stateRoot refused when target.allowedWritableRoots is present
  const unwritableCfg = structuredClone(f.config);
  (unwritableCfg.bindingPolicyBody.target as unknown as { allowedWritableRoots: string[] }).allowedWritableRoots = [
    stateRootsDir,
  ];
  unwritableCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: join(f.privateRoot, "outside-telegram"),
  };
  await f.writeConfig(unwritableCfg);
  await assert.rejects(
    () => runWeb2HostProvision(f.configPath, "prepare"),
    /web2_provision_telegram_state_root_unwritable/,
  );

  // Valid wizard-managed telegram.stateRoot covered by allowedWritableRoots created at 0700
  const validCfg = structuredClone(f.config);
  (validCfg.bindingPolicyBody.target as unknown as { allowedWritableRoots: string[] }).allowedWritableRoots = [
    stateRootsDir, f.config.directories.nativeRuntimeDirectory,
  ];
  validCfg.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
  };
  await f.writeConfig(validCfg);
  const statusBefore = (await runWeb2HostProvision(f.configPath, "status")) as {
    directories: Record<string, string>;
  };
  assert.equal(statusBefore.directories["stateRoot:telegram"], "missing");
  await assert.rejects(() => lstat(telegramStateRoot), /ENOENT/);

  await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-telegram-valid",
    now: () => 1_765_800_000_000,
  });
  const st = await lstat(telegramStateRoot);
  assert(st.isDirectory() && !st.isSymbolicLink());
  assert.equal(st.mode & 0o777, 0o700);

  const statusAfter = (await runWeb2HostProvision(f.configPath, "status")) as {
    directories: Record<string, string>;
  };
  assert.equal(statusAfter.directories["stateRoot:telegram"], "existing");
});

test("verifyCommunityTelegramSocket enforces private socket custody and listenCommunityTelegram replaces atomically", async (t) => {
  const dir = await mkdtemp(join(fixtureTempParent ?? tmpdir(), "tg-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const readbackKeyFile = join(dir, "readback.key");
  const sockPath = communityTelegramSocket(readbackKeyFile);

  // Missing socket refused
  await assert.rejects(() => verifyCommunityTelegramSocket(readbackKeyFile), /ENOENT/);

  // Non-socket file refused
  await writeFile(sockPath, "not-a-socket\n", { mode: 0o600 });
  await assert.rejects(
    () => verifyCommunityTelegramSocket(readbackKeyFile),
    /community_telegram_socket_required/,
  );
  await unlink(sockPath);

  // Live listener passes verification; atomic replacement survives closing prior listener
  const listener1 = await listenCommunityTelegram(
    readbackKeyFile,
    async () => new Response("one", { status: 200 }),
  );
  t.after(() => listener1.close().catch(() => {}));
  assert.equal(await verifyCommunityTelegramSocket(readbackKeyFile), sockPath);

  const listener2 = await listenCommunityTelegram(
    readbackKeyFile,
    async () => new Response("two", { status: 200 }),
  );
  t.after(() => listener2.close().catch(() => {}));
  await listener1.close();
  assert.equal(await verifyCommunityTelegramSocket(readbackKeyFile), sockPath);

  const reply = await fetchCommunityTelegramSocket(
    sockPath,
    new Request("https://telegram.internal/v1/health", { method: "GET" }),
  );
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), "two");

  // Loose socket mode refused
  await chmod(sockPath, 0o644);
  await assert.rejects(
    () => verifyCommunityTelegramSocket(readbackKeyFile),
    /community_telegram_socket_mode_invalid:644/,
  );
  await chmod(sockPath, 0o600);
  await listener2.close();
});

test("waitForCommunityTelegramSocket bounded wait and custody fail-fast", async (t) => {
  const dir = await mkdtemp(join(fixtureTempParent ?? tmpdir(), "tgw-"));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));

  const readbackKeyFile = join(dir, "readback.key");
  const sockPath = communityTelegramSocket(readbackKeyFile);

  // (a) Absent socket appearing after 150ms passes once live listener responds 404 (disconnected)
  let delayed404: Awaited<ReturnType<typeof listenCommunityTelegram>> | undefined;
  const timer404 = setTimeout(() => {
    void listenCommunityTelegram(readbackKeyFile, async (req) => {
      assert.equal(new URL(req.url).pathname, "/v1/active");
      return new Response("disconnected", { status: 404 });
    }).then((listener) => {
      delayed404 = listener;
    });
  }, 150);
  t.after(async () => {
    clearTimeout(timer404);
    await delayed404?.close().catch(() => {});
  });
  const waited404 = await waitForCommunityTelegramSocket(readbackKeyFile, {
    timeoutMs: 2_000,
    intervalMs: 25,
  });
  assert.equal(waited404, sockPath);
  assert(delayed404);

  // (b) Stale dead socket left on disk after listener close is NOT accepted and times out if unreplaced
  await delayed404.close();
  delayed404 = undefined;
  assert((await lstat(sockPath)).isSocket(), "expected stale dead socket file on disk");
  await assert.rejects(
    () =>
      waitForCommunityTelegramSocket(readbackKeyFile, {
        timeoutMs: 200,
        intervalMs: 25,
      }),
    /community_telegram_socket_required/,
  );

  // Stale dead socket passes once atomically replaced by listenCommunityTelegram responding 200
  let replacement200: Awaited<ReturnType<typeof listenCommunityTelegram>> | undefined;
  const timer200 = setTimeout(() => {
    void listenCommunityTelegram(readbackKeyFile, async (req) => {
      assert.equal(new URL(req.url).pathname, "/v1/active");
      return new Response("connected", { status: 200 });
    }).then((listener) => {
      replacement200 = listener;
    });
  }, 100);
  t.after(async () => {
    clearTimeout(timer200);
    await replacement200?.close().catch(() => {});
  });
  const waited200 = await waitForCommunityTelegramSocket(readbackKeyFile, {
    timeoutMs: 2_000,
    intervalMs: 25,
  });
  assert.equal(waited200, sockPath);
  assert(replacement200);

  // (c) Loose 0644 socket fails IMMEDIATELY (< 150ms, well below 2000ms timeout)
  await chmod(sockPath, 0o644);
  const tMode = Date.now();
  await assert.rejects(
    () =>
      waitForCommunityTelegramSocket(readbackKeyFile, {
        timeoutMs: 2_000,
        intervalMs: 50,
      }),
    /community_telegram_socket_mode_invalid:644/,
  );
  assert(Date.now() - tMode < 150, "loose socket mode must fail immediately without waiting");
  await chmod(sockPath, 0o600);
  await replacement200.close();
  replacement200 = undefined;
  await unlink(sockPath);

  // Regular file at socket path fails IMMEDIATELY (< 150ms)
  await writeFile(sockPath, "regular-file\n", { mode: 0o600 });
  const tFile = Date.now();
  await assert.rejects(
    () =>
      waitForCommunityTelegramSocket(readbackKeyFile, {
        timeoutMs: 2_000,
        intervalMs: 50,
      }),
    /community_telegram_socket_required/,
  );
  assert(Date.now() - tFile < 150, "regular file at socket path must fail immediately without waiting");
  await unlink(sockPath);

  // Symlink at socket path fails IMMEDIATELY (< 150ms)
  await symlink(join(dir, "dangling.sock"), sockPath);
  const tSym = Date.now();
  await assert.rejects(
    () =>
      waitForCommunityTelegramSocket(readbackKeyFile, {
        timeoutMs: 2_000,
        intervalMs: 50,
      }),
    /community_telegram_socket_required/,
  );
  assert(Date.now() - tSym < 150, "symlink at socket path must fail immediately without waiting");
  await unlink(sockPath);

  // Non-0700 parent directory fails IMMEDIATELY (< 150ms)
  await chmod(dir, 0o755);
  const tDir = Date.now();
  await assert.rejects(
    () =>
      waitForCommunityTelegramSocket(readbackKeyFile, {
        timeoutMs: 2_000,
        intervalMs: 50,
      }),
    /backend_private_directory_required/,
  );
  assert(Date.now() - tDir < 150, "non-0700 parent directory must fail immediately without waiting");
  await chmod(dir, 0o700);
});

test("Bee pack stages the signed client without enabling Live, reuses bytes and rejects drift", async t => {
  const f = await createProvisionFixture(t);
  const p = f.config.bindingPolicyBody;
  const communityKey = ("0x" + "4".repeat(64)) as `0x${string}`;
  p.preassignedCommunityKey = communityKey;
  Object.assign(p.graph, { applicationBindings: [], actors: [], secretBindings: [],
    allowedOrigins: ["https://writer.invalid"] });
  p.live = { schema: "pirate.web2-live-policy/1", enabled: false };
  p.liveClient = {
    schema: "pirate.local-bee-client/1", payment: "required", mode: "light", version: "2.8.5",
    binarySha256: "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd",
    chainId: 100, community: directoryInstanceId(6343, communityKey),
    hostWallet: "0x" + "1".repeat(40), owner: "0x" + "2".repeat(40),
    writer: "https://writer.invalid", gateway: "https://media.invalid",
    checkPeerSha256: "a".repeat(64), identityManifestSha256: "b".repeat(64),
  };
  // Model the already imported inventory in the existing issuer fixture.
  // The paired shipment test separately exercises the actual transport.
  const binarySource = process.env.PIRATE_TEST_BEE_BINARY;
  if (binarySource) {
    const boot = JSON.stringify(f.config.bootstrapBody) + "\n";
    const item = (s: string) => ({ size: Buffer.byteLength(s), sha256: createHash("sha256").update(s).digest("hex") });
    const inventory = JSON.stringify({ schema: "pirate.web2-release-shipment/2", files: {
      "bootstrap-body.json": item(boot), "image.tar": item("fixture image"),
      "release-build-manifest.json": item("fixture manifest"), "release-primary.tar": item("fixture archive"),
      "web2-release-shipment-cli.py": item("fixture receiver"),
      "bee-2.8.5-linux-amd64": { size: (await lstat(binarySource)).size, sha256: p.liveClient.binarySha256 },
    } }) + "\n";
    const shipmentSha256 = item(inventory).sha256;
    const dir = join(f.root, "bee-shipment-" + shipmentSha256);
    await mkdir(dir, { mode: 0o700 });
    await writeFile(join(dir, "shipment.json"), inventory, { mode: 0o600 });
    await writeFile(join(dir, "bootstrap-body.json"), boot, { mode: 0o600 });
    await stageBeePayload(binarySource, dir);
    Object.assign(p.liveClient, { shipmentSha256 });
  }
  const valid = structuredClone(p);
  for (const delta of [
    { payment: "optional" }, { mode: "full" }, { chainId: 6343 }, { version: "latest" },
    { binarySha256: "a".repeat(64) }, { owner: p.liveClient.hostWallet }, { community: "0x" + "2".repeat(64) },
    { checkPeerSha256: "0".repeat(64) }, { writer: "http://127.0.0.1:1633" },
    { writer: "https://unlisted.invalid" }, { gateway: p.origin }, { swap: true },
    { postageBatchId: "c".repeat(64) }, { stateRoot: "/tmp" },
  ]) {
    const bad = structuredClone(valid);
    Object.assign(bad.liveClient!, delta);
    await f.writeConfig({ ...f.config, bindingPolicyBody: bad });
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /web2_bee_/);
  }
  await assert.rejects(lstat(f.config.directories.provisionStateDirectory), { code: "ENOENT" });
  for (const shipmentSha256 of [null, "", "0".repeat(64), "a".repeat(64)]) {
    const unshipped = structuredClone(valid);
    Object.assign(unshipped.liveClient!, { shipmentSha256 });
    await f.writeConfig({ ...f.config, bindingPolicyBody: unshipped });
    await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"),
      /web2_bee_shipment/);
  }
  await assert.rejects(lstat(f.config.directories.provisionStateDirectory), { code: "ENOENT" });
  const mixed = structuredClone(valid);
  mixed.live = { schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: p.liveClient.hostWallet,
    swarmNodeUrl: p.liveClient.writer, swarmGatewayUrl: p.liveClient.gateway,
    feedKeyFile: "/fixture/feed", postageBatchId: "a".repeat(64) };
  await f.writeConfig({ ...f.config, bindingPolicyBody: mixed });
  await assert.rejects(runWeb2HostProvision(f.configPath, "prepare"), /web2_bee_mixed/);
  await f.writeConfig();
  const prep = await runWeb2HostProvision(f.configPath, "prepare", { attemptId: "bee-pack" }) as {
    signingRequests: Record<string,string>;
  };
  const request = await readPrivateJSON<{body:typeof p}>(prep.signingRequests["binding-policy"]!);
  assert.deepEqual(request.body.liveClient, valid.liveClient);
  const result = await runWeb2HostProvision(f.configPath, "provision", {
    attemptId: "bee-pack",
    collectSignature: async req => signRecord(req.body, f.issuer.trust, f.issuer.privateKey),
  }) as { receipt: {beePackDigest:string;bindingPolicyRecordDigest:string};
    diagnostics: { paths: { beePack:string }; files:{beePack:string} } };
  const path = result.diagnostics.paths.beePack;
  assert.equal(result.diagnostics.files.beePack, "created");
  assert.equal((await lstat(path)).mode & 0o077, 0);
  const pack = await readPrivateJSON<BeePack>(path);
  assert.equal(canonicalDigest(pack), result.receipt.beePackDigest);
  assert.equal(pack.policyDigest, result.receipt.bindingPolicyRecordDigest);
  assert.equal(pack.checkoutEnabled, false);
  assert.equal(pack.canGoLive, false);
  assert.equal(pack.activation, "staged-only");
  assert.equal(pack.executable.sha256, valid.liveClient!.binarySha256);
  assert.equal(pack.state.owner, valid.liveClient!.owner);
  assert.equal(pack.state.identityManifestSha256, "b".repeat(64));
  assert.deepEqual(pack.state, beeState({ ...valid, generation: valid.generation + 1 }));
  assert.deepEqual(pack.interface.methods, ["GET"]);
  assert.equal(pack.interface.origin, "https://writer.invalid");
  assert.equal(pack.interface.authentication, "mutual-tls");
  assert.equal(pack.interface.checkPeerSha256, "a".repeat(64));
  assert.deepEqual(pack.executable.argv, [
    "start", "--node-mode=light", "--mainnet=true", "--network-id=1",
    "--swap-enable=false", "--chequebook-enable=false", "--swap-initial-deposit=0",
    "--storage-incentives-enable=false", "--api-addr=127.0.0.1:1633",
    "--p2p-addr=:1634", "--blockchain-rpc-endpoint=http://127.0.0.1:18545",
    "--data-dir=" + pack.state.root, "--password-file=/run/credentials/bee.password",
  ]);
  const peer = { authorized: true, certificateSha256: "a".repeat(64) };
  assert.equal(beeCheckPath(pack, peer, "GET", "/health"), "/health");
  for (const [method, target] of [["POST","/stamps"],["GET","/stamps"],["GET","/wallet"],
    ["GET","/health?x"],["GET","//example.invalid"],["GET","/../health"],["GET","/bzz/"]])
    assert.throws(() => beeCheckPath(pack, peer, method!, target!));
  assert.throws(() => beeCheckPath(pack, { ...peer, authorized: false }, "GET", "/health"));
  assert.throws(() => beeCheckPath(pack, { ...peer, certificateSha256: "c".repeat(64) }, "GET", "/health"));
  const repeated = await runWeb2HostProvision(f.configPath, "provision") as typeof result;
  assert.equal(repeated.diagnostics.files.beePack, "reused");
  assert.equal(repeated.receipt.beePackDigest, result.receipt.beePackDigest);
  if (binarySource) {
    const cut = request.body.liveClient!.shipmentSha256;
    assert.match(cut!, /^[a-f0-9]{64}$/);
    assert.equal(pack.shipmentSha256, cut);
    const bin = join(f.root, "bee-shipment-" + cut, "bee-2.8.5-linux-amd64");
    await chmod(bin, 0o500);
    await assert.rejects(runWeb2HostProvision(f.configPath, "provision"), /web2_bee_shipment_unverified/);
    await chmod(bin, 0o400);
    t.diagnostic(JSON.stringify({ signedBeeShipment: cut, policyDigest: pack.policyDigest }));
  }
  await writeFile(path, "{}\n");
  await assert.rejects(runWeb2HostProvision(f.configPath, "provision"), /existing_material_mismatch/);
});

test("Bee pack continuity forbids silent activation, owner replacement and removal", () => {
  const c = {
    schema: "pirate.local-bee-client/1", payment: "required", mode: "light", version: "2.8.5",
    binarySha256: "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd",
    chainId: 100, community: "0x" + "4".repeat(64),
    owner: "0x" + "2".repeat(40), hostWallet: "0x" + "1".repeat(40),
    writer: "https://writer.invalid", gateway: "https://media.invalid",
    checkPeerSha256: "a".repeat(64), identityManifestSha256: "b".repeat(64),
  } as const;
  assertBeeContinuity(undefined, undefined);
  assertBeeContinuity(c, structuredClone(c));
  const shipped = { ...c, shipmentSha256: "f".repeat(64) };
  assert.throws(() => assertBeeContinuity(shipped, c));
  assert.throws(() => assertBeeContinuity(shipped, { ...shipped, shipmentSha256: "d".repeat(64) }));
  assert.throws(() => assertBeeContinuity(undefined, c));
  assert.throws(() => assertBeeContinuity(c, undefined));
  assert.throws(() => assertBeeContinuity(c, { ...c, owner: "0x" + "5".repeat(40) }));
  assert.throws(() => assertBeeContinuity(c, { ...c, identityManifestSha256: "e".repeat(64) }));
});

test("Bee payload staging refuses unpinned and aliased source bytes without creating the package", async t => {
  const root = await mkdtemp(join(fixtureTempParent ?? tmpdir(), "bee-bin-"));
  t.after(async () => { await rm(root, { recursive: true, force: true }); });
  const input = join(root, "input");
  await writeFile(input, "not the pinned executable", { mode: 0o600 });
  await assert.rejects(stageBeePayload(input, root), /web2_bee_payload_digest/);
  await symlink(input, join(root, "alias"));
  await assert.rejects(stageBeePayload(join(root, "alias"), root), /backend_file_not_canonical/);
  await assert.rejects(lstat(join(root, "bee-2.8.5-linux-amd64")), { code: "ENOENT" });
});
