import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { CID } from "multiformats/cid";
import { base36 } from "multiformats/bases/base36";
import { create as createDigest } from "multiformats/hashes/digest";
import type { Hex } from "viem";
import {
  IPNS_REFRESH_INTERVAL_SECONDS,
  type CheckedListenerReceipt,
  type EnsListenerProvider,
} from "../apps/community-wizard/server/web2-ens-mirror.ts";
import { canonical } from "../packages/community/common.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  acquireOperation,
  processIdentity,
} from "../deploy/linux/backend-state.ts";
import type { CommunityMediaStorage } from "../deploy/linux/community-media-storage.ts";
import { signRecord } from "../deploy/linux/installed-records.ts";
import {
  deriveWeb2EnsMirrorSuccessorInputs,
  openProductionWeb2EnsMirror,
  readSignedWeb2EnsMirrorAdmission,
  type Web2EnsMirrorAdmission,
} from "../deploy/linux/web2-ens-mirror.ts";
import {
  issueWeb2EnsMirrorAdmission,
  parseWeb2EnsMirrorAdmissionIssuerArgs,
  runWeb2EnsMirrorAdmissionIssuerCli,
} from "../deploy/linux/web2-ens-mirror-admission-issuer.ts";
import { initWeb2HostIssuer } from "../deploy/linux/web2-host-issuer.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";

function makeIpnsKey(seedByte: number): string {
  const pubkeyProto = new Uint8Array(36);
  pubkeyProto.set([0x08, 0x01, 0x12, 0x20], 0);
  pubkeyProto.fill(seedByte, 4);
  return CID.createV1(0x72, createDigest(0x00, pubkeyProto)).toString(base36);
}

function makeDagPbCid(seedByte: number): string {
  const digest = new Uint8Array(32).fill(seedByte);
  return CID.createV1(0x70, createDigest(0x12, digest)).toString();
}

const CANONICAL_ORIGIN = "https://community.example";
const RPC_URL = "https://eth-rpc.example";
const KEY_LABEL = "pirate-ens";
const COMMUNITY_KEY = ("0x" + "7".repeat(64)) as Hex;
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const INSTALLATION_ID = ("0x" + "1".repeat(64)) as Hex;
const ENROLLMENT_ID = ("0x" + "5".repeat(64)) as Hex;
const DURABLE_SCOPE = "2".repeat(64);
const SOURCE_COMMIT = "a".repeat(40);
const MANIFEST_SHA = "c".repeat(64);
const ROOT_CID = makeDagPbCid(0x33);
const EXISTING_MIRROR_CID = makeDagPbCid(0x11);
const ACTIVE_MIRROR_CID = makeDagPbCid(0x22);
const PINNED_IPNS = makeIpnsKey(0x44);
const CAR_BYTES = Buffer.from("mock-web2-ens-listener-car-v1");
const CAR_SHA256 = createHash("sha256").update(CAR_BYTES).digest("hex");

function makeReceipt(
  overrides: Partial<CheckedListenerReceipt> = {},
): CheckedListenerReceipt {
  return {
    schema: "pirate.listener-offline-check/1",
    canonicalOrigin: CANONICAL_ORIGIN,
    expectedCommunityId: COMMUNITY_ID,
    sourceCommit: SOURCE_COMMIT,
    rootCid: ROOT_CID,
    carSha256: CAR_SHA256,
    releaseManifestSha256: MANIFEST_SHA,
    ...overrides,
  };
}

function makeBindingPolicy(root: string): Web2RuntimeBindingPolicy {
  const relRoot = join(root, "release-gen1");
  return {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: "0x" + "3".repeat(64),
    bootstrapSourceDigest: "0x" + "4".repeat(64),
    installationId: INSTALLATION_ID,
    generation: 1,
    issuedAt: 1_700_000_000_000,
    expiresAt: 1_800_000_000_000,
    origin: CANONICAL_ORIGIN,
    hostFingerprint: "host-fp-ens-test",
    graph: {
      installationId: INSTALLATION_ID,
      durableScope: DURABLE_SCOPE,
      releaseRoot: relRoot,
      schemaPath: join(relRoot, "workerd.capnp"),
      stateRoots: {
        database: join(root, "state", "database"),
        objects: join(root, "state", "objects"),
        jobs: join(root, "state", "jobs"),
        scheduler: join(root, "state", "scheduler"),
      },
      socket: join(root, "run", "runtime.sock"),
      applicationBindings: [
        {
          name: "COMMUNITY_MIRRORS_JSON",
          text: JSON.stringify([EXISTING_MIRROR_CID]),
        },
      ],
      actors: [],
      requiredRoles: [
        "application",
        "database",
        "objects",
        "jobs",
        "scheduler",
        "assets",
      ],
      queueConfiguration: { scope: DURABLE_SCOPE },
      maintenanceConfiguration: { scope: DURABLE_SCOPE },
      allowedOrigins: [CANONICAL_ORIGIN],
      secretBindings: [],
      listenAddress: "127.0.0.1:8787",
      tls: {
        keyFile: join(root, "tls", "server.key"),
        certificateFile: join(root, "tls", "server.crt"),
      },
      migrationPlanFile: join(relRoot, "migration-plan.json"),
      probePlanFile: join(root, "probe-plan.json"),
      readbackKeyFile: join(root, "readback.key"),
    },
    target: {
      installationId: INSTALLATION_ID,
      daemonId: "daemon-ens-test",
      docker: "/usr/bin/docker",
      dockerSha256: "d".repeat(64),
      socket: "/var/run/docker.sock",
      dockerConfig: join(root, "docker-config"),
      stateRoot: join(root, "target-state"),
      maintenanceDirectory: join(root, "maint"),
      resourceDirectory: join(root, "res"),
      outputDirectory: join(root, "cmd-out"),
      cwd: root,
      environment: { HOME: root },
      containers: [
        {
          key: "web2-runtime",
          name: "pirate-web2-gen1",
          imageId: "sha256:" + "e".repeat(64),
          configurationDigest: "f".repeat(64),
          ingress: true,
          user: "1000:1000",
          argv: [join(relRoot, "workerd"), "serve"],
          roles: ["application"],
          network: "pirate-net",
          mounts: [],
          ports: [],
        },
      ],
      hostWriters: [],
      allowedReadOnlyRoots: [relRoot],
      allowedWritableRoots: [join(root, "state")],
    },
    ingress: {
      schema: "pirate.linux-public-ingress/1",
      origin: CANONICAL_ORIGIN,
      upstream: "https://127.0.0.1:9443",
      upstreamServerName: "community.example",
      upstreamCaFile: join(root, "ca.pem"),
      upstreamCaSha256: "9".repeat(64),
      executable: "/usr/bin/caddy",
      executableSha256: "8".repeat(64),
      configurationFile: join(root, "caddy.json"),
      dataDirectory: join(root, "caddy-data"),
      httpPort: 8080,
      httpsPort: 8443,
      tls: { kind: "local-fixture-ca" },
    },
    currentAdmissionFile: join(root, "current-admission.json"),
    bindingDirectory: join(root, "binding"),
    nativeRuntimeDirectory: join(root, "native-runtime"),
  };
}

function makeOriginalPlan(): Web2InstallPlan {
  const profile = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory: ("0x" + "2".repeat(40)) as Hex,
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: SOURCE_COMMIT,
    deploymentBlock: 1n,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
  });
  return {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "web2-plan-ens-test",
    installationId: INSTALLATION_ID,
    durableScope: DURABLE_SCOPE,
    generation: 1,
    draft: {
      schema: "pirate.linux-web2-draft/1",
      name: "Test Community",
      origin: CANONICAL_ORIGIN,
      enrollment: {
        enrollmentId: ENROLLMENT_ID,
        communityId: COMMUNITY_ID,
        installationId: INSTALLATION_ID,
        profile,
      },
    },
  } as unknown as Web2InstallPlan;
}

function makeMediaStorage(): CommunityMediaStorage {
  const stub = {
    async useToken<T>(fn: (cred: string) => Promise<T>): Promise<T> {
      return await fn("mock-filebase-cred");
    },
    async status() {
      return {
        configured: true,
        generation: 1,
        observation: { outcome: "ok" as const, checkedAt: 1_700_000_000 },
      };
    },
  };
  return stub as unknown as CommunityMediaStorage;
}

function makeAdmittedTransport(mirrors: readonly string[]) {
  return async () =>
    new Response(
      JSON.stringify({
        schema: "pirate.community-client-config/1",
        canonicalOrigin: CANONICAL_ORIGIN,
        communityId: COMMUNITY_ID,
        mirrors,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
}

async function setupFixture(t: TestContext) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "pirate-ens-admission-")),
  );
  await chmod(root, 0o700);
  t.after(() => rm(root, { recursive: true, force: true }));

  const issuerDir = join(root, "issuer");
  const workDir = join(root, "work");
  const wizardDir = join(workDir, "wizard");
  const leaseDir = join(workDir, "lease");
  await mkdir(workDir, { mode: 0o700 });
  await mkdir(wizardDir, { mode: 0o700 });
  await mkdir(leaseDir, { mode: 0o700 });

  const issuer = await initWeb2HostIssuer({
    issuerDir,
    keyId: "host-issuer-1",
    excludeRoots: [workDir],
  });

  const carFile = join(workDir, "listener.car");
  await writeFile(carFile, CAR_BYTES, { mode: 0o600 });
  await chmod(carFile, 0o600);

  const receiptFile = join(workDir, "receipt.json");
  await writeFile(receiptFile, canonical(makeReceipt()) + "\n", {
    mode: 0o600,
  });
  await chmod(receiptFile, 0o600);

  const self = await processIdentity(process.pid);
  assert(self !== null, "host_process_identity_required");
  const lease = await acquireOperation(
    leaseDir,
    "op-ens-test",
    INSTALLATION_ID,
    { action: "ens-admission-test" },
    self.pidNamespace,
  );

  return {
    root,
    issuerDir,
    workDir,
    wizardDir,
    issuer,
    carFile,
    receiptFile,
    lease,
  };
}

test("issues signed admission, opens production ENS mirror, renews, and derives successor mirror inputs", async (t) => {
  const fx = await setupFixture(t);
  const outFile = join(fx.wizardDir, "web2-ens-mirror-admission.json");

  const issued = await issueWeb2EnsMirrorAdmission({
    issuerDir: fx.issuerDir,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
    receiptFile: fx.receiptFile,
    carFile: fx.carFile,
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: KEY_LABEL,
      expectedIpns: PINNED_IPNS,
      allowCreate: true,
    },
    outFile,
  });

  assert.equal(issued.action, "issue-ens-mirror-admission");
  assert.equal(issued.issuerDigest, fx.issuer.issuerDigest);
  assert.equal(issued.rootCid, ROOT_CID);
  assert.equal(issued.carSha256, CAR_SHA256);
  assert.equal(issued.outFile, outFile);

  const outStat = await lstat(outFile);
  assert(outStat.isFile() && !outStat.isSymbolicLink());
  assert.equal(outStat.mode & 0o777, 0o600);

  const verified = await readSignedWeb2EnsMirrorAdmission({
    admissionFile: outFile,
    optional: false,
    trust: fx.issuer.trust,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
  });
  assert(verified !== null);
  assert.equal(verified.carFile, fx.carFile);
  assert.equal(verified.ensConfig.rpcUrl, RPC_URL);

  // Also verify CLI invocation produces a valid signed record on a distinct output path.
  const cliOutFile = join(fx.workDir, "cli-admission.json");
  let cliStdout = "";
  const cliOutcome = await runWeb2EnsMirrorAdmissionIssuerCli(
    [
      "--issuer-dir",
      fx.issuerDir,
      "--installation-id",
      INSTALLATION_ID,
      "--canonical-origin",
      CANONICAL_ORIGIN,
      "--receipt",
      fx.receiptFile,
      "--car-file",
      fx.carFile,
      "--rpc-url",
      RPC_URL,
      "--key-label",
      KEY_LABEL,
      "--expected-ipns",
      PINNED_IPNS,
      "--allow-create",
      "false",
      "--out",
      cliOutFile,
    ],
    { stdout: (line) => (cliStdout += line), stderr: () => {} },
  );
  assert.equal(cliOutcome.ok, true);
  assert.equal(JSON.parse(cliStdout).outFile, cliOutFile);
  // The name is optional, and only one that is given is signed.
  assert(!("ens" in JSON.parse(await readFile(cliOutFile, "utf8")).body.ensConfig));
  const named = parseWeb2EnsMirrorAdmissionIssuerArgs(["--issuer-dir", "/i", "--installation-id", INSTALLATION_ID, "--canonical-origin", CANONICAL_ORIGIN,
    "--receipt", "/r", "--car-file", "/c", "--rpc-url", RPC_URL, "--key-label", KEY_LABEL, "--allow-create", "true", "--ens", "community-test.eth", "--out", "/o"]);
  assert.deepEqual(named.ensConfig, { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true, ens: "community-test.eth" });

  // Round-trip through openProductionWeb2EnsMirror (select, publish, renew).
  let nowSeconds = 1_750_000_000;
  // The saved storage key publishes only while no token file exists. It never
  // replaces a damaged one. Both changes apply without restarting the service.
  const credential = join(fx.wizardDir, "ens-mirror", "filebase-ipns.token");
  const first = randomBytes(32).toString("hex");
  const rotated = randomBytes(32).toString("hex");
  let publishCount = 0;
  let republishCount = 0;
  let renewsWith = rotated;
  const provider: EnsListenerProvider = {
    async publishEnsListener(input) {
      publishCount++;
      assert(input.token === first);
      assert.equal(input.expectedIpns, PINNED_IPNS);
      assert.equal(input.carSha256, CAR_SHA256);
      assert.equal(input.rootCid, ROOT_CID);
      return { ipns: PINNED_IPNS, rootCid: ROOT_CID };
    },
    async republishEnsListener(input) {
      republishCount += 1;
      assert(input.token === renewsWith);
      assert.equal(input.expectedIpns, PINNED_IPNS);
      assert.equal(input.rootCid, ROOT_CID);
      return { ipns: PINNED_IPNS, rootCid: ROOT_CID };
    },
    async checkEnsContent() {
      return "found";
    },
  };

  const bindingPolicy = makeBindingPolicy(fx.workDir);
  const mediaStorage = makeMediaStorage();
  let connected = false, storageUses = 0;
  const storage = {
    async status() {
      return connected ? mediaStorage.status() : null;
    },
    async useToken<T>(action: (token: string) => Promise<T>) {
      if (!connected) throw new Error("media_storage_credential_missing");
      storageUses++;
      return mediaStorage.useToken(action);
    },
  };
  const openMirror = () => openProductionWeb2EnsMirror({
    wizardDirectory: fx.wizardDir,
    admissionFile: outFile,
    trust: fx.issuer.trust,
    installationId: INSTALLATION_ID,
    bindingPolicy,
    canonicalIngress: { port: 8443, caFile: join(fx.workDir, "ca.pem") },
    lease: fx.lease,
    mediaStorage: storage,
    provider,
    clientBootstrapTransport: makeAdmittedTransport([
      EXISTING_MIRROR_CID,
      ROOT_CID,
    ]),
    clock: () => nowSeconds,
  });
  const initial = await openMirror();
  assert(initial);

  const selection = {
    communityId: COMMUNITY_ID,
    origin: CANONICAL_ORIGIN,
  };
  const selected = await initial.act("ens-select", { ens: "pirate.eth" }, selection);
  assert.equal(selected.state, "selected");
  await initial.stopRenewal();

  const setup = await openMirror();
  assert(setup);
  const startup = await setup.read(selection);
  assert.equal(startup.ens, "pirate.eth");
  assert.equal(startup.published, null);
  assert.equal(startup.storageReady, false);
  await assert.rejects(
    () => setup.act("ens-refresh", { confirmPublish: true }, selection),
    /invalid_fields/,
  );
  assert.deepEqual(await setup.act("ens-refresh", {}, selection), {
    action: "ens-refresh", state: "refreshed", storageReady: false,
  });

  const attempt = () => setup.act("ens-publish", {
    confirmPublish: true,
    expectedEns: "pirate.eth",
    expectedRootCid: ROOT_CID,
    expectedCarSha256: CAR_SHA256,
  }, selection);
  const refused = async () => {
    await assert.rejects(attempt, (err: unknown) =>
      err instanceof Error && err.message === "ens_mirror_credential_unavailable" &&
      ![first, rotated].some((value) => String(err.stack).includes(value) ||
        JSON.stringify(err).includes(value)),
    );
    assert.equal(publishCount, 0);
  };
  assert.equal((await setup.read(selection)).storageReady, false);
  await refused();
  const other = join(fx.wizardDir, "other.token");
  await writeFile(other, first, { mode: 0o600 });
  await symlink(other, credential);
  connected = true; // From here a usable storage key is always at hand.
  await refused();
  await rm(credential);
  await link(other, credential);
  await refused();
  await rm(credential);
  await writeFile(credential, first, { mode: 0o600 });
  await chmod(credential, 0o644);
  await refused();
  await chmod(credential, 0o600);
  for (const invalid of ["", first + "\n" + rotated, first.repeat(17), first + "\0"]) {
    await writeFile(credential, invalid);
    await refused();
  }
  const stagingFile = credential + ".ready";
  await rm(credential);
  await writeFile(stagingFile, first + "\n", { mode: 0o600 });
  await rename(stagingFile, credential);
  const ready = await setup.act("ens-refresh", {}, selection);
  assert.deepEqual(ready, {
    action: "ens-refresh", state: "refreshed", storageReady: true,
  });
  const refreshed = await setup.readAfterAction(startup, selection, ready);
  assert.deepEqual(refreshed, { ...startup, storageReady: true });
  assert.equal((await setup.read(selection)).storageReady, true);
  assert.equal(publishCount, 0);
  assert.equal(republishCount, 0);
  assert.equal(storageUses, 0);
  const published = await attempt();
  assert.equal(publishCount, 1);
  if (published.state !== "published") {
    assert.fail(`expected published state, got ${published.state}`);
  }
  assert.equal(published.ipns, PINNED_IPNS);
  assert.equal(published.mirrorAdmission, "admitted");

  // Replace an existing file atomically while the original instance is live.
  const replacement = credential + ".next";
  await writeFile(replacement, rotated, { mode: 0o400 });
  await rename(replacement, credential);
  nowSeconds += IPNS_REFRESH_INTERVAL_SECONDS + 10;
  const renewed = await setup.renewIfDue();
  assert(renewed.outcome === "renewed");
  assert.equal(renewed.ipns, PINNED_IPNS);
  assert.equal(republishCount, 1);

  await rm(credential);
  connected = false;
  nowSeconds = renewed.nextCheckAt + 1;
  const missing = await setup.renewIfDue();
  assert(missing.outcome === "failed");
  assert.equal(republishCount, 1);
  await setup.stopRenewal();

  const reopened = await openMirror();
  assert(reopened);
  const unavailable = await reopened.read(selection);
  assert.equal(unavailable.storageReady, false);
  assert.equal(unavailable.published?.ipns, PINNED_IPNS);
  assert.equal(unavailable.published?.publishedAt, renewed.publishedAt);
  nowSeconds = missing.nextCheckAt - 1;
  assert.equal((await reopened.renewIfDue()).outcome, "backoff");
  nowSeconds = missing.nextCheckAt + 1;
  const stillMissing = await reopened.renewIfDue();
  assert(stillMissing.outcome === "failed");
  assert.equal(republishCount, 1);
  await writeFile(credential, rotated, { mode: 0o600 });
  nowSeconds = stillMissing.nextCheckAt + 1;
  const recovered = await reopened.renewIfDue();
  assert(recovered.outcome === "renewed");
  assert.equal(recovered.ipns, PINNED_IPNS);
  assert.equal(recovered.rootCid, ROOT_CID);
  assert.equal(republishCount, 2);
  assert.equal(publishCount, 1);
  assert.equal(storageUses, 0);
  // Without a file, the key from "Connect storage" renews the same name.
  await rm(credential);
  connected = true;
  renewsWith = await mediaStorage.useToken(async (token) => token);
  nowSeconds = recovered.nextCheckAt + 1;
  const fromStorage = await reopened.renewIfDue();
  assert(fromStorage.outcome === "renewed");
  assert.equal(fromStorage.ipns, PINNED_IPNS);
  assert.equal(storageUses, 1);
  assert.equal(republishCount, 3);
  const journal = await readFile(join(fx.wizardDir, "ens-mirror", "web2-ens-mirror-original.json"), "utf8");
  const observations = JSON.stringify([
    published, renewed, missing, unavailable, stillMissing, recovered, fromStorage, await reopened.read(selection),
  ]);
  for (const secret of [first, rotated, renewsWith]) {
    assert(!journal.includes(secret));
    assert(!observations.includes(secret));
  }

  // Round-trip through deriveWeb2EnsMirrorSuccessorInputs.
  const nodeSha = "6".repeat(64);
  const derived = deriveWeb2EnsMirrorSuccessorInputs(
    {
      sourceHead: "b".repeat(40),
      sourceTree: "c".repeat(40),
      installedReleaseRoot: join(fx.workDir, "release-gen2"),
      imageId: "sha256:" + "7".repeat(64),
      builtArtifacts: {
        files: { "toolchain/node": nodeSha },
        sourceHashes: { "source/backend.ts": "5".repeat(64) },
        execution: {
          node: "toolchain/node",
          nodeSha256: nodeSha,
          nodeVersion: "v24.18.1",
          loader: "toolchain/node_modules/tsx/dist/loader.mjs",
          tsxVersion: "4.20.6",
          backend: "source/backend.ts",
        },
      },
      priorPolicy: bindingPolicy,
      originalPlan: makeOriginalPlan(),
      successorContainers: [
        {
          key: "web2-runtime",
          name: "pirate-web2-gen2",
          configurationDigest: "1".repeat(64),
        },
      ],
      issuedAt: 1_750_000_000_000,
      expiresAt: 1_850_000_000_000,
    },
    verified,
    [ACTIVE_MIRROR_CID],
  );

  assert.equal(derived.successorPolicyBody.generation, 2);
  const mirrorBinding = derived.successorPolicyBody.graph.applicationBindings.find(
    (b) => b.name === "COMMUNITY_MIRRORS_JSON",
  );
  assert(mirrorBinding !== undefined && typeof mirrorBinding.text === "string");
  assert.deepEqual(JSON.parse(mirrorBinding.text), [
    EXISTING_MIRROR_CID,
    ACTIVE_MIRROR_CID,
    ROOT_CID,
  ]);
});

test("refuses CAR digest mismatch, origin mismatch, symlink or 0644 carFile, output overwrite collision, and allowCreate false without expectedIpns", async (t) => {
  const fx = await setupFixture(t);

  // 1. CAR digest mismatch
  const badDigestReceipt = join(fx.workDir, "bad-digest-receipt.json");
  await writeFile(
    badDigestReceipt,
    canonical(makeReceipt({ carSha256: "0".repeat(64) })) + "\n",
    { mode: 0o600 },
  );
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: badDigestReceipt,
      carFile: fx.carFile,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: join(fx.workDir, "out-bad-digest.json"),
    }),
    /web2_ens_admission_car_digest_mismatch/,
  );

  // 2. Origin mismatch between installation canonicalOrigin and receipt
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: "https://other-origin.example",
      receiptFile: fx.receiptFile,
      carFile: fx.carFile,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: join(fx.workDir, "out-origin-mismatch.json"),
    }),
    /web2_ens_mirror_admission_pin_mismatch/,
  );

  // 3. Symlink carFile
  const symlinkCar = join(fx.workDir, "listener-link.car");
  await symlink(fx.carFile, symlinkCar);
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: fx.receiptFile,
      carFile: symlinkCar,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: join(fx.workDir, "out-symlink-car.json"),
    }),
    /backend_file_not_canonical/,
  );

  // 4. 0644 carFile
  const worldReadableCar = join(fx.workDir, "listener-0644.car");
  await writeFile(worldReadableCar, CAR_BYTES, { mode: 0o644 });
  await chmod(worldReadableCar, 0o644);
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: fx.receiptFile,
      carFile: worldReadableCar,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: join(fx.workDir, "out-0644-car.json"),
    }),
    /backend_private_file_required/,
  );

  // 5. Output overwrite collision
  const existingOut = join(fx.workDir, "already-exists.json");
  await writeFile(existingOut, "{}\n", { mode: 0o600 });
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: fx.receiptFile,
      carFile: fx.carFile,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: existingOut,
    }),
    /web2_ens_admission_output_exists/,
  );

  // 6. allowCreate false without expectedIpns
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: fx.receiptFile,
      carFile: fx.carFile,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: false },
      outFile: join(fx.workDir, "out-no-expected-ipns.json"),
    }),
    /ens_mirror_config_invalid/,
  );

  // 7. Output path inside issuerDir is refused
  await assert.rejects(
    issueWeb2EnsMirrorAdmission({
      issuerDir: fx.issuerDir,
      installationId: INSTALLATION_ID,
      canonicalOrigin: CANONICAL_ORIGIN,
      receiptFile: fx.receiptFile,
      carFile: fx.carFile,
      ensConfig: { rpcUrl: RPC_URL, keyLabel: KEY_LABEL, allowCreate: true },
      outFile: join(fx.issuerDir, "admission-inside-issuer.json"),
    }),
    /web2_ens_admission_output_overlap_refused/,
  );
});

test("verifyAdmission rejects tampered releaseManifestSha256, carFile, rpcUrl, and allowCreate on disk", async (t) => {
  const fx = await setupFixture(t);
  const admissionFile = join(fx.wizardDir, "web2-ens-mirror-admission.json");

  await issueWeb2EnsMirrorAdmission({
    issuerDir: fx.issuerDir,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
    receiptFile: fx.receiptFile,
    carFile: fx.carFile,
    ensConfig: {
      rpcUrl: RPC_URL,
      keyLabel: KEY_LABEL,
      expectedIpns: PINNED_IPNS,
      allowCreate: true,
    },
    outFile: admissionFile,
  });

  const originalRaw = await readFile(admissionFile, "utf8");
  const originalAdmission = await readSignedWeb2EnsMirrorAdmission({
    admissionFile,
    optional: false,
    trust: fx.issuer.trust,
    installationId: INSTALLATION_ID,
    canonicalOrigin: CANONICAL_ORIGIN,
  });
  assert(originalAdmission !== null);

  let nowSeconds = 1_760_000_000;
  const provider: EnsListenerProvider = {
    async publishEnsListener() {
      return { ipns: PINNED_IPNS, rootCid: ROOT_CID };
    },
    async republishEnsListener() {
      return { ipns: PINNED_IPNS, rootCid: ROOT_CID };
    },
    async checkEnsContent() {
      return "found";
    },
  };

  const setup = await openProductionWeb2EnsMirror({
    wizardDirectory: fx.wizardDir,
    admissionFile,
    trust: fx.issuer.trust,
    installationId: INSTALLATION_ID,
    bindingPolicy: makeBindingPolicy(fx.workDir),
    canonicalIngress: { port: 8443, caFile: join(fx.workDir, "ca.pem") },
    lease: fx.lease,
    provider,
    clientBootstrapTransport: makeAdmittedTransport([
      EXISTING_MIRROR_CID,
      ROOT_CID,
    ]),
    clock: () => nowSeconds,
  });
  assert(setup !== undefined);

  await writeFile(join(fx.wizardDir, "ens-mirror", "filebase-ipns.token"),
    randomBytes(32).toString("hex"), { mode: 0o600 });
  const selection = { communityId: COMMUNITY_ID, origin: CANONICAL_ORIGIN };
  await setup.act("ens-select", { ens: "pirate.eth" }, selection);
  const pub = await setup.act(
    "ens-publish",
    {
      confirmPublish: true,
      expectedEns: "pirate.eth",
      expectedRootCid: ROOT_CID,
      expectedCarSha256: CAR_SHA256,
    },
    selection,
  );
  assert.equal(pub.state, "published");

  const rewriteSigned = async (mutated: Web2EnsMirrorAdmission) => {
    const pkcs8 = await readFile(join(fx.issuerDir, "issuer-ed25519.pkcs8.der"));
    try {
      const signed = signRecord(mutated, fx.issuer.trust, pkcs8);
      await writeFile(admissionFile, canonical(signed) + "\n", { mode: 0o600 });
      await chmod(admissionFile, 0o600);
    } finally {
      pkcs8.fill(0);
    }
  };

  const tamperCases: Array<{
    name: string;
    mutate: (base: Web2EnsMirrorAdmission) => Web2EnsMirrorAdmission;
  }> = [
    {
      name: "releaseManifestSha256",
      mutate: (base) => ({
        ...base,
        receipt: { ...base.receipt, releaseManifestSha256: "b".repeat(64) },
      }),
    },
    {
      name: "carFile",
      mutate: (base) => ({
        ...base,
        carFile: join(fx.workDir, "tampered.car"),
      }),
    },
    {
      name: "rpcUrl",
      mutate: (base) => ({
        ...base,
        ensConfig: { ...base.ensConfig, rpcUrl: "https://rpc-tampered.example" },
      }),
    },
    {
      name: "allowCreate",
      mutate: (base) => ({
        ...base,
        ensConfig: { ...base.ensConfig, allowCreate: false },
      }),
    },
  ];

  nowSeconds += IPNS_REFRESH_INTERVAL_SECONDS + 10;
  for (const tc of tamperCases) {
    await rewriteSigned(tc.mutate(structuredClone(originalAdmission)));
    const result = await setup.renewIfDue();
    assert.deepEqual(
      result,
      { outcome: "skipped", reason: "admission_invalid" },
      `expected verifyAdmission failure when ${tc.name} is tampered`,
    );
  }

  // Restoring the original signed admission allows renewal to proceed.
  await writeFile(admissionFile, originalRaw, { mode: 0o600 });
  await chmod(admissionFile, 0o600);
  const restored = await setup.renewIfDue();
  assert.equal(restored.outcome, "renewed");
});
