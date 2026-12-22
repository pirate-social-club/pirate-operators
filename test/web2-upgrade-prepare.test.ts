import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { canonical, hashJson, hashText } from "../packages/community/common.ts";
import { policyDocument } from "../packages/community/hosted-enrollment.ts";
import { nativeDigest } from "../packages/community/native-business-binding.ts";
import { OWNER_POLICY } from "../packages/community/owner-policy.ts";
import { directoryInstanceId } from "../packages/community/shared-identity.ts";
import {
  directoryV3Build,
  web2ProfileDocument,
} from "../packages/community/web2-directory.ts";
import {
  web2ApplicationReleaseBody,
  type Web2NativeOriginal,
  type Web2NativeUpgrade,
} from "../packages/community/web2-native-business-binding.ts";
import { linuxWeb2DraftFrom } from "../packages/community-setup/linux-web2-profile.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  signRecord,
  type SignedRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import type {
  FullRelease,
  Web2BootstrapRelease,
} from "../deploy/linux/installed-release.ts";
import type { NativeGraph } from "../deploy/linux/full-native-config.ts";
import type { InstalledTarget } from "../deploy/linux/local-target-controller.ts";
import type { Web2SigningAdmission } from "../deploy/linux/managed-key-channel.ts";
import type { PublicIngress } from "../deploy/linux/public-ingress.ts";
import { sharedLeaf } from "./fixtures/shared-ingress.ts";
import { reviewWeb2Successor } from "../deploy/linux/web2-host-successor-issuer.ts";
import type { Web2LivePolicySelection } from "../deploy/linux/web2-live-release.ts";
import {
  LIVE_AFTER_STUDY_MIGRATION_NAME,
  LIVE_AFTER_STUDY_PROFILE_ID,
} from "../deploy/linux/web2-live-upgrade-plan.ts";
import { TEN_YEAR_OWNER_WINDOW_MS } from "../deploy/linux/web2-host-provision.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import {
  deriveWeb2SuccessorInputs,
  KNOWN_LEGACY_17KEY_COMPATIBLE_BOOTSTRAP_SHA256S,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { ensureAddedTelegramStateRoot } from "../deploy/linux/web2-telegram-release.ts";
import {
  runWeb2UpgradeOperation,
  type Web2UpgradeOperationConfiguration,
} from "../deploy/linux/web2-upgrade-cli.ts";
import {
  prepareWeb2UpgradeCandidate,
  type Web2ApprovedReleaseRecord,
  type Web2UpgradePrepareConfiguration,
  type Web2UpgradeReviewDiff,
  type Web2UpgradeSigningRequest,
} from "../deploy/linux/web2-upgrade-prepare.ts";
import {
  FIRST_RELEASE_SCHEMA,
  GEN1_SOURCE_HEAD,
  GEN2_SOURCE_HEAD,
  loadMigrationAndSchemaPlan,
} from "./fixtures/web2-upgrade-installation.ts";

const execFileAsync = promisify(execFile);
const PREPARE_CLI_SCRIPT = join(
  process.cwd(),
  "deploy/linux/web2-upgrade-prepare-cli.ts",
);
const ZERO_BYTES32 = ("0x" + "00".repeat(32)) as Hex;
const CONTROLLER_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
const CONTROLLER_ACCOUNT = privateKeyToAccount(CONTROLLER_KEY);
const OPERATOR_KEY =
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex;
const OPERATOR_ACCOUNT = privateKeyToAccount(OPERATOR_KEY);
const PRIOR_TREE = "11".repeat(20);
const CANDIDATE_TREE = "22".repeat(20);
const PRIOR_IMAGE_ID = "sha256:" + "aa".repeat(32);
const CANDIDATE_IMAGE_ID = "sha256:" + "bb".repeat(32);
const INSTALLATION_ID = ("0x" + "44".repeat(32)) as Hex;
const COMMUNITY_KEY = ("0x" + "55".repeat(32)) as Hex;
const COMMUNITY_ID = directoryInstanceId(6343, COMMUNITY_KEY);
const ENROLLMENT_ID = ("0x" + "66".repeat(32)) as Hex;
const DURABLE_SCOPE = "77".repeat(32);
const ORIGIN = "https://community.example.test";
const HOST_FINGERPRINT = "host-fp-linux-x64-1";
const BASE_TIME = Date.now();

function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeEd25519Anchor(keyId: string): {
  trust: TrustAnchor;
  privateKey: Uint8Array;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    trust: { keyId, spki: Buffer.from(spki).toString("base64") },
    privateKey: new Uint8Array(pkcs8),
  };
}

interface SyntheticTarEntry {
  path: string;
  content: Buffer;
  mode: number;
  typeflag?: "0" | "2" | "5";
  linkname?: string;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number) {
  const text = value.toString(8).padStart(length - 1, "0") + "\0";
  buf.write(text, offset, length, "ascii");
}

function buildTarHeader(input: {
  name: string;
  mode: number;
  size: number;
  typeflag: string;
  linkname?: string;
}): Buffer {
  const header = Buffer.alloc(512, 0);
  let prefix = "";
  let name = input.name;
  if (Buffer.byteLength(name) > 100) {
    const slash = name.lastIndexOf("/", 155);
    if (slash > 0 && Buffer.byteLength(name.slice(slash + 1)) <= 100) {
      prefix = name.slice(0, slash);
      name = name.slice(slash + 1);
    } else {
      name = name.slice(0, 100);
    }
  }
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, input.mode & 0o7777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, input.size);
  writeOctal(header, 136, 12, 1_700_000_000);
  header.fill(0x20, 148, 156);
  header.write(input.typeflag, 156, 1, "ascii");
  if (input.linkname) {
    header.write(input.linkname, 157, 100, "utf8");
  }
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  if (prefix) {
    header.write(prefix, 345, 155, "utf8");
  }
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  const checksumText = checksum.toString(8).padStart(6, "0") + "\0 ";
  header.write(checksumText, 148, 8, "ascii");
  return header;
}

function buildPaxHeader(pathValue: string): Buffer {
  const base = ` path=${pathValue}\n`;
  let total = Buffer.byteLength(base) + 1;
  while (String(total).length + Buffer.byteLength(base) !== total) {
    total = String(total).length + Buffer.byteLength(base);
  }
  const payload = Buffer.from(`${total}${base}`, "utf8");
  const header = buildTarHeader({
    name: "PaxHeaders/entry",
    mode: 0o644,
    size: payload.length,
    typeflag: "x",
  });
  const padLen = (512 - (payload.length % 512)) % 512;
  return Buffer.concat([header, payload, Buffer.alloc(padLen, 0)]);
}

function buildDeterministicTar(
  entries: SyntheticTarEntry[],
  gzip = false,
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const typeflag = entry.typeflag ?? "0";
    const needsPax =
      Buffer.byteLength(entry.path) > 100 &&
      entry.path.lastIndexOf("/", 155) <= 0;
    if (needsPax) {
      chunks.push(buildPaxHeader(entry.path));
    }
    chunks.push(
      buildTarHeader({
        name: entry.path,
        mode: entry.mode,
        size: typeflag === "0" ? entry.content.length : 0,
        typeflag,
        ...(entry.linkname ? { linkname: entry.linkname } : {}),
      }),
    );
    if (typeflag === "0") {
      chunks.push(entry.content);
      const padLen = (512 - (entry.content.length % 512)) % 512;
      if (padLen > 0) chunks.push(Buffer.alloc(padLen, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  const tar = Buffer.concat(chunks);
  return gzip ? gzipSync(tar) : tar;
}

async function writePrivateFile(path: string, content: string | Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function writeImmutableReleaseTree(
  root: string,
  entries: Map<string, { content: Buffer; mode: number }>,
) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dirs = new Set<string>([root]);
  for (const [rel, item] of entries.entries()) {
    const full = join(root, rel);
    let cur = dirname(full);
    while (cur !== root && !dirs.has(cur)) {
      dirs.add(cur);
      cur = dirname(cur);
    }
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, item.content, { mode: 0o600 });
    await chmod(full, item.mode & ~0o222);
  }
  const sortedDirs = [...dirs].sort((a, b) => b.length - a.length);
  for (const dir of sortedDirs) {
    await chmod(dir, 0o555);
  }
}

async function makeTreeWritableForCleanup(root: string) {
  const { readdir, lstat } = await import("node:fs/promises");
  async function walk(p: string) {
    const st = await lstat(p).catch(() => null);
    if (!st) return;
    if (st.isDirectory()) {
      await chmod(p, 0o700).catch(() => {});
      for (const entry of await readdir(p)) {
        await walk(join(p, entry));
      }
    } else if (st.isFile()) {
      await chmod(p, 0o600).catch(() => {});
    }
  }
  await walk(root);
}

function createReleaseEntries(input: {
  migrationPlan: Awaited<ReturnType<typeof loadMigrationAndSchemaPlan>>;
  migrationPlanBytes: Buffer;
  rootPackageLockBytes: Buffer;
  bootstrapSourceMarker: string;
  legacy17KeyCompatible?: boolean;
}): Map<string, { content: Buffer; mode: number }> {
  const map = new Map<string, { content: Buffer; mode: number }>();
  const add = (rel: string, text: string | Buffer, mode = 0o444) => {
    map.set(rel, {
      content: typeof text === "string" ? Buffer.from(text, "utf8") : text,
      mode,
    });
  };
  add("toolchain/node", "#!/bin/sh\nexit 0\n", 0o555);
  add("toolchain/node_modules/tsx/dist/loader.mjs", "export {};\n", 0o444);
  add(
    "toolchain/node_modules/tsx/package.json",
    JSON.stringify({ name: "tsx", version: "4.20.6" }) + "\n",
    0o444,
  );
  add("source/backend.ts", `export const marker = ${JSON.stringify(input.bootstrapSourceMarker)};\n`, 0o400);
  add("source/package.json", JSON.stringify({ name: "pirate-operators", type: "module" }) + "\n", 0o444);
  add("source/package-lock.json", input.rootPackageLockBytes, 0o444);
  for (const rel of [
    "source/deploy/linux/local-install-main.ts",
    "source/deploy/linux/local-installation.ts",
    "source/deploy/linux/web2-local-installation.ts",
    "source/deploy/linux/web2-launch.ts",
    "source/deploy/linux/web2-service.ts",
    "source/deploy/linux/web2-runtime-binding.ts",
    "source/packages/community/web2-native-business-binding.ts",
    "source/services/community-application.ts",
    "source/services/linux-community.ts",
  ]) {
    add(rel, `// ${rel} ${input.bootstrapSourceMarker}\n`, 0o444);
  }
  add(
    "source/deploy/linux/web2-production-bootstrap.ts",
    `// bootstrap ${input.bootstrapSourceMarker}\n`,
    0o444,
  );
  add("wizard/index.html", "<!doctype html><title>Wizard</title>\n", 0o444);
  for (const rel of [
    "application.mjs",
    "queue.mjs",
    "maintenance.mjs",
    "database.worker.js",
    "bucket.worker.js",
    "object-entry.worker.js",
    "shared.worker.js",
    "zod.worker.js",
    "assets.worker.mjs",
    "asset-index.json",
    "egress-policy.worker.mjs",
    "deny.worker.mjs",
    "full-gateway.worker.mjs",
    "full-startup.worker.mjs",
    "selected-handler-observer.worker.mjs",
    "maintenance.bootstrap.mjs",
    "cold-reconcile.worker.mjs",
    "workerd.capnp",
    "full-launch.mjs",
  ]) {
    add(rel, rel === "asset-index.json" ? "{}\n" : `// ${rel}\n`, 0o444);
  }
  add("workerd", "#!/bin/sh\nexit 0\n", 0o555);
  add("migration-plan.json", input.migrationPlanBytes, 0o444);
  for (const m of input.migrationPlan.migrations) {
    add(`sql/${m.name}`, m.sql, 0o444);
  }
  for (const o of input.migrationPlan.web2Schema.overlays) {
    const base = o.name.split("/").at(-1)!;
    add(`sql/${base}`, o.sql, 0o444);
  }
  return map;
}

function summarizeReleaseEntries(
  entries: Map<string, { content: Buffer; mode: number }>,
) {
  const files: Record<string, string> = {};
  const sourceHashes: Record<string, string> = {};
  const fileModes: Record<string, string> = {};
  for (const rel of [...entries.keys()].sort()) {
    const item = entries.get(rel)!;
    const digest = sha256(item.content);
    files[rel] = digest;
    fileModes[rel] = (item.mode & 0o7777).toString(8).padStart(4, "0");
    if (rel.startsWith("source/") && !rel.split("/").includes("node_modules")) {
      sourceHashes[rel.slice(7)] = digest;
    }
  }
  return {
    files,
    sourceHashes,
    fileModes,
    artifactDigest: ("0x" + canonicalDigest(files)) as Hex,
    sourceDigest: ("0x" + canonicalDigest(sourceHashes)) as Hex,
    fileModesDigest: canonicalDigest(fileModes),
  };
}

// Model the retained three-file inventory. The receiver is exercised separately.
async function stageUpgradeBee(boot: Web2BootstrapRelease, source: string, archive: Buffer) {
  const { stageBeePayload } = await import("../deploy/linux/web2-bee-payload.ts");
  const body = JSON.stringify(boot) + "\n";
  const entry = (bytes: string | Buffer) => ({ sha256: sha256(bytes), size: Buffer.byteLength(bytes) });
  const index = JSON.stringify({ schema: "pirate.web2-release-shipment/2", files: {
    "bootstrap-body.json": entry(body), "release-primary.tar": entry(archive),
    "release-build-manifest.json": entry("manifest"), "image.tar": entry("image"),
    "web2-release-shipment-cli.py": entry("receiver"),
    "bee-2.8.5-linux-amd64": { size: (await lstat(source)).size,
      sha256: "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd" },
  } }) + "\n";
  const pin = sha256(index);
  const dir = join(dirname(boot.root), "bee-shipment-" + pin);
  await writePrivateFile(join(dir, "shipment.json"), index);
  await writePrivateFile(join(dir, "bootstrap-body.json"), body);
  await stageBeePayload(source, dir);
  return pin;
}

interface SyntheticFixtureOptions {
  /** The installed policy names this redirect. Its folder is outside the fixture. */
  hnsRedirect?: PublicIngress["hnsRedirect"];
  bee?: { source?: string };
  priorGeneration?: number;
  priorMaintenance?: NativeGraph["maintenanceConfiguration"];
  originalGeneration?: number;
  writePriorUpgradeLineage?: boolean;
  writeCurrentAdmission?: boolean;
  priorPolicyOverrides?: Partial<Web2RuntimeBindingPolicy>;
  expectedTelegram?: { botId: string; generation: number };
  priorAdmissionOverrides?: Partial<Web2HostAdmission>;
  candidateIssuedAt?: number;
  candidateExpiresAt?: number;
  omitCandidateExpiresAt?: boolean;
  restartDeadlineAt?: number;
  appendMigration?: boolean | "live";
  includeSpeechInBackend?: boolean;
  ensMirrorAdmissionFile?: unknown;
  gzipArchive?: boolean;
  candidateLegacy17Key?: boolean;
  allowAppendOnlyInApproval?: boolean;
}

async function createSyntheticFixture(
  opts: SyntheticFixtureOptions = {},
) {
  const baseTmp = process.env.TMPDIR || tmpdir();
  const root = await mkdtemp(join(baseTmp, "web2-upgrade-prepare-test-"));
  await chmod(root, 0o700);

  const originalGeneration = opts.originalGeneration ?? 1;
  const priorGeneration = opts.priorGeneration ?? originalGeneration;
  const writePriorUpgradeLineage =
    opts.writePriorUpgradeLineage ?? priorGeneration > originalGeneration;
  const writeCurrentAdmission = opts.writeCurrentAdmission ?? true;
  const includeSpeech = opts.includeSpeechInBackend ?? true;
  const gzipArchive = opts.gzipArchive ?? true;

  const hostIssuer = makeEd25519Anchor("host-issuer-1");
  const approvalAuthority = makeEd25519Anchor("release-approver-1");
  const managedInputsIssuer = makeEd25519Anchor("managed-inputs-1");

  const liveAppend = opts.appendMigration === "live";
  const baseline = { privateDance: liveAppend, studyGraderV5: liveAppend };
  const priorMigrationPlan = await loadMigrationAndSchemaPlan(
    "11".repeat(32),
    opts.appendMigration === true ? { frozenSchema: FIRST_RELEASE_SCHEMA } : baseline,
  );
  const candidateMigrationPlan = await loadMigrationAndSchemaPlan(
    "22".repeat(32), { ...baseline, liveAfterStudy: liveAppend },
  );

  const priorLockRoot = Buffer.from(
    JSON.stringify({ name: "pirate-operators", lockfileVersion: 3, rev: 1 }) + "\n",
  );
  const candidateLockRoot = Buffer.from(
    JSON.stringify({ name: "pirate-operators", lockfileVersion: 3, rev: 2 }) + "\n",
  );
  const candidateLockWeb = Buffer.from(
    JSON.stringify({ name: "pirate-web", lockfileVersion: 3, rev: 2 }) + "\n",
  );
  const candidateLockWizard = Buffer.from(
    JSON.stringify({ name: "pirate-wizard", lockfileVersion: 3, rev: 2 }) + "\n",
  );

  const priorEntries = createReleaseEntries({
    migrationPlan: priorMigrationPlan,
    migrationPlanBytes: Buffer.from(JSON.stringify(priorMigrationPlan) + "\n"),
    rootPackageLockBytes: priorLockRoot,
    bootstrapSourceMarker: "prior-gen",
  });
  const priorSummary = summarizeReleaseEntries(priorEntries);

  const candidateEntries = createReleaseEntries({
    migrationPlan: candidateMigrationPlan,
    migrationPlanBytes: Buffer.from(JSON.stringify(candidateMigrationPlan) + "\n"),
    rootPackageLockBytes: candidateLockRoot,
    bootstrapSourceMarker: "candidate-gen",
  });
  if (opts.bee) for (const mod of ["pack", "payload", "shipment"]) {
    candidateEntries.set("source/deploy/linux/web2-bee-" + mod + ".ts",
      { content: Buffer.from("// packaged " + mod + "\n"), mode: 0o444 });
  }
  const candidateSummary = summarizeReleaseEntries(candidateEntries);

  if (opts.candidateLegacy17Key) {
    const legacyDigest = [...KNOWN_LEGACY_17KEY_COMPATIBLE_BOOTSTRAP_SHA256S][0]!;
    candidateSummary.files["source/deploy/linux/web2-production-bootstrap.ts"] = legacyDigest;
    candidateSummary.sourceHashes["deploy/linux/web2-production-bootstrap.ts"] = legacyDigest;
  }

  const priorReleaseRoot = join(root, "releases", "prior");
  const candidateReleaseRoot = join(root, "releases", "candidate");
  await writeImmutableReleaseTree(priorReleaseRoot, priorEntries);

  const serviceDir = join(root, "service");
  const controlDir = join(root, "control");
  const stateBase = join(root, "state");
  const bindingDir = join(stateBase, "configuration");
  const databaseDir = join(stateBase, "database");
  const objectsDir = join(stateBase, "objects");
  const jobsDir = join(stateBase, "jobs");
  const schedulerDir = join(stateBase, "scheduler");
  const readinessDir = join(stateBase, "readiness");
  const maintenanceDir = join(stateBase, "maintenance");
  const resourceDir = join(stateBase, "resources");
  const nativeRuntimeDir = join(stateBase, "native-runtime");
  const wizardDir = join(root, "wizard-data");
  const signingDir = join(root, "key-agent-signing");
  const outputDir = join(root, "outputs");
  for (const dir of [
    serviceDir,
    controlDir,
    stateBase,
    bindingDir,
    databaseDir,
    objectsDir,
    jobsDir,
    schedulerDir,
    readinessDir,
    maintenanceDir,
    resourceDir,
    nativeRuntimeDir,
    wizardDir,
    signingDir,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
  }

  const upstreamCaFile = join(serviceDir, "upstream-ca.pem");
  const caBytes = Buffer.from("-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n");
  await writePrivateFile(upstreamCaFile, caBytes);
  const caSha256 = sha256(caBytes);

  const caddyDataDir = join(bindingDir, "caddy-data");
  await mkdir(caddyDataDir, { recursive: true, mode: 0o700 });
  await chmod(caddyDataDir, 0o700);
  const ingress: PublicIngress = {
    schema: "pirate.linux-public-ingress/1",
    origin: ORIGIN,
    upstream: "https://127.0.0.1:18443",
    upstreamServerName: "community.example.test",
    upstreamCaFile,
    upstreamCaSha256: caSha256,
    executable: "/usr/bin/caddy",
    executableSha256: "33".repeat(32),
    configurationFile: join(bindingDir, "ingress.caddyfile"),
    dataDirectory: caddyDataDir,
    httpPort: 18080,
    httpsPort: opts.hnsRedirect ? 443 : 19443,
    tls: { kind: "local-fixture-ca" },
    ...(opts.hnsRedirect ? { hnsRedirect: opts.hnsRedirect } : {}),
  };

  const priorBootstrapBody: Web2BootstrapRelease = {
    schema: "pirate.linux-web2-bootstrap-release/1",
    sourceHead: GEN1_SOURCE_HEAD,
    sourceTree: PRIOR_TREE,
    root: priorReleaseRoot,
    sourceRoot: join(priorReleaseRoot, "source"),
    execution: {
      node: "toolchain/node",
      nodeSha256: priorSummary.files["toolchain/node"]!,
      nodeVersion: "v24.18.1",
      loader: "toolchain/node_modules/tsx/dist/loader.mjs",
      tsxVersion: "4.20.6",
      backend: "source/backend.ts",
    },
    files: priorSummary.files,
    sourceHashes: priorSummary.sourceHashes,
    artifactDigest: priorSummary.artifactDigest,
    sourceDigest: priorSummary.sourceDigest,
    imageId: PRIOR_IMAGE_ID,
  };
  const signedPriorBootstrap = signRecord(
    priorBootstrapBody,
    hostIssuer.trust,
    hostIssuer.privateKey,
  );

  const priorGraph: Omit<NativeGraph, "directoryRuntimeBinding"> = {
    installationId: INSTALLATION_ID,
    durableScope: DURABLE_SCOPE,
    releaseRoot: priorReleaseRoot,
    schemaPath: join(priorReleaseRoot, "workerd.capnp"),
    migrationPlanFile: join(priorReleaseRoot, "migration-plan.json"),
    socket: join(nativeRuntimeDir, "workerd.sock"),
    listenAddress: "127.0.0.1:18443",
    tls: {
      keyFile: join(nativeRuntimeDir, "tls.key"),
      certificateFile: upstreamCaFile,
    },
    probePlanFile: join(nativeRuntimeDir, "probe-plan.json"),
    readbackKeyFile: join(nativeRuntimeDir, "readback.key"),
    queueConfiguration: { scope: DURABLE_SCOPE },
    maintenanceConfiguration: opts.priorMaintenance ?? { scope: DURABLE_SCOPE },
    allowedOrigins: [ORIGIN],
    requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
    stateRoots: {
      configuration: bindingDir,
      database: databaseDir,
      objects: objectsDir,
      jobs: jobsDir,
      scheduler: schedulerDir,
      readiness: readinessDir,
    },
    applicationBindings: [
      { name: "COMMUNITY_ORIGIN", text: ORIGIN },
    ],
    secretBindings: [],
    actors: [],
  };

  const priorTarget: InstalledTarget = {
    installationId: INSTALLATION_ID,
    daemonId: "docker-daemon-1",
    docker: "/usr/bin/docker",
    dockerSha256: "ee".repeat(32),
    socket: "/var/run/docker.sock",
    dockerConfig: join(stateBase, "docker-config"),
    stateRoot: stateBase,
    maintenanceDirectory: maintenanceDir,
    resourceDirectory: resourceDir,
    outputDirectory: join(stateBase, "controller-output"),
    cwd: stateBase,
    environment: { PATH: "/usr/bin:/bin", TZ: "UTC" },
    hostWriters: [],
    allowedReadOnlyRoots: [priorReleaseRoot],
    allowedWritableRoots: [stateBase],
    containers: [
      {
        key: "application",
        name: `pirate-web2-gen-${priorGeneration}`,
        imageId: PRIOR_IMAGE_ID,
        configurationDigest: "cc".repeat(32),
        ingress: true,
        user: "1000:1000",
        network: "pirate-web2-net",
        roles: ["configuration", "database", "objects", "jobs", "scheduler", "readiness"],
        ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
        argv: [
          join(priorReleaseRoot, "toolchain/node"),
          join(priorReleaseRoot, "full-launch.mjs"),
          join(bindingDir, "web2-launch.json"),
        ],
        mounts: [
          { source: bindingDir, target: bindingDir, readOnly: false },
          { source: databaseDir, target: databaseDir, readOnly: false },
          { source: objectsDir, target: objectsDir, readOnly: false },
          { source: jobsDir, target: jobsDir, readOnly: false },
          { source: schedulerDir, target: schedulerDir, readOnly: false },
          { source: readinessDir, target: readinessDir, readOnly: false },
        ],
      },
    ],
  };

  const currentAdmissionFile = join(bindingDir, "web2-host-admission.json");
  const priorPolicyBody: Web2RuntimeBindingPolicy = {
    schema: "pirate.web2-runtime-binding-policy/1",
    bootstrapArtifactDigest: priorBootstrapBody.artifactDigest,
    bootstrapSourceDigest: priorBootstrapBody.sourceDigest,
    installationId: INSTALLATION_ID,
    generation: priorGeneration,
    issuedAt: BASE_TIME - 3_600_000,
    expiresAt: BASE_TIME + 86_400_000,
    origin: ORIGIN,
    hostFingerprint: HOST_FINGERPRINT,
    graph: priorGraph,
    target: priorTarget,
    ingress,
    publisherCustody: {
      keyReference: "publisher-key-1",
      generation: 1,
      publisher: OPERATOR_ACCOUNT.address,
    },
    currentAdmissionFile,
    bindingDirectory: bindingDir,
    nativeRuntimeDirectory: nativeRuntimeDir,
    ...(opts.priorPolicyOverrides ?? {}),
  };
  if (opts.bee) {
    priorGraph.allowedOrigins = [ORIGIN, "https://writer.invalid"];
    priorPolicyBody.preassignedCommunityKey = COMMUNITY_KEY;
    priorPolicyBody.liveClient = {
      schema: "pirate.local-bee-client/1", payment: "required", mode: "light", version: "2.8.5",
      binarySha256: "a2a5ab6245100e08fdfaa56d2f75a38b07cb286e5ff3d7fd5143775c48e3bedd",
      shipmentSha256: opts.bee.source
        ? await stageUpgradeBee(priorBootstrapBody, opts.bee.source, Buffer.from("prior"))
        : "f".repeat(64),
      chainId: 100, community: COMMUNITY_ID, hostWallet: "0x" + "1".repeat(40),
      owner: "0x" + "2".repeat(40), writer: "https://writer.invalid", gateway: "https://media.invalid",
      checkPeerSha256: "a".repeat(64), identityManifestSha256: "b".repeat(64),
    };
  }
  const signedPriorPolicy = signRecord(
    priorPolicyBody,
    hostIssuer.trust,
    hostIssuer.privateKey,
  );

  const profileDoc = web2ProfileDocument({
    schema: "pirate.web2-directory/3",
    chainId: 6343,
    directory: "0x1111111111111111111111111111111111111111",
    directoryCodeHash: directoryV3Build.runtimeCodeHash,
    directoryAbiSha256: directoryV3Build.abiSha256,
    sourceCommit: GEN1_SOURCE_HEAD,
    deploymentBlock: 100n,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
  });

  const hostedPolicyDoc = policyDocument({
    schema: "pirate.hosted-enrollment-policy/1",
    pilotId: "web2-pilot-1",
    serviceOrigin: "https://enroll.pirate.test",
    deployment: {
      schema: "pirate.web2-directory/3",
      chainId: 6343,
      directory: "0x1111111111111111111111111111111111111111",
      directoryCodeHash: directoryV3Build.runtimeCodeHash,
      directoryAbiSha256: directoryV3Build.abiSha256,
      sourceCommit: GEN1_SOURCE_HEAD,
      deploymentBlock: 100n,
    },
    registrar: "0x3333333333333333333333333333333333333333",
    funder: "0x4444444444444444444444444444444444444444",
    registrarRevision: "1",
    noticeSha256: ("0x" + "55".repeat(32)) as Hex,
    inviteMaxSeconds: 3600,
    challengeSeconds: 600,
    maxSafeBlockAgeSeconds: 3600,
    broadcastRetrySeconds: 30,
    maxBroadcastAttempts: 5,
    registrationGas: "250000",
    topupGas: "21000",
    maxFeePerGas: "1000000000",
    maxPriorityFeePerGas: "100000000",
    extraFeeCeiling: "0",
    extraFeeField: "none",
    globalCeiling: "1000000000000000000",
    communityCeiling: "100000000000000000",
    recipientCeiling: "10000000000000000",
    controllerInitialWei: "1000000000000000",
    publisherInitialWei: "1000000000000000",
  });

  const priorTargetDigest = web2TargetDigest(
    priorTarget,
    ingress,
    nativeRuntimeDir,
  );
  const deploymentDoc = {
    schema: "pirate.community-deployment/2" as const,
    origin: ORIGIN,
    name: "Test Community",
    planId: hashText("linux-web2-upgrade-prepare-plan").slice(2),
    postingPeriod: "linux-web2-upgrade-prepare-period",
    rpcUrl: "https://rpc.testnet.megaeth.com",
    ipfsGateways: ["https://ipfs.filebase.io"],
    managedOrigin: "https://managed.example",
    directoryProfile: profileDoc,
    posts: {
      address: "0x2222222222222222222222222222222222222222" as Hex,
      runtimeCodeHash: ("0x" + "99".repeat(32)) as Hex,
      deploymentBlock: "100",
    },
    freshness: { maxSafeBlockAgeSeconds: "600" },
  };
  const web2ConfigDoc = {
    schema: "pirate.community-config/4" as const,
    chainId: 6343 as const,
    directory: "0x1111111111111111111111111111111111111111" as Hex,
    communityId: COMMUNITY_ID,
    communityKey: COMMUNITY_KEY,
    installationId: INSTALLATION_ID,
    configurationRevision: 1,
    postsContract: "0x2222222222222222222222222222222222222222" as Hex,
    controller: CONTROLLER_ACCOUNT.address.toLowerCase() as Hex,
    publisher: OPERATOR_ACCOUNT.address.toLowerCase() as Hex,
    operatorPayments: "0x5555555555555555555555555555555555555555" as Hex,
    learningRecords: "0x0000000000000000000000000000000000000000" as Hex,
    app: {
      label: "Test Community",
      origin: ORIGIN,
    },
    feed: {
      endpoint: `${ORIGIN}/api/feed`,
      signingKeyId: "feed-key-1",
    },
    policies: {
      admission: {
        version: OWNER_POLICY.version,
        sha256: hashJson(OWNER_POLICY),
      },
      moderationSigner: CONTROLLER_ACCOUNT.address.toLowerCase() as Hex,
    },
    publisherRevocations: [],
  };
  const verifiedDraft = linuxWeb2DraftFrom({
    schema: "pirate.linux-web2-draft/1",
    name: deploymentDoc.name,
    origin: ORIGIN,
    deployment: deploymentDoc,
    configuration: web2ConfigDoc,
    enrollment: {
      schema: "pirate.hosted-enrollment-status/1",
      enrollmentId: ENROLLMENT_ID,
      communityId: COMMUNITY_ID,
      installationId: INSTALLATION_ID,
      profile: profileDoc,
      configurationUri:
        "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: ("0x" + "77".repeat(32)) as Hex,
          receipt: {
            transactionHash: ("0x" + "77".repeat(32)) as Hex,
            blockNumber: "110",
            blockHash: ("0x" + "66".repeat(32)) as Hex,
            status: "success",
          },
        },
      ],
    },
  });

  const originalPlanBody: Web2InstallPlan = {
    schema: "pirate.linux-web2-install-plan/1",
    planId: "web2-" + ENROLLMENT_ID.slice(2),
    installationId: INSTALLATION_ID,
    generation: originalGeneration,
    durableScope: DURABLE_SCOPE,
    releaseArtifactDigest: priorBootstrapBody.artifactDigest,
    releaseSourceDigest: priorBootstrapBody.sourceDigest,
    targetDigest: priorTargetDigest,
    hostFingerprint: HOST_FINGERPRINT,
    registrationAuthority: {
      registrar: "0x3333333333333333333333333333333333333333",
      registrarRevision: "1",
      maxSafeBlockAgeSeconds: "3600",
    },
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1",
      safeBlock: "120",
      safeBlockHash: ("0x" + "88".repeat(32)) as Hex,
      observedAt: String(Math.floor(BASE_TIME / 1000) - 60),
      configurationRevision: 1,
      configurationSha256: canonicalDigest(web2ConfigDoc),
      transactionHash: ("0x" + "77".repeat(32)) as Hex,
      registrationBlock: "110",
      registrationBlockHash: ("0x" + "66".repeat(32)) as Hex,
    },
    draft: verifiedDraft,
  };

  const signedOriginalPlan = signRecord(
    originalPlanBody,
    hostIssuer.trust,
    hostIssuer.privateKey,
  );
  await writePrivateFile(
    join(bindingDir, "web2-original.json"),
    JSON.stringify(signedOriginalPlan) + "\n",
  );

  if (writeCurrentAdmission) {
    const priorHostAdmission: Web2HostAdmission = {
      schema: "pirate.linux-web2-host-admission/1",
      installationId: INSTALLATION_ID,
      directoryInstallationId: INSTALLATION_ID,
      communityId: COMMUNITY_ID,
      generation: priorGeneration,
      issuedAt: BASE_TIME - 3_600_000,
      expiresAt: BASE_TIME + 86_400_000,
      hostFingerprint: HOST_FINGERPRINT,
      releaseArtifactDigest: priorBootstrapBody.artifactDigest,
      targetDigest: priorTargetDigest,
      draftDigest: canonicalDigest(originalPlanBody.draft),
      revokedPlanIds: [],
      ...(opts.priorAdmissionOverrides ?? {}),
    };
    const signedPriorAdmission = signRecord(
      priorHostAdmission,
      hostIssuer.trust,
      hostIssuer.privateKey,
    );
    await writePrivateFile(
      currentAdmissionFile,
      JSON.stringify(signedPriorAdmission) + "\n",
    );
  }

  const priorFullRelease: FullRelease = {
    schema: "pirate.complete-linux-web2-release/1",
    sourceHead: priorBootstrapBody.sourceHead,
    sourceTree: priorBootstrapBody.sourceTree,
    root: priorBootstrapBody.root,
    sourceRoot: priorBootstrapBody.sourceRoot,
    execution: priorBootstrapBody.execution,
    files: priorBootstrapBody.files,
    sourceHashes: priorBootstrapBody.sourceHashes,
    requiredRoles: priorGraph.requiredRoles,
    graph: {
      ...priorGraph,
      applicationBindings: [
        ...priorGraph.applicationBindings,
        { name: "COMMUNITY_NAME", text: originalPlanBody.draft.name },
        { name: "PLAN_ID", text: originalPlanBody.draft.deployment.planId },
      ],
      directoryRuntimeBinding: JSON.stringify(originalPlanBody.draft.deployment),
    },
    artifactDigest: priorBootstrapBody.artifactDigest,
    sourceDigest: priorBootstrapBody.sourceDigest,
    imageId: priorBootstrapBody.imageId,
  };
  const signedPriorRelease = signRecord(
    priorFullRelease,
    hostIssuer.trust,
    hostIssuer.privateKey,
  );
  const signedPriorAppRelease = signRecord(
    web2ApplicationReleaseBody(priorFullRelease),
    hostIssuer.trust,
    hostIssuer.privateKey,
  );

  let gen2UpgradeDigest: string | undefined;
  if (writePriorUpgradeLineage) {
    const originalNative: Web2NativeOriginal = {
      schema: "pirate.web2-native-application-original/1",
      record: signedOriginalPlan,
      release: signedPriorAppRelease,
      trust: hostIssuer.trust,
      durableScope: DURABLE_SCOPE,
    };
    const originalNativeDigest = nativeDigest(originalNative);
    await writePrivateFile(
      join(bindingDir, "web2-original-native.json"),
      JSON.stringify(originalNative) + "\n",
    );

    const gen2PlanBody: Web2InstallPlan = {
      ...originalPlanBody,
      generation: priorGeneration,
      releaseArtifactDigest: priorBootstrapBody.artifactDigest,
      releaseSourceDigest: priorBootstrapBody.sourceDigest,
      targetDigest: priorTargetDigest,
    };
    const signedGen2Plan = signRecord(
      gen2PlanBody,
      hostIssuer.trust,
      hostIssuer.privateKey,
    );
    const committedUpgrade: Web2NativeUpgrade = {
      schema: "pirate.web2-native-application-upgrade/1",
      originalDigest: originalNativeDigest,
      previousGeneration: originalGeneration,
      previousPlanDigest: nativeDigest(originalPlanBody),
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: priorMigrationPlan.releaseSha256,
      record: signedGen2Plan,
      release: signedPriorAppRelease,
      trust: hostIssuer.trust,
      durableScope: DURABLE_SCOPE,
    };
    gen2UpgradeDigest = nativeDigest(committedUpgrade);
    await writePrivateFile(
      join(bindingDir, "web2-upgrade.json"),
      JSON.stringify(committedUpgrade) + "\n",
    );

    const completedReceipt = {
      schema: "pirate.web2-state-preserving-upgrade-completed/1",
      installationId: INSTALLATION_ID,
      durableScope: DURABLE_SCOPE,
      originalPlanDigest: canonicalDigest(originalPlanBody),
      originalDigest: originalNativeDigest,
      previousGeneration: originalGeneration,
      generation: priorGeneration,
      previousReleaseSha256: priorMigrationPlan.releaseSha256,
      releaseSha256: priorMigrationPlan.releaseSha256,
      priorPolicyDigest: canonicalDigest(signedPriorPolicy),
      successorPolicyDigest: canonicalDigest(signedPriorPolicy),
      successorBootstrapDigest: canonicalDigest(signedPriorBootstrap),
      targetDigest: priorTargetDigest,
      upgradeDigest: gen2UpgradeDigest,
      completedAt: BASE_TIME - 1_800_000,
    };
    await writePrivateFile(
      join(bindingDir, "web2-upgrade-completed.json"),
      JSON.stringify(completedReceipt) + "\n",
    );
  }

  const priorLaunch = {
    schema: "pirate.linux-web2-launch/1",
    release: signedPriorRelease,
    applicationRelease: signedPriorAppRelease,
    trust: hostIssuer.trust,
    minimumGeneration: priorGeneration,
    currentAdmissionFile,
    privateRuntimeDirectory: nativeRuntimeDir,
    maintenanceDirectory: maintenanceDir,
    ...(gen2UpgradeDigest ? { upgradeDigest: gen2UpgradeDigest } : {}),
  };
  await writePrivateFile(
    join(bindingDir, "web2-launch.json"),
    JSON.stringify(priorLaunch) + "\n",
  );

  const pairingNonceDir = join(serviceDir, "pairing-nonces");
  await mkdir(pairingNonceDir, { recursive: true, mode: 0o700 });
  await chmod(pairingNonceDir, 0o700);
  const runtimeProfileFile = join(serviceDir, "web2-runtime-profile.json");
  await writePrivateFile(
    runtimeProfileFile,
    JSON.stringify({
      schema: "pirate.linux-web2-runtime/1",
      installationId: INSTALLATION_ID,
      backendConfigurationFile: join(priorReleaseRoot, "source/backend.ts"),
      wizardDirectory: wizardDir,
      pairingNonceDirectory: pairingNonceDir,
      frontPort: 18080,
      innerPort: 18081,
    }) + "\n",
  );

  const serviceConfigurationFile = join(serviceDir, "web2-local-installation.json");
  await writePrivateFile(
    serviceConfigurationFile,
    JSON.stringify({
      schema: "pirate.web2-local-installation/1",
      release: signedPriorBootstrap,
      trust: hostIssuer.trust,
      runtimeProfileFile,
    }) + "\n",
  );

  const keyAuthFile = join(serviceDir, "key-auth.bin");
  await writePrivateFile(keyAuthFile, Buffer.alloc(32, 0x11));

  const backendConfig: Record<string, unknown> = {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: INSTALLATION_ID,
    controlDirectory: controlDir,
    bootstrap: signedPriorBootstrap,
    trust: hostIssuer.trust,
    bindingPolicy: signedPriorPolicy,
    keyAuthenticationFile: keyAuthFile,
    keyAgent: {
      socket: join(serviceDir, "key-agent.sock"),
      web2SigningDirectory: signingDir,
    },
    managedInputsFile: join(serviceDir, "managed-inputs.json"),
    managedInputsTrust: managedInputsIssuer.trust,
    rpcTransportUrl: "https://rpc.testnet.megaeth.com",
    signingOrigin: ORIGIN,
    wizardDirectory: wizardDir,
    media: { keyRef: "media-key-1", keyGeneration: 1 },
    ...(includeSpeech ? { speech: { keyRef: "speech-key-1", keyGeneration: 1 } } : {}),
    ...(Object.hasOwn(opts, "ensMirrorAdmissionFile")
      ? { ensMirrorAdmissionFile: opts.ensMirrorAdmissionFile } : {}),
    dns: { serverIpv4: "1.1.1.1" },
    canonicalIngress: { port: 19443, caFile: upstreamCaFile },
    wizard: {
      notice: "Test notice",
      deployment: originalPlanBody.draft.deployment,
      configuration: originalPlanBody.draft.configuration,
      policy: hostedPolicyDoc,
    },
  };
  await writePrivateFile(
    join(serviceDir, "service-secrets/backend.json"),
    JSON.stringify(backendConfig) + "\n",
  );

  // Build two distinct reproducible build bundles with different per-build source/output paths.
  const makeBuildBundle = async (label: string, prefixPath: string) => {
    const buildDir = join(root, "builds", label);
    await mkdir(buildDir, { recursive: true, mode: 0o700 });
    await chmod(buildDir, 0o700);
    const lockWebPath = join(buildDir, "apps-web-package-lock.json");
    const lockWizardPath = join(buildDir, "apps-community-wizard-package-lock.json");
    await writePrivateFile(lockWebPath, candidateLockWeb);
    await writePrivateFile(lockWizardPath, candidateLockWizard);

    const buildInputs = {
      sourceHead: GEN2_SOURCE_HEAD,
      sourceTree: CANDIDATE_TREE,
      profile: "web2-first-song/1",
      backendModules: [...candidateEntries.entries()]
        .filter(([rel]) => rel.startsWith("source/"))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([rel, item]) => ({
          source: join(prefixPath, "checkout", rel.slice(7)),
          output: rel,
          sha256: sha256(item.content),
        })),
      toolchainModules: [...candidateEntries.entries()]
        .filter(([rel]) => rel.startsWith("toolchain/node_modules/"))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([rel, item]) => ({
          source: join(prefixPath, "wizard", rel.slice(10)),
          output: rel,
          sha256: sha256(item.content),
        })),
      wizardFiles: [
        {
          source: join(prefixPath, "wizard-dist/index.html"),
          path: "index.html",
          sha256: candidateSummary.files["wizard/index.html"]!,
        },
      ],
      nativeModules: [
        {
          path: join(prefixPath, "miniflare/database.worker.js"),
          output: "database.worker.js",
          sha256: candidateSummary.files["database.worker.js"]!,
        },
      ],
      node: {
        path: join(prefixPath, "bin/node"),
        sha256: candidateSummary.files["toolchain/node"]!,
      },
      native: {
        path: join(prefixPath, "bin/workerd"),
        sha256: candidateSummary.files["workerd"]!,
      },
      schema: {
        path: join(prefixPath, "schema/workerd.capnp"),
        sha256: candidateSummary.files["workerd.capnp"]!,
      },
      migrations: candidateMigrationPlan.migrations.map(({ name, sha256: s }) => ({
        name,
        sha256: s,
      })),
      web2Schema: candidateMigrationPlan.web2Schema.overlays.map(({ name, sha256: s }) => ({
        name,
        sha256: s,
      })),
      actorModules: [],
      licenses: [],
    };
    const buildInputsBytes = Buffer.from(JSON.stringify(buildInputs) + "\n");
    const buildInputsFile = join(buildDir, "build-inputs.json");
    await writePrivateFile(buildInputsFile, buildInputsBytes);

    const builtArtifacts = {
      releaseSchema: "pirate.complete-linux-web2-release/1" as const,
      files: candidateSummary.files,
      sourceHashes: candidateSummary.sourceHashes,
      execution: {
        node: "toolchain/node" as const,
        nodeSha256: candidateSummary.files["toolchain/node"]!,
        nodeVersion: "v24.18.1" as const,
        loader: "toolchain/node_modules/tsx/dist/loader.mjs" as const,
        tsxVersion: "4.20.6" as const,
        backend: "source/backend.ts" as const,
      },
      output: join(prefixPath, "release"),
      inventorySha256: sha256(buildInputsBytes),
      dockerExecuted: false,
      qualification: "UNRUN",
    };
    const builtArtifactsFile = join(buildDir, "built-artifacts.json");
    await writePrivateFile(
      builtArtifactsFile,
      JSON.stringify(builtArtifacts) + "\n",
    );

    const tarEntries: SyntheticTarEntry[] = [...candidateEntries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, item]) => ({
        path: `release/${rel}`,
        content: item.content,
        mode: item.mode,
      }));
    const archiveBytes = buildDeterministicTar(tarEntries, gzipArchive);
    const archiveFile = join(
      buildDir,
      gzipArchive ? "candidate.tar.gz" : "candidate.tar",
    );
    await writePrivateFile(archiveFile, archiveBytes);

    return {
      buildDir,
      builtArtifacts,
      buildInputsFile,
      builtArtifactsFile,
      archiveFile,
      lockfiles: {
        web: lockWebPath,
        communityWizard: lockWizardPath,
      },
      inventorySha256: builtArtifacts.inventorySha256,
    };
  };

  const primaryBuild = await makeBuildBundle("primary", "/builder-alpha/work");
  const pairedBuild = await makeBuildBundle("paired", "/builder-beta/work");

  assert.notEqual(
    primaryBuild.inventorySha256,
    pairedBuild.inventorySha256,
    "fixture must have distinct raw inventorySha256 due to per-build paths",
  );

  const nextGeneration = priorGeneration + 1;
  const successorContainers = [
    {
      key: "application",
      name: `pirate-web2-gen-${nextGeneration}`,
      configurationDigest: "dd".repeat(32),
    },
  ];

  // Compute expected targetDigest for approval and signing admissions fixture.
  const derivedTarget: InstalledTarget = {
    ...priorTarget,
    containers: [
      {
        ...priorTarget.containers[0]!,
        name: successorContainers[0]!.name,
        imageId: CANDIDATE_IMAGE_ID,
        configurationDigest: successorContainers[0]!.configurationDigest,
        argv: priorTarget.containers[0]!.argv.map((arg) =>
          arg.startsWith(priorReleaseRoot + "/")
            ? candidateReleaseRoot + arg.slice(priorReleaseRoot.length)
            : arg,
        ),
      },
    ],
  };
  const expectedTargetDigest = web2TargetDigest(
    derivedTarget,
    ingress,
    nativeRuntimeDir,
  );
  const candidateIssuedAt = opts.candidateIssuedAt ?? BASE_TIME - 10_000;
  const candidateExpiresAt =
    opts.candidateExpiresAt ?? candidateIssuedAt + TEN_YEAR_OWNER_WINDOW_MS;
  const restartDeadlineAt = opts.restartDeadlineAt ?? BASE_TIME + 3_600_000;
  const approvalParameters = {
    issuedAt: candidateIssuedAt,
    expiresAt: candidateExpiresAt,
    restartDeadlineAt,
    mirrors: null,
    privatePractice: null,
    extraStateRoots: null,
    ...(opts.expectedTelegram ? { expectedTelegram: opts.expectedTelegram } : {}),
    serviceSpeech: null,
  };
  const expectedParametersDigest = canonicalDigest(approvalParameters);

  const approvalTrustFile = join(root, "external-approval", "approval-trust.json");
  await writePrivateFile(
    approvalTrustFile,
    JSON.stringify(approvalAuthority.trust) + "\n",
  );

  const approvalBody: Web2ApprovedReleaseRecord = {
    schema: "pirate.web2-approved-release/1",
    releaseId: "web2-rel-2026-12-15",
    profile: "web2-first-song/1",
    sourceHead: GEN2_SOURCE_HEAD,
    sourceTree: CANDIDATE_TREE,
    imageId: CANDIDATE_IMAGE_ID,
    installedReleaseRoot: candidateReleaseRoot,
    targetDigest: expectedTargetDigest,
    parametersDigest: expectedParametersDigest,
    requiredControllerSigner: CONTROLLER_ACCOUNT.address,
    artifactDigest: candidateSummary.artifactDigest,
    sourceDigest: candidateSummary.sourceDigest,
    fileModesDigest: candidateSummary.fileModesDigest,
    lockfiles: {
      root: sha256(candidateLockRoot),
      web: sha256(candidateLockWeb),
      communityWizard: sha256(candidateLockWizard),
    },
    migrationPlanSha256: candidateSummary.files["migration-plan.json"]!,
    web2SchemaOverlays: candidateMigrationPlan.web2Schema.overlays.map(
      ({ name, sha256: s }) => ({ name, sha256: s }),
    ),
    scope: {
      installationId: INSTALLATION_ID,
      origin: ORIGIN,
      communityId: COMMUNITY_ID,
      allowedPriorSourceHeads: [GEN1_SOURCE_HEAD],
      allowAppendOnlyMigrations: opts.allowAppendOnlyInApproval ?? Boolean(opts.appendMigration),
    },
    issuedAt: BASE_TIME - 60_000,
    restartDeadlineAt,
  };
  const signedApproval = signRecord(
    approvalBody,
    approvalAuthority.trust,
    approvalAuthority.privateKey,
  );
  const approvalRecordFile = join(root, "external-approval", "approved-release.json");
  await writePrivateFile(
    approvalRecordFile,
    JSON.stringify(signedApproval) + "\n",
  );

  const signingAdmissions: Web2SigningAdmission[] = [
    {
      purpose: "full-release",
      generation: nextGeneration,
      bootstrapFile: join(root, "signed-bootstrap.json"),
      durableScope: DURABLE_SCOPE,
    },
    {
      purpose: "application-release",
      generation: nextGeneration,
      bootstrapFile: join(root, "signed-bootstrap.json"),
      durableScope: DURABLE_SCOPE,
    },
    {
      purpose: "host-admission",
      generation: nextGeneration,
      hostFingerprint: HOST_FINGERPRINT,
      releaseArtifactDigest: candidateSummary.artifactDigest,
      targetDigest: expectedTargetDigest,
    },
    {
      purpose: "install-plan",
      generation: nextGeneration,
      durableScope: DURABLE_SCOPE,
      hostFingerprint: HOST_FINGERPRINT,
      releaseArtifactDigest: candidateSummary.artifactDigest,
      releaseSourceDigest: candidateSummary.sourceDigest,
      targetDigest: expectedTargetDigest,
      registeredPlan: {
        currentAdmissionFile: join(bindingDir, "web2-upgrade-admission.json"),
        registrationAuthority: originalPlanBody.registrationAuthority,
        boundRuntimeFile: join(bindingDir, "web2-upgrade-bound-runtime.json"),
        bindingPolicyFile: join(root, "signed-policy.json"),
      },
    },
    {
      purpose: "publishing-activation",
      generation: originalGeneration,
      installPlanFile: join(bindingDir, "web2-original.json"),
    },
    {
      purpose: "private-practice-activation",
      generation: originalGeneration,
      installPlanFile: join(bindingDir, "web2-original.json"),
    },
  ];
  const signingAdmissionsFile = join(root, "signing-admissions.json");
  await writePrivateFile(
    signingAdmissionsFile,
    JSON.stringify(signingAdmissions) + "\n",
  );

  const config: Web2UpgradePrepareConfiguration = {
    schema: "pirate.linux-web2-upgrade-prepare/1",
    serviceConfigurationFile,
    approval: {
      recordFile: approvalRecordFile,
      trustFile: approvalTrustFile,
      expectedTrustPublicKeySha256: canonicalPublicKeyIdentity(
        approvalAuthority.trust,
      ),
    },
    primaryBuild: {
      buildInputsFile: primaryBuild.buildInputsFile,
      builtArtifactsFile: primaryBuild.builtArtifactsFile,
      archiveFile: primaryBuild.archiveFile,
      lockfiles: primaryBuild.lockfiles,
    },
    pairedBuild: {
      buildInputsFile: pairedBuild.buildInputsFile,
      builtArtifactsFile: pairedBuild.builtArtifactsFile,
      archiveFile: pairedBuild.archiveFile,
      lockfiles: pairedBuild.lockfiles,
    },
    candidate: {
      installedReleaseRoot: candidateReleaseRoot,
      imageId: CANDIDATE_IMAGE_ID,
      successorContainers,
      ...(opts.expectedTelegram ? { expectedTelegram: opts.expectedTelegram } : {}),
      issuedAt: candidateIssuedAt,
      ...(opts.omitCandidateExpiresAt ? {} : { expiresAt: candidateExpiresAt }),
      signingAdmissionPaths: {
        bootstrapFile: join(root, "signed-bootstrap.json"),
        bindingPolicyFile: join(root, "signed-policy.json"),
      },
    },
    signingAdmissionsFile,
    outputs: {
      outputDirectory: outputDir,
    },
  };
  const configFile = join(root, "prepare-config.json");
  await writePrivateFile(configFile, JSON.stringify(config) + "\n");

  const cleanup = async () => {
    await makeTreeWritableForCleanup(priorReleaseRoot);
    await rm(root, { recursive: true, force: true });
  };

  return {
    root,
    config,
    configFile,
    outputDir,
    bindingDir,
    serviceDir,
    priorReleaseRoot,
    candidateReleaseRoot,
    priorPolicyBody,
    originalPlanBody,
    approvalParameters,
    hostIssuer,
    approvalAuthority,
    approvalBody,
    approvalRecordFile,
    approvalTrustFile,
    primaryBuild,
    pairedBuild,
    candidateEntries,
    candidateSummary,
    candidateExpiresAt,
    signingAdmissions,
    signingAdmissionsFile,
    priorMigrationPlan,
    candidateMigrationPlan,
    cleanup,
  };
}

describe("Web2 offline upgrade candidate preparation and reproducible build verification", () => {
  it("binds a 300 to 60 second maintenance change through both preparation passes", async (t) => {
    const prior = {
      version: 1, scope: DURABLE_SCOPE, name: "maintenance",
      intervalSeconds: 300, retryDelaySeconds: 30, leaseMs: 120_000,
    };
    const fx = await createSyntheticFixture({ priorMaintenance: prior });
    t.after(() => fx.cleanup());
    const { candidate, approval } = fx.config;
    const inputs = {
      sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
      installedReleaseRoot: candidate.installedReleaseRoot, imageId: candidate.imageId,
      builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: fx.priorPolicyBody,
      originalPlan: fx.originalPlanBody, successorContainers: candidate.successorContainers,
      issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
    };
    const derived = deriveWeb2SuccessorInputs({ ...inputs, maintenanceIntervalSeconds: 60 });
    const { targetDigest, successorPolicyBody: policy } = derived;
    const { maintenanceTransition } = policy.target;
    const successor = { ...prior, intervalSeconds: 60 };
    const schedulerRoot = fx.priorPolicyBody.graph.stateRoots.scheduler;
    assert.deepEqual(maintenanceTransition, {
      schema: "pirate.web2-maintenance-transition/1", installationId: INSTALLATION_ID,
      priorGeneration: 1, targetGeneration: 2, schedulerRoot,
      priorPolicyBodyDigest: canonicalDigest(fx.priorPolicyBody), prior, successor,
    });
    assert.equal(policy.graph.stateRoots.scheduler, schedulerRoot);
    assert.deepEqual(policy.graph.maintenanceConfiguration, successor);
    assert(!("maintenancePredecessorConfiguration" in policy.graph));
    assert(!("maintenanceTransition" in policy.graph));
    assert.equal(targetDigest, web2TargetDigest(policy.target, policy.ingress, policy.nativeRuntimeDirectory));
    assert.notEqual(targetDigest, fx.approvalBody.targetDigest);
    assert.throws(() => deriveWeb2SuccessorInputs({
      ...inputs, maintenanceIntervalSeconds: 60, extraStateRoots: { scheduler: join(fx.root, "other") },
    }));

    const following = {
      ...inputs, priorPolicy: policy, installedReleaseRoot: join(fx.root, "releases", "next"),
      successorContainers: inputs.successorContainers.map(c => ({ ...c, name: "pirate-web2-gen-3" })),
    };
    const next = deriveWeb2SuccessorInputs(following).successorPolicyBody;
    assert.deepEqual(next.graph.maintenanceConfiguration, successor);
    assert(!("maintenanceTransition" in next.target));
    assert.throws(() => deriveWeb2SuccessorInputs({ ...following, maintenanceIntervalSeconds: 60 }));

    const cfg: Web2UpgradePrepareConfiguration = {
      ...fx.config, candidate: { ...candidate, maintenanceIntervalSeconds: 60 },
    };
    const prepare = async (config: unknown = cfg) => {
      await writePrivateFile(fx.configFile, JSON.stringify(config));
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    const approve = async (body: Web2ApprovedReleaseRecord) => {
      const signed = signRecord(body, fx.approvalAuthority.trust, fx.approvalAuthority.privateKey);
      await writePrivateFile(fx.approvalRecordFile, JSON.stringify(signed));
    };
    // An ordinary approval must never authorize a clock change or silently ignore bad input.
    for (const maintenanceIntervalSeconds of [60, 120, "60"]) {
      await assert.rejects(prepare({ ...cfg, candidate: { ...candidate, maintenanceIntervalSeconds } }));
    }
    const parametersDigest = canonicalDigest({ ...fx.approvalParameters, maintenanceTransition });
    const approved = { ...fx.approvalBody, targetDigest, parametersDigest };
    await approve(approved);
    const admissions = fx.signingAdmissions.map(a =>
      a.purpose === "host-admission" || a.purpose === "install-plan" ? { ...a, targetDigest } : a);
    for (const purpose of ["host-admission", "install-plan"]) {
      const stale = admissions.map(a =>
        a.purpose === purpose ? { ...a, targetDigest: fx.approvalBody.targetDigest } : a);
      await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(stale));
      await assert.rejects(prepare(), /web2_prepare_signing_admission_mismatch/);
    }
    await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(admissions));

    // Each stale digest must fail even with a valid independent signature and current agent pins.
    await approve({ ...fx.approvalBody, targetDigest });
    await assert.rejects(prepare(), /web2_prepare_approval_parameters_mismatch/);
    await approve({ ...fx.approvalBody, parametersDigest });
    await assert.rejects(prepare(), /web2_prepare_approval_target_digest_mismatch/);
    await approve(approved);
    for (const expectedTrustPublicKeySha256 of [undefined, "00".repeat(32)]) {
      await assert.rejects(prepare({ ...cfg, approval: { ...approval, expectedTrustPublicKeySha256 } }));
    }
    await assert.rejects(prepare(fx.config));

    const first = await prepare();
    assert.equal(first.allSignaturesSupplied, false);
    const req = await readPrivateJSON<Web2UpgradeSigningRequest>(first.outputPaths.signingRequestFile);
    assert.deepEqual(req.successorPolicyBody, policy);
    assert.equal(req.targetDigest, targetDigest);
    assert.deepEqual(req.expectedSigningAdmissions, admissions);
    assert.equal(req.unsignedControllerCommitment.targetDigest, targetDigest);
    assert.deepEqual(req.unsignedControllerCommitment, derived.unsignedControllerCommitment);
    const { bootstrapFile, bindingPolicyFile } = candidate.signingAdmissionPaths!;
    const controllerApprovalFile = join(fx.root, "controller-approval.json");
    const { trust, privateKey } = fx.hostIssuer;
    const typed = req.controllerCommitmentTypedData;
    const controllerApproval = {
      schema: "pirate.web2-installation-plan-commitment/1", ...req.unsignedControllerCommitment,
      controllerSignature: await CONTROLLER_ACCOUNT.signTypedData({
        ...typed, message: { ...typed.message, generation: BigInt(typed.message.generation) },
      }),
    };
    await writePrivateFile(controllerApprovalFile, JSON.stringify(controllerApproval));
    const signedBootstrap = signRecord(req.successorBootstrapBody, trust, privateKey);
    await writePrivateFile(bootstrapFile, JSON.stringify(signedBootstrap));
    const signed = {
      ...cfg, outputs: { outputDirectory: join(fx.root, "signed-outputs") },
      signedInputs: {
        successorBootstrapFile: bootstrapFile, successorPolicyFile: bindingPolicyFile, controllerApprovalFile,
      },
    };
    const injected = { ...policy, graph: { ...policy.graph, maintenancePredecessorConfiguration: prior } };
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signRecord(injected, trust, privateKey)));
    await assert.rejects(prepare(signed));
    const signedPolicy = signRecord(req.successorPolicyBody, trust, privateKey);
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signedPolicy));
    const second = await prepare(signed);
    assert.equal(second.allSignaturesSupplied, true);
    assert.equal(second.planDigest, first.planDigest);
    const op = await readPrivateJSON<Web2UpgradeOperationConfiguration>(second.outputPaths.operationConfigFile);
    assert.deepEqual(op.successorBootstrap, signedBootstrap);
    assert.deepEqual(op.successorPolicy, signedPolicy);
    assert.deepEqual(op.controllerApproval, controllerApproval);
  });

  // Ways this can fail:
  // 1. An upgrade that did not ask for Telegram gets it, or changes a bot that is there.
  // 2. A request is accepted without its own approval, or is dropped on the way to the signer.
  // 3. The folder overlaps other state, or the container cannot write there.
  // 4. The folder does not exist when the runner checks it, or an existing one is replaced.
  it("adds Wizard-managed Telegram only when the approved upgrade asks for it", async t => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { candidate } = fx.config;
    const state = dirname(fx.bindingDir), stateRoot = join(state, "telegram");
    const telegram = { mode: "wizard-managed" as const, stateRoot };
    const expectedTelegram = { disconnected: true as const, generation: 0 };
    const mount = { source: stateRoot, target: stateRoot, readOnly: false };
    const mounted = candidate.successorContainers.map(c => ({ ...c, extraMounts: [mount] }));
    const inputs = {
      sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
      installedReleaseRoot: candidate.installedReleaseRoot, imageId: candidate.imageId,
      builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: fx.priorPolicyBody,
      originalPlan: fx.originalPlanBody, successorContainers: mounted,
      issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
    };
    const enabled = { schema: "pirate.web2-telegram-policy/1" as const, enabled: true as const, ...telegram };
    const plain = deriveWeb2SuccessorInputs(inputs), added = deriveWeb2SuccessorInputs({ ...inputs, telegram });
    assert(!Object.hasOwn(plain.successorPolicyBody, "telegram"));
    // Telegram is the only difference that the request makes.
    assert.deepEqual(added.successorPolicyBody, { ...plain.successorPolicyBody, telegram: enabled });
    assert.equal(added.targetDigest, plain.targetDigest);

    // A later upgrade inherits the bot, and the request can neither replace nor move it.
    const withBot = { ...inputs, priorPolicy: { ...fx.priorPolicyBody, telegram: enabled } };
    assert.deepEqual(deriveWeb2SuccessorInputs(withBot).successorPolicyBody.telegram, enabled);
    assert.throws(() => deriveWeb2SuccessorInputs({ ...withBot, telegram }), /web2_telegram_already_enabled/);
    const refused = (change: object, code: RegExp, successorContainers: typeof candidate.successorContainers = mounted) => assert.throws(() =>
      deriveWeb2SuccessorInputs({ ...inputs, successorContainers, telegram: { ...telegram, ...change } }), code);
    refused({ mode: "static" }, /web2_telegram_selection_invalid/);
    refused({ botToken: "x" }, /web2_telegram_selection_invalid/);
    refused({ stateRoot: state + "/x/../telegram" }, /web2_telegram_state_root_invalid/);
    refused({ stateRoot: join(fx.bindingDir, "telegram") }, /web2_telegram_state_root_collision/);
    refused({ stateRoot: join(fx.root, "telegram") }, /web2_telegram_state_root_unwritable/);
    refused({}, /web2_telegram_state_root_unwritable/, candidate.successorContainers);
    refused({}, /web2_telegram_state_root_unwritable/,
      candidate.successorContainers.map(c => ({ ...c, extraMounts: [{ ...mount, readOnly: true }] })));

    const prepare = async (config: unknown) => {
      await writePrivateFile(fx.configFile, JSON.stringify(config));
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    const approve = async (parameters: object) => {
      const body = { ...fx.approvalBody, targetDigest: added.targetDigest, parametersDigest: canonicalDigest(parameters) };
      const signed = signRecord(body, fx.approvalAuthority.trust, fx.approvalAuthority.privateKey);
      await writePrivateFile(fx.approvalRecordFile, JSON.stringify(signed));
    };
    await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(fx.signingAdmissions.map(a =>
      a.purpose === "host-admission" || a.purpose === "install-plan" ? { ...a, targetDigest: added.targetDigest } : a)));
    const ordinary = { ...fx.config, candidate: { ...candidate, successorContainers: mounted } };
    const asking = { ...ordinary, candidate: { ...ordinary.candidate, telegram, expectedTelegram } };

    // An approval for the ordinary upgrade, or for the bot alone, does not allow the addition.
    await approve(fx.approvalParameters);
    await assert.rejects(prepare(asking), /web2_prepare_approval_parameters_mismatch/);
    await approve({ ...fx.approvalParameters, expectedTelegram });
    await assert.rejects(prepare(asking), /web2_prepare_approval_parameters_mismatch/);
    await approve({ ...fx.approvalParameters, telegram, expectedTelegram });
    await assert.rejects(prepare({ ...asking, candidate: { ...asking.candidate, expectedTelegram: undefined } }),
      /web2_upgrade_telegram_custody/);
    await assert.rejects(prepare({ ...asking, approval: { ...asking.approval, expectedTrustPublicKeySha256: undefined } }),
      /web2_prepare_telegram_approval_pin_required/);
    const outcome = await prepare(asking);
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(outcome.outputPaths.signingRequestFile);
    assert.deepEqual(request.successorPolicyBody, added.successorPolicyBody);
    const review = await readPrivateJSON<Web2UpgradeReviewDiff>(outcome.outputPaths.reviewDiffFile);
    assert.deepEqual(review.addedTelegram, enabled);
    const operation = await readPrivateJSON<Web2UpgradeOperationConfiguration>(outcome.outputPaths.operationConfigFile);
    assert.deepEqual(operation.expectedTelegram, expectedTelegram);

    // The same upgrade without the request keeps the installed policy as it was.
    await approve(fx.approvalParameters);
    const kept = await prepare({ ...ordinary, outputs: { outputDirectory: join(fx.root, "ordinary") } });
    const keptRequest = await readPrivateJSON<Web2UpgradeSigningRequest>(kept.outputPaths.signingRequestFile);
    assert.deepEqual(keptRequest.successorPolicyBody, plain.successorPolicyBody);
    assert(!Object.hasOwn(await readPrivateJSON<Web2UpgradeReviewDiff>(kept.outputPaths.reviewDiffFile), "addedTelegram"));

    // Preparation changes no installed state. The runner makes the folder once.
    await assert.rejects(lstat(stateRoot), { code: "ENOENT" });
    await ensureAddedTelegramStateRoot(fx.priorPolicyBody, plain.successorPolicyBody);
    await ensureAddedTelegramStateRoot(withBot.priorPolicy, added.successorPolicyBody);
    await assert.rejects(lstat(stateRoot), { code: "ENOENT" });
    await ensureAddedTelegramStateRoot(fx.priorPolicyBody, added.successorPolicyBody);
    assert.equal((await lstat(stateRoot)).mode & 0o777, 0o700);
    await writePrivateFile(join(stateRoot, "kept"), "1");
    await ensureAddedTelegramStateRoot(fx.priorPolicyBody, added.successorPolicyBody);
    assert.equal(await readFile(join(stateRoot, "kept"), "utf8"), "1");
  });

  it("binds first Live selection and the 300 to 60 second transition through issuer review and signing", async t => {
    const prior = {
      version: 1, scope: DURABLE_SCOPE, name: "maintenance",
      intervalSeconds: 300, retryDelaySeconds: 30, leaseMs: 120_000,
    };
    const fx = await createSyntheticFixture({ priorMaintenance: prior, appendMigration: "live" });
    t.after(() => fx.cleanup());
    const { candidate, approval } = fx.config;
    const { priorPolicyBody, approvalAuthority, hostIssuer } = fx;
    assert.equal(priorPolicyBody.live, undefined);
    assert.equal(priorPolicyBody.liveClient, undefined);
    assert.equal(fx.priorMigrationPlan.migrations.at(-1)?.name, "0028_study_grader_v5.sql");
    assert.deepEqual(fx.candidateMigrationPlan.migrations.slice(0, -1), fx.priorMigrationPlan.migrations);

    const live: Extract<Web2LivePolicySelection, { enabled: true }> = {
      schema: "pirate.web2-live-policy/1", enabled: true,
      hostWallet: "0x" + "12".repeat(20),
      swarmNodeUrl: "https://node.example.test:8443/api",
      swarmGatewayUrl: "https://gateway.example.test:8444/content",
      postageBatchId: "22".repeat(32),
      feedKeyFile: join(fx.root, "feed.key"),
      nodeAuthTokenFile: join(fx.root, "node.token"),
    };
    const cfg = {
      ...fx.config, candidate: { ...candidate, live, maintenanceIntervalSeconds: 60 as const },
    };
    const inputs = {
      sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
      installedReleaseRoot: candidate.installedReleaseRoot, imageId: candidate.imageId,
      builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: priorPolicyBody,
      originalPlan: fx.originalPlanBody, successorContainers: candidate.successorContainers,
      issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
      maintenanceIntervalSeconds: cfg.candidate.maintenanceIntervalSeconds,
    };
    const clockOnly = deriveWeb2SuccessorInputs(inputs);
    const selected = { ...inputs, live };
    const { targetDigest, successorPolicyBody: policy, successorBootstrapBody } = deriveWeb2SuccessorInputs(selected);
    const { validateWeb2PolicyFeatures } = await import("../deploy/linux/web2-runtime-binding.ts");
    // The authenticated plan must actually apply the SQL file in the inventory.
    const incomplete = JSON.stringify({ ...fx.candidateMigrationPlan, migrations: fx.priorMigrationPlan.migrations });
    const root = join(fx.root, "incomplete");
    await writePrivateFile(join(root, "migration-plan.json"), incomplete);
    await assert.rejects(validateWeb2PolicyFeatures(policy, {
      ...successorBootstrapBody, root,
      files: { ...successorBootstrapBody.files, "migration-plan.json": sha256(Buffer.from(incomplete)) },
    }), /web2_live_migration/);
    const { maintenanceTransition, ...withoutClock } = policy.target;
    assert.ok(maintenanceTransition);
    assert.deepEqual(maintenanceTransition, clockOnly.successorPolicyBody.target.maintenanceTransition);
    assert.deepEqual(maintenanceTransition.prior, prior);
    assert.deepEqual(maintenanceTransition.successor, { ...prior, intervalSeconds: 60 });
    assert.deepEqual(policy.live, live);
    assert.equal(policy.liveClient, undefined);
    assert.deepEqual(policy.graph.applicationBindings, priorPolicyBody.graph.applicationBindings);
    assert.deepEqual(policy.graph.secretBindings, priorPolicyBody.graph.secretBindings);
    assert.deepEqual(priorPolicyBody.graph.allowedOrigins, [ORIGIN]);
    // Only the selected policy and node origin change outside the target.
    assert.deepEqual(policy, {
      ...clockOnly.successorPolicyBody, live, target: policy.target,
      graph: {
        ...clockOnly.successorPolicyBody.graph,
        allowedOrigins: [ORIGIN, "https://node.example.test:8443"],
      },
    });
    assert.deepEqual(policy.ingress, priorPolicyBody.ingress);
    assert.equal(policy.origin, ORIGIN);
    assert.equal(policy.target.livePolicyDigest, canonicalDigest(live));
    const digestFor = (target: InstalledTarget) =>
      web2TargetDigest(target, priorPolicyBody.ingress, priorPolicyBody.nativeRuntimeDirectory);
    assert.equal(targetDigest, digestFor(policy.target));
    assert.equal(targetDigest, canonicalDigest({
      target: policy.target, ingress: policy.ingress, nativeRuntimeDirectory: policy.nativeRuntimeDirectory,
    }));
    assert.notEqual(targetDigest, clockOnly.targetDigest);
    const changed = { ...live, postageBatchId: "33".repeat(32) };
    const alternate = { ...selected, live: changed };
    const other = deriveWeb2SuccessorInputs(alternate);
    assert.notEqual(other.targetDigest, targetDigest);
    assert.equal(other.successorPolicyBody.target.livePolicyDigest, canonicalDigest(changed));
    const following = {
      ...inputs, priorPolicy: policy, installedReleaseRoot: join(fx.root, "releases", "next"),
      successorContainers: inputs.successorContainers.map(c => ({ ...c, name: "pirate-web2-gen-3" })),
      maintenanceIntervalSeconds: undefined,
    };
    const next = deriveWeb2SuccessorInputs(following).successorPolicyBody;
    assert.deepEqual(next.live, live);
    assert.equal(next.target.livePolicyDigest, policy.target.livePolicyDigest);
    assert.deepEqual(next.graph.allowedOrigins, policy.graph.allowedOrigins);
    assert.equal(next.target.maintenanceTransition, undefined);
    assert.throws(() => deriveWeb2SuccessorInputs({ ...following, live: changed }), /web2_live_selection/);
    assert.throws(() => deriveWeb2SuccessorInputs({
      ...following, priorPolicy: { ...policy, live: changed },
    }), /web2_live_selection/);
    const alreadyAllowed = deriveWeb2SuccessorInputs({
      ...following, live, priorPolicy: {
        ...clockOnly.successorPolicyBody,
        graph: { ...clockOnly.successorPolicyBody.graph, allowedOrigins: [...policy.graph.allowedOrigins] },
      },
    }).successorPolicyBody;
    assert.deepEqual(alreadyAllowed.graph.allowedOrigins, policy.graph.allowedOrigins);
    assert.equal(alreadyAllowed.target.livePolicyDigest, policy.target.livePolicyDigest);

    const prepare = async (config: unknown = cfg) => {
      await writePrivateFile(fx.configFile, JSON.stringify(config));
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    const parameters = { ...fx.approvalParameters, maintenanceTransition };
    const approved = {
      ...fx.approvalBody, targetDigest, parametersDigest: canonicalDigest({ ...parameters, live }),
      scope: { ...fx.approvalBody.scope, allowedMigrationProfileIds: [LIVE_AFTER_STUDY_PROFILE_ID] },
    };
    const approve = async (body: Web2ApprovedReleaseRecord) => {
      const record = signRecord(body, approvalAuthority.trust, approvalAuthority.privateKey);
      await writePrivateFile(fx.approvalRecordFile, JSON.stringify(record));
    };
    const admit = async (digest: string) => {
      const admissions = fx.signingAdmissions.map(a =>
        a.purpose === "host-admission" || a.purpose === "install-plan" ? { ...a, targetDigest: digest } : a);
      await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(admissions));
      return admissions;
    };

    // Even a separately signed selection cannot opt in to a faster clock by omission.
    const noClockDigest = digestFor(withoutClock);
    await admit(noClockDigest);
    await approve({
      ...approved, targetDigest: noClockDigest, parametersDigest: canonicalDigest({ ...fx.approvalParameters, live }),
    });
    await assert.rejects(prepare({ ...cfg, candidate: { ...candidate, live } }));

    const admissions = await admit(targetDigest);
    // Hold the other approval fields and the signing admissions fixed.
    const { nodeAuthTokenFile: _tokenPath, ...partial } = live;
    for (const stale of [
      parameters, { ...parameters, live: changed }, { ...parameters, live: partial },
      { ...parameters, live: canonicalDigest(live) }, { ...fx.approvalParameters, live },
    ]) {
      await approve({ ...approved, parametersDigest: canonicalDigest(stale) });
      await assert.rejects(prepare(), /web2_prepare_approval_parameters_mismatch/);
    }
    await approve({ ...approved, targetDigest: clockOnly.targetDigest });
    await assert.rejects(prepare(), /web2_prepare_approval_target_digest_mismatch/);
    await approve(approved);
    for (const expectedTrustPublicKeySha256 of [undefined, "00".repeat(32)]) {
      await assert.rejects(prepare({ ...cfg, approval: { ...approval, expectedTrustPublicKeySha256 } }));
    }
    for (const invalid of [
      { ...cfg.candidate, maintenanceIntervalSeconds: 300 },
      { ...cfg.candidate, live: { schema: live.schema, enabled: false } },
      { ...cfg.candidate, live: { ...live, hostWallet: undefined } },
      { ...cfg.candidate, extraAllowedOrigins: [new URL(live.swarmGatewayUrl).origin] },
    ]) {
      await assert.rejects(prepare({ ...cfg, candidate: invalid }));
    }

    const first = await prepare();
    assert.equal(first.allSignaturesSupplied, false);
    const diff = await readPrivateJSON<Web2UpgradeReviewDiff>(first.outputPaths.reviewDiffFile);
    assert.equal(diff.planDigest, first.planDigest);
    assert.deepEqual(diff.maintenanceTransition, maintenanceTransition);
    assert.equal(diff.livePolicyDigest, canonicalDigest(live));
    assert.equal(diff.migrationTransition.mode, "append_only");
    assert.equal(diff.migrationTransition.profileId, LIVE_AFTER_STUDY_PROFILE_ID);
    assert.equal(diff.migrationTransition.priorCount, 23);
    assert.equal(diff.migrationTransition.successorCount, 24);
    assert.deepEqual(diff.migrationTransition.appendedMigrations.map(m => m.name), [LIVE_AFTER_STUDY_MIGRATION_NAME]);
    assert.equal(diff.migrationTransition.schemaEquivalenceVerified, true);
    const requestBytes = await readFile(first.outputPaths.signingRequestFile);
    const req = await readPrivateJSON<Web2UpgradeSigningRequest>(first.outputPaths.signingRequestFile);
    assert.equal(req.planDigest, first.planDigest);
    assert.deepEqual(req.successorPolicyBody, policy);
    assert.equal(req.targetDigest, targetDigest);
    assert.equal(req.unsignedControllerCommitment.targetDigest, targetDigest);
    assert.deepEqual(req.expectedSigningAdmissions, admissions);

    // Reproduce the exact unsigned request from the installed inputs before signing.
    const issuerDir = join(fx.root, "issuer");
    await mkdir(issuerDir, { mode: 0o700 });
    const reviewed = await reviewWeb2Successor({
      issuerDir, prepareFile: fx.configFile, planDigest: first.planDigest,
      requestSha256: sha256(requestBytes), approvalKeySha256: canonicalPublicKeyIdentity(approvalAuthority.trust),
    }, hostIssuer.trust, async (path, roots) => {
      for (const root of roots) {
        assert(!path.startsWith(root + "/") && !root.startsWith(path + "/") && path !== root);
      }
    });
    assert.deepEqual(reviewed.policy, req.successorPolicyBody);
    assert.deepEqual(reviewed.bootstrap, req.successorBootstrapBody);
    await reviewed.current();
    await writePrivateFile(first.outputPaths.signingRequestFile, JSON.stringify({
      ...req, successorPolicyBody: { ...policy, live: changed },
    }));
    await assert.rejects(reviewed.current());
    await writePrivateFile(first.outputPaths.signingRequestFile, requestBytes);
    await reviewed.current();

    const { trust, privateKey } = hostIssuer;
    const { bootstrapFile, bindingPolicyFile } = reviewed;
    const controllerApprovalFile = join(fx.root, "controller-approval.json");
    const typed = req.controllerCommitmentTypedData;
    const controllerApproval = {
      schema: "pirate.web2-installation-plan-commitment/1", ...req.unsignedControllerCommitment,
      controllerSignature: await CONTROLLER_ACCOUNT.signTypedData({
        ...typed, message: { ...typed.message, generation: BigInt(typed.message.generation) },
      }),
    };
    const signedBootstrap = signRecord(reviewed.bootstrap, trust, privateKey);
    const signedPolicy = signRecord(reviewed.policy, trust, privateKey);
    await writePrivateFile(controllerApprovalFile, JSON.stringify(controllerApproval));
    await writePrivateFile(bootstrapFile, JSON.stringify(signedBootstrap));
    const signed = {
      ...cfg, outputs: { outputDirectory: join(fx.root, "signed-outputs") },
      signedInputs: {
        successorBootstrapFile: bootstrapFile, successorPolicyFile: bindingPolicyFile, controllerApprovalFile,
      },
    };
    const origins = policy.graph.allowedOrigins;
    for (const altered of [
      { ...policy, live: changed },
      ...[[ORIGIN], origins.slice(1), [...origins, new URL(live.swarmGatewayUrl).origin]].map(
        allowedOrigins => ({ ...policy, graph: { ...policy.graph, allowedOrigins } }),
      ),
    ]) {
      await writePrivateFile(bindingPolicyFile, JSON.stringify(signRecord(altered, trust, privateKey)));
      await assert.rejects(prepare(signed), /web2_prepare_signed_policy_mismatch/);
    }
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signedPolicy));
    await assert.rejects(prepare({ ...signed, candidate: { ...candidate, maintenanceIntervalSeconds: 60 } }));
    await assert.rejects(prepare({ ...signed, candidate: { ...candidate, live } }));
    await assert.rejects(prepare({ ...signed, candidate: { ...cfg.candidate, live: changed } }),
      /web2_prepare_approval_target_digest_mismatch/);
    await assert.rejects(prepare({ ...signed, approval: { ...approval, expectedTrustPublicKeySha256: undefined } }));

    // A newly approved batch needs its own plan and controller signature.
    const firstApproval = await readFile(fx.approvalRecordFile);
    const changedCandidate = { ...cfg.candidate, live: changed };
    await approve({
      ...approved, targetDigest: other.targetDigest, parametersDigest: canonicalDigest({ ...parameters, live: changed }),
    });
    await admit(other.targetDigest);
    const changedFirst = await prepare({
      ...cfg, candidate: changedCandidate, outputs: { outputDirectory: join(fx.root, "changed-outputs") },
    });
    assert.notEqual(changedFirst.planDigest, first.planDigest);
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signRecord(other.successorPolicyBody, trust, privateKey)));
    await assert.rejects(prepare({ ...signed, candidate: changedCandidate }), /web2_prepare_controller_approval_mismatch/);

    await writePrivateFile(fx.approvalRecordFile, firstApproval);
    await admit(targetDigest);
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signedPolicy));
    const second = await prepare(signed);
    assert.equal(second.allSignaturesSupplied, true);
    assert.equal(second.planDigest, first.planDigest);
    assert.deepEqual(await readFile(second.outputPaths.signingRequestFile), requestBytes);
    const op = await readPrivateJSON<Web2UpgradeOperationConfiguration>(second.outputPaths.operationConfigFile);
    assert.deepEqual(op.successorBootstrap, signedBootstrap);
    assert.deepEqual(op.successorPolicy, signedPolicy);
    assert.deepEqual(op.controllerApproval, controllerApproval);
    assert.deepEqual(op.trust, trust);
    assert.deepEqual(op.priorPolicy.body, priorPolicyBody);
  });

  it("Bee successor refuses silent carry-forward and unselected restaging before signing", async t => {
    const fx = await createSyntheticFixture({ bee: {} });
    t.after(() => fx.cleanup());
    const prepare = () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    await assert.rejects(prepare, /web2_prepare_bee_restage_required/);
    const ordinary = await createSyntheticFixture();
    t.after(() => ordinary.cleanup());
    const signed = signRecord({ ...ordinary.approvalBody, beeShipmentSha256: "a".repeat(64) },
      ordinary.approvalAuthority.trust, ordinary.approvalAuthority.privateKey);
    await writePrivateFile(ordinary.approvalRecordFile, JSON.stringify(signed));
    await assert.rejects(prepareWeb2UpgradeCandidate(ordinary.configFile, { now: () => BASE_TIME }),
      /web2_prepare_bee_restage_unexpected/);
  });

  it("Bee successor revalidates an approved replacement against changed bootstrap and paired bytes",
    { skip: !process.env.PIRATE_TEST_BEE_BINARY }, async t => {
    const source = process.env.PIRATE_TEST_BEE_BINARY!;
    const fx = await createSyntheticFixture({ bee: { source }, gzipArchive: false });
    t.after(() => fx.cleanup());
    const prior = fx.priorPolicyBody;
    const { files, sourceHashes, sourceDigest, artifactDigest } = fx.candidateSummary;
    const { execution } = await readPrivateJSON<Pick<Web2BootstrapRelease, "execution">>(
      fx.primaryBuild.builtArtifactsFile);
    const boot: Web2BootstrapRelease = {
      schema: "pirate.linux-web2-bootstrap-release/1", root: fx.candidateReleaseRoot,
      sourceRoot: join(fx.candidateReleaseRoot, "source"), sourceHead: GEN2_SOURCE_HEAD,
      sourceTree: CANDIDATE_TREE, imageId: CANDIDATE_IMAGE_ID, execution,
      files, sourceHashes, sourceDigest, artifactDigest,
    };
    const prepare = async (pin: string) => {
      const approval = signRecord({ ...fx.approvalBody, beeShipmentSha256: pin },
        fx.approvalAuthority.trust, fx.approvalAuthority.privateKey);
      await writePrivateFile(fx.approvalRecordFile, JSON.stringify(approval));
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    await assert.rejects(prepare(prior.liveClient!.shipmentSha256!), /web2_prepare_bee_restage_required/);
    await assert.rejects(prepare("a".repeat(64)), /web2_bee_shipment_unverified/);
    const wrong = await stageUpgradeBee(boot, source, Buffer.from("unrelated archive"));
    await assert.rejects(prepare(wrong), /web2_bee_shipment_unverified/);
    const pin = await stageUpgradeBee(boot, source, await readFile(fx.primaryBuild.archiveFile));
    const result = await prepare(pin);
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(result.outputPaths.signingRequestFile);
    const next = request.successorPolicyBody;
    assert.deepEqual(request.successorBootstrapBody, boot);
    assert.deepEqual(next.liveClient, { ...prior.liveClient, shipmentSha256: pin });
    assert.equal(next.live, undefined);
    assert.equal(result.allSignaturesSupplied, false);
    const { verifyBeeSuccessor } = await import("../deploy/linux/web2-bee-shipment.ts");
    for (const change of [{ owner: "0x" + "3".repeat(40) }, { binarySha256: "b".repeat(64) },
      { identityManifestSha256: "c".repeat(64) }]) {
      await assert.rejects(verifyBeeSuccessor(prior, { ...next, liveClient: { ...next.liveClient!, ...change } }, boot));
    }
    const descriptor = structuredClone(next);
    delete descriptor.liveClient!.shipmentSha256;
    await assert.rejects(verifyBeeSuccessor(prior, descriptor, boot));
    await assert.rejects(verifyBeeSuccessor(prior, { ...next, generation: prior.generation }, boot));
    await assert.rejects(verifyBeeSuccessor(prior, next, { ...boot, imageId: PRIOR_IMAGE_ID }));
    const payload = join(dirname(boot.root), "bee-shipment-" + pin, "bee-2.8.5-linux-amd64");
    await chmod(payload, 0o500);
    await assert.rejects(verifyBeeSuccessor(prior, next, boot), /web2_bee_shipment_unverified/);
    t.diagnostic(JSON.stringify({ beeSuccessor: pin, planDigest: result.planDigest }));
  });

  it("prepares an upgrade of a site whose Handshake leaf is missing, and says that the redirect is off", async (t) => {
    const outside = await mkdtemp(join(tmpdir(), "redirect-leaf-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const hnsRedirect = await sharedLeaf(outside);
    const fx = await createSyntheticFixture({ hnsRedirect });
    t.after(() => fx.cleanup());
    await rm(hnsRedirect.tlsCertFile);
    const report = t.mock.method(process.stderr, "write", () => true);
    const outcome = await prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME })
      .finally(() => report.mock.restore());
    const lines = report.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes("hns_redirect_disabled"));
    assert.deepEqual(lines.map(line => JSON.parse(line)), [{ level: "error",
      event: "hns_redirect_disabled", hnsHostname: hnsRedirect.hnsHostname, reason: "ENOENT", action: "continue_without_redirect" }]);
    assert.match(outcome.planDigest, /^[a-f0-9]{64}$/);
  });

  it("prepares an unsigned candidate via API and CLI, differentiates legacy activation lineage from successor admissions, and refuses unapproved execution", async (t) => {
    const fx = await createSyntheticFixture({
      priorGeneration: 2,
      originalGeneration: 1,
    });
    t.after(() => fx.cleanup());

    const outcome = await prepareWeb2UpgradeCandidate(fx.configFile, {
      now: () => BASE_TIME,
    });
    assert.equal(outcome.allSignaturesSupplied, false);
    assert.deepEqual(
      outcome.missingSignatures.sort(),
      ["controllerApproval", "successorBootstrap", "successorPolicy"],
    );
    assert.match(outcome.planDigest, /^[a-f0-9]{64}$/);
    // Re-running into the same existing output directory must refuse (no-clobber).
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_output_directory_exists/,
    );
    assert.equal(outcome.reproducibleBuild.rawInventorySha256Identical, false);
    assert.equal(
      outcome.reproducibleBuild.normalizedBuildInputsIdentical,
      true,
    );
    assert.equal(outcome.reproducibleBuild.archiveContentsIdentical, true);
    assert.equal(outcome.reproducibleBuild.archiveModesIdentical, true);

    const diff = await readPrivateJSON<Web2UpgradeReviewDiff>(
      outcome.outputPaths.reviewDiffFile,
    );
    assert.equal(diff.schema, "pirate.linux-web2-upgrade-review-diff/1");
    assert.equal(diff.planDigest, outcome.planDigest);
    assert.equal(diff.generation.prior, 2);
    assert.equal(diff.generation.target, 3);
    assert.equal(diff.generation.originalPlan, 1);
    assert.equal(diff.migrationTransition.mode, "same_schema");
    assert.equal(diff.signingAdmissions.verified, true);
    assert.equal(diff.signingAdmissions.successorGeneration, 3);
    assert.equal(diff.signingAdmissions.legacyActivationGeneration, 1);

    const signingRequest = await readPrivateJSON<Web2UpgradeSigningRequest>(
      outcome.outputPaths.signingRequestFile,
    );
    assert.equal(
      signingRequest.schema,
      "pirate.linux-web2-upgrade-signing-request/1",
    );
    assert.equal(signingRequest.planDigest, outcome.planDigest);
    assert.equal(
      signingRequest.requiredSigners.controller.address.toLowerCase(),
      CONTROLLER_ACCOUNT.address.toLowerCase(),
    );
    assert.equal(
      signingRequest.controllerCommitmentTypedData.primaryType,
      "InstallationPlan",
    );
    assert.equal(
      signingRequest.controllerCommitmentTypedData.message.generation,
      "3",
    );
    const expectedByPurpose = new Map(
      signingRequest.expectedSigningAdmissions.map((a) => [a.purpose, a]),
    );
    assert.equal(expectedByPurpose.get("full-release")?.generation, 3);
    assert.equal(expectedByPurpose.get("application-release")?.generation, 3);
    assert.equal(expectedByPurpose.get("host-admission")?.generation, 3);
    const install = expectedByPurpose.get("install-plan");
    assert(install?.purpose === "install-plan");
    assert.equal(install.generation, 3);
    assert.equal(
      install.registeredPlan?.currentAdmissionFile,
      join(fx.bindingDir, "web2-upgrade-admission.json"),
    );
    assert.equal(expectedByPurpose.get("publishing-activation")?.generation, 1);
    assert.equal(
      expectedByPurpose.get("private-practice-activation")?.generation,
      1,
    );

    const unsignedOp =
      await readPrivateJSON<Web2UpgradeOperationConfiguration>(
        outcome.outputPaths.operationConfigFile,
      );
    assert.equal(
      unsignedOp.schema,
      "pirate.linux-web2-upgrade-operation/1",
    );
    assert.equal(unsignedOp.successorBootstrap, undefined);
    assert.equal(unsignedOp.successorPolicy, undefined);
    assert.equal(unsignedOp.controllerApproval, undefined);
    // Unsigned operation config is still a valid Web2UpgradeOperationConfiguration for read-only status.
    const unsignedStatus = await runWeb2UpgradeOperation(
      outcome.outputPaths.operationConfigFile,
      "status",
    );
    assert.equal(
      "installationId" in unsignedStatus && unsignedStatus.installationId,
      INSTALLATION_ID,
    );

    // Run real CLI entrypoint into a second output directory (using real Date.now()) and check zero secrets on stdout.
    const cliOutDir = join(fx.root, "cli-outputs");
    const cliConfigFile = join(fx.root, "prepare-cli-config.json");
    await writePrivateFile(
      cliConfigFile,
      JSON.stringify({
        ...fx.config,
        outputs: { outputDirectory: cliOutDir },
      }) + "\n",
    );
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [PREPARE_CLI_SCRIPT, "--config", cliConfigFile],
      { env: { ...process.env } },
    );
    for (const line of stderr.split("\n").filter(Boolean)) {
      const ev = JSON.parse(line) as { event?: string };
      assert.equal(ev.event, "installed-artifact-verification");
    }
    assert(!/privateKey|sessionCookie|sessionSecret/i.test(stderr));
    assert(!/privateKey|sessionCookie|sessionSecret/i.test(stdout));
    const cliResult = JSON.parse(stdout) as Record<string, unknown>;
    assert.equal(cliResult.planDigest, outcome.planDigest);
    assert.equal(cliResult.allSignaturesSupplied, false);
    assert.equal("outputPaths" in cliResult, false);
  });

  it("emits an exact Web2UpgradeOperationConfiguration once externally signed (both 65-byte EOA and >65-byte ERC-1271 signatures) and passes web2-upgrade-cli status", async (t) => {
    const expectedTelegram = { botId: "12345678", generation: 2 };
    const fx = await createSyntheticFixture({ expectedTelegram, priorPolicyOverrides: {
      telegram: { schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed", stateRoot: "/var/lib/pirate/telegram" },
    } });
    t.after(() => fx.cleanup());
    for (const changed of [undefined, { ...expectedTelegram, generation: 3 }, { ...expectedTelegram, botId: "98765432" }]) {
      const invalid = join(fx.root, "telegram-changed.json");
      await writePrivateFile(invalid, JSON.stringify({ ...fx.config, candidate: { ...fx.config.candidate, expectedTelegram: changed } }));
      await assert.rejects(() => prepareWeb2UpgradeCandidate(invalid, { now: () => BASE_TIME }),
        changed ? /web2_prepare_approval_parameters_mismatch/ : /web2_upgrade_telegram_custody/);
    }

    const unsignedOutcome = await prepareWeb2UpgradeCandidate(fx.configFile, {
      now: () => BASE_TIME,
    });
    const req = await readPrivateJSON<Web2UpgradeSigningRequest>(
      unsignedOutcome.outputPaths.signingRequestFile,
    );

    const signedBootstrap = signRecord(
      req.successorBootstrapBody,
      fx.hostIssuer.trust,
      fx.hostIssuer.privateKey,
    );
    const signedPolicy = signRecord(
      req.successorPolicyBody,
      fx.hostIssuer.trust,
      fx.hostIssuer.privateKey,
    );
    const eoaSignature = await CONTROLLER_ACCOUNT.signTypedData({
      domain: req.controllerCommitmentTypedData.domain,
      types: req.controllerCommitmentTypedData.types,
      primaryType: req.controllerCommitmentTypedData.primaryType,
      message: {
        ...req.controllerCommitmentTypedData.message,
        generation: BigInt(req.controllerCommitmentTypedData.message.generation),
      },
    });
    const controllerApproval = {
      schema: "pirate.web2-installation-plan-commitment/1" as const,
      ...req.unsignedControllerCommitment,
      controllerSignature: eoaSignature,
    };

    const signedBootstrapFile = join(fx.root, "signed-bootstrap.json");
    const signedPolicyFile = join(fx.root, "signed-policy.json");
    const controllerApprovalFile = join(fx.root, "controller-approval.json");
    await writePrivateFile(signedBootstrapFile, JSON.stringify(signedBootstrap) + "\n");
    await writePrivateFile(signedPolicyFile, JSON.stringify(signedPolicy) + "\n");
    await writePrivateFile(
      controllerApprovalFile,
      JSON.stringify(controllerApproval) + "\n",
    );

    const signedOutDir = join(fx.root, "signed-outputs");
    const signedCfgFile = join(fx.root, "prepare-signed-config.json");
    await writePrivateFile(
      signedCfgFile,
      JSON.stringify({
        ...fx.config,
        signedInputs: {
          successorBootstrapFile: signedBootstrapFile,
          successorPolicyFile: signedPolicyFile,
          controllerApprovalFile,
        },
        outputs: { outputDirectory: signedOutDir },
      }) + "\n",
    );

    const signedOutcome = await prepareWeb2UpgradeCandidate(signedCfgFile, {
      now: () => BASE_TIME,
    });
    assert.equal(signedOutcome.allSignaturesSupplied, true);
    assert.deepEqual(signedOutcome.missingSignatures, []);
    assert.equal(signedOutcome.planDigest, unsignedOutcome.planDigest);

    const opConfig = await readPrivateJSON<Web2UpgradeOperationConfiguration>(
      signedOutcome.outputPaths.operationConfigFile,
    );
    assert.equal(opConfig.schema, "pirate.linux-web2-upgrade-operation/1");
    assert.deepEqual(opConfig.expectedTelegram, expectedTelegram);
    const approvedFile = signedOutcome.outputPaths.operationConfigFile;
    const expectedOperationSha256 = createHash("sha256").update(await readFile(approvedFile)).digest("hex");
    await assert.rejects(runWeb2UpgradeOperation(approvedFile, "upgrade"), /web2_upgrade_operation_pin_required/);
    const substituted = join(fx.root, "substituted.json");
    await writePrivateFile(substituted, JSON.stringify({
      ...opConfig, expectedTelegram: { disconnected: true, generation: 0 },
    }));
    await assert.rejects(runWeb2UpgradeOperation(substituted, "upgrade", undefined, undefined, expectedOperationSha256),
      /web2_upgrade_operation_pin_mismatch/);
    assert.equal(opConfig.installationId, INSTALLATION_ID);
    assert.equal(opConfig.serviceConfigurationFile, fx.config.serviceConfigurationFile);

    // Must fit the real web2-upgrade-cli.ts schema and succeed on read-only status!
    const status = await runWeb2UpgradeOperation(
      signedOutcome.outputPaths.operationConfigFile,
      "status",
    );
    assert.equal("installationId" in status && status.installationId, INSTALLATION_ID);

    const args = [join(process.cwd(), "deploy/linux/web2-upgrade-cli.ts"), "--config", approvedFile,
      "--action", "status", "--operation-sha256", expectedOperationSha256];
    const pinned = await execFileAsync(process.execPath, args);
    assert.equal(JSON.parse(pinned.stdout).installationId, INSTALLATION_ID);
    await assert.rejects(execFileAsync(process.execPath, [...args, "--operation-sha256", expectedOperationSha256]),
      /web2_upgrade_cli_args_invalid/);
    const changedBytes = join(fx.root, "added-newline.json");
    await writePrivateFile(changedBytes, (await readFile(approvedFile, "utf8")) + "\n");
    await assert.rejects(runWeb2UpgradeOperation(changedBytes, "status", undefined, undefined, expectedOperationSha256),
      /web2_upgrade_operation_pin_mismatch/);
    // Variable-length (>65-byte) ERC-1271 controller signature must also be accepted offline without network.
    const erc1271Sig = ("0x" + "ab".repeat(96)) as Hex;
    const erc1271ApprovalFile = join(fx.root, "controller-approval-erc1271.json");
    await writePrivateFile(
      erc1271ApprovalFile,
      JSON.stringify({
        ...controllerApproval,
        controllerSignature: erc1271Sig,
      }) + "\n",
    );
    const erc1271OutDir = join(fx.root, "signed-erc1271-outputs");
    const erc1271CfgFile = join(fx.root, "prepare-erc1271-config.json");
    await writePrivateFile(
      erc1271CfgFile,
      JSON.stringify({
        ...fx.config,
        signedInputs: {
          successorBootstrapFile: signedBootstrapFile,
          successorPolicyFile: signedPolicyFile,
          controllerApprovalFile: erc1271ApprovalFile,
        },
        outputs: { outputDirectory: erc1271OutDir },
      }) + "\n",
    );
    const erc1271Outcome = await prepareWeb2UpgradeCandidate(erc1271CfgFile, {
      now: () => BASE_TIME,
    });
    assert.equal(erc1271Outcome.allSignaturesSupplied, true);
    assert.equal(
      erc1271Outcome.controllerSignatureVerification,
      "deferred_to_runner_chain_authority",
    );
  });

  it("validates bounded append-only migration transitions with SQLite schema equivalence and rejects unapproved appends", async (t) => {
    const fx = await createSyntheticFixture({
      appendMigration: true,
      allowAppendOnlyInApproval: true,
    });
    t.after(() => fx.cleanup());

    const outcome = await prepareWeb2UpgradeCandidate(fx.configFile, {
      now: () => BASE_TIME,
    });
    const diff = await readPrivateJSON<Web2UpgradeReviewDiff>(
      outcome.outputPaths.reviewDiffFile,
    );
    assert.equal(diff.migrationTransition.mode, "append_only");
    assert.equal(diff.migrationTransition.schemaEquivalenceVerified, true);
    assert(diff.migrationTransition.appendedMigrations.length > 0);

    // Reject if approval disallows append-only migrations.
    const disallowedApproval = signRecord(
      {
        ...fx.approvalBody,
        scope: {
          ...fx.approvalBody.scope,
          allowAppendOnlyMigrations: false,
        },
      },
      fx.approvalAuthority.trust,
      fx.approvalAuthority.privateKey,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(disallowedApproval) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_append_only_migration_not_approved/,
    );
  });

  it("rejects stale successor signing admission generation and wrong legacy activation lineage generation", async (t) => {
    const fx = await createSyntheticFixture({
      priorGeneration: 2,
      originalGeneration: 1,
    });
    t.after(() => fx.cleanup());

    // While signing the successor, the installed admission still belongs to the prior generation.
    const wrongFile = fx.signingAdmissions.map((a) =>
      a.purpose === "install-plan" ? {
        ...a, registeredPlan: {
          ...a.registeredPlan,
          currentAdmissionFile: join(fx.bindingDir, "web2-host-admission.json"),
        },
      } : a,
    );
    await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(wrongFile) + "\n");
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_signing_admission_mismatch/,
    );

    // Mutate full-release to stale generation 2 (priorGeneration) instead of 3 (nextGeneration).
    const staleAdmissions = fx.signingAdmissions.map((a) =>
      a.purpose === "full-release" ? { ...a, generation: 2 } : a,
    );
    await writePrivateFile(
      fx.signingAdmissionsFile,
      JSON.stringify(staleAdmissions) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_signing_admission_generation_mismatch/,
    );

    // Mutate publishing-activation to generation 2 (prior) or 3 (next) instead of originalPlan.generation (1).
    const wrongActivationAdmissions = fx.signingAdmissions.map((a) =>
      a.purpose === "publishing-activation" ? { ...a, generation: 3 } : a,
    );
    await writePrivateFile(
      fx.signingAdmissionsFile,
      JSON.stringify(wrongActivationAdmissions) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_activation_admission_lineage_mismatch/,
    );
  });

  it("rejects mismatched paired builds, identical self-comparison, archive mode/byte/symlink mutations, and lockfile tampering", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());

    // 1. Comparing primaryBuild to itself must fail.
    const selfCfgFile = join(fx.root, "self-compare.json");
    await writePrivateFile(
      selfCfgFile,
      JSON.stringify({
        ...fx.config,
        pairedBuild: fx.config.primaryBuild,
      }) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(selfCfgFile, { now: () => BASE_TIME }),
      /web2_prepare_paired_build_not_distinct/,
    );

    // 2. Mutating apps/web/package-lock.json in pairedBuild must fail.
    const origWebLock = await readFile(fx.pairedBuild.lockfiles.web);
    await writePrivateFile(
      fx.pairedBuild.lockfiles.web,
      Buffer.from('{"name":"pirate-web","tampered":true}\n'),
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_lockfile_mismatch/,
    );
    await writePrivateFile(fx.pairedBuild.lockfiles.web, origWebLock);

    // 3. Mutating a file mode inside pairedBuild archive (e.g. writable 0644 or wrong 0555) must fail.
    const origPairedArchive = await readFile(fx.pairedBuild.archiveFile);
    const mutatedModeEntries: SyntheticTarEntry[] = [...fx.candidateEntries.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([rel, item]) => ({
        path: `release/${rel}`,
        content: item.content,
        mode: rel === "source/backend.ts" ? 0o555 : item.mode,
      }));
    await writePrivateFile(
      fx.pairedBuild.archiveFile,
      buildDeterministicTar(mutatedModeEntries, true),
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_archive_modes_mismatch|web2_prepare_paired_build_mismatch|web2_prepare_archive_mode_unsafe/,
    );

    // 4. Symlink entry in archive must fail without extracting.
    const symlinkEntries: SyntheticTarEntry[] = [
      ...mutatedModeEntries.map((e) => ({
        ...e,
        mode: e.path === "release/source/backend.ts" ? 0o400 : e.mode,
      })),
      {
        path: "release/evil-link",
        content: Buffer.alloc(0),
        mode: 0o777,
        typeflag: "2",
        linkname: "/etc/passwd",
      },
    ];
    await writePrivateFile(
      fx.pairedBuild.archiveFile,
      buildDeterministicTar(symlinkEntries, true),
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_archive_entry_unsupported/,
    );

    // 4b. Unsafe directory entry path (typeflag 5) must fail before skip.
    const badDirEntries: SyntheticTarEntry[] = [
      {
        path: "release/../escape/",
        content: Buffer.alloc(0),
        mode: 0o555,
        typeflag: "5",
      },
      ...mutatedModeEntries.map((e) => ({
        ...e,
        mode: e.path === "release/source/backend.ts" ? 0o400 : e.mode,
      })),
    ];
    await writePrivateFile(
      fx.pairedBuild.archiveFile,
      buildDeterministicTar(badDirEntries, true),
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_archive_path_unsafe/,
    );
    await writePrivateFile(fx.pairedBuild.archiveFile, origPairedArchive);

    // 5. Tampering raw build-inputs.json breaks inventorySha256 binding.
    const origInputs = await readFile(fx.pairedBuild.buildInputsFile);
    await writePrivateFile(
      fx.pairedBuild.buildInputsFile,
      Buffer.concat([origInputs, Buffer.from(" ")]),
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_build_inputs_digest_mismatch/,
    );
    await writePrivateFile(fx.pairedBuild.buildInputsFile, origInputs);
  });

  it("accepts the ENS mirror key only in the shape the installed service accepts", async (t) => {
    const prepare = async (options: SyntheticFixtureOptions) => {
      const fx = await createSyntheticFixture(options);
      t.after(() => fx.cleanup());
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    const file = "/srv/pirate/ens-mirror-admission.json";
    assert.ok((await prepare({ ensMirrorAdmissionFile: file })).planDigest);
    for (const options of [
      { ensMirrorAdmissionFile: "relative.json" },
      { ensMirrorAdmissionFile: "/srv/\u0000.json" },
      { ensMirrorAdmissionFile: "/" + "a".repeat(1024) },
      { ensMirrorAdmissionFile: { file } },
      // Speech came first, so no release accepted the mirror without it.
      { ensMirrorAdmissionFile: file, includeSpeechInBackend: false },
    ]) {
      await assert.rejects(prepare(options), /web2_prepare_backend_configuration_mismatch/);
    }
  });

  it("rejects expired restart deadline, non-independent approval trust, unsupported predecessor, and missing serviceSpeech on 17-key legacy backend", async (t) => {
    const fx = await createSyntheticFixture({
      includeSpeechInBackend: false,
    });
    t.after(() => fx.cleanup());

    // 1. Missing serviceSpeech on 17-key legacy backend upgrading to required-speech successor.
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_service_speech_required/,
    );

    // Supplying valid non-reserved serviceSpeech (bound in approval parametersDigest) unblocks 17-key legacy upgrade.
    const serviceSpeech = { keyRef: "speech-key-new", keyGeneration: 1 };
    const speechApproval = signRecord(
      {
        ...fx.approvalBody,
        parametersDigest: canonicalDigest({
          issuedAt: fx.config.candidate.issuedAt,
          expiresAt: fx.candidateExpiresAt,
          restartDeadlineAt: fx.approvalBody.restartDeadlineAt,
          mirrors: null,
          privatePractice: null,
          extraStateRoots: null,
          serviceSpeech,
        }),
      },
      fx.approvalAuthority.trust,
      fx.approvalAuthority.privateKey,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(speechApproval) + "\n",
    );
    const speechCfgFile = join(fx.root, "with-speech-config.json");
    const speechConfig: Web2UpgradePrepareConfiguration = {
      ...fx.config,
      candidate: {
        ...fx.config.candidate,
        serviceSpeech,
      },
    };
    await writePrivateFile(speechCfgFile, JSON.stringify(speechConfig) + "\n");
    const okOutcome = await prepareWeb2UpgradeCandidate(speechCfgFile, {
      now: () => BASE_TIME,
    });
    assert.equal(okOutcome.allSignaturesSupplied, false);

    // Use a fresh output directory for subsequent rejection checks.
    const speechCfgFile2 = join(fx.root, "with-speech-config-2.json");
    await writePrivateFile(
      speechCfgFile2,
      JSON.stringify({
        ...speechConfig,
        outputs: { outputDirectory: join(fx.root, "outputs-2") },
      }) + "\n",
    );

    // 1b. Approval target/signer/parameter binding mismatch must fail.
    const wrongSignerApproval = signRecord(
      {
        ...fx.approvalBody,
        requiredControllerSigner: OPERATOR_ACCOUNT.address,
        parametersDigest: canonicalDigest({
          issuedAt: fx.config.candidate.issuedAt,
          expiresAt: fx.candidateExpiresAt,
          restartDeadlineAt: fx.approvalBody.restartDeadlineAt,
          mirrors: null,
          privatePractice: null,
          extraStateRoots: null,
          serviceSpeech,
        }),
      },
      fx.approvalAuthority.trust,
      fx.approvalAuthority.privateKey,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(wrongSignerApproval) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(speechCfgFile2, { now: () => BASE_TIME }),
      /web2_prepare_approval_signer_mismatch/,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(speechApproval) + "\n",
    );

    // 1c. Restart deadline outside successor admission window must fail.
    const outsideDeadlineApproval = signRecord(
      {
        ...fx.approvalBody,
        restartDeadlineAt: fx.candidateExpiresAt + 60_000,
        parametersDigest: canonicalDigest({
          issuedAt: fx.config.candidate.issuedAt,
          expiresAt: fx.candidateExpiresAt,
          restartDeadlineAt: fx.candidateExpiresAt + 60_000,
          mirrors: null,
          privatePractice: null,
          extraStateRoots: null,
          serviceSpeech,
        }),
      },
      fx.approvalAuthority.trust,
      fx.approvalAuthority.privateKey,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(outsideDeadlineApproval) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(speechCfgFile2, { now: () => BASE_TIME }),
      /web2_prepare_restart_deadline_outside_admission_window/,
    );
    await writePrivateFile(
      fx.approvalRecordFile,
      JSON.stringify(speechApproval) + "\n",
    );

    // 2. Expired restart deadline.
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(speechCfgFile2, {
          now: () => fx.approvalBody.restartDeadlineAt + 1,
        }),
      /web2_prepare_approval_restart_deadline_expired/,
    );

    // 3. Approval trust must be independent of host issuer trust.
    const hostSignedApproval = signRecord(
      fx.approvalBody,
      fx.hostIssuer.trust,
      fx.hostIssuer.privateKey,
    );
    const badApprovalFile = join(fx.root, "host-signed-approval.json");
    const badTrustFile = join(fx.root, "host-trust.json");
    await writePrivateFile(badApprovalFile, JSON.stringify(hostSignedApproval) + "\n");
    await writePrivateFile(badTrustFile, JSON.stringify(fx.hostIssuer.trust) + "\n");
    const badTrustCfg = join(fx.root, "bad-trust-cfg.json");
    await writePrivateFile(
      badTrustCfg,
      JSON.stringify({
        ...speechConfig,
        approval: {
          recordFile: badApprovalFile,
          trustFile: badTrustFile,
        },
      }) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(badTrustCfg, { now: () => BASE_TIME }),
      /separate_independent_custody_/,
    );

    // 4. Active upgrade journal blocks preparation before stopping anything.
    await writePrivateFile(
      join(fx.bindingDir, "web2-upgrade-journal.json"),
      JSON.stringify({ schema: "pirate.web2-state-preserving-upgrade-journal/1" }) + "\n",
    );
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(speechCfgFile2, { now: () => BASE_TIME }),
      /web2_prepare_upgrade_or_restore_in_progress/,
    );
  });

  it("rejects a never-bound predecessor missing currentAdmissionFile and a gen-2 predecessor missing committed upgrade lineage", async (t) => {
    const unboundFx = await createSyntheticFixture({
      writeCurrentAdmission: false,
    });
    t.after(() => unboundFx.cleanup());
    await assert.rejects(
      () => prepareWeb2UpgradeCandidate(unboundFx.configFile, { now: () => BASE_TIME }),
      /web2_prepare_predecessor_unbound/,
    );

    const missingLineageFx = await createSyntheticFixture({
      priorGeneration: 2,
      originalGeneration: 1,
      writePriorUpgradeLineage: false,
    });
    t.after(() => missingLineageFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(missingLineageFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_prepare_prior_upgrade_lineage_missing/,
    );
  });

  it("allows an expired historical prior host admission while rejecting mismatched or revoked prior admissions", async (t) => {
    // Expired historical prior admission (issuedAt < expiresAt < BASE_TIME) must still prepare.
    const expiredPriorFx = await createSyntheticFixture({
      priorAdmissionOverrides: {
        issuedAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 60_000,
      },
    });
    t.after(() => expiredPriorFx.cleanup());
    const outcome = await prepareWeb2UpgradeCandidate(expiredPriorFx.configFile, {
      now: () => BASE_TIME,
    });
    assert.equal(outcome.allSignaturesSupplied, false);
    assert.match(outcome.planDigest, /^[a-f0-9]{64}$/);

    // Mismatched targetDigest in prior admission must be rejected.
    const mismatchedPriorFx = await createSyntheticFixture({
      priorAdmissionOverrides: {
        targetDigest: "ff".repeat(32),
      },
    });
    t.after(() => mismatchedPriorFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(mismatchedPriorFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_prepare_prior_admission_binding_mismatch/,
    );

    // Revoked original plan in prior admission must be rejected.
    const revokedPriorFx = await createSyntheticFixture({
      priorAdmissionOverrides: {
        revokedPlanIds: ["web2-" + ENROLLMENT_ID.slice(2)],
      },
    });
    t.after(() => revokedPriorFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(revokedPriorFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_prepare_prior_admission_plan_revoked/,
    );
  });

  it("defaults omitted candidate.expiresAt to 10 years, preserves short restartDeadlineAt, refuses lifetime shortening and second-scaled timestamps, and prepares expired predecessors", async (t) => {
    // 1. Omitted candidate.expiresAt defaults to issuedAt + TEN_YEAR_OWNER_WINDOW_MS while keeping short one-use restartDeadlineAt valid.
    const omittedDefaultFx = await createSyntheticFixture({
      omitCandidateExpiresAt: true,
      restartDeadlineAt: BASE_TIME + 3_600_000,
    });
    t.after(() => omittedDefaultFx.cleanup());
    assert.equal(omittedDefaultFx.config.candidate.expiresAt, undefined);
    const defaultOutcome = await prepareWeb2UpgradeCandidate(
      omittedDefaultFx.configFile,
      { now: () => BASE_TIME },
    );
    const defaultSigningRequest = await readPrivateJSON<Web2UpgradeSigningRequest>(
      defaultOutcome.outputPaths.signingRequestFile,
    );
    const expectedDefaultExpiresAt =
      omittedDefaultFx.config.candidate.issuedAt + TEN_YEAR_OWNER_WINDOW_MS;
    assert.equal(
      defaultSigningRequest.successorPolicyBody.expiresAt,
      expectedDefaultExpiresAt,
    );
    assert.equal(
      omittedDefaultFx.approvalBody.restartDeadlineAt,
      BASE_TIME + 3_600_000,
    );

    // 2. Explicit candidate.expiresAt shorter than live priorPolicy.expiresAt must refuse.
    const shortenedVsPolicyFx = await createSyntheticFixture({
      priorPolicyOverrides: { expiresAt: BASE_TIME + 86_400_000 },
      priorAdmissionOverrides: { expiresAt: BASE_TIME + 3_600_000 },
      candidateExpiresAt: BASE_TIME + 7_200_000,
    });
    t.after(() => shortenedVsPolicyFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(shortenedVsPolicyFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_prepare_candidate_lifetime_shortened/,
    );

    // 3. Explicit candidate.expiresAt shorter than live priorAdmission.expiresAt must refuse.
    const shortenedVsAdmissionFx = await createSyntheticFixture({
      priorPolicyOverrides: { expiresAt: BASE_TIME + 3_600_000 },
      priorAdmissionOverrides: { expiresAt: BASE_TIME + 86_400_000 },
      candidateExpiresAt: BASE_TIME + 7_200_000,
    });
    t.after(() => shortenedVsAdmissionFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(shortenedVsAdmissionFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_prepare_candidate_lifetime_shortened/,
    );

    // 4. Second-scaled candidate timestamps and non-integer candidate.expiresAt must refuse.
    const secondScaledIssuedAtFx = await createSyntheticFixture({
      candidateIssuedAt: Math.floor(BASE_TIME / 1_000) - 10,
      omitCandidateExpiresAt: true,
    });
    t.after(() => secondScaledIssuedAtFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(secondScaledIssuedAtFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_provision_owner_window_units_invalid/,
    );

    const secondScaledExpiresAtFx = await createSyntheticFixture({
      candidateExpiresAt: Math.floor(BASE_TIME / 1_000) + 3_600,
    });
    t.after(() => secondScaledExpiresAtFx.cleanup());
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(secondScaledExpiresAtFx.configFile, {
          now: () => BASE_TIME,
        }),
      /web2_provision_owner_window_units_invalid/,
    );

    const nullExpiresCfgFile = join(omittedDefaultFx.root, "null-expires-config.json");
    await writePrivateFile(
      nullExpiresCfgFile,
      JSON.stringify({
        ...omittedDefaultFx.config,
        candidate: {
          ...omittedDefaultFx.config.candidate,
          expiresAt: null,
        },
        outputs: { outputDirectory: join(omittedDefaultFx.root, "outputs-null-expires") },
      }) + "\n",
    );
    await assert.rejects(
      () =>
        prepareWeb2UpgradeCandidate(nullExpiresCfgFile, {
          now: () => BASE_TIME,
        }),
      /web2_provision_owner_window_units_invalid/,
    );

    // 5. Fully expired predecessor (both priorPolicy and priorAdmission expired) still prepares with 10-year default and with an explicit live window.
    const expiredDefaultFx = await createSyntheticFixture({
      priorPolicyOverrides: {
        issuedAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 60_000,
      },
      priorAdmissionOverrides: {
        issuedAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 60_000,
      },
      omitCandidateExpiresAt: true,
      restartDeadlineAt: BASE_TIME + 3_600_000,
    });
    t.after(() => expiredDefaultFx.cleanup());
    const expiredDefaultOutcome = await prepareWeb2UpgradeCandidate(
      expiredDefaultFx.configFile,
      { now: () => BASE_TIME },
    );
    const expiredDefaultSigningReq =
      await readPrivateJSON<Web2UpgradeSigningRequest>(
        expiredDefaultOutcome.outputPaths.signingRequestFile,
      );
    assert.equal(
      expiredDefaultSigningReq.successorPolicyBody.expiresAt,
      expiredDefaultFx.config.candidate.issuedAt + TEN_YEAR_OWNER_WINDOW_MS,
    );

    const expiredExplicitFx = await createSyntheticFixture({
      priorPolicyOverrides: {
        issuedAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 60_000,
      },
      priorAdmissionOverrides: {
        issuedAt: BASE_TIME - 7_200_000,
        expiresAt: BASE_TIME - 60_000,
      },
      candidateExpiresAt: BASE_TIME + 7_200_000,
      restartDeadlineAt: BASE_TIME + 3_600_000,
    });
    t.after(() => expiredExplicitFx.cleanup());
    const expiredExplicitOutcome = await prepareWeb2UpgradeCandidate(
      expiredExplicitFx.configFile,
      { now: () => BASE_TIME },
    );
    const expiredExplicitSigningReq =
      await readPrivateJSON<Web2UpgradeSigningRequest>(
        expiredExplicitOutcome.outputPaths.signingRequestFile,
      );
    assert.equal(
      expiredExplicitSigningReq.successorPolicyBody.expiresAt,
      BASE_TIME + 7_200_000,
    );
  });
});
