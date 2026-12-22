/**
 * Failure modes enumerated before implementation (per repository testing rules):
 *
 * 1. Insecure filesystem permissions or links:
 *    - Private config/runtime/backend/control/binding/maintenance/state directories
 *      with group/other permission bits (mode & 0o077) or symlinks.
 *    - Private JSON files (web2-local-installation.json, runtimeProfileFile,
 *      service-secrets/backend.json, active-web2-service.json, maintenance-guard.json,
 *      signed host records) with mode & 0o077, nlink !== 1, symlink, or wrong uid.
 *    - SQLite main or -wal files that are symlinks, hardlinks (nlink !== 1),
 *      foreign uid, or world-writable.
 *
 * 2. Identity, schema, and cryptographic mismatches:
 *    - web2-local-installation.json missing/extra keys or wrong schema.
 *    - Invalid Ed25519 signature on release, bindingPolicy, web2-original.json,
 *      activations, or currentAdmissionFile.
 *    - installationId mismatch across runtimeProfile, backend.json, bindingPolicy,
 *      web2-original.json, pin_installation, or active lease/guard records.
 *    - bootstrap/trust digest mismatch between web2-local-installation.json and
 *      service-secrets/backend.json.
 *    - Unknown --job <id> or invalid jobId syntax.
 *
 * 3. Unstable SQLite snapshots and live-writer hazards:
 *    - Opening original SQLite files through SQLite (mutates mtime/creates -shm/-wal).
 *    - Non-empty rollback -journal file present during copy.
 *    - Main .sqlite or -wal file dev/ino/size/mtimeNs/ctimeNs changing during copy,
 *      or -wal/-journal appearing/disappearing mid-copy.
 *    - Corrupt snapshot failing PRAGMA integrity_check(1).
 *
 * 4. Revision, safe-head, receipt-slot, and policy conflation:
 *    - Conflating configurationRevision, publicationRevision, and jobRowRevision.
 *    - Substituting install-time enrollment safeBlock or receipt blockNumber for
 *      live safeHead.
 *    - Equating local chain_receipt_json presence (which lacks transactionIndex per
 *      post-chain.ts) with verified receipt-slot inclusion.
 *    - Deriving a job's step sequence from current community config instead of the
 *      job's captured authority_json.policy (jobSteps).
 *
 * 5. Secret leakage and non-sanitized errors:
 *    - Emitting backend secrets (rpcTransportUrl credentials, keyAuthenticationFile,
 *      keyAgent paths), lease_token, signedTransaction bytes, queue message bodies,
 *      raw lyrics/metadata, raw provider receipts, or stack traces/line numbers.
 *
 * 6. Chain-read opt-in hazards (--chain-read):
 *    - Contacting RPC when --chain-read is not set.
 *    - Accepting an arbitrary RPC URL argument on the CLI instead of the installed
 *      backend.json rpcTransportUrl.
 *    - Accepting wrong eth_chainId (must be 6343), redirects, oversized responses,
 *      receipt above safe head, reverted receipt, missing/duplicate tx hash, or
 *      block transactionIndex slot mismatch.
 *
 * 7. Publisher balance and low balance job facts:
 *    - Taking the publisher address from anything but the signed binding policy's
 *      publisherCustody.publisher, or accepting a tampered or malformed selection.
 *    - Emitting the custody keyReference, a raw RPC error or an unbounded quantity.
 *    - Reading a balance offline, before chain 6343 is confirmed, or at a block
 *      other than the reported safe block.
 *    - Presenting a failed or malformed read as an empty balance.
 *    - Counting another community's jobs, finished jobs or other error codes, or
 *      reporting zero when the community or job table is unknown.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";
import { canonical, hashJson } from "../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
  OWNER_POLICY_HASH,
  OWNER_POLICY_VERSION,
} from "../packages/community/owner-policy.ts";
import { processIdentity } from "../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../deploy/linux/installed-records.ts";
import {
  inspectWeb2Host,
  Web2HostInspectError,
  type Web2HostInspectionReport,
} from "../deploy/linux/web2-host-inspect.ts";

const execFileAsync = promisify(execFile);
const CLI_PATH = resolve("deploy/linux/web2-host-inspect-cli.ts");

const SECRET_RPC_TOKEN = "super-secret-rpc-token-998877";
const SECRET_LEASE_TOKEN = "secret-lease-token-abcdef123456";
const SECRET_SIGNED_TX = "0x02f870deadbeefcafebabe00112233445566778899aabbccddeeff";
const SECRET_QUEUE_BODY = "secret-queue-payload-never-emit";
const SECRET_LYRICS = "secret-unreleased-lyrics-line-one";
const SECRET_KEY_AUTH_CONTENT = "secret-key-agent-auth-token-xyz";
const CUSTODY_REFERENCE_SENTINEL = "publisher-key-reference-never-emit";
const RAW_RPC_ERROR = "raw-provider-error-never-emit";

const SAMPLE_TX_HASH =
  "0x" + "11".repeat(32);
const SAMPLE_BLOCK_HASH =
  "0x" + "22".repeat(32);
const SAMPLE_SAFE_HASH =
  "0x" + "33".repeat(32);
const SAMPLE_ENROLL_SAFE_HASH =
  "0x" + "44".repeat(32);
const SAMPLE_POST_ID =
  "0x" + "55".repeat(32);
const SAMPLE_COMMUNITY_ID =
  "0x" + "66".repeat(32);
const SAMPLE_PUBLISHER = "0x00000000000000000000000000000000000000aa";
// Differs from the install plan publisher so a wrong source is visible.
const CUSTODY_PUBLISHER = "0x00000000000000000000000000000000000000Ee";
const SAMPLE_CUSTODY = { keyReference: CUSTODY_REFERENCE_SENTINEL, generation: 1, publisher: CUSTODY_PUBLISHER };
const LOW_BALANCE_CODE = "publication_publisher_balance_low";
const SAMPLE_CONTROLLER = "0x00000000000000000000000000000000000000bb";
const SAMPLE_POSTS_CONTRACT = "0x00000000000000000000000000000000000000cc";
const SAMPLE_LEARNING_CONTRACT = "0x00000000000000000000000000000000000000dd";

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function writePrivateJson(filePath: string, value: unknown) {
  await writeFile(filePath, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(filePath, 0o600);
}

interface HostFixtureOptions {
  installationId?: string;
  backendInstallationId?: string;
  pinInstallationId?: string;
  jobPhase?: string;
  jobErrorCode?: string | null;
  jobPolicy?: "catalog" | "owner";
  jobLeaseUntil?: number;
  jobDueAt?: number;
  jobRowRevision?: number;
  jobConfigRevision?: number;
  publicationRevision?: number;
  ownerWindowExpiresAt?: number;
  includeMaintenanceGuard?: boolean;
  includeUpgradeJournal?: boolean;
  includePrivatePractice?: boolean;
  includeDeadControlLock?: boolean;
  includeReceiptCheck?: boolean;
  leaveUncheckpointedWal?: boolean;
  extraQueuePending?: boolean;
  publisherCustody?: unknown;
  /** Fields of the signed policy that select a second name. */
  names?: { hnsRedirect?: object; ensMirrorAdmissionSha256?: string };
  /** The first plan was signed on inclusion, before its block was safe. */
  enrolledOnInclusion?: boolean;
}

async function createInstalledHostFixture(opts: HostFixtureOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), "pirate-inspect-test-"));
  await chmod(root, 0o700);

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const trust: TrustAnchor = {
    keyId: "test-issuer-key-1",
    spki: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  };
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });

  const installationId = opts.installationId ?? "inst-web2-inspect-01";
  const nowMs = 1_765_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  const releaseRoot = join(root, "release");
  const configDir = join(root, "config");
  const secretsDir = join(configDir, "service-secrets");
  const controlDir = join(root, "control");
  const wizardDir = join(root, "wizard");
  const pairingDir = join(root, "pairing");
  const bindingDir = join(root, "binding");
  const admissionDir = join(root, "admission");
  const maintenanceDir = join(root, "maintenance");
  const stateRoot = join(root, "state");
  const dbRoot = join(stateRoot, "database");
  const jobsRoot = join(stateRoot, "jobs");
  const objectsRoot = join(stateRoot, "objects");
  const readinessRoot = join(stateRoot, "readiness");
  const pinJournalDir = join(wizardDir, "community-pin-journal");

  for (const d of [
    releaseRoot,
    configDir,
    secretsDir,
    controlDir,
    wizardDir,
    pairingDir,
    bindingDir,
    admissionDir,
    maintenanceDir,
    stateRoot,
    dbRoot,
    jobsRoot,
    objectsRoot,
    readinessRoot,
    pinJournalDir,
  ]) {
    await mkdir(d, { recursive: true, mode: 0o700 });
    await chmod(d, 0o700);
  }

  const nodeSha = sha256Hex("fake-node-binary");
  const releaseFiles: Record<string, string> = {
    "toolchain/node": nodeSha,
    "toolchain/node_modules/tsx/dist/loader.mjs": sha256Hex("loader"),
    "toolchain/node_modules/tsx/package.json": sha256Hex("tsx"),
    "source/backend.ts": sha256Hex("backend"),
    "source/package.json": sha256Hex("pkg"),
    "source/deploy/linux/local-install-main.ts": sha256Hex("a"),
    "source/deploy/linux/local-installation.ts": sha256Hex("b"),
    "source/deploy/linux/web2-local-installation.ts": sha256Hex("c"),
    "source/deploy/linux/web2-launch.ts": sha256Hex("d"),
    "source/deploy/linux/web2-service.ts": sha256Hex("e"),
    "source/deploy/linux/web2-runtime-binding.ts": sha256Hex("f"),
    "source/packages/community/web2-native-business-binding.ts": sha256Hex("g"),
    "wizard/index.html": sha256Hex("html"),
  };
  const sourceHashes = { "backend.ts": releaseFiles["source/backend.ts"]! };
  const releaseBody = {
    schema: "pirate.linux-web2-bootstrap-release/1" as const,
    sourceHead: "a".repeat(40),
    sourceTree: "b".repeat(40),
    root: releaseRoot,
    sourceRoot: join(releaseRoot, "source"),
    execution: {
      node: "toolchain/node" as const,
      nodeSha256: nodeSha,
      nodeVersion: "v24.18.1" as const,
      loader: "toolchain/node_modules/tsx/dist/loader.mjs" as const,
      tsxVersion: "4.20.6" as const,
      backend: "source/backend.ts" as const,
    },
    files: releaseFiles,
    sourceHashes,
    artifactDigest: "0x" + canonicalDigest(releaseFiles),
    sourceDigest: "0x" + canonicalDigest(sourceHashes),
    imageId: "sha256:" + "c".repeat(64),
  };
  const signedRelease = signRecord(releaseBody, trust, pkcs8);

  const runtimeProfileFile = join(configDir, "web2-runtime-profile.json");
  await writePrivateJson(runtimeProfileFile, {
    schema: "pirate.linux-web2-runtime/1",
    installationId,
    backendConfigurationFile: join(releaseRoot, "source/backend.ts"),
    wizardDirectory: wizardDir,
    pairingNonceDirectory: pairingDir,
    frontPort: 3101,
    innerPort: 3102,
  });

  const configFile = join(configDir, "web2-local-installation.json");
  await writePrivateJson(configFile, {
    schema: "pirate.web2-local-installation/1",
    release: signedRelease,
    trust,
    runtimeProfileFile,
  });

  const selfProc = await processIdentity(process.pid);
  assert(selfProc, "self processIdentity must be available on Linux");

  const durableScope = "d".repeat(64);
  const hostFingerprint = "e".repeat(64);
  const currentAdmissionFile = join(admissionDir, "web2-host-admission.json");
  const bindingPolicyBody = {
    schema: "pirate.web2-runtime-binding-policy/1" as const,
    bootstrapArtifactDigest: releaseBody.artifactDigest,
    bootstrapSourceDigest: releaseBody.sourceDigest,
    installationId,
    generation: 2,
    issuedAt: nowMs - 60_000,
    expiresAt: nowMs + 86_400_000,
    origin: "https://community.example.test",
    hostFingerprint,
    graph: {
      installationId,
      releaseRoot,
      durableScope,
      stateRoots: {
        database: dbRoot,
        jobs: jobsRoot,
        objects: objectsRoot,
        readiness: readinessRoot,
        configuration: bindingDir,
      },
    },
    target: {
      installationId,
      maintenanceDirectory: maintenanceDir,
      stateRoot,
      hostWriters: [selfProc],
    },
    ingress: { origin: "https://community.example.test", ...(opts.names?.hnsRedirect ? { hnsRedirect: opts.names.hnsRedirect } : {}) },
    ...(opts.names?.ensMirrorAdmissionSha256 ? { ensMirrorAdmissionSha256: opts.names.ensMirrorAdmissionSha256 } : {}),
    currentAdmissionFile,
    bindingDirectory: bindingDir,
    nativeRuntimeDirectory: join(root, "native-runtime"),
    ...(opts.includePrivatePractice ? { privatePractice: { enabled: true } } : {}),
    ...(opts.publisherCustody !== undefined ? { publisherCustody: opts.publisherCustody } : {}),
  };
  const signedBindingPolicy = signRecord(bindingPolicyBody, trust, pkcs8);

  const keyAuthFile = join(secretsDir, "key-auth.txt");
  await writeFile(keyAuthFile, SECRET_KEY_AUTH_CONTENT, { mode: 0o600 });

  const backendFile = join(secretsDir, "backend.json");
  await writePrivateJson(backendFile, {
    schema: "pirate.production-web2-bootstrap/1",
    installationId: opts.backendInstallationId ?? installationId,
    controlDirectory: controlDir,
    bootstrap: signedRelease,
    trust,
    bindingPolicy: signedBindingPolicy,
    keyAuthenticationFile: keyAuthFile,
    keyAgent: {
      socket: join(secretsDir, "agent.sock"),
      web2SigningDirectory: join(secretsDir, "signing"),
    },
    rpcTransportUrl: `https://rpc.example.test/v1/${SECRET_RPC_TOKEN}`,
    wizardDirectory: wizardDir,
  });

  // Signed web2-original.json (install-time enrollment safeBlock = 50)
  const planId = "plan-01";
  const installPlanBody = {
    schema: "pirate.linux-web2-install-plan/1" as const,
    planId,
    installationId,
    durableScope,
    generation: 2,
    hostFingerprint,
    draft: {
      origin: "https://community.example.test",
      deployment: { profile: "web2-first-song/1" },
      enrollment: {
        enrollmentId: "0x" + "77".repeat(32),
        communityId: SAMPLE_COMMUNITY_ID,
      },
      configuration: {
        installationId: "0x" + "88".repeat(32),
        communityId: SAMPLE_COMMUNITY_ID,
        configurationRevision: 1,
        publisher: SAMPLE_PUBLISHER,
        controller: SAMPLE_CONTROLLER,
        postsContract: SAMPLE_POSTS_CONTRACT,
        chainId: 6343,
        app: { origin: "https://community.example.test" },
      },
    },
    enrollment: {
      schema: "pirate.linux-web2-enrollment-evidence/1" as const,
      transactionHash: "0x" + "99".repeat(32),
      registrationBlock: "48",
      registrationBlockHash: "0x" + "aa".repeat(32),
      ...(opts.enrolledOnInclusion
        ? { includedBlock: "50", includedBlockHash: SAMPLE_ENROLL_SAFE_HASH }
        : { safeBlock: "50", safeBlockHash: SAMPLE_ENROLL_SAFE_HASH }),
      observedAt: "2026-12-15T10:00:00Z",
      configurationRevision: 1,
      configurationSha256: "0x" + "bb".repeat(32),
    },
  };
  await writePrivateJson(
    join(bindingDir, "web2-original.json"),
    signRecord(installPlanBody, trust, pkcs8),
  );

  // Signed currentAdmissionFile
  await writePrivateJson(
    currentAdmissionFile,
    signRecord(
      {
        schema: "pirate.linux-web2-host-admission/1",
        installationId,
        communityId: SAMPLE_COMMUNITY_ID,
        generation: 2,
        issuedAt: nowMs - 30_000,
        expiresAt: nowMs + 86_400_000,
        hostFingerprint,
      },
      trust,
      pkcs8,
    ),
  );

  // Signed web2-publishing-activation.json with owner window
  const ownerWindowValidFrom = nowSec - 3600;
  const ownerWindowExpiresAt = opts.ownerWindowExpiresAt ?? nowSec + 7200;
  await writePrivateJson(
    join(admissionDir, "web2-publishing-activation.json"),
    signRecord(
      {
        schema: "pirate.web2-publishing-activation/1",
        installationId,
        generation: 2,
        planId,
        managedProfileGeneration: 3,
        attachment: {
          selection: {
            grant: {
              validFrom: ownerWindowValidFrom,
              expiresAt: ownerWindowExpiresAt,
            },
          },
        },
      },
      trust,
      pkcs8,
    ),
  );

  if (opts.includePrivatePractice) {
    await writePrivateJson(
      join(admissionDir, "web2-private-practice-activation.json"),
      signRecord(
        {
          schema: "pirate.web2-private-practice-activation/1",
          installationId,
          generation: 2,
          planId,
          communityId: SAMPLE_COMMUNITY_ID,
          configurationRevision: 2,
          learningRecords: SAMPLE_LEARNING_CONTRACT,
          danceOwnerContextExpiresAtSeconds: nowSec + 315_360_000,
        },
        trust,
        pkcs8,
      ),
    );
  }

  // Control lock + operation lease + optional maintenance guard
  const holder = opts.includeDeadControlLock
    ? { ...selfProc, hostPid: 999_999_999, hostStartTicks: "1" }
    : selfProc;
  await writePrivateJson(join(controlDir, "active-web2-service.json"), {
    schema: "pirate.web2-service-control/1",
    installationId,
    operationId: "web2-service-op-1",
    ownerKind: opts.includeDeadControlLock ? "web2-upgrade-cli" : undefined,
    holder,
  });

  const bootDir = join(controlDir, "service-boot-abc123");
  await mkdir(bootDir, { mode: 0o700 });
  await writePrivateJson(join(bootDir, "active-operation.json"), {
    operationId: "web2-service-op-1",
    installationId,
    intentDigest: "f".repeat(64),
    holder: selfProc,
  });
  await writePrivateJson(join(bootDir, "ingress-evidence.json"), {
    operationId: "web2-service-op-1",
    installationId,
    phase: "public-ingress-process",
    facts: { identity: selfProc },
  });
  const nativeBootDir = join(root, "native-runtime", "boot-001");
  await mkdir(nativeBootDir, { recursive: true, mode: 0o700 });
  await chmod(join(root, "native-runtime"), 0o700);
  await chmod(nativeBootDir, 0o700);
  await writePrivateJson(join(nativeBootDir, "serve-process.json"), {
    identity: selfProc,
  });

  if (opts.includeMaintenanceGuard) {
    await writePrivateJson(join(maintenanceDir, "maintenance-guard.json"), {
      schema: "pirate.maintenance-guard/1",
      installationId,
      operationId: "maint-op-1",
      intent: { relativePath: "intent.json", sha256: "1".repeat(64) },
      holder: selfProc,
    });
  }

  if (opts.includeUpgradeJournal) {
    await writePrivateJson(join(bindingDir, "web2-upgrade-journal.json"), {
      phase: "starting",
      rollbackFromPhase: null,
    });
  }

  // Wizard recovery original + marker
  const wizardPolicyHash = "2".repeat(64);
  await writePrivateJson(join(wizardDir, "web2-wizard-original.json"), {
    schema: "pirate.web2-wizard-original/1",
    policyHash: wizardPolicyHash,
    enrollment: {
      enrollmentId: "0x" + "77".repeat(32),
      operations: [
        {
          kind: "registration",
          state: "consumed",
          transactionHash: "0x" + "99".repeat(32),
          receipt: { transactionHash: "0x" + "99".repeat(32) },
        },
      ],
    },
  });
  await writeFile(
    join(wizardDir, "web2-wizard-initialized.json"),
    JSON.stringify({
      schema: "pirate.web2-wizard-initialized/1",
      policyHash: wizardPolicyHash,
    }) + "\n",
    { mode: 0o600 },
  );

  // 1) D1 application SQLite DB (nested below stateRoots.database in WAL mode)
  const nestedDbDir = join(dbRoot, "miniflare-D1DatabaseObject");
  await mkdir(nestedDbDir, { mode: 0o700 });
  const d1Path = join(nestedDbDir, "application.sqlite");
  const d1 = new DatabaseSync(d1Path);
  d1.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE media_submissions (
      submission_id TEXT PRIMARY KEY,
      post_id TEXT NOT NULL,
      metadata_json TEXT NOT NULL,
      upload_state TEXT NOT NULL
    );
    CREATE TABLE publication_jobs (
      job_id TEXT PRIMARY KEY,
      submission_id TEXT NOT NULL UNIQUE,
      input_hash TEXT NOT NULL,
      authority_json TEXT NOT NULL,
      phase TEXT NOT NULL,
      progress_json TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 0,
      lease_token TEXT,
      lease_until INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE external_operations (
      operation_id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      step TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      request_json TEXT NOT NULL,
      status TEXT NOT NULL,
      prepared_json TEXT,
      provider_id TEXT,
      result_json TEXT,
      error_code TEXT,
      started_at INTEGER,
      completed_at INTEGER,
      UNIQUE(job_id, step)
    );
    CREATE TABLE external_operation_reconciliations (
      operation_id TEXT NOT NULL,
      proof_sha256 TEXT NOT NULL,
      proof_json TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      PRIMARY KEY(operation_id, proof_sha256)
    );
    CREATE TABLE publication_catalog_obligations (
      job_id TEXT PRIMARY KEY,
      intent_json TEXT NOT NULL,
      intent_sha256 TEXT NOT NULL,
      reservation_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      posting_json TEXT,
      chain_receipt_json TEXT,
      promotion_receipt_json TEXT
    );
    CREATE TABLE publication_amendments (
      job_id TEXT PRIMARY KEY,
      amendment_sha256 TEXT NOT NULL UNIQUE,
      signed_json TEXT NOT NULL,
      predecessor_operation_id TEXT NOT NULL,
      successor_operation_id TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
  `);

  const jobId = "publication:sub-001";
  const submissionId = "sub-001";
  const isCatalog = (opts.jobPolicy ?? "catalog") === "catalog";
  const policyObj = isCatalog
    ? { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH }
    : { version: OWNER_POLICY_VERSION, sha256: OWNER_POLICY_HASH };
  const jobConfigRevision = opts.jobConfigRevision ?? 2;
  const pubRevision = opts.publicationRevision ?? 1;
  const jobRowRevision = opts.jobRowRevision ?? 7;
  const jobPhase = opts.jobPhase ?? "catalog_confirm";
  const jobErrorCode = opts.jobErrorCode ?? null;
  const jobLeaseUntil = opts.jobLeaseUntil ?? nowMs + 120_000;
  const jobDueAt = opts.jobDueAt ?? nowMs - 5_000;

  const authorityJson = canonical({
    communityId: SAMPLE_COMMUNITY_ID,
    configurationRevision: jobConfigRevision,
    policy: policyObj,
  });

  const pubResult = {
    transactionHash: SAMPLE_TX_HASH,
    blockHash: SAMPLE_BLOCK_HASH,
    blockNumber: "100",
    postId: SAMPLE_POST_ID,
    revision: pubRevision,
  };

  const progressJson = canonical({
    ...(isCatalog ? { catalog_reserve: { state: "ready" } } : { admission: { ok: true } }),
    pin_audio: { cid: "bafyaudio" },
    pin_lyrics: { cid: "bafylyrics" },
    pin_manifest: { cid: "bafymanifest" },
    publication: pubResult,
    ...(opts.includeReceiptCheck
      ? {
          resumePhase: "publication",
          receiptCheck: {
            binding: hashJson({ op: "op-pub", req: "r" }),
            revision: jobRowRevision,
            until: nowMs + 60_000,
          },
        }
      : {}),
  });

  d1.prepare(
    `INSERT INTO media_submissions(submission_id, post_id, metadata_json, upload_state) VALUES(?,?,?,?)`,
  ).run(
    submissionId,
    SAMPLE_POST_ID,
    JSON.stringify({ title: "Track", lyrics: { sourceText: SECRET_LYRICS } }),
    "sealed",
  );

  d1.prepare(
    `INSERT INTO publication_jobs(job_id, submission_id, input_hash, authority_json, phase, progress_json, revision, lease_token, lease_until, due_at, attempts, error_code, created_at, updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    jobId,
    submissionId,
    "0x" + "12".repeat(32),
    authorityJson,
    jobPhase,
    progressJson,
    jobRowRevision,
    SECRET_LEASE_TOKEN,
    jobLeaseUntil,
    jobDueAt,
    3,
    jobErrorCode,
    nowMs - 60_000,
    nowMs - 1_000,
  );

  const opPubId = "op-pub-001";
  const opAudioId = "op-pin-audio-001";
  d1.prepare(
    `INSERT INTO external_operations(operation_id, job_id, step, request_hash, request_json, status, prepared_json, provider_id, result_json, error_code, started_at, completed_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    opAudioId,
    jobId,
    "pin_audio",
    "0x" + "21".repeat(32),
    "{}",
    "confirmed",
    "{}",
    "pin-provider-1",
    canonical({ cid: "bafyaudio" }),
    null,
    nowMs - 50_000,
    nowMs - 45_000,
  );

  d1.prepare(
    `INSERT INTO external_operations(operation_id, job_id, step, request_hash, request_json, status, prepared_json, provider_id, result_json, error_code, started_at, completed_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    opPubId,
    jobId,
    "publication",
    "0x" + "31".repeat(32),
    "{}",
    opts.includeReceiptCheck ? "uncertain" : "confirmed",
    canonical({
      replay: {
        kind: "same_signed_transaction",
        signedTransaction: SECRET_SIGNED_TX,
        transactionHash: SAMPLE_TX_HASH,
      },
    }),
    SAMPLE_TX_HASH,
    opts.includeReceiptCheck ? null : canonical(pubResult),
    opts.includeReceiptCheck ? "reconcile_receipt_not_found" : null,
    nowMs - 30_000,
    opts.includeReceiptCheck ? null : nowMs - 20_000,
  );

  d1.prepare(
    `INSERT INTO external_operation_reconciliations(operation_id, proof_sha256, proof_json, observed_at) VALUES(?,?,?,?)`,
  ).run(opPubId, "0x" + "41".repeat(32), "{}", nowMs - 15_000);

  if (isCatalog) {
    const intentObj = {
      jobId,
      submissionId,
      communityId: SAMPLE_COMMUNITY_ID,
      postId: SAMPLE_POST_ID,
      configurationRevision: jobConfigRevision,
      publicationRevision: pubRevision,
    };
    const postingObj = {
      operationId: opPubId,
      requestHash: "0x" + "31".repeat(32),
      signedTransaction: SECRET_SIGNED_TX,
      transactionHash: SAMPLE_TX_HASH,
      nonce: 4,
    };
    d1.prepare(
      `INSERT INTO publication_catalog_obligations(job_id, intent_json, intent_sha256, reservation_id, state, posting_json, chain_receipt_json, promotion_receipt_json)
       VALUES(?,?,?,?,?,?,?,?)`,
    ).run(
      jobId,
      canonical(intentObj),
      hashJson(intentObj),
      "res-001",
      "receipt",
      canonical(postingObj),
      canonical(pubResult),
      null,
    );
  }

  // Note: do NOT checkpoint if leaveUncheckpointedWal !== false, so WAL has live frames!
  if (opts.leaveUncheckpointedWal === false) {
    d1.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  }
  d1.close();

  // 2) Queue SQLite DB in stateRoots.jobs (workerd _cf_KV + _cf_ALARM)
  const nestedJobsDir = join(jobsRoot, "queue-v1-" + "a".repeat(64));
  await mkdir(nestedJobsDir, { mode: 0o700 });
  const queueDbPath = join(nestedJobsDir, "queue.sqlite");
  const qdb = new DatabaseSync(queueDbPath);
  qdb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID;
    CREATE TABLE _cf_ALARM (id INTEGER PRIMARY KEY, time INTEGER);
  `);
  qdb.prepare("INSERT INTO _cf_KV(key, value) VALUES(?, ?)").run("identity", Buffer.from("id"));
  qdb.prepare("INSERT INTO _cf_KV(key, value) VALUES(?, ?)").run(
    "stats",
    Buffer.from(JSON.stringify({ pending: opts.extraQueuePending ? 1 : 0, dead: 1 })),
  );
  qdb.prepare("INSERT INTO _cf_KV(key, value) VALUES(?, ?)").run(
    "d:dead-msg-1",
    Buffer.from(SECRET_QUEUE_BODY),
  );
  if (opts.extraQueuePending) {
    const dueTs = nowMs + 15_000;
    qdb.prepare("INSERT INTO _cf_KV(key, value) VALUES(?, ?)").run(
      "m:msg-1",
      Buffer.from(SECRET_QUEUE_BODY),
    );
    qdb.prepare("INSERT INTO _cf_KV(key, value) VALUES(?, ?)").run(
      `t:${String(dueTs).padStart(16, "0")}:msg-1`,
      Buffer.from("msg-1"),
    );
    qdb.prepare("INSERT INTO _cf_ALARM(id, time) VALUES(1, ?)").run(dueTs);
  }
  qdb.close();

  // 3) Pin journal SQLite DB in wizardDirectory/community-pin-journal/pin-journal.sqlite
  const pinDbPath = join(pinJournalDir, "pin-journal.sqlite");
  const pdb = new DatabaseSync(pinDbPath);
  pdb.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE pin_installation (id INTEGER PRIMARY KEY CHECK(id=1), installation_id TEXT NOT NULL);
    CREATE TABLE owner_budget_windows (scope TEXT PRIMARY KEY, valid_from INTEGER NOT NULL, expires_at INTEGER NOT NULL, limits_sha256 TEXT NOT NULL);
    CREATE TABLE owner_releases (job_id TEXT PRIMARY KEY, release_key TEXT NOT NULL UNIQUE, owner_scope TEXT NOT NULL, request_hash TEXT NOT NULL, context_json TEXT NOT NULL, admission_sha256 TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE funded_pins (operation_id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, grant_hash TEXT NOT NULL, intent_json TEXT NOT NULL, state TEXT NOT NULL, provider_receipt_json TEXT, result_json TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE spending_budgets (scope TEXT NOT NULL, period TEXT NOT NULL, asset TEXT NOT NULL, ceiling TEXT NOT NULL, reserved TEXT NOT NULL DEFAULT '0', spent TEXT NOT NULL DEFAULT '0', version INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(scope,period,asset));
    CREATE TABLE spending_reservations (reservation_id TEXT NOT NULL, scope TEXT NOT NULL, period TEXT NOT NULL, asset TEXT NOT NULL, request_hash TEXT NOT NULL, amount TEXT NOT NULL, actual TEXT, status TEXT NOT NULL, PRIMARY KEY(reservation_id,scope,period,asset));
    CREATE TABLE video_pin_removals (operation_id TEXT PRIMARY KEY, completed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE video_pin_removal_attempts (id INTEGER PRIMARY KEY);
  `);
  pdb.prepare("INSERT INTO pin_installation(id, installation_id) VALUES(1, ?)").run(
    opts.pinInstallationId ?? installationId,
  );
  pdb.prepare(
    "INSERT INTO owner_budget_windows(scope, valid_from, expires_at, limits_sha256) VALUES(?,?,?,?)",
  ).run("owner-scope-1", ownerWindowValidFrom, ownerWindowExpiresAt, "a".repeat(64));
  pdb.prepare(
    "INSERT INTO owner_releases(job_id, release_key, owner_scope, request_hash, context_json, admission_sha256, created_at) VALUES(?,?,?,?,?,?,?)",
  ).run(jobId, "rel-key-1", "owner-scope-1", "b".repeat(64), "{}", "c".repeat(64), nowMs - 55_000);
  pdb.prepare(
    "INSERT INTO funded_pins(operation_id, request_hash, grant_hash, intent_json, state, provider_receipt_json, result_json, created_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    opAudioId,
    "0x" + "21".repeat(32),
    "d".repeat(64),
    "{}",
    "confirmed",
    JSON.stringify({ secretHeader: "never-leak-provider-receipt" }),
    canonical({ cid: "bafyaudio" }),
    nowMs - 49_000,
  );
  pdb.prepare(
    "INSERT INTO spending_budgets(scope, period, asset, ceiling, reserved, spent, version) VALUES(?,?,?,?,?,?,?)",
  ).run("owner-scope-1", "p1", "pin_adds", "10", "1", "1", 1);
  pdb.prepare(
    "INSERT INTO spending_reservations(reservation_id, scope, period, asset, request_hash, amount, actual, status) VALUES(?,?,?,?,?,?,?,?)",
  ).run("res-hold-1", "owner-scope-1", "p1", "pin_adds", "e".repeat(64), "1", null, "reserved");
  pdb.close();

  return {
    root,
    configFile,
    runtimeProfileFile,
    backendFile,
    d1Path,
    queueDbPath,
    pinDbPath,
    jobId,
    nowMs,
    rpcUrl: `https://rpc.example.test/v1/${SECRET_RPC_TOKEN}`,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

function assertNoSecrets(report: unknown) {
  const serialized = JSON.stringify(report);
  for (const secret of [
    SECRET_RPC_TOKEN,
    SECRET_LEASE_TOKEN,
    SECRET_SIGNED_TX,
    SECRET_QUEUE_BODY,
    SECRET_LYRICS,
    SECRET_KEY_AUTH_CONTENT,
    CUSTODY_REFERENCE_SENTINEL,
    RAW_RPC_ERROR,
    "never-leak-provider-receipt",
  ]) {
    assert(
      !serialized.includes(secret),
      `output must never contain secret substring: ${secret.slice(0, 12)}...`,
    );
  }
}

function makeFixtureRpcTransport(
  expectedUrl: string,
  handlers: {
    chainId?: string;
    safeBlockNumber?: string;
    safeBlockHash?: string;
    receipt?: Record<string, unknown> | null;
    fullBlock?: Record<string, unknown> | null;
    redirect?: boolean;
    oversized?: boolean;
    balance?: unknown;
    balanceResponse?: () => Response;
  },
) {
  const methods: string[] = [];
  const balanceParams: unknown[] = [];
  const transport = async (request: Request): Promise<Response> => {
    assert.equal(request.url, expectedUrl, "must only call installed backend rpcTransportUrl");
    assert.equal(request.method, "POST");
    if (handlers.redirect) {
      return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    }
    if (handlers.oversized) {
      return new Response("x".repeat(5 * 1024 * 1024), { status: 200 });
    }
    const body = (await request.json()) as { id: number; method: string; params?: unknown[] };
    methods.push(body.method);
    let result: unknown = null;
    if (body.method === "eth_chainId") {
      result = handlers.chainId ?? "0x18c7"; // 6343
    } else if (body.method === "eth_getBlockByNumber") {
      const [tag, fullTx] = body.params ?? [];
      if (tag === "safe" && fullTx === false) {
        result = {
          number: handlers.safeBlockNumber ?? "0x69", // 105
          hash: handlers.safeBlockHash ?? SAMPLE_SAFE_HASH,
        };
      } else if (fullTx === true) {
        result = handlers.fullBlock ?? {
          number: "0x64", // 100
          hash: SAMPLE_BLOCK_HASH,
          transactions: [
            { hash: "0x" + "01".repeat(32), transactionIndex: "0x0", blockHash: SAMPLE_BLOCK_HASH, blockNumber: "0x64" },
            { hash: SAMPLE_TX_HASH, transactionIndex: "0x1", blockHash: SAMPLE_BLOCK_HASH, blockNumber: "0x64" },
          ],
        };
      }
    } else if (body.method === "eth_getTransactionReceipt") {
      result =
        handlers.receipt !== undefined
          ? handlers.receipt
          : {
              transactionHash: SAMPLE_TX_HASH,
              blockNumber: "0x64", // 100
              blockHash: SAMPLE_BLOCK_HASH,
              transactionIndex: "0x1",
              status: "0x1",
            };
    } else if (body.method === "eth_getBalance") {
      balanceParams.push(body.params);
      if (handlers.balanceResponse) return handlers.balanceResponse();
      result = handlers.balance;
    } else {
      throw new Error(`unexpected RPC method: ${body.method}`);
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { transport, methods, balanceParams };
}

function insertPublicationJob(
  dbPath: string,
  job: { id: string; updatedAt: number; communityId?: string; phase?: string; errorCode?: string; authorityJson?: string },
) {
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO publication_jobs(job_id, submission_id, input_hash, authority_json, phase, due_at, error_code, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
    ).run(
      job.id,
      `sub-${job.id}`,
      "0x" + "12".repeat(32),
      job.authorityJson ?? canonical({ communityId: job.communityId ?? SAMPLE_COMMUNITY_ID }),
      job.phase ?? "publication",
      job.updatedAt,
      job.errorCode ?? LOW_BALANCE_CODE,
      job.updatedAt,
      job.updatedAt,
    );
  } finally {
    db.close();
  }
}

test("publisher address comes only from signed custody and stays offline without chain read", async () => {
  const fx = await createInstalledHostFixture({ publisherCustody: SAMPLE_CUSTODY });
  try {
    let rpcCalled = false;
    const report = await inspectWeb2Host({
      configurationFile: fx.configFile,
      now: () => fx.nowMs,
      chainTransport: async () => {
        rpcCalled = true;
        throw new Error("should_not_call_rpc_offline");
      },
    });
    assert.equal(rpcCalled, false);
    assertNoSecrets(report);
    assert.deepEqual(report.publisher, {
      address: CUSTODY_PUBLISHER.toLowerCase(),
      balance: { status: "not_checked", blockNumber: null, wei: null },
      lowBalanceJobs: { count: 0, latestUpdatedAt: null },
    });

    const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, fx.configFile], {
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    });
    const cliReport = JSON.parse(stdout) as Web2HostInspectionReport;
    assertNoSecrets(cliReport);
    assert.deepEqual(cliReport.publisher, report.publisher);
  } finally {
    await fx.cleanup();
  }

  // Custody absent: the install plan publisher must not be substituted or queried.
  const bare = await createInstalledHostFixture();
  try {
    const rpc = makeFixtureRpcTransport(bare.rpcUrl, { balance: "0x1" });
    const report = await inspectWeb2Host({
      configurationFile: bare.configFile,
      chainRead: true,
      now: () => bare.nowMs,
      chainTransport: rpc.transport,
    });
    assert.equal(report.publisher.address, null);
    assert.equal(report.publisher.balance.status, "not_checked");
    assert.deepEqual(rpc.methods, ["eth_chainId", "eth_getBlockByNumber"]);
  } finally {
    await bare.cleanup();
  }
});

test("chain read reports the publisher balance at the safe block and never shows a failed read as empty", async (t) => {
  const fx = await createInstalledHostFixture({ publisherCustody: SAMPLE_CUSTODY });
  const inspect = async (handlers: Parameters<typeof makeFixtureRpcTransport>[1]) => {
    const rpc = makeFixtureRpcTransport(fx.rpcUrl, handlers);
    const report = await inspectWeb2Host({
      configurationFile: fx.configFile,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: rpc.transport,
    });
    assertNoSecrets(report);
    return { report, rpc };
  };
  const unavailable = { status: "unavailable", blockNumber: null, wei: null };
  try {
    const funded = await inspect({ balance: "0xde0b6b3a7640001" });
    assert.deepEqual(funded.rpc.methods, ["eth_chainId", "eth_getBlockByNumber", "eth_getBalance"]);
    assert.deepEqual(funded.rpc.balanceParams, [[CUSTODY_PUBLISHER.toLowerCase(), "0x69"]]);
    assert.deepEqual(funded.report.publisher.balance, {
      status: "available", blockNumber: "105", wei: "1000000000000000001",
    });
    t.diagnostic(`publisher report artifact ${JSON.stringify(funded.report.publisher)}`);

    const empty = await inspect({ balance: "0x0" });
    assert.deepEqual(empty.report.publisher.balance, { status: "empty", blockNumber: "105", wei: "0" });

    for (const balance of [null, "0x", "0", 0, "0x00", "-0x1", "0x1" + "0".repeat(64), RAW_RPC_ERROR]) {
      const bad = await inspect({ balance });
      assert.equal(bad.report.safeHead.status, "verified");
      assert.deepEqual(bad.report.publisher.balance, unavailable, `malformed balance ${String(balance).slice(0, 12)}`);
    }

    const failures: Array<() => Response> = [
      () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: RAW_RPC_ERROR } }),
      () => new Response(RAW_RPC_ERROR, { status: 500 }),
      () => new Response(RAW_RPC_ERROR, { status: 200 }),
      () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
      () => new Response("x".repeat(5 * 1024 * 1024), { status: 200 }),
      () => { throw new Error(RAW_RPC_ERROR); },
    ];
    for (const balanceResponse of failures) {
      const failed = await inspect({ balanceResponse });
      assert.deepEqual(failed.report.publisher.balance, unavailable);
    }

    const wrongChain = await inspect({ chainId: "0x1", balance: "0x1" });
    assert.deepEqual(wrongChain.rpc.methods, ["eth_chainId"]);
    assert.deepEqual(wrongChain.report.publisher.balance, unavailable);

    const badHead = await inspect({ safeBlockHash: "0x0", balance: "0x1" });
    assert.deepEqual(badHead.rpc.methods, ["eth_chainId", "eth_getBlockByNumber"]);
    assert.deepEqual(badHead.report.publisher.balance, unavailable);
  } finally {
    await fx.cleanup();
  }
});

test("low balance facts cover only current jobs in this community and add one readable line", async () => {
  const fx = await createInstalledHostFixture({ publisherCustody: SAMPLE_CUSTODY });
  try {
    const latest = fx.nowMs - 2_000;
    insertPublicationJob(fx.d1Path, { id: "low-1", updatedAt: latest - 5_000 });
    insertPublicationJob(fx.d1Path, { id: "low-2", updatedAt: latest });
    insertPublicationJob(fx.d1Path, { id: "other-community", updatedAt: latest + 1, communityId: "0x" + "ef".repeat(32) });
    insertPublicationJob(fx.d1Path, { id: "no-community", updatedAt: latest + 1, authorityJson: "{}" });
    insertPublicationJob(fx.d1Path, { id: "other-code", updatedAt: latest + 1, errorCode: "catalog_pending" });
    insertPublicationJob(fx.d1Path, { id: "done", updatedAt: latest + 1, phase: "published" });
    insertPublicationJob(fx.d1Path, { id: "ended", updatedAt: latest + 1, phase: "failed" });

    const report = await inspectWeb2Host({ configurationFile: fx.configFile, jobId: "low-2", now: () => fx.nowMs });
    assertNoSecrets(report);
    assert.deepEqual(report.publisher.lowBalanceJobs, { count: 2, latestUpdatedAt: latest });
    assert.equal(report.job?.errorCode, LOW_BALANCE_CODE);
    const lines = report.explanations.filter((e) => e.code === LOW_BALANCE_CODE);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!.explanation, /balance is low.*\b2\b/i);
    assert(lines[0]!.explanation.length <= 120);

    // Without a signed community the jobs cannot be attributed, so unknown is not zero.
    await rm(join(fx.root, "binding", "web2-original.json"));
    await rm(join(fx.root, "admission", "web2-host-admission.json"));
    const unscoped = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
    assert.deepEqual(unscoped.publisher.lowBalanceJobs, { count: null, latestUpdatedAt: null });
    assert(!unscoped.explanations.some((e) => e.code === LOW_BALANCE_CODE));
  } finally {
    await fx.cleanup();
  }

  const noTable = await createInstalledHostFixture();
  try {
    const db = new DatabaseSync(noTable.d1Path);
    db.exec("DROP TABLE publication_jobs");
    db.close();
    const report = await inspectWeb2Host({ configurationFile: noTable.configFile, now: () => noTable.nowMs });
    assert.deepEqual(report.publisher.lowBalanceJobs, { count: null, latestUpdatedAt: null });
  } finally {
    await noTable.cleanup();
  }
});

test("refuses malformed or tampered custody and unreadable low balance jobs before any RPC", async () => {
  const refuses = async (fx: Awaited<ReturnType<typeof createInstalledHostFixture>>, code: string) => {
    let rpcCalled = false;
    await assert.rejects(
      () =>
        inspectWeb2Host({
          configurationFile: fx.configFile,
          chainRead: true,
          now: () => fx.nowMs,
          chainTransport: async () => {
            rpcCalled = true;
            throw new Error("rpc_must_not_run");
          },
        }),
      (err: unknown) => {
        assert(err instanceof Web2HostInspectError);
        assert.equal(err.code, code);
        assert(!err.message.includes(CUSTODY_REFERENCE_SENTINEL));
        return true;
      },
    );
    assert.equal(rpcCalled, false);
  };

  for (const publisherCustody of [
    null,
    [],
    "0x" + "ab".repeat(20),
    { keyReference: CUSTODY_REFERENCE_SENTINEL, generation: 1 },
    { ...SAMPLE_CUSTODY, publisher: "0x" + "ab".repeat(19) },
    { ...SAMPLE_CUSTODY, publisher: CUSTODY_REFERENCE_SENTINEL },
    { ...SAMPLE_CUSTODY, publisher: "0x" + "00".repeat(20) },
  ]) {
    const fx = await createInstalledHostFixture({ publisherCustody });
    try {
      await refuses(fx, "configuration_schema_invalid");
    } finally {
      await fx.cleanup();
    }
  }

  const tampered = await createInstalledHostFixture({ publisherCustody: SAMPLE_CUSTODY });
  try {
    const raw = await readFile(tampered.backendFile, "utf8");
    const changed = raw.replaceAll(CUSTODY_PUBLISHER, "0x" + "ab".repeat(20));
    assert.notEqual(changed, raw);
    await writeFile(tampered.backendFile, changed, { mode: 0o600 });
    await refuses(tampered, "signature_verification_failed");
  } finally {
    await tampered.cleanup();
  }

  const unreadable: Array<{ code: string; change: (fx: Awaited<ReturnType<typeof createInstalledHostFixture>>) => void }> = [
    {
      code: "sqlite_integrity_failed",
      change: (fx) => insertPublicationJob(fx.d1Path, { id: "bad-json", updatedAt: fx.nowMs, authorityJson: "{bad" }),
    },
    {
      code: "sqlite_integrity_failed",
      change: (fx) => insertPublicationJob(fx.d1Path, { id: "bad-time", updatedAt: -1 }),
    },
    {
      code: "sqlite_integrity_failed",
      change: (fx) => {
        const db = new DatabaseSync(fx.d1Path);
        db.exec("ALTER TABLE publication_jobs RENAME COLUMN error_code TO unknown_code");
        db.close();
      },
    },
    {
      code: "identity_mismatch",
      change: (fx) => {
        insertPublicationJob(fx.d1Path, { id: "low-dup", updatedAt: fx.nowMs });
        const source = new DatabaseSync(fx.d1Path);
        source.prepare("VACUUM INTO ?").run(join(fx.root, "state", "database", "duplicate.sqlite"));
        source.close();
      },
    },
  ];
  for (const { code, change } of unreadable) {
    const fx = await createInstalledHostFixture({ publisherCustody: SAMPLE_CUSTODY });
    try {
      change(fx);
      await refuses(fx, code);
    } finally {
      await fx.cleanup();
    }
  }
});

test("inspection refuses exposed workerd directories before and during snapshots without repairing them", async (t) => {
  const fx = await createInstalledHostFixture({ extraQueuePending: true });
  t.after(fx.cleanup);
  for (const [path, field] of [[fx.queueDbPath, "stateRoots.jobs"], [fx.d1Path, "stateRoots.database"]] as const) {
    const dir = dirname(path);
    const refused = (error: unknown) => error instanceof Web2HostInspectError &&
      error.code === "insecure_file_or_directory" && error.field === field && !error.message.includes(dir);
    const options = { configurationFile: fx.configFile, now: () => fx.nowMs };
    await chmod(dir, 0o755);
    await assert.rejects(inspectWeb2Host(options), refused);
    assert.equal((await lstat(dir)).mode & 0o777, 0o755);
    await chmod(dir, 0o700);
    await assert.rejects(inspectWeb2Host({
      ...options,
      afterSnapshotCopyHook: async (source) => {
        if (source === path) await chmod(dir, 0o755);
      },
    }), refused);
    await chmod(dir, 0o700);
  }
  const report = await inspectWeb2Host({ configurationFile: fx.configFile, jobId: fx.jobId, now: () => fx.nowMs });
  assert.equal(report.queue.pendingMessages, 1);
  assert.equal(report.job?.jobId, fx.jobId);
  assertNoSecrets(report);
});

test("offline inspection reads DB+WAL via private snapshots without mutating originals, correlates job and hides secrets", async () => {
  const fx = await createInstalledHostFixture({
    includePrivatePractice: true,
    extraQueuePending: true,
    includeUpgradeJournal: true,
  });
  try {
    // Capture original file stats & directory entries before inspection
    const beforeD1 = await lstat(fx.d1Path, { bigint: true });
    const beforePin = await lstat(fx.pinDbPath, { bigint: true });
    const beforeDbEntries = (await readdir(join(fx.root, "state/database"))).sort();
    const beforeJobsEntries = (await readdir(join(fx.root, "state/jobs"))).sort();

    let rpcCalled = false;
    const report: Web2HostInspectionReport = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      now: () => fx.nowMs,
      chainTransport: async () => {
        rpcCalled = true;
        throw new Error("should_not_call_rpc_offline");
      },
    });

    assert.equal(rpcCalled, false, "offline mode must never invoke RPC transport");
    assertNoSecrets(report);

    // Originals must remain completely untouched
    const afterD1 = await lstat(fx.d1Path, { bigint: true });
    const afterPin = await lstat(fx.pinDbPath, { bigint: true });
    assert.equal(afterD1.mtimeNs, beforeD1.mtimeNs);
    assert.equal(afterD1.ctimeNs, beforeD1.ctimeNs);
    assert.equal(afterPin.mtimeNs, beforePin.mtimeNs);
    assert.deepEqual((await readdir(join(fx.root, "state/database"))).sort(), beforeDbEntries);
    assert.deepEqual((await readdir(join(fx.root, "state/jobs"))).sort(), beforeJobsEntries);

    // Host identity & separate configurationRevision vs installEnrollmentSafeBlock vs live safeHead
    assert.equal(report.installation.installationId, "inst-web2-inspect-01");
    assert.equal(report.installation.configurationRevision.planRevision, 1);
    assert.equal(report.installation.configurationRevision.activeRevision, 2);
    assert.equal(report.installation.installEnrollmentSafeBlock?.blockNumber, "50");
    assert.equal(report.installation.installEnrollmentIncludedBlock, null);
    assert.equal(report.safeHead.status, "offline_not_checked");

    // Leases & process lifetimes
    assert.equal(report.leases.controlLock.present, true);
    assert.equal(report.leases.controlLock.holder?.lifetime, "alive");
    assert.equal(report.leases.operationLeases.length, 1);
    assert.equal(report.leases.operationLeases[0]?.holder?.lifetime, "alive");
    assert.equal(report.leases.publicIngressProcesses.length, 1);
    assert.equal(report.leases.publicIngressProcesses[0]?.holder?.lifetime, "alive");
    assert.equal(report.leases.nativeProcesses.length, 1);
    assert.equal(report.leases.nativeProcesses[0]?.kind, "serve");
    assert.equal(report.leases.nativeProcesses[0]?.holder?.lifetime, "alive");
    assert.equal(report.leases.maintenanceGuard.present, false);

    // Queue (from private copy of _cf_KV & _cf_ALARM)
    assert.equal(report.queue.present, true);
    assert.equal(report.queue.pendingMessages, 1);
    assert.equal(report.queue.deadMessages, 1);
    assert.equal(report.queue.pendingAlarms, 1);
    assert.equal(report.queue.compatible, false);
    assert.equal(report.queue.nextDueAt, fx.nowMs + 15_000);

    // Journals & owner window
    assert.equal(report.journals.upgradeJournal.present, true);
    assert.equal(report.journals.upgradeJournal.phase, "starting");
    assert.equal(report.journals.pinJournal.present, true);
    assert.equal(report.journals.pinJournal.counts?.confirmed, 1);
    assert.equal(report.journals.pinJournal.counts?.reservedHolds, 1);
    assert.equal(report.ownerWindow.activationGrant.status, "active");
    assert.equal(report.ownerWindow.pinJournalWindows[0]?.status, "active");

    // Publication job correlation: separate revisions, six captured catalog steps, receipt slot offline distinction
    assert(report.job !== null);
    assert.equal(report.job.jobId, fx.jobId);
    assert.equal(report.job.configurationRevision, 2);
    assert.equal(report.job.publicationRevision, 1);
    assert.equal(report.job.jobRowRevision, 7);
    assert.equal(report.job.lease.active, true);
    assert.equal(report.job.lease.remainingMs, 120_000);
    assert.equal(report.job.dueAt, fx.nowMs - 5_000);
    assert.equal(report.job.overdueMs, 5_000);
    assert.deepEqual(
      report.job.steps.map((s) => s.step),
      [
        "catalog_reserve",
        "pin_audio",
        "pin_lyrics",
        "pin_manifest",
        "publication",
        "catalog_confirm",
      ],
    );
    const pinAudioStep = report.job.steps.find((s) => s.step === "pin_audio");
    assert.equal(pinAudioStep?.pinJournalState, "confirmed");
    assert.equal(report.job.receiptSlot.status, "offline_not_verified");
    assert.equal(report.job.receiptSlot.transactionHash, SAMPLE_TX_HASH);
    assert.equal(report.job.receiptSlot.transactionIndexPresent, false);
    assert.equal(report.job.receiptSlot.catalogReceiptMatchesPublicationOp, true);
  } finally {
    await fx.cleanup();
  }
});

test("explains refusals and holds by stage and field without line numbers", async () => {
  const fx = await createInstalledHostFixture({
    jobPolicy: "owner",
    jobPhase: "held",
    jobErrorCode: "recognition_inconclusive",
    ownerWindowExpiresAt: 1_764_000_000, // expired
    includeMaintenanceGuard: true,
    includeDeadControlLock: true,
    includeReceiptCheck: true,
  });
  try {
    const report = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      now: () => fx.nowMs,
    });
    assertNoSecrets(report);
    assert.equal(report.leases.controlLock.holder?.lifetime, "dead");
    assert.equal(report.leases.maintenanceGuard.present, true);
    assert.equal(report.ownerWindow.activationGrant.status, "expired");
    assert(report.job !== null);
    assert.deepEqual(
      report.job.steps.map((s) => s.step),
      ["admission", "pin_audio", "pin_lyrics", "registration", "pin_manifest", "publication"],
    );

    assert(report.explanations.length >= 3, "must emit stage+field explanations for hold, owner window, and guard");
    assert(
      report.explanations.some(
        (e) => e.stage === "publication_job" && e.field === "publication_jobs.phase" && e.code === "recognition_inconclusive",
      ),
    );
    assert(
      report.explanations.some(
        (e) => e.stage === "owner_window" && e.field === "owner_budget_windows.expires_at",
      ),
    );
    assert(
      report.explanations.some(
        (e) => e.stage === "host_lease" && e.field === "maintenance-guard.json",
      ),
    );
    for (const exp of report.explanations) {
      assert(!/\.ts:\d+|\bline\s+\d+\b/i.test(exp.explanation), "explanations must never cite line numbers");
    }
  } finally {
    await fx.cleanup();
  }
});

test("fails closed on insecure file permissions, identity mismatch, hardlinked/symlinked sqlite, and unstable snapshots", async () => {
  // 1. Insecure file mode on web2-local-installation.json
  {
    const fx = await createInstalledHostFixture();
    try {
      await chmod(fx.configFile, 0o644);
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "insecure_file_or_directory",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 2. Identity mismatch between runtimeProfile and backend.json
  {
    const fx = await createInstalledHostFixture({ backendInstallationId: "inst-other" });
    try {
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "identity_mismatch",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 3. Identity mismatch inside pin_installation table
  {
    const fx = await createInstalledHostFixture({ pinInstallationId: "inst-wrong-pin" });
    try {
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "identity_mismatch",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 4. Hot rollback -journal present -> unstable_sqlite_snapshot
  {
    const fx = await createInstalledHostFixture();
    try {
      await writeFile(fx.d1Path + "-journal", Buffer.from("hot-journal-bytes"));
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "unstable_sqlite_snapshot",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 5. Concurrent mutation during snapshot copy -> unstable_sqlite_snapshot
  {
    const fx = await createInstalledHostFixture();
    try {
      await assert.rejects(
        () =>
          inspectWeb2Host({
            configurationFile: fx.configFile,
            now: () => fx.nowMs,
            afterSnapshotCopyHook: async (sourcePath) => {
              if (sourcePath === fx.d1Path) {
                await writeFile(fx.d1Path + "-wal", Buffer.from("mutated-during-copy"));
              }
            },
          }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "unstable_sqlite_snapshot",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 6. Hardlinked SQLite file (nlink > 1) -> insecure_file_or_directory
  {
    const fx = await createInstalledHostFixture();
    try {
      await link(fx.d1Path, join(fx.root, "hardlink.sqlite"));
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) => err instanceof Web2HostInspectError && err.code === "insecure_file_or_directory",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 8. Initialized wizard marker without web2-wizard-original.json -> refuses
  {
    const fx = await createInstalledHostFixture();
    try {
      await rm(join(fx.root, "wizard", "web2-wizard-original.json"));
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) =>
          err instanceof Web2HostInspectError &&
          err.code === "configuration_schema_invalid" &&
          err.field === "web2-wizard-original.json",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 9. Duplicate job_id across two SQLite files in stateRoots.database -> fails closed
  {
    const fx = await createInstalledHostFixture();
    try {
      const dupPath = join(fx.root, "state", "database", "duplicate.sqlite");
      const dupDb = new DatabaseSync(dupPath);
      dupDb.exec(`
        CREATE TABLE publication_jobs (
          job_id TEXT PRIMARY KEY, submission_id TEXT NOT NULL, input_hash TEXT NOT NULL,
          authority_json TEXT NOT NULL, phase TEXT NOT NULL, progress_json TEXT NOT NULL,
          revision INTEGER NOT NULL, lease_token TEXT, lease_until INTEGER NOT NULL,
          due_at INTEGER NOT NULL, attempts INTEGER NOT NULL, error_code TEXT,
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );
      `);
      dupDb
        .prepare(
          `INSERT INTO publication_jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          fx.jobId,
          "sub-dup",
          "0x" + "12".repeat(32),
          "{}",
          "admission",
          "{}",
          1,
          null,
          0,
          fx.nowMs,
          0,
          null,
          fx.nowMs,
          fx.nowMs,
        );
      dupDb.close();
      await assert.rejects(
        () =>
          inspectWeb2Host({
            configurationFile: fx.configFile,
            jobId: fx.jobId,
            now: () => fx.nowMs,
          }),
        (err: unknown) =>
          err instanceof Web2HostInspectError && err.code === "identity_mismatch",
      );
    } finally {
      await fx.cleanup();
    }
  }
});

test("handles zero-byte activation slots, amended admissions, expired policy explanations, and strict RPC canonical checks", async () => {
  // 1. Zero-byte activation slots succeed; insecure zero-byte slot fails closed
  {
    const fx = await createInstalledHostFixture();
    try {
      const pubAct = join(fx.root, "admission", "web2-publishing-activation.json");
      const ppAct = join(fx.root, "admission", "web2-private-practice-activation.json");
      await writeFile(pubAct, "", { mode: 0o600 });
      await chmod(pubAct, 0o600);
      await writeFile(ppAct, "", { mode: 0o600 });
      await chmod(ppAct, 0o600);

      // Expired policy/admission by advancing clock past expiresAt
      const report = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs + 200_000_000,
      });
      assert.equal(report.ownerWindow.activationGrant.present, false);
      assert.equal(report.policy.activeAtInspection, false);
      assert(
        report.explanations.some(
          (e) => e.stage === "policy" && e.field === "bindingPolicy.expiresAt",
        ),
      );
      assert(
        report.explanations.some(
          (e) => e.stage === "policy" && e.field === "currentAdmissionFile.expiresAt",
        ),
      );

      // Insecure zero-byte slot must still fail closed
      await chmod(pubAct, 0o644);
      await assert.rejects(
        () => inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs }),
        (err: unknown) =>
          err instanceof Web2HostInspectError && err.code === "insecure_file_or_directory",
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 2. Amended admission uses successor_operation_id and sanitizes untrusted error_code
  {
    const fx = await createInstalledHostFixture({
      jobPolicy: "owner",
      jobPhase: "held",
      jobErrorCode: "BAD_RAW_SECRET_TEXT\nline:99",
    });
    try {
      const db = new DatabaseSync(fx.d1Path);
      db.prepare(
        `INSERT INTO external_operations(operation_id, job_id, step, request_hash, request_json, status, prepared_json, provider_id, result_json, error_code, started_at, completed_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "op-adm-orig",
        fx.jobId,
        "admission",
        "0x" + "71".repeat(32),
        "{}",
        "failed",
        null,
        null,
        null,
        "recognition_inconclusive",
        fx.nowMs - 40_000,
        fx.nowMs - 39_000,
      );
      db.prepare(
        `INSERT INTO external_operations(operation_id, job_id, step, request_hash, request_json, status, prepared_json, provider_id, result_json, error_code, started_at, completed_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "op-adm-succ",
        fx.jobId,
        "admission:owner-curated:1",
        "0x" + "72".repeat(32),
        "{}",
        "confirmed",
        null,
        "prov-succ",
        "{}",
        null,
        fx.nowMs - 20_000,
        fx.nowMs - 19_000,
      );
      db.prepare(
        `INSERT INTO publication_amendments(job_id, amendment_sha256, signed_json, predecessor_operation_id, successor_operation_id, created_at)
         VALUES(?,?,?,?,?,?)`,
      ).run(fx.jobId, "0x" + "73".repeat(32), "{}", "op-adm-orig", "op-adm-succ", fx.nowMs - 25_000);
      db.close();

      const report = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      const adm = report.job?.steps.find((s) => s.step === "admission");
      assert.equal(adm?.operationId, "op-adm-succ");
      assert.equal(adm?.status, "confirmed");
      assert.equal(report.job?.errorCode, "redacted_unrecognized_error_code");
      assert(!JSON.stringify(report).includes("BAD_RAW_SECRET_TEXT"));
    } finally {
      await fx.cleanup();
    }
  }

  // 3. Strict RPC checks: mismatched receipt tx hash, reverted status, hash-only block txs, oversized response
  {
    const fx = await createInstalledHostFixture();
    try {
      // Mismatched receipt.transactionHash
      const badTxRpc = makeFixtureRpcTransport(fx.rpcUrl, {
        receipt: {
          transactionHash: "0x" + "fe".repeat(32),
          blockNumber: "0x64",
          blockHash: SAMPLE_BLOCK_HASH,
          transactionIndex: "0x1",
          status: "0x1",
        },
      });
      const r1 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: badTxRpc.transport,
      });
      assert.equal(r1.job?.receiptSlot.status, "mismatch");
      assert.equal(r1.job?.receiptSlot.errorCode, "canonical_transaction_receipt_mismatch");

      // Reverted receipt
      const revRpc = makeFixtureRpcTransport(fx.rpcUrl, {
        receipt: {
          transactionHash: SAMPLE_TX_HASH,
          blockNumber: "0x64",
          blockHash: SAMPLE_BLOCK_HASH,
          transactionIndex: "0x1",
          status: "0x0",
        },
      });
      const r2 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: revRpc.transport,
      });
      assert.equal(r2.job?.receiptSlot.status, "reverted");

      // Hash-only block.transactions (must reject, requires full tx object metadata)
      const hashOnlyRpc = makeFixtureRpcTransport(fx.rpcUrl, {
        fullBlock: {
          number: "0x64",
          hash: SAMPLE_BLOCK_HASH,
          transactions: ["0x" + "01".repeat(32), SAMPLE_TX_HASH],
        },
      });
      const r3 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: hashOnlyRpc.transport,
      });
      assert.equal(r3.job?.receiptSlot.status, "mismatch");
      assert.equal(r3.job?.receiptSlot.errorCode, "canonical_transaction_slot_mismatch");

      // Oversized response rejected via bounded stream read
      const bigRpc = makeFixtureRpcTransport(fx.rpcUrl, { oversized: true });
      const r4 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: bigRpc.transport,
      });
      assert.equal(r4.safeHead.status, "chain_read_failed");
      assert.equal(r4.safeHead.errorCode, "chain_rpc_response_too_large");

      // Non-empty unrecognized table in stateRoots.jobs marks queue incompatible
      const qdb = new DatabaseSync(fx.queueDbPath);
      qdb.exec("CREATE TABLE extra_unexpected (id INTEGER PRIMARY KEY); INSERT INTO extra_unexpected(id) VALUES(1);");
      qdb.close();
      const r5 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        now: () => fx.nowMs,
      });
      assert.equal(r5.queue.compatible, false);
      assert.equal(r5.queue.unknownEntries, 1);
      assert.equal(r5.queue.reason, "queue_has_unknown_entries");
    } finally {
      await fx.cleanup();
    }
  }
});

test("explicit --chain-read verifies safe head and canonical receipt slot via installed rpcTransportUrl only", async () => {
  const fx = await createInstalledHostFixture();
  try {
    // 1. Happy path verified slot
    const okRpc = makeFixtureRpcTransport(fx.rpcUrl, {});
    const report = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: okRpc.transport,
    });
    assertNoSecrets(report);
    assert.deepEqual(okRpc.methods, [
      "eth_chainId",
      "eth_getBlockByNumber",
      "eth_getTransactionReceipt",
      "eth_getBlockByNumber",
    ]);
    assert.equal(report.safeHead.status, "verified");
    assert.equal(report.safeHead.blockNumber, "105");
    assert.equal(report.safeHead.blockHash, SAMPLE_SAFE_HASH);
    assert.equal(report.job?.receiptSlot.status, "verified");
    assert.equal(report.job?.receiptSlot.transactionIndex, 1);
    assert.equal(report.job?.receiptSlot.slotMatchesReceipt, true);

    // 2. Receipt above safe head
    const pendingRpc = makeFixtureRpcTransport(fx.rpcUrl, {
      safeBlockNumber: "0x60", // 96 < 100
    });
    const pendingReport = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: pendingRpc.transport,
    });
    assert.equal(pendingReport.job?.receiptSlot.status, "pending_above_safe_head");

    // 3. Slot mismatch in full block
    const mismatchRpc = makeFixtureRpcTransport(fx.rpcUrl, {
      fullBlock: {
        number: "0x64",
        hash: SAMPLE_BLOCK_HASH,
        transactions: [
          { hash: SAMPLE_TX_HASH, transactionIndex: "0x0" },
          { hash: "0x" + "09".repeat(32), transactionIndex: "0x1" },
        ],
      },
    });
    const mismatchReport = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: mismatchRpc.transport,
    });
    assert.equal(mismatchReport.job?.receiptSlot.status, "mismatch");
    assert.equal(mismatchReport.job?.receiptSlot.errorCode, "canonical_transaction_slot_mismatch");

    // 4. Wrong chain ID -> fails closed cleanly without leaking RPC URL
    const wrongChainRpc = makeFixtureRpcTransport(fx.rpcUrl, { chainId: "0x1" });
    const wrongChainReport = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: wrongChainRpc.transport,
    });
    assertNoSecrets(wrongChainReport);
    assert.equal(wrongChainReport.safeHead.status, "chain_read_failed");
    assert.equal(wrongChainReport.safeHead.errorCode, "chain_id_mismatch");

    // 5. Redirect refused cleanly without leaking RPC URL
    const redirectRpc = makeFixtureRpcTransport(fx.rpcUrl, { redirect: true });
    const redirectReport = await inspectWeb2Host({
      configurationFile: fx.configFile,
      jobId: fx.jobId,
      chainRead: true,
      now: () => fx.nowMs,
      chainTransport: redirectRpc.transport,
    });
    assertNoSecrets(redirectReport);
    assert.equal(redirectReport.safeHead.status, "chain_read_failed");
    assert.equal(redirectReport.safeHead.errorCode, "chain_rpc_redirect_refused");
  } finally {
    await fx.cleanup();
  }
});

test("CLI runs end-to-end offline and refuses unknown flags or relative paths", async () => {
  const fx = await createInstalledHostFixture();
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, fx.configFile, "--job", fx.jobId],
      { env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR } },
    );
    const parsed = JSON.parse(stdout) as Web2HostInspectionReport;
    assertNoSecrets(parsed);
    assert.equal(parsed.installation.installationId, "inst-web2-inspect-01");
    assert.equal(parsed.job?.jobId, fx.jobId);
    assert.equal(parsed.safeHead.status, "offline_not_checked");

    // Refuse arbitrary --rpc flag
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [CLI_PATH, fx.configFile, "--rpc", "https://evil.example"],
          { env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR } },
        ),
      (err: { code?: number; stdout?: string; stderr?: string }) => {
        assert.equal(err.code, 1);
        const body = JSON.parse(err.stdout || err.stderr || "{}") as { ok?: boolean; code?: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, "invalid_cli_arguments");
        return true;
      },
    );

    // Refuse relative path
    await assert.rejects(
      () =>
        execFileAsync(process.execPath, [CLI_PATH, "relative/web2-local-installation.json"], {
          env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
        }),
      (err: { code?: number }) => err.code === 1,
    );
  } finally {
    await fx.cleanup();
  }
});

test("follow-up regressions: communityId mismatch before RPC, allowlisted policyVersion, foreign reverted receipt, same-height safe hash, terminal overdue, resumePhase, and invalid job JSON", async () => {
  // 1. Job authority.communityId mismatch against signed plan refuses BEFORE RPC
  {
    const fx = await createInstalledHostFixture();
    try {
      const db = new DatabaseSync(fx.d1Path);
      db.prepare("UPDATE publication_jobs SET authority_json=? WHERE job_id=?").run(
        canonical({
          communityId: "0x" + "ef".repeat(32),
          configurationRevision: 2,
          policy: { version: CATALOG_OWNER_POLICY_VERSION, sha256: CATALOG_OWNER_POLICY_HASH },
        }),
        fx.jobId,
      );
      db.close();
      let rpcCalled = false;
      await assert.rejects(
        () =>
          inspectWeb2Host({
            configurationFile: fx.configFile,
            jobId: fx.jobId,
            chainRead: true,
            now: () => fx.nowMs,
            chainTransport: async () => {
              rpcCalled = true;
              throw new Error("rpc_must_not_run_on_identity_mismatch");
            },
          }),
        (err: unknown) =>
          err instanceof Web2HostInspectError &&
          err.code === "identity_mismatch" &&
          err.field === "authority_json.communityId",
      );
      assert.equal(rpcCalled, false, "RPC must not be called when job communityId disagrees with host");
    } finally {
      await fx.cleanup();
    }
  }

  // 2. Allowlisted policyVersion, wizard phase, resumePhase when parked, and null overdueMs when published
  {
    const fx = await createInstalledHostFixture({
      jobPhase: "published",
      jobDueAt: 1_764_000_000_000,
    });
    try {
      const report = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      assert.equal(report.job?.policyVersion, CATALOG_OWNER_POLICY_VERSION);
      assert.equal(report.job?.overdueMs, null, "terminal published job must not report overdueMs");
      assert.equal(report.journals.wizardOriginal.phase, "initialized");

      // Pending wizard (both files absent) => phase "unknown"
      await rm(join(fx.root, "wizard", "web2-wizard-original.json"));
      await rm(join(fx.root, "wizard", "web2-wizard-initialized.json"));
      const pendingWiz = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      assert.equal(pendingWiz.journals.wizardOriginal.phase, "unknown");
    } finally {
      await fx.cleanup();
    }
  }

  // 3. Parked job reports resumePhase; unconfirmed pub op does not claim catalogReceiptMatchesPublicationOp=true
  {
    const fx = await createInstalledHostFixture({
      jobPhase: "uncertain",
      includeReceiptCheck: true,
    });
    try {
      const report = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      assert.equal(report.job?.resumePhase, "publication");
      assert.notEqual(report.job?.receiptSlot.catalogReceiptMatchesPublicationOp, true);
    } finally {
      await fx.cleanup();
    }
  }

  // 4. Foreign RPC receipt with status 0x0 must report mismatch (NOT reverted); same-height safe hash mismatch reports mismatch with explanation
  {
    const fx = await createInstalledHostFixture();
    try {
      const foreignRevRpc = makeFixtureRpcTransport(fx.rpcUrl, {
        receipt: {
          transactionHash: "0x" + "fd".repeat(32),
          blockNumber: "0x64",
          blockHash: SAMPLE_BLOCK_HASH,
          transactionIndex: "0x1",
          status: "0x0",
        },
      });
      const r1 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: foreignRevRpc.transport,
      });
      assert.equal(r1.job?.receiptSlot.status, "mismatch");
      assert.equal(r1.job?.receiptSlot.errorCode, "canonical_transaction_receipt_mismatch");

      // Same-height safe head (block 100) with different hash
      const sameHeightDiffHash = makeFixtureRpcTransport(fx.rpcUrl, {
        safeBlockNumber: "0x64",
        safeBlockHash: "0x" + "ee".repeat(32),
      });
      const r2 = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        chainRead: true,
        now: () => fx.nowMs,
        chainTransport: sameHeightDiffHash.transport,
      });
      assert.equal(r2.job?.receiptSlot.status, "mismatch");
      assert.equal(r2.job?.receiptSlot.errorCode, "canonical_transaction_block_mismatch");
      assert(
        r2.explanations.some(
          (e) => e.stage === "publication" && e.code === "canonical_transaction_block_mismatch",
        ),
      );
    } finally {
      await fx.cleanup();
    }
  }

  // 5. Invalid JSON in publication_jobs.authority_json throws structured Web2HostInspectError (not generic inspect.host)
  {
    const fx = await createInstalledHostFixture();
    try {
      const db = new DatabaseSync(fx.d1Path);
      db.prepare("UPDATE publication_jobs SET authority_json=? WHERE job_id=?").run(
        "{not-valid-json",
        fx.jobId,
      );
      db.close();
      await assert.rejects(
        () =>
          inspectWeb2Host({
            configurationFile: fx.configFile,
            jobId: fx.jobId,
            now: () => fx.nowMs,
          }),
        (err: unknown) =>
          err instanceof Web2HostInspectError &&
          err.code === "sqlite_integrity_failed" &&
          err.field === "publication_jobs.authority_json",
      );
    } finally {
      await fx.cleanup();
    }
  }
});

test("wizard journal pending override, marker validation, and host communityId conflict/requirement before RPC", async () => {
  // 1. Real wizard journal with phase="running", pending=null -> "running"; then pending="install" -> "unknown"; marker mismatch reported without values
  {
    const fx = await createInstalledHostFixture();
    try {
      const wizPath = join(fx.root, "wizard", "web2-wizard-original.json");
      const markerPath = join(fx.root, "wizard", "web2-wizard-initialized.json");
      const policyHash = "0x" + "22".repeat(32);

      await writePrivateJson(wizPath, {
        schema: "pirate.web2-wizard-original/1",
        revision: 4,
        policyHash,
        phase: "running",
        pending: null,
        enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
      });
      await writeFile(
        markerPath,
        JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash }) + "\n",
        { mode: 0o600 },
      );

      const running = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
      assert.equal(running.journals.wizardOriginal.phase, "running");
      assert.equal(running.journals.wizardOriginal.markerValid, true);

      // Same marker, pending="install" => effective phase must become "unknown"
      await writePrivateJson(wizPath, {
        schema: "pirate.web2-wizard-original/1",
        revision: 4,
        policyHash,
        phase: "running",
        pending: "install",
        enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
      });
      const pending = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
      assert.equal(pending.journals.wizardOriginal.phase, "unknown");
      assert.equal(pending.journals.wizardOriginal.markerValid, true);

      // Marker with mismatched policyHash => reported without leaking hash values
      const wrongHash = "0x" + "99".repeat(32);
      await writeFile(
        markerPath,
        JSON.stringify({ schema: "pirate.web2-wizard-initialized/1", policyHash: wrongHash }) + "\n",
        { mode: 0o600 },
      );
      const mismatch = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
      assert.equal(mismatch.journals.wizardOriginal.markerValid, false);
      const exp = mismatch.explanations.find(
        (e) => e.stage === "journals" && e.field === "web2-wizard-initialized.json" && e.code === "wizard_marker_mismatch",
      );
      assert(exp, "must explain wizard marker policyHash mismatch");
      assert(!exp.explanation.includes(wrongHash) && !exp.explanation.includes(policyHash));
    } finally {
      await fx.cleanup();
    }
  }

  // 2. Job --chain-read requires signed host communityId (refuses before RPC when both web2-original.json and admission are absent)
  {
    const fx = await createInstalledHostFixture();
    try {
      await rm(join(fx.root, "binding", "web2-original.json"));
      await rm(join(fx.root, "admission", "web2-host-admission.json"));
      let rpcCalled = false;
      await assert.rejects(
        () =>
          inspectWeb2Host({
            configurationFile: fx.configFile,
            jobId: fx.jobId,
            chainRead: true,
            now: () => fx.nowMs,
            chainTransport: async () => {
              rpcCalled = true;
              throw new Error("rpc_must_not_run");
            },
          }),
        (err: unknown) =>
          err instanceof Web2HostInspectError &&
          err.code === "identity_mismatch" &&
          err.field === "communityId",
      );
      assert.equal(rpcCalled, false);
    } finally {
      await fx.cleanup();
    }
  }

  // 3. progress.pinCheck.step allowlists pin_audio/pin_lyrics/pin_manifest only, else "unknown"
  {
    const fx = await createInstalledHostFixture();
    try {
      const db = new DatabaseSync(fx.d1Path);
      db.prepare("UPDATE publication_jobs SET progress_json=? WHERE job_id=?").run(
        canonical({ pinCheck: { step: "pin_audio", revision: 7 } }),
        fx.jobId,
      );
      db.close();
      const validPin = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      assert.equal(validPin.job?.receiptSlot.pinCheck?.step, "pin_audio");

      const db2 = new DatabaseSync(fx.d1Path);
      db2.prepare("UPDATE publication_jobs SET progress_json=? WHERE job_id=?").run(
        canonical({ pinCheck: { step: "not_a_pin_step", revision: 7 } }),
        fx.jobId,
      );
      db2.close();
      const invalidPin = await inspectWeb2Host({
        configurationFile: fx.configFile,
        jobId: fx.jobId,
        now: () => fx.nowMs,
      });
      assert.equal(invalidPin.job?.receiptSlot.pinCheck?.step, "unknown");
    } finally {
      await fx.cleanup();
    }
  }
});

test("inspectWeb2Host keeps offline default and wires opt-in continuity snapshot + baseline diff against signed installed origin", async () => {
  const fx = await createInstalledHostFixture();
  try {
    // Offline default: zero HTTP calls, no continuity field.
    const offline = await inspectWeb2Host({
      configurationFile: fx.configFile,
      now: () => fx.nowMs,
    });
    assert.equal("continuity" in offline && offline.continuity !== undefined, false);
    const expectedOrigin = offline.installation.origin;
    const expectedCommunityId = offline.installation.communityId!;
    const audioBytes = new Uint8Array(600).fill(0x5a);
    const audioSha = "0x" + sha256Hex(Buffer.from(audioBytes).toString("latin1"));
    const seenOrigins: string[] = [];

    const transport = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      seenOrigins.push(url.origin);
      assert.equal(url.origin, expectedOrigin);
      assert.equal(request.method, "GET");
      assert.equal(request.redirect, "manual");
      if (url.pathname === "/api/public/community") {
        return Response.json({
          communityId: expectedCommunityId,
          name: "Installed Fixture Community",
          posts: [{ manifest: { postId: SAMPLE_POST_ID } }],
        });
      }
      if (url.pathname === "/api/feed") {
        return Response.json({
          schema: "pirate.community-feed/1",
          communityId: expectedCommunityId,
          posts: [
            {
              manifest: { schema: "pirate.community-post/4", postId: SAMPLE_POST_ID, authorId: "0x" + "77".repeat(32) },
              audioUrl: `/api/public/posts/${SAMPLE_POST_ID}/audio`,
              transactionHash: SAMPLE_TX_HASH,
            },
          ],
        });
      }
      if (url.pathname === `/api/public/posts/${SAMPLE_POST_ID}/proof`) {
        return Response.json({
          schema: "pirate.community-publication-proof/1",
          transactionHash: SAMPLE_TX_HASH,
          blockNumber: "105",
          post: {
            schema: "pirate.community-post/4",
            communityId: expectedCommunityId,
            postId: SAMPLE_POST_ID,
            authorId: "0x" + "77".repeat(32),
            configurationRevision: 1,
            media: [
              {
                role: "audio",
                uri: "ipfs://bafyfixtureaudio01",
                sha256: audioSha,
                byteLength: audioBytes.byteLength,
                mediaType: "audio/mpeg",
              },
            ],
          },
        });
      }
      if (url.pathname === `/api/public/posts/${SAMPLE_POST_ID}/audio`) {
        return new Response(Uint8Array.from(audioBytes), {
          status: 206,
          headers: {
            "content-type": "audio/mpeg",
            "content-range": `bytes 0-${audioBytes.byteLength - 1}/${audioBytes.byteLength}`,
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const before = await inspectWeb2Host({
      configurationFile: fx.configFile,
      now: () => fx.nowMs,
      continuity: { enabled: true, transport },
    });
    assert.ok(before.continuity);
    assert.equal(before.continuity.identity.canonicalOrigin, expectedOrigin);
    assert.equal(before.continuity.identity.communityId, expectedCommunityId);
    assert.equal(before.continuity.identity.installationId, offline.installation.installationId);
    assert.equal(before.continuity.wizard.phase, offline.journals.wizardOriginal.phase);
    assert.equal(before.continuity.public.samplePost?.postId, SAMPLE_POST_ID);
    assert.equal(seenOrigins.length, 4);

    const after = await inspectWeb2Host({
      configurationFile: fx.configFile,
      now: () => fx.nowMs + 60_000,
      continuity: { enabled: true, transport, baseline: before.continuity },
    });
    assert.deepEqual(after.continuityDiff, { matched: true, differences: [] });
  } finally {
    await fx.cleanup();
  }
});

test("inspection reports a block recorded on inclusion separately, never as safe", async () => {
  const fx = await createInstalledHostFixture({ enrolledOnInclusion: true });
  try {
    const { installation } = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
    assert.equal(installation.installEnrollmentSafeBlock, null);
    assert.deepEqual(installation.installEnrollmentIncludedBlock,
      { blockNumber: "50", blockHash: SAMPLE_ENROLL_SAFE_HASH.toLowerCase() });
  } finally {
    await fx.cleanup();
  }
});

// Ways the report could mislead about a name that is switched off:
// 1. It stays silent, or blames a record of an earlier boot or ingress.
// 2. It calls a name enabled although nothing is running.
// 3. It prints a path or a secret from a damaged record.
test("the report says which optional name is off, why, and only for the service that runs now", async () => {
  const plain = await createInstalledHostFixture();
  try {
    const report = await inspectWeb2Host({ configurationFile: plain.configFile, now: () => plain.nowMs });
    assert.deepEqual(report.names, { hnsRedirect: null, ensMirror: null });
  } finally { await rm(plain.root, { recursive: true, force: true }); }

  const fx = await createInstalledHostFixture({ names: { hnsRedirect: { hnsHostname: "club.18p" }, ensMirrorAdmissionSha256: "a".repeat(64) } });
  try {
    const control = join(fx.root, "control"), boot = join(control, "service-boot-abc123");
    const alive = await processIdentity(process.pid), dead = { ...alive!, hostStartTicks: "1" };
    const put = (name: string, phase: string, sequence: number, facts: object, directory = boot) =>
      writePrivateJson(join(directory, name), { operationId: "web2-service-op-1", phase, sequence, facts });
    const names = async () => {
      const report = await inspectWeb2Host({ configurationFile: fx.configFile, now: () => fx.nowMs });
      return { ...report.names, codes: report.explanations.filter(row => row.stage === "names").map(row => row.code),
        text: JSON.stringify(report) };
    };
    const enabled = { status: "enabled", reason: null };
    // An earlier boot had a fault. Its process is gone.
    const old = join(control, "service-boot-old");
    await mkdir(old, { mode: 0o700 });
    await writePrivateJson(join(old, "active-operation.json"), { operationId: "old", installationId: "x", holder: dead });
    await put("a.json", "public-ingress-redirect-disabled", 1, { reason: "ENOENT" }, old);
    await put("b.json", "ens-mirror-disabled", 2, { reason: "ENOENT" }, old);
    await put("ingress-evidence.json", "public-ingress-process", 1, { identity: alive, hnsHostname: "club.18p" });
    let seen = await names();
    assert.deepEqual([seen.hnsRedirect, seen.ensMirror, seen.codes], [{ hnsHostname: "club.18p", ...enabled }, enabled, []]);

    // This boot left both out. The second record of the ingress is the later one.
    await put("r1.json", "public-ingress-redirect-disabled", 10, { reason: "shared_ingress_unprivileged_port_start" });
    await put("r2.json", "public-ingress-redirect-disabled", 9, { reason: "ENOENT" });
    await put("e1.json", "ens-mirror-disabled", 3, { reason: "web2_ens_mirror_admission_digest_mismatch" });
    await put("ingress-evidence.json", "public-ingress-process", 11, { identity: alive });
    seen = await names();
    assert.deepEqual([seen.hnsRedirect, seen.ensMirror, seen.codes], [
      { hnsHostname: "club.18p", status: "disabled", reason: "shared_ingress_unprivileged_port_start" },
      { status: "disabled", reason: "web2_ens_mirror_admission_digest_mismatch" }, ["hns_redirect_disabled", "ens_mirror_disabled"]]);

    // The same service started its ingress again, now with the redirect.
    await put("ingress-evidence.json", "public-ingress-process", 12, { identity: alive, hnsHostname: "club.18p" });
    assert.deepEqual((await names()).hnsRedirect, { hnsHostname: "club.18p", ...enabled });

    await put("ingress-evidence.json", "public-ingress-process", 13, { identity: alive });
    await put("r1.json", "public-ingress-redirect-disabled", 10, { reason: "/private/leaf.key never-emit" });
    seen = await names();
    assert.equal(seen.hnsRedirect?.reason, "redacted_unrecognized_reason");
    assert(!seen.text.includes("never-emit"));

    await put("ingress-evidence.json", "public-ingress-process", 13, { identity: dead });
    assert.deepEqual((await names()).hnsRedirect, { hnsHostname: "club.18p", status: "not_running", reason: null });
  } finally { await rm(fx.root, { recursive: true, force: true }); }
});
