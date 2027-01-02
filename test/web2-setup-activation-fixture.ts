/** Real product-produced fixture builder for web2-setup-activation tests.
 * Uses Anvil 6343 (hostedFixture), composeHost, initWeb2HostIssuer,
 * signWeb2HostProvisionAttempt, runWeb2HostProvision, startWeb2HostAgent,
 * createWeb2GrantClient, web2-managed-delivery-cli.ts, createWeb2SigningJournal,
 * and web2PublishingActivationBodyFor. Zero synthetic activation-proof/authority
 * JSON files are ever written. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import { createWeb2SigningJournal } from "../apps/community-wizard/server/web2-signing-journal.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../deploy/linux/managed-key-channel.ts";
import { publicIngressFrom } from "../deploy/linux/public-ingress.ts";
import { verifyDirectPaidStepBalance } from "../deploy/linux/web2-direct-balance.ts";
import { createWeb2GrantClient } from "../deploy/linux/web2-grant-client.ts";
import {
  consentForSelection,
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  type ExpectedFirstGrant,
} from "../deploy/linux/web2-grant-contract.ts";
import {
  createFirstGrantTransport,
  type FirstGrantHttpTransport,
} from "../deploy/linux/web2-grant-transport.ts";
import { startWeb2HostAgent } from "../deploy/linux/web2-host-agent.ts";
import { composeHost, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import { initWeb2HostIssuer, signWeb2HostProvisionAttempt } from "../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createServiceCredential } from "../deploy/linux/web2-host-keys.ts";
import { runWeb2HostProvision } from "../deploy/linux/web2-host-provision.ts";
import { remember } from "../deploy/linux/web2-managed-record.ts";
import { provisionWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import { selectedWeb2Network } from "../deploy/linux/web2-network-profile.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { publishingAttachment } from "../deploy/linux/web2-publishing-attachment.ts";
import { web2TargetDigest, type Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { serviceInterfaceBytes } from "../deploy/linux/web2-service-interface.ts";
import type { ExpectedSetupIdentity } from "../deploy/linux/web2-setup-activation.ts";
import { buildRegistrationFromInput } from "../harness/managed-registration-cli.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import {
  enrollmentDocument,
  enrollmentTypedData,
  planDocument,
  policyDocument,
  policyHash,
} from "../packages/community/hosted-enrollment.ts";
import { checkedHostedPreparation } from "../packages/community-setup/hosted-enrollment-client.ts";
import { allOperations, loadEnrollment } from "../packages/community/hosted-enrollment-store.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import {
  installationPlanCommitmentTypedData,
  unsignedInstallationPlanCommitment,
} from "../packages/community/web2-installation-commitment.ts";
import { web2PublishingActivationBodyFor } from "../packages/community/web2-publishing-activation.ts";
import { hostedEnrollmentStatusFrom, linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import { recognitionProfile } from "../packages/recognition/intent.ts";
import { managedGrantScope, selectionFor } from "../packages/release/managed-publishing-admission.ts";
import { OWNER_GRANT_MAXIMA } from "../packages/release/owner-grant.ts";
import { hostedFixture } from "./fixtures/hosted-community-enrollment.ts";

const execFileAsync = promisify(execFile);
const TESTNET = selectedWeb2Network("testnet");

export function makeEd25519Issuer(keyId: string) {
  const pair = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId,
    spki: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const pkcs8 = pair.privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return {
    trust,
    pkcs8,
    sign: <T>(body: T) => signRecord(body, trust, pkcs8),
    signing: {
      async withSecret<T>(_ref: string, generation: number, action: (bytes: Uint8Array) => Promise<T>) {
        assert.equal(generation, 1);
        return action(pkcs8);
      },
    },
  };
}

export async function buildStubBootstrapRelease(releaseRoot: string): Promise<Web2BootstrapRelease> {
  const repoRoot = join(import.meta.dirname, "..");
  const migrationsDir = join(repoRoot, "apps/community-wizard/infra/migrations");
  const migrationNames = communityMigrations(await readdir(migrationsDir), {
    rewards: true, ownerPublishing: true, v4: true, rewardClosure: true,
    media: true, dance: true, quicknet: true, privateDance: true, liveSwarm: true, studyGraderV5: true,
  });
  const { stdout } = await execFileAsync(
    "/usr/bin/python3",
    ["-B", join(repoRoot, "deploy/linux/split-migrations.py"), migrationsDir, JSON.stringify(migrationNames)],
    { maxBuffer: 64 * 1024 ** 2 },
  );
  const migrations = JSON.parse(stdout) as { name: string; sha256: string }[];
  const migrationPlanJson = JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations });
  const relFiles: Record<string, string> = {
    "toolchain/node": "#!/bin/sh\nexit 0\n",
    "toolchain/node_modules/tsx/package.json": JSON.stringify({ name: "tsx", version: "4.20.6" }),
    "toolchain/node_modules/tsx/dist/loader.mjs": "export {};\n",
    "wizard/index.html": "<!doctype html><title>Wizard</title>\n",
    "application.mjs": "export {};\n",
    "operator.mjs": "export {};\n",
    "dance-renderer.mjs": "export {};\n",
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
    "migration-plan.json": migrationPlanJson,
    "service-interface.json": Buffer.from(serviceInterfaceBytes).toString("utf8"),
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
  for (const row of migrations) {
    relFiles["sql/" + row.name] = await readFile(join(migrationsDir, row.name), "utf8");
  }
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
    const digest = createHash("sha256").update(content).digest("hex");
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
    artifactDigest: ("0x" + canonicalDigest(files)) as Hex,
    sourceDigest: ("0x" + canonicalDigest(sourceHashes)) as Hex,
    imageId: "sha256:" + "c".repeat(64),
  };
}

export async function thawDirTree(root: string): Promise<void> {
  await chmod(root, 0o755).catch(() => {});
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) await thawDirTree(full);
    else await chmod(full, 0o644).catch(() => {});
  }
}

export type FixtureStage =
  | "pre_registration"
  | "registration_consumed"
  | "installed"
  | "grant_imported"
  | "restarting"
  | "confirmed";

export interface BuiltActivationFixture {
  root: string;
  releaseRoot: string;
  stateDir: string;
  keysDir: string;
  runtimeDir: string;
  provisionDir: string;
  installationFile: string;
  backendFile: string;
  managedInputsFile: string;
  firstGrantDir: string;
  emittedUnitPath: string | null;
  unitSha256: string | null;
  serviceUser: string;
  expected: ExpectedSetupIdentity;
  hostIssuerPkcs8: Buffer;
  hostIssuerTrust: TrustAnchor;
  serviceIssuer: ReturnType<typeof makeEd25519Issuer>;
  bindingPolicy: Web2RuntimeBindingPolicy;
  plan: Web2InstallPlan;
  planDigest: string;
  activationDigest: string;
  profileHash: string;
  chainInstallationId: string;
  communityConfig: Web2InstallPlan["draft"]["configuration"];
  containers: Array<{ key: string; id: string; startedAt: string }>;
  exercisePublisherTopup(checkWizard: () => Promise<void>): Promise<void>;
  writeRegistrationConsumed(): Promise<void>;
  writeInstalledPlanAndAdmission(): Promise<void>;
  runFirstGrantImport(): Promise<void>;
  writePublishingActivationRestarting(): Promise<void>;
  writePublishingActivationApplied(): Promise<void>;
  close(): Promise<void>;
}

// Installed releases refuse any checkout or node_modules in their ancestors,
// including when the system temp directory lives under a workspace.
export async function createProvisionRuntimeDir(): Promise<string> {
  for (const parent of [process.env.PIRATE_TEST_RUN_PARENT, "/run/lock"]) {
    if (!parent?.startsWith("/run/") || /^\/run\/(?:user|private)(?:\/|$)/.test(parent)) continue;
    try {
      await access(parent, constants.W_OK | constants.X_OK);
    } catch {
      continue;
    }
    return mkdtemp(join(parent, "web2-act-"));
  }
  throw new Error("writable_test_parent_under_run_required");
}

export async function createActivationFixture(options: {
  root: string;
  legacy?: boolean;
  publisherTopup?: "consumed" | "reverted";
  installBeforeRegistration?: boolean;
  emitSystemd?: boolean;
  keepRuntimeDir?: boolean;
  hostname?: string;
  serverIpv4?: string;
  features?: string[];
  nowSec?: number;
}): Promise<BuiltActivationFixture> {
  const cleanups: Array<() => Promise<void> | void> = [];
  const cleanupAll = async () => {
    for (const fn of [...cleanups].reverse()) {
      await fn();
    }
  };
  try {
  const root = options.root;
  const serviceOrigin = "https://central.example.test";
  const managedOrigin = "https://publishing.example.test";
  const notice = "Testnet shared community setup notice.";
  const hostname = options.hostname ?? "songs.community.example";
  const installationId = hostname.replace(/\./g, "-");
  const origin = "https://" + hostname;
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const policyIssuedMs = (nowSec - 120) * 1000;

  const f = await hostedFixture(
    {
      serviceOrigin,
      noticeSha256: hashText(notice),
      controllerInitialWei: "0",
      publisherInitialWei: options.publisherTopup ? "100000000000000" : "0",
    },
    { chainId: TESTNET.chainId },
  );
  cleanups.push(() => f.close());

  const releaseRoot = join(root, "rel");
  const stateDir = join(root, "st");
  const keysDir = join(root, "k");
  const publicDir = join(root, "pub");
  const runtimeDir = await createProvisionRuntimeDir();
  if (!options.keepRuntimeDir) {
    cleanups.push(() => rm(runtimeDir, { recursive: true, force: true }));
  }
  const binDir = join(root, "bin");
  for (const d of [
    publicDir,
    join(stateDir, "inputs"),
    join(stateDir, "plans"),
    join(stateDir, "admission"),
    join(stateDir, "control"),
    join(stateDir, "wizard"),
    join(stateDir, "pairing"),
    join(stateDir, "provision"),
    join(stateDir, "maintenance"),
    join(stateDir, "service", "service-secrets"),
    join(keysDir, "roles"),
    join(keysDir, "signed"),
    join(keysDir, "agent", "control"),
    join(keysDir, "agent", "socket"),
    join(keysDir, "agent", "handoff"),
    binDir,
  ]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
  }
  const fakeDocker = join(binDir, "docker");
  const fakeCaddy = join(binDir, "caddy");
  const fakeCa = join(binDir, "ca.pem");
  await writeFile(fakeDocker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(fakeCaddy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(fakeCa, "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n", { mode: 0o600 });

  const bootstrap = await buildStubBootstrapRelease(releaseRoot);

  const ownerAccount = f.accounts.controller;
  const publisherAccount = f.accounts.publisher;
  const controller = ownerAccount.address.toLowerCase() as Hex;
  const publisher = publisherAccount.address.toLowerCase() as Hex;

  const recBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: hashText("pirate-setup-activation-v1"),
    origin: "https://recognition.example.test",
    signer: f.accounts.admin.address.toLowerCase(),
    providerBindingSha256: hashText("setup-activation-recognition-binding"),
  };
  const recognition = recognitionProfile({ ...recBase, sha256: hashJson(recBase) });

  // Execute real on-chain community registration on Anvil 6343.
  const inv = await f.invite({
    origin,
    controller: ownerAccount.address,
    publisher: publisherAccount.address,
  });
  inv.config.policies = {
    admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    moderationSigner: inv.config.policies.moderationSigner,
    recognition,
  };
  const cfgBytes = new TextEncoder().encode(canonical(inv.config));
  const cfgPin = await preparePin(cfgBytes, "application/json");
  f.pins.set(cfgPin.uri, cfgBytes);
  const preparedEnr = await f.prepare(
    { body: { ...inv.body, config: inv.config, uri: cfgPin.uri } },
    ownerAccount,
  );
  const before = options.installBeforeRegistration ? await f.local.getBlock() : null;
  const redeemRes = await f.post("/redeem", preparedEnr.registrationAuth);
  assert.equal(redeemRes.status, 200, JSON.stringify(redeemRes));
  await f.mine();
  const statusRes = await f.post("/status", preparedEnr.auth);
  assert.equal(statusRes.status, 200, JSON.stringify(statusRes));

  const enrollment = await loadEnrollment(f.db, preparedEnr.e.id);
  const regOp = (await allOperations(f.db, preparedEnr.e.id)).find((op) => op.kind === "registration");
  assert(regOp && regOp.state === "consumed" && regOp.tx_hash && regOp.raw);
  const transactionHash = regOp.tx_hash.toLowerCase() as Hex;
  const config = enrollment.plan.config;
  const communityKey = config.communityKey as Hex;

  const issuerDir = join(keysDir, "issuer");
  const hostIssuer = await initWeb2HostIssuer({
    issuerDir,
    keyId: installationId,
    excludeRoots: [stateDir, releaseRoot],
  });
  const hostIssuerPkcs8 = await readFile(join(issuerDir, "issuer-ed25519.pkcs8.der"));

  const baseIdentities = await createHostIdentities({
    record: publicDir,
    inputs: join(stateDir, "inputs"),
    roles: join(keysDir, "roles"),
    hostname,
    communityKey,
  });
  const identities = {
    ...baseIdentities,
    communityId: config.communityId as Hex,
    addresses: { ...baseIdentities.addresses, publisher },
  };
  const publisherPrivHex = Array.from({ length: 6 }, (_, i) => (i + 1).toString(16).padStart(64, "0")).find(
    (h) => privateKeyToAccount(("0x" + h) as Hex).address.toLowerCase() === publisher,
  );
  assert(publisherPrivHex);
  await writeFile(join(keysDir, "roles", "publisher.bin"), Buffer.from(publisherPrivHex, "hex"), { mode: 0o600 });
  const credInfo = await createServiceCredential(join(keysDir, "roles", "service-auth.txt"));
  const credential = (await readFile(join(keysDir, "roles", "service-auth.txt"), "utf8")).trim();

  const serviceIssuer = makeEd25519Issuer("central-service-issuer");
  const reviewedWindow = { validFrom: nowSec - 60, expiresAt: nowSec - 60 + TEN_YEAR_OWNER_WINDOW_SECONDS };
  const activeNowSec = nowSec;
  const hostPolicy = f.runtime.policy;
  const policyDoc = policyDocument(hostPolicy);
  const servicesDoc = {
    schema: "pirate.web2-host-services/1",
    chainRpcUrl: "https://rpc.example.test",
    signing: { origin: "https://signing.example.test", closureSha256: hashText("closure") },
    managedInputsTrust: serviceIssuer.trust,
    enrollment: { notice, policy: policyDoc },
    deployment: {
      freshness: { maxSafeBlockAgeSeconds: 300 },
      ipfsGateways: ["https://gateway.example.test"],
      managedOrigin,
      postingPeriod: { durationSeconds: 3600 },
      posts: { maxSizeBytes: 1024 * 1024, maxPerPeriod: 100 },
    },
    signingKeyId: "feed-key-1",
    moderationSigner: f.accounts.admin.address.toLowerCase(),
    recognition,
    controller,
    publishingWindow: reviewedWindow,
    communityId: identities.communityId,
    funding: { publisherMinimumWei: "100000000000000" },
  };

  const serviceUser = options.emitSystemd ? userInfo().username : "pirate";
  const facts: HostFacts = {
    schema: "pirate.web2-host-facts/1",
    installationId,
    hostname,
    serverIpv4: options.serverIpv4 ?? "93.184.216.34",
    serviceUser,
    features: (options.features ?? []) as HostFacts["features"],
    paths: {
      state: stateDir,
      plans: join(stateDir, "plans"),
      keys: keysDir,
      runtime: runtimeDir,
      issuer: issuerDir,
      signed: join(keysDir, "signed"),
      systemd: "/etc/systemd/system",
      canonicalCa: fakeCa,
      caddy: fakeCaddy,
      docker: fakeDocker,
      dockerSocket: "/run/docker.sock",
      tools: releaseRoot,
    },
    ports: { front: 8789, inner: 8790, upstream: 31443 },
    units: {
      web: `pirate-web2-${installationId}.service`,
      agent: `pirate-web2-agent-${installationId}.service`,
    },
    containerName: `pirate-${installationId}`,
    network: "n".repeat(64),
    daemonId: "ENGINE",
    containerConfig: { User: "1000:1000" },
    ...(options.legacy ? {} : { serviceCredentialSha256: credInfo.sha256 }),
  };

  const composed = await composeHost({
    facts,
    services: servicesDoc,
    identities,
    bootstrap,
    issuer: hostIssuer,
    now: policyIssuedMs,
  });

  const provisionCfg = { ...composed.provision };
  if (!options.emitSystemd) delete provisionCfg.systemd;
  delete provisionCfg.temporaryAgent;
  const provisionPath = join(root, "provision.json");
  await writeFile(provisionPath, JSON.stringify(provisionCfg), { mode: 0o600 });

  const prepared = (await runWeb2HostProvision(provisionPath, "prepare", {
    attemptId: "setup-1",
    now: () => nowMs,
  })) as { commitmentDigest: string };
  const bootstrapOut = join(keysDir, "signed", "bootstrap.json");
  const bindingPolicyOut = join(keysDir, "signed", "binding-policy.json");
  await signWeb2HostProvisionAttempt({
    issuerDir,
    provisionConfigFile: provisionPath,
    attemptId: "setup-1",
    expectedCommitmentDigest: prepared.commitmentDigest,
    bootstrapOutFile: bootstrapOut,
    bindingPolicyOutFile: bindingPolicyOut,
    now: () => nowMs,
  });
  const provResult = (await runWeb2HostProvision(provisionPath, "provision", {
    attemptId: "setup-1",
    bootstrapSignatureFile: bootstrapOut,
    bindingPolicySignatureFile: bindingPolicyOut,
    now: () => nowMs,
  })) as {
    diagnostics: { systemdUnit: { emittedUnitPath: string; unitSha256: string } | null };
  };
  const emittedUnitPath = provResult.diagnostics.systemdUnit?.emittedUnitPath ?? null;
  const unitSha256 = provResult.diagnostics.systemdUnit?.unitSha256 ?? null;

  const installationFile = join(stateDir, "service", "web2-local-installation.json");
  const backendFile = join(stateDir, "service", "service-secrets", "backend.json");
  const managedInputsFile = join(stateDir, "service", "service-secrets", "managed-inputs.json");
  const firstGrantDir = join(stateDir, "first-grant");
  const provisionDir = join(stateDir, "provision");
  const backend = await readPrivateJSON<{
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    managedInputsTrust: TrustAnchor;
    firstGrant?: {
      stateDirectory: string;
      serviceOrigin: string;
      managedOrigin: string;
      credentialSha256: Hex;
      publishingWindow: { validFrom: number; expiresAt: number };
    };
  }>(backendFile, 16 * 1024 ** 2);
  const bindingPolicy = backend.bindingPolicy.body;
  const profileBinding = bindingPolicy.graph.applicationBindings.find(
    (entry) => entry.name === "APPLICATION_PROFILE_HASH",
  );
  assert(profileBinding && typeof profileBinding.text === "string");
  const profileHash = profileBinding.text;

  // Build real draft, install plan, and signed wizard records matching web2-local-installation.ts.
  const deployment: ExpectedFirstGrant["deployment"] = {
    schema: "pirate.community-deployment/2",
    origin,
    name: config.app.label,
    planId: enrollment.plan.commitment.slice(2),
    postingPeriod: "local",
    rpcUrl: f.proxyUrl,
    ipfsGateways: ["https://gateway.example.test"],
    managedOrigin,
    directoryProfile: planDocument(enrollment.plan).profile,
    posts: {
      address: config.postsContract,
      runtimeCodeHash: hashText("posts-runtime-songs") as Hex,
      deploymentBlock: "0",
    },
    freshness: { maxSafeBlockAgeSeconds: "300" },
  };
  const draft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: config.app.label,
    origin,
    deployment,
    enrollment: before ? { ...statusRes.body, operations: [] } : statusRes.body,
    ...(before && { authorization: {
      enrollment: enrollmentDocument(preparedEnr.e),
      controllerSignature: preparedEnr.auth.controllerSignature,
    } }),
    configuration: config,
  });
  const regOpStatus = hostedEnrollmentStatusFrom(statusRes.body).operations.find((op) => op.kind === "registration")!;
  assert(regOpStatus && regOpStatus.receipt);
  const regReceipt = regOpStatus.receipt as { blockNumber: string; blockHash: Hex; transactionHash: Hex };
  const ingress = publicIngressFrom(bindingPolicy.ingress);
  const targetDigest = web2TargetDigest(bindingPolicy.target, ingress, bindingPolicy.nativeRuntimeDirectory);

  const plan: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: deployment.planId,
    installationId,
    durableScope: bindingPolicy.graph.durableScope,
    generation: 1,
    draft,
    releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest,
    targetDigest,
    hostFingerprint: bindingPolicy.hostFingerprint,
    enrollment: before ? {
      schema: "pirate.linux-web2-installation-authorization/1",
      enrollmentId: preparedEnr.e.id,
      controller,
      enrollmentSha256: canonicalDigest(draft.authorization!.enrollment),
      expiresAt: String(preparedEnr.e.expiresAt),
      includedBlock: String(before.number),
      includedBlockHash: before.hash,
      observedAt: String(nowSec),
      configurationRevision: 1,
      configurationSha256: canonicalDigest(config),
    } : {
      schema: "pirate.linux-web2-enrollment-evidence/1",
      transactionHash,
      registrationBlock: regReceipt.blockNumber,
      registrationBlockHash: regReceipt.blockHash,
      safeBlock: regReceipt.blockNumber,
      safeBlockHash: regReceipt.blockHash,
      observedAt: String(nowSec),
      configurationRevision: 1,
      configurationSha256: canonicalDigest(config),
    },
    registrationAuthority: {
      registrar: hostPolicy.registrar,
      registrarRevision: hostPolicy.registrarRevision,
      maxSafeBlockAgeSeconds: String(hostPolicy.maxSafeBlockAgeSeconds),
    },
  };
  const planDigest = canonicalDigest(plan);

  const unsignedCommitment = unsignedInstallationPlanCommitment({
    enrollmentId: draft.enrollment.enrollmentId,
    communityId: config.communityId,
    installationId: config.installationId,
    generation: plan.generation,
    planId: plan.planId,
    durableScope: plan.durableScope,
    releaseArtifactDigest: plan.releaseArtifactDigest as Hex,
    releaseSourceDigest: plan.releaseSourceDigest as Hex,
    targetDigest: plan.targetDigest,
    hostFingerprint: plan.hostFingerprint,
  });
  const commitmentSig = await ownerAccount.signTypedData(
    installationPlanCommitmentTypedData(enrollment.plan.profile, unsignedCommitment),
  );
  const installationCommitment = {
    schema: "pirate.web2-installation-plan-commitment/1",
    ...unsignedCommitment,
    controllerSignature: commitmentSig,
  };

  const scope = managedGrantScope({
    schema: "pirate.web2-owner-grant-scope/1",
    chainId: TESTNET.chainId,
    enrollmentId: preparedEnr.e.id as Hex,
    communityId: config.communityId as Hex,
    installationId: config.installationId as Hex,
    hostInstallationId: installationId,
    origin,
    controller,
    ownerWallet: controller,
    publisher,
    postsContract: config.postsContract as `0x${string}`,
    policy: config.policies.admission,
    deploymentDigest: hashJson(deployment),
  });
  const custodyBase = { keyReference: "publisher" as const, generation: 1 as const, installationId, publisher };
  const custody = { ...custodyBase, custodyBindingDigest: hashJson(custodyBase) };
  const grantCommitment = hashJson({
    communityId: scope.communityId,
    validFrom: reviewedWindow.validFrom,
    expiresAt: reviewedWindow.expiresAt,
    cred: credInfo.sha256,
  });
  const { schema: _s, ...scopeFields } = scope;
  const reg = buildRegistrationFromInput(
    {
      schema: "pirate.managed-registration-input/1",
      admissionReference: "initial:" + grantCommitment,
      deployment,
      scope: scopeFields,
      configurationSha256: hashJson(config),
      registrationOriginal: {
        plan: planDocument(enrollment.plan),
        rawTransaction: regOp.raw,
        transactionHash,
      },
      custody,
      credential: { keyReference: "service-auth", generation: 1, sha256: credInfo.sha256 },
      moderation: { budgetPeriod: "local", requestCap: 10 },
      grant: {
        limits: {
          songs: OWNER_GRANT_MAXIMA.songs,
          pinAdds: OWNER_GRANT_MAXIMA.pinAdds,
          pinBytes: String(OWNER_GRANT_MAXIMA.pinBytes),
          recognitionRequests: OWNER_GRANT_MAXIMA.recognitionRequests,
          postFeeWei: String(OWNER_GRANT_MAXIMA.postFeeWei),
        },
        validFrom: reviewedWindow.validFrom,
        expiresAt: reviewedWindow.expiresAt,
      },
    },
    serviceIssuer.trust,
  );
  const selection = selectionFor(reg);
  const consentData = consentForSelection(selection, deployment.directoryProfile.directory);
  const ownerGrantSig = await ownerAccount.signTypedData(
    ownerAuthorizationTypedData(consentData.authorization, {
      schema: "pirate.community-config/4",
      communityId: scope.communityId,
      chainId: TESTNET.chainId,
      directory: deployment.directoryProfile.directory,
    }),
  );
  const signedAuth = { authorization: consentData.authorization, signature: ownerGrantSig };
  const signedRegistration = serviceIssuer.sign(reg);
  const managedProfileHash = hashText("managed-profile-songs-v1") as Hex;
  const inputsRecord = await provisionWeb2ManagedServiceInputs({
    trust: serviceIssuer.trust,
    signing: serviceIssuer.signing,
    keyReference: serviceIssuer.trust.keyId,
    generation: 1,
    body: {
      schema: "pirate.linux-web2-managed-service-inputs/1",
      installationId,
      serviceTrust: serviceIssuer.trust,
      registration: signedRegistration,
      publisherPolicy: policyDoc,
      managedProfileGeneration: 1,
      managedProfileHash,
    },
  });
  const deliveryPacket = {
    commitment: grantCommitment,
    initialized: hashJson({ ok: true, registration: signedRegistration }),
    record: inputsRecord,
  };
  const deliveryBody = { packet: deliveryPacket, sealDigest: hashJson(deliveryPacket) };

  const attachmentOriginal = {
    schema: "pirate.web2-publishing-attachment/1" as const,
    selection,
    authorization: signedAuth,
    custodyBindingDigest: custody.custodyBindingDigest,
  };
  const attachment = publishingAttachment({
    ...attachmentOriginal,
    digest: hashJson(attachmentOriginal),
  });
  const pubActBody = web2PublishingActivationBodyFor({
    plan,
    attachment,
    managedProfileHash,
    managedProfileGeneration: 1,
  });
  const activationDigest = canonicalDigest(pubActBody);
  const containers = bindingPolicy.target.containers.map((c, idx) => ({
    key: c.key,
    id: String(idx + 1).repeat(64),
    startedAt: new Date(nowMs - 5_000).toISOString(),
  }));

  const pHash = policyHash(hostPolicy);
  const wire = (value: unknown): unknown =>
    JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  const preparedEnrollment = checkedHostedPreparation(
    {
      schema: "pirate.hosted-enrollment/1",
      enrollmentId: preparedEnr.e.id,
      expiresAt: preparedEnr.e.expiresAt,
      typedData: wire(enrollmentTypedData(preparedEnr.e)),
    },
    enrollment.plan,
    hostPolicy,
    preparedEnr.e.expiresAt - 1,
  );
  const wizardOrigPath = join(stateDir, "wizard", "web2-wizard-original.json");
  const wizardMarkerPath = join(stateDir, "wizard", "web2-wizard-initialized.json");

  const baseWizardJournal = (phase: "registered" | "running") => ({
    schema: "pirate.web2-wizard-original/1",
    revision: phase === "running" ? 5 : 3,
    policyHash: pHash,
    phase,
    pending: null,
    rejectedAuthorizations: [],
    request: {
      name: config.app.label,
      origin,
      controller,
      publisher,
    },
    plan: planDocument(enrollment.plan),
    deployment,
    prepared: preparedEnrollment,
    controllerSignature: preparedEnr.registrationAuth.controllerSignature,
    recipientProofs: [],
    enrollment: statusRes.body,
    installDraft: phase === "running" ? draft : null,
    installPlan:
      phase === "running"
        ? {
            planId: plan.planId,
            planDigest,
            installationId,
            binding: {
              planId: plan.planId,
              generation: plan.generation,
              durableScope: plan.durableScope,
              releaseArtifactDigest: plan.releaseArtifactDigest,
              releaseSourceDigest: plan.releaseSourceDigest,
              hostFingerprint: plan.hostFingerprint,
              targetDigest: plan.targetDigest,
            },
            summary: {
              name: draft.name,
              origin: draft.origin,
              controller: config.controller,
              publisher: config.publisher,
              communityId: config.communityId,
              registrationTransaction: before ? null : transactionHash,
              verifiedListing: false,
              namesEnabled: false,
              learningEnabled: false,
              danceEnabled: false,
            },
          }
        : null,
    installationCommitment: phase === "running" ? installationCommitment : null,
    observation:
      phase === "running"
        ? { planId: plan.planId, installationId, planDigest, state: "running" }
        : null,
    installationReselection: null,
  });

  async function writePrivateCanonical(path: string, value: unknown) {
    await writeFile(path, canonical(value) + "\n", { mode: 0o600 });
  }

  async function exercisePublisherTopup(checkWizard: () => Promise<void>) {
    assert(options.publisherTopup);
    const minimumWei = BigInt(servicesDoc.funding.publisherMinimumWei);
    const checkBalance = () => verifyDirectPaidStepBalance({
      client: f.runtime.client,
      expectedChainId: TESTNET.chainId,
      directory: config.directory,
      communityId: config.communityId,
      controller, publisher, payer: publisher, role: "publisher",
      minimumWei, maxSafeBlockAgeSeconds: hostPolicy.maxSafeBlockAgeSeconds,
      nowSeconds: f.runtime.now,
    });
    await f.rpc("anvil_setBalance", [publisher, "0x0"]);
    await f.mine();
    const recipientProofs = [{
      recipient: publisher,
      signature: await publisherAccount.signTypedData(enrollmentTypedData(preparedEnr.e)),
    }];
    // Hold safe behind inclusion. For the failure case, install a reverting
    // receiver after proof verification, just before the local transfer.
    f.state.heldSafe = `0x${(await f.local.getBlock()).number.toString(16)}`;
    if (options.publisherTopup === "reverted") {
      f.state.beforeSend = async () => { await f.rpc("anvil_setCode", [publisher, "0x60006000fd"]); };
    }
    const sending = { ...baseWizardJournal("running"), recipientProofs, pending: "topup", phase: "pending" };
    await writePrivateCanonical(wizardOrigPath, sending);
    const sent = await f.post("/initial-topup", { ...preparedEnr.auth, recipientProofs });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    // Lose the reply after dispatch. Only the registration and the original
    // pending action survive. A restarted Wizard reads status without sending.
    await writePrivateCanonical(wizardOrigPath, { ...sending, phase: "unknown" });
    const saveStatus = async (body: typeof sent.body, state: string) => {
      const enrollment = hostedEnrollmentStatusFrom(body);
      assert.equal(enrollment.operations.find(op => op.kind === "topup")?.state, state);
      await writePrivateCanonical(wizardOrigPath, { ...baseWizardJournal("running"), recipientProofs, enrollment });
    };
    if (options.publisherTopup === "reverted") {
      await checkWizard();
      const dispatched = await f.post("/status", preparedEnr.auth);
      assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
      await saveStatus(dispatched.body, "dispatched");
    }
    f.state.heldSafe = undefined;
    await f.mine();
    // The successful transfer has funded the publisher while the lost-reply
    // marker is still on disk. The other run persisted a dispatched transfer.
    if (options.publisherTopup === "consumed") assert.equal((await checkBalance()).effectiveWei, minimumWei);
    await checkWizard();
    const settled = await f.post("/status", preparedEnr.auth);
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    await saveStatus(settled.body, options.publisherTopup);
    if (options.publisherTopup === "reverted") {
      await assert.rejects(checkBalance(), /insufficient_publisher_balance/);
      // Simulate manual funding on Anvil without changing the saved receipt.
      await f.rpc("anvil_setCode", [publisher, "0x"]);
      await f.rpc("anvil_setBalance", [publisher, "0x" + minimumWei.toString(16)]);
      await f.mine();
    }
    assert.equal((await checkBalance()).effectiveWei, minimumWei);
    assert.equal(f.state.sendCount, 2);
  }

  async function writeRegistrationConsumed() {
    await writeFile(
      wizardMarkerPath,
      JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash: pHash }) + "\n",
      { mode: 0o600 },
    );
    await writePrivateCanonical(wizardOrigPath, baseWizardJournal("registered"));
  }

  async function writeInstalledPlanAndAdmission() {
    await writeFile(
      wizardMarkerPath,
      JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash: pHash }) + "\n",
      { mode: 0o600 },
    );
    await writePrivateCanonical(wizardOrigPath, baseWizardJournal("running"));
    const signedPlan = signRecord(plan, hostIssuer.trust, hostIssuerPkcs8);
    await writePrivateCanonical(join(stateDir, "plans", "web2-original.json"), signedPlan);
    const admissionBody = {
      schema: "pirate.linux-web2-host-admission/1",
      installationId,
      directoryInstallationId: draft.enrollment.installationId,
      communityId: draft.enrollment.communityId,
      generation: 1,
      issuedAt: bindingPolicy.issuedAt,
      expiresAt: bindingPolicy.expiresAt,
      hostFingerprint: bindingPolicy.hostFingerprint,
      releaseArtifactDigest: bootstrap.artifactDigest,
      targetDigest,
      draftDigest: canonicalDigest(draft),
      revokedPlanIds: [],
    };
    await writePrivateCanonical(
      bindingPolicy.currentAdmissionFile,
      signRecord(admissionBody, hostIssuer.trust, hostIssuerPkcs8),
    );
    // Pre-allocate 0-byte publishing activation slot just like web2-runtime-binding.ts.
    await writeFile(join(stateDir, "admission", "web2-publishing-activation.json"), "", { mode: 0o600 });
  }

  async function runFirstGrantImport() {
    if (options.legacy) {
      await remember(managedInputsFile, inputsRecord);
      return;
    }
    const agentCfg = { ...composed.agent };
    delete agentCfg.systemd;
    const agentPath = join(root, "agent.json");
    await writeFile(agentPath, JSON.stringify(agentCfg), { mode: 0o600 });

    const firstGrantTransport: FirstGrantHttpTransport = async (req) => {
      assert.equal(req.headers.get("authorization"), `Bearer ${credential}`);
      if (req.url === `${serviceOrigin}/v1/publishing-grants/offer`) {
        return new Response(
          JSON.stringify({ selection, commitment: grantCommitment, requestDigest: consentData.requestDigest }),
          { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
        );
      }
      if (req.url === `${serviceOrigin}/v1/publishing-grants/deliver`) {
        return new Response(JSON.stringify(deliveryBody), {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const hostAgent = await startWeb2HostAgent(agentPath, {
      firstGrantTransport,
      clock: { now: () => nowMs },
    });
    const holder = await processIdentity(process.pid);
    assert(holder);
    const clientLeaseDir = join(root, "fg-client-lease");
    await mkdir(clientLeaseDir, { recursive: true, mode: 0o700 });
    const clientLease = await acquireOperation(clientLeaseDir, "fg-op", installationId, holder, holder.pidNamespace);
    const channelAuth = await readFile(composed.agent.keyAuthenticationFile);
    const keyClient = await createManagedKeyClient({
      socket: hostAgent.socket,
      installationId,
      authenticationKey: channelAuth,
      lease: clientLease,
      clock: { now: () => nowMs },
    });
    try {
      const grantClient = await createWeb2GrantClient({
        stateDirectory: backend.firstGrant!.stateDirectory,
        managedInputsFile,
        pinnedOrigin: backend.firstGrant!.managedOrigin,
        credentialSha256: backend.firstGrant!.credentialSha256,
        reviewedWindow: backend.firstGrant!.publishingWindow,
        host: {
          bindingPolicy,
          managedInputsTrust: backend.managedInputsTrust,
          policy: hostPolicy,
        },
        installation: { draft, transactionHash, planDigest },
        lease: clientLease,
        publisherProof: { selected: async () => ({ address: publisher, custodyBindingDigest: custody.custodyBindingDigest }) },
        ownerVerification: {
          client: f.client,
          currentConfiguration: async () => config,
          now: () => activeNowSec,
          maxSafeBlockAgeSeconds: 300n,
          setup: true,
        },
        transport: createFirstGrantTransport(keyClient),
        now: () => activeNowSec,
      });
      await grantClient.fetchOffer();
      await grantClient.recordConsent(signedAuth);
      await grantClient.deliverAndStage();
      await grantClient.completeAttendedImport((approval) => keyClient.attestImport(approval));
    } finally {
      keyClient.dispose();
      await clientLease.release().catch(() => {});
      await hostAgent.close().catch(() => {});
    }
  }

  async function writePublishingActivationRestarting() {
    const signingJournal = await createWeb2SigningJournal(join(stateDir, "wizard"));
    await signingJournal.save({
      schema: "pirate.web2-signing-sidecar/1",
      selection,
      custodyBindingDigest: custody.custodyBindingDigest,
      authorization: consentData.authorization,
      accepted: signedAuth,
      attachmentPending: true,
      attachment,
    });
    const signedActivation = signRecord(pubActBody, hostIssuer.trust, hostIssuerPkcs8);
    await writePrivateCanonical(join(stateDir, "admission", "web2-publishing-activation.json"), signedActivation);
    await writePrivateCanonical(join(stateDir, "plans", "web2-publishing-activation-restart.json"), {
      schema: "pirate.web2-publishing-activation-restart/1",
      planId: plan.planId,
      planDigest,
      activationDigest,
      containers: containers.map((c) => ({ ...c, running: true })),
    });
  }

  async function writePublishingActivationApplied() {
    const signedActivation = signRecord(pubActBody, hostIssuer.trust, hostIssuerPkcs8);
    await writePrivateCanonical(join(stateDir, "admission", "web2-publishing-activation.json"), signedActivation);
    await writePrivateCanonical(join(stateDir, "plans", "web2-publishing-activation-applied.json"), {
      schema: "pirate.web2-publishing-activation-applied/1",
      planId: plan.planId,
      planDigest,
      activationDigest,
      containers,
    });
    await rm(join(stateDir, "plans", "web2-publishing-activation-restart.json"), { force: true });
    const signingJournal = await createWeb2SigningJournal(join(stateDir, "wizard"));
    await signingJournal.save({
      schema: "pirate.web2-signing-sidecar/1",
      selection,
      custodyBindingDigest: custody.custodyBindingDigest,
      authorization: consentData.authorization,
      accepted: signedAuth,
      attachmentPending: false,
      attachment,
    });
  }

  const expected: ExpectedSetupIdentity = {
    installationId,
    origin,
    communityId: config.communityId.toLowerCase(),
    controller,
    publisher,
    releaseSourceHead: bootstrap.sourceHead,
    releaseArtifactDigest: bootstrap.artifactDigest,
    commitment: prepared.commitmentDigest,
    revision: (options.features ?? []).includes("dance") ? 2 : 1,
    nowSeconds: activeNowSec,
    issuerDigest: hostIssuer.issuerDigest,
    provisionDir,
    ...(unitSha256 ? { unitSha256 } : {}),
  };

  return {
    root,
    releaseRoot,
    stateDir,
    keysDir,
    runtimeDir,
    provisionDir,
    installationFile,
    backendFile,
    managedInputsFile,
    firstGrantDir,
    emittedUnitPath,
    unitSha256,
    serviceUser,
    expected,
    hostIssuerPkcs8,
    hostIssuerTrust: hostIssuer.trust,
    serviceIssuer,
    bindingPolicy,
    plan,
    planDigest,
    activationDigest,
    profileHash,
    chainInstallationId: config.installationId,
    communityConfig: config,
    containers,
    exercisePublisherTopup,
    writeRegistrationConsumed,
    writeInstalledPlanAndAdmission,
    runFirstGrantImport,
    writePublishingActivationRestarting,
    writePublishingActivationApplied,
    close: cleanupAll,
  };
  } catch (error) {
    await cleanupAll();
    throw error;
  }
}

async function cliMain() {
  const { values } = parseArgs({
    strict: true,
    allowPositionals: false,
    options: {
      out: { type: "string" },
      stage: { type: "string" },
      hostname: { type: "string" },
      "server-ipv4": { type: "string" },
      now: { type: "string" },
      legacy: { type: "boolean" },
      "emit-systemd": { type: "boolean" },
    },
  });
  assert(values.out, "--out required");
  const stage = (values.stage ?? "confirmed") as FixtureStage;
  const fixture = await createActivationFixture({
    root: values.out,
    hostname: values.hostname,
    serverIpv4: values["server-ipv4"],
    nowSec: values.now ? Number(values.now) : undefined,
    legacy: values.legacy === true,
    emitSystemd: values["emit-systemd"] === true,
    keepRuntimeDir: true,
  });
  try {
    if (stage === "registration_consumed") {
      await fixture.writeRegistrationConsumed();
    } else if (stage === "installed") {
      await fixture.writeInstalledPlanAndAdmission();
    } else if (stage === "grant_imported") {
      await fixture.writeInstalledPlanAndAdmission();
      await fixture.runFirstGrantImport();
    } else if (stage === "restarting") {
      await fixture.writeInstalledPlanAndAdmission();
      await fixture.runFirstGrantImport();
      await fixture.writePublishingActivationRestarting();
    } else if (stage === "confirmed") {
      await fixture.writeInstalledPlanAndAdmission();
      await fixture.runFirstGrantImport();
      await fixture.writePublishingActivationRestarting();
      await fixture.writePublishingActivationApplied();
    }
    process.stdout.write(
      JSON.stringify({
        root: fixture.root,
        releaseRoot: fixture.releaseRoot,
        stateDir: fixture.stateDir,
        keysDir: fixture.keysDir,
        runtimeDir: fixture.runtimeDir,
        provisionDir: fixture.provisionDir,
        installationFile: fixture.installationFile,
        backendFile: fixture.backendFile,
        managedInputsFile: fixture.managedInputsFile,
        firstGrantDir: fixture.firstGrantDir,
        emittedUnitPath: fixture.emittedUnitPath,
        unitSha256: fixture.unitSha256,
        serviceUser: fixture.serviceUser,
        expected: fixture.expected,
        planId: fixture.plan.planId,
        planDigest: fixture.planDigest,
        activationDigest: fixture.activationDigest,
        profileHash: fixture.profileHash,
        chainInstallationId: fixture.chainInstallationId,
        communityConfig: fixture.communityConfig,
        containers: fixture.containers,
      }) + "\n",
    );
  } finally {
    await fixture.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await cliMain();
}
