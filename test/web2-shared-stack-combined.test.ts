/** Combined offline proof joining the installer/host agent/Python setup driver
 * with the reviewed shared central service snapshot (83aa6b96):
 * 1. Shared network profile single source of truth (deploy/linux re-exports packages/community).
 * 2. Real Python site.py + web2-host-setup-cli.py against real central/worker.ts:
 *    - cached login reuse across retries (no duplicate-login 403),
 *    - slow-setup + restart proof refresh past 60s site evidence & 300s login expiry
 *      with ONE DNS TXT value and byte-identical services JSON across service restart,
 *    - controller binding across renewal (foreign controller refused),
 *    - signed logout ending authorization to obtain POST /v1/host-settings (403 site_not_approved).
 * 3. Real composeHost -> signWeb2HostProvisionAttempt -> runWeb2HostProvision ->
 *    persistent startWeb2HostAgent -> web2ApplicationReleaseBody + signWeb2Record("application-release")
 *    -> web2NativeOriginal -> real services/linux-community.ts readback/2 ->
 *    real central/worker.ts /prepare + /redeem -> publisher top-up from zero
 *    with lost reply, restart and safe reconciliation -> real createWeb2GrantClient
 *    against real /v1/publishing-grants/offer + /v1/publishing-grants/deliver ->
 *    authenticateInstalledWeb2ManagedServiceInputs. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import { getAddress, sha256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import * as hostNetworkProfile from "../deploy/linux/web2-network-profile.ts";
import * as communityNetworkProfile from "../packages/community/web2-network-profile.ts";

import { openSqliteD1 } from "../deploy/linux/d1-sqlite.ts";
import { acquireOperation, processIdentity } from "../deploy/linux/backend-state.ts";
import { canonicalDigest, readPrivateJSON, signRecord, verifyRecord, type SignedRecord } from "../deploy/linux/installed-records.ts";
import type { Web2BootstrapRelease } from "../deploy/linux/installed-release.ts";
import { createManagedKeyClient } from "../deploy/linux/managed-key-channel.ts";
import { readVerifiedFundingBalances } from "../deploy/linux/web2-direct-balance.ts";
import { createWeb2GrantClient } from "../deploy/linux/web2-grant-client.ts";
import { consentForSelection } from "../deploy/linux/web2-grant-contract.ts";
import { createFirstGrantTransport } from "../deploy/linux/web2-grant-transport.ts";
import { startWeb2HostAgent } from "../deploy/linux/web2-host-agent.ts";
import { composeHost, type HostFacts } from "../deploy/linux/web2-host-compose.ts";
import { initWeb2HostIssuer, signWeb2HostProvisionAttempt } from "../deploy/linux/web2-host-issuer.ts";
import { createHostIdentities, createServiceCredential } from "../deploy/linux/web2-host-keys.ts";
import { runWeb2HostProvision } from "../deploy/linux/web2-host-provision.ts";
import { authenticateInstalledWeb2ManagedServiceInputs } from "../deploy/linux/web2-managed-service-inputs.ts";
import type { Web2RuntimeBindingPolicy } from "../deploy/linux/web2-runtime-binding.ts";
import { serviceInterfaceBytes } from "../deploy/linux/web2-service-interface.ts";
import { communityMigrations } from "../harness/package-migrations.ts";
import { provisionRuntime } from "./fixtures/web2-provision-runtime.ts";
import { hostedFixture, lower } from "./fixtures/hosted-community-enrollment.ts";

import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { enrollmentDocument, enrollmentTypedData, policyDocument } from "../packages/community/hosted-enrollment.ts";
import { ensureBudgetNamespace, loadEnrollment, ownHostedSchemaContext } from "../packages/community/hosted-enrollment-store.ts";
import { preparePin } from "../packages/community/ipfs.ts";
import { nativeCanonical, nativeDigest } from "../packages/community/native-business-binding.ts";
import { ordinarySignInMessage } from "../packages/community/ordinary-sign-in.ts";
import { ownerAuthorizationTypedData } from "../packages/community/owner-authorization-typed-data.ts";
import { CATALOG_OWNER_POLICY_HASH, CATALOG_OWNER_POLICY_VERSION } from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import { directoryV3Abi } from "../packages/community/web2-directory.ts";
import { installationPlanCommitmentTypedData } from "../packages/community/web2-installation-commitment.ts";
import {
  initializeWeb2NativeOriginal,
  web2ApplicationReleaseBody,
  web2NativeOriginal,
} from "../packages/community/web2-native-business-binding.ts";
import {
  OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
  SUPPORTED_SIGNING_PURPOSES,
  verifyOperatorSigningHelperPreflight,
} from "../packages/community-setup/operator-signing-preflight.ts";
import { checkedSigningRequest } from "../apps/community-wizard/src/web2-primary-signing.ts";
import { createWeb2Wallet } from "../apps/community-wizard/src/web2-wallet.ts";
import type { SiteLoginRequestData } from "../apps/community-wizard/src/web2-site-login.ts";
import communityApplication, { type LinuxCommunityEnv } from "../services/linux-community.ts";
import { operatorSigningClosureSha256, type OperatorSigningClosure } from "../services/managed-publishing-worker.ts";
import { configuredDynamicRecognitionRuntime, type SharedRecognitionServicePolicy } from "../services/shared-recognition-configuration.ts";
import { recognitionWorker } from "../services/shared-recognition-worker.ts";
import { createInstallationVerifierWorker } from "../central/installation-verifier/worker.ts";
import { CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256, CENTRAL_TEN_YEAR_SECONDS, networks } from "../central/network.ts";
import signingDefaultWorker, { type SigningPageWorkerEnv } from "../central/publishing/signing-worker.ts";
import publishingDefaultWorker, { type SharedPublishingWorkerEnv } from "../central/publishing/worker.ts";
import { recognitionAvailabilityResponse, type SharedRecognitionAvailabilityEnv } from "../central/recognition/availability.ts";
import { initialBootstrapSql, verifyStackMigrations } from "../central/stack/prepare-deploy.ts";
import { createCentralWorker, type Env } from "../central/worker.ts";
import type { SiteRequest } from "../central/site-evidence/issuer.ts";

async function applySqlDir(db: ReturnType<typeof openSqliteD1>, relDir: string) {
  const dir = join(process.cwd(), relDir);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort();
  for (const file of files) {
    await db.exec(await readFile(join(dir, file), "utf8"));
  }
}

const runFile = promisify(execFile);

function makeEd25519(keyId: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust = {
    keyId,
    spki: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ type: "pkcs8", format: "der" });
  return {
    trust,
    pkcs8,
    secretJson: JSON.stringify({ keyId, pkcs8: pkcs8.toString("base64") }),
    sign: <T>(body: T) => signRecord(body, trust, pkcs8),
  };
}

function derLen(len: number): Buffer {
  if (len < 128) return Buffer.from([len]);
  if (len < 256) return Buffer.from([0x81, len]);
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff]);
}
function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derSeq(...parts: Buffer[]): Buffer { return derTag(0x30, Buffer.concat(parts)); }
function derSet(...parts: Buffer[]): Buffer { return derTag(0x31, Buffer.concat(parts)); }
function derInt(bytes: Buffer): Buffer {
  return derTag(0x02, bytes[0]! >= 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes);
}
function derBitString(bytes: Buffer): Buffer { return derTag(0x03, Buffer.concat([Buffer.from([0x00]), bytes])); }
function derOctetString(bytes: Buffer): Buffer { return derTag(0x04, bytes); }
function derOid(bytes: readonly number[]): Buffer { return derTag(0x06, Buffer.from(bytes)); }
function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const str = String(date.getUTCFullYear() % 100).padStart(2, "0") +
    pad(date.getUTCMonth() + 1) + pad(date.getUTCDate()) +
    pad(date.getUTCHours()) + pad(date.getUTCMinutes()) + pad(date.getUTCSeconds()) + "Z";
  return derTag(0x17, Buffer.from(str, "ascii"));
}
function derContext(num: number, content: Buffer, constructed = true): Buffer {
  return derTag((constructed ? 0xa0 : 0x80) | num, content);
}

function makeLeafCert(hostname: string, nowSeconds: number): { cert: X509Certificate; spkiSha256: string } {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spkiDer = pair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const spkiSha256 = createHash("sha256").update(spkiDer).digest("hex");
  const sigAlg = derSeq(derOid([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02]));
  const name = derSeq(derSet(derSeq(derOid([0x55, 0x04, 0x03]), derTag(0x0c, Buffer.from(hostname, "utf8")))));
  const nowMs = nowSeconds * 1000;
  const validity = derSeq(derUtcTime(new Date(nowMs - 3_600_000)), derUtcTime(new Date(nowMs + 86_400_000 * 30)));
  const extensions: Buffer[] = [
    derSeq(derOid([0x55, 0x1d, 0x13]), Buffer.from([0x01, 0x01, 0xff]), derOctetString(derSeq())),
    derSeq(
      derOid([0x55, 0x1d, 0x11]),
      derOctetString(derSeq(derContext(2, Buffer.from(hostname, "ascii"), false))),
    ),
  ];
  const serial = randomBytes(8);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const tbs = derSeq(
    derContext(0, derInt(Buffer.from([2]))),
    derInt(serial),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    derContext(3, derSeq(...extensions)),
  );
  const sig = cryptoSign("sha256", tbs, pair.privateKey);
  const certDer = derSeq(tbs, sigAlg, derBitString(sig));
  return { cert: new X509Certificate(certDer), spkiSha256 };
}

async function createFakeDocker(binDir: string): Promise<string> {
  const path = join(binDir, "docker");
  await writeFile(
    path,
    `#!/usr/bin/env sh
set -eu
if [ "$1" = "info" ]; then printf '%s\\n' "ENGINE"; exit 0; fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  if [ "$3" = "--format" ]; then printf '%s\\n' '{"User":"1000:1000"}'; else printf '%s\\n' "sha256:${"4".repeat(64)}"; fi
  exit 0
fi
if [ "$1" = "network" ] && [ "$2" = "inspect" ]; then printf '%s\\n' "${"n".repeat(64)}"; exit 0; fi
exit 0
`,
    { mode: 0o755 },
  );
  await chmod(path, 0o755);
  return path;
}

async function buildStubBootstrapRelease(releaseRoot: string): Promise<Web2BootstrapRelease> {
  const migrationsDir = join(process.cwd(), "apps/community-wizard/infra/migrations");
  const migrationNames = communityMigrations(await readdir(migrationsDir), {
    rewards: true, ownerPublishing: true, v4: true, rewardClosure: true,
    media: true, dance: true, quicknet: true, privateDance: true, liveSwarm: true, studyGraderV5: true,
  });
  const { stdout } = await runFile(
    "/usr/bin/python3",
    ["-B", join(process.cwd(), "deploy/linux/split-migrations.py"), migrationsDir, JSON.stringify(migrationNames)],
    { maxBuffer: 64 * 1024 ** 2 },
  );
  const migrations = JSON.parse(stdout) as { name: string; sha256: string }[];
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
    "migration-plan.json": JSON.stringify({ schema: "pirate.linux-migration-plan/1", migrations }),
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

async function thawDirTree(root: string): Promise<void> {
  await chmod(root, 0o755).catch(() => {});
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) await thawDirTree(full);
    else await chmod(full, 0o644).catch(() => {});
  }
}

test("deploy/linux/web2-network-profile re-exports the single packages/community profile", () => {
  assert.equal(hostNetworkProfile.WEB2_NETWORKS, communityNetworkProfile.WEB2_NETWORKS);
  const testnet = hostNetworkProfile.selectedWeb2Network("testnet");
  assert.equal(testnet.chainId, 6343);
  assert.equal(testnet.sharedRegistrarRevision, "10");
  assert.equal(testnet.registrarValidUntil, 2112969986);
  assert.throws(() => hostNetworkProfile.selectedWeb2Network("mainnet"), /central_network_disabled/);
});

async function dropToCallerAndMakeRoot(): Promise<string> {
  // Root CI runs this file under `sudo unshare --net` where uid is 0, while
  // central/site-evidence/issuer.ts enforces uid > 0 and site.py enforces real
  // caller file ownership. Drop to the ordinary sudo/checkout caller before
  // creating temporary directories or spawning subprocesses (same pattern as
  // test/web2-fresh-host-pipeline.test.ts).
  let parent = tmpdir();
  if (process.getuid?.() === 0) {
    const caller = { uid: Number(process.env.SUDO_UID), gid: Number(process.env.SUDO_GID) };
    const checkout = await lstat(dirname(import.meta.dirname));
    const account = [caller, checkout].find(({ uid, gid }) =>
      Number.isSafeInteger(uid) && uid > 0 && Number.isSafeInteger(gid) && gid > 0,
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
    try { await access(parent, constants.R_OK | constants.W_OK | constants.X_OK); }
    catch { parent = "/tmp"; }
    process.env.TMPDIR = parent;
  }
  assert.notEqual(process.getuid?.(), 0);
  assert.notEqual(process.geteuid?.(), 0);
  assert.notEqual(process.getgid?.(), 0);
  assert.notEqual(process.getegid?.(), 0);
  return mkdtemp(join(parent, "combined-stack-"));
}

test("combined host + central proof: Python slow-setup refresh & logout, host key agent application-release + readback/2, and provisioned first-grant delivery", { timeout: 120_000 }, async (t) => {
  const cleanups: Array<() => Promise<void> | void> = [];
  t.after(async () => {
    for (const fn of [...cleanups].reverse()) {
      await fn();
    }
  });
  const root = await dropToCallerAndMakeRoot();
  const releaseRoot = join(root, "rel");
  cleanups.push(async () => {
    await thawDirTree(releaseRoot);
    await rm(root, { recursive: true, force: true });
  });

  const noticeText = "Combined shared testnet community setup notice.";
  const publisherMinimumWei = "200000000000000";
  const f = await hostedFixture(
    {
      noticeSha256: hashText(noticeText),
      maxSafeBlockAgeSeconds: 600,
      controllerInitialWei: "0",
      publisherInitialWei: publisherMinimumWei,
      recipientCeiling: "500000000000000000",
      communityCeiling: "500000000000000000",
      globalCeiling: "1000000000000000000",
    },
    { chainId: 6343 },
  );
  cleanups.push(() => f.close());

  const rpcUrl = "https://rpc.testnet.example/";
  const gatewayUrl = "https://ipfs.testnet.example/ipfs/";
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (raw === rpcUrl) return realFetch(f.proxyUrl, init);
    if (raw.startsWith(gatewayUrl)) return realFetch(f.proxyUrl + "/ipfs/" + raw.slice(gatewayUrl.length), init);
    if (raw.startsWith("http://127.0.0.1:")) return realFetch(input, init);
    assert.fail("unexpected external fetch: " + raw);
  });

  // 1. Migrated D1 databases for central stack (zero Alchemy dependency so root CI runs it directly)
  await verifyStackMigrations();
  const registrarDb = openSqliteD1(":memory:");
  const communitiesDb = openSqliteD1(":memory:");
  const availabilityDb = openSqliteD1(":memory:");
  const publishingDb = openSqliteD1(":memory:");
  const recognitionDb = openSqliteD1(":memory:");
  cleanups.push(() => {
    registrarDb.close();
    communitiesDb.close();
    availabilityDb.close();
    publishingDb.close();
    recognitionDb.close();
  });

  await applySqlDir(registrarDb, "central/stack/migrations/registrar");
  const regDir = join(process.cwd(), "central/stack/migrations/registrar");
  const regFiles = (await readdir(regDir)).filter((name) => name.endsWith(".sql")).sort();
  await registrarDb.exec(`
    CREATE TABLE _cf_METADATA ( key INTEGER PRIMARY KEY, value BLOB );
    CREATE TABLE "__alchemy_migrations" ( id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric, name text, applied_at TEXT );
  `);
  const regMigrations: Array<{ name: string; hash: string }> = [];
  for (let i = 0; i < regFiles.length; i++) {
    const name = regFiles[i]!;
    const hash = createHash("sha256").update(await readFile(join(regDir, name), "utf8")).digest("hex");
    regMigrations.push({ name, hash });
    await registrarDb
      .prepare('INSERT INTO "__alchemy_migrations"(id, hash, created_at, name, applied_at) VALUES(?, ?, ?, ?, ?)')
      .bind(i + 1, hash, null, name, "2027-01-01 00:00:00")
      .run();
  }
  const schemaContext = ownHostedSchemaContext({
    schema: "pirate.hosted-schema-alchemy/1",
    table: "__alchemy_migrations",
    migrations: regMigrations,
  });
  await applySqlDir(communitiesDb, "central/migrations");
  await applySqlDir(availabilityDb, "central/stack/migrations/availability");
  await applySqlDir(publishingDb, "central/stack/migrations/publishing");
  await applySqlDir(recognitionDb, "central/stack/migrations/recognition");

  const dbs = {
    journal: registrarDb as unknown as D1Database,
    communities: communitiesDb as unknown as D1Database,
    availability: availabilityDb as unknown as D1Database,
    publishing: publishingDb as unknown as D1Database,
    recognition: recognitionDb as unknown as D1Database,
  };

  // 2. Cryptographic authorities and stage policy
  const serviceIssuer = makeEd25519("central-testnet-service");
  const primaryIssuer = makeEd25519("central-testnet-primary");
  const recognitionSignerKey = generatePrivateKey();
  const recognitionSigner = privateKeyToAccount(recognitionSignerKey);
  const moderationSignerKey = generatePrivateKey();
  const moderationSigner = privateKeyToAccount(moderationSignerKey);
  const verifierRequestKey = randomBytes(32).toString("hex");
  const verifierAnswerKey = randomBytes(32).toString("hex");

  const serviceOrigin = f.runtime.policy.serviceOrigin;
  const publishingOrigin = "https://publishing.central.example";
  const recognitionOrigin = "https://recognition.central.example";
  const signingOrigin = "https://signing.central.example";
  const verifierEndpoint = "https://verifier.central.example/v1/observe";
  const verifierId = "central-testnet-verifier";
  const sourceHead = "a".repeat(40);
  const shipmentSha256 = "b".repeat(64);

  // Mutable simulated clock for Part A slow-setup simulation, switched to live wall clock for Part B
  let clockNow = Math.floor(Date.now() / 1000);
  let useWallClock = false;
  const nowSec = () => (useWallClock ? Math.floor(Date.now() / 1000) : clockNow);

  const recognitionBinding = {
    schema: "pirate.managed-recognition-binding/1" as const,
    namespace: hashText("combined-testnet-catalog"),
    catalogOrigin: "https://api-v2.acrcloud.com",
    bucketId: "1",
    projectId: "combined-testnet-project",
    identifyHost: "identify-eu-west-1.acrcloud.com",
    accessKeySha256: hashJson({ accessKey: "offline-access-key" }),
    associationEvidenceSha256: hashText("combined-association"),
  };
  const recognitionProfileBase = {
    schema: "pirate.recognition-profile/1" as const,
    namespace: recognitionBinding.namespace,
    origin: recognitionOrigin,
    signer: lower(recognitionSigner.address),
    providerBindingSha256: hashJson(recognitionBinding),
  };
  const recognitionProfile = { ...recognitionProfileBase, sha256: hashJson(recognitionProfileBase) };
  const pubJournal = { epoch: hashText("pub-epoch-1"), restoreAnchorSha256: hashText("pub-anchor-1") };
  const recJournal = { epoch: hashText("rec-epoch-1"), restoreAnchorSha256: hashText("rec-anchor-1") };
  const managedProfileHash = hashText("central-testnet-managed-profile-v1");
  const registrarValidUntil = networks.testnet.registrar.validUntil;

  const signingHtml = new TextEncoder().encode("<!doctype html><html><body>operator-signing</body></html>");
  const signingJs = new TextEncoder().encode("console.log('signing');");
  const signingClosure: OperatorSigningClosure = {
    schema: "pirate.operator-signing-closure/1",
    origin: signingOrigin,
    contentSecurityPolicy: OPERATOR_SIGNING_CONTENT_SECURITY_POLICY,
    supportedPurposes: [...SUPPORTED_SIGNING_PURPOSES],
    files: [
      { path: "/operator-signing", sha256: sha256(signingHtml), contentType: "text/html" },
      { path: "/assets/app.js", sha256: sha256(signingJs), contentType: "text/javascript" },
    ],
  };
  const signingClosureSha256 = operatorSigningClosureSha256(signingClosure);

  const recognitionServicePolicy: SharedRecognitionServicePolicy = {
    schema: "pirate.shared-recognition-service-policy/1",
    profile: recognitionProfile,
    binding: recognitionBinding,
    journal: recJournal,
    quotas: { service: 10, community: 2 },
    dailySongs: 2,
    publishingOrigin,
    publishingJournal: pubJournal,
    maxCommunities: 100,
  };
  const signedRecognitionPolicy = serviceIssuer.sign(recognitionServicePolicy);

  // Configure Anvil DirectoryV3 at verified MegaETH testnet revision 10
  const registrarKeyHex = generatePrivateKey();
  const registrarAccount = privateKeyToAccount(registrarKeyHex);
  const funderKeyHex = generatePrivateKey();
  const funderAccount = privateKeyToAccount(funderKeyHex);
  for (const acct of [registrarAccount, funderAccount]) {
    const txHash = await f.wallet.sendTransaction({
      account: f.accounts.admin,
      to: acct.address,
      value: 1_000_000_000_000_000_000n,
    });
    assert.equal((await f.local.waitForTransactionReceipt({ hash: txHash })).status, "success");
  }
  for (let rev = 1; rev < networks.testnet.registrar.revision; rev++) {
    const tx = await f.wallet.writeContract({
      account: f.accounts.admin,
      address: f.policy.deployment.directory,
      abi: directoryV3Abi,
      functionName: "configureRegistrar",
      args: [
        registrarAccount.address,
        BigInt(registrarValidUntil),
        BigInt(networks.testnet.registrar.totalLimit),
        BigInt(rev),
      ],
    });
    assert.equal((await f.local.waitForTransactionReceipt({ hash: tx })).status, "success");
  }
  await f.mine();
  const blockTs = Number((await f.local.getBlock()).timestamp);
  if (blockTs > clockNow) clockNow = blockTs;

  const liveStagePolicy = {
    ...f.runtime.policy,
    registrar: lower(registrarAccount.address),
    funder: lower(funderAccount.address),
    registrarRevision: String(networks.testnet.registrar.revision),
  };
  await ensureBudgetNamespace(dbs.journal, liveStagePolicy);

  const deploymentTemplate = {
    rpcUrl,
    managedOrigin: publishingOrigin,
    ipfsGateways: [gatewayUrl.slice(0, -"/ipfs/".length)],
    postingPeriod: "local",
    freshness: { maxSafeBlockAgeSeconds: String(f.runtime.policy.maxSafeBlockAgeSeconds) },
    posts: f.posts,
  };
  const liveRegistrationConfig = {
    schema: "pirate.hosted-community-runtime/1" as const,
    policy: policyDocument(liveStagePolicy),
    rpcUrl,
    configurationGateway: gatewayUrl,
    schemaContext,
    primary: { ...primaryIssuer.trust, routes: [], shared: true },
  };
  const regConfigJson = canonical(liveRegistrationConfig);
  const regConfigHash = hashText(regConfigJson);

  const siteDnsRecords = new Map<string, { addresses: string[]; txt: string }>();
  const siteChallengeBodies = new Map<string, { http: string; https: string }>();
  const siteReadbacks = new Map<string, (url: URL) => Promise<Response>>();
  const sitePeers = new Map<string, { ipv4: string; leaf: ReturnType<typeof makeLeafCert> }>();

  const verifierWorker = createInstallationVerifierWorker({
    clock: nowSec,
    web2: {
      resolverId: "offline-dns",
      async resolve({ hostname }) {
        const peer = sitePeers.get(hostname);
        assert.ok(peer, `no peer for ${hostname}`);
        const tNow = nowSec();
        return {
          resolverId: "offline-dns",
          hostname,
          ipv4Addresses: [peer.ipv4],
          observedAt: tNow - 1,
          expiresAt: tNow + 60,
        };
      },
    },
    siteDns: {
      async resolveSiteDns({ hostname }) {
        const row = siteDnsRecords.get(hostname);
        if (!row) throw new Error("dns_not_published");
        const tNow = nowSec();
        // Real 60-second DNS-TTL-bounded site evidence lifetime!
        return { ...row, observedAt: tNow - 1, expiresAt: tNow + 60 };
      },
    },
    siteChallenge: {
      async readChallenge({ hostname, ipv4, port }) {
        const row = siteChallengeBodies.get(hostname);
        if (!row) throw new Error("challenge_not_published");
        return { status: 200, body: port === 80 ? row.http : row.https, peerIpv4: ipv4 };
      },
    },
    transport: {
      async read(target) {
        const handler = siteReadbacks.get(target.hostname);
        assert.ok(handler, `no site readback for ${target.hostname}`);
        const res = await handler(new URL("https://" + target.hostname + target.path));
        const body = new Uint8Array(await res.arrayBuffer());
        const peer = sitePeers.get(target.hostname)!;
        return {
          status: res.status,
          redirected: false,
          headers: res.headers,
          body,
          tlsVerified: true,
          tlsProtocol: "TLSv1.3",
          peerIpv4: target.ipv4,
          peerIpv6: null,
          peerCertificate: peer.leaf.cert,
          peerSpkiSha256: peer.leaf.spkiSha256,
        };
      },
    },
  });

  const verifierConfigJson = canonical({ network: "testnet", verifierId, endpoint: verifierEndpoint });
  const verifierKeysJson = JSON.stringify({ verifierId, requestKey: verifierRequestKey, answerKey: verifierAnswerKey });
  const verifierBinding = {
    fetch: async (input: string | Request, init?: RequestInit) => {
      const res = await verifierWorker.fetch(input instanceof Request ? input : new Request(input, init), {
        NETWORK: "testnet",
        SERVICE_ORIGIN: serviceOrigin,
        INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
        INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
      });
      if (res.status !== 200) {
        bridgeTrace.push(`verifier ${res.status} ${(await res.clone().text()).slice(0, 200)}`);
      }
      return res;
    },
  };

  const bootSql = initialBootstrapSql({
    publishingOrigin,
    publishingJournal: pubJournal,
    recognitionServicePolicy: signedRecognitionPolicy,
    serviceTrust: serviceIssuer.trust,
  });
  await publishingDb.exec(bootSql.publishingSql);
  await recognitionDb.exec(bootSql.recognitionSql);

  const signingEnv: SigningPageWorkerEnv = {
    NETWORK: "testnet",
    PUBLISHING_ORIGIN: publishingOrigin,
    OPERATOR_SIGNING_PROFILE_JSON: canonical(signingClosure),
    OPERATOR_SIGNING_CLOSURE_SHA256: signingClosureSha256,
    ASSETS: {
      async fetch(input: string | URL | Request) {
        const p = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url).pathname;
        if (p === "/operator-signing") return new Response(signingHtml, { headers: { "content-type": "text/html; charset=utf-8" } });
        if (p === "/assets/app.js") return new Response(signingJs, { headers: { "content-type": "text/javascript; charset=utf-8" } });
        return new Response(null, { status: 404 });
      },
    } as unknown as Fetcher,
  };
  const signingService = {
    fetch: (input: string | Request, init?: RequestInit) =>
      signingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), signingEnv),
  };

  const pubEnv: SharedPublishingWorkerEnv = {
    NETWORK: "testnet",
    DB: dbs.publishing,
    REGISTRAR_DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    MEDIA: {} as R2Bucket,
    JOBS: { async send() {} } as unknown as Queue<{ admissionId: string }>,
    SERVICE_ORIGIN: publishingOrigin,
    SERVICE_PROFILE_HASH: managedProfileHash,
    SERVICE_BUDGET_PERIOD: "local",
    SERVICE_REQUEST_CAP: "5",
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
    ACRCLOUD_ACCESS_SECRET: "offline-access-secret",
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    PRIMARY_TRUST_JSON: canonical(primaryIssuer.trust),
    PUBLISHING_JOURNAL_JSON: canonical(pubJournal),
    MODERATION_SIGNER_PRIVATE_KEY: moderationSignerKey,
    FILEBASE_IPFS_TOKEN: "offline-filebase-token",
  };
  const publishingService = {
    fetch: (input: string | Request, init?: RequestInit) =>
      publishingDefaultWorker.fetch(input instanceof Request ? input : new Request(input, init), pubEnv),
  };

  const recEnv: SharedRecognitionAvailabilityEnv = {
    NETWORK: "testnet",
    DB: dbs.recognition,
    ADMISSION_DB: dbs.publishing,
    JOBS: { async send() {} } as unknown as Queue<never>,
    RECOGNITION_SERVICE_POLICY_JSON: canonical(signedRecognitionPolicy),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    RECOGNITION_SIGNER_PRIVATE_KEY: recognitionSignerKey,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
    ACRCLOUD_ACCESS_SECRET: "offline-access-secret",
    ACRCLOUD_CATALOG_TOKEN: "offline-catalog-token",
  };
  const recognitionService = {
    fetch: (input: string | Request, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === "GET" && new URL(req.url).pathname === "/v1/internal/availability") {
        return recognitionAvailabilityResponse(recEnv);
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    },
  };

  const approvedReleasesJson = JSON.stringify([
    { sourceHead, files: { "service-interface.json": CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256 } },
  ]);
  const grantServiceConfigJson = canonical({
    publishingOrigin,
    journal: pubJournal,
    managedProfileHash,
    deployment: deploymentTemplate,
    moderation: { budgetPeriod: "local", requestCap: 5 },
    maxCommunities: 4,
  });
  const hostSettingsConfigJson = canonical({
    schema: "pirate.central-host-settings-config/1",
    sourceHead,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
    signingOrigin,
    signingClosureSha256,
    publisherMinimumWei,
    notice: noticeText,
    signingKeyId: "feed",
    moderationSigner: lower(moderationSigner.address),
    recognition: {
      profile: recognitionProfile,
      binding: recognitionBinding,
    },
  });

  const baseEnv: Env = {
    NETWORK: "testnet",
    DB: dbs.journal,
    COMMUNITIES: dbs.communities,
    INSTALL_AVAILABILITY: dbs.availability,
    PUBLISHING_DB: dbs.publishing,
    INSTALLATION_VERIFIER: verifierBinding,
    SIGNING_SERVICE: signingService,
    PUBLISHING_SERVICE: publishingService,
    RECOGNITION_SERVICE: recognitionService,
    INSTALLATION_VERIFIER_CONFIG: verifierConfigJson,
    INSTALLATION_VERIFIER_KEYS: verifierKeysJson,
    INSTALL_APPROVED_RELEASES: approvedReleasesJson,
    CONTRACT_REGISTRAR_VALID_UNTIL: String(registrarValidUntil),
    DAILY_SETTINGS_READS: "5",
    REQUIRE_CREDENTIAL_BINDING: "true",
    HOSTED_COMMUNITY_PROFILE: "hosted-enrollment",
    HOSTED_COMMUNITY_CONFIGURATION_JSON: regConfigJson,
    HOSTED_COMMUNITY_CONFIGURATION_SHA256: regConfigHash,
    HOSTED_REGISTRAR_PRIVATE_KEY: registrarKeyHex,
    HOSTED_REGISTRAR_UNTIL: String(registrarValidUntil),
    HOSTED_FUNDER_PRIVATE_KEY: funderKeyHex,
    HOSTED_PRIMARY_KEYS: JSON.stringify({ privateKey: primaryIssuer.pkcs8.toString("base64") }),
    SERVICE_CONFIGURATION_TRUST_JSON: canonical(serviceIssuer.trust),
    CENTRAL_SERVICE_SIGNING_KEY: serviceIssuer.secretJson,
    GRANT_SERVICE_CONFIG_JSON: grantServiceConfigJson,
    HOST_SETTINGS_CONFIG_JSON: hostSettingsConfigJson,
    ACRCLOUD_HOST: recognitionBinding.identifyHost,
    ACRCLOUD_ACCESS_KEY: "offline-access-key",
  };

  const advanceClock = async (deltaSeconds: number) => {
    clockNow += deltaSeconds;
  };
  let central = createCentralWorker({ now: nowSec });
  await central.scheduled({} as ScheduledController, baseEnv);
  const availCheck = await central.fetch(new Request(`${serviceOrigin}/install/v1/${sourceHead}`), baseEnv);
  const availRow = await availabilityDb.prepare("SELECT * FROM install_state WHERE id=1").first();
  assert.equal(availCheck.status, 200, JSON.stringify({ status: availCheck.status, availRow }));

  // 3. Prepare host filesystem, real host identities, issuer, and service credential
  const stateDir = join(root, "st");
  const keysDir = join(root, "k");
  const publicDir = join(root, "pub");
  const binDir = join(root, "bin");
  const pyLibDir = join(root, "pylib");
  const pyHomeDir = join(root, "pyhome");
  for (const d of [
    publicDir,
    join(stateDir, "inputs"),
    join(stateDir, "plans"),
    join(stateDir, "control"),
    join(stateDir, "wizard"),
    join(stateDir, "pairing"),
    join(stateDir, "provision"),
    join(stateDir, "service", "service-secrets"),
    join(keysDir, "roles"),
    join(keysDir, "signed"),
    join(keysDir, "agent", "control"),
    join(keysDir, "agent", "socket"),
    join(keysDir, "agent", "handoff"),
    join(root, "run"),
    join(root, "lease"),
    binDir,
    pyLibDir,
    pyHomeDir,
  ]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
  }

  const hostname = "combined.community.example";
  const serverIpv4 = "93.184.216.34";
  const origin = `https://${hostname}`;
  const hostInstallationId = hostname.split(".").join("-");
  const controllerKey = generatePrivateKey();
  const controller = privateKeyToAccount(controllerKey);
  const foreignController = privateKeyToAccount(generatePrivateKey());

  const issuerDir = join(keysDir, "issuer");
  const hostIssuer = await initWeb2HostIssuer({
    issuerDir,
    keyId: "combined-host-issuer",
    excludeRoots: [stateDir, releaseRoot],
  });
  const identities = await createHostIdentities({
    record: publicDir,
    inputs: join(stateDir, "inputs"),
    roles: join(keysDir, "roles"),
    hostname,
    communityKey: hashText("combined-community-key"),
  });
  const credInfo = await createServiceCredential(join(keysDir, "roles", "service-auth.txt"));
  const credentialSecret = (await readFile(join(keysDir, "roles", "service-auth.txt"), "utf8")).trim();
  const publisherKeyHex = ("0x" + (await readFile(join(keysDir, "roles", "publisher.bin"))).toString("hex")) as Hex;
  const publisherAddress = identities.addresses.publisher as Hex;
  const publisher = privateKeyToAccount(publisherKeyHex);
  assert.equal(lower(publisher.address), lower(publisherAddress));
  assert.equal(await f.local.getBalance({ address: publisherAddress }), 0n);
  assert.equal(await f.local.getBalance({ address: controller.address }), 0n);

  // Production freshness checks reject blocks ahead of the wall clock.
  const mineSynced = async (expected: readonly Hex[] = []) => {
    await f.mine(expected);
    const latestBlockTs = Number((await f.local.getBlock()).timestamp);
    const catchupSec = latestBlockTs - Math.floor(Date.now() / 1000) + 1;
    if (catchupSec > 0) {
      await new Promise((resolve) => setTimeout(resolve, catchupSec * 1000));
    }
  };
  await mineSynced();
  clockNow = Math.floor(Date.now() / 1000);
  await central.scheduled({} as ScheduledController, baseEnv);

  sitePeers.set(hostname, { ipv4: serverIpv4, leaf: makeLeafCert(hostname, nowSec()) });

  // 4. PART A: Real Python site.py against REAL central/worker.ts via loopback bridge!
  let lastDnsShown = "";
  let loginPostCount = 0;
  const bridgeTrace: string[] = [];
  const bridge = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const bodyBuf = Buffer.concat(chunks);
      const path = req.url || "/";
      if (path.startsWith("/_signing/")) {
        const signingPath = path.slice("/_signing".length);
        const workerRes = await signingService.fetch(new Request(`${signingOrigin}${signingPath}`, { method: "GET" }));
        const bytes = Buffer.from(await workerRes.arrayBuffer());
        res.writeHead(workerRes.status, { "content-type": workerRes.headers.get("content-type") ?? "application/octet-stream" });
        res.end(bytes);
        return;
      }
      if (path === "/v1/site-evidence/login") loginPostCount++;
      const workerReq = new Request(`${serviceOrigin}${path}`, {
        method: req.method ?? "POST",
        headers: { "content-type": "application/json" },
        body: bodyBuf.length ? bodyBuf : undefined,
      });
      const workerRes = await central.fetch(workerReq, baseEnv);
      const text = await workerRes.text();
      bridgeTrace.push(`${path} -> ${workerRes.status} ${text.slice(0, 200)}`);
      if (path === "/v1/site-evidence/login" && workerRes.status === 200) {
        const ch = JSON.parse(text) as { dns: { value: string }; http: { value: string }; https: { value: string } };
        if (!lastDnsShown) {
          lastDnsShown = ch.dns.value;
          siteDnsRecords.set(hostname, { addresses: [serverIpv4], txt: ch.dns.value });
        }
        siteChallengeBodies.set(hostname, { http: ch.http.value, https: ch.https.value });
      }
      res.writeHead(workerRes.status, { "content-type": "application/json" });
      res.end(text);
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  await new Promise<void>((resolve) => bridge.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => bridge.close(() => resolve())));
  const bridgePort = (bridge.address() as { port: number }).port;
  const bridgeUrl = `http://127.0.0.1:${bridgePort}`;

  // Write a tiny fake pinned caddy binary + helper script to invoke real site.py functions
  const fakeCaddyPath = join(binDir, "fake-caddy");
  await writeFile(
    fakeCaddyPath,
    "#!/usr/bin/env python3\nimport signal, sys, time\nsignal.signal(signal.SIGTERM, lambda *a: sys.exit(0))\ntime.sleep(30)\n",
    { mode: 0o700 },
  );
  const fakeCaddySha256 = createHash("sha256").update(await readFile(fakeCaddyPath)).digest("hex");

  const pyState = {
    installationId: "1".repeat(32),
    shipmentSha256,
    uid: process.getuid!(),
    service: `${serviceOrigin}/install/v1/${sourceHead}`,
    draft: { hostname, serverIpv4, features: [], comments: false },
  };
  await writeFile(join(pyHomeDir, "draft.json"), JSON.stringify(pyState), { mode: 0o600 });

  const serviceConfigForPy = {
    origin: serviceOrigin,
    trust: serviceIssuer.trust,
    signingOrigin,
    signingClosureSha256,
  };

  const runPySite = async (mode: "observe" | "refresh", expectedController?: string) => {
    const pyScript = `
import json, os, sys, urllib.error, urllib.request
from pathlib import Path
import importlib.util

cli_path = Path("deploy/linux/web2-host-setup-cli.py").resolve()
spec = importlib.util.spec_from_file_location("web2_cli", cli_path)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)
import web2_host_setup_site as site_mod
import web2_host_setup_first_run as first_mod

cfg = json.loads(sys.argv[1])
bridge = cfg["bridge"]
now_val = cfg["now"]

class BridgeHost:
    library = Path(cfg["pyLibDir"])
    setup = Path(cfg["pyLibDir"]) / "setup"
    def __init__(self):
        self.site_challenge_options = {
            "caddy_path": cfg["caddyPath"],
            "expected_caddy_sha256": cfg["caddySha256"],
            "wait_ready": lambda proc, data_dir, caddyfile: True,
            "http_port": 18080,
            "https_port": 18443,
            "now": lambda: now_val,
            "evidence_attempts": 1,
        }
    def signing_preflight(self, origin, closure):
        def fetch_from_signing_worker(url, *, limit):
            assert url.startswith(origin)
            rel = url[len(origin):]
            with urllib.request.urlopen(bridge + "/_signing" + rel, timeout=10) as resp:
                return resp.read(limit + 1)
        return site_mod.verify_signing_helper_preflight(origin, closure, fetch_bytes=fetch_from_signing_worker)
    def site_evidence_post(self, _origin, path, body):
        raw = json.dumps(body, separators=(",", ":"), allow_nan=False).encode("utf-8")
        req = urllib.request.Request(bridge + path, data=raw, method="POST",
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError:
            return None

host = BridgeHost()
state = cfg["state"]
service = cfg["service"]
try:
    if cfg["mode"] == "observe":
        account = site_mod.observe_from_private_setup(
            host, service, state, setup=None, home=Path(cfg["pyHomeDir"]), uid=os.getuid()
        )
    else:
        class DummySetup:
            done = {}
            def __init__(self):
                self.h = host
                self.fixed = {"shared": {"controller": cfg["expectedController"]}}
                self.site_context = {"home": Path(cfg["pyHomeDir"]), "uid": os.getuid(), "state": state, "service": service}
        account = site_mod.refresh_site_evidence(DummySetup(), service)
    print(json.dumps({"ok": True, "account": account}))
except cli.Stop as err:
    print(json.dumps({"ok": False, "error": str(err), "report": err.report}))
`;
    const { stdout } = await runFile(
      "python3",
      [
        "-I",
        "-B",
        "-c",
        pyScript,
        JSON.stringify({
          bridge: bridgeUrl,
          now: nowSec(),
          pyLibDir,
          pyHomeDir,
          caddyPath: fakeCaddyPath,
          caddySha256: fakeCaddySha256,
          state: pyState,
          service: serviceConfigForPy,
          mode,
          expectedController,
        }),
      ],
      { cwd: join(import.meta.dirname, "..") },
    );
    return JSON.parse(stdout.trim()) as { ok: boolean; account?: string; error?: string; report?: Record<string, unknown> };
  };

  // Verify TypeScript operator-signing preflight accepts the 6-purpose Worker manifest & closure
  const preflightResult = await verifyOperatorSigningHelperPreflight({
    signingOrigin,
    expectedClosureSha256: signingClosureSha256,
    openerOrigin: "http://localhost:8789",
    fetch: (input, init) => signingService.fetch(input instanceof Request ? input : new Request(String(input), init)),
  });
  assert.ok(preflightResult.supportedPurposes.includes("site-login"));

  // Step A1: First call verifies signing-worker.ts preflight in Python, publishes challenge view, and stops with awaiting_site_login
  const a1 = await runPySite("observe");
  assert.equal(a1.ok, false);
  assert.equal(a1.error, "awaiting_site_login");
  const view1 = JSON.parse(
    await readFile(join(pyLibDir, "site-challenge", hostInstallationId, "public-challenge.json"), "utf8"),
  ) as { requestSha256: string; request: SiteRequest; signingOrigin?: string; controller?: string };
  assert.equal(view1.signingOrigin, signingOrigin, "root public-challenge.json must carry authenticated signingOrigin");

  // Execute the ACTUAL rendered first_run.py PAGE popup client in a faithful browser VM
  // against a mock MOSS /operator-signing popup implementing INTERFACE.md + canonical ordinarySignInMessage!
  const { stdout: renderedHtml } = await runFile(
    "python3",
    [
      "-I",
      "-B",
      "-c",
      `import importlib.util
from pathlib import Path
spec = importlib.util.spec_from_file_location("web2_cli", Path("deploy/linux/web2-host-setup-cli.py").resolve())
cli = importlib.util.module_from_spec(spec); spec.loader.exec_module(cli)
import web2_host_setup_first_run as fr
print(fr.PAGE.decode("utf-8"), end="")`,
    ],
    { cwd: join(import.meta.dirname, "..") },
  );
  assert.ok(!renderedHtml.includes("window.ethereum"), "first_run.py must not retain injected window.ethereum path");
  assert.ok(!renderedHtml.includes("wants you to sign in"), "first_run.py must not duplicate canonical SIWE formatter");
  assert.ok(renderedHtml.includes("[hidden]{display:none!important}"), "first_run.py CSS must keep [hidden] elements hidden");
  const renderedScript = renderedHtml.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert(renderedScript, "first_run.py PAGE must contain inline script");

  const openerOrigin = "http://localhost:8789";
  const makeEl = () => ({
    hidden: false,
    disabled: false,
    textContent: "",
    value: "",
    onclick: null as null | (() => void),
    onsubmit: null as null | ((e: { preventDefault(): void }) => void),
    elements: [] as unknown[],
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
  });
  const els = new Map<string, ReturnType<typeof makeEl>>([
    ["#note", makeEl()],
    ["#verify", makeEl()],
    ["#verify-note", makeEl()],
    ["#dns-box", makeEl()],
    ["#dns-text", makeEl()],
    ["#signin", makeEl()],
    ["#switch-account", makeEl()],
    ["#signout", makeEl()],
    ["#handoff", makeEl()],
    ["#handoff-cmd", makeEl()],
  ]);
  const listeners = new Set<(event: { source: unknown; origin: string; data: unknown }) => void>();
  const postedToServer: Array<{ path: string; body: Record<string, unknown> }> = [];
  const openedPopups: Array<{ url: string; posted: unknown[]; closed: boolean }> = [];
  let activePopupHandler:
    | ((req: Record<string, unknown>, popupObj: { closed: boolean; postMessage(d: unknown, o: string): void }) => Promise<void>)
    | null = null;

  const pageWindow = {
    location: { origin: openerOrigin, hash: "" },
    history: { replaceState() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    addEventListener(type: string, fn: (event: { source: unknown; origin: string; data: unknown }) => void) {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: { source: unknown; origin: string; data: unknown }) => void) {
      if (type === "message") listeners.delete(fn);
    },
    open(url: string) {
      const rec = { url, posted: [] as unknown[], closed: false, closeCb: null as null | (() => void) };
      openedPopups.push(rec);
      const popupObj = {
        get closed() {
          return rec.closed;
        },
        close() {
          rec.closed = true;
          rec.closeCb?.();
        },
        postMessage(data: unknown, targetOrigin: string) {
          assert.equal(targetOrigin, signingOrigin);
          rec.posted.push(data);
          if (activePopupHandler) void activePopupHandler(data as Record<string, unknown>, popupObj);
        },
      };
      // Mock popup announces ready asynchronously right after synchronous window.open
      setTimeout(() => {
        for (const fn of [...listeners]) {
          fn({ source: popupObj, origin: signingOrigin, data: { protocol: "pirate.web2-moss-window/1", kind: "ready" } });
        }
      }, 5);
      return popupObj;
    },
    document: {
      forms: [makeEl()],
      querySelector: (sel: string) => els.get(sel) ?? makeEl(),
    },
    fetch: async (path: string, init?: { body?: string }) => {
      postedToServer.push({ path, body: JSON.parse(init?.body ?? "{}") });
      return {
        status: 200,
        ok: true,
        json: async () => ({
          draft: pyState.draft,
          readOnly: false,
          inspectOnly: false,
          stage: "draft",
          challenge: view1,
          loginSubmitted: path === "/login",
          handoffCommand: null,
        }),
      };
    },
    crypto: {
      getRandomValues(arr: Uint8Array) {
        const raw = randomBytes(arr.length);
        for (let i = 0; i < arr.length; i++) arr[i] = raw[i]!;
        return arr;
      },
      subtle: {
        async digest(alg: string, data: Uint8Array) {
          assert.equal(alg, "SHA-256");
          const h = createHash("sha256").update(Buffer.from(data)).digest();
          return h.buffer.slice(h.byteOffset, h.byteOffset + h.byteLength);
        },
      },
    },
    TextEncoder: globalThis.TextEncoder,
    URL,
    Date: { now: () => nowSec() * 1000 },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  (pageWindow as unknown as Record<string, unknown>).window = pageWindow;
  const pageCtx = vm.createContext(pageWindow);
  vm.runInContext(renderedScript, pageCtx);

  // Wire the ACTUAL e940766b3 operator signing-window validator + wallet.signSiteLogin
  // backed by a mock @megaeth-labs/wallet-sdk provider!
  let mossDisconnectCalls = 0;
  let mossConnectArgs: Array<unknown> = [];
  const joinedMossWallet = createWeb2Wallet(
    async () => ({
      initialise: async () => undefined,
      async connect(opts?: { address?: string }) {
        mossConnectArgs.push(opts ?? null);
        return {
          status: "connected" as const,
          address: lower(controller.address),
          network: "testnet" as const,
        };
      },
      async disconnect() {
        mossDisconnectCalls++;
        return { status: "disconnected" as const };
      },
      async signData() {
        return { status: "cancelled" as const };
      },
      async signMessage(message: string) {
        const signature = await controller.signMessage({ message });
        return { status: "success" as const, signature };
      },
    }),
    () => nowSec() * 1000,
  );

  const runRenderedMossPopup = async (
    challengeObj: Record<string, unknown>,
    stage: "draft" | "pending",
    button: "#signin" | "#switch-account" | "#signout",
    options?: {
      tamperResponse?: (resp: Record<string, unknown>) => Record<string, unknown>;
      spoofOrigin?: string;
    },
  ) => {
    const prevPosts = postedToServer.length;
    const prevPopups = openedPopups.length;
    let capturedRequest: Record<string, unknown> | null = null;
    let doneResolve!: () => void;
    let doneReject!: (err: unknown) => void;
    const done = new Promise<void>((resolve, reject) => {
      doneResolve = resolve;
      doneReject = reject;
    });

    activePopupHandler = async (rawReq, popupObj) => {
      try {
        const req = JSON.parse(JSON.stringify(rawReq)) as Record<string, unknown>;
        capturedRequest = req;
        // Run the ACTUAL e940766b3 popup validator (checkedSigningRequest) and wallet.signSiteLogin!
        const checked = checkedSigningRequest(req, openerOrigin, signingOrigin);
        assert.equal(checked.purpose, "site-login");
        const signed = await joinedMossWallet.signSiteLogin({
          channel: checked.channel,
          openerOrigin,
          signingOrigin,
          expectedController: checked.expectedController,
          requestDigest: checked.requestDigest,
          data: checked.data as SiteLoginRequestData,
        });
        assert.equal(signed.status, "success", JSON.stringify(signed));
        let response: Record<string, unknown> = {
          protocol: "pirate.web2-moss-window/1",
          kind: "response",
          channel: checked.channel,
          requestDigest: checked.requestDigest,
          purpose: "site-login",
          network: "testnet",
          status: "signed",
          address: signed.address,
          signature: signed.signature,
          issuedAt: signed.issuedAt,
          expiresAt: signed.expiresAt,
        };
        if (options?.tamperResponse) response = options.tamperResponse(response);
        const sendOrigin = options?.spoofOrigin ?? signingOrigin;
        for (const fn of [...listeners]) {
          fn({ source: popupObj, origin: sendOrigin, data: response });
        }
        setTimeout(doneResolve, 30);
      } catch (err) {
        doneReject(err);
      }
    };

    (pageCtx as unknown as { renderChallenge: (c: unknown, l: boolean, e: number | null, s: string, i: boolean) => void }).renderChallenge(
      challengeObj,
      false,
      null,
      stage,
      false,
    );
    const btn = els.get(button)!;
    assert.equal(btn.hidden, false, `button ${button} must be visible in stage=${stage}`);
    // Click triggers synchronous window.open BEFORE any await!
    btn.onclick!();
    assert.equal(openedPopups.length, prevPopups + 1, "window.open must execute synchronously inside click handler");
    const currentPopupRec = openedPopups.at(-1)! as { url: string; posted: unknown[]; closed: boolean; closeCb?: (() => void) | null };
    currentPopupRec.closeCb = () => setTimeout(doneResolve, 10);
    assert.equal(
      currentPopupRec.url,
      `${signingOrigin}/operator-signing?openerOrigin=${encodeURIComponent(openerOrigin)}`,
    );
    await done;
    if (!currentPopupRec.closed) {
      currentPopupRec.closed = true;
      await new Promise((r) => setTimeout(r, 300));
    }
    return {
      request: capturedRequest!,
      posted: postedToServer.slice(prevPosts),
      popupClosed: currentPopupRec.closed,
      note: els.get("#verify-note")!.textContent,
    };
  };

  // Refuse spoofed origin, wrong channel, and oversized (>16,384B) signature without posting /login!
  const badOrigin = await runRenderedMossPopup(view1, "draft", "#signin", { spoofOrigin: "https://evil.example" });
  assert.equal(badOrigin.posted.length, 0);
  const badSig = await runRenderedMossPopup(view1, "draft", "#signin", {
    tamperResponse: (r) => ({ ...r, signature: "0x" + "ab".repeat(16385) }),
  });
  assert.equal(badSig.posted.length, 0);
  assert.equal(badSig.popupClosed, true);

  // Switch-account button sends disconnect: true in draft with expectedController: null and invokes real mega.disconnect()
  const switchAttempt = await runRenderedMossPopup(view1, "draft", "#switch-account");
  assert.equal(switchAttempt.request.expectedController, null);
  assert.equal((switchAttempt.request.data as { disconnect?: boolean }).disconnect, true);
  assert.equal(mossDisconnectCalls, 1);
  assert.equal(switchAttempt.posted.length, 1);

  // Step A2: First-time MOSS login through actual rendered popup -> write login.json -> real site.py & central!
  const loginFlow1 = await runRenderedMossPopup(view1, "draft", "#signin");
  assert.equal(loginFlow1.request.expectedController, null);
  assert.equal((loginFlow1.request.data as { action: string; stage: string; disconnect?: boolean }).action, "login");
  assert.equal((loginFlow1.request.data as { disconnect?: boolean }).disconnect, undefined);
  assert.equal(loginFlow1.posted.length, 1);
  assert.equal(loginFlow1.posted[0]!.path, "/login");
  assert.equal(loginFlow1.popupClosed, true);
  await writeFile(join(pyHomeDir, "login.json"), JSON.stringify(loginFlow1.posted[0]!.body), { mode: 0o600 });
  const a2 = await runPySite("observe");
  assert.equal(a2.ok, true, JSON.stringify({ a2, bridgeTrace }));
  assert.equal(a2.account, lower(controller.address));
  assert.equal(loginPostCount, 1);
  const dns1 = lastDnsShown;
  assert.match(dns1, /^[0-9a-f]{64}$/);

  // Step A3: Fetch initial POST /v1/host-settings -> 200 OK, save exact services JSON & ten-year window
  const settingsReqBase = {
    schema: "pirate.web2-host-settings-request/1",
    network: "testnet",
    chainId: 6343,
    audience: serviceOrigin,
    origin,
    hostnameMode: "web2",
    installationId: hostInstallationId,
    communityKey: identities.communityKey,
    communityId: identities.communityId,
    controller: lower(controller.address),
    addresses: identities.addresses,
    issuerDigest: hostIssuer.issuerDigest,
    rewardsProgramId: identities.rewardsProgramId,
    features: [],
    discussion: false,
    shipmentSha256,
    serviceInterfaceSha256: CENTRAL_DEFAULT_SERVICE_INTERFACE_SHA256,
  };
  const settingsRes1 = await central.fetch(
    new Request(`${serviceOrigin}/v1/host-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...settingsReqBase, nonce: randomBytes(32).toString("hex") }),
    }),
    baseEnv,
  );
  assert.equal(settingsRes1.status, 200, await settingsRes1.clone().text());
  const verifiedSettings1 = verifyRecord(await settingsRes1.json(), serviceIssuer.trust) as {
    issuedAt: number;
    expiresAt: number;
    services: Record<string, unknown> & { publishingWindow: { validFrom: number; expiresAt: number } };
  };
  const servicesJson1 = JSON.stringify(verifiedSettings1.services);
  const reviewedWindow = verifiedSettings1.services.publishingWindow;
  assert.equal(reviewedWindow.expiresAt - reviewedWindow.validFrom, CENTRAL_TEN_YEAR_SECONDS);

  // Step A4: Retry within the SAME login window -> reuses cached accepted login WITHOUT duplicate /login POST!
  await advanceClock(20);
  await central.scheduled({} as ScheduledController, baseEnv);
  const a3 = await runPySite("observe");
  assert.equal(a3.ok, true, JSON.stringify(a3));
  assert.equal(loginPostCount, 1, "must reuse accepted login challenges instead of re-POSTing duplicate signature");

  // Verify pending expired UI states in rendered script:
  // 1) True expiry before renewal (stale loginExpiresAt <= nowSec) keeps expired wording & DNS instructions visible,
  //    and hides #switch-account and #signout.
  // 2) Immediately after fresh renewal (loginExpiresAt > nowSec), expired wording clears while DNS instructions remain.
  const expiredViewSample = {
    ...view1,
    expired: true,
    controller: lower(controller.address),
    dns: { name: `_pirate-site.${hostname}`, value: dns1, ipv4: serverIpv4 },
  };
  const renderFn = (pageCtx as unknown as {
    renderChallenge: (c: unknown, l: boolean, e: number | null, s: string, i: boolean) => void;
  }).renderChallenge;
  renderFn(expiredViewSample, true, nowSec() - 10, "pending", false);
  assert.ok(els.get("#verify-note")!.textContent.includes("Your MOSS login expired"), "stale expired login must keep expired wording");
  assert.equal(els.get("#dns-box")!.hidden, false, "DNS instructions must remain visible during pending expiry");
  assert.equal(els.get("#switch-account")!.hidden, true);
  assert.equal(els.get("#signout")!.hidden, true);
  renderFn(expiredViewSample, true, nowSec() + 300, "pending", false);
  assert.ok(!els.get("#verify-note")!.textContent.includes("Your MOSS login expired"), "fresh pending renewal must clear expired wording");
  assert.ok(els.get("#verify-note")!.textContent.includes("Fresh MOSS sign-in saved"));
  assert.equal(els.get("#dns-box")!.hidden, false, "DNS instructions must remain visible after pending renewal");

  // Step A5: Simulate slow setup + restart past BOTH 60s site-evidence AND 300s login expiry!
  await advanceClock(320);
  // Refresh availability on the restarted central worker so only site-evidence expired
  central = createCentralWorker({ now: nowSec });
  await central.scheduled({} as ScheduledController, baseEnv);

  // Before refresh, /v1/host-settings MUST fail closed (403 site_not_approved)!
  const expiredSettingsRes = await central.fetch(
    new Request(`${serviceOrigin}/v1/host-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...settingsReqBase, nonce: randomBytes(32).toString("hex") }),
    }),
    baseEnv,
  );
  assert.equal(expiredSettingsRes.status, 403);
  assert.equal(((await expiredSettingsRes.json()) as { error: string }).error, "site_not_approved");

  // A different controller wallet attempting to take over the same pending request is refused (403)!
  const hijackAt = nowSec() - 1;
  const hijackSig = await foreignController.signMessage({
    message: ordinarySignInMessage(origin, foreignController.address, view1.request.nonce, hijackAt * 1000),
  });
  const hijackRes = await central.fetch(
    new Request(`${serviceOrigin}/v1/site-evidence/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: "pirate.web2-site-login/1",
        request: view1.request,
        controller: lower(foreignController.address),
        issuedAt: hijackAt,
        expiresAt: hijackAt + 240,
        signature: hijackSig,
      }),
    }),
    baseEnv,
  );
  assert.equal(hijackRes.status, 403);
  assert.equal(((await hijackRes.json()) as { error: string }).error, "site_login_invalid");

  // Python refresh_site_evidence reports expired login and preserves the EXACT SAME DNS TXT!
  const a5Expired = await runPySite("refresh", lower(controller.address));
  assert.equal(a5Expired.ok, false);
  assert.equal(a5Expired.error, "awaiting_site_login");
  assert.equal(a5Expired.report?.expired, true);
  assert.equal((a5Expired.report?.dns as { value?: string } | undefined)?.value, dns1);

  // Bound controller signs renewal in stage="pending" through the ACTUAL rendered MOSS popup!
  const viewExpired = JSON.parse(
    await readFile(join(pyLibDir, "site-challenge", hostInstallationId, "public-challenge.json"), "utf8"),
  ) as { requestSha256: string; request: SiteRequest; signingOrigin?: string; controller?: string };
  assert.equal(viewExpired.controller, lower(controller.address), "public-challenge.json must keep bound controller on expiry");
  assert.equal(viewExpired.signingOrigin, signingOrigin);
  // Mismatched controller returned from popup is refused in pending renewal
  const wrongCtrl = await runRenderedMossPopup(viewExpired, "pending", "#signin", {
    tamperResponse: (r) => ({ ...r, address: lower(foreignController.address) }),
  });
  assert.equal(wrongCtrl.posted.length, 0);
  const renewalFlow = await runRenderedMossPopup(viewExpired, "pending", "#signin");
  assert.equal(renewalFlow.request.expectedController, lower(controller.address));
  assert.equal((renewalFlow.request.data as { stage: string; disconnect?: boolean }).stage, "pending");
  assert.equal((renewalFlow.request.data as { disconnect?: boolean }).disconnect, undefined);
  assert.equal(renewalFlow.posted.length, 1);
  assert.equal(renewalFlow.posted[0]!.path, "/login");
  await writeFile(join(pyHomeDir, "login.json"), JSON.stringify(renewalFlow.posted[0]!.body), { mode: 0o600 });
  const a5Refreshed = await runPySite("refresh", lower(controller.address));
  assert.equal(a5Refreshed.ok, true, JSON.stringify(a5Refreshed));
  assert.equal(a5Refreshed.account, lower(controller.address));
  assert.equal(lastDnsShown, dns1);
  assert.equal(loginPostCount, 2);

  const settingsRes2 = await central.fetch(
    new Request(`${serviceOrigin}/v1/host-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...settingsReqBase, nonce: randomBytes(32).toString("hex") }),
    }),
    baseEnv,
  );
  assert.equal(settingsRes2.status, 200, await settingsRes2.clone().text());
  const verifiedSettings2 = verifyRecord(await settingsRes2.json(), serviceIssuer.trust) as {
    services: Record<string, unknown>;
  };
  assert.equal(JSON.stringify(verifiedSettings2.services), servicesJson1, "services bytes must stay identical across delayed refresh and restart");

  // Step A6: Signed logout through the ACTUAL rendered MOSS popup (stage="draft", expectedController bound, no nonce)
  // ends authorization to obtain POST /v1/host-settings!
  const viewBound = JSON.parse(
    await readFile(join(pyLibDir, "site-challenge", hostInstallationId, "public-challenge.json"), "utf8"),
  ) as { requestSha256: string; request: SiteRequest; signingOrigin?: string; controller?: string };
  assert.equal(viewBound.controller, lower(controller.address));
  const logoutFlow = await runRenderedMossPopup(viewBound, "draft", "#signout");
  assert.equal(logoutFlow.request.expectedController, lower(controller.address));
  assert.equal((logoutFlow.request.data as { action: string; stage: string; nonce?: string }).action, "logout");
  assert.equal((logoutFlow.request.data as { nonce?: string }).nonce, undefined);
  assert.equal(logoutFlow.posted.length, 1);
  assert.equal(logoutFlow.posted[0]!.path, "/logout");
  await writeFile(join(pyHomeDir, "logout.json"), JSON.stringify(logoutFlow.posted[0]!.body), { mode: 0o600 });
  const a6Logout = await runPySite("observe");
  assert.equal(a6Logout.ok, false);
  assert.equal(a6Logout.error, "awaiting_site_login");

  const afterLogoutSettings = await central.fetch(
    new Request(`${serviceOrigin}/v1/host-settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...settingsReqBase, nonce: randomBytes(32).toString("hex") }),
    }),
    baseEnv,
  );
  assert.equal(afterLogoutSettings.status, 403);
  assert.equal(((await afterLogoutSettings.json()) as { error: string }).error, "site_not_approved");

  // Revoked requestSha256 can never be signed in again even with a newer timestamp!
  const reviveAt = nowSec();
  const reviveSig = await controller.signMessage({
    message: ordinarySignInMessage(origin, controller.address, view1.request.nonce, reviveAt * 1000),
  });
  const reviveRes = await central.fetch(
    new Request(`${serviceOrigin}/v1/site-evidence/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        schema: "pirate.web2-site-login/1",
        request: view1.request,
        controller: lower(controller.address),
        issuedAt: reviveAt,
        expiresAt: reviveAt + 240,
        signature: reviveSig,
      }),
    }),
    baseEnv,
  );
  assert.equal(reviveRes.status, 403);
  assert.equal(((await reviveRes.json()) as { error: string }).error, "site_login_invalid");

  // 5. PART B: Real composeHost -> issuer -> provision -> persistent host key agent ->
  //    web2ApplicationReleaseBody + signWeb2Record("application-release") -> web2NativeOriginal ->
  //    real services/linux-community.ts readback/2 -> real central /prepare + /redeem ->
  //    real createWeb2GrantClient against real central /v1/publishing-grants/offer + /deliver!
  // Re-align clock to live wall clock for verifier exchange, readback/2 settlement, and grant delivery
  useWallClock = true;
  central = createCentralWorker({ now: nowSec });
  const nowMs = nowSec() * 1000;
  const bootstrap = await buildStubBootstrapRelease(releaseRoot);
  const runtimeDir = await provisionRuntime(t);
  const fakeDocker = await createFakeDocker(binDir);
  const fakeCa = join(root, "ca.pem");
  await writeFile(fakeCa, "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n", { mode: 0o644 });
  const facts: HostFacts = {
    schema: "pirate.web2-host-facts/1",
    installationId: hostInstallationId,
    hostname,
    serverIpv4,
    features: [],
    serviceUser: "pirate",
    paths: {
      state: stateDir,
      plans: join(stateDir, "plans"),
      keys: keysDir,
      runtime: runtimeDir,
      issuer: issuerDir,
      signed: join(keysDir, "signed"),
      systemd: "/etc/systemd/system",
      canonicalCa: fakeCa,
      caddy: fakeDocker,
      docker: fakeDocker,
      dockerSocket: "/run/docker.sock",
      tools: releaseRoot,
    },
    ports: { front: 8789, inner: 8790, upstream: 31443 },
    units: { web: "pirate-web2-combined.service", agent: "pirate-web2-combined-agent.service" },
    containerName: "pirate-combined",
    network: "n".repeat(64),
    daemonId: "ENGINE",
    containerConfig: { User: "1000:1000" },
    serviceCredentialSha256: credInfo.sha256,
  };

  const composed = await composeHost({
    facts,
    services: verifiedSettings1.services,
    identities,
    bootstrap,
    issuer: hostIssuer,
    now: nowMs,
  });
  assert(composed.provision.firstGrant, "composeHost must emit firstGrant for shared install");
  assert.equal(composed.provision.firstGrant.serviceOrigin, serviceOrigin);
  assert.equal(composed.provision.firstGrant.managedOrigin, publishingOrigin);
  assert.equal(composed.provision.firstGrant.credentialSha256, credInfo.sha256);
  assert.deepEqual(composed.provision.firstGrant.publishingWindow, reviewedWindow);
  assert.deepEqual(composed.agent.firstGrant, {
    evidenceFile: join(keysDir, "signed", "first-grant-bootstrap.json"),
    allowLiveHttps: true,
  });

  const provCfg = { ...composed.provision };
  delete provCfg.systemd;
  delete provCfg.temporaryAgent;
  const provPath = join(root, "provision.json");
  await writeFile(provPath, JSON.stringify(provCfg), { mode: 0o600 });

  const prepared = (await runWeb2HostProvision(provPath, "prepare", {
    attemptId: "setup-1",
    now: () => nowMs,
  })) as { commitmentDigest: string };
  const bootstrapOut = join(keysDir, "signed", "bootstrap.json");
  const bindingPolicyOut = join(keysDir, "signed", "binding-policy.json");
  const signedAttempt = await signWeb2HostProvisionAttempt({
    issuerDir,
    provisionConfigFile: provPath,
    attemptId: "setup-1",
    expectedCommitmentDigest: prepared.commitmentDigest,
    bootstrapOutFile: bootstrapOut,
    bindingPolicyOutFile: bindingPolicyOut,
    now: () => nowMs,
  });
  assert.equal(signedAttempt.files.firstGrant, "created");

  await runWeb2HostProvision(provPath, "provision", {
    attemptId: "setup-1",
    bootstrapSignatureFile: bootstrapOut,
    bindingPolicySignatureFile: bindingPolicyOut,
    now: () => nowMs,
  });

  const backendPath = join(stateDir, "service", "service-secrets", "backend.json");
  const generatedBackend = await readPrivateJSON<{
    managedInputsFile: string;
    managedInputsTrust: typeof serviceIssuer.trust;
    bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy>;
    firstGrant?: {
      stateDirectory: string;
      serviceOrigin: string;
      managedOrigin: string;
      credentialSha256: Hex;
      publishingWindow: { validFrom: number; expiresAt: number };
    };
  }>(backendPath);
  assert(generatedBackend.firstGrant);

  // Start REAL persistent host key agent wired directly to REAL central.fetch!
  const agentCfg = { ...composed.agent };
  delete agentCfg.systemd;
  const agentPath = join(root, "agent.json");
  await writeFile(agentPath, JSON.stringify(agentCfg), { mode: 0o600 });
  const hostAgent = await startWeb2HostAgent(agentPath, {
    clock: { now: () => nowSec() * 1000 },
    firstGrantTransport: (req) => central.fetch(req, baseEnv),
  });
  cleanups.push(() => hostAgent.close());

  const holder = await processIdentity(process.pid);
  assert(holder);
  const clientLease = await acquireOperation(
    join(stateDir, "control"),
    "combined-client",
    hostInstallationId,
    holder,
    holder.pidNamespace,
  );
  const channelAuth = await readFile(composed.agent.keyAuthenticationFile);
  const keyClient = await createManagedKeyClient({
    socket: hostAgent.socket,
    installationId: hostInstallationId,
    authenticationKey: channelAuth,
    lease: clientLease,
    web2SigningDirectory: join(keysDir, "agent", "handoff"),
    clock: { now: () => nowSec() * 1000 },
  });
  cleanups.push(() => keyClient.dispose());

  // Prepare community config + enrollment with REAL central /prepare (using host's identities.communityKey/Id)
  const { config, body: prepBody } = await f.permissionless({
    origin,
    controller: controller.address,
    publisher: publisherAddress,
  });
  prepBody.profile.communityKey = identities.communityKey as Hex;
  prepBody.profile.communityId = identities.communityId as Hex;
  config.communityKey = identities.communityKey as Hex;
  config.communityId = identities.communityId as Hex;
  assert.equal(config.communityId, identities.communityId);
  config.app.label = "Combined Test Community";
  config.policies = {
    admission: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
    moderationSigner: lower(moderationSigner.address),
    recognition: recognitionProfile,
  };
  const configBytes = new TextEncoder().encode(canonical(config));
  const { uri } = await preparePin(configBytes, "application/json");
  f.pins.set(uri, configBytes);

  const prepRes = await central.fetch(
    new Request(`${serviceOrigin}/prepare`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...prepBody, uri }),
    }),
    baseEnv,
  );
  assert.equal(prepRes.status, 200, await prepRes.clone().text());
  const prepJson = (await prepRes.json()) as { enrollmentId: Hex };
  const e = await loadEnrollment(dbs.journal, prepJson.enrollmentId);
  const controllerSignature = await controller.signTypedData(enrollmentTypedData(e));

  const siteDeployment = {
    schema: "pirate.community-deployment/2" as const,
    name: config.app.label,
    origin: config.app.origin,
    planId: e.id.slice(2),
    postingPeriod: deploymentTemplate.postingPeriod,
    managedOrigin: publishingOrigin,
    rpcUrl,
    ipfsGateways: deploymentTemplate.ipfsGateways,
    directoryProfile: prepBody.profile,
    posts: f.posts,
    freshness: deploymentTemplate.freshness,
  };
  const durableScope = composed.provision.bindingPolicyBody.graph.durableScope;
  const hostFingerprint = composed.provision.bindingPolicyBody.hostFingerprint;
  const targetDigest = canonicalDigest(composed.provision.bindingPolicyBody.target);
  const installPlanBody = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId: "web2-" + e.id.slice(2),
    installationId: hostInstallationId,
    durableScope,
    generation: 1,
    draft: {
      schema: "pirate.linux-web2-draft/1" as const,
      name: config.app.label,
      origin: config.app.origin,
      deployment: siteDeployment,
      enrollment: {
        schema: "pirate.hosted-enrollment-status/1" as const,
        enrollmentId: e.id,
        communityId: config.communityId,
        installationId: config.installationId,
        profile: prepBody.profile,
        configurationUri: uri,
        operations: [],
      },
      configuration: config,
      authorization: {
        enrollment: enrollmentDocument(e),
        controllerSignature,
      },
    },
    releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest,
    targetDigest,
    hostFingerprint,
    enrollment: {
      schema: "pirate.linux-web2-installation-authorization/1" as const,
      enrollmentId: e.id,
      controller: config.controller,
    },
    registrationAuthority: {
      registrar: liveStagePolicy.registrar,
      registrarRevision: liveStagePolicy.registrarRevision,
      maxSafeBlockAgeSeconds: String(liveStagePolicy.maxSafeBlockAgeSeconds),
    },
  };

  // Build application-release body using REAL packages/community web2ApplicationReleaseBody(...)
  // from the provisioned bindingPolicy's applicationBindings (including SERVICE_CREDENTIAL_SHA256)
  // and sign BOTH records through the REAL host key agent!
  const appReleaseBody = web2ApplicationReleaseBody({
    schema: "pirate.complete-linux-web2-release/1",
    artifactDigest: bootstrap.artifactDigest,
    sourceDigest: bootstrap.sourceDigest,
    graph: {
      ...composed.provision.bindingPolicyBody.graph,
      directoryRuntimeBinding: canonical(siteDeployment),
    },
  });
  assert.equal(appReleaseBody.serviceCredentialSha256, credInfo.sha256);

  const hostIssuerPkcs8 = await readFile(join(issuerDir, "issuer-ed25519.pkcs8.der"));
  const signedInstallPlan = signRecord(installPlanBody, hostIssuer.trust, hostIssuerPkcs8);
  const signedAppRelease = await keyClient.signWeb2Record({
    purpose: "application-release",
    generation: 1,
    body: appReleaseBody,
  });
  // Confirm real host agent refuses omitted or altered serviceCredentialSha256 on application-release
  const { serviceCredentialSha256: _omitted, ...withoutCred } = appReleaseBody;
  await assert.rejects(
    keyClient.signWeb2Record({ purpose: "application-release", generation: 1, body: withoutCred }),
    /web2_record_signing_denied/,
  );
  await assert.rejects(
    keyClient.signWeb2Record({
      purpose: "application-release",
      generation: 1,
      body: { ...appReleaseBody, serviceCredentialSha256: ("0x" + "f".repeat(64)) as Hex },
    }),
    /web2_record_signing_denied/,
  );

  // Verify through REAL web2NativeOriginal(...) + initializeWeb2NativeOriginal(...)
  const nativeOriginalJson = nativeCanonical({
    schema: "pirate.web2-native-application-original/1" as const,
    trust: hostIssuer.trust,
    durableScope,
    record: signedInstallPlan,
    release: signedAppRelease,
  });
  const parsedOriginal = await web2NativeOriginal(nativeOriginalJson);
  assert.equal(parsedOriginal.release.body.serviceCredentialSha256, credInfo.sha256);

  const siteDb = openSqliteD1(":memory:");
  cleanups.push(() => siteDb.close());
  await siteDb.exec(`
    CREATE TABLE application_identity (id INTEGER PRIMARY KEY CHECK(id = 1), community_id TEXT NOT NULL, community_origin TEXT NOT NULL);
    CREATE TABLE native_application_original (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), original_digest TEXT NOT NULL, original_json TEXT NOT NULL);
    CREATE TABLE native_binding_guards (id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid = 1));
  `);
  await initializeWeb2NativeOriginal(siteDb as unknown as D1Database, nativeOriginalJson);

  // Serve real services/linux-community.ts readback/2 and redeem via REAL central/worker.ts!
  const communityEnv = {
    DB: siteDb as unknown as D1Database,
    MEDIA: {} as R2Bucket,
    JOBS: { async send() {} } as unknown as Queue<never>,
    ASSETS: { async fetch() { return new Response(null, { status: 404 }); } } as unknown as Fetcher,
    COMMUNITY_NAME: config.app.label,
    PLAN_ID: e.id.slice(2),
    APPLICATION_PROFILE_HASH: hashText("combined-app-profile"),
    COMMUNITY_PUBLISHER_PRIVATE_KEY: publisherKeyHex,
    COMMUNITY_DEPLOYMENT_PROFILE_JSON: canonical(siteDeployment),
    NATIVE_APPLICATION_ORIGINAL_JSON: nativeOriginalJson,
    SERVICE_CREDENTIAL_SHA256: credInfo.sha256,
  } as unknown as LinuxCommunityEnv;

  siteReadbacks.set(hostname, async (url) => {
    const res = await communityApplication.fetch(new Request(url.href), communityEnv);
    const bodyText = await res.clone().text();
    assert.ok(!bodyText.includes(credentialSecret), "bearer secret must never appear in public readback");
    return res;
  });

  // Direct readback/2 check confirms host-agent-signed release produces pirate.web2-installation-readback/2!
  const readbackProbe = await communityApplication.fetch(
    new Request(
      `${origin}/.well-known/pirate-community.json?enrollmentId=${e.id}&communityId=${config.communityId}&installationId=${config.installationId}&nonce=${hashText("combined-probe")}`,
    ),
    communityEnv,
  );
  assert.equal(readbackProbe.status, 200, await readbackProbe.clone().text());
  const readbackJson = (await readbackProbe.json()) as {
    proof: { schema: string; credentialSha256: string; hostInstallationId: string; planDigest: string };
  };
  assert.equal(readbackJson.proof.schema, "pirate.web2-installation-readback/2");
  assert.equal(readbackJson.proof.credentialSha256, credInfo.sha256);
  assert.equal(readbackJson.proof.hostInstallationId, hostInstallationId);
  assert.equal(readbackJson.proof.planDigest, nativeDigest(installPlanBody));

  // Redeem with REAL central/worker.ts (verifies our host-agent-signed readback/2 via verifier & settles on-chain!)
  const installationCommitment = {
    schema: "pirate.web2-installation-plan-commitment/1" as const,
    enrollmentId: e.id,
    communityId: config.communityId,
    installationId: config.installationId,
    generation: 1,
    planId: installPlanBody.planId,
    durableScope,
    releaseArtifactDigest: bootstrap.artifactDigest,
    releaseSourceDigest: bootstrap.sourceDigest,
    targetDigest: installPlanBody.targetDigest,
    hostFingerprint,
    controllerSignature: await controller.signTypedData(
      installationPlanCommitmentTypedData(e.plan.profile, {
        enrollmentId: e.id,
        communityId: config.communityId,
        installationId: config.installationId,
        generation: 1,
        planId: installPlanBody.planId,
        durableScope,
        releaseArtifactDigest: bootstrap.artifactDigest as Hex,
        releaseSourceDigest: bootstrap.sourceDigest as Hex,
        targetDigest: installPlanBody.targetDigest,
        hostFingerprint,
      }),
    ),
  };
  const redeemRes = await central.fetch(
    new Request(`${serviceOrigin}/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enrollmentId: e.id, controllerSignature, installationCommitment }),
    }),
    baseEnv,
  );
  assert.equal(redeemRes.status, 200, JSON.stringify({ body: await redeemRes.clone().text(), bridgeTrace }));
  const auth = { enrollmentId: e.id, controllerSignature };
  const topup = {
    ...auth,
    recipientProofs: [{ recipient: config.publisher, signature: await publisher.signTypedData(enrollmentTypedData(e)) }],
  };
  const postEnrollment = async (path: "/status" | "/initial-topup", body: typeof auth) =>
    central.fetch(new Request(serviceOrigin + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), baseEnv);
  const operations = async (response: Response) => {
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json() as {
      operations: Array<{ kind: string; state: string; transactionHash?: Hex; receipt?: { settlementPending?: boolean } }>;
    }).operations;
  };

  const early = await postEnrollment("/initial-topup", topup);
  assert.equal(early.status, 409, await early.clone().text());
  assert.equal((await early.json() as { error: string }).error, "safe_registration_required");
  await mineSynced();
  const registered = await operations(await postEnrollment("/status", auth));
  const regOp = registered.find((op) => op.kind === "registration");
  assert.equal(regOp?.state, "consumed");
  assert.match(regOp?.transactionHash ?? "", /^0x[0-9a-f]{64}$/);
  assert(regOp.receipt && !regOp.receipt.settlementPending);
  const [empty] = await readVerifiedFundingBalances(composed.funding);
  assert.equal(empty.minimumWei, publisherMinimumWei);
  assert.equal(empty.balanceWei, "0");
  assert.equal(empty.funded, false);

  // Lose the RPC reply after Anvil accepts the transfer. Recover via a fresh worker.
  const sends = f.state.sendCount;
  f.state.dropSend = 1;
  const dispatched = await operations(await postEnrollment("/initial-topup", topup));
  const transfer = dispatched.find((op) => op.kind === "topup");
  assert.equal(transfer?.state, "dispatched");
  assert(transfer.transactionHash);
  assert.equal(f.state.dropSend, 0);
  central = createCentralWorker({ now: nowSec });
  await mineSynced([transfer.transactionHash]);
  const settled = await operations(await postEnrollment("/status", auth));
  const replay = await operations(await postEnrollment("/initial-topup", topup));
  for (const result of [settled, replay]) {
    const transfers = result.filter((op) => op.kind === "topup");
    assert.equal(transfers.length, 1);
    assert.equal(transfers[0].state, "consumed");
    assert.equal(transfers[0].transactionHash, transfer.transactionHash);
  }
  assert.equal(f.state.sendCount, sends + 1);
  assert.equal(await f.local.getBalance({ address: controller.address }), 0n);
  assert.equal(await f.local.getBalance({ address: publisherAddress }), BigInt(publisherMinimumWei));
  const [funded] = await readVerifiedFundingBalances(composed.funding);
  assert.equal(funded.balanceWei, publisherMinimumWei);
  assert.equal(funded.funded, true);

  // 6. Provisioned grant config & delivery via REAL createWeb2GrantClient -> REAL host agent -> REAL central/worker.ts!
  const custodyBase = {
    keyReference: "publisher" as const,
    generation: 1 as const,
    installationId: hostInstallationId,
    publisher: lower(publisherAddress),
  };
  const selectedCustody = {
    address: custodyBase.publisher,
    custodyBindingDigest: hashJson(custodyBase),
  };
  const planDigest = canonicalDigest({
    installationId: hostInstallationId,
    generation: 1,
    planId: installPlanBody.planId,
    draft: installPlanBody.draft,
  });
  const grantClient = await createWeb2GrantClient({
    stateDirectory: generatedBackend.firstGrant.stateDirectory,
    managedInputsFile: generatedBackend.managedInputsFile,
    pinnedOrigin: generatedBackend.firstGrant.managedOrigin,
    credentialSha256: generatedBackend.firstGrant.credentialSha256,
    reviewedWindow: generatedBackend.firstGrant.publishingWindow,
    host: {
      bindingPolicy: generatedBackend.bindingPolicy.body,
      managedInputsTrust: generatedBackend.managedInputsTrust,
      policy: liveStagePolicy,
    },
    installation: {
      draft: installPlanBody.draft,
      transactionHash: regOp!.transactionHash!,
      planDigest,
    },
    lease: clientLease,
    publisherProof: { selected: async () => selectedCustody },
    ownerVerification: {
      client: f.client,
      currentConfiguration: async () => config,
      now: nowSec,
      maxSafeBlockAgeSeconds: 600n,
      setup: true,
    },
    transport: createFirstGrantTransport(keyClient),
    now: nowSec,
  });

  const offered = await grantClient.fetchOffer();
  assert.equal(offered.status, "offered");
  assert(offered.terms);
  assert.equal(offered.terms.validFrom, reviewedWindow.validFrom);
  assert.equal(offered.terms.expiresAt, reviewedWindow.expiresAt);
  assert.equal(offered.terms.expiresAt - offered.terms.validFrom, CENTRAL_TEN_YEAR_SECONDS);

  const selection = await grantClient.preparedSelection();
  const consentData = consentForSelection(selection, prepBody.profile.directory);
  const ownerSig = await controller.signTypedData(
    ownerAuthorizationTypedData(consentData.authorization, {
      schema: "pirate.community-config/4",
      communityId: config.communityId,
      chainId: 6343,
      directory: prepBody.profile.directory,
    }),
  );
  await grantClient.recordConsent({
    authorization: consentData.authorization,
    signature: ownerSig,
  });

  const delivered = await grantClient.deliverAndStage();
  assert.equal(delivered.status, "staged");
  const imported = await grantClient.completeAttendedImport((approval) => keyClient.attestImport(approval));
  assert.equal(imported.view.status, "imported");

  const installedRecord = await readPrivateJSON<Parameters<typeof authenticateInstalledWeb2ManagedServiceInputs>[0]>(
    generatedBackend.managedInputsFile,
  );
  const installedInputs = authenticateInstalledWeb2ManagedServiceInputs(
    installedRecord,
    generatedBackend.managedInputsTrust,
    hostInstallationId,
  );
  assert.equal(installedInputs.body.installationId, hostInstallationId);
  assert.equal(installedInputs.r.grant.validFrom, reviewedWindow.validFrom);
  assert.equal(installedInputs.r.grant.expiresAt, reviewedWindow.expiresAt);
});
