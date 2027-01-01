import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
import { installedAuthorityFixture } from "./quicknet-authority-fixture.ts";
import { rewardProgramScope } from "../packages/rewards/validation.ts";
import { songEngagementScope } from "../services/song-verification.ts";
import { reviewWeb2Successor } from "../deploy/linux/web2-host-successor-issuer.ts";
import { applyWeb2LiveToGraph, type Web2LivePolicySelection } from "../deploy/linux/web2-live-release.ts";
import { giveUpLiveConsequenceDigest, type Web2GiveUpLiveTransition } from "../deploy/linux/web2-live-paid-state.ts";
import { deriveDockerBinaryTransition, requireDockerBinaryContinuity } from "../deploy/linux/web2-docker-transition.ts";
import {
  LIVE_AFTER_STUDY_MIGRATION_NAME,
  LIVE_AFTER_STUDY_PROFILE_ID,
} from "../deploy/linux/web2-live-upgrade-plan.ts";
import { TEN_YEAR_OWNER_WINDOW_MS } from "../deploy/linux/web2-host-provision.ts";
import type { Web2HostAdmission, Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import {
  applyWeb2PolicyFeatures,
  validateWeb2PolicyFeatures,
  validateWeb2SuccessorFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "../deploy/linux/web2-runtime-binding.ts";
import { resolveWeb2ServiceBootCommand } from "../deploy/linux/web2-service-boot.ts";
import { requiredLiveRecords } from "../deploy/linux/community-copy-live.ts";
import { liveSetupKey } from "../services/community-live-setup.ts";
import { requireSettledPaidLive } from "../deploy/linux/web2-live-paid-state.ts";
import { DatabaseSync } from "node:sqlite";
import {
  deriveWeb2SuccessorInputs,
  KNOWN_LEGACY_17KEY_COMPATIBLE_BOOTSTRAP_SHA256S,
} from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { checkAddedTelegramStorage, ensureAddedTelegramStateRoot } from "../deploy/linux/web2-telegram-release.ts";
import {
  runWeb2UpgradeOperation,
  type Web2UpgradeOperationConfiguration,
} from "../deploy/linux/web2-upgrade-cli.ts";
import {
  prepareWeb2UpgradeCandidate,
  type Web2ApprovedReleaseRecord,
  type Web2ApprovedBuilds,
  type Web2UpgradePrepareConfiguration,
  type Web2UpgradeReviewDiff,
  type Web2UpgradeSigningRequest,
} from "../deploy/linux/web2-upgrade-prepare.ts";
import { describeUpgrade } from "../deploy/linux/web2-upgrade-approval-view.ts";
import {
  createUpgradeApproval,
  OWNER_ACCESS_FILE,
  RELEASE_NOTE,
  loadUpgradeReview,
  serveUpgradeApproval,
  verifyOwnerUpgradeApproval,
  type Web2UpgradeApprovalConfiguration,
} from "../deploy/linux/web2-upgrade-approval.ts";
import { startHostedAnvil } from "./fixtures/hosted-anvil.ts";
import { availablePorts } from "./fixtures/linux-web2-installation.ts";
import { pairBrowser } from "./fixtures/wizard-pairing.ts";
import { ensPageState } from "../apps/community-wizard/src/setup/ens-mirror-model.ts";
import { builtPages } from "./fixtures/ens-page-change.ts";
import { ipns } from "./fixtures/web2-ens-provider.ts";
import { extractConfiguredMirrors } from "../deploy/linux/web2-state-preserving-upgrade.ts";
import { firstPublish, installEnsPage } from "./fixtures/web2-upgrade-ens.ts";
import { shipRelease } from "./fixtures/web2-synthetic-shipment.ts";
import {
  QUALIFIED_MIRROR_CID,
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

function addListenerPage(entries: Map<string, { content: Buffer; mode: number }>) {
  for (const [name, text] of [
    ["boot.js", "// boot\n"],
    ["inventory.json", '{"schema":"pirate.listener-bundle/1"}\n'],
    ["pack-listener.mjs", "// pack\n"],
  ] as const) entries.set("listener/" + name, { content: Buffer.from(text), mode: 0o444 });
}

/** What the release build records, written out here so that preparation is not
 * compared with itself. Only the per-build absolute paths are dropped. */
function releaseBuildInputsDigest(raw: string): string {
  const doc = JSON.parse(raw);
  const by = (key: string) => (a: Record<string, string>, b: Record<string, string>) =>
    a[key]!.localeCompare(b[key]!);
  const rows = (list: Record<string, string>[], key: string) =>
    list.map((row) => ({ [key]: row[key], sha256: row.sha256 }) as Record<string, string>).sort(by(key));
  return canonicalDigest({
    sourceHead: doc.sourceHead,
    sourceTree: doc.sourceTree,
    profile: doc.profile,
    backendModules: rows(doc.backendModules, "output"),
    toolchainModules: doc.toolchainModules
      .map((row: Record<string, string>) => ({
        output: row.output, sha256: row.sha256, executable: Boolean(row.executable),
      }))
      .sort(by("output")),
    wizardFiles: rows(doc.wizardFiles, "path"),
    ...(doc.listenerFiles ? { listenerFiles: rows(doc.listenerFiles, "path") } : {}),
    nativeModules: rows(doc.nativeModules, "output"),
    nodeSha256: doc.node.sha256,
    nativeSha256: doc.native.sha256,
    schemaSha256: doc.schema.sha256,
    migrations: doc.migrations,
    web2Schema: doc.web2Schema,
    actorModules: doc.actorModules,
    licenses: doc.licenses,
  });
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
  /** Ports 80 and 443 with a public certificate, as on a real server. */
  publicPorts?: boolean;
  bee?: { source?: string };
  /** Release notes shipped with the installed and the new release. */
  notes?: { prior?: string; candidate?: string };
  /** Which release carries the ENS page. The candidate's build inputs can also
   * leave a page file out, name another digest for it, or have an empty list
   * without a page. */
  listener?: { prior?: boolean; candidate?: "listed" | "unlisted" | "changed" | "empty" };
  priorGeneration?: number;
  priorMaintenance?: NativeGraph["maintenanceConfiguration"];
  priorLive?: Extract<Web2LivePolicySelection, { enabled: true }>;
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
  retainedEns?: boolean;
  pages?: {
    issuer: ReturnType<typeof makeEd25519Anchor>;
    listed: string[];
    current: Awaited<ReturnType<Awaited<ReturnType<typeof builtPages>>["build"]>>;
    shipped: Awaited<ReturnType<Awaited<ReturnType<typeof builtPages>>["build"]>>;
    prior?: Web2RuntimeBindingPolicy;
  };
  ensMirrorAdmissionFile?: unknown;
  gzipArchive?: boolean;
  candidateLegacy17Key?: boolean;
  /** A site with practice, a prize drawing and comments, whose keys are in this folder.
   * The next release can lack the program for comments. */
  practice?: { keys: string; operator: Hex; drawing: Hex; comments: "kept" | "lost" };
  allowAppendOnlyInApproval?: boolean;
}

const OPERATOR_MODULE = { content: Buffer.from("// operator\n"), mode: 0o444 };
function practiceSelection({ keys, operator, drawing }: NonNullable<SyntheticFixtureOptions["practice"]>, stateBase: string) {
  const { learning, profile } = installedAuthorityFixture(), address = (key: Hex) => privateKeyToAccount(key).address;
  return { schema: "pirate.web2-private-practice-policy/1" as const,
    learning: { ...learning, karaokeOperator: { ...learning.karaokeOperator, stateRoot: join(stateBase, "operator"),
      address: address(operator), issuerAddress: OPERATOR_ACCOUNT.address, operatorKeyFile: join(keys, "operator.key") } },
    rewards: { profile: { ...profile, drawingWallet: address(drawing).toLowerCase() as Hex }, drawingKeyFile: join(keys, "drawing.key") } };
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

  const hostIssuer = opts.pages?.issuer ?? makeEd25519Anchor("host-issuer-1");
  const approvalAuthority = makeEd25519Anchor("release-approver-1");
  const managedInputsIssuer = makeEd25519Anchor("managed-inputs-1");

  const liveAppend = opts.appendMigration === "live";
  const priorLivePaid = Boolean(opts.priorLive && Object.hasOwn(opts.priorLive, "paidOwner"));
  const baseline = opts.priorLive
    ? { privateDance: true, studyGraderV5: true, liveAfterStudy: true, ...(priorLivePaid ? { livePaid: true } : {}) }
    : opts.practice ? { privateDance: true, studyGraderV5: true, drawingAndComments: true }
    : { privateDance: liveAppend, studyGraderV5: liveAppend };
  const priorMigrationPlan = await loadMigrationAndSchemaPlan(
    "11".repeat(32),
    opts.appendMigration === true ? { frozenSchema: FIRST_RELEASE_SCHEMA } : baseline,
  );
  const candidateMigrationPlan = await loadMigrationAndSchemaPlan(
    "22".repeat(32), { ...baseline, liveAfterStudy: liveAppend || Boolean(opts.priorLive) },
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
  if (opts.notes?.prior !== undefined)
    priorEntries.set(RELEASE_NOTE, { content: Buffer.from(opts.notes.prior), mode: 0o444 });
  if (opts.pages) for (const [path, entry] of opts.pages.current.entries) priorEntries.set(path, entry);
  else if (opts.listener?.prior) addListenerPage(priorEntries);
  if (opts.practice) priorEntries.set("operator.mjs", OPERATOR_MODULE);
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
  if (opts.practice) candidateEntries.set("operator.mjs", OPERATOR_MODULE);
  if (opts.practice?.comments === "kept") for (const name of ["linux-discussion-policy", "linux-song-engagement"])
    candidateEntries.set("source/services/" + name + ".ts", { content: Buffer.from("// packaged " + name + "\n"), mode: 0o444 });
  if (opts.notes?.candidate !== undefined)
    candidateEntries.set(RELEASE_NOTE, { content: Buffer.from(opts.notes.candidate), mode: 0o444 });
  if (opts.pages) for (const [path, entry] of opts.pages.shipped.entries) candidateEntries.set(path, entry);
  else if (opts.listener?.candidate && opts.listener.candidate !== "empty") addListenerPage(candidateEntries);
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
    httpPort: opts.publicPorts ? 80 : 18080,
    httpsPort: opts.hnsRedirect || opts.publicPorts ? 443 : 19443,
    tls: opts.publicPorts ? { kind: "public-acme", directory: "https://acme.example.test/directory" } : { kind: "local-fixture-ca" },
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
    maintenanceConfiguration: opts.priorMaintenance ?? (priorLivePaid || opts.practice
      ? { version: 1, scope: DURABLE_SCOPE, name: "maintenance", intervalSeconds: 60, retryDelaySeconds: 30, leaseMs: 120_000 }
      : { scope: DURABLE_SCOPE }),
    allowedOrigins: opts.priorLive
      ? [
          ORIGIN,
          new URL(opts.priorLive.swarmNodeUrl).origin,
          ...("gnosisRpcUrls" in opts.priorLive && opts.priorLive.gnosisRpcUrls
            ? opts.priorLive.gnosisRpcUrls.map((u) => new URL(u).origin)
            : []),
        ]
      : [ORIGIN],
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
  const practice = opts.practice && practiceSelection(opts.practice, stateBase);
  if (practice) {
    const { programId, veryAppId } = practice.rewards!.profile;
    priorGraph.allowedOrigins.push("https://bridge.very.org", "https://verify.very.org");
    priorGraph.applicationBindings.push({ name: "SONG_ENGAGEMENT_PROFILE_JSON", text: JSON.stringify({
      schema: "pirate.song-engagement/1", requested: true, purpose: "song-engagement", communityId: COMMUNITY_ID,
      appId: "comments", scope: songEngagementScope(COMMUNITY_ID), rewardsAppId: veryAppId,
      rewardsScope: rewardProgramScope(programId).externalNullifier,
    }) });
  }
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
    ...(opts.priorLive ? { live: opts.priorLive } : {}),
    ...(practice ? { privatePracticeTemplate: practice, preassignedCommunityKey: COMMUNITY_KEY } : {}),
    ...(opts.priorPolicyOverrides ?? {}),
  };
  if (opts.priorLive && priorGeneration > 1) {
    priorPolicyBody.target.livePolicyDigest = canonicalDigest(opts.priorLive);
  }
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
  if (opts.pages) {
    const { current, prior } = opts.pages;
    priorPolicyBody.ensMirrorAdmissionSha256 = current.sha256;
    const mirrors = prior ? extractConfiguredMirrors(prior.graph) : opts.pages.listed;
    priorGraph.applicationBindings.push({ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify(mirrors) });
    if (prior) Object.assign(priorTarget, { ensPageChange: Reflect.get(prior.target, "ensPageChange") });
  }
  const ensMirrorAdmissionFile = opts.pages ? opts.pages.current.file : opts.retainedEns
    ? await installEnsPage(root, priorPolicyBody, hostIssuer.trust, hostIssuer.privateKey,
        COMMUNITY_ID, GEN1_SOURCE_HEAD, QUALIFIED_MIRROR_CID)
    : opts.ensMirrorAdmissionFile;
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
  await writePrivateFile(join(bindingDir, "web2-start-intent.json"), JSON.stringify({
    planId: originalPlanBody.planId, planDigest: canonicalDigest(originalPlanBody),
    installationId: INSTALLATION_ID, targetDigest: originalPlanBody.targetDigest,
  }) + "\n");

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

  const priorLaunchBaseGraph: NativeGraph = {
    ...priorGraph,
    applicationBindings: [
      ...priorGraph.applicationBindings,
      { name: "COMMUNITY_NAME", text: originalPlanBody.draft.name },
      { name: "PLAN_ID", text: originalPlanBody.draft.deployment.planId },
    ],
    directoryRuntimeBinding: JSON.stringify(originalPlanBody.draft.deployment),
  };
  const priorLaunchGraph = opts.priorLive
    ? applyWeb2LiveToGraph(priorLaunchBaseGraph, opts.priorLive).graph
    : priorLaunchBaseGraph;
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
    graph: priorLaunchGraph,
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
    ...(opts.pages || opts.retainedEns || Object.hasOwn(opts, "ensMirrorAdmissionFile") ? { ensMirrorAdmissionFile } : {}),
    dns: { serverIpv4: "1.1.1.1" },
    canonicalIngress: { port: opts.publicPorts ? 443 : 19443, caFile: upstreamCaFile },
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
      sourceHead: opts.pages?.shipped.body.receipt.sourceCommit ?? GEN2_SOURCE_HEAD,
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
      ...(opts.listener?.candidate
        ? {
            listenerFiles: [...candidateEntries.keys()]
              .filter((rel) => rel.startsWith("listener/"))
              .filter((rel) => opts.listener!.candidate !== "unlisted" || rel !== "listener/boot.js")
              .sort((a, b) => a.localeCompare(b))
              .map((rel) => ({
                source: join(prefixPath, rel),
                path: rel.slice("listener/".length),
                sha256: opts.listener!.candidate === "changed" && rel === "listener/boot.js"
                  ? "0".repeat(64)
                  : candidateSummary.files[rel]!,
              })),
          }
        : {}),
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

  const config: Web2UpgradePrepareConfiguration & Web2ApprovedBuilds = {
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
    priorBootstrapBody,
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

// A primary cannot be installed yet. Build the prior state directly. A
// replacement at the same URL, even with the same leaf, must fail continuity
// before trying to use the new files or reaching the independent trust gate.
it("primary Handshake successor inherits the entire signed entrance before admission", async t => {
  const outside = await mkdtemp(join(tmpdir(), "primary-leaf-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const leaf = await sharedLeaf(outside), origin = "https://" + leaf.hnsHostname;
  const entrance = { ...leaf, allowedSpkiSha256: [...leaf.allowedSpkiSha256, "b".repeat(64)] };
  const fx = await createSyntheticFixture({ publicPorts: true });
  t.after(() => fx.cleanup());
  const { candidate } = fx.config;
  const ingress: PublicIngress = { ...fx.priorPolicyBody.ingress, origin, upstreamServerName: leaf.hnsHostname,
    tls: { kind: "hns-primary", entrance } };
  const prior = { ...fx.priorPolicyBody, origin, ingress };
  const { successorPolicyBody: next, successorBootstrapBody: release } = deriveWeb2SuccessorInputs({
    sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE, installedReleaseRoot: candidate.installedReleaseRoot,
    imageId: candidate.imageId, builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: prior,
    originalPlan: fx.originalPlanBody, successorContainers: candidate.successorContainers,
    issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
  });
  assert.equal(next.generation, prior.generation + 1);
  assert.equal(next.origin, origin);
  assert.deepEqual(next.ingress, ingress);
  await assert.rejects(validateWeb2SuccessorFeatures(prior, next, release), /hns_primary_trust_unavailable/);
  const ordinary = { ...next, ingress: fx.priorPolicyBody.ingress };
  await assert.rejects(validateWeb2SuccessorFeatures(prior, ordinary, release), /hns_primary_downgrade_refused/);
  await assert.rejects(validateWeb2SuccessorFeatures(fx.priorPolicyBody, next, release), /hns_primary_binding_changed/);
  for (const change of [
    { hnsHostname: "other.hns-test" }, { tlsCertSha256: "0".repeat(64) },
    { allowedSpkiSha256: [...entrance.allowedSpkiSha256].reverse() }, { allowedSpkiSha256: leaf.allowedSpkiSha256 },
    { tlsCertFile: join(outside, "other.pem") }, { tlsKeyFile: join(outside, "other.key") },
  ]) {
    const altered: PublicIngress = { ...ingress, tls: { kind: "hns-primary", entrance: { ...entrance, ...change } } };
    await assert.rejects(validateWeb2SuccessorFeatures(prior, { ...next, ingress: altered }, release), /hns_primary_binding_changed/);
  }
});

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

  it("changes the Docker client only through an approved transition for one release", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { candidate } = fx.config, installed = fx.priorPolicyBody.target.dockerSha256, updated = "ab".repeat(32);
    let pass = 0;
    const prepare = async (change: object = {}, config: object = {}) => {
      const outputs = { outputDirectory: join(fx.root, "docker-pass-" + ++pass) };
      await writePrivateFile(fx.configFile, JSON.stringify({ ...fx.config, outputs, candidate: { ...candidate, ...change }, ...config }));
      const { outputPaths } = await prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
      return {
        diff: await readPrivateJSON<Web2UpgradeReviewDiff>(outputPaths.reviewDiffFile),
        request: await readPrivateJSON<Web2UpgradeSigningRequest>(outputPaths.signingRequestFile),
      };
    };
    // The ordinary approval covers an omitted digest, and the installed one.
    for (const change of [{}, { dockerSha256: installed }]) {
      const { diff, request } = await prepare(change);
      assert.equal(request.targetDigest, fx.approvalBody.targetDigest);
      assert.equal(request.successorPolicyBody.target.dockerSha256, installed);
      assert(!("dockerBinaryTransition" in request.successorPolicyBody.target) && !("dockerBinaryTransition" in diff));
    }
    for (const dockerSha256 of [null, "", "AB".repeat(32), "ab".repeat(31)])
      await assert.rejects(prepare({ dockerSha256 }), /web2_prepare_docker_sha256_invalid/);
    await assert.rejects(prepare({ dockerSha256: updated }), /web2_prepare_approval_target_digest_mismatch/);

    const transition = {
      schema: "pirate.web2-docker-binary-transition/1", installationId: INSTALLATION_ID,
      priorGeneration: 1, targetGeneration: 2, priorPolicyBodyDigest: canonicalDigest(fx.priorPolicyBody),
      releaseArtifactDigest: fx.approvalBody.artifactDigest, docker: "/usr/bin/docker",
      priorSha256: installed, successorSha256: updated,
    };
    const inputs = {
      sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
      installedReleaseRoot: candidate.installedReleaseRoot, imageId: candidate.imageId,
      builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: fx.priorPolicyBody,
      originalPlan: fx.originalPlanBody, successorContainers: candidate.successorContainers,
      issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
    };
    // Exactly these two target fields differ from the ordinary successor.
    const ordinary = deriveWeb2SuccessorInputs(inputs).successorPolicyBody;
    const target = { ...ordinary.target, dockerSha256: updated, dockerBinaryTransition: transition };
    const targetDigest = web2TargetDigest(target as typeof ordinary.target, ordinary.ingress, ordinary.nativeRuntimeDirectory);
    const parametersDigest = canonicalDigest({ ...fx.approvalParameters, dockerBinaryTransition: transition });
    const approve = async (change: Partial<Web2ApprovedReleaseRecord>) => writePrivateFile(fx.approvalRecordFile,
      JSON.stringify(signRecord({ ...fx.approvalBody, ...change }, fx.approvalAuthority.trust, fx.approvalAuthority.privateKey)));
    await writePrivateFile(fx.signingAdmissionsFile, JSON.stringify(fx.signingAdmissions.map(a =>
      a.purpose === "host-admission" || a.purpose === "install-plan" ? { ...a, targetDigest } : a)));
    await approve({ targetDigest });
    await assert.rejects(prepare({ dockerSha256: updated }), /web2_prepare_approval_parameters_mismatch/);
    await approve({ targetDigest, parametersDigest });
    await assert.rejects(prepare({ dockerSha256: "cd".repeat(32) }), /web2_prepare_approval_target_digest_mismatch/);
    await assert.rejects(prepare(), /web2_prepare_approval_target_digest_mismatch/);
    const { expectedTrustPublicKeySha256: _pin, ...unpinned } = fx.config.approval;
    await assert.rejects(prepare({ dockerSha256: updated }, { approval: unpinned }), /web2_prepare_docker_binary_approval_pin_required/);

    const { diff, request } = await prepare({ dockerSha256: updated });
    assert.deepEqual(diff.dockerBinaryTransition, transition);
    assert.deepEqual(request.successorPolicyBody, { ...ordinary, target });
    assert.equal(request.unsignedControllerCommitment.targetDigest, targetDigest);
    const { bindingPolicyFile } = candidate.signingAdmissionPaths!;
    const altered = { ...request.successorPolicyBody, target: { ...target, dockerSha256: "cd".repeat(32) } };
    await writePrivateFile(bindingPolicyFile, JSON.stringify(signRecord(altered, fx.hostIssuer.trust, fx.hostIssuer.privateKey)));
    await assert.rejects(prepare({ dockerSha256: updated }, { signedInputs: { successorPolicyFile: bindingPolicyFile } }),
      /web2_prepare_signed_policy_mismatch/);

    // The next generation keeps the client and drops the used transition.
    const next = deriveWeb2SuccessorInputs({ ...inputs, priorPolicy: request.successorPolicyBody,
      installedReleaseRoot: join(fx.root, "releases", "next"),
      successorContainers: candidate.successorContainers.map(c => ({ ...c, name: "pirate-web2-gen-3" })) }).successorPolicyBody.target;
    assert.equal(next.dockerSha256, updated);
    assert(!("dockerBinaryTransition" in next));
  });

  /** An installation with `<state>/data` mounted, as setup makes it, and the
   * inputs of an upgrade that can add Telegram there. */
  async function telegramUpgrade(fx: Awaited<ReturnType<typeof createSyntheticFixture>>) {
    const { candidate } = fx.config;
    const state = fx.priorPolicyBody.target.stateRoot, data = join(state, "data"), stateRoot = join(data, "telegram");
    await mkdir(data, { mode: 0o700 });
    const mount = { source: data, target: data, readOnly: false };
    const mounted = candidate.successorContainers.map(c => ({ ...c, extraMounts: [mount] }));
    const telegram = { mode: "wizard-managed" as const };
    return {
      state, data, stateRoot, telegram, mount, mounted,
      enabled: { schema: "pirate.web2-telegram-policy/1" as const, enabled: true as const, ...telegram, stateRoot },
      inputs: {
        sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE,
        installedReleaseRoot: candidate.installedReleaseRoot, imageId: candidate.imageId,
        builtArtifacts: fx.primaryBuild.builtArtifacts, priorPolicy: fx.priorPolicyBody,
        originalPlan: fx.originalPlanBody, successorContainers: mounted,
        issuedAt: candidate.issuedAt, expiresAt: fx.candidateExpiresAt,
      },
    };
  }

  // Ways this can fail:
  // 1. An upgrade that did not ask for Telegram gets it, or changes a bot that is there.
  // 2. A request is accepted without its own approval, or is dropped on the way to the signer.
  // 3. Someone else chooses the folder, or the container cannot write there.
  // 4. The folder does not exist when the runner checks it, or our own is replaced.
  it("adds Wizard-managed Telegram only when the approved upgrade asks for it", async t => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { candidate } = fx.config;
    const { data, stateRoot, telegram, mount, mounted, inputs, enabled } = await telegramUpgrade(fx);
    const expectedTelegram = { disconnected: true as const, generation: 0 };
    const plain = deriveWeb2SuccessorInputs(inputs), added = deriveWeb2SuccessorInputs({ ...inputs, telegram });
    assert(!Object.hasOwn(plain.successorPolicyBody, "telegram"));
    // Telegram is the only difference that the request makes.
    assert.deepEqual(added.successorPolicyBody, { ...plain.successorPolicyBody, telegram: enabled });
    assert.equal(added.targetDigest, plain.targetDigest);
    // Naming the derived folder changes nothing.
    assert.deepEqual(deriveWeb2SuccessorInputs({ ...inputs, telegram: { ...telegram, stateRoot } }).successorPolicyBody, added.successorPolicyBody);

    // A later upgrade inherits the bot, and the request can neither replace nor move it.
    const withBot = { ...inputs, priorPolicy: { ...fx.priorPolicyBody, telegram: enabled } };
    assert.deepEqual(deriveWeb2SuccessorInputs(withBot).successorPolicyBody.telegram, enabled);
    assert.throws(() => deriveWeb2SuccessorInputs({ ...withBot, telegram }), /web2_telegram_already_enabled/);
    const refused = (change: object, code: RegExp, successorContainers: typeof candidate.successorContainers = mounted) => assert.throws(() =>
      deriveWeb2SuccessorInputs({ ...inputs, successorContainers, telegram: { ...telegram, ...change } }), code);
    refused({ mode: "static" }, /web2_telegram_selection_invalid/);
    refused({ botToken: "x" }, /web2_telegram_selection_invalid/);
    for (const other of [data + "/x/../telegram", stateRoot + "/", join(fx.bindingDir, "telegram"), join(fx.root, "telegram"), undefined])
      refused({ stateRoot: other }, /web2_telegram_state_root_not_derived/);
    refused({}, /web2_telegram_state_root_unwritable/, candidate.successorContainers);
    refused({}, /web2_telegram_state_root_unwritable/,
      candidate.successorContainers.map(c => ({ ...c, extraMounts: [{ ...mount, readOnly: true }] })));
    // Another mount on the path would put the bot's data somewhere else.
    refused({}, /web2_telegram_state_root_unwritable/, candidate.successorContainers.map(c => ({ ...c,
      extraMounts: [mount, { source: fx.bindingDir, target: stateRoot, readOnly: false }] })));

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
    // What this community's own bot stored before a rollback is kept.
    const own = join(stateRoot, "telegram-signup-free-v1-" + DURABLE_SCOPE);
    await mkdir(own, { mode: 0o755 });
    await writePrivateFile(join(own, "kept"), "1");
    await ensureAddedTelegramStateRoot(fx.priorPolicyBody, added.successorPolicyBody);
    assert.equal(await readFile(join(own, "kept"), "utf8"), "1");
  });

  // The container's private runtime folder is writable, but it is not for state.
  it("refuses the native folder for Telegram", async t => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { state, telegram, inputs } = await telegramUpgrade(fx);
    const native = join(state, "native");
    for (const stateRoot of [native, join(native, "telegram")])
      assert.throws(() => deriveWeb2SuccessorInputs({ ...inputs, telegram: { ...telegram, stateRoot } }), /web2_telegram_state_root_not_derived/);
    // A writable mount of that folder does not stand in for `<state>/data`.
    const successorContainers = fx.config.candidate.successorContainers.map(c => ({ ...c,
      extraMounts: [{ source: native, target: native, readOnly: false }] }));
    assert.throws(() => deriveWeb2SuccessorInputs({ ...inputs, successorContainers, telegram }), /web2_telegram_state_root_unwritable/);
  });

  // A folder under /run is empty after a restart, so the bot's state would be lost.
  it("refuses a Telegram folder under /run", async t => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { telegram, inputs } = await telegramUpgrade(fx);
    assert.throws(() => deriveWeb2SuccessorInputs({ ...inputs, telegram: { ...telegram, stateRoot: "/run/pirate/telegram" } }),
      /web2_telegram_state_root_not_derived/);
    // Not even when the whole installation is there and the mount is right.
    const data = "/run/pirate/data", { target } = fx.priorPolicyBody;
    const priorPolicy = { ...fx.priorPolicyBody, target: { ...target, stateRoot: "/run/pirate", allowedWritableRoots: [...target.allowedWritableRoots, data] } };
    const successorContainers = fx.config.candidate.successorContainers.map(c => ({ ...c,
      extraMounts: [{ source: data, target: data, readOnly: false }] }));
    assert.throws(() => deriveWeb2SuccessorInputs({ ...inputs, priorPolicy, successorContainers, telegram }), /web2_telegram_state_root_volatile/);
  });

  // The bot would write into data that belongs to something else.
  it("refuses an existing foreign folder at the Telegram path and leaves it alone", async t => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { stateRoot, telegram, inputs } = await telegramUpgrade(fx);
    const { successorPolicyBody } = deriveWeb2SuccessorInputs({ ...inputs, telegram });
    const refused = async (code: RegExp) => {
      await assert.rejects(checkAddedTelegramStorage(fx.priorPolicyBody, successorPolicyBody), code);
      await assert.rejects(ensureAddedTelegramStateRoot(fx.priorPolicyBody, successorPolicyBody), code);
    };
    await mkdir(stateRoot, { mode: 0o700 });
    const foreign = join(stateRoot, "foreign");
    await writePrivateFile(foreign, "1");
    await refused(/web2_telegram_state_root_foreign/);
    assert.equal(await readFile(foreign, "utf8"), "1");
    // The storage of another community is foreign too.
    await rm(foreign);
    await mkdir(join(stateRoot, "telegram-signup-free-v1-another"), { mode: 0o700 });
    await refused(/web2_telegram_state_root_foreign/);
    await rm(join(stateRoot, "telegram-signup-free-v1-another"), { recursive: true });
    await chmod(stateRoot, 0o755);
    await refused(/backend_private_directory_required/);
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

  it("refuses before the stop what the update would refuse only after it", async (t) => {
    const keys = await mkdtemp(join(tmpdir(), "practice-keys-"));
    t.after(() => rm(keys, { recursive: true, force: true }));
    const operator = generatePrivateKey(), drawing = generatePrivateKey(), another = generatePrivateKey();
    const put = (name: string, key: string) => writePrivateFile(join(keys, name), key);
    await put("operator.key", operator);
    await put("drawing.key", drawing);
    const site = async (comments: "kept" | "lost") => {
      const fx = await createSyntheticFixture({ practice: { keys, operator, drawing, comments } });
      t.after(() => fx.cleanup());
      return { fx, prepare: () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }) };
    };
    const { fx, prepare } = await site("kept");
    const refused = async (reason: RegExp) => {
      await assert.rejects(prepare(), (error: Error) => {
        assert.match(String((error as { code?: string }).code ?? "") + " " + error.message, reason);
        assert(!error.message.includes(another.slice(2)));
        return true;
      });
      await assert.rejects(lstat(fx.config.outputs.outputDirectory), { code: "ENOENT" });
    };

    await put("operator.key", another);
    await refused(/web2_upgrade_operator_signer_mismatch/);
    await rm(join(keys, "operator.key"));
    await refused(/ENOENT/);
    await put("operator.key", operator);
    await put("drawing.key", another);
    await refused(/web2_drawing_key_mismatch/);
    await put("drawing.key", drawing);

    // One key reference cannot serve speech and the media vault.
    const backendFile = join(dirname(fx.config.serviceConfigurationFile), "service-secrets/backend.json");
    const installed = await readFile(backendFile, "utf8"), backend = JSON.parse(installed);
    await writePrivateFile(backendFile, JSON.stringify({ ...backend, speech: backend.media }) + "\n");
    await refused(/web2_prepare_service_speech_reserved_key_ref/);
    await writePrivateFile(backendFile, installed);

    await prepare(); // With every key back, the same site is prepared.
    await assert.rejects((await site("lost")).prepare(), { code: "web2_upgrade_discussion_continuity_required" });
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

  // A site update may advance generation while preserving the signed page.
  for (const applied of [false, true, "conflict"] as const) it(`retained ENS first Publish before preparation (${applied === "conflict" ? applied : applied ? "A visible" : "not applied"})`, async t => {
    const fx = await createSyntheticFixture({ retainedEns: true, listener: { prior: true, candidate: "listed" } });
    t.after(() => fx.cleanup());
    const prepare = () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    const page = await firstPublish(join(fx.serviceDir, "service-secrets/backend.json"), COMMUNITY_ID, QUALIFIED_MIRROR_CID, applied);
    const prepared = await prepare();
    assert.equal(prepared.targetGeneration, 2);
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(prepared.outputPaths.signingRequestFile);
    const successor = signRecord(request.successorPolicyBody, fx.hostIssuer.trust, fx.hostIssuer.privateKey);
    await page.checkHeld();
    if (applied === "conflict") {
      assert.equal(await page.publish(successor), "unavailable");
      assert.equal(page.writes(), 0);
      assert.equal(await page.journal(), page.saved);
    } else {
      assert.equal(await page.publish(successor), "published");
      assert.equal(page.writes(), 2);
    }
  });

  it("retained ENS first Publish after preparation needs unchanged custody and a readable journal", async t => {
    const fx = await createSyntheticFixture({ retainedEns: true, listener: { prior: true, candidate: "listed" } });
    t.after(() => fx.cleanup());
    const prepare = () => prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    const fresh = await prepare();
    await assert.rejects(lstat(join(fx.root, "wizard-data/ens-mirror")), { code: "ENOENT" });
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(fresh.outputPaths.signingRequestFile);
    assert.equal(request.successorPolicyBody.ensMirrorAdmissionSha256, fx.priorPolicyBody.ensMirrorAdmissionSha256);
    const page = await firstPublish(join(fx.serviceDir, "service-secrets/backend.json"), COMMUNITY_ID, QUALIFIED_MIRROR_CID, true);
    const body = request.successorPolicyBody;
    const changed = signRecord({ ...body, publisherCustody: { ...body.publisherCustody!, generation: body.publisherCustody!.generation + 1 } },
      fx.hostIssuer.trust, fx.hostIssuer.privateKey);
    await assert.rejects(page.publish(changed), /ens_mirror_verify_published_admission/);
    await writePrivateFile(fx.configFile, JSON.stringify({ ...fx.config, outputs: { outputDirectory: join(fx.root, "second") } }));
    const broken = JSON.parse(page.saved);
    broken.pendingWrite.first.pin = "bad";
    await writeFile(page.path, JSON.stringify(broken));
    await assert.rejects(prepare(), /web2_upgrade_ens_journal_invalid/);
    await rename(page.path, page.path + ".broken");
    await symlink(page.path + ".missing", page.path);
    await assert.rejects(prepare(), /web2_upgrade_ens_journal_invalid/);
    await rename(page.path + ".broken", page.path);
    await writeFile(page.path, page.saved);
    await page.resolve();
    await page.loseRenewal();
    const renewal = await page.journal();
    assert.equal((await prepare()).targetGeneration, 2);
    assert.equal(await page.journal(), renewal);
  });

  it("upgrades a site to its first release with the ENS page and counts every page file", async (t) => {
    const prepare = async (listener: SyntheticFixtureOptions["listener"]) => {
      const fx = await createSyntheticFixture({ listener });
      t.after(() => fx.cleanup());
      const outcome = await prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
      const diff = await readPrivateJSON<Web2UpgradeReviewDiff>(outcome.outputPaths.reviewDiffFile);
      const recorded = releaseBuildInputsDigest(await readFile(fx.primaryBuild.buildInputsFile, "utf8"));
      // The digest that the release build wrote and that the approver signed for.
      assert.equal(diff.reproducibleBuild.normalizedBuildInputsDigest, recorded);
      return recorded;
    };
    const without = await prepare(undefined);
    const first = await prepare({ candidate: "listed" });
    assert.notEqual(first, without);
    assert.equal(await prepare({ prior: true, candidate: "listed" }), first);
  });

  it("refuses a release whose ENS page files differ from its build inputs", async (t) => {
    for (const candidate of ["changed", "unlisted", "empty"] as const) {
      const fx = await createSyntheticFixture({ listener: { candidate } });
      t.after(() => fx.cleanup());
      await assert.rejects(
        prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }),
        /web2_prepare_build_inputs_archive_mismatch/,
        candidate,
      );
    }
  });

  it("goes back to a release without the ENS page only on a site without an ENS name", async (t) => {
    const prepare = async (options: SyntheticFixtureOptions) => {
      const fx = await createSyntheticFixture({ listener: { prior: true }, ...options });
      t.after(() => fx.cleanup());
      return prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    };
    assert.ok((await prepare({})).planDigest);
    // The server could no longer pack or renew the page under the owner's name.
    await assert.rejects(
      prepare({ ensMirrorAdmissionFile: "/srv/pirate/ens-mirror-admission.json" }),
      /web2_prepare_listener_removed/,
    );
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

// How the owner's approval could go wrong:
// 1. the page hides a change, or describes one that is not in the signed target;
// 2. it accepts another account's signature, or one for another plan;
// 3. an approval for another generation, installation or plan is taken over;
// 4. a deadline, an unreachable chain or a moved installation is ignored;
// 5. a Docker client change rides along with a release, or without its record;
// 6. the saved approval is not the record that preparation accepts;
// 7. a release note is shown that the approved release does not contain;
// 8. an unsigned file (review, configuration, saved approval) is believed;
// 9. checking the upgrade again writes into the installation or leaves files.
describe("Web2 owner upgrade approval", () => {
  type Fixture = Awaited<ReturnType<typeof createSyntheticFixture>>;

  async function chain(t: { after(fn: () => unknown): void }) {
    const anvil = await startHostedAnvil({ chainId: 6343, initialTimestamp: Math.floor(BASE_TIME / 1000) - 30 });
    t.after(() => anvil.stop());
    return anvil.local;
  }

  async function open(fx: Fixture) {
    const outcome = await prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME });
    // The page runs from the installed release, so its database plan is on disk.
    await writePrivateFile(join(fx.candidateReleaseRoot, "migration-plan.json"), fx.candidateEntries.get("migration-plan.json")!.content);
    const directory = join(fx.root, "owner");
    await mkdir(directory, { mode: 0o700 });
    const [frontPort, innerPort] = await availablePorts(2);
    const cfg: Web2UpgradeApprovalConfiguration = {
      schema: "pirate.web2-upgrade-approval-page/1",
      prepareFile: fx.configFile,
      prepareSha256: sha256(await readFile(fx.configFile)),
      expectedTrustPublicKeySha256: canonicalPublicKeyIdentity(fx.approvalAuthority.trust),
      planDigest: outcome.planDigest,
      requestSha256: sha256(await readFile(outcome.outputPaths.signingRequestFile)),
      reviewSha256: sha256(await readFile(outcome.outputPaths.reviewDiffFile)),
      directory,
      frontPort: frontPort!,
      innerPort: innerPort!,
    };
    const request = await readPrivateJSON<Web2UpgradeSigningRequest>(outcome.outputPaths.signingRequestFile);
    return { cfg, outcome, request, approvalFile: join(directory, "owner-approval.json") };
  }

  const sign = (request: Web2UpgradeSigningRequest, account = CONTROLLER_ACCOUNT) =>
    account.signTypedData(request.controllerCommitmentTypedData as Parameters<typeof account.signTypedData>[0]);

  it("pairs the upgrade on the original address when the installed signing window only knows that address", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { cfg } = await open(fx);
    const dist = join(fx.root, "dist");
    await mkdir(dist, { mode: 0o700 });
    await writeFile(join(dist, "index.html"), "<title>page</title>");
    const legacy = "http://127.0.0.1:" + cfg.frontPort;
    const probes: string[] = [];
    const options = { now: () => BASE_TIME, dist, signingTransport: async (url: string, init: RequestInit) => {
      assert.equal(init.redirect, "error");
      probes.push(url);
      return new Response(null, new URL(url).searchParams.get("openerOrigin") === legacy
        ? { headers: { "content-type": "text/html" } } : { status: 404 });
    } };
    const page = await serveUpgradeApproval(cfg, options);
    t.after(() => page.close());
    assert.deepEqual(probes, ["http://localhost:" + cfg.frontPort, legacy].map(opener =>
      ORIGIN + "/operator-signing?openerOrigin=" + encodeURIComponent(opener)));
    assert.equal(page.origin, legacy);
    const access = await readFile(page.accessFile, "utf8");
    const code = /Private pairing code: (\S+)/.exec(access)![1]!;
    assert(access.includes("Then open " + legacy + "/#" + code));
    assert.equal((await pairBrowser(legacy, code)).status, 303);
  });

  it("shows the change in the paired browser and turns one owner signature into the record preparation accepts", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const client = await chain(t);
    const { cfg, request, approvalFile } = await open(fx);
    const dist = join(fx.root, "dist");
    await mkdir(dist, { mode: 0o700 });
    await writeFile(join(dist, "index.html"), "<title>page</title>");
    const options = { now: () => BASE_TIME, client, dist,
      signingTransport: async () => new Response(null, { headers: { "content-type": "text/html" } }) };
    const page = await serveUpgradeApproval(cfg, options);
    t.after(() => page.close());

    assert.equal((await lstat(page.accessFile)).mode & 0o777, 0o600);
    const access = await readFile(join(cfg.directory, OWNER_ACCESS_FILE), "utf8");
    const code = /Private pairing code: (\S+)/.exec(access)?.[1];
    assert.equal(page.origin, "http://localhost:" + cfg.frontPort);
    assert(access.includes("Then open " + page.origin + "/#" + code));
    assert(code && access.includes(`-L localhost:${cfg.frontPort}:127.0.0.1:${cfg.frontPort}`));
    for (const path of ["/api/upgrade/state", "/api/linux/state"]) assert.equal((await fetch(page.origin + path)).status, 403);
    const paired = await pairBrowser(page.origin, code);
    assert.equal(paired.headers.get("location"), "/?setup=web2-upgrade");
    const Cookie = paired.headers.get("set-cookie")!.split(";")[0]!;
    const lost = await fetch(page.origin + "/", { headers: { Cookie }, redirect: "manual" });
    assert.equal(lost.headers.get("location"), "/?setup=web2-upgrade");

    const shell = await fetch(page.origin + "/?setup=web2-upgrade", { headers: { Cookie } });
    assert.match(shell.headers.get("permissions-policy") ?? "", /publickey-credentials-get=.*account\.megaeth\.com/);
    assert.match(shell.headers.get("content-security-policy") ?? "", /frame-src https:\/\/\*\.megaeth\.com/);

    const { csrf, view } = (await (await fetch(page.origin + "/api/upgrade/state", { headers: { Cookie } })).json()) as { csrf: string; view: any };
    assert.equal(view.state, "review");
    assert.equal(view.address, ORIGIN);
    assert.equal(view.note, null);
    const row = (label: string) => view.changes.find((r: { label: string }) => r.label === label)?.text;
    assert.equal(row("Version"), `${GEN1_SOURCE_HEAD.slice(0, 12)} → ${GEN2_SOURCE_HEAD.slice(0, 12)}`);
    assert.equal(row("Program image"), `${"a".repeat(12)} → ${"b".repeat(12)}`);
    assert.equal(row("Installation"), "1 → 2");
    assert.equal(row("Docker"), undefined);
    assert(view.unchanged.includes("The server’s Docker program"));
    assert.equal(view.reviewer.releaseId, fx.approvalBody.releaseId);
    assert.equal(view.approveBeforeMs, fx.approvalBody.restartDeadlineAt);
    assert.deepEqual(view.signing.data, request.controllerCommitmentTypedData);

    const send = (signature: string, token = csrf, planDigest = cfg.planDigest) => fetch(page.origin + "/api/upgrade/approve", {
      method: "POST",
      headers: { Cookie, Origin: page.origin, "Content-Type": "application/json", "X-Wizard-Token": token },
      body: JSON.stringify({ planDigest, requestDigest: view.signing.requestDigest, signature }),
    });
    const good = await sign(request);
    assert.equal((await send(good, "0".repeat(64))).status, 403);
    assert.equal(((await (await send(good, csrf, "0".repeat(64))).json()) as { code?: string }).code, "web2_upgrade_approval_review_changed");
    const stranger = await send(await sign(request, OPERATOR_ACCOUNT));
    assert.equal(stranger.status, 403);
    assert.equal(((await stranger.json()) as { code?: string }).code, "web2_upgrade_approval_signature_invalid");
    await assert.rejects(lstat(approvalFile), { code: "ENOENT" });
    await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), /web2_upgrade_approval_missing/);

    const accepted = await send(good);
    assert.equal(accepted.status, 200);
    assert.equal(((await accepted.json()) as { view: { state: string } }).view.state, "approved");
    await page.done;
    const envelope = await verifyOwnerUpgradeApproval(cfg, options);
    assert.equal(envelope.commitment.controllerSignature, good);
    assert.equal(envelope.expiresAt, fx.approvalBody.restartDeadlineAt);

    const controllerApprovalFile = join(fx.root, "owner-commitment.json");
    await writePrivateFile(controllerApprovalFile, JSON.stringify(envelope.commitment));
    const secondFile = join(fx.root, "second-config.json");
    await writePrivateFile(secondFile, JSON.stringify({
      ...fx.config, signedInputs: { controllerApprovalFile }, outputs: { outputDirectory: join(fx.root, "second") },
    }));
    const second = await prepareWeb2UpgradeCandidate(secondFile, { now: () => BASE_TIME });
    assert.equal(second.planDigest, cfg.planDigest);
    assert(!second.missingSignatures.includes("controllerApproval"));
  });

  it("prepares a shipped release under its digest alone, and shows that digest and the version", async (t) => {
    const fx = await createSyntheticFixture({ appendMigration: true });
    t.after(() => fx.cleanup());
    const { approval: _approval, primaryBuild, pairedBuild: _paired, ...rest } = fx.config;
    const shipped = await shipRelease(join(fx.root, "shipment"), {
      ...primaryBuild, sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE, imageId: CANDIDATE_IMAGE_ID,
      root: fx.candidateReleaseRoot, fileModesDigest: fx.approvalBody.fileModesDigest, lockfiles: fx.approvalBody.lockfiles,
    });
    const restartDeadlineAt = BASE_TIME + 60_000;
    const configured = (change: object = {}) => ({ ...rest, release: { ...shipped, restartDeadlineAt }, ...change });
    let runs = 0;
    const refused = async (change: object, code: RegExp) => {
      const file = join(fx.root, `refused-${++runs}.json`), outputDirectory = join(fx.root, `refused-${runs}`);
      await writePrivateFile(file, JSON.stringify(configured({ outputs: { outputDirectory }, ...change })));
      await assert.rejects(prepareWeb2UpgradeCandidate(file, { now: () => BASE_TIME }), code);
      await assert.rejects(lstat(outputDirectory), { code: "ENOENT" });
    };
    await refused({ release: { ...shipped, restartDeadlineAt, shipmentSha256: "0".repeat(64) } }, /web2_prepare_shipment_digest_mismatch/);
    await refused({ release: { ...shipped, restartDeadlineAt: BASE_TIME } }, /web2_prepare_approval_restart_deadline_expired/);
    await refused({ candidate: { ...rest.candidate, imageId: "sha256:" + "0".repeat(64) } }, /web2_prepare_approval_image_mismatch/);
    // Anything but the version still needs an approval of its own.
    await refused({ candidate: { ...rest.candidate, maintenanceIntervalSeconds: 60 } }, /./);
    await refused({ candidate: { ...rest.candidate, dockerSha256: "0".repeat(64) } }, /./);
    const archive = join(shipped.directory, "release-primary.tar"), whole = await readFile(archive);
    await writePrivateFile(archive, buildDeterministicTar([{ path: "release/other", content: Buffer.from("x"), mode: 0o444 }], false));
    await refused({}, /web2_prepare_/);
    await writePrivateFile(archive, whole);

    await writePrivateFile(fx.configFile, JSON.stringify(configured()));
    const { cfg: approvedPage, request, outcome } = await open(fx);
    assert.equal(outcome.targetGeneration, outcome.priorGeneration + 1);
    assert.equal(request.shipmentSha256, shipped.shipmentSha256);
    assert.equal(request.requiredSigners.releaseApproval, undefined);
    const { expectedTrustPublicKeySha256: _key, ...page } = approvedPage;
    const cfg = { ...page, shipmentSha256: shipped.shipmentSha256 };
    const { view } = await loadUpgradeReview(cfg, () => BASE_TIME);
    assert.deepEqual(view.release, { version: GEN2_SOURCE_HEAD.slice(0, 12), digest: shipped.shipmentSha256 });
    assert.equal(view.reviewer, undefined);
    assert.equal(view.approveBeforeMs, restartDeadlineAt);
    await assert.rejects(loadUpgradeReview({ ...cfg, shipmentSha256: "0".repeat(64) }, () => BASE_TIME), /web2_upgrade_approval_release_digest_mismatch/);
    await assert.rejects(loadUpgradeReview(cfg, () => restartDeadlineAt), /web2_upgrade_approval_expired/);
  });

  // A page proposal is neither an addition nor permission to publish. A stale
  // journal, changed bytes, an ordinary approval or a replay must not move it.
  it("reviews an installed ENS page replacement and a separate return through the shipped update", async t => {
    const issuer = makeEd25519Anchor("host-issuer-1");
    const pair = await builtPages(t, issuer, INSTALLATION_ID, ORIGIN, COMMUNITY_ID);
    const a = await pair.build(GEN1_SOURCE_HEAD), b = await pair.build(GEN2_SOURCE_HEAD);
    assert.notEqual(a.rootCid, b.rootCid);
    const { act, provider } = pair.session(a.rootCid);
    const { writes } = provider;
    const journal = () => readFile(pair.journal, "utf8");
    const selections = Array.from({ length: 15 }, (_, i) =>
      CID.createV1(0x70, createDigest(0x12, Buffer.from(sha256("selection-" + i), "hex"))).toString());
    const almostFull = [a.rootCid, ...selections.slice(0, 14)], full = [...almostFull, b.rootCid];
    const site = async (current: typeof a, prior?: Web2RuntimeBindingPolicy, listed = almostFull, candidate = b) => {
      const fx = await createSyntheticFixture({ publicPorts: true, priorGeneration: prior?.generation ?? 2,
        listener: { prior: true, candidate: "listed" }, pages: { issuer, current, shipped: candidate, prior, listed } });
      t.after(() => fx.cleanup());
      const { approval: _approval, primaryBuild, pairedBuild: _paired, signingAdmissionsFile: _admissions, ...rest } = fx.config;
      const shipped = await shipRelease(join(fx.root, "shipment"), {
        ...primaryBuild, sourceHead: candidate.body.receipt.sourceCommit, sourceTree: CANDIDATE_TREE, imageId: CANDIDATE_IMAGE_ID,
        root: fx.candidateReleaseRoot, fileModesDigest: fx.approvalBody.fileModesDigest, lockfiles: fx.approvalBody.lockfiles,
      });
      const path = join(fx.root, "wizard-data/ens-mirror/web2-ens-mirror-original.json");
      const sync = async () => writePrivateFile(path, await journal());
      let n = 0;
      const config = (change: object) => ({ ...rest, candidate: { ...rest.candidate, ...change },
        outputs: { outputDirectory: join(fx.root, "out-" + ++n) }, release: { ...shipped, restartDeadlineAt: BASE_TIME + 600_000 } });
      const refuse = async (change: object, reason = /web2_.*ens/) => {
        const row = config(change);
        await writePrivateFile(fx.configFile, JSON.stringify(row));
        await assert.rejects(prepareWeb2UpgradeCandidate(fx.configFile, { now: () => BASE_TIME }), reason);
        await assert.rejects(lstat(row.outputs.outputDirectory), { code: "ENOENT" });
      };
      const command = async (option: string, plainPlan?: string) => {
        const { stdout } = await execFileAsync("/usr/bin/python3", ["-I", "-B", "test/fixtures/ens-page-command.py",
          process.execPath, JSON.stringify({ current: rest.serviceConfigurationFile, installationId: INSTALLATION_ID,
            communityId: COMMUNITY_ID, origin: ORIGIN, handoff: !!plainPlan, plainPlan, release: fx.candidateReleaseRoot, file: candidate.file }), option]);
        return JSON.parse(stdout);
      };
      const approve = async (change: object, oldPlan?: string) => {
        await writePrivateFile(fx.configFile, JSON.stringify(config(change)));
        const { cfg: { expectedTrustPublicKeySha256: _pin, ...page }, outcome, request } = await open(fx);
        if (oldPlan) await assert.rejects(loadUpgradeReview({ ...page, planDigest: oldPlan,
          shipmentSha256: shipped.shipmentSha256 }, () => BASE_TIME), /web2_upgrade_approval_review_changed/);
        const { view } = await loadUpgradeReview({ ...page, shipmentSha256: shipped.shipmentSha256 }, () => BASE_TIME);
        const op = await readPrivateJSON<Web2UpgradeOperationConfiguration>(outcome.outputPaths.operationConfigFile);
        const diff = await readPrivateJSON<Web2UpgradeReviewDiff>(outcome.outputPaths.reviewDiffFile);
        assert.equal(diff.addedNames, undefined);
        return { view, request, op };
      };
      return { fx, path, sync, refuse, command, approve, config };
    };
    const s = await site(a), prior = s.fx.priorPolicyBody;
    assert.equal(await act({ ...prior, generation: 1 }, a, "publish"), "published");
    assert.equal(await act(prior, a, "renew"), "renewed");
    const admission = { file: b.file, sha256: b.sha256 };
    const replacement = { action: "replace", ...admission };
    const proposal = { ensPageChange: replacement };
    // Even with two valid built pages, a normal addition is still refused.
    await s.sync();
    await writePrivateFile(s.fx.configFile, JSON.stringify(s.config({ ensMirrorAdmission: admission })));
    await assert.rejects(execFileAsync(process.execPath, [PREPARE_CLI_SCRIPT, "--config", s.fx.configFile]),
      { stderr: /web2_prepare_ens_name_installed/ });
    const ordinary = s.config({});
    await writePrivateFile(s.fx.configFile, JSON.stringify(ordinary));
    const plain = await prepareWeb2UpgradeCandidate(s.fx.configFile, { now: () => BASE_TIME });
    const unchanged = await readPrivateJSON<Web2UpgradeSigningRequest>(plain.outputPaths.signingRequestFile);
    assert.equal(unchanged.successorPolicyBody.ensMirrorAdmissionSha256, a.sha256);
    assert.equal(await act(unchanged.successorPolicyBody, a, "renew"), "renewed");
    await s.sync();
    const published = JSON.parse(await journal());
    for (const changed of [{ publicationPin: "0".repeat(64) }, { targetConflict: true },
      { published: { ...published.published, rootCid: b.rootCid } }, { ens: "different.eth" }]) {
      await writePrivateFile(s.path, JSON.stringify({ ...published, ...changed }));
      await s.refuse(proposal);
    }
    await rm(s.path);
    await s.refuse(proposal);
    await s.sync();
    for (const change of [{ action: "previous" }, { sha256: "0".repeat(64) }, { file: a.file, sha256: a.sha256 }])
      await s.refuse({ ensPageChange: { ...replacement, ...change } });
    for (const path of [a.file, b.file, a.body.carFile, b.body.carFile]) {
      const saved = await readFile(path);
      await writeFile(path, Buffer.concat([saved, Buffer.from(" ")]));
      await s.refuse(proposal);
      await writeFile(path, saved);
    }
    for (const change of [{ installationId: "other" }, { ensConfig: { ...b.body.ensConfig, keyLabel: "another" } },
      { receipt: { ...b.body.receipt, expectedCommunityId: "0x" + "9".repeat(64) } }]) {
      const saved = await readFile(b.file);
      const other = JSON.stringify(signRecord({ ...b.body, ...change }, issuer.trust, issuer.privateKey));
      await writeFile(b.file, other);
      await s.refuse({ ensPageChange: { ...replacement, sha256: sha256(other) } });
      await writeFile(b.file, saved);
    }
    // A seventeenth distinct root would displace a selection. Refuse before
    // review, then reopen and renew the original selection unchanged.
    const capacity = await site(a, undefined, [a.rootCid, ...selections]);
    await capacity.sync();
    const snapshot = await journal();
    await assert.rejects(capacity.command("--update-ens-page"), { stderr: /web2_upgrade_ens_mirrors_full/ });
    await capacity.refuse(proposal, /web2_upgrade_ens_mirrors_full/);
    assert.equal(await journal(), snapshot);
    assert.equal(await readFile(capacity.path, "utf8"), snapshot);
    assert.equal(await act(capacity.fx.priorPolicyBody, a, "renew"), "renewed");
    assert.deepEqual(extractConfiguredMirrors(capacity.fx.priorPolicyBody.graph), [a.rootCid, ...selections]);
    await s.sync();
    const chosen = await s.command("--update-ens-page");
    await t.test("a plain predecessor check hands the same release a fresh page choice", async () => {
      assert.deepEqual(await s.command("--update-ens-page", plain.planDigest), proposal);
    });
    assert.deepEqual(chosen, proposal);
    const next = await s.approve(chosen, plain.planDigest);
    assert.notEqual(next.request.targetDigest, unchanged.targetDigest);
    assert.notDeepEqual(next.request.controllerCommitmentTypedData, unchanged.controllerCommitmentTypedData);
    assert.equal(next.op.ensMirrorAdmissionFile, b.file);
    assert.match(next.view.changes.find(row => row.label === "ENS page")!.text, /community-test\.eth.*Publish/);
    for (const value of [a.sha256, b.sha256, a.rootCid, b.rootCid, ipns])
      assert(next.view.details.some(row => row.text === value), value);
    const active = next.request.successorPolicyBody;
    assert.equal(active.ensMirrorAdmissionSha256, b.sha256);
    assert.deepEqual(extractConfiguredMirrors(active.graph), full);
    assert.equal(await act(active, b, "renew"), "renewed");
    await assert.rejects(act(active, b, "refuse"), /confirmation_required/);
    await assert.rejects(act(active, b, "publish", [b.rootCid]), /list_both_pages/);
    assert.deepEqual(writes, Array(5).fill("/ipfs/" + a.rootCid));
    // An independent decision at the same point. B was installed, never published.
    await t.test("stay on A with a fresh review before publishing B", async () => {
      const stay = await site(b, active);
      await stay.sync();
      await stay.refuse(proposal);
      const keep = await stay.command("--previous-ens-page");
      assert.deepEqual(keep, { ensPageChange: { action: "previous", file: a.file, sha256: a.sha256 } });
      const review = await stay.approve(keep, next.request.planDigest);
      assert.match(review.view.changes.find(row => row.label === "ENS page")!.text, /Keep.*published/);
      const kept = review.request.successorPolicyBody;
      assert.equal(kept.ensMirrorAdmissionSha256, a.sha256);
      assert.deepEqual(extractConfiguredMirrors(kept.graph), full);
      await writePrivateFile(join(dirname(stay.path), "filebase-ipns.token"), "invented-token");
      const choice = pair.session(a.rootCid, dirname(dirname(stay.path)), provider);
      assert.equal(await choice.act(kept, a, "renew"), "renewed");
      assert.deepEqual(choice.provider.writes, Array(6).fill("/ipfs/" + a.rootCid));
      assert.equal(JSON.parse(await readFile(stay.path, "utf8")).published.ipns, ipns);
    });

    // A third target before dispatch is a hold, with no reservation for B.
    provider.importPage(selections[0]!);
    provider.restore();
    assert.equal(await act(active, b, "publish"), "unavailable");
    const held = await journal();
    assert.equal(JSON.parse(held).targetConflict, true);
    assert.equal(JSON.parse(held).transition, undefined);
    const back = await site(b, active);
    await back.sync();
    await assert.rejects(back.command("--previous-ens-page"), { stderr: /web2_upgrade_ens_page_changed/ });
    provider.changeTarget();
    assert.equal(await act(active, b, "renew"), "skipped");
    await assert.rejects(act(active, b, "publish"), /unconfirmed/);
    const selection = { communityId: COMMUNITY_ID, origin: ORIGIN };
    const confirm = await act(active, b, async setup => {
      const view = await setup.read(selection);
      assert.equal(view.targetIssue, "prior-update");
      const input = ensPageState(view)?.publishInput;
      assert.equal(input?.expectedRootCid, a.rootCid);
      assert.equal(input?.expectedCarSha256, a.body.receipt.carSha256);
      // A stale click after the view was read must check the target again.
      provider.restore();
      await assert.rejects(setup.act("ens-publish", { ...input }, selection), /unconfirmed/);
      provider.changeTarget();
      return JSON.stringify(input);
    });
    const confirmA = (listed = full) => act(active, b, async setup =>
      (await setup.act("ens-publish", JSON.parse(confirm), selection)).state, listed);
    await assert.rejects(confirmA([b.rootCid]), /list_both_pages/);
    await assert.rejects(confirmA([a.rootCid]), /list_both_pages/);
    provider.fault.unresolved = true;
    await assert.rejects(confirmA(), /unconfirmed/);
    provider.fault.unresolved = false;
    provider.fault.missingKey = true;
    await assert.rejects(confirmA(), /unconfirmed/);
    provider.fault.missingKey = false;
    provider.restore();
    await assert.rejects(confirmA(), /unconfirmed/);
    provider.changeTarget();
    const send = provider.fetcher;
    provider.fetcher = async (request, init) =>
      new URL(request instanceof Request ? request.url : request).pathname.endsWith("/pin/ls")
        ? Response.json({ Keys: {} }) : send(request, init);
    await assert.rejects(confirmA(), /unconfirmed/);
    provider.fetcher = send;
    const original = await readFile(a.body.carFile);
    await writeFile(a.body.carFile, "changed");
    await assert.rejects(confirmA(), /unconfirmed|verify_published_admission/);
    await writeFile(a.body.carFile, original);
    assert.equal(await journal(), held);
    assert.equal(await confirmA(), "confirmed");
    assert.deepEqual(JSON.parse(await journal()).published, JSON.parse(held).published);
    assert.deepEqual(writes, Array(6).fill("/ipfs/" + a.rootCid));
    assert.equal(await act(active, b, "renew"), "renewed");
    assert.deepEqual(writes, Array(7).fill("/ipfs/" + a.rootCid));
    provider.dropReply();
    await assert.rejects(act(active, b, "publish"), /ens_mirror_write_unconfirmed_check_provider/);
    assert.equal(JSON.parse(await journal()).transition.pending, true);
    assert.equal(provider.target(), "/ipfs/" + b.rootCid);
    assert.equal(await act(active, b, "renew"), "skipped");
    await assert.rejects(confirmA(), /unconfirmed/);
    await back.sync();
    await assert.rejects(back.command("--previous-ens-page"), { stderr: /web2_upgrade_ens_page_changed/ });
    assert.equal(writes.length, 8);
    assert.equal(await act(active, b, "publish"), "published");
    assert.equal(await act(active, b, "renew"), "renewed");
    await back.sync();
    await back.refuse(proposal);
    const previous = await back.command("--previous-ens-page");
    assert.deepEqual(previous, { ensPageChange: { action: "previous", file: a.file, sha256: a.sha256 } });
    const reverse = await back.approve(previous);
    assert.match(reverse.view.changes.find(row => row.label === "ENS page")!.text, /previous/);
    const returned = reverse.request.successorPolicyBody;
    assert.equal(reverse.op.ensMirrorAdmissionFile, a.file);
    assert.equal(returned.ensMirrorAdmissionSha256, a.sha256);
    assert.deepEqual(extractConfiguredMirrors(returned.graph), full);
    assert.equal(await act(returned, a, "renew"), "renewed");
    assert.equal(provider.target(), "/ipfs/" + b.rootCid);
    const settings = async (installation: Awaited<ReturnType<typeof site>>, policy: Web2RuntimeBindingPolicy,
      page: typeof a, transport = provider) => {
      const folder = dirname(installation.path);
      await writePrivateFile(join(folder, "filebase-ipns.token"), "invented-token");
      const { act: openPage } = pair.session(b.rootCid, dirname(folder), transport);
      const saved = () => readFile(installation.path, "utf8").then(raw => JSON.parse(raw));
      const point = (root: string) => { transport.importPage(root); transport.restore(); };
      const click = () => openPage(policy, page, async setup => {
        const model = ensPageState(await setup.read(selection));
        assert.equal(model?.blocked, undefined);
        assert.equal(model?.publishInput?.expectedRootCid, b.rootCid);
        assert.equal(model?.publishInput?.expectedCarSha256, b.body.receipt.carSha256);
        return JSON.stringify(model?.publishInput);
      });
      const submit = (input: string, listed = extractConfiguredMirrors(policy.graph)) => openPage(policy, page,
        async setup => (await setup.act("ens-publish", JSON.parse(input), selection)).state, listed);
      const refuse = () => assert.rejects(installation.command("--previous-ens-page"),
        { stderr: /web2_upgrade_ens_page_changed/ });
      const renew = () => openPage(policy, page, "renew");
      const confirmOnly = async () => {
        const before = await saved(), count = transport.writes.length;
        point(selections[0]!);
        assert.equal(await renew(), "skipped");
        point(b.rootCid);
        const confirm = await click();
        assert.equal(await submit(confirm), "confirmed");
        assert.deepEqual((await saved()).published, before.published);
        assert.deepEqual((await saved()).transition, before.transition);
        assert.deepEqual((await saved()).renewal, before.renewal);
        assert.equal(transport.writes.length, count);
        return confirm;
      };
      return { openPage, saved, point, click, submit, refuse, renew, confirmOnly };
    };

    await t.test("retry an older uncertain B while the reviewed return to A still waits", async () => {
      const waiting = await site(a, returned);
      await waiting.sync();
      const { openPage, saved, point, click, submit, refuse, renew, confirmOnly } = await settings(waiting, returned, a);
      const stale = await confirmOnly();
      provider.dropReply();
      assert.equal(await renew(), "failed");
      assert.equal(await renew(), "renewed");
      const before = await saved(), count = writes.length;
      assert.equal(before.pendingWrite.refreshed, true);
      // An older writer did not say whether this was only an observation.
      const legacy = { ...before, transition: { ...before.transition, pending: true } };
      await writePrivateFile(waiting.path, JSON.stringify(legacy));
      assert.equal(await renew(), "skipped");
      await refuse();
      await assert.rejects(submit(stale), /unconfirmed/);
      assert.deepEqual(await saved(), legacy);
      const retry = await click();
      assert.notEqual(retry, stale);
      await assert.rejects(submit(retry, [a.rootCid]));
      await assert.rejects(submit(retry, [b.rootCid]));
      for (const file of [a.file, b.file, a.body.carFile, b.body.carFile]) {
        const bytes = await readFile(file);
        await writeFile(file, "changed");
        try { await assert.rejects(submit(retry)); }
        finally { await writeFile(file, bytes); }
      }
      provider.fetcher = async (request, init) =>
        new URL(request instanceof Request ? request.url : request).pathname.endsWith("/pin/ls")
          ? Response.json({ Keys: {} }) : send(request, init);
      try { await assert.rejects(submit(retry)); }
      finally { provider.fetcher = send; }
      point(selections[0]!);
      try { await assert.rejects(submit(retry)); }
      finally { point(b.rootCid); }
      assert.equal(writes.length, count);
      assert.deepEqual(await saved(), legacy);
      provider.dropReply(false);
      await assert.rejects(submit(retry), /unconfirmed/);
      const lost = await saved();
      assert.equal(lost.pendingWrite.refreshed, undefined);
      assert.equal(lost.pendingWrite.startedAt, before.pendingWrite.startedAt);
      assert.deepEqual(lost.published, before.published);
      assert.equal(await renew(), "skipped");
      await refuse();
      assert.equal(await submit(await click()), "published");
      const recovered = await saved();
      assert.deepEqual(recovered.transition, before.transition);
      assert.equal(recovered.publicationPin, before.publicationPin);
      assert.equal(recovered.pendingWrite.refreshed, true);
      assert(recovered.published.publishedAt > before.published.publishedAt);
      await assert.rejects(submit(retry));
      await openPage(returned, a, async setup => {
        const view = await setup.read(selection);
        assert.equal(view.published?.rootCid, b.rootCid);
        assert.equal(ensPageState(view)?.publishInput?.expectedRootCid, a.rootCid);
        return "waiting";
      });
      assert.equal((await waiting.command("--previous-ens-page")).ensPageChange.file, b.file);
      assert.equal(await renew(), "renewed");
      assert((await saved()).renewal.lastSuccessAt > recovered.published.publishedAt);
      assert.deepEqual(writes.slice(count), Array(3).fill("/ipfs/" + b.rootCid));
    });

    const c = await pair.build("37".repeat(20));
    const flat = join(dirname(dirname(a.file)), "admission.json");
    const custom = join(dirname(dirname(flat)), "first-page.json");
    const retryAfterCancellation = async (a: typeof b, layout: string) => {
      assert.equal(a.body.ensConfig.ens, "community-test.eth");
      const start = await site(a, undefined, [a.rootCid]);
      const folder = dirname(start.path);
      await writePrivateFile(join(folder, "filebase-ipns.token"), "invented-token");
      const history = pair.session(a.rootCid, dirname(folder));
      assert.equal(await history.act(start.fx.priorPolicyBody, a, "publish"), "published");
      const live = (await start.approve(await start.command("--update-ens-page"))).request.successorPolicyBody;
      assert.equal(await history.act(live, b, "publish"), "published");
      const propose = await site(b, live, [], c);
      const publishedB = await readFile(start.path, "utf8");
      await writePrivateFile(propose.path, publishedB);
      const proposed = (await propose.approve(await propose.command("--update-ens-page"))).request.successorPolicyBody;
      const cancel = await site(c, proposed);
      await writePrivateFile(cancel.path, publishedB);
      const kept = (await cancel.approve(await cancel.command("--previous-ens-page"))).request.successorPolicyBody;
      assert.equal(kept.target.ensPageChange?.keepPublished, true);
      assert.equal(kept.target.ensPageChange?.from.rootCid, c.rootCid);
      assert.deepEqual(extractConfiguredMirrors(kept.graph), [a.rootCid, b.rootCid, c.rootCid]);
      const current = await site(b, kept);
      // The installed Settings directory survives both approvals.
      await cp(folder, dirname(current.path), { recursive: true });
      const transport = history.provider;
      const { openPage, saved, point, click, submit, refuse, renew, confirmOnly } = await settings(current, kept, b, transport);
      const before = await saved(), count = transport.writes.length;
      assert.equal(before.transition.from, a.rootCid);
      pair.advanceDays(2);
      transport.dropReply(layout !== "generated");
      await assert.rejects(submit(await click()), /unconfirmed/);
      assert.equal(await renew(), "skipped");
      await refuse();
      const retry = await click();
      assert.deepEqual(transport.writes.slice(count), ["/ipfs/" + b.rootCid]);
      const held = await saved();
      assert.equal(held.transition.pending, true);
      const original = await readFile(a.file);
      await rm(a.file);
      try {
        await assert.rejects(submit(retry));
        // Same signed body and root, different file digest.
        await writePrivateFile(a.file, Buffer.concat([original, Buffer.from(" ")]));
        await assert.rejects(submit(retry));
      } finally { await writePrivateFile(a.file, original); }
      assert.deepEqual(await saved(), held);
      assert.equal(transport.writes.length, count + 1);
      assert.equal(await submit(retry), "published");
      const recovered = await saved();
      assert.deepEqual(recovered.transition, before.transition);
      assert.equal(recovered.publicationPin, before.publicationPin);
      assert.equal(recovered.published.rootCid, b.rootCid);
      assert(recovered.published.publishedAt > before.published.publishedAt);
      assert.equal((await current.command("--previous-ens-page")).ensPageChange.file, c.file);
      await confirmOnly();
      assert.equal(await renew(), "renewed");
      assert((await saved()).renewal.lastSuccessAt > recovered.published.publishedAt);
      point(a.rootCid);
      assert.equal(await renew(), "skipped");
      const recover = await click();
      for (const file of [a.file, b.file, c.file, a.body.carFile, b.body.carFile, c.body.carFile]) {
        const bytes = await readFile(file);
        await writeFile(file, "changed");
        try { await assert.rejects(submit(recover)); }
        finally { await writeFile(file, bytes); }
      }
      for (const absent of [a, b, c]) {
        await assert.rejects(submit(recover, [a, b, c].filter(p => p !== absent).map(p => p.rootCid)));
      }
      point(c.rootCid);
      await assert.rejects(submit(recover));
      assert.deepEqual(transport.writes.slice(count), Array(3).fill("/ipfs/" + b.rootCid));
      point(a.rootCid);
      assert.equal(await submit(await click()), "published");
      assert.equal(transport.target(), "/ipfs/" + b.rootCid);
      assert.deepEqual(transport.writes.slice(count), Array(4).fill("/ipfs/" + b.rootCid));
      transport.dropReply();
      assert.equal(await renew(), "failed");
      assert.equal(await openPage(kept, b, async setup => (await setup.renewIfDue()).outcome), "backoff");
      assert.equal(transport.writes.length, count + 5);
      assert.equal(await renew(), "renewed");
      assert.deepEqual(transport.writes.slice(count), Array(6).fill("/ipfs/" + b.rootCid));

      // A pre-upgrade journal has no retained location. Only exact source bytes suffice.
      const legacy = await site(b, kept);
      await writePrivateFile(legacy.path, JSON.stringify(held));
      const older = await settings(legacy, kept, b, transport);
      if (layout === "custom") {
        await assert.rejects(older.submit(await older.click()));
        assert.deepEqual(await older.saved(), held);
        assert.equal(transport.writes.length, count + 6);
        await writePrivateFile(flat, original);
      }
      try { assert.equal(await older.submit(await older.click()), "published"); }
      finally { if (layout === "custom") await rm(flat); }
      assert.deepEqual(transport.writes.slice(count), Array(7).fill("/ipfs/" + b.rootCid));
    };
    for (const [layout, file] of [["generated", a.file], ["flat", flat], ["custom", custom]] as const) {
      await t.test("retry B after cancelling an unpublished C distinct from historical A, " + layout, async () => {
        if (file !== a.file) await rename(a.file, file);
        try { await retryAfterCancellation({ ...a, file }, layout); }
        finally { if (file !== a.file) await rename(file, a.file); }
      });
    }
    await t.test("confirm and renew B after cancelling the reviewed return to A", async cases => {
      const cancel = await site(a, returned);
      await cancel.sync();
      const keep = await cancel.command("--previous-ens-page");
      assert.deepEqual(keep, { ensPageChange: { action: "previous", file: b.file, sha256: b.sha256 } });
      const review = await cancel.approve(keep, reverse.request.planDigest);
      assert.match(review.view.changes.find(row => row.label === "ENS page")!.text, /Keep.*published/);
      const kept = review.request.successorPolicyBody;
      assert.equal(kept.target.ensPageChange?.keepPublished, true);
      assert.deepEqual(extractConfiguredMirrors(kept.graph), full);
      await writePrivateFile(join(dirname(cancel.path), "filebase-ipns.token"), "invented-token");
      const { act: reopen } = pair.session(b.rootCid, dirname(dirname(cancel.path)), provider);
      const saved = () => readFile(cancel.path, "utf8").then(raw => JSON.parse(raw));
      const point = (root: string) => { provider.importPage(root); provider.restore(); };
      const before = await saved(), count = writes.length;
      assert.equal(before.published.rootCid, b.rootCid);
      assert.equal(before.transition.pending, false);
      point(selections[0]!);
      assert.equal(await reopen(kept, b, "renew"), "skipped");
      assert.equal((await saved()).transition.pending, true);
      point(b.rootCid);
      assert.equal(await reopen(kept, b, "renew"), "skipped");
      const input = await reopen(kept, b, async setup => {
        const click = ensPageState(await setup.read(selection))?.publishInput;
        assert.equal(click?.expectedRootCid, b.rootCid);
        assert.equal(click?.expectedCarSha256, b.body.receipt.carSha256);
        return JSON.stringify(click);
      });
      assert.equal((await saved()).transition.pending, true);
      const confirmB = (listed = full) => reopen(kept, b, async setup =>
        (await setup.act("ens-publish", JSON.parse(input), selection)).state, listed);
      assert.equal(await confirmB(), "confirmed");
      const confirmed = await saved();
      assert.deepEqual(confirmed.transition, before.transition);
      assert.deepEqual(confirmed.published, before.published);
      assert.deepEqual(confirmed.renewal, before.renewal);
      assert.equal(writes.length, count);
      assert.equal(await reopen(kept, b, "renew"), "renewed");
      const renewed = await saved();
      assert.equal(renewed.published.rootCid, b.rootCid);
      assert(renewed.published.publishedAt > before.published.publishedAt);
      assert.equal(renewed.renewal.lastSuccessAt, renewed.published.publishedAt);
      assert.deepEqual(writes.slice(count), ["/ipfs/" + b.rootCid]);

      // Lose a renewal reply before a second discrepancy. A stale Settings
      // click must recheck every input and cannot settle the reserved write.
      provider.dropReply();
      assert.equal(await reopen(kept, b, "renew"), "failed");
      const lost = await saved();
      assert.equal(lost.pendingWrite.rootCid, b.rootCid);
      assert.equal(lost.pendingWrite.refreshed, undefined);
      assert.equal(writes.length, count + 2);
      point(selections[0]!);
      assert.equal(await reopen(kept, b, "renew"), "skipped");
      const pending = await saved();
      point(b.rootCid);
      await reopen(kept, b, async setup => {
        const click = ensPageState(await setup.read(selection))?.publishInput;
        assert.deepEqual(click, JSON.parse(input));
        const attempt = () => setup.act("ens-publish", { ...click }, selection);
        point(selections[0]!);
        await assert.rejects(attempt(), /unconfirmed/);
        point(b.rootCid);
        for (const path of [a.file, b.file, a.body.carFile, b.body.carFile]) {
          const bytes = await readFile(path);
          await writeFile(path, "changed");
          try { await assert.rejects(attempt(), /unconfirmed/); }
          finally { await writeFile(path, bytes); }
        }
        return "held";
      });
      await assert.rejects(confirmB([a.rootCid]), /list_both_pages/);
      await assert.rejects(confirmB([b.rootCid]), /list_both_pages/);
      provider.fetcher = async (request, init) =>
        new URL(request instanceof Request ? request.url : request).pathname.endsWith("/pin/ls")
          ? Response.json({ Keys: {} }) : send(request, init);
      try { await assert.rejects(confirmB(), /unconfirmed/); }
      finally { provider.fetcher = send; }
      assert.deepEqual(await saved(), pending);
      const wrong = { ...pending, transition: { ...pending.transition, fromPin: "0".repeat(64) } };
      await writePrivateFile(cancel.path, JSON.stringify(wrong));
      await assert.rejects(confirmB(), /unconfirmed/);
      assert.deepEqual(await saved(), wrong);
      await writePrivateFile(cancel.path, JSON.stringify(pending));
      assert.equal(await confirmB(), "confirmed");
      const heldWrite = await saved();
      assert.deepEqual(heldWrite.pendingWrite, lost.pendingWrite);
      assert.deepEqual(heldWrite.renewal, lost.renewal);
      assert.deepEqual(heldWrite.published, lost.published);
      assert.equal(writes.length, count + 2);
      assert.equal(await reopen(kept, b, "renew"), "renewed");
      assert.deepEqual((await saved()).pendingWrite, { ...lost.pendingWrite, refreshed: true });
      assert.deepEqual(writes.slice(count), Array(3).fill("/ipfs/" + b.rootCid));

      // Start each history from the same approved cancellation. The command
      // and Settings must read the same installed journal after each restart.
      const installed = await site(b, kept);
      const folder = dirname(installed.path);
      await writePrivateFile(join(folder, "filebase-ipns.token"), "invented-token");
      const { act: openB } = pair.session(b.rootCid, dirname(folder), provider);
      const reset = async () => {
        point(b.rootCid);
        await writePrivateFile(installed.path, JSON.stringify(before));
      };
      const journalB = () => readFile(installed.path, "utf8").then(raw => JSON.parse(raw));
      const refuseReturn = () => assert.rejects(installed.command("--previous-ens-page"),
        { stderr: /web2_upgrade_ens_page_changed/ });
      const publishB = () => openB(kept, b, async setup => {
        const view = ensPageState(await setup.read(selection));
        assert.equal(view?.blocked, undefined);
        assert.equal(view?.publishInput?.expectedRootCid, b.rootCid);
        assert.equal(view?.publishInput?.expectedWaitingRootCid, undefined);
        return (await setup.act("ens-publish", { ...view?.publishInput }, selection)).state;
      });

      for (const refreshed of [false, true]) {
        await cases.test("lost manual B reply with " + (refreshed ? "a refreshed" : "no") + " reservation", async () => {
          await reset();
          if (refreshed) {
            provider.dropReply();
            assert.equal(await openB(kept, b, "renew"), "failed");
            assert.equal(await openB(kept, b, "renew"), "renewed");
          }
          const prior = await journalB(), start = writes.length;
          if (refreshed) assert.equal(prior.pendingWrite.refreshed, true);
          else assert.equal(prior.pendingWrite, undefined);
          pair.advanceDays(2);
          provider.dropReply(false);
          await assert.rejects(publishB(), /unconfirmed/);
          assert.equal(provider.target(), "/ipfs/" + b.rootCid);
          assert.deepEqual(writes.slice(start), ["/ipfs/" + b.rootCid]);
          await refuseReturn();
          const checkHold = async () => {
            await openB(kept, b, async setup => {
              const click = ensPageState(await setup.read(selection))?.publishInput;
              assert.equal(click?.expectedRootCid, b.rootCid);
              const confirm = () => setup.act("ens-publish", JSON.parse(input), selection);
              if (click?.expectedWaitingRootCid) assert.equal((await confirm()).state, "confirmed");
              else await assert.rejects(confirm(), /unconfirmed/);
              return "checked";
            });
            await refuseReturn();
            assert.deepEqual((await journalB()).published, prior.published);
            assert.deepEqual((await journalB()).renewal, prior.renewal);
          };
          await checkHold();
          assert.equal(await openB(kept, b, "renew"), "skipped");
          const lost = await journalB();
          assert.equal(lost.pendingWrite.rootCid, b.rootCid);
          assert.equal(lost.pendingWrite.refreshed, undefined);
          assert.equal(writes.length, start + 1);
          assert.equal(await publishB(), "published");
          assert.deepEqual(writes.slice(start), Array(2).fill("/ipfs/" + b.rootCid));
          assert.deepEqual((await journalB()).pendingWrite, { ...lost.pendingWrite, refreshed: true });
          assert.deepEqual(await installed.command("--previous-ens-page"), previous);

          // Older writers left only the pending bit, even after dispatch.
          await writePrivateFile(installed.path, JSON.stringify({
            ...prior, transition: { ...prior.transition, pending: true },
          }));
          await checkHold();
          assert.equal(writes.length, start + 2);
          assert.equal(await publishB(), "published");
          assert.deepEqual(await installed.command("--previous-ens-page"), previous);
        });
      }

      await cases.test("recover retained B explicitly when A returns after cancellation", async () => {
        await reset();
        const start = writes.length;
        point(a.rootCid);
        assert.equal(await openB(kept, b, "renew"), "skipped");
        const retry = await openB(kept, b, async setup => {
          const view = await setup.read(selection);
          assert.equal(view.targetIssue, "previous");
          const page = ensPageState(view);
          assert.equal(page?.blocked, undefined);
          assert.equal(page?.publishInput?.expectedRootCid, b.rootCid);
          assert.equal(page?.publishInput?.expectedWaitingRootCid, undefined);
          point(selections[0]!);
          await assert.rejects(setup.act("ens-publish", { ...page?.publishInput }, selection));
          assert.equal(provider.target(), "/ipfs/" + selections[0]);
          point(a.rootCid);
          return JSON.stringify(page?.publishInput);
        });
        const attempt = (listed = full) => openB(kept, b, async setup =>
          (await setup.act("ens-publish", JSON.parse(retry), selection)).state, listed);
        await refuseReturn();
        assert.equal(writes.length, start);
        assert.equal(await attempt(), "published");
        const restored = await journalB();
        assert.equal(provider.target(), "/ipfs/" + b.rootCid);
        assert.deepEqual(restored.transition, before.transition);
        assert.equal(restored.publicationPin, before.publicationPin);
        assert.equal(restored.published.rootCid, b.rootCid);
        assert(restored.published.publishedAt > before.published.publishedAt);
        await openB(kept, b, async setup => {
          const view = await setup.read(selection);
          assert.equal(view.targetIssue, undefined);
          assert.equal(view.published?.publishedAt, restored.published.publishedAt);
          assert.equal(ensPageState(view)?.blocked, undefined);
          return "reopened";
        });
        assert.equal(await openB(kept, b, "renew"), "renewed");
        assert((await journalB()).renewal.lastSuccessAt > restored.published.publishedAt);
        assert.deepEqual(writes.slice(start), Array(2).fill("/ipfs/" + b.rootCid));

        point(a.rootCid);
        assert.equal(await openB(kept, b, "renew"), "skipped");
        await assert.rejects(attempt([a.rootCid]), /list_both_pages/);
        await assert.rejects(attempt([b.rootCid]), /list_both_pages/);
        const held = await journalB();
        const choice = kept.target.ensPageChange!;
        for (const change of [
          { ...choice, keepPublished: undefined },
          { ...choice, publicationPin: "0".repeat(64) },
          { ...choice, from: { ...choice.from, rootCid: selections[0]! } },
          { ...choice, to: { ...choice.to, sourceCommit: a.body.receipt.sourceCommit } },
        ]) {
          await assert.rejects(openB({ ...kept, target: { ...kept.target, ensPageChange: change } }, b,
            async setup => (await setup.act("ens-publish", JSON.parse(retry), selection)).state));
        }
        for (const path of [a.file, b.file, a.body.carFile, b.body.carFile]) {
          const bytes = await readFile(path);
          await writeFile(path, "changed");
          try { await assert.rejects(attempt()); }
          finally { await writeFile(path, bytes); }
        }
        assert.deepEqual(await journalB(), held);
        await writePrivateFile(installed.path, JSON.stringify({
          ...held, transition: { ...held.transition, fromPin: "0".repeat(64) },
        }));
        await assert.rejects(attempt());
        assert.equal(writes.length, start + 2);
        point(b.rootCid);
      });
    });
    assert.equal(await act(returned, a, "publish"), "published");
    assert.equal(await act(returned, a, "renew"), "renewed");
    assert.equal(provider.target(), "/ipfs/" + a.rootCid);
    assert.equal(JSON.parse(await journal()).published.ipns, ipns);
    assert(!provider.calls.includes("key/gen"));
  });

  // How adding a name could go wrong:
  // 1. the signed policy, the switch or the owner's page leaves a name out, or names another one;
  // 2. a page of another release, site or community, or changed bytes, are signed;
  // 3. a certificate that cannot serve is signed;
  // 4. an upgrade replaces the name that a site already has;
  // 5. an upgrade without names changes.
  it("adds a Handshake name and an ENS name to a running site under one approval", async (t) => {
    const outside = await mkdtemp(join(tmpdir(), "added-names-"));
    t.after(() => rm(outside, { recursive: true, force: true }));
    const hnsRedirect = await sharedLeaf(outside), other = await sharedLeaf(outside);
    const archive = "an invented archive", carFile = join(outside, "ens/site.car");
    await writePrivateFile(carFile, archive);
    const rootCid = CID.createV1(0x70, createDigest(0x12, Buffer.from(sha256(archive), "hex"))).toString();

    const site = async (options: SyntheticFixtureOptions = {}) => {
      const fx = await createSyntheticFixture({ publicPorts: true, ...options });
      t.after(() => fx.cleanup());
      // As community-upgrade writes it: a shipped release and no list of signing admissions.
      const { approval: _approval, primaryBuild, pairedBuild: _paired, signingAdmissionsFile: _admissions, ...rest } = fx.config;
      const shipped = await shipRelease(join(fx.root, "shipment"), {
        ...primaryBuild, sourceHead: GEN2_SOURCE_HEAD, sourceTree: CANDIDATE_TREE, imageId: CANDIDATE_IMAGE_ID,
        root: fx.candidateReleaseRoot, fileModesDigest: fx.approvalBody.fileModesDigest, lockfiles: fx.approvalBody.lockfiles,
      });
      let runs = 0;
      const configured = (names: object, outputDirectory: string) =>
        ({ ...rest, candidate: { ...rest.candidate, ...names }, outputs: { outputDirectory }, release: { ...shipped, restartDeadlineAt: BASE_TIME + 60_000 } });
      const admission = async (change: { receipt?: object; body?: object } = {}) => {
        const file = join(outside, `ens/admission-${++runs}-${sha256(fx.root).slice(0, 8)}.json`);
        const text = JSON.stringify(signRecord({
          schema: "pirate.web2-ens-mirror-admission/1", installationId: INSTALLATION_ID, canonicalOrigin: ORIGIN,
          receipt: { schema: "pirate.listener-offline-check/1", canonicalOrigin: ORIGIN, expectedCommunityId: COMMUNITY_ID,
            sourceCommit: GEN2_SOURCE_HEAD, rootCid, carSha256: sha256(archive), releaseManifestSha256: "cd".repeat(32), ...change.receipt },
          carFile, ensConfig: { rpcUrl: "https://ethereum.example.test", keyLabel: "pirate-test", allowCreate: true, ens: "my-songs.eth" },
          ...change.body,
        }, fx.hostIssuer.trust, fx.hostIssuer.privateKey));
        await writePrivateFile(file, text);
        return { file, sha256: sha256(text) };
      };
      const refused = async (names: object, code: RegExp) => {
        const file = join(fx.root, `refused-${++runs}.json`), out = join(fx.root, `refused-${runs}`);
        await writePrivateFile(file, JSON.stringify(configured(names, out)));
        await assert.rejects(prepareWeb2UpgradeCandidate(file, { now: () => BASE_TIME }), code);
        await assert.rejects(lstat(out), { code: "ENOENT" });
      };
      const prepared = async (names: object) => {
        await writePrivateFile(fx.configFile, JSON.stringify(configured(names, rest.outputs.outputDirectory)));
        const { cfg: { expectedTrustPublicKeySha256: _key, ...page }, request, outcome } = await open(fx);
        const review = await readPrivateJSON<Web2UpgradeReviewDiff>(outcome.outputPaths.reviewDiffFile);
        const operation = await readPrivateJSON<Web2UpgradeOperationConfiguration>(outcome.outputPaths.operationConfigFile);
        const { view } = await loadUpgradeReview({ ...page, shipmentSha256: shipped.shipmentSha256 }, () => BASE_TIME);
        return { request, review, operation, view, text: (label: string) => view.changes.find((row) => row.label === label)?.text };
      };
      return { fx, admission, refused, prepared };
    };

    const s = await site(), ensMirrorAdmission = await s.admission();
    const both = await s.prepared({ hnsRedirect, ensMirrorAdmission });
    const next = both.request.successorPolicyBody;
    assert.deepEqual(next.ingress, { ...s.fx.priorPolicyBody.ingress, hnsRedirect });
    assert.equal(next.ensMirrorAdmissionSha256, ensMirrorAdmission.sha256);
    assert.deepEqual(next.graph.applicationBindings.find((row) => row.name === "COMMUNITY_MIRRORS_JSON")?.text, JSON.stringify([rootCid]));
    assert.equal(both.operation.ensMirrorAdmissionFile, ensMirrorAdmission.file);
    assert.deepEqual(both.review.addedNames, { hns: hnsRedirect.hnsHostname, ens: "my-songs.eth" });
    // The owner signs the redirect itself, and reads both names.
    assert.equal(both.request.targetDigest, web2TargetDigest(next.target, next.ingress, next.nativeRuntimeDirectory));
    assert.equal(both.text("Handshake name"), `Adds ${hnsRedirect.hnsHostname}. It sends visitors to community.example.test.`);
    assert.equal(both.text("ENS name"), "Adds my-songs.eth. Publish it from Status after the upgrade.");

    await s.refused({ ensMirrorAdmission: { ...ensMirrorAdmission, sha256: "0".repeat(64) } }, /web2_prepare_ens_admission_invalid/);
    await s.refused({ ensMirrorAdmission: await s.admission({ receipt: { sourceCommit: GEN1_SOURCE_HEAD } }) }, /web2_prepare_ens_admission_invalid/);
    await s.refused({ ensMirrorAdmission: await s.admission({ receipt: { expectedCommunityId: "0x" + "9".repeat(64) } }) }, /web2_prepare_ens_admission_invalid/);
    await s.refused({ ensMirrorAdmission: await s.admission({ body: { installationId: "0x" + "9".repeat(64) } }) }, /web2_prepare_ens_admission_invalid/);
    await writePrivateFile(carFile, archive + "!");
    await s.refused({ ensMirrorAdmission }, /web2_prepare_ens_admission_invalid/);
    await writePrivateFile(carFile, archive);
    await s.refused({ hnsRedirect: { ...hnsRedirect, tlsCertSha256: other.tlsCertSha256 } }, /./);
    await s.refused({ hnsRedirect: { ...hnsRedirect, hnsHostname: "other.hns-test" } }, /./);

    // A site that has a name keeps it.
    const named = await site({ hnsRedirect });
    await named.refused({ hnsRedirect: other }, /web2_prepare_hns_name_installed/);
    const listener = { prior: true, candidate: "listed" as const };
    const published = await site({ listener, ensMirrorAdmissionFile: "/srv/pirate/ens-mirror-admission.json" });
    await published.refused({ ensMirrorAdmission: await published.admission() }, /web2_prepare_ens_name_installed/);

    const plain = await (await site()).prepared({});
    assert.equal(plain.request.successorPolicyBody.ingress.hnsRedirect, undefined);
    assert.equal(plain.request.successorPolicyBody.ensMirrorAdmissionSha256, undefined);
    assert(!Object.hasOwn(plain.review, "addedNames"));
    assert.equal(plain.text("ENS name") ?? plain.text("Handshake name"), undefined);
  });

  it("refuses expiry, an unreachable chain, replaced records and an approval made for another upgrade", async (t) => {
    const client = await chain(t);
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const first = await open(fx);
    const { cfg, request, approvalFile, outcome } = first;
    let now = BASE_TIME;
    const options = { now: () => now, client };
    const approval = await createUpgradeApproval(cfg, options);
    const body = { planDigest: cfg.planDigest, requestDigest: approval.snapshot().signing.requestDigest, signature: await sign(request) };

    now = fx.approvalBody.restartDeadlineAt;
    assert.equal(approval.snapshot().state, "expired");
    await assert.rejects(approval.approve(body), /web2_upgrade_approval_expired/);
    await assert.rejects(createUpgradeApproval(cfg, options), /web2_upgrade_approval_expired/);
    now = BASE_TIME;

    // One second before the deadline, the only block is older than the policy allows.
    now = fx.approvalBody.restartDeadlineAt - 1_000;
    await assert.rejects(approval.approve(body), /web2_upgrade_approval_chain_late/);
    now = BASE_TIME;
    // A failed save leaves no draft behind.
    await mkdir(approvalFile);
    await assert.rejects(approval.approve(body));
    assert.deepEqual((await readdir(cfg.directory)).filter((name) => name.startsWith("draft-")), []);
    await rm(approvalFile, { recursive: true });

    const [dead] = await availablePorts(1);
    const { createPublicClient, http } = await import("viem");
    const offline = createPublicClient({ transport: http(`http://127.0.0.1:${dead}`, { retryCount: 0 }) });
    await assert.rejects((await createUpgradeApproval(cfg, { ...options, client: offline })).approve(body));
    await assert.rejects(lstat(approvalFile), { code: "ENOENT" });

    assert.equal((await approval.approve(body)).state, "approved");
    const saved = await verifyOwnerUpgradeApproval(cfg, options);
    // The command waits by itself while the safe block is too old.
    let asked = 0;
    const late = Object.assign(Object.create(client) as typeof client, {
      getBlock: async (which: Parameters<typeof client.getBlock>[0]) => {
        const block = await client.getBlock(which);
        return ++asked <= 4 ? { ...block, timestamp: block.timestamp - 1_000_000n } : block;
      },
    });
    assert.deepEqual(await verifyOwnerUpgradeApproval(cfg, { ...options, client: late, retryMs: 1 }), saved);
    assert.equal(asked, 6, "two late answers of two reads, then a good one");
    now = fx.approvalBody.restartDeadlineAt;
    await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), /web2_upgrade_approval_expired/);
    now = BASE_TIME;
    const { commitment } = saved;
    for (const changed of [
      { ...saved, planDigest: "0".repeat(64) },
      { ...saved, requestSha256: "0".repeat(64) },
      { ...saved, expiresAt: saved.expiresAt + 1 },
      { ...saved, generation: 3 },
      { ...saved, installationId: "another-installation" },
      { ...saved, commitment: { ...commitment, generation: 3 } },
      { ...saved, commitment: { ...commitment, installationId: "0x" + "45".repeat(32) } },
      { ...saved, commitment: { ...commitment, targetDigest: "0".repeat(64) } },
    ]) {
      await writePrivateFile(approvalFile, JSON.stringify(changed));
      await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), /web2_upgrade_approval_mismatch/);
    }
    const foreign = { ...commitment, controllerSignature: await sign(request, OPERATOR_ACCOUNT) };
    await writePrivateFile(approvalFile, JSON.stringify({ ...saved, commitment: foreign }));
    await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), /web2_upgrade_approval_signature_invalid/);
    await writePrivateFile(approvalFile, JSON.stringify(saved));
    await verifyOwnerUpgradeApproval(cfg, options);

    // The same owner and server, one generation later.
    const later = await createSyntheticFixture({ priorGeneration: 2, originalGeneration: 1 });
    t.after(() => later.cleanup());
    const next = await open(later);
    await writePrivateFile(next.approvalFile, JSON.stringify(saved));
    await assert.rejects(verifyOwnerUpgradeApproval(next.cfg, options), /web2_upgrade_approval_mismatch/);
    await rm(next.approvalFile);
    const page = await createUpgradeApproval(next.cfg, options);
    await assert.rejects(page.approve({ planDigest: next.cfg.planDigest,
      requestDigest: page.snapshot().signing.requestDigest, signature: body.signature }), /web2_upgrade_approval_signature_invalid/);

    // Without its original native record that server has no such history. The
    // page says so by code, and keeps any other read error as it is.
    const native = join(later.bindingDir, "web2-original-native.json"), nativeRecord = await readFile(native, "utf8");
    const historyMissing = /web2_prepare_prior_upgrade_lineage_missing/;
    await rm(native);
    await assert.rejects(verifyOwnerUpgradeApproval(next.cfg, options), historyMissing);
    await assert.rejects(page.review.current(), historyMissing);
    await mkdir(native, { mode: 0o700 });
    await assert.rejects(verifyOwnerUpgradeApproval(next.cfg, options), historyMissing);
    await rm(native, { recursive: true });
    await writePrivateFile(native, nativeRecord);
    await chmod(native, 0o644);
    await assert.rejects(verifyOwnerUpgradeApproval(next.cfg, options), /backend_private_file_required/);

    // The review, the approver and the installation must still be the pinned ones.
    const refuses = async (file: string, edit: (value: any) => unknown, code: RegExp) => {
      const original = await readFile(file, "utf8");
      await writePrivateFile(file, JSON.stringify(edit(JSON.parse(original))));
      await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), code);
      await writePrivateFile(file, original);
    };
    const reviewChanged = /web2_upgrade_approval_review_changed/;
    await refuses(outcome.outputPaths.signingRequestFile, (v) => ({ ...v, targetDigest: "0".repeat(64) }), reviewChanged);
    await refuses(outcome.outputPaths.reviewDiffFile, (v) => ({ ...v, releaseId: "other" }), reviewChanged);
    const otherApprover = makeEd25519Anchor("release-approver-2");
    await refuses(fx.approvalTrustFile, () => otherApprover.trust, /web2_upgrade_approval_reviewer_key_mismatch/);
    await refuses(fx.approvalRecordFile, () => signRecord({ ...fx.approvalBody, targetDigest: "0".repeat(64) },
      fx.approvalAuthority.trust, fx.approvalAuthority.privateKey), /web2_prepare_approval_target_digest_mismatch/);
    await refuses(join(fx.serviceDir, "service-secrets/backend.json"), (v) => ({ ...v,
      bindingPolicy: signRecord({ ...fx.priorPolicyBody, generation: 2 }, fx.hostIssuer.trust, fx.hostIssuer.privateKey) }), /web2_prepare_/);
    await verifyOwnerUpgradeApproval(cfg, options);
  });

  it("shows only the note that the approved release contains", async (t) => {
    const written = "Faster song pages.\n\nKaraoke scores are saved again.\n";
    const show = async (notes: { prior?: string; candidate?: string }, onDisk = notes.candidate) => {
      const fx = await createSyntheticFixture({ notes });
      t.after(() => fx.cleanup());
      const { cfg } = await open(fx);
      if (onDisk !== undefined) await writePrivateFile(join(fx.candidateReleaseRoot, RELEASE_NOTE), onDisk);
      return (await createUpgradeApproval(cfg, { now: () => BASE_TIME })).snapshot().note;
    };
    assert.deepEqual(await show({ prior: "Older note.\n", candidate: written }), ["Faster song pages.", "Karaoke scores are saved again."]);
    assert.equal(await show({ prior: written, candidate: written }), null);
    // A file that the approved release does not list is never shown.
    assert.equal(await show({}, written), null);
    const invalid = /web2_upgrade_approval_note_invalid/;
    await assert.rejects(show({ candidate: written }, "Another note.\n"), invalid);
    await assert.rejects(show({ candidate: "line\n".repeat(7) }), invalid);
    await assert.rejects(show({ candidate: "Reads \u202ebackwards.\n" }), invalid);
  });

  /** The two policies and releases of one real preparation, to change by hand. */
  async function comparison(fx: Fixture) {
    const { request } = await open(fx);
    const boot = await readPrivateJSON<{ release: SignedRecord<Web2BootstrapRelease> }>(fx.config.serviceConfigurationFile, 16 * 1024 ** 2);
    const prior = fx.priorPolicyBody, priorRelease = boot.release.body, nextRelease = request.successorBootstrapBody;
    const priorPlan = await readFile(join(fx.priorReleaseRoot, "migration-plan.json"));
    const nextPlan = fx.candidateEntries.get("migration-plan.json")!.content;
    // Only the first draft of the function read this list. It lets that draft fail for the tested reason.
    const firstDraft = { appendedMigrations: [] };
    const describeNext = (edit: (next: any) => void = () => {}) => {
      const next = structuredClone(request.successorPolicyBody);
      edit(next);
      return describeUpgrade({ prior, next, priorRelease, nextRelease, priorMigrationPlan: priorPlan, nextMigrationPlan: nextPlan, ...firstDraft });
    };
    const successorSha256 = "ab".repeat(32);
    const record = {
      schema: "pirate.web2-docker-binary-transition/1", installationId: prior.installationId,
      priorGeneration: 1, targetGeneration: 2, priorPolicyBodyDigest: canonicalDigest(prior),
      releaseArtifactDigest: priorRelease.artifactDigest, docker: prior.target.docker,
      priorSha256: prior.target.dockerSha256, successorSha256,
    };
    /** A Docker change on the installed release, placed in a new folder. */
    const describeDocker = (change: object | undefined = record, release: Partial<Web2BootstrapRelease> = {}, edit: (next: any) => void = () => {}) => {
      const next: any = structuredClone(request.successorPolicyBody);
      const same = { ...priorRelease, root: nextRelease.root, sourceRoot: nextRelease.sourceRoot, ...release };
      next.bootstrapArtifactDigest = same.artifactDigest;
      next.bootstrapSourceDigest = same.sourceDigest;
      next.target.containers[0].imageId = same.imageId;
      next.target.dockerSha256 = successorSha256;
      if (change) next.target.dockerBinaryTransition = change;
      edit(next);
      return describeUpgrade({
        prior, next, priorRelease, nextRelease: same, priorMigrationPlan: priorPlan, nextMigrationPlan: priorPlan, ...firstDraft,
      });
    };
    /** Practice before and after, with nothing else unusual. */
    const describePractice = (before: object | undefined, after: object) => {
      const next: any = { ...structuredClone(request.successorPolicyBody), privatePractice: after };
      return describeUpgrade({ prior: { ...prior, ...(before ? { privatePractice: before as any } : {}) }, next, priorRelease, nextRelease,
        priorMigrationPlan: priorPlan, nextMigrationPlan: nextPlan });
    };
    return { prior, priorRelease, nextRelease, priorPlan, nextPlan, record, successorSha256, describeNext, describeDocker, describePractice };
  }
  const textOf = (value: ReturnType<typeof describeUpgrade>, label: string) => value.changes.find((row) => row.label === label)?.text;
  const refusal = (code: string, path?: string) => (error: any) => {
    assert.equal(error.code, "web2_upgrade_approval_" + code);
    if (path !== undefined) assert.equal(error.cause.path, path);
    return true;
  };

  it("explains every difference in words and refuses what it cannot explain", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { prior, priorRelease, nextRelease, priorPlan, nextPlan, describeNext } = await comparison(fx);
    const plain = describeNext();
    assert.equal(plain.kind, "release");
    assert(plain.unchanged.includes("The database structure"));
    // This installation has no Live, so the page says nothing about it.
    assert(!plain.unchanged.includes("Live settings"));
    assert(plain.details.some((row) => row.label === "Container settings digest"));

    const mirror = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const mirrored = describeNext((n) => { n.graph.applicationBindings.push({ name: "COMMUNITY_MIRRORS_JSON", text: JSON.stringify([mirror]) }); });
    assert.equal(textOf(mirrored, "Mirrors"), `none → ${mirror}`);
    const started = describeNext((n) => { n.target.containers[0].argv.push("--verbose"); });
    assert.match(textOf(started, "Start command")!, / → .* --verbose$/);
    const folder = describeNext((n) => { n.graph.stateRoots.telegram = "/srv/telegram"; n.target.containers[0].roles.push("telegram"); });
    assert.equal(textOf(folder, "New data folder"), "telegram: /srv/telegram");
    assert.equal(textOf(folder, "New service"), "telegram");

    const live = {
      schema: "pirate.web2-live-policy/1", enabled: true, hostWallet: "0x" + "12".repeat(20), swarmNodeUrl: "https://node.example.test/api",
      swarmGatewayUrl: "https://play.example.test", postageBatchId: "34".repeat(32), feedKeyFile: "/srv/keys/feed",
    };
    const goLive = (value: object) => (n: any) => {
      n.live = value;
      n.target.livePolicyDigest = canonicalDigest(value);
      n.graph.allowedOrigins = [...n.graph.allowedOrigins, "https://node.example.test"];
    };
    const broadcast = describeNext(goLive(live));
    assert.equal(textOf(broadcast, "Live"), "none → on");
    assert.equal(textOf(broadcast, "Live storage service"), "none → https://node.example.test/api");
    assert.equal(textOf(broadcast, "New connection"), "https://node.example.test");
    assert(broadcast.details.some((row) => row.text.endsWith("/srv/keys/feed")));
    const practice = describeNext((n) => { n.privatePractice = { schema: "pirate.web2-private-practice-policy/1",
      learning: { study: true, karaoke: false, contract: "0x" + "56".repeat(20) } }; });
    assert.equal(textOf(practice, "Study"), "none → on");
    assert.equal(textOf(practice, "Karaoke"), "none → off");
    assert.equal(textOf(practice, "Learning results contract"), "none → 0x" + "56".repeat(20));

    const silent: Array<[string, (next: any) => void]> = [
      ["origin", (n) => { n.origin = "https://other.example.test"; }],
      ["hostFingerprint", (n) => { n.hostFingerprint = "another-host"; }],
      ["ingress", (n) => { n.ingress.dataDirectory = "/elsewhere"; }],
      // Nobody said which name this is.
      ["ensMirrorAdmissionSha256", (n) => { n.ensMirrorAdmissionSha256 = "ab".repeat(32); }],
      ["unknownField", (n) => { n.unknownField = true; }],
      ["live.price", goLive({ ...live, price: "1" })],
      ["privatePractice.learning.unknown", (n) => { n.privatePractice = { learning: { unknown: 1 } }; }],
      ["graph.allowedOrigins", (n) => { goLive(live)(n); n.graph.allowedOrigins.push("https://other.example.test"); }],
      ["graph.schemaPath", (n) => { n.graph.schemaPath = "/elsewhere/workerd.capnp"; }],
      ["graph.migrationPlanFile", (n) => { n.graph.migrationPlanFile = fx.priorPolicyBody.graph.migrationPlanFile; }],
      ["graph.maintenanceConfiguration", (n) => { n.graph.maintenanceConfiguration = { scope: DURABLE_SCOPE, intervalSeconds: 60 }; }],
      ["graph.stateRoots", (n) => { n.graph.stateRoots.database = "/elsewhere"; }],
      ["graph.applicationBindings", (n) => { n.graph.applicationBindings.push({ name: "EXTRA", text: "1" }); }],
      ["target.daemonId", (n) => { n.target.daemonId = "another-daemon"; }],
      ["target.containers.ports", (n) => { n.target.containers[0].ports = [{ ip: "0.0.0.0", host: 1, container: 1 }]; }],
      ["target.containers.roles", (n) => { n.target.containers[0].roles.push(n.target.containers[0].roles[0]); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push(n.target.containers[0].mounts[0]); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push({ ...n.target.containers[0].mounts[0], source: "/elsewhere" }); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push({ source: 5, target: "/srv/x", readOnly: true }); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push({ source: "/srv/y", target: "/srv/x", readOnly: "true" }); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push({ source: "/srv/y", target: "/srv/x", readOnly: true, extra: 1 }); }],
      ["target.containers.mounts", (n) => { n.target.containers[0].mounts.push({ source: "/srv/\u202eextra", target: "/srv/x", readOnly: true }); }],
    ];
    for (const [path, edit] of silent) assert.throws(() => describeNext(edit), refusal("unexplained_change", path), path);
    const swapped = { prior, next: (await readPrivateJSON<Web2UpgradeSigningRequest>(join(fx.outputDir, "signing-request.json"), 16 * 1024 ** 2)).successorPolicyBody,
      priorRelease, nextRelease, priorMigrationPlan: priorPlan };
    assert.throws(() => describeUpgrade({ ...swapped, nextMigrationPlan: priorPlan }), refusal("database_plan_mismatch"));
    assert.throws(() => describeUpgrade({ ...swapped, nextMigrationPlan: nextPlan, nextRelease: { ...nextRelease, files: { ...nextRelease.files, extra: "1" } } }),
      refusal("release_record_invalid"));
  });

  it("says in one line that the upgrade turns on Telegram, and refuses any other Telegram change", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { prior, priorRelease, nextRelease, priorPlan, nextPlan, describeNext } = await comparison(fx);
    const stateRoot = prior.target.stateRoot + "/data/telegram";
    const telegram = { schema: "pirate.web2-telegram-policy/1" as const, enabled: true as const, mode: "wizard-managed" as const, stateRoot };
    const added = describeNext((n) => { n.telegram = telegram; });
    assert.deepEqual(added.changes.filter((row) => row.label === "Telegram"), [{ label: "Telegram", text: "Turns on the Telegram bot" }]);
    assert(added.details.some((row) => row.label === "Telegram data folder" && row.text === stateRoot));
    assert.equal(textOf(describeNext(), "Telegram"), undefined);
    for (const change of [{ stateRoot: "/run/telegram" }, { stateRoot: prior.target.stateRoot + "/native" }, { mode: "static" }, { enabled: false }, { apiOrigin: "https://other.example.test" }])
      assert.throws(() => describeNext((n) => { n.telegram = { ...telegram, ...change }; }), refusal("unexplained_change", "telegram"), JSON.stringify(change));
    // A bot that is there already stays as it is. Removing or moving it is refused.
    let unchanged: any;
    describeNext((n) => { unchanged = structuredClone(n); });
    const withBot = (after: object | undefined) => {
      const next = structuredClone(unchanged);
      if (after) next.telegram = after;
      return describeUpgrade({ prior: { ...prior, telegram }, next, priorRelease, nextRelease, priorMigrationPlan: priorPlan, nextMigrationPlan: nextPlan });
    };
    assert.equal(textOf(withBot(telegram), "Telegram"), undefined);
    assert.throws(() => withBot(undefined), refusal("unexplained_change", "telegram"));
    assert.throws(() => withBot({ ...telegram, stateRoot: "/srv/other" }), refusal("unexplained_change", "telegram"));
  });

  it("describes the one permitted clock change only under its complete record", async (t) => {
    const clock = { version: 1, scope: DURABLE_SCOPE, name: "maintenance", intervalSeconds: 300, retryDelaySeconds: 30, leaseMs: 120_000 };
    const fx = await createSyntheticFixture({ priorMaintenance: clock });
    t.after(() => fx.cleanup());
    const { prior, describeNext } = await comparison(fx);
    const successor = { ...clock, intervalSeconds: 60 };
    const record = {
      schema: "pirate.web2-maintenance-transition/1", installationId: prior.installationId, priorGeneration: 1, targetGeneration: 2,
      schedulerRoot: prior.graph.stateRoots.scheduler, priorPolicyBodyDigest: canonicalDigest(prior), prior: clock, successor,
    };
    const change = (value: object, after: object = successor) => (n: any) => {
      n.graph.maintenanceConfiguration = after;
      n.target.maintenanceTransition = value;
    };
    assert.match(textOf(describeNext(change(record)), "Background tasks")!, /every 60 seconds instead of every 300.*30 seconds.*120 seconds/);
    for (const key of Object.keys(record))
      assert.throws(() => describeNext(change({ ...record, [key]: "changed" })), refusal("unexplained_change", "graph.maintenanceConfiguration"), key);
    assert.throws(() => describeNext(change(record, { ...successor, leaseMs: 1 })), refusal("unexplained_change", "graph.maintenanceConfiguration"));
  });

  it("shows a Docker client change only by itself, on the identical release and under its record", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { record, nextRelease, describeNext, describeDocker, successorSha256 } = await comparison(fx);
    const docker = describeDocker();
    assert.equal(docker.kind, "docker");
    assert.match(textOf(docker, "Docker")!, /eeeeeeeeeeee → abababababab\. Going back needs the old Docker packages\.$/);
    assert.equal(textOf(docker, "Version"), undefined);
    assert(docker.unchanged.includes("The version, its image and all its files"));
    assert(!docker.unchanged.includes("The server’s Docker program"));
    const together = refusal("docker_with_release"), invalid = refusal("docker_change_invalid");
    for (const key of ["sourceHead", "sourceTree"] as const) assert.throws(() => describeDocker(record, { [key]: nextRelease[key] }), together, key);
    assert.throws(() => describeDocker(record, {}, (n) => { n.target.containers[0].argv.push("--verbose"); }), together);
    assert.throws(() => describeNext((n) => {
      n.target.dockerSha256 = successorSha256;
      n.target.dockerBinaryTransition = { ...record, releaseArtifactDigest: nextRelease.artifactDigest };
    }), together);
    for (const key of Object.keys(record)) assert.throws(() => describeDocker({ ...record, [key]: "changed" }), invalid, key);
    assert.throws(() => describeNext((n) => { n.target.dockerSha256 = successorSha256; }), invalid);
    assert.throws(() => describeNext((n) => { n.target.dockerBinaryTransition = record; }), invalid);
  });

  it("prepares again in its own folder only, refuses another result and removes the folder every time", async (t) => {
    const fx = await createSyntheticFixture();
    t.after(() => fx.cleanup());
    const { cfg, outcome } = await open(fx);
    const options = { now: () => BASE_TIME };
    /** Every file and folder of the installation, its releases and its inputs. */
    const everything = async () => {
      const rows: string[] = [];
      const walk = async (path: string) => {
        if (path === cfg.directory) return;
        const info = await lstat(path);
        const body = info.isFile() ? sha256(await readFile(path)) : info.isDirectory() ? (await readdir(path)).sort().join() : "other";
        rows.push([path, info.mode, info.uid, info.ino, info.mtimeMs, body].join(" "));
        if (info.isDirectory()) for (const name of (await readdir(path)).sort()) await walk(join(path, name));
      };
      await walk(fx.root);
      return rows;
    };
    const before = await everything();
    for (const root of [fx.bindingDir, fx.serviceDir, ...Object.values(fx.priorPolicyBody.graph.stateRoots)])
      assert(before.some((row) => row.startsWith(root + " ")), root);
    const unchanged = async () => {
      assert.deepEqual(await everything(), before);
      assert.deepEqual(await readdir(cfg.directory), []);
    };
    await createUpgradeApproval(cfg, options);
    await unchanged();
    await assert.rejects(verifyOwnerUpgradeApproval(cfg, options), /web2_upgrade_approval_missing/);
    await unchanged();
    await assert.rejects(createUpgradeApproval({ ...cfg, planDigest: "0".repeat(64) }, options), /web2_upgrade_approval_review_changed/);
    await unchanged();

    // The request on disk and its pin agree with each other, but not with a fresh preparation.
    const requestFile = outcome.outputPaths.signingRequestFile, original = await readFile(requestFile, "utf8");
    const forged = JSON.stringify({ ...JSON.parse(original), targetDigest: "0".repeat(64) });
    await writePrivateFile(requestFile, forged);
    await assert.rejects(createUpgradeApproval({ ...cfg, requestSha256: sha256(Buffer.from(forged)) }, options), /web2_upgrade_approval_review_changed/);
    assert.deepEqual(await readdir(cfg.directory), []);
    await writePrivateFile(requestFile, original);
    // The preparer itself fails.
    await rename(fx.primaryBuild.archiveFile, fx.primaryBuild.archiveFile + ".away");
    await assert.rejects(createUpgradeApproval(cfg, options));
    assert.deepEqual(await readdir(cfg.directory), []);
    await rename(fx.primaryBuild.archiveFile + ".away", fx.primaryBuild.archiveFile);

    const inside = join(fx.bindingDir, "owner");
    await mkdir(inside, { mode: 0o700 });
    await assert.rejects(createUpgradeApproval({ ...cfg, directory: inside }, options), /web2_upgrade_approval_directory_overlap/);
    assert.deepEqual(await readdir(inside), []);
  });

  it("requires every pin and never exits 0 when it is started through a link", async (t) => {
    const root = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "web2-upgrade-approval-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await chmod(root, 0o700);
    const file = join(root, "page.json"), digest = "0".repeat(64);
    const complete = {
      schema: "pirate.web2-upgrade-approval-page/1", prepareFile: join(root, "prepare.json"), prepareSha256: digest,
      expectedTrustPublicKeySha256: digest, planDigest: digest, requestSha256: digest, reviewSha256: digest,
      directory: root, frontPort: 20_001, innerPort: 20_002,
    };
    const { readApprovalConfiguration } = await import("../deploy/linux/web2-upgrade-approval.ts");
    await writePrivateFile(file, JSON.stringify(complete));
    assert.deepEqual(await readApprovalConfiguration(file), complete);
    for (const key of Object.keys(complete)) {
      const { [key]: _left, ...rest } = complete as Record<string, unknown>;
      await writePrivateFile(file, JSON.stringify(rest));
      await assert.rejects(readApprovalConfiguration(file), key);
    }
    const link = join(root, "tool.ts");
    await symlink(join(process.cwd(), "deploy/linux/web2-upgrade-approval-cli.ts"), link);
    await assert.rejects(execFileAsync(process.execPath, [link]), (error: any) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /web2_upgrade_approval_arguments_invalid/);
      return true;
    });
  });

  // Each of these was accepted, or shown without its name, by the first draft.
  describe("first draft gaps", () => {
    const options = { now: () => BASE_TIME };

    it("a: refuses a review that hides a changed database plan", async (t) => {
      const fx = await createSyntheticFixture({ appendMigration: true });
      t.after(() => fx.cleanup());
      const { cfg, outcome } = await open(fx);
      const file = outcome.outputPaths.reviewDiffFile;
      const honest = await readFile(file, "utf8"), review = JSON.parse(honest) as Web2UpgradeReviewDiff;
      assert.equal(review.migrationTransition.mode, "append_only");
      const forged = JSON.stringify({ ...review, migrationTransition: { ...review.migrationTransition, mode: "same_schema", appendedMigrations: [] } });
      await writePrivateFile(file, forged);
      await assert.rejects(createUpgradeApproval({ ...cfg, reviewSha256: sha256(Buffer.from(forged)) }, options), /web2_upgrade_approval_review_changed/);

      await writePrivateFile(file, honest);
      const shown = (await createUpgradeApproval(cfg, options)).snapshot();
      const names = review.migrationTransition.appendedMigrations.map((row) => row.name).join(", ");
      assert(shown.changes.some((row) => row.label === "Database" && row.text.endsWith(names)));
      assert(!shown.unchanged.includes("The database structure"));
      const plan = join(fx.candidateReleaseRoot, "migration-plan.json");
      await writePrivateFile(plan, (await readFile(plan, "utf8")) + " ");
      await assert.rejects(createUpgradeApproval(cfg, options), /web2_upgrade_approval_database_plan_mismatch/);
    });

    it("b: refuses a preparation file that names another approver", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { cfg } = await open(fx);
      const other = makeEd25519Anchor("release-approver-2");
      const trustFile = join(fx.root, "external-approval", "other-trust.json"), recordFile = join(fx.root, "external-approval", "other-release.json");
      await writePrivateFile(trustFile, JSON.stringify(other.trust));
      await writePrivateFile(recordFile, JSON.stringify(signRecord(fx.approvalBody, other.trust, other.privateKey)));
      const swapped = JSON.stringify({ ...fx.config, approval: { trustFile, recordFile, expectedTrustPublicKeySha256: canonicalPublicKeyIdentity(other.trust) } });
      await writePrivateFile(cfg.prepareFile, swapped);
      await assert.rejects(createUpgradeApproval(cfg, options), /web2_upgrade_approval_review_changed/);
      // Even with a new pin for the file, the operator's own key pin still refuses.
      await assert.rejects(createUpgradeApproval({ ...cfg, prepareSha256: sha256(Buffer.from(swapped)) }, options), /web2_upgrade_approval_reviewer_key_mismatch/);
    });

    it("c: refuses a Docker change with another image from the same commit and tree", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { record, describeDocker } = await comparison(fx);
      assert.throws(() => describeDocker(record, { imageId: CANDIDATE_IMAGE_ID }), refusal("docker_with_release"));
    });

    it("d: names an added folder and says that the program can write to it", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { describeNext } = await comparison(fx);
      const add = (readOnly: boolean) => describeNext((n) => { n.target.containers[0].mounts.push({ source: "/srv/extra", target: "/data/extra", readOnly }); });
      assert.equal(textOf(add(false), "Folder access"), "/srv/extra, seen by the program as /data/extra: read and write");
      assert.equal(textOf(add(true), "Folder access"), "/srv/extra, seen by the program as /data/extra: read only");
    });

    it("e: does not take a saved approval with a bad signature for done", async (t) => {
      const client = await chain(t);
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { cfg, request, approvalFile } = await open(fx);
      const save = async (account = CONTROLLER_ACCOUNT) => writePrivateFile(approvalFile, JSON.stringify({
        schema: "pirate.web2-upgrade-owner-approval/1", installationId: request.installationId, priorGeneration: 1, generation: 2,
        planDigest: cfg.planDigest, requestSha256: cfg.requestSha256, approvedAt: BASE_TIME, expiresAt: fx.approvalBody.restartDeadlineAt,
        commitment: { schema: "pirate.web2-installation-plan-commitment/1", ...request.unsignedControllerCommitment,
          controllerSignature: await sign(request, account) },
      }));
      await save(OPERATOR_ACCOUNT);
      await assert.rejects(createUpgradeApproval(cfg, { ...options, client }), /web2_upgrade_approval_signature_invalid/);
      await save();
      assert.equal((await createUpgradeApproval(cfg, { ...options, client })).snapshot().state, "approved");
    });
  });

  // Each of these was refused, accepted or hidden wrongly by the second draft.
  describe("second draft gaps", () => {
    const schema = "pirate.web2-private-practice-policy/1";

    it("f: shows every speech allowance in the main list, with the one per account", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { describePractice } = await comparison(fx);
      const speechAdmission = { keyGeneration: "3", dailyUnits: 500, websiteStudyReservedUnits: 200, telegramTrialUnits: 20, perAccountDailyUnits: 40 };
      const operator = { address: "0x" + "12".repeat(20), issuerAddress: "0x" + "34".repeat(20) };
      const shown = describePractice(undefined, { schema, learning: { speechAdmission, karaokeOperator: operator } });
      assert.equal(textOf(shown, "Speech allowance: units per account per day"), "none → 40");
      assert.equal(shown.changes.filter((row) => row.label.startsWith("Speech allowance: ")).length, Object.keys(speechAdmission).length);
      assert.equal(textOf(shown, "Account that signs Study and Karaoke results"), "none → " + operator.address);
      assert.equal(textOf(shown, "Study and Karaoke issuer account"), "none → " + operator.issuerAddress);
    });

    it("loads from the two files that a release approver pins", async (t) => {
      const copy = await mkdtemp(join(tmpdir(), "web2-approver-copy-"));
      t.after(() => rm(copy, { recursive: true, force: true }));
      for (const name of ["web2-upgrade-approval-view.ts", "profile-canonical.ts"])
        await writeFile(join(copy, name), await readFile(new URL("../deploy/linux/" + name, import.meta.url)));
      const { stdout } = await execFileAsync(process.execPath, ["--input-type=module", "-e",
        'console.log(typeof (await import("./web2-upgrade-approval-view.ts")).describeUpgrade)'], { cwd: copy });
      assert.equal(stdout.trim(), "function");
    });

    it("shows the raised day in the main list, and refuses less than was signed", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { prior, priorRelease, nextRelease, priorPlan, nextPlan, describeNext } = await comparison(fx);
      let plain: any;
      describeNext((n) => { plain = structuredClone(n); });
      const practice = { schema, learning: { speechBudget: { service: "operator", className: "SpeechBudget" },
        speechAdmission: { keyGeneration: "gen-1", dailyUnits: 80, websiteStudyReservedUnits: 30, telegramTrialUnits: 5 } } } as any;
      const raise = (before: number | undefined, after: number | undefined, key = "privatePracticeTemplate") => {
        const units = (value: number | undefined) => ({ [key]: practice, ...(value === undefined ? {} : { speechDailyUnits: value }) });
        return textOf(describeUpgrade({ prior: { ...prior, ...units(before) }, next: { ...plain, ...units(after) }, priorRelease, nextRelease,
          priorMigrationPlan: priorPlan, nextMigrationPlan: nextPlan }), "Speech allowance: units per day");
      };
      assert.equal(raise(undefined, undefined), undefined);
      assert.equal(raise(undefined, 900), "80 → 900");
      assert.equal(raise(undefined, 900, "privatePractice"), "80 → 900");
      assert.equal(raise(900, 1000), "900 → 1000");
      assert.equal(raise(900, 900), undefined);
      assert.throws(() => raise(900, 79), /web2_speech_units_invalid/);
      practice.learning.speechAdmission.perAccountDailyUnits = 40;
      for (const [field, label, signed] of [["speechMemberDailyUnits", "units per account per day", 40],
        ["speechGuestDailyUnits", "units for Telegram trials", 5]] as const) {
        const next = { ...plain, privatePracticeTemplate: practice, [field]: 50 };
        const shown = describeUpgrade({ prior: { ...prior, privatePracticeTemplate: practice }, next, priorRelease, nextRelease,
          priorMigrationPlan: priorPlan, nextMigrationPlan: nextPlan });
        assert.equal(textOf(shown, "Speech allowance: " + label), `${signed} → 50`);
      }
    });

    it("g: refuses an unknown field in the Dance consent terms and names every known one", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { describePractice } = await comparison(fx);
      const terms = { version: "2", termsHash: "0x1", publicityPolicyHash: "0x2", text: "Terms", admission: "admitted" };
      for (const name of ["consent", "reviewerConsent"]) {
        const shown = describePractice(undefined, { schema, dance: { policy: { [name]: terms } } });
        assert.equal(shown.details.filter((row) => row.label.startsWith("Dance consent terms")).length, Object.keys(terms).length);
        for (const extra of [{ waiver: "all" }, { version: { nested: 1 } }])
          assert.throws(() => describePractice(undefined, { schema, dance: { policy: { [name]: { ...terms, ...extra } } } }),
            refusal("unexplained_change"), name);
      }
    });

    it("h: tells an empty list from the word empty and accepts a program without past rehearsals", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { describePractice } = await comparison(fx);
      const history = (rehearsalHistory: unknown) => ({ schema, rewards: { profile: { rehearsalHistory } } });
      const past = (value: ReturnType<typeof describeUpgrade>) => value.details.find((row) => row.label === "Past Rewards rehearsals")?.text;
      assert.equal(past(describePractice(undefined, history([]))), "none → an empty list");
      assert.equal(past(describePractice(history([]), history("empty"))), "an empty list → empty");
      assert.equal(past(describePractice(history([]), history({}))), "an empty list → an empty record");
      // The values differ, but both would read the same.
      const same = refusal("unexplained_change", "privatePractice.rewards.profile.rehearsalHistory");
      assert.throws(() => describePractice(history([]), history("an empty list")), same);
      assert.throws(() => describePractice(history(1), history("1")), same);
    });

    it("i: refuses a page folder inside the new release, the keys, a build, the approval or the first review", async (t) => {
      const fx = await createSyntheticFixture();
      t.after(() => fx.cleanup());
      const { cfg } = await open(fx);
      const backend = await readPrivateJSON<{ keyAgent: { web2SigningDirectory: string } }>(join(fx.serviceDir, "service-secrets/backend.json"), 16 * 1024 ** 2);
      for (const folder of [fx.candidateReleaseRoot, backend.keyAgent.web2SigningDirectory, dirname(fx.primaryBuild.archiveFile),
        dirname(fx.pairedBuild.archiveFile), dirname(fx.approvalTrustFile), fx.outputDir]) {
        const directory = join(folder, "owner");
        await mkdir(directory, { mode: 0o700 });
        await assert.rejects(createUpgradeApproval({ ...cfg, directory }, { now: () => BASE_TIME }), /web2_upgrade_approval_directory_overlap/, folder);
        assert.deepEqual(await readdir(directory), []);
        await rm(directory, { recursive: true });
      }
    });
  });

  it("stored-digest parity: legacy policy and upgrade without giveUpLive produce byte-for-byte identical digests", () => {
    const legacyOrigin = "https://legacy-stored.example.test";
    const legacyIngress: PublicIngress = {
      schema: "pirate.linux-public-ingress/1",
      origin: legacyOrigin,
      upstream: "https://127.0.0.1:18443",
      upstreamServerName: "legacy-stored.example.test",
      upstreamCaFile: "/srv/pirate/ingress/upstream-ca.pem",
      upstreamCaSha256: "88".repeat(32),
      executable: "/usr/bin/caddy",
      executableSha256: "77".repeat(32),
      configurationFile: "/srv/pirate/ingress/Caddyfile",
      dataDirectory: "/srv/pirate/ingress/data",
      httpPort: 80,
      httpsPort: 443,
      tls: { kind: "local-fixture-ca" },
    };
    const legacyPriorTarget: InstalledTarget = {
      installationId: INSTALLATION_ID,
      daemonId: "docker-legacy-1",
      docker: "/usr/bin/docker",
      dockerSha256: "99".repeat(32),
      socket: "/var/run/docker.sock",
      dockerConfig: "/srv/pirate/docker",
      stateRoot: "/srv/pirate/state",
      maintenanceDirectory: "/srv/pirate/maintenance",
      resourceDirectory: "/srv/pirate/resources",
      outputDirectory: "/srv/pirate/output",
      cwd: "/srv/pirate/state",
      environment: { PATH: "/usr/bin:/bin", TZ: "UTC" },
      hostWriters: [],
      allowedReadOnlyRoots: ["/srv/pirate/releases/gen-1"],
      allowedWritableRoots: ["/srv/pirate/state"],
      containers: [{
        key: "application",
        name: "pirate-web2-legacy-gen-1",
        imageId: PRIOR_IMAGE_ID,
        configurationDigest: "aa".repeat(32),
        ingress: true,
        user: "1000:1000",
        network: "pirate-net",
        roles: ["configuration", "database", "objects", "jobs", "scheduler", "readiness"],
        ports: [{ ip: "127.0.0.1", host: 18443, container: 18443 }],
        argv: [
          "/srv/pirate/releases/gen-1/toolchain/node",
          "/srv/pirate/releases/gen-1/full-launch.mjs",
          "/srv/pirate/plans/web2-launch.json",
        ],
        mounts: [{ source: "/srv/pirate/state", target: "/srv/pirate/state", readOnly: false }],
      }],
    };
    const legacyPriorPolicy: Web2RuntimeBindingPolicy = {
      schema: "pirate.web2-runtime-binding-policy/1",
      installationId: INSTALLATION_ID,
      generation: 1,
      issuedAt: 1760000000000,
      expiresAt: 1760086400000,
      origin: legacyOrigin,
      hostFingerprint: "host-fp-legacy-stored-1",
      bindingDirectory: "/srv/pirate/plans",
      currentAdmissionFile: "/srv/pirate/plans/web2-admission.json",
      nativeRuntimeDirectory: "/srv/pirate/native-runtime",
      bootstrapArtifactDigest: "0x" + "cc".repeat(32),
      bootstrapSourceDigest: "0x" + "dd".repeat(32),
      ingress: legacyIngress,
      target: legacyPriorTarget,
      graph: {
        installationId: INSTALLATION_ID,
        durableScope: DURABLE_SCOPE,
        releaseRoot: "/srv/pirate/releases/gen-1",
        schemaPath: "/srv/pirate/releases/gen-1/workerd.capnp",
        migrationPlanFile: "/srv/pirate/releases/gen-1/migration-plan.json",
        socket: "/srv/pirate/native-runtime/workerd.sock",
        listenAddress: "127.0.0.1:18443",
        tls: {
          keyFile: "/srv/pirate/native-runtime/tls.key",
          certificateFile: "/srv/pirate/ingress/upstream-ca.pem",
        },
        probePlanFile: "/srv/pirate/native-runtime/probe-plan.json",
        readbackKeyFile: "/srv/pirate/native-runtime/readback.key",
        queueConfiguration: { scope: DURABLE_SCOPE },
        maintenanceConfiguration: {
          version: 1,
          scope: DURABLE_SCOPE,
          name: "maintenance",
          intervalSeconds: 300,
          retryDelaySeconds: 30,
          leaseMs: 120000,
        },
        allowedOrigins: [legacyOrigin],
        requiredRoles: ["application", "database", "objects", "jobs", "scheduler", "assets"],
        stateRoots: {
          configuration: "/srv/pirate/plans",
          database: "/srv/pirate/state/database",
          objects: "/srv/pirate/state/objects",
          jobs: "/srv/pirate/state/jobs",
          scheduler: "/srv/pirate/state/scheduler",
          readiness: "/srv/pirate/state/readiness",
        },
        applicationBindings: [{ name: "COMMUNITY_ORIGIN", text: legacyOrigin }],
        secretBindings: [],
        actors: [],
      },
    };
    const legacyProfile = web2ProfileDocument({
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
    const legacyOriginalPlan = {
      planId: "web2-legacy-stored-plan",
      draft: {
        enrollment: {
          enrollmentId: ENROLLMENT_ID,
          communityId: COMMUNITY_ID,
          installationId: INSTALLATION_ID,
          profile: legacyProfile,
        },
      },
    } as unknown as Web2InstallPlan;

    const derived = deriveWeb2SuccessorInputs({
      sourceHead: "2".repeat(40),
      sourceTree: "3".repeat(40),
      installedReleaseRoot: "/srv/pirate/releases/gen-2",
      imageId: CANDIDATE_IMAGE_ID,
      builtArtifacts: {
        files: {
          "application.mjs": "11".repeat(32),
          "migration-plan.json": "22".repeat(32),
          "toolchain/node": "33".repeat(32),
          workerd: "44".repeat(32),
        },
        sourceHashes: {
          "services/community-application.ts": "55".repeat(32),
          "services/linux-community.ts": "66".repeat(32),
        },
        execution: {
          node: "toolchain/node",
          nodeSha256: "33".repeat(32),
          nodeVersion: "v24.18.1",
          loader: "toolchain/node_modules/tsx/dist/loader.mjs",
          tsxVersion: "4.20.6",
          backend: "source/backend.ts",
        },
      },
      priorPolicy: legacyPriorPolicy,
      originalPlan: legacyOriginalPlan,
      successorContainers: [{
        key: "application",
        name: "pirate-web2-legacy-gen-2",
        configurationDigest: "ee".repeat(32),
      }],
      issuedAt: 1760010000000,
      expiresAt: 1760096400000,
    });

    assert.equal(Object.hasOwn(derived.successorPolicyBody.target, "giveUpLive"), false);
    assert.equal(canonicalDigest(legacyPriorPolicy), "012c660604bf1a13819243ebed683ec1be82efd3bf343b1ac89032a7a727bcb7");
    assert.equal(
      web2TargetDigest(legacyPriorPolicy.target, legacyPriorPolicy.ingress, legacyPriorPolicy.nativeRuntimeDirectory),
      "034d71266e4eff782914c8ba07494c64cc699fa9f7ec82b125968ee5c0b7ebe8",
    );
    assert.equal(canonicalDigest(derived.successorPolicyBody), "b983593c6d3216f6d28cdae4dd5af883b86c557b1d45fe4a724d3a75556989fd");
    assert.equal(derived.targetDigest, "573acb62764b1e72425ef9ba0ff7138aaedaa05c1f4e06fc3dba2ab8facc4155");
    assert.equal(canonicalDigest(derived.unsignedControllerCommitment), "80a03338fb51d482ef64646eefe5c974b3f803d17086c1178e29c79e38b6e0d6");
  });

  it("binds target.giveUpLive into owner EIP-712 targetDigest, refuses reuse, and drops kept giveUpLive on the next upgrade", async (t) => {
    const client = await chain(t);
    const priorLive: Extract<Web2LivePolicySelection, { enabled: true }> = {
      schema: "pirate.web2-live-policy/1",
      enabled: true,
      hostWallet: "0x" + "12".repeat(20),
      swarmNodeUrl: "https://node.example.test:8443/api",
      swarmGatewayUrl: "https://gateway.example.test:8444/content",
      feedKeyFile: "/run/pirate-live/feed.key",
      nodeAuthTokenFile: "/run/pirate-live/node.token",
      paidOwner: "0x" + "34".repeat(20),
      gnosisRpcUrls: ["https://gnosis-a.example.test", "https://gnosis-b.example.test"],
    };
    const fx = await createSyntheticFixture({ priorLive });
    t.after(() => fx.cleanup());
    await writePrivateFile(
      join(fx.candidateReleaseRoot, "migration-plan.json"),
      fx.candidateEntries.get("migration-plan.json")!.content,
    );

    const makeGiveUp = (
      id: string,
      nonce: string,
      overrides: Partial<Pick<Web2GiveUpLiveTransition, "state" | "paymentState">> = {},
    ): Web2GiveUpLiveTransition => {
      const state = overrides.state ?? "preparing";
      const paymentState = overrides.paymentState ?? "releasable";
      const payload = {
        id,
        code: "web2_live_paid_capture_active" as const,
        paid: true,
        state,
        replayUntil: "2027-01-01T12:00:00.000Z",
        storageFundingUntil: null,
        paymentState,
        consequences: [
          `Paid Live ${id} is recorded as ${state === "preparing" ? "being prepared" : "running"}. Giving it up ends that broadcast.`,
          paymentState === "releasable"
            ? "Payment: no playlist was confirmed for this preparing start, so retiring the failed start may still release its payment for reuse."
            : "Payment: its payment was already used and cannot be reused.",
          "Replay and storage: Its planned replay window ends at 2027-01-01 12:00:00 UTC. When its paid storage funding expires is not stored in the local database (unknown offline).",
          "Not lost: already stored and confirmed pieces, any separate waiting paid Live or open quote, and the rest of the community's data stay untouched.",
        ],
      };
      return {
        schema: "pirate.web2-live-give-up/1",
        ...payload,
        consequenceSha256: giveUpLiveConsequenceDigest(payload),
        approvalNonce: nonce,
      };
    };

    const prepareWith = async (label: string, giveUpLive?: Web2GiveUpLiveTransition) => {
      const outDir = join(fx.root, "out-" + label);
      const { candidate } = fx.config;
      const derived = deriveWeb2SuccessorInputs({
        sourceHead: GEN2_SOURCE_HEAD,
        sourceTree: CANDIDATE_TREE,
        installedReleaseRoot: candidate.installedReleaseRoot,
        imageId: candidate.imageId,
        builtArtifacts: fx.primaryBuild.builtArtifacts,
        priorPolicy: fx.priorPolicyBody,
        originalPlan: fx.originalPlanBody,
        successorContainers: candidate.successorContainers,
        ...(giveUpLive ? { giveUpLive } : {}),
        issuedAt: candidate.issuedAt,
        expiresAt: fx.candidateExpiresAt,
      });
      const approvalBody: Web2ApprovedReleaseRecord = {
        ...fx.approvalBody,
        targetDigest: derived.targetDigest,
        parametersDigest: canonicalDigest({
          ...fx.approvalParameters,
          ...(giveUpLive ? { giveUpLive } : {}),
        }),
      };
      const approvalDir = join(fx.root, "approvals-" + label);
      await mkdir(approvalDir, { mode: 0o700 });
      const approvalFile = join(approvalDir, "approval.json");
      await writePrivateFile(
        approvalFile,
        JSON.stringify(signRecord(approvalBody, fx.approvalAuthority.trust, fx.approvalAuthority.privateKey)),
      );
      const configFile = join(fx.root, "prepare-" + label + ".json");
      const { signingAdmissionsFile: _admissions, ...baseConfig } = fx.config;
      const prepCfg: Web2UpgradePrepareConfiguration = {
        ...baseConfig,
        approval: {
          ...fx.config.approval,
          recordFile: approvalFile,
          expectedTrustPublicKeySha256: canonicalPublicKeyIdentity(fx.approvalAuthority.trust),
        },
        candidate: {
          ...candidate,
          ...(giveUpLive ? { giveUpLive } : {}),
        },
        outputs: { outputDirectory: outDir },
      };
      await writePrivateFile(configFile, JSON.stringify(prepCfg));
      const outcome = await prepareWeb2UpgradeCandidate(configFile, { now: () => BASE_TIME });
      const request = await readPrivateJSON<Web2UpgradeSigningRequest>(outcome.outputPaths.signingRequestFile);
      const directory = join(fx.root, "owner-" + label);
      await mkdir(directory, { mode: 0o700 });
      const [frontPort, innerPort] = await availablePorts(2);
      const pageCfg: Web2UpgradeApprovalConfiguration = {
        schema: "pirate.web2-upgrade-approval-page/1",
        prepareFile: configFile,
        prepareSha256: sha256(await readFile(configFile)),
        expectedTrustPublicKeySha256: canonicalPublicKeyIdentity(fx.approvalAuthority.trust),
        planDigest: outcome.planDigest,
        requestSha256: sha256(await readFile(outcome.outputPaths.signingRequestFile)),
        reviewSha256: sha256(await readFile(outcome.outputPaths.reviewDiffFile)),
        directory,
        frontPort: frontPort!,
        innerPort: innerPort!,
      };
      return { outcome, request, pageCfg, derived };
    };

    const plain = await prepareWith("plain");
    const giveUpLive = makeGiveUp("live-down-1", "a".repeat(64));
    const withGiveUp = await prepareWith("giveup", giveUpLive);

    // 1. target.giveUpLive changes targetDigest and the EIP-712 InstallationPlan commitment signed by the owner.
    assert.notEqual(withGiveUp.request.targetDigest, plain.request.targetDigest);
    assert.notEqual(
      canonicalDigest(withGiveUp.request.unsignedControllerCommitment),
      canonicalDigest(plain.request.unsignedControllerCommitment),
    );
    assert.deepEqual(withGiveUp.request.successorPolicyBody.target.giveUpLive, giveUpLive);
    assert.equal(Object.hasOwn(plain.request.successorPolicyBody.target, "giveUpLive"), false);

    // 2. Owner approval view shows the Live, all consequence lines, consequence digest, and attempt nonce.
    const approval = await createUpgradeApproval(withGiveUp.pageCfg, { now: () => BASE_TIME, client });
    const view = approval.snapshot();
    assert.equal(view.state, "review");
    assert(view.changes.some((row) => row.label === "Live given up" && row.text.includes("live-down-1")));
    assert(view.changes.some((row) => row.label === "Live consequences" && row.text.includes("not stored in the local database")));
    for (const line of giveUpLive.consequences) assert(view.during.includes(line), line);
    assert(view.details.some((row) => row.label === "Live given up" && row.text === "live-down-1"));
    assert(view.details.some((row) => row.label === "Live consequence digest" && row.text === giveUpLive.consequenceSha256));
    assert(view.details.some((row) => row.label === "Live approval attempt" && row.text === giveUpLive.approvalNonce));

    // 3. An EIP-712 signature made for the plain plan (without giveUpLive) is rejected on the giveUpLive page!
    const plainSignature = await sign(plain.request);
    await assert.rejects(
      approval.approve({ planDigest: withGiveUp.pageCfg.planDigest, requestDigest: view.signing.requestDigest, signature: plainSignature }),
      /web2_upgrade_approval_signature_invalid/,
    );

    // 4. Signing the exact giveUpLive EIP-712 typed data succeeds, and saved approval cannot be reused.
    const giveUpSignature = await sign(withGiveUp.request);
    await approval.approve({ planDigest: withGiveUp.pageCfg.planDigest, requestDigest: view.signing.requestDigest, signature: giveUpSignature });
    const verified = await verifyOwnerUpgradeApproval(withGiveUp.pageCfg, { now: () => BASE_TIME, client });
    assert.equal(verified.commitment.targetDigest, withGiveUp.request.targetDigest);
    await assert.rejects(createUpgradeApproval(withGiveUp.pageCfg, { now: () => BASE_TIME, client }), /web2_upgrade_approval_fresh_required/);

    // 5. Replaying the saved approval against a different nonce, different Live id, changed consequences, or plain plan fails.
    for (const [label, mutated] of [
      ["nonce", makeGiveUp("live-down-1", "b".repeat(64))],
      ["id", makeGiveUp("live-down-2", "c".repeat(64))],
      ["consequences", makeGiveUp("live-down-1", "d".repeat(64), { state: "live", paymentState: "spent" })],
      ["plain", undefined],
    ] as const) {
      const other = await prepareWith("other-" + label, mutated);
      await writePrivateFile(
        join(other.pageCfg.directory, "owner-approval.json"),
        await readFile(join(withGiveUp.pageCfg.directory, "owner-approval.json")),
      );
      await assert.rejects(
        verifyOwnerUpgradeApproval(other.pageCfg, { now: () => BASE_TIME, client }),
        /web2_upgrade_approval_mismatch/,
        label,
      );
    }

    // 6. Next upgrade (gen 2 -> gen 3) from a policy carrying kept historical target.giveUpLive:
    //    (a) without --give-up-live: drops target.giveUpLive cleanly; describeUpgrade accepts and shows no Live given up;
    //    (b) with --give-up-live reusing the old nonce: refused (web2_live_give_up_nonce_reused);
    //    (c) with --give-up-live using a fresh nonce: starts from a policy without the old giveUpLive and binds only the new one;
    //    (d) Docker binary transition from a policy carrying kept target.giveUpLive works cleanly.
    const gen2Policy = withGiveUp.request.successorPolicyBody;
    const gen2Release = withGiveUp.request.successorBootstrapBody;
    const nextBase = {
      sourceHead: GEN2_SOURCE_HEAD,
      sourceTree: CANDIDATE_TREE,
      installedReleaseRoot: join(fx.root, "releases", "gen-3"),
      imageId: fx.config.candidate.imageId,
      builtArtifacts: fx.primaryBuild.builtArtifacts,
      priorPolicy: gen2Policy,
      originalPlan: fx.originalPlanBody,
      successorContainers: fx.config.candidate.successorContainers.map((c) => ({ ...c, name: "pirate-web2-gen-3" })),
      issuedAt: fx.config.candidate.issuedAt + 1000,
      expiresAt: fx.candidateExpiresAt,
    };
    const gen3Plain = deriveWeb2SuccessorInputs(nextBase);
    assert.equal(Object.hasOwn(gen3Plain.successorPolicyBody.target, "giveUpLive"), false);
    const planBytes = fx.candidateEntries.get("migration-plan.json")!.content;
    const gen3Desc = describeUpgrade({
      prior: gen2Policy,
      next: gen3Plain.successorPolicyBody,
      priorRelease: gen2Release,
      nextRelease: gen3Plain.successorBootstrapBody,
      priorMigrationPlan: planBytes,
      nextMigrationPlan: planBytes,
    });
    assert.equal(gen3Desc.changes.some((row) => row.label === "Live given up"), false);

    assert.throws(
      () => deriveWeb2SuccessorInputs({ ...nextBase, giveUpLive }),
      /web2_live_give_up_nonce_reused/,
    );
    const gen3FreshGiveUp = makeGiveUp("live-down-3", "e".repeat(64));
    const gen3WithGiveUp = deriveWeb2SuccessorInputs({ ...nextBase, giveUpLive: gen3FreshGiveUp });
    assert.deepEqual(gen3WithGiveUp.successorPolicyBody.target.giveUpLive, gen3FreshGiveUp);
    assert.notEqual(gen3WithGiveUp.targetDigest, gen3Plain.targetDigest);

    // Tampered consequenceSha256 or reused nonce is refused by describeUpgrade too.
    assert.throws(
      () => describeUpgrade({
        prior: gen2Policy,
        next: {
          ...gen3Plain.successorPolicyBody,
          target: { ...gen3Plain.successorPolicyBody.target, giveUpLive },
        },
        priorRelease: gen2Release,
        nextRelease: gen3Plain.successorBootstrapBody,
        priorMigrationPlan: planBytes,
        nextMigrationPlan: planBytes,
      }),
      /web2_upgrade_approval_unexplained_change/,
    );
    assert.throws(
      () => describeUpgrade({
        prior: gen2Policy,
        next: {
          ...gen3Plain.successorPolicyBody,
          target: {
            ...gen3Plain.successorPolicyBody.target,
            giveUpLive: { ...gen3FreshGiveUp, consequenceSha256: "f".repeat(64) },
          },
        },
        priorRelease: gen2Release,
        nextRelease: gen3Plain.successorBootstrapBody,
        priorMigrationPlan: planBytes,
        nextMigrationPlan: planBytes,
      }),
      /web2_upgrade_approval_unexplained_change/,
    );

    // Docker client transition after a generation with kept target.giveUpLive strips giveUpLive and passes continuity.
    const nextDockerSha = "12".repeat(32);
    const dockerNext = deriveWeb2SuccessorInputs({ ...nextBase, dockerSha256: nextDockerSha });
    assert.equal(Object.hasOwn(dockerNext.successorPolicyBody.target, "giveUpLive"), false);
    assert.ok(deriveDockerBinaryTransition(gen2Policy, dockerNext.successorBootstrapBody.artifactDigest, nextDockerSha));
    requireDockerBinaryContinuity(gen2Policy, dockerNext.successorPolicyBody);
  });

  it("kept target.giveUpLive authorizes nothing during renewal, restart, repair, or return from a copy", async (t) => {
    const priorLive: Extract<Web2LivePolicySelection, { enabled: true }> = {
      schema: "pirate.web2-live-policy/1",
      enabled: true,
      hostWallet: "0x" + "12".repeat(20),
      swarmNodeUrl: "https://node.example.test:8443/api",
      swarmGatewayUrl: "https://gateway.example.test:8444/content",
      feedKeyFile: "/run/pirate-live/feed.key",
      nodeAuthTokenFile: "/run/pirate-live/node.token",
      paidOwner: "0x" + "34".repeat(20),
      gnosisRpcUrls: ["https://gnosis-a.example.test", "https://gnosis-b.example.test"],
    };
    const fx = await createSyntheticFixture({ priorLive });
    t.after(() => fx.cleanup());
    const feedKeyFile = join(fx.root, "live-feed.key");
    const feedKeyHex = "33".repeat(32);
    await writePrivateFile(feedKeyFile, feedKeyHex + "\n");
    const feedOwner = privateKeyToAccount(("0x" + feedKeyHex) as Hex).address.slice(2).toLowerCase();
    const liveWithKey = { ...priorLive, feedKeyFile };
    const giveUpPayload = {
      id: "b-active-1",
      code: "web2_live_paid_capture_active" as const,
      paid: true,
      state: "live" as const,
      replayUntil: "2027-01-01T12:00:00.000Z",
      storageFundingUntil: null,
      paymentState: "spent" as const,
      consequences: [
        "Paid Live b-active-1 is recorded as running. Giving it up ends that broadcast for good.",
        "Payment: its payment was already used and cannot be reused.",
      ],
    };
    const keptGiveUp: Web2GiveUpLiveTransition = {
      schema: "pirate.web2-live-give-up/1",
      ...giveUpPayload,
      consequenceSha256: giveUpLiveConsequenceDigest(giveUpPayload),
      approvalNonce: "a".repeat(64),
    };

    // Create a minimal SQLite database with an active paid Live broadcast matching keptGiveUp.id.
    const dbDir = join(fx.root, "state-live", "database", "d1");
    const maintDir = join(fx.root, "state-live", "maintenance");
    await mkdir(dbDir, { recursive: true, mode: 0o700 });
    await mkdir(maintDir, { recursive: true, mode: 0o700 });
    const dbPath = join(dbDir, "application.sqlite");
    const db = new DatabaseSync(dbPath);
    t.after(() => db.close());
    db.exec(`
      CREATE TABLE native_application_original (singleton INTEGER PRIMARY KEY);
      CREATE TABLE _pirate_linux_migrations (name TEXT PRIMARY KEY);
      CREATE TABLE _pirate_web2_schema (name TEXT PRIMARY KEY);
      CREATE TABLE live_broadcasts (community_id TEXT, setup_id TEXT, broadcast_id TEXT, admission_state TEXT, created_at_ms INTEGER, broadcast_json TEXT);
      CREATE TABLE live_swarm_publications (community_id TEXT, broadcast_id TEXT, feed_owner TEXT, feed_topic TEXT, final_sequence INTEGER);
      CREATE TABLE live_swarm_publication_events (community_id TEXT, broadcast_id TEXT, sequence INTEGER, path TEXT, kind TEXT, status TEXT, byte_length INTEGER, received_at_ms INTEGER, feed_index TEXT);
      CREATE TABLE live_paid_orders (community_id TEXT, setup_id TEXT, account_id TEXT, nonce TEXT, owner TEXT, host_wallet TEXT, tx TEXT, expires_ms INTEGER);
    `);
    db.prepare("INSERT INTO live_broadcasts VALUES (?,?,?,?,?,?)")
      .run(COMMUNITY_ID, "s1", "b-active-1", "live", BASE_TIME, JSON.stringify({ replayUntilMs: BASE_TIME + 3_600_000 }));
    db.prepare("INSERT INTO live_swarm_publications VALUES (?,?,?,?,NULL)")
      .run(COMMUNITY_ID, "b-active-1", feedOwner, "00".repeat(32));
    db.prepare("INSERT INTO live_paid_orders VALUES (?,?,?,?,?,?,?,?)")
      .run(COMMUNITY_ID, "s-wait", "acct-1", "n1", liveWithKey.paidOwner, liveWithKey.hostWallet, "0x" + "11".repeat(32), BASE_TIME + 3_600_000);

    const policyWithKeptGiveUp: Web2RuntimeBindingPolicy = {
      ...fx.priorPolicyBody,
      generation: 2,
      live: liveWithKey,
      target: {
        ...fx.priorPolicyBody.target,
        maintenanceDirectory: maintDir,
        livePolicyDigest: canonicalDigest(liveWithKey),
        giveUpLive: keptGiveUp,
      },
      graph: {
        ...fx.priorPolicyBody.graph,
        stateRoots: { ...fx.priorPolicyBody.graph.stateRoots, database: join(fx.root, "state-live", "database") },
      },
    };

    // 1. Renewal: policy feature validation accepts kept historical giveUpLive and gives up no Live.
    await t.test("renewal with kept target.giveUpLive gives up no Live", async () => {
      const priorPlanBytes = await readFile(join(fx.priorReleaseRoot, "migration-plan.json"));
      await validateWeb2PolicyFeatures(policyWithKeptGiveUp, fx.priorBootstrapBody, priorPlanBytes);
      await assert.rejects(requireSettledPaidLive(policyWithKeptGiveUp, BASE_TIME), /web2_live_paid_capture_active/);
    });

    // 2. Restart: boot resolution and applying policy features keep target.giveUpLive inert and give up no Live.
    await t.test("restart with kept target.giveUpLive gives up no Live", async () => {
      const boot = await resolveWeb2ServiceBootCommand(fx.config.serviceConfigurationFile);
      assert.equal(boot.installationId, INSTALLATION_ID);
      const appliedGraph = applyWeb2PolicyFeatures(
        { ...policyWithKeptGiveUp.graph, directoryRuntimeBinding: JSON.stringify(fx.originalPlanBody.draft.deployment) },
        policyWithKeptGiveUp,
        fx.originalPlanBody.draft,
      );
      assert.equal(Object.hasOwn(appliedGraph, "giveUpLive"), false);
      await assert.rejects(requireSettledPaidLive(policyWithKeptGiveUp, BASE_TIME), /web2_live_paid_capture_active/);
    });

    // 3. Repair: next repair upgrade without --give-up-live drops kept giveUpLive, and CLI refuses unpaired --give-up-live.
    await t.test("repair with kept target.giveUpLive gives up no Live", async () => {
      const repairDerived = deriveWeb2SuccessorInputs({
        sourceHead: GEN2_SOURCE_HEAD,
        sourceTree: CANDIDATE_TREE,
        installedReleaseRoot: fx.config.candidate.installedReleaseRoot,
        imageId: fx.config.candidate.imageId,
        builtArtifacts: fx.primaryBuild.builtArtifacts,
        priorPolicy: policyWithKeptGiveUp,
        originalPlan: fx.originalPlanBody,
        successorContainers: fx.config.candidate.successorContainers.map((c) => ({ ...c, name: "pirate-web2-gen-3" })),
        issuedAt: fx.config.candidate.issuedAt,
        expiresAt: fx.candidateExpiresAt,
      });
      assert.equal(Object.hasOwn(repairDerived.successorPolicyBody.target, "giveUpLive"), false);
      const upgradeCliPath = join(process.cwd(), "deploy/linux/web2-upgrade-cli.ts");
      const unpaired = await execFileAsync(
        process.execPath,
        [upgradeCliPath, "--config", fx.configFile, "--action", "upgrade", "--site-down-live", "--give-up-live", "b-active-1"],
        { encoding: "utf8" },
      ).then(() => null, (error: Error & { stderr?: string }) => error);
      assert.ok(unpaired, "CLI must refuse --give-up-live without --give-up-live-nonce");
      assert.match(String(unpaired.stderr ?? ""), /web2_upgrade_cli_args_invalid/);
    });

    // 4. Return from a copy: requiredLiveRecords preserves Live records and kept giveUpLive gives up no Live.
    await t.test("return from a copy with kept target.giveUpLive gives up no Live", async () => {
      const tables = new Set(["live_broadcasts", "live_swarm_publications", "live_swarm_publication_events", "live_paid_orders"]);
      const missingCopy = requiredLiveRecords(db, (name) => tables.has(name), new Set());
      assert.equal(missingCopy.gone.size, 1);
      const presentCopy = requiredLiveRecords(
        db,
        (name) => tables.has(name),
        new Set([liveSetupKey(COMMUNITY_ID, "s-wait")]),
      );
      assert.equal(presentCopy.orders.size, 1);
      assert.equal(presentCopy.gone.size, 0);
      await assert.rejects(requireSettledPaidLive(policyWithKeptGiveUp, BASE_TIME), /web2_live_paid_capture_active/);
    });
  });
});
