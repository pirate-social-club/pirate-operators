// An installed host as the inspector finds it: signed records, private folders,
// leases and databases. Everything belongs to the user that runs this.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonical, hashJson } from "../../packages/community/common.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
  OWNER_POLICY_HASH,
  OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { processIdentity } from "../../deploy/linux/backend-state.ts";
import {
  canonicalDigest,
  signRecord,
  type TrustAnchor,
} from "../../deploy/linux/installed-records.ts";

export const SECRET_RPC_TOKEN = "super-secret-rpc-token-998877";
export const SECRET_LEASE_TOKEN = "secret-lease-token-abcdef123456";
export const SECRET_SIGNED_TX = "0x02f870deadbeefcafebabe00112233445566778899aabbccddeeff";
export const SECRET_QUEUE_BODY = "secret-queue-payload-never-emit";
export const SECRET_LYRICS = "secret-unreleased-lyrics-line-one";
export const SECRET_KEY_AUTH_CONTENT = "secret-key-agent-auth-token-xyz";
export const CUSTODY_REFERENCE_SENTINEL = "publisher-key-reference-never-emit";
export const RAW_RPC_ERROR = "raw-provider-error-never-emit";

export const SAMPLE_TX_HASH =
  "0x" + "11".repeat(32);
export const SAMPLE_BLOCK_HASH =
  "0x" + "22".repeat(32);
export const SAMPLE_SAFE_HASH =
  "0x" + "33".repeat(32);
export const SAMPLE_ENROLL_SAFE_HASH =
  "0x" + "44".repeat(32);
export const SAMPLE_POST_ID =
  "0x" + "55".repeat(32);
export const SAMPLE_COMMUNITY_ID =
  "0x" + "66".repeat(32);
export const SAMPLE_PUBLISHER = "0x00000000000000000000000000000000000000aa";
// Differs from the install plan publisher so a wrong source is visible.
export const CUSTODY_PUBLISHER = "0x00000000000000000000000000000000000000Ee";
export const SAMPLE_CUSTODY = { keyReference: CUSTODY_REFERENCE_SENTINEL, generation: 1, publisher: CUSTODY_PUBLISHER };
export const LOW_BALANCE_CODE = "publication_publisher_balance_low";
export const SAMPLE_CONTROLLER = "0x00000000000000000000000000000000000000bb";
export const SAMPLE_POSTS_CONTRACT = "0x00000000000000000000000000000000000000cc";
export const SAMPLE_LEARNING_CONTRACT = "0x00000000000000000000000000000000000000dd";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function writePrivateJson(filePath: string, value: unknown) {
  await writeFile(filePath, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await chmod(filePath, 0o600);
}

export interface HostFixtureOptions {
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

export async function createInstalledHostFixture(opts: HostFixtureOptions = {}) {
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
