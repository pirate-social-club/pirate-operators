import assert from "node:assert/strict";
import { provisionApplication, provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { createHash, createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { canonical } from "../packages/community/common.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { directoryV3Build } from "../packages/community/web2-directory.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import {
  runWeb2HostProvision,
  TEN_YEAR_OWNER_WINDOW_MS,
  type Web2HostProvisionConfig,
} from "../deploy/linux/web2-host-provision.ts";
import {
  initWeb2HostIssuer,
  readWeb2HostIssuerPublic,
  signWeb2HostProvisionAttempt,
} from "../deploy/linux/web2-host-issuer.ts";
import {
  parseWeb2HostIssuerArgs,
  redactIssuerCliError,
  runWeb2HostIssuerCli,
} from "../deploy/linux/web2-host-issuer-cli.ts";

const SHA = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

function minimalPolicyDoc() {
  return policyDocument({
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "pilot-issuer-test",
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

async function createIssuerAndHostFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "i-"));
  await chmod(root, 0o700);
  const releaseRoot = join(root, "r");
  t.after(async () => {
    await thawTree(releaseRoot).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const issuerDir = join(root, "iss");
  const managedIssuerDir = join(root, "miss");
  const hostRoot = join(root, "h");
  const keyAgentDir = join(root, "k");
  const outDir = join(root, "out");
  for (const dir of [hostRoot, keyAgentDir, outDir]) {
    await mkdir(dir, { mode: 0o700 });
  }

  const issuerPub = await initWeb2HostIssuer({
    issuerDir,
    keyId: "host-issuer-row4",
    excludeRoots: [hostRoot, releaseRoot, keyAgentDir],
  });
  const managedPub = await initWeb2HostIssuer({
    issuerDir: managedIssuerDir,
    keyId: "managed-inputs-row4",
    excludeRoots: [hostRoot, releaseRoot, keyAgentDir, issuerDir],
  });

  const bootstrapBody = await createImmutableReleaseTree(releaseRoot);
  const tlsDir = join(hostRoot, "tls");
  const stateRootsDir = join(hostRoot, "sr");
  const bindingDirectory = join(hostRoot, "bind");
  const nativeRuntimeDirectory = await provisionRuntime(t);
  for (const dir of [tlsDir, stateRootsDir, bindingDirectory]) {
    await mkdir(dir, { mode: 0o700 });
  }
  const keyAuthFile = join(hostRoot, "auth.bin");
  await writeFile(keyAuthFile, randomBytes(32), { mode: 0o600 });

  const upstreamCaFile = join(tlsDir, "up.pem");
  const canonicalCaFile = join(tlsDir, "can.pem");
  const serverCertFile = join(tlsDir, "srv.pem");
  const serverKeyFile = join(tlsDir, "srv.key");
  const ingressExec = join(tlsDir, "caddy");
  await writeFile(upstreamCaFile, "-----BEGIN CERTIFICATE-----\nCA1\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(canonicalCaFile, "-----BEGIN CERTIFICATE-----\nCA2\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(serverCertFile, "-----BEGIN CERTIFICATE-----\nSRV\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  await writeFile(serverKeyFile, "EPHEMERAL-TLS-KEY\n", { mode: 0o600 });
  await writeFile(ingressExec, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const upstreamCaSha256 = SHA(await readFile(upstreamCaFile));
  const canonicalCaSha256 = SHA(await readFile(canonicalCaFile));
  const ingressExecutableSha256 = SHA(await readFile(ingressExec));
  const installationId = "inst-row4-01";

  const config: Web2HostProvisionConfig = {
    schema: "pirate.linux-web2-host-provision/1",
    installationId,
    issuerDigest: issuerPub.issuerDigest,
    trust: issuerPub.trust,
    managedInputsTrust: managedPub.trust,
    roles: {
      requiredRoles: ["application", "queue", "maintenance"],
      media: { keyRef: "media-key", keyGeneration: 1 },
      speech: { keyRef: "speech-key", keyGeneration: 1 },
      publisherCustody: {
        keyReference: "pub-key",
        generation: 1,
        publisher: "0x5555555555555555555555555555555555555555",
      },
    },
    directories: {
      serviceDirectory: join(hostRoot, "svc"),
      controlDirectory: join(hostRoot, "ctl"),
      wizardDirectory: join(hostRoot, "wiz"),
      pairingNonceDirectory: join(hostRoot, "nonce"),
      bindingDirectory,
      nativeRuntimeDirectory,
      web2SigningDirectory: join(hostRoot, "w2s"),
      provisionStateDirectory: join(hostRoot, "pstate"),
    },
    keyAuthenticationFile: keyAuthFile,
    keyAgentSocket: join(keyAgentDir, "a"),
    managedInputsFile: join(hostRoot, "svc", "service-secrets", "managed-inputs.json"),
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
    runtime: { frontPort: 19501, innerPort: 19502 },
    wizard: {
      notice: "Row 4 synthetic test",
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
      hostFingerprint: "host-fp-row4",
      graph: {
        installationId,
        durableScope: "d".repeat(64),
        releaseRoot,
        requiredRoles: ["application", "queue", "maintenance"],
        applicationBindings: [], secretBindings: [], actors: [],
        tls: { certificateFile: serverCertFile, keyFile: serverKeyFile },
        stateRoots: {
          configuration: bindingDirectory,
          database: join(stateRootsDir, "db"),
          objects: join(stateRootsDir, "obj"),
          jobs: join(stateRootsDir, "jobs"),
          scheduler: join(stateRootsDir, "sched"),
          readiness: join(stateRootsDir, "ready"),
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
        configurationFile: join(hostRoot, "ingress.caddy"),
        dataDirectory: join(hostRoot, "ingress-data"),
        httpPort: 8080,
        httpsPort: 8443,
        tls: { kind: "local-fixture-ca" },
      },
      publisherCustody: {
        keyReference: "pub-key",
        generation: 1,
        publisher: "0x5555555555555555555555555555555555555555",
      },
      currentAdmissionFile: join(bindingDirectory, "current-admission.json"),
      bindingDirectory,
      nativeRuntimeDirectory,
    },
    temporaryAgent: { socket: join(keyAgentDir, "t") },
  };

  const configPath = join(hostRoot, "host-provision.json");
  await writeFile(configPath, canonical(config) + "\n", { mode: 0o600 });

  return { root, issuerDir, hostRoot, outDir, issuerPub, config, configPath };
}

test("init and public enforce private 0700/0600 custody, root disjointness, no overwrites, and never expose private bytes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "i-"));
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const captured = join(root, "captured");
  await mkdir(captured, { mode: 0o700 });

  // Refuse empty excludeRoots at init
  await assert.rejects(
    () => initWeb2HostIssuer({ issuerDir: join(root, "no-excl"), keyId: "bad-no-excl", excludeRoots: [] }),
    /web2_issuer_exclude_roots_required/,
  );

  // Refuse trailing slash path bypass
  await assert.rejects(
    () => initWeb2HostIssuer({ issuerDir: join(root, "trail") + "/", keyId: "bad-trail", excludeRoots: [captured] }),
    /web2_issuer_path_invalid/,
  );

  // Refuse issuerDir overlapping an excluded root or symlink alias before creating any key
  await assert.rejects(
    () =>
      initWeb2HostIssuer({
        issuerDir: join(captured, "nested-issuer"),
        keyId: "bad-overlap",
        excludeRoots: [captured],
      }),
    /web2_issuer_directory_overlap_refused/,
  );
  const alias = join(root, "captured-alias");
  await symlink(captured, alias);
  await assert.rejects(
    () =>
      initWeb2HostIssuer({
        issuerDir: join(alias, "via-alias"),
        keyId: "bad-alias",
        excludeRoots: [captured],
      }),
    /web2_issuer_directory_overlap_refused/,
  );

  // Refuse non-0700 existing directory (both 0755 and 0500)
  const looseDir = join(root, "loose");
  await mkdir(looseDir, { mode: 0o755 });
  await chmod(looseDir, 0o755);
  await assert.rejects(
    () => initWeb2HostIssuer({ issuerDir: looseDir, keyId: "loose-id", excludeRoots: [captured] }),
    /backend_private_directory_required/,
  );
  const roDir = join(root, "ro-dir");
  await mkdir(roDir, { mode: 0o500 });
  t.after(() => chmod(roDir, 0o700).catch(() => {}));
  await assert.rejects(
    () => initWeb2HostIssuer({ issuerDir: roDir, keyId: "ro-id", excludeRoots: [captured] }),
    /web2_issuer_directory_mode_invalid/,
  );

  // Init via CLI and verify public output never exposes private key bytes
  const issuerDir = join(root, "iss");
  const initOut: string[] = [];
  const initRes = await runWeb2HostIssuerCli(
    ["--action", "init", "--issuer-dir", issuerDir, "--key-id", "issuer-cli-1", "--exclude-root", captured],
    { stdout: (line) => initOut.push(line) },
  );
  assert.equal(initRes.ok, true);
  // Verify exact file modes: 0700 dir, 0600 DER PKCS8 private key, 0600 public metadata
  const dirStat = await lstat(issuerDir);
  assert.equal(dirStat.mode & 0o777, 0o700);
  const keyStat = await lstat(join(issuerDir, "issuer-ed25519.pkcs8.der"));
  assert.equal(keyStat.mode & 0o777, 0o600);
  const keyBytesBefore = await readFile(join(issuerDir, "issuer-ed25519.pkcs8.der"));

  // A valid Base64 public key can contain "der". Compare every byte without logging unexpected output.
  const key = createPrivateKey({ key: keyBytesBefore, format: "der", type: "pkcs8" });
  assert.equal(key.asymmetricKeyType, "ed25519");
  const trust = {
    keyId: "issuer-cli-1",
    spki: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
  };
  const expectedOutput = JSON.stringify({
    schema: "pirate.web2-host-issuer-public/1",
    trust,
    issuerDigest: canonicalPublicKeyIdentity(trust),
  }) + "\n";
  assert(initOut.join("") === expectedOutput, "issuer_init_public_output_mismatch");
  const initJson = JSON.parse(initOut.join(""));
  assert.equal(initJson.trust.keyId, "issuer-cli-1");
  assert.equal(initJson.issuerDigest, canonicalPublicKeyIdentity(initJson.trust));

  // Re-init refuses without overwriting private key
  await assert.rejects(
    () => initWeb2HostIssuer({ issuerDir, keyId: "issuer-cli-2", excludeRoots: [captured] }),
    /web2_issuer_already_initialized/,
  );
  assert((await readFile(join(issuerDir, "issuer-ed25519.pkcs8.der"))).equals(keyBytesBefore));

  // Public CLI matches exact trust and issuerDigest
  const pubOut: string[] = [];
  const pubRes = await runWeb2HostIssuerCli(["--action", "public", "--issuer-dir", issuerDir], {
    stdout: (line) => pubOut.push(line),
  });
  assert.equal(pubRes.ok, true);
  assert(pubOut.join("") === expectedOutput, "issuer_public_output_mismatch");
  const pubJson = JSON.parse(pubOut.join(""));
  assert.deepEqual(pubJson.trust, initJson.trust);
  assert.equal(pubJson.issuerDigest, initJson.issuerDigest);
  assert.deepEqual(await readWeb2HostIssuerPublic(issuerDir), {
    schema: "pirate.web2-host-issuer-public/1",
    trust: initJson.trust,
    issuerDigest: initJson.issuerDigest,
  });

  // Reject non-canonical SPKI encoding before printing
  const pubPath = join(issuerDir, "issuer-public.json");
  const origPub = await readFile(pubPath);
  const nonCanonical = {
    schema: "pirate.web2-host-issuer-public/1",
    trust: { keyId: initJson.trust.keyId, spki: initJson.trust.spki + "\n" },
    issuerDigest: initJson.issuerDigest,
  };
  await writeFile(pubPath, canonical(nonCanonical) + "\n", { mode: 0o600 });
  await assert.rejects(() => readWeb2HostIssuerPublic(issuerDir), /web2_issuer_public_invalid/);
  await writeFile(pubPath, origPub, { mode: 0o600 });
});

test("real #230 integration: prepare -> issuer sign (with interrupted reuse) -> provision -> idempotent reuse", async (t) => {
  const f = await createIssuerAndHostFixture(t);

  // 1. #230 prepare (use active nowMs so window is live)
  const fixedNowMs = Date.now() - 1_000;
  const prep = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-row4-1",
    now: () => fixedNowMs,
  })) as { attemptId: string; commitmentDigest: string; issuerDigest: string };
  assert.equal(prep.issuerDigest, f.issuerPub.issuerDigest);

  const bootOut = join(f.outDir, "bootstrap-signed.json");
  const bpOut = join(f.outDir, "binding-policy-signed.json");

  // 2. Sign via CLI with explicit admission (provision-config + attempt + independent commitment)
  const signOut: string[] = [];
  const signRes = await runWeb2HostIssuerCli(
    [
      "--action",
      "sign",
      "--issuer-dir",
      f.issuerDir,
      "--provision-config",
      f.configPath,
      "--attempt",
      "attempt-row4-1",
      "--commitment",
      prep.commitmentDigest,
      "--bootstrap-out",
      bootOut,
      "--binding-policy-out",
      bpOut,
    ],
    { stdout: (line) => signOut.push(line) },
  );
  assert.equal(signRes.ok, true);
  const signJson = JSON.parse(signOut.join(""));
  assert.equal(signJson.files.bootstrap, "created");
  assert.equal(signJson.files.bindingPolicy, "created");

  // Verify signed records wrap raw bodies (not request wrappers) and verifyRecord passes
  const signedBoot = await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(bootOut);
  const signedBp = await readPrivateJSON<SignedRecord<{ schema: string; issuedAt: number; expiresAt: number }>>(bpOut);
  assert.equal(verifyRecord(signedBoot, f.issuerPub.trust).schema, "pirate.linux-web2-bootstrap-release/1");
  const verifiedBp = verifyRecord(signedBp, f.issuerPub.trust);
  assert.equal(verifiedBp.schema, "pirate.web2-runtime-binding-policy/1");
  assert.equal(verifiedBp.issuedAt, fixedNowMs);
  assert.equal(verifiedBp.expiresAt, fixedNowMs + TEN_YEAR_OWNER_WINDOW_MS);

  // 3. Interrupted sign recovery: remove second output, re-run sign -> reuses first, creates second
  await rm(bpOut);
  const resumed = await signWeb2HostProvisionAttempt({
    issuerDir: f.issuerDir,
    provisionConfigFile: f.configPath,
    attemptId: "attempt-row4-1",
    expectedCommitmentDigest: prep.commitmentDigest,
    bootstrapOutFile: bootOut,
    bindingPolicyOutFile: bpOut,
  });
  assert.equal(resumed.files.bootstrap, "reused");
  assert.equal(resumed.files.bindingPolicy, "created");

  // 4. Feed signed outputs into real #230 provision
  const prov1 = (await runWeb2HostProvision(f.configPath, "provision", {
    attemptId: "attempt-row4-1",
    bootstrapSignatureFile: bootOut,
    bindingPolicySignatureFile: bpOut,
    now: () => fixedNowMs + 1000,
  })) as {
    receipt: { commitmentDigest: string; issuerDigest: string };
    diagnostics: { files: Record<string, string> };
  };
  assert.equal(prov1.receipt.commitmentDigest, prep.commitmentDigest);
  assert.equal(prov1.receipt.issuerDigest, f.issuerPub.issuerDigest);
  assert.equal(prov1.diagnostics.files.backend, "created");
  assert.equal(prov1.diagnostics.files.localInstallation, "created");

  // 5. After #230 provision closes the attempt, re-signing the closed attempt is refused
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-row4-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: join(f.outDir, "b2.json"),
        bindingPolicyOutFile: join(f.outDir, "p2.json"),
      }),
    /web2_issuer_attempt_already_closed/,
  );
});

test("partial retry: #230 accepts bootstrap and refuses policy -> next prepare/sign reuses bootstrap without re-signing", async (t) => {
  const f = await createIssuerAndHostFixture(t);
  const fixedNowMs = Date.now() - 1_000;

  // Attempt 1: prepare both, sign both, feed valid bootstrap + invalid binding-policy to #230 provision
  const prep1 = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-p1",
    now: () => fixedNowMs,
  })) as { commitmentDigest: string };
  const bootOut = join(f.outDir, "boot.json");
  const bpOut1 = join(f.outDir, "bp1.json");
  await signWeb2HostProvisionAttempt({
    issuerDir: f.issuerDir,
    provisionConfigFile: f.configPath,
    attemptId: "attempt-p1",
    expectedCommitmentDigest: prep1.commitmentDigest,
    bootstrapOutFile: bootOut,
    bindingPolicyOutFile: bpOut1,
    now: () => fixedNowMs + 1000,
  });
  const badBpFile = join(f.outDir, "bad-bp.json");
  await writeFile(badBpFile, '{"schema":"pirate.local-signed-record/1","keyId":"wrong","body":{},"signature":"bad"}\n', {
    mode: 0o600,
  });
  await assert.rejects(
    () =>
      runWeb2HostProvision(f.configPath, "provision", {
        attemptId: "attempt-p1",
        bootstrapSignatureFile: bootOut,
        bindingPolicySignatureFile: badBpFile,
        now: () => fixedNowMs + 2000,
      }),
    /web2_provision_signature_invalid/,
  );

  // Attempt 2: #230 prepare writes ONLY request-binding-policy / start-binding-policy (bootstrap reusable)
  const prep2 = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-p2",
    now: () => fixedNowMs + 3000,
  })) as { reusedSignatures: string[]; signingRequests: Record<string, string> };
  assert.deepEqual(prep2.reusedSignatures, ["bootstrap"]);
  assert.equal(prep2.signingRequests.bootstrap, undefined);
  assert(prep2.signingRequests["binding-policy"]);

  // Issuer sign on attempt-p2 reuses existing bootOut (never re-signs bootstrap) and signs only binding-policy
  const bpOut2 = join(f.outDir, "bp2.json");
  const bootBytesBefore = await readFile(bootOut);
  const signed2 = await signWeb2HostProvisionAttempt({
    issuerDir: f.issuerDir,
    provisionConfigFile: f.configPath,
    attemptId: "attempt-p2",
    expectedCommitmentDigest: prep1.commitmentDigest,
    bootstrapOutFile: bootOut,
    bindingPolicyOutFile: bpOut2,
    now: () => fixedNowMs + 4000,
  });
  assert.equal(signed2.files.bootstrap, "reused");
  assert.equal(signed2.files.bindingPolicy, "created");
  assert((await readFile(bootOut)).equals(bootBytesBefore));

  // Complete #230 provision with reused bootstrap and newly signed binding-policy
  const prov = (await runWeb2HostProvision(f.configPath, "provision", {
    attemptId: "attempt-p2",
    bootstrapSignatureFile: bootOut,
    bindingPolicySignatureFile: bpOut2,
    now: () => fixedNowMs + 5000,
  })) as { diagnostics: { files: Record<string, string> } };
  assert.equal(prov.diagnostics.files.backend, "created");
  assert.equal(prov.diagnostics.files.localInstallation, "created");
});

test("sign fails closed before writing anything on commitment mismatch, wrapper injection, overlap, bad output paths, or symlinks", async (t) => {
  const f = await createIssuerAndHostFixture(t);
  const fixedNowMs = Date.now() - 1_000;
  const prep = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-fail-1",
    now: () => fixedNowMs,
  })) as { commitmentDigest: string };

  const bootOut = join(f.outDir, "boot.json");
  const bpOut = join(f.outDir, "bp.json");

  // Conflating commitment with issuerDigest refused
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: f.issuerPub.issuerDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_commitment_conflated/,
  );

  // Wrong independent commitment refused
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: "9".repeat(64),
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_commitment_mismatch/,
  );

  // Output inside #230 attempts/ or any #230 captured root refused
  const attemptsDir = join(f.config.directories.provisionStateDirectory, "attempts", "attempt-fail-1");
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: join(attemptsDir, "signed-bootstrap.json"),
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_output_location_invalid/,
  );
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: join(f.config.directories.bindingDirectory, "boot.json"),
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_output_location_invalid/,
  );

  // Interrupted #230 signed-<kind>.json without matching end fails closed for #230 reconciliation
  const interruptedSignedPath = join(attemptsDir, "signed-bootstrap.json");
  await writeFile(interruptedSignedPath, '{"schema":"pirate.local-signed-record/1"}\n', { mode: 0o600 });
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_attempt_reconcile_required|web2_provision_signing_pair_invalid|record_issuer_mismatch/,
  );
  await rm(interruptedSignedPath);

  // Symlinked output path refused
  const symOut = join(f.outDir, "sym.json");
  await symlink(join(f.outDir, "target.json"), symOut);
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: symOut,
        bindingPolicyOutFile: bpOut,
      }),
    /backend_file_not_canonical|web2_issuer_output_location_invalid|ENOENT/,
  );
  await rm(symOut);

  // Existing mismatched or extra-key output file refused without overwriting
  await writeFile(bootOut, '{"tampered":true}\n', { mode: 0o600 });
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_output_mismatch/,
  );
  assert.equal(await readFile(bootOut, "utf8"), '{"tampered":true}\n');
  await rm(bootOut);

  // Inactive millisecond window (future issuedAt) refused before signing
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
        now: () => fixedNowMs - 60_000,
      }),
    /web2_issuer_window_inactive/,
  );

  // Non-0600 PKCS8 key file refused
  const keyFilePath = join(f.issuerDir, "issuer-ed25519.pkcs8.der");
  await chmod(keyFilePath, 0o400);
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_key_mode_invalid/,
  );
  await chmod(keyFilePath, 0o600);

  // Wrapper injection in request-binding-policy.json refused BEFORE writing bootOut
  const bpReqPath = join(attemptsDir, "request-binding-policy.json");
  const origBpReq = await readPrivateJSON<Record<string, unknown>>(bpReqPath);
  const wrappedReq = {
    ...origBpReq,
    body: { schema: "pirate.local-signed-record/1", keyId: f.issuerPub.trust.keyId, body: origBpReq.body, signature: "x" },
  };
  await writeFile(bpReqPath, canonical(wrappedReq) + "\n", { mode: 0o600 });
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-fail-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: bpOut,
      }),
    /web2_issuer_request_body_invalid/,
  );
  // Neither output was written because both requests are validated before signing
  await assert.rejects(() => lstat(bootOut), /ENOENT/);
  await assert.rejects(() => lstat(bpOut), /ENOENT/);
});

test("CLI rejects duplicate/incompatible flags and redacts top-level errors", async () => {
  assert.throws(
    () => parseWeb2HostIssuerArgs(["--action", "public", "--issuer-dir", "/a", "--issuer-dir", "/b"]),
    /web2_issuer_cli_duplicate_flag/,
  );
  assert.throws(
    () => parseWeb2HostIssuerArgs(["--action", "public", "--issuer-dir", "/a", "--key-id", "k1"]),
    /web2_issuer_cli_incompatible_option/,
  );
  assert.equal(redactIssuerCliError(new Error("ENOENT: /secret/issuer/key.der")), "web2_issuer_failed");
  const errLines: string[] = [];
  const res = await runWeb2HostIssuerCli(["--action", "public", "--issuer-dir", "/nonexistent/secret-issuer"], {
    stderr: (line) => errLines.push(line),
  });
  assert.equal(res.ok, false);
  assert(!errLines.join("").includes("/nonexistent/secret-issuer"));
});

test("the offline issuer keeps both signature outputs out of separate redirect directories", async (t) => {
  const f = await createIssuerAndHostFixture(t);
  const h = await sharedLeaf(f.root);
  const certDir = await mkdtemp(join(f.root, "cert-"));
  const tlsCertFile = join(certDir, "leaf.pem");
  await writeFile(tlsCertFile, await readFile(h.tlsCertFile), { mode: 0o600 });
  f.config.tls.canonicalIngressPort = 443;
  f.config.bindingPolicyBody.ingress = {
    ...f.config.bindingPolicyBody.ingress, httpPort: 80, httpsPort: 443,
    tls: { kind: "public-acme", directory: "https://acme.example/directory" },
    hnsRedirect: { ...h, tlsCertFile },
  };
  await writeFile(f.configPath, canonical(f.config) + "\n");
  const attemptId = "shared-issuer";
  const prep = await runWeb2HostProvision(f.configPath, "prepare", { attemptId }) as { commitmentDigest: string };
  const request = {
    issuerDir: f.issuerDir, provisionConfigFile: f.configPath, attemptId,
    expectedCommitmentDigest: prep.commitmentDigest,
    bootstrapOutFile: join(f.outDir, "bootstrap.json"), bindingPolicyOutFile: join(f.outDir, "policy.json"),
  };
  for (const patch of [
    { bootstrapOutFile: join(certDir, "bootstrap.json") },
    { bindingPolicyOutFile: join(dirname(h.tlsKeyFile), "policy.json") },
  ]) {
    const paths = { ...request, ...patch };
    await assert.rejects(signWeb2HostProvisionAttempt(paths), /web2_issuer_output_location_invalid/);
    await assert.rejects(lstat(paths.bootstrapOutFile), { code: "ENOENT" });
    await assert.rejects(lstat(paths.bindingPolicyOutFile), { code: "ENOENT" });
  }
  const signed = await signWeb2HostProvisionAttempt(request);
  assert.equal(signed.files.bindingPolicy, "created");
  assert.equal(signed.files.bootstrap, "created");
});

test("sign refuses output files colliding with enabled telegram.stateRoot", async (t) => {
  const f = await createIssuerAndHostFixture(t);
  const telegramStateRoot = join(f.hostRoot, "sr", "telegram");
  (f.config.bindingPolicyBody.target as unknown as { allowedWritableRoots: string[] }).allowedWritableRoots = [
    f.hostRoot, f.config.directories.nativeRuntimeDirectory,
  ];
  f.config.bindingPolicyBody.telegram = {
    schema: "pirate.web2-telegram-policy/1",
    enabled: true,
    mode: "wizard-managed",
    stateRoot: telegramStateRoot,
  };
  await writeFile(f.configPath, canonical(f.config) + "\n", { mode: 0o600 });

  const fixedNowMs = Date.now() - 1_000;
  const prep = (await runWeb2HostProvision(f.configPath, "prepare", {
    attemptId: "attempt-tg-issuer-1",
    now: () => fixedNowMs,
  })) as { commitmentDigest: string };

  const bootOut = join(f.outDir, "boot.json");
  const bpOut = join(f.outDir, "bp.json");
  const collidingBoot = join(telegramStateRoot, "boot.json");
  const collidingBp = join(telegramStateRoot, "bp.json");

  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-tg-issuer-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: collidingBoot,
        bindingPolicyOutFile: bpOut,
        now: () => fixedNowMs + 500,
      }),
    /web2_issuer_output_location_invalid/,
  );
  await assert.rejects(
    () =>
      signWeb2HostProvisionAttempt({
        issuerDir: f.issuerDir,
        provisionConfigFile: f.configPath,
        attemptId: "attempt-tg-issuer-1",
        expectedCommitmentDigest: prep.commitmentDigest,
        bootstrapOutFile: bootOut,
        bindingPolicyOutFile: collidingBp,
        now: () => fixedNowMs + 500,
      }),
    /web2_issuer_output_location_invalid/,
  );
  await assert.rejects(() => lstat(collidingBoot), /ENOENT/);
  await assert.rejects(() => lstat(collidingBp), /ENOENT/);
  await assert.rejects(() => lstat(bootOut), /ENOENT/);
  await assert.rejects(() => lstat(bpOut), /ENOENT/);

  // Disjoint external outputs succeed with enabled telegram.stateRoot
  const signed = await signWeb2HostProvisionAttempt({
    issuerDir: f.issuerDir,
    provisionConfigFile: f.configPath,
    attemptId: "attempt-tg-issuer-1",
    expectedCommitmentDigest: prep.commitmentDigest,
    bootstrapOutFile: bootOut,
    bindingPolicyOutFile: bpOut,
    now: () => fixedNowMs + 500,
  });
  assert.equal(signed.files.bootstrap, "created");
  assert.equal(signed.files.bindingPolicy, "created");
});
