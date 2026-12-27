/** Strictly read-only, fail-closed Linux Web2 host and publication inspector.
 * Reads private records and private DB+WAL snapshot copies only; never opens
 * original SQLite files through SQLite, never acquires leases, never mutates
 * state, and never contacts chain RPC unless explicit --chain-read is set. */
import { constants, mkdtempSync, rmSync } from "node:fs";
import { chmod, lstat, open, readdir, realpath, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Hex, PublicClient } from "viem";
import {
  CanonicalTransactionError,
  canonicalReceiptTransaction,
} from "../../packages/community/canonical-transaction.ts";
import { object } from "../../packages/community/common.ts";
import { RELEASE_POLICY, RELEASE_POLICY_HASH } from "../../packages/community/manifest-core.ts";
import {
  CATALOG_OWNER_POLICY_HASH,
  CATALOG_OWNER_POLICY_VERSION,
  OWNER_POLICY_HASH,
  OWNER_POLICY_VERSION,
  UNREGISTERED_OWNER_POLICY_HASH,
  UNREGISTERED_OWNER_POLICY_VERSION,
} from "../../packages/community/owner-policy.ts";
import { jobSteps, type PublicationStep } from "../../packages/community/publication-store.ts";
import { confirmedPost } from "../../packages/community/confirmed-post.ts";
import { UNFINISHED_PUBLIC_REMOVAL } from "../../packages/community-media/public-removal.ts";
import {
  privateDirectory,
  processIdentity,
  sameProcess,
  type ProcessIdentity,
} from "./backend-state.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  canonicalDigest,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import { installedExecutionPaths, type Web2BootstrapRelease } from "./installed-release.ts";
import { removalCounts } from "./web2-pin-status.ts";
import { inspectAppRestarts, isAppRecordPhase } from "./web2-app-watch.ts";
import { inspectOptionalNames, isNameRecordPhase, recordedProcess, type BootNameRecords } from "./web2-host-inspect-names.ts";
import type { Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";
import {
  captureWeb2HostContinuity,
  compareContinuityBaseline,
  type ContinuityInspectOptions,
  type Web2HostContinuityDiff,
  type Web2HostContinuitySnapshot,
} from "./web2-host-inspect-continuity.ts";

const EXPECTED_CHAIN_ID = 6343n;
const MAX_RPC_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Left free beside a snapshot. `community-upgrade` leaves more, so what it accepts fits here. */
const SNAPSHOT_SPACE_LEFT = 16n * 1024n * 1024n;
const RPC_TIMEOUT_MS = 5_000;
const NONZERO_BYTES32_RE = /^0x(?!0{64}$)[0-9a-fA-F]{64}$/;
const NONZERO_ADDRESS_RE = /^0x(?!0{40}$)[0-9a-fA-F]{40}$/;
const RPC_UINT256_RE = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
export const LOW_BALANCE_CODE = "publication_publisher_balance_low";
/** Unfinished posts that stopped at one code. */
export const STOPPED_JOBS_SQL = `SELECT job_id, authority_json, updated_at FROM publication_jobs
       WHERE error_code=? AND phase NOT IN ('published','failed')`;
/** Its author reads "Posted" and that it will show soon. After this time somebody should look. */
const UNLISTED_POST_MS = 15 * 60_000;
const SAFE_CODE_RE = /^[a-z0-9_]{1,100}$/;
const SAFE_ID_RE = /^[A-Za-z0-9:_-]{1,200}$/;
const KNOWN_PHASES = new Set([
  "admission", "pin_audio", "pin_lyrics", "registration", "pin_manifest", "publication",
  "catalog_reserve", "catalog_confirm", "published", "held", "blocked",
  "needs_evidence", "uncertain", "failed",
]);
const KNOWN_OP_STATUS = new Set(["planned", "prepared", "running", "uncertain", "confirmed", "failed"]);
const KNOWN_OWNER_KINDS = new Set(["web2-upgrade-cli", "web2-service", "web2-offline-tool", "web2-host-agent"]);
const KNOWN_REG_STATES = new Set(["planned", "signed", "dispatched", "consumed", "reverted"]);
const KNOWN_MIGRATION_MODES = new Set(["append_only", "exact"]);
const KNOWN_WIZARD_PHASES = new Set(["empty", "prepared", "pending", "unknown", "registered", "funded", "running"]);
const KNOWN_POLICY_HASHES: ReadonlyMap<string, string> = new Map([
  [OWNER_POLICY_VERSION, OWNER_POLICY_HASH],
  [UNREGISTERED_OWNER_POLICY_VERSION, UNREGISTERED_OWNER_POLICY_HASH],
  [CATALOG_OWNER_POLICY_VERSION, CATALOG_OWNER_POLICY_HASH],
  [RELEASE_POLICY, RELEASE_POLICY_HASH],
]);
const ALLOWED_ERROR_CODES = new Set([
  "recognition_inconclusive", "recognition_identified", "recognition_blocked", "recognition_failed",
  "recognition_runtime_unconfigured", "recognition_intent_changed", "recognition_authority_changed",
  "catalog_pending", "catalog_promotion_pending", "external_result_uncertain", "missing_absence_proof",
  "conflicting_operation_result", "admission_result_not_reconciled", "publication_reverted",
  "publication_authority_mismatch", "publication_transaction_mismatch", "publication_event_missing_or_ambiguous",
  "publication_event_mismatch", "publication_block_changed", "publication_lease_lost",
  "owner_authorization_outside_window", "publication_original_owner_window_changed",
  "canonical_transaction_hash_invalid", "canonical_transaction_receipt_mismatch",
  "canonical_transaction_future_block", "canonical_transaction_block_mismatch",
  "canonical_transaction_missing", "canonical_transaction_duplicate",
  "canonical_transaction_slot_mismatch", "canonical_transaction_metadata_mismatch",
  "reconcile_timeout", "reconcile_http_error", "reconcile_rpc_error",
  "reconcile_receipt_not_found", "reconcile_block_not_found", "reconcile_error",
  "posts_not_confirmed", "posts_code_changed", "posts_directory_changed", "wrong_posts_profile",
  "pin_operation_changed", "receipt_operation_changed", "receipt_check_cannot_send",
  "step_outside_job_sequence", "unsupported_post_event", LOW_BALANCE_CODE,
  "publication_permission_ended", "publication_permission_renewed", "publication_upload_unclear",
  "publication_configuration_outdated", "publication_storage_replaced",
]);

export type InspectErrorCode =
  | "invalid_configuration_path"
  | "invalid_job_id"
  | "insecure_file_or_directory"
  | "configuration_schema_invalid"
  | "signature_verification_failed"
  | "identity_mismatch"
  | "unstable_sqlite_snapshot"
  | "sqlite_snapshot_too_large"
  | "sqlite_integrity_failed"
  | "publication_job_not_found"
  | "continuity_origin_invalid"
  | "continuity_origin_unavailable"
  | "continuity_redirect_refused"
  | "continuity_response_too_large"
  | "continuity_proof_invalid"
  | "continuity_audio_invalid"
  | "continuity_baseline_invalid"
  | "continuity_auth_invalid"
  | "continuity_auth_origin_mismatch"
  | "continuity_private_cors_refused";

export class Web2HostInspectError extends Error {
  readonly code: InspectErrorCode;
  readonly stage: string;
  readonly field: string;
  constructor(code: InspectErrorCode, stage: string, field: string, detail: string) {
    super(detail);
    this.name = "Web2HostInspectError";
    this.code = code;
    this.stage = stage;
    this.field = field;
  }
}

export interface InspectWeb2HostOptions {
  configurationFile: string;
  jobId?: string;
  chainRead?: boolean;
  continuity?: ContinuityInspectOptions;
  now?: () => number;
  chainTransport?: (request: Request) => Promise<Response>;
  afterSnapshotCopyHook?: (sourcePath: string) => Promise<void>;
}

export interface ExplanationItem {
  stage: string;
  field: string;
  code: string;
  explanation: string;
}

const sanitizeCode = (v: unknown): string | null =>
  typeof v === "string" ? (ALLOWED_ERROR_CODES.has(v) ? v : "redacted_unrecognized_error_code") : null;
const sanitizeJournalPhase = (v: unknown): string | null =>
  typeof v === "string" && SAFE_CODE_RE.test(v) ? v : null;
const allowPolicyVersion = (policy: unknown): string | null => {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const { version, sha256 } = policy as { version?: unknown; sha256?: unknown };
  if (typeof version !== "string" || typeof sha256 !== "string") return null;
  return KNOWN_POLICY_HASHES.get(version) === sha256 ? version : null;
};
function parseDbJsonObject(raw: string, stage: string, field: string): Record<string, unknown> {
  try { return object(JSON.parse(raw)); } catch {
    throw new Web2HostInspectError("sqlite_integrity_failed", stage, field, `Invalid JSON object in ${field}.`);
  }
}
const sanitizeId = (v: unknown): string | null =>
  typeof v === "string" && SAFE_ID_RE.test(v) ? v : null;
const allowEnum = (v: unknown, allowed: ReadonlySet<string>): string | null =>
  typeof v === "string" && allowed.has(v) ? v : null;
const isFeatureEnabled = (v: unknown): boolean =>
  Boolean(v && (typeof v !== "object" || (v as { enabled?: unknown }).enabled !== false));
const windowStatus = (nowSec: number, from: number, exp: number) =>
  nowSec < from ? ("not_yet_valid" as const) : nowSec >= exp ? ("expired" as const) : ("active" as const);
const parseHexBigInt = (v: unknown): bigint | null => {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]+$/.test(v)) return null;
  try { return BigInt(v); } catch { return null; }
};
const parseHexIndex = (v: unknown): number | null => {
  const n = parseHexBigInt(v);
  return n !== null && n >= 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
};

async function requirePrivateDir(dir: string, stage: string, field: string) {
  try { await privateDirectory(dir); } catch {
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field,
      `Directory for ${field} must be a canonical mode 0700 directory owned by current user.`);
  }
}

async function readPrivateJsonSafe<T>(filePath: string, stage: string, field: string, maxBytes = 2 ** 20): Promise<T> {
  try { return await readPrivateJSON<T>(filePath, maxBytes); } catch (err) {
    if (err instanceof SyntaxError) {
      throw new Web2HostInspectError("configuration_schema_invalid", stage, field, `Malformed JSON in ${field}.`);
    }
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field,
      `Private file ${field} is missing, unreadable, or fails mode/ownership/link checks.`);
  }
}

async function readOptionalPrivateJson<T>(filePath: string, stage: string, field: string, maxBytes = 2 ** 20): Promise<T | null> {
  try { await lstat(filePath); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field, `Cannot stat ${field}.`);
  }
  return readPrivateJsonSafe<T>(filePath, stage, field, maxBytes);
}

/** Handles pre-allocated zero-byte activation slots (web2-runtime-binding.ts)
 * while still enforcing full privateFile mode/link/ownership checks. */
async function readOptionalActivationSlot<T>(filePath: string, stage: string, field: string): Promise<T | null> {
  let raw: string;
  try { raw = await readPrivateText(filePath); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field,
      `Activation slot ${field} failed private file checks.`);
  }
  if (raw.length === 0) return null;
  try { return JSON.parse(raw) as T; } catch {
    throw new Web2HostInspectError("configuration_schema_invalid", stage, field, `Malformed JSON in ${field}.`);
  }
}

function verifySigned<T>(record: SignedRecord<T>, trust: TrustAnchor, stage: string, field: string): T {
  try { return verifyRecord(record, trust); } catch {
    throw new Web2HostInspectError("signature_verification_failed", stage, field,
      `Signature verification failed for ${field}.`);
  }
}

async function inspectLifetime(holder: unknown) {
  if (!holder || typeof holder !== "object" || Array.isArray(holder)) return null;
  const h = holder as Partial<ProcessIdentity>;
  if (
    typeof h.hostPid !== "number" || !Number.isSafeInteger(h.hostPid) || h.hostPid <= 0 ||
    typeof h.hostStartTicks !== "string" || typeof h.uid !== "number" ||
    typeof h.pidNamespace !== "string" || typeof h.networkNamespace !== "string"
  ) return null;
  let lifetime: "alive" | "dead" | "uncertain";
  try {
    lifetime = sameProcess(h as ProcessIdentity, await processIdentity(h.hostPid)) ? "alive" : "dead";
  } catch { lifetime = "uncertain"; }
  return { hostPid: h.hostPid, uid: h.uid, lifetime };
}

export async function listSqliteFiles(rootDir: string, stage: string, field: string): Promise<string[]> {
  try { await lstat(rootDir); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field, `Cannot stat ${field}.`);
  }
  await requirePrivateDir(rootDir, stage, field);
  const found: string[] = [];
  async function walk(dir: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Web2HostInspectError("insecure_file_or_directory", stage, field, `Symlink refused inside ${field}.`);
      }
      if (entry.isDirectory()) { await requirePrivateDir(full, stage, field); await walk(full); }
      else if (entry.isFile() && /\.(sqlite3?|db)$/.test(entry.name)) found.push(full);
    }
  }
  await walk(rootDir);
  return found.sort();
}

async function checkSqliteSourceStat(filePath: string, stage: string, field: string, optional: boolean) {
  let st;
  try { st = await lstat(filePath, { bigint: true }); } catch (err) {
    if (optional && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field, `SQLite file unreadable for ${field}.`);
  }
  const uid = BigInt(process.getuid!());
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n || st.uid !== uid || (st.mode & 0o002n) !== 0n) {
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field,
      `SQLite file for ${field} must be a non-symlink, single-link, user-owned, non-world-writable file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Web2HostInspectError("insecure_file_or_directory", stage, field, `SQLite path for ${field} is not canonical.`);
  }
  return st;
}

const sameStat = (
  a: Awaited<ReturnType<typeof checkSqliteSourceStat>>,
  b: Awaited<ReturnType<typeof checkSqliteSourceStat>>,
) => (a === null && b === null) ||
  (a !== null && b !== null && a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs);

async function copyBoundedFromFd(
  src: string, dst: string, expected: NonNullable<Awaited<ReturnType<typeof checkSqliteSourceStat>>>,
  stage: string, field: string,
) {
  const fh = await open(src, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let out: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const fdStat = await fh.stat({ bigint: true });
    if (fdStat.dev !== expected.dev || fdStat.ino !== expected.ino || fdStat.nlink !== 1n) {
      throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `SQLite inode changed while opening ${field}.`);
    }
    out = await open(dst, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    const chunk = Buffer.allocUnsafe(256 * 1024);
    let total = 0n;
    for (;;) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      total += BigInt(bytesRead);
      if (total > expected.size) {
        throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `SQLite source grew while it was copied for ${field}.`);
      }
      let written = 0;
      while (written < bytesRead) {
        const res = await out.write(chunk, written, bytesRead - written);
        if (res.bytesWritten <= 0) {
          throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `Short write copying snapshot for ${field}.`);
        }
        written += res.bytesWritten;
      }
    }
    if (total !== expected.size) {
      throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `Copied byte count disagreed with expected size for ${field}.`);
    }
  } finally {
    if (out) await out.close();
    await fh.close();
  }
}

const snapshots = new Set<string>();
/** A signal ends this process without its `finally` blocks. */
const clearSnapshots = (signal: NodeJS.Signals) => {
  for (const folder of snapshots) rmSync(folder, { recursive: true, force: true });
  for (const name of SIGNALS) process.off(name, clearSnapshots);
  process.kill(process.pid, signal);
};
const SIGNALS = ["SIGINT", "SIGTERM"] as const;

/** The name carries the process, so that `community-upgrade` can clear what a
 * kill leaves. A program that handles the signal itself goes on and cleans up. */
function snapshotFolder(parent: string) {
  const folder = mkdtempSync(join(parent, `pirate-web2-inspect-${process.pid}-`));
  snapshots.add(folder);
  for (const name of SIGNALS) if (!process.listenerCount(name)) process.on(name, clearSnapshots);
  return folder;
}

async function dropSnapshotFolder(folder: string) {
  await rm(folder, { recursive: true, force: true });
  snapshots.delete(folder);
  if (!snapshots.size) for (const name of SIGNALS) process.off(name, clearSnapshots);
}

/** Read a private copy of a database and its log. The original is never opened
 * through SQLite, and a source that changes while it is copied is refused. */
export async function withPrivateSqliteSnapshot<T>(
  sourcePath: string, stage: string, field: string, fn: (db: DatabaseSync) => T,
  afterSnapshotCopyHook?: (sourcePath: string) => Promise<void>, parent = tmpdir(),
): Promise<T> {
  await requirePrivateDir(dirname(sourcePath), stage, field);
  const walPath = sourcePath + "-wal", journalPath = sourcePath + "-journal";
  const beforeMain = await checkSqliteSourceStat(sourcePath, stage, field, false);
  const beforeWal = await checkSqliteSourceStat(walPath, stage, field, true);
  const beforeJournal = await checkSqliteSourceStat(journalPath, stage, field, true);
  if (beforeJournal && beforeJournal.size > 0n) {
    throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `Active rollback journal present for ${field}.`);
  }
  const { bavail, bsize } = await statfs(parent, { bigint: true });
  if (beforeMain!.size + (beforeWal?.size ?? 0n) + SNAPSHOT_SPACE_LEFT > bavail * bsize) {
    throw new Web2HostInspectError("sqlite_snapshot_too_large", stage, field, `No room for a private copy of ${field} in ${parent}.`);
  }
  const snapDir = snapshotFolder(parent);
  try {
    await chmod(snapDir, 0o700);
    const snapMain = join(snapDir, "snapshot.sqlite");
    await copyBoundedFromFd(sourcePath, snapMain, beforeMain!, stage, field);
    if (beforeWal) await copyBoundedFromFd(walPath, snapMain + "-wal", beforeWal, stage, field);
    if (afterSnapshotCopyHook) await afterSnapshotCopyHook(sourcePath);

    // A directory permission change leaves SQLite inode metadata untouched.
    await requirePrivateDir(dirname(sourcePath), stage, field);
    const afterMain = await checkSqliteSourceStat(sourcePath, stage, field, false);
    const afterWal = await checkSqliteSourceStat(walPath, stage, field, true);
    const afterJournal = await checkSqliteSourceStat(journalPath, stage, field, true);
    if (!sameStat(beforeMain, afterMain) || !sameStat(beforeWal, afterWal) || (afterJournal !== null && afterJournal.size > 0n)) {
      throw new Web2HostInspectError("unstable_sqlite_snapshot", stage, field, `SQLite source or WAL changed during snapshot copy for ${field}.`);
    }
    let db: DatabaseSync;
    try { db = new DatabaseSync(snapMain); } catch {
      throw new Web2HostInspectError("sqlite_integrity_failed", stage, field, `Cannot open private SQLite snapshot for ${field}.`);
    }
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;");
      const check = db.prepare("PRAGMA integrity_check(1)").get() as { integrity_check?: string } | undefined;
      if (check?.integrity_check !== "ok") {
        throw new Web2HostInspectError("sqlite_integrity_failed", stage, field, `PRAGMA integrity_check failed for ${field}.`);
      }
      return fn(db);
    } catch (err) {
      if (err instanceof Web2HostInspectError) throw err;
      throw new Web2HostInspectError("sqlite_integrity_failed", stage, field, `SQLite read failed for ${field}.`);
    } finally { db.close(); }
  } finally {
    await dropSnapshotFolder(snapDir);
  }
}

async function loadBootstrapChain(configurationFile: string) {
  await requirePrivateDir(dirname(configurationFile), "bootstrap", "web2-local-installation.json");
  const config = await readPrivateJsonSafe<Web2LocalInstallationConfiguration>(
    configurationFile, "bootstrap", "web2-local-installation.json", 16 * 1024 ** 2,
  );
  if (
    config.schema !== "pirate.web2-local-installation/1" ||
    JSON.stringify(Object.keys(config).sort()) !== JSON.stringify(["release", "runtimeProfileFile", "schema", "trust"])
  ) {
    throw new Web2HostInspectError("configuration_schema_invalid", "bootstrap", "web2-local-installation.json",
      "Invalid web2-local-installation.json schema or key set.");
  }
  const release = verifySigned<Web2BootstrapRelease>(config.release, config.trust, "bootstrap", "web2-local-installation.json.release");
  let execution: ReturnType<typeof installedExecutionPaths>;
  try { execution = installedExecutionPaths(release); } catch {
    throw new Web2HostInspectError("configuration_schema_invalid", "bootstrap", "web2-local-installation.json.release",
      "Signed release execution paths are invalid.");
  }
  if (typeof config.runtimeProfileFile !== "string" || !isAbsolute(config.runtimeProfileFile) || normalize(config.runtimeProfileFile) !== config.runtimeProfileFile) {
    throw new Web2HostInspectError("configuration_schema_invalid", "bootstrap", "web2-local-installation.json.runtimeProfileFile",
      "Runtime profile path must be absolute and canonical.");
  }
  await requirePrivateDir(dirname(config.runtimeProfileFile), "bootstrap", "runtimeProfileFile");
  const selectedRuntime = await readPrivateJsonSafe<Record<string, unknown>>(config.runtimeProfileFile, "bootstrap", "runtimeProfileFile");
  if (selectedRuntime.schema !== "pirate.linux-web2-runtime/1") {
    throw new Web2HostInspectError("configuration_schema_invalid", "bootstrap", "runtimeProfileFile.schema", "Runtime profile schema mismatch.");
  }
  const runtime = linuxCreateRuntimeProfileFrom({ ...selectedRuntime, schema: "pirate.linux-create-runtime/1" });
  if (runtime.backendConfigurationFile !== execution.backend) {
    throw new Web2HostInspectError("identity_mismatch", "bootstrap", "runtimeProfileFile.backendConfigurationFile",
      "Runtime profile backend does not match signed release backend.");
  }
  for (const [label, p] of [["wizardDirectory", runtime.wizardDirectory], ["pairingNonceDirectory", runtime.pairingNonceDirectory]] as const) {
    const rel = relative(release.root, p);
    if (!(rel === ".." || rel.startsWith("../") || isAbsolute(rel))) {
      throw new Web2HostInspectError("insecure_file_or_directory", "bootstrap", label, `Mutable state directory ${label} must be outside release root.`);
    }
    await requirePrivateDir(p, "bootstrap", label);
  }
  const backendFile = join(dirname(configurationFile), "service-secrets/backend.json");
  await requirePrivateDir(dirname(backendFile), "bootstrap", "service-secrets");
  const backend = await readPrivateJsonSafe<{
    schema?: string; installationId?: string; controlDirectory?: string;
    bootstrap?: SignedRecord<Web2BootstrapRelease>; trust?: TrustAnchor;
    bindingPolicy?: SignedRecord<Web2RuntimeBindingPolicy>; rpcTransportUrl?: string; wizardDirectory?: string;
    ensMirrorAdmissionFile?: string;
  }>(backendFile, "bootstrap", "service-secrets/backend.json", 16 * 1024 ** 2);

  if (backend.schema !== "pirate.production-web2-bootstrap/1" || !backend.bootstrap || !backend.trust || !backend.bindingPolicy || typeof backend.controlDirectory !== "string") {
    throw new Web2HostInspectError("configuration_schema_invalid", "bootstrap", "service-secrets/backend.json",
      "Installed backend configuration is missing required fields.");
  }
  if (
    backend.installationId !== runtime.installationId || backend.wizardDirectory !== runtime.wizardDirectory ||
    canonicalDigest(backend.bootstrap) !== canonicalDigest(config.release) ||
    canonicalDigest(backend.trust) !== canonicalDigest(config.trust)
  ) {
    throw new Web2HostInspectError("identity_mismatch", "bootstrap", "service-secrets/backend.json.installationId",
      "Backend installation identity, wizard directory, release, or trust anchor disagrees with web2-local-installation.json.");
  }
  const policy = verifySigned<Web2RuntimeBindingPolicy>(backend.bindingPolicy, config.trust, "policy", "bindingPolicy");
  if (
    policy.schema !== "pirate.web2-runtime-binding-policy/1" ||
    policy.installationId !== runtime.installationId ||
    policy.bootstrapArtifactDigest !== release.artifactDigest ||
    policy.bootstrapSourceDigest !== release.sourceDigest ||
    policy.target.installationId !== runtime.installationId ||
    policy.graph.installationId !== runtime.installationId ||
    policy.graph.releaseRoot !== release.root ||
    policy.graph.stateRoots.configuration !== policy.bindingDirectory
  ) {
    throw new Web2HostInspectError("identity_mismatch", "policy", "bindingPolicy",
      "Signed binding policy identity, target, graph installationId/releaseRoot/configuration root, or release digests disagree with installed bootstrap.");
  }
  await requirePrivateDir(backend.controlDirectory, "leases", "controlDirectory");
  await requirePrivateDir(policy.bindingDirectory, "journals", "bindingDirectory");
  await requirePrivateDir(policy.target.maintenanceDirectory, "leases", "maintenanceDirectory");
  return { config, release, runtime, backend, policy };
}

/** The signed policy is the only source; an absent selection is never inferred. */
function signedPublisherAddress(policy: Web2RuntimeBindingPolicy): string | null {
  if (!Object.hasOwn(policy, "publisherCustody")) return null;
  const publisher = (policy.publisherCustody as { publisher?: unknown } | null | undefined)?.publisher;
  if (typeof publisher !== "string" || !NONZERO_ADDRESS_RE.test(publisher)) {
    throw new Web2HostInspectError("configuration_schema_invalid", "policy", "bindingPolicy.publisherCustody.publisher",
      "Signed publisher custody does not carry a valid publisher address.");
  }
  return publisher.toLowerCase();
}

async function loadSignedHostRecords(
  trust: TrustAnchor, installationId: string, policy: Web2RuntimeBindingPolicy,
  nowMs: number, explanations: ExplanationItem[],
) {
  const originalSigned = await readOptionalPrivateJson<SignedRecord<Record<string, unknown>>>(
    join(policy.bindingDirectory, "web2-original.json"), "installation", "web2-original.json",
  );
  const originalPlan = originalSigned ? verifySigned(originalSigned, trust, "installation", "web2-original.json") : null;
  if (originalPlan && (
    originalPlan.schema !== "pirate.linux-web2-install-plan/1" ||
    originalPlan.installationId !== installationId ||
    originalPlan.hostFingerprint !== policy.hostFingerprint ||
    originalPlan.durableScope !== policy.graph.durableScope
  )) {
    throw new Web2HostInspectError("identity_mismatch", "installation", "web2-original.json",
      "Signed install plan schema or identity disagrees with binding policy.");
  }

  const admissionDir = dirname(policy.currentAdmissionFile);
  const admissionSigned = await readOptionalPrivateJson<SignedRecord<Record<string, unknown>>>(
    policy.currentAdmissionFile, "policy", "currentAdmissionFile",
  );
  const admissionBody = admissionSigned ? verifySigned(admissionSigned, trust, "policy", "currentAdmissionFile") : null;
  if (admissionBody && (
    admissionBody.schema !== "pirate.linux-web2-host-admission/1" ||
    admissionBody.installationId !== installationId
  )) {
    throw new Web2HostInspectError("identity_mismatch", "policy", "currentAdmissionFile.installationId",
      "Signed host admission schema or installationId disagrees with installed host.");
  }

  const expectedPlanId = typeof originalPlan?.planId === "string" ? originalPlan.planId : null;
  const pubActSigned = await readOptionalActivationSlot<SignedRecord<Record<string, unknown>>>(
    join(admissionDir, "web2-publishing-activation.json"), "owner_window", "web2-publishing-activation.json",
  );
  const pubActBody = pubActSigned ? verifySigned(pubActSigned, trust, "owner_window", "web2-publishing-activation.json") : null;
  if (pubActBody && (
    pubActBody.schema !== "pirate.web2-publishing-activation/1" ||
    pubActBody.installationId !== installationId ||
    (expectedPlanId !== null && pubActBody.planId !== expectedPlanId)
  )) {
    throw new Web2HostInspectError("identity_mismatch", "owner_window", "web2-publishing-activation.json",
      "Publishing activation schema, installationId, or planId disagrees with installed host.");
  }

  const ppActSigned = await readOptionalActivationSlot<SignedRecord<Record<string, unknown>>>(
    join(admissionDir, "web2-private-practice-activation.json"), "installation", "web2-private-practice-activation.json",
  );
  const ppActBody = ppActSigned ? verifySigned(ppActSigned, trust, "installation", "web2-private-practice-activation.json") : null;
  if (ppActBody && (
    ppActBody.schema !== "pirate.web2-private-practice-activation/1" ||
    ppActBody.installationId !== installationId ||
    (expectedPlanId !== null && ppActBody.planId !== expectedPlanId)
  )) {
    throw new Web2HostInspectError("identity_mismatch", "installation", "web2-private-practice-activation.json",
      "Private-practice activation schema, installationId, or planId disagrees with installed host.");
  }

  if (nowMs < policy.issuedAt || nowMs >= policy.expiresAt) {
    explanations.push({
      stage: "policy", field: "bindingPolicy.expiresAt",
      code: nowMs >= policy.expiresAt ? "binding_policy_expired" : "binding_policy_not_yet_valid",
      explanation: `Signed binding policy is ${nowMs >= policy.expiresAt ? "expired" : "not yet valid"} at inspection time.`,
    });
  }
  if (typeof admissionBody?.issuedAt === "number" && typeof admissionBody?.expiresAt === "number") {
    if (nowMs < admissionBody.issuedAt || nowMs >= admissionBody.expiresAt) {
      explanations.push({
        stage: "policy", field: "currentAdmissionFile.expiresAt",
        code: nowMs >= admissionBody.expiresAt ? "host_admission_expired" : "host_admission_not_yet_valid",
        explanation: `Signed host admission is ${nowMs >= admissionBody.expiresAt ? "expired" : "not yet valid"} at inspection time.`,
      });
    }
  }
  return { originalPlan, admissionBody, pubActBody, ppActBody };
}

async function inspectLeasesAndProcesses(
  controlDirectory: string, installationId: string, policy: Web2RuntimeBindingPolicy,
  explanations: ExplanationItem[],
) {
  const controlEntries = await readdir(controlDirectory, { withFileTypes: true });
  const orphanedTempLinks = controlEntries.filter(
    (e) => e.name.startsWith(".active-web2-service.") && e.name.endsWith(".tmp"),
  ).length;
  const controlLockRaw = await readOptionalPrivateJson<Record<string, unknown>>(
    join(controlDirectory, "active-web2-service.json"), "leases", "active-web2-service.json",
  );
  const controlHolder = controlLockRaw ? await inspectLifetime(controlLockRaw.holder) : null;
  if (controlLockRaw && controlHolder?.lifetime === "dead") {
    explanations.push({
      stage: "host_lease", field: "active-web2-service.json", code: "stale_control_lock_holder_dead",
      explanation: "Foreground control lock holder process is dead. A service start or an upgrade may take over a dead lock of its own kind after its own checks; any other dead lock needs explicit reconciliation.",
    });
  }

  const operationLeases = [];
  const publicIngressProcesses = [];
  const nameRecords: BootNameRecords[] = [];
  let lockMatched = false;
  // An upgrade, a restore and other offline tools take the same lock while the
  // site is stopped. A lock without a kind does not prove a web service.
  const lockKind = controlLockRaw?.ownerKind;
  const lockState = async (raw: unknown, lifetime: string | undefined): Promise<BootNameRecords["service"]> => {
    if (!controlLockRaw || controlHolder?.lifetime === "dead" ||
        (lockKind !== undefined && lockKind !== "web2-service")) return "stopped";
    const found = lifetime === "alive" ? "present" : lifetime === "uncertain"
      ? await recordedProcess(raw as ProcessIdentity, controlLockRaw.bootId) : "gone";
    if (found === "gone") return "stopped";
    return found === "present" && lockKind === "web2-service" ? "running" : "unverified";
  };
  for (const entry of controlEntries) {
    if (!entry.isDirectory() || !entry.name.startsWith("service-boot-")) continue;
    const bootDir = join(controlDirectory, entry.name);
    await requirePrivateDir(bootDir, "leases", "service-boot");
    const opRaw = await readOptionalPrivateJson<Record<string, unknown>>(
      join(bootDir, "active-operation.json"), "leases", "active-operation.json",
    );
    const names: BootNameRecords = { service: "stopped", ingress: [], names: [], app: [] };
    nameRecords.push(names);
    if (opRaw) {
      const holder = await inspectLifetime(opRaw.holder);
      // A released lock, or one of another start, means that this boot ended.
      if (controlLockRaw && opRaw.operationId === controlLockRaw.operationId) {
        names.service = await lockState(opRaw.holder, holder?.lifetime);
        lockMatched = true;
      }
      operationLeases.push({
        operationId: sanitizeId(opRaw.operationId),
        installationIdMatch: opRaw.installationId === installationId,
        holder,
      });
    }
    for (const ev of await readdir(bootDir, { withFileTypes: true })) {
      if (!ev.isFile() || !ev.name.endsWith(".json") || ev.name === "active-operation.json") continue;
      const evRaw = await readOptionalPrivateJson<Record<string, unknown>>(join(bootDir, ev.name), "leases", "boot-evidence");
      if (evRaw?.phase === "public-ingress-process") {
        const facts = evRaw.facts as Record<string, unknown> | undefined;
        const identity = facts?.identity ?? facts?.holder;
        const holder = await inspectLifetime(identity);
        // Without the redirect the ingress inherits the capability of the unit.
        if (holder) names.ingress.push({
          process: holder.lifetime === "alive" ? "present" : holder.lifetime === "dead" ? "gone"
            : await recordedProcess(identity as ProcessIdentity),
          redirectServed: facts?.hnsHostname !== undefined,
        });
        publicIngressProcesses.push({ phase: "public-ingress-process" as const, holder });
      } else if (isNameRecordPhase(evRaw?.phase)) {
        names.names.push({ phase: evRaw.phase, sequence: evRaw.sequence, facts: evRaw.facts });
      } else if (isAppRecordPhase(evRaw?.phase)) {
        names.app.push({ phase: evRaw.phase, sequence: evRaw.sequence, at: evRaw.at, facts: evRaw.facts });
      }
    }
  }
  // The lock is written before the boot folder, so a start can be this early.
  if (!lockMatched && await lockState(controlLockRaw?.holder, controlHolder?.lifetime) !== "stopped") {
    nameRecords.push({ service: "unverified", ingress: [], names: [], app: [] });
  }

  const nativeProcesses = [];
  let nativeDirExists = false;
  try { await lstat(policy.nativeRuntimeDirectory); nativeDirExists = true; } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Web2HostInspectError("insecure_file_or_directory", "leases", "nativeRuntimeDirectory", "Cannot stat nativeRuntimeDirectory.");
    }
  }
  if (nativeDirExists) {
    await requirePrivateDir(policy.nativeRuntimeDirectory, "leases", "nativeRuntimeDirectory");
    for (const entry of await readdir(policy.nativeRuntimeDirectory, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("boot-")) continue;
      const nbDir = join(policy.nativeRuntimeDirectory, entry.name);
      await requirePrivateDir(nbDir, "leases", "nativeRuntimeDirectory/boot");
      for (const kind of ["initialize", "serve"] as const) {
        const procRaw = await readOptionalPrivateJson<Record<string, unknown>>(
          join(nbDir, `${kind}-process.json`), "leases", `${kind}-process.json`,
        );
        if (procRaw) nativeProcesses.push({ kind, holder: await inspectLifetime(procRaw.identity ?? procRaw.holder ?? procRaw) });
      }
    }
  }

  const guardRaw = await readOptionalPrivateJson<Record<string, unknown>>(
    join(policy.target.maintenanceDirectory, "maintenance-guard.json"), "leases", "maintenance-guard.json",
  );
  if (guardRaw) {
    explanations.push({
      stage: "host_lease", field: "maintenance-guard.json", code: "deployment_in_maintenance",
      explanation: "Maintenance guard is present, blocking normal service startup until the original operation completes.",
    });
  }
  const hostWriters = [];
  for (const w of policy.target.hostWriters ?? []) {
    const view = await inspectLifetime(w);
    if (view) hostWriters.push(view);
  }
  return {
    controlLock: {
      present: Boolean(controlLockRaw),
      operationId: sanitizeId(controlLockRaw?.operationId),
      ownerKind: allowEnum(controlLockRaw?.ownerKind, KNOWN_OWNER_KINDS),
      installationIdMatch: controlLockRaw ? controlLockRaw.installationId === installationId : null,
      holder: controlHolder,
      orphanedTempLinks,
    },
    operationLeases,
    maintenanceGuard: {
      present: Boolean(guardRaw),
      operationId: sanitizeId(guardRaw?.operationId),
      installationIdMatch: guardRaw ? guardRaw.installationId === installationId : null,
      holder: guardRaw ? await inspectLifetime(guardRaw.holder) : null,
    },
    hostWriters,
    publicIngressProcesses,
    nativeProcesses,
    nameRecords,
  };
}

async function inspectHostJournals(
  policy: Web2RuntimeBindingPolicy, wizardDirectory: string, explanations: ExplanationItem[],
) {
  const upgradeJournal = await readOptionalPrivateJson<Record<string, unknown>>(
    join(policy.bindingDirectory, "web2-upgrade-journal.json"), "journals", "web2-upgrade-journal.json",
  );
  const restoreJournal = await readOptionalPrivateJson<Record<string, unknown>>(
    join(policy.bindingDirectory, "web2-restore-journal.json"), "journals", "web2-restore-journal.json",
    Number.POSITIVE_INFINITY, // It lists every object stored since the upgrade.
  );
  const upgradeCompleted = await readOptionalPrivateJson<Record<string, unknown>>(
    join(policy.bindingDirectory, "web2-upgrade-completed.json"), "journals", "web2-upgrade-completed.json",
  );
  const initReceipt = policy.graph.stateRoots.readiness
    ? await readOptionalPrivateJson<Record<string, unknown>>(
        join(policy.graph.stateRoots.readiness, "web2-initialize-receipt.json"), "journals", "web2-initialize-receipt.json",
      )
    : null;
  const wizardOrig = await readOptionalPrivateJson<Record<string, unknown>>(
    join(wizardDirectory, "web2-wizard-original.json"), "journals", "web2-wizard-original.json",
  );
  let wizardMarkerPresent = false;
  let wizardMarkerRaw: string | null = null;
  try {
    wizardMarkerRaw = await readPrivateText(join(wizardDirectory, "web2-wizard-initialized.json"), 4096);
    wizardMarkerPresent = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Web2HostInspectError("insecure_file_or_directory", "journals", "web2-wizard-initialized.json",
        "Wizard initialization marker failed private file check.");
    }
  }
  if (!wizardOrig && wizardMarkerPresent) {
    throw new Web2HostInspectError("configuration_schema_invalid", "journals", "web2-wizard-original.json",
      "Wizard initialization marker is present while web2-wizard-original.json is missing.");
  }
  let markerValid: boolean | null = null;
  if (wizardMarkerPresent && wizardMarkerRaw !== null) {
    try {
      const m = object(JSON.parse(wizardMarkerRaw));
      const keysOk = JSON.stringify(Object.keys(m).sort()) === JSON.stringify(["policyHash", "schema"]);
      markerValid =
        keysOk &&
        m.schema === "pirate.web2-wizard-initialized/1" &&
        typeof m.policyHash === "string" &&
        typeof wizardOrig?.policyHash === "string" &&
        m.policyHash === wizardOrig.policyHash;
    } catch {
      markerValid = false;
    }
    if (!markerValid) {
      explanations.push({
        stage: "journals",
        field: "web2-wizard-initialized.json",
        code: "wizard_marker_mismatch",
        explanation: "Wizard initialization marker schema or policyHash disagrees with web2-wizard-original.json.",
      });
    }
  }
  const wizardPending = Boolean(wizardOrig && wizardOrig.pending !== null && wizardOrig.pending !== undefined && wizardOrig.pending !== "");
  const declaredWizardPhase = allowEnum(wizardOrig?.phase, KNOWN_WIZARD_PHASES);
  const effectiveWizardPhase = wizardOrig
    ? wizardPending
      ? "unknown"
      : declaredWizardPhase ?? (wizardMarkerPresent ? "initialized" : "original_present")
    : "unknown";
  const wizardOps = (wizardOrig?.enrollment as { operations?: Array<Record<string, unknown>> } | undefined)?.operations;
  const regOp = Array.isArray(wizardOps) ? wizardOps.find((op) => op.kind === "registration") : undefined;
  if (restoreJournal) {
    explanations.push({
      stage: "journals", field: "web2-restore-journal.json", code: "web2_restore_in_progress",
      explanation: "Restore journal is present; normal service startup is refused until restore completes or aborts pre-swap.",
    });
  }
  return {
    upgradeJournal: {
      present: Boolean(upgradeJournal),
      phase: sanitizeJournalPhase(upgradeJournal?.phase),
      rollbackFromPhase: sanitizeJournalPhase(upgradeJournal?.rollbackFromPhase),
      forwardOnlyBoundaryCrossed:
        upgradeJournal?.phase === "starting" || upgradeJournal?.phase === "completed" || Boolean(upgradeCompleted),
    },
    restoreJournal: { present: Boolean(restoreJournal), phase: sanitizeJournalPhase(restoreJournal?.phase) },
    upgradeCompleted: {
      present: Boolean(upgradeCompleted),
      generation: typeof upgradeCompleted?.generation === "number" ? upgradeCompleted.generation : null,
      previousGeneration: typeof upgradeCompleted?.previousGeneration === "number" ? upgradeCompleted.previousGeneration : null,
      schemaMigrationMode: allowEnum(upgradeCompleted?.schemaMigrationMode, KNOWN_MIGRATION_MODES),
    },
    initializeReceipt: {
      present: Boolean(initReceipt),
      generation: typeof initReceipt?.generation === "number" ? initReceipt.generation : null,
    },
    wizardOriginal: {
      present: Boolean(wizardOrig),
      initializedMarkerPresent: wizardMarkerPresent,
      markerValid,
      phase: effectiveWizardPhase,
      registrationState: allowEnum(regOp?.state, KNOWN_REG_STATES),
      hasReselection: Boolean(wizardOrig?.installationReselection),
    },
  };
}

async function inspectPinJournal(
  wizardDirectory: string, installationId: string, nowSec: number,
  explanations: ExplanationItem[], afterSnapshotCopyHook?: (p: string) => Promise<void>,
) {
  const pinPath = join(wizardDirectory, "community-pin-journal", "pin-journal.sqlite");
  let present = false;
  try { await lstat(pinPath); present = true; } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Web2HostInspectError("insecure_file_or_directory", "pin_journal", "pin-journal.sqlite", "Cannot stat pin-journal.sqlite.");
    }
  }
  const pinWindows: Array<{ scope: string; validFrom: number; expiresAt: number; status: "active" | "not_yet_valid" | "expired" }> = [];
  const fundedPinStates = new Map<string, string>();
  if (!present) {
    return {
      pinJournal: { present: false, installationIdVerified: null as boolean | null, counts: null, ownerReleasesCount: 0, spendingBudgetsCount: 0 },
      pinWindows, fundedPinStates,
    };
  }
  const pinJournal = await withPrivateSqliteSnapshot(pinPath, "pin_journal", "pin-journal.sqlite", (db) => {
    const inst = db.prepare("SELECT installation_id FROM pin_installation WHERE id=1").get() as { installation_id?: string } | undefined;
    if (inst?.installation_id !== installationId) {
      throw new Web2HostInspectError("identity_mismatch", "pin_journal", "pin_installation.installation_id",
        "Pin journal installation_id disagrees with installed host.");
    }
    const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
    const hasRem = tables.has("video_pin_removals") && tables.has("video_pin_removal_attempts");
    const rem = removalCounts(db, hasRem);
    if ("unverifiedBucketRemovals" in rem && rem.unverifiedBucketRemovals) {
      explanations.push({
        stage: "pin_journal", field: "unverifiedBucketRemovals", code: "community_storage_bucket_unverified",
        explanation: "Some removals are still pending because the backup cannot verify the original storage bucket. A shared file cannot identify it.",
      });
    }
    const remSql = hasRem ? "EXISTS (SELECT 1 FROM video_pin_removals r WHERE r.operation_id=f.operation_id AND r.completed=1)" : "0";
    const pins = db.prepare(
      `WITH pins AS (SELECT f.*, ${remSql} AS removed FROM funded_pins f)
       SELECT count(*) FILTER (WHERE NOT removed AND state='prepared') prepared,
              count(*) FILTER (WHERE NOT removed AND state='running') running,
              count(*) FILTER (WHERE NOT removed AND state='uncertain') uncertain,
              count(*) FILTER (WHERE NOT removed AND state='confirmed') confirmed FROM pins`,
    ).get() as Record<string, number>;
    const holds = db.prepare("SELECT count(*) FILTER (WHERE status='reserved') n FROM spending_reservations").get() as { n: number };
    const ownerReleasesCount = Number((db.prepare("SELECT count(*) c FROM owner_releases").get() as { c: number }).c);
    const spendingBudgetsCount = Number((db.prepare("SELECT count(*) c FROM spending_budgets").get() as { c: number }).c);
    for (const r of db.prepare("SELECT operation_id, state FROM funded_pins").all() as Array<{ operation_id: string; state: string }>) {
      const st = allowEnum(r.state, new Set(["prepared", "running", "uncertain", "confirmed"]));
      if (st) fundedPinStates.set(r.operation_id, st);
    }
    for (const w of db.prepare("SELECT scope, valid_from, expires_at FROM owner_budget_windows ORDER BY scope").all() as Array<{ scope: string; valid_from: number; expires_at: number }>) {
      const st = windowStatus(nowSec, Number(w.valid_from), Number(w.expires_at));
      pinWindows.push({ scope: sanitizeId(w.scope) ?? "redacted", validFrom: Number(w.valid_from), expiresAt: Number(w.expires_at), status: st });
      if (st !== "active") {
        explanations.push({
          stage: "owner_window", field: "owner_budget_windows.expires_at",
          code: st === "expired" ? "owner_window_expired" : "owner_window_not_yet_valid",
          explanation: `Owner budget window in pin journal is ${st} relative to inspection time.`,
        });
      }
    }
    return {
      present: true, installationIdVerified: true as boolean | null,
      counts: {
        prepared: Number(pins.prepared), running: Number(pins.running),
        uncertain: Number(pins.uncertain), confirmed: Number(pins.confirmed),
        ...rem,
        reservedHolds: Number(holds.n),
      },
      ownerReleasesCount, spendingBudgetsCount,
    };
  }, afterSnapshotCopyHook);
  return { pinJournal, pinWindows, fundedPinStates };
}

async function inspectQueueState(jobsDir: string | undefined, afterSnapshotCopyHook?: (p: string) => Promise<void>) {
  const files = jobsDir ? await listSqliteFiles(jobsDir, "queue", "stateRoots.jobs") : [];
  let pendingMessages = 0, deadMessages = 0, pendingAlarms = 0, unknownEntries = 0;
  let nextDueAt: number | null = null;
  for (const qFile of files) {
    await withPrivateSqliteSnapshot(qFile, "queue", "stateRoots.jobs", (db) => {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name));
      if (tables.has("_cf_KV")) {
        let mCount = 0, tCount = 0;
        for (const { key: k } of db.prepare("SELECT key FROM _cf_KV ORDER BY key").all() as Array<{ key: string }>) {
          if (k === "identity" || k === "stats") continue;
          if (k.startsWith("d:") || k.startsWith("dead:")) deadMessages++;
          else if (k.startsWith("m:")) mCount++;
          else if (k.startsWith("t:")) {
            tCount++;
            const m = /^t:([0-9]{16}):/.exec(k);
            if (m) {
              const ts = Number(m[1]);
              if (Number.isSafeInteger(ts) && (nextDueAt === null || ts < nextDueAt)) nextDueAt = ts;
            }
          } else unknownEntries++;
        }
        pendingMessages += Math.max(mCount, tCount);
      }
      if (tables.has("_cf_ALARM")) {
        const row = db.prepare("SELECT COUNT(*) AS c FROM _cf_ALARM").get() as { c: number };
        pendingAlarms += Number(row.c);
      }
      for (const table of tables) {
        if (table === "_cf_KV" || table === "_cf_ALARM" || table === "_cf_METADATA") continue;
        const safeName = `"${table.replace(/"/g, '""')}"`;
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${safeName}`).get() as { c: number };
        if (Number(row.c) > 0) unknownEntries += Number(row.c);
      }
    }, afterSnapshotCopyHook);
  }
  const compatible = pendingMessages === 0 && pendingAlarms === 0 && unknownEntries === 0;
  return {
    present: files.length > 0, sqliteFilesChecked: files.length, compatible,
    reason: compatible ? null : pendingMessages > 0 || pendingAlarms > 0 ? "queue_has_pending_work" : "queue_has_unknown_entries",
    pendingMessages, deadMessages, pendingAlarms, unknownEntries, nextDueAt,
  };
}

async function inspectPublications(
  dbDir: string | undefined, jobId: string | undefined, expectedCommunityId: string | null,
  nowMs: number, fundedPinStates: ReadonlyMap<string, string>, explanations: ExplanationItem[],
  afterSnapshotCopyHook?: (p: string) => Promise<void>,
) {
  const dbFiles = dbDir ? await listSqliteFiles(dbDir, "database", "stateRoots.database") : [];
  let totalJobs = 0;
  const countsByPhase: Record<string, number> = {};
  let foundJob: ReturnType<typeof buildJobView> | null = null;
  let foundCount = 0;
  let jobTableRead = false;
  let latestLowBalanceAt: number | null = null;
  const lowBalanceJobIds = new Set<string>();
  let mediaTableRead = false;
  let pendingRemovals = 0;
  let postsRead = false;
  let unlistedPosts = 0;
  let oldestUnlistedAt: number | null = null;

  function collectUnlistedPosts(db: DatabaseSync) {
    const rows = db.prepare(
      `SELECT authority_json, (SELECT max(completed_at) FROM external_operations o
         WHERE o.job_id=publication_jobs.job_id AND o.step='publication' AND o.status='confirmed') AS confirmed_at
       FROM publication_jobs WHERE phase<>'published' AND ${confirmedPost("publication_jobs")}`,
    ).all() as Array<{ authority_json: string; confirmed_at: number | null }>;
    for (const row of rows) {
      const auth = parseDbJsonObject(row.authority_json, "publication", "publication_jobs.authority_json");
      if (typeof auth.communityId !== "string" || auth.communityId.toLowerCase() !== expectedCommunityId) continue;
      if (!Number.isSafeInteger(row.confirmed_at) || row.confirmed_at! < 0) {
        throw new Web2HostInspectError("sqlite_integrity_failed", "publication", "external_operations.completed_at",
          "Confirmed post has an invalid completed_at.");
      }
      if (nowMs - row.confirmed_at! < UNLISTED_POST_MS) continue;
      unlistedPosts++;
      oldestUnlistedAt = Math.min(oldestUnlistedAt ?? row.confirmed_at!, row.confirmed_at!);
    }
  }

  function collectLowBalanceJobs(db: DatabaseSync) {
    const rows = db.prepare(STOPPED_JOBS_SQL).all(LOW_BALANCE_CODE) as Array<{ job_id: string; authority_json: string; updated_at: number }>;
    for (const row of rows) {
      const auth = parseDbJsonObject(row.authority_json, "publisher", "publication_jobs.authority_json");
      if (typeof auth.communityId !== "string" || auth.communityId.toLowerCase() !== expectedCommunityId) continue;
      if (!Number.isSafeInteger(row.updated_at) || row.updated_at < 0) {
        throw new Web2HostInspectError("sqlite_integrity_failed", "publisher", "publication_jobs.updated_at",
          "Low balance publication job has an invalid updated_at.");
      }
      if (lowBalanceJobIds.has(row.job_id)) {
        throw new Web2HostInspectError("identity_mismatch", "database", "publication_jobs.job_id",
          "Duplicate publication job found across multiple database files.");
      }
      lowBalanceJobIds.add(row.job_id);
      latestLowBalanceAt = Math.max(latestLowBalanceAt ?? 0, row.updated_at);
    }
  }

  function buildJobView(db: DatabaseSync, tables: ReadonlySet<string>, targetId: string) {
    const row = db.prepare(
      `SELECT job_id, submission_id, authority_json, phase, progress_json, revision,
              lease_token, lease_until, due_at, attempts, error_code, created_at, updated_at
       FROM publication_jobs WHERE job_id=?`,
    ).get(targetId) as {
      job_id: string; submission_id: string; authority_json: string; phase: string;
      progress_json: string; revision: number; lease_token: string | null; lease_until: number;
      due_at: number; attempts: number; error_code: string | null; created_at: number; updated_at: number;
    } | undefined;
    if (!row) return null;

    const subRow = tables.has("media_submissions")
      ? (db.prepare("SELECT post_id FROM media_submissions WHERE submission_id=?").get(row.submission_id) as { post_id?: string } | undefined)
      : undefined;
    const auth = parseDbJsonObject(row.authority_json, "publication_job", "publication_jobs.authority_json");
    const progress = parseDbJsonObject(row.progress_json, "publication_job", "publication_jobs.progress_json");
    const authCommunityId =
      typeof auth.communityId === "string" && NONZERO_BYTES32_RE.test(auth.communityId)
        ? auth.communityId.toLowerCase() : null;
    if (expectedCommunityId !== null && authCommunityId !== expectedCommunityId) {
      throw new Web2HostInspectError(
        "identity_mismatch", "publication_job", "authority_json.communityId",
        "Publication job captured communityId disagrees with signed host communityId.",
      );
    }
    const capturedSteps = jobSteps({ authority_json: row.authority_json });
    const ops = tables.has("external_operations")
      ? (db.prepare(
          `SELECT operation_id, step, request_hash, status, error_code, started_at, completed_at, provider_id, result_json, prepared_json
           FROM external_operations WHERE job_id=?`,
        ).all(targetId) as Array<{
          operation_id: string; step: string; request_hash: string; status: string;
          error_code: string | null; started_at: number | null; completed_at: number | null;
          provider_id: string | null; result_json: string | null; prepared_json: string | null;
        }>)
      : [];
    const opByStep = new Map(ops.map((o) => [o.step, o]));
    const opById = new Map(ops.map((o) => [o.operation_id, o]));
    const amendment = tables.has("publication_amendments")
      ? (db.prepare("SELECT successor_operation_id FROM publication_amendments WHERE job_id=?").get(targetId) as { successor_operation_id?: string } | undefined)
      : undefined;
    if (amendment?.successor_operation_id) {
      const succ = opById.get(amendment.successor_operation_id);
      if (succ) opByStep.set("admission", succ);
    }
    const reconCounts = new Map<string, number>();
    if (tables.has("external_operation_reconciliations")) {
      for (const rc of db.prepare(
        `SELECT r.operation_id, count(*) AS c FROM external_operation_reconciliations r
         JOIN external_operations e ON e.operation_id=r.operation_id WHERE e.job_id=? GROUP BY r.operation_id`,
      ).all(targetId) as Array<{ operation_id: string; c: number }>) {
        reconCounts.set(rc.operation_id, Number(rc.c));
      }
    }
    const catRow = tables.has("publication_catalog_obligations")
      ? (db.prepare(
          `SELECT intent_json, reservation_id, state, posting_json, chain_receipt_json, promotion_receipt_json
           FROM publication_catalog_obligations WHERE job_id=?`,
        ).get(targetId) as {
          intent_json: string; reservation_id: string; state: string;
          posting_json: string | null; chain_receipt_json: string | null; promotion_receipt_json: string | null;
        } | undefined)
      : undefined;
    const catIntent = catRow ? parseDbJsonObject(catRow.intent_json, "catalog_obligation", "publication_catalog_obligations.intent_json") : null;
    const catPosting = catRow?.posting_json ? parseDbJsonObject(catRow.posting_json, "catalog_obligation", "publication_catalog_obligations.posting_json") : null;
    const catChainReceipt = catRow?.chain_receipt_json ? parseDbJsonObject(catRow.chain_receipt_json, "catalog_obligation", "publication_catalog_obligations.chain_receipt_json") : null;
    if (catIntent && expectedCommunityId !== null) {
      const catCid = typeof catIntent.communityId === "string" && NONZERO_BYTES32_RE.test(catIntent.communityId)
        ? catIntent.communityId.toLowerCase() : null;
      if (catCid !== expectedCommunityId) {
        throw new Web2HostInspectError(
          "identity_mismatch", "catalog_obligation", "publication_catalog_obligations.intent_json.communityId",
          "Catalog obligation communityId disagrees with signed host communityId.",
        );
      }
    }

    const steps = capturedSteps.map((step: PublicationStep) => {
      const op = opByStep.get(step);
      const status = op ? (allowEnum(op.status, KNOWN_OP_STATUS) ?? "unknown") : Object.hasOwn(progress, step) ? "confirmed" : "pending";
      const opErr = sanitizeCode(op?.error_code);
      if (op && (status === "failed" || status === "uncertain")) {
        explanations.push({
          stage: step, field: "external_operations.status", code: opErr ?? `operation_${status}`,
          explanation: `Step ${step} external operation is ${status}${opErr ? ` (${opErr})` : ""}.`,
        });
      }
      return {
        step, status, operationId: sanitizeId(op?.operation_id),
        startedAt: op?.started_at ?? null, completedAt: op?.completed_at ?? null,
        errorCode: opErr, reconciliationCount: op ? (reconCounts.get(op.operation_id) ?? 0) : 0,
        pinJournalState: op ? (fundedPinStates.get(op.operation_id) ?? null) : null,
      };
    });

    const pubOp = opByStep.get("publication");
    const pubOpResult = pubOp?.result_json ? parseDbJsonObject(pubOp.result_json, "publication", "external_operations.result_json") : null;
    const pubOpPrepared = pubOp?.prepared_json ? parseDbJsonObject(pubOp.prepared_json, "publication", "external_operations.prepared_json") : null;
    const pubProgress = progress.publication && typeof progress.publication === "object" ? (progress.publication as Record<string, unknown>) : null;
    const localReceipt = pubOpResult ?? catChainReceipt ?? pubProgress;
    const txHashRaw =
      typeof localReceipt?.transactionHash === "string" ? localReceipt.transactionHash
      : typeof catPosting?.transactionHash === "string" ? catPosting.transactionHash
      : typeof (pubOpPrepared?.replay as Record<string, unknown> | undefined)?.transactionHash === "string"
        ? String((pubOpPrepared!.replay as Record<string, unknown>).transactionHash) : null;
    const txHash = txHashRaw && NONZERO_BYTES32_RE.test(txHashRaw) ? txHashRaw.toLowerCase() : null;

    if (catIntent) {
      const intentOk =
        catIntent.jobId === row.job_id && catIntent.submissionId === row.submission_id &&
        (subRow?.post_id === undefined || catIntent.postId === subRow.post_id) &&
        (auth.communityId === undefined || catIntent.communityId === auth.communityId) &&
        (auth.configurationRevision === undefined || catIntent.configurationRevision === auth.configurationRevision);
      if (!intentOk) {
        explanations.push({
          stage: "catalog_obligation", field: "publication_catalog_obligations.intent_json",
          code: "catalog_intent_mismatch",
          explanation: "Catalog obligation intent disagrees with publication job, submission, or captured authority.",
        });
      }
    }
    const catalogReceiptMatchesPublicationOp = catChainReceipt
      ? Boolean(
          pubOp && pubOp.status === "confirmed" && pubOpResult &&
          pubOp.provider_id !== null && txHash !== null &&
          pubOp.provider_id.toLowerCase() === txHash &&
          typeof catChainReceipt.transactionHash === "string" &&
          typeof pubOpResult.transactionHash === "string" &&
          catChainReceipt.transactionHash.toLowerCase() === pubOpResult.transactionHash.toLowerCase() &&
          catChainReceipt.blockNumber === pubOpResult.blockNumber &&
          catChainReceipt.blockHash === pubOpResult.blockHash &&
          catChainReceipt.postId === pubOpResult.postId &&
          catChainReceipt.revision === pubOpResult.revision,
        )
      : null;
    const catalogPostingMatchesPublicationOp = catPosting && pubOp
      ? catPosting.operationId === pubOp.operation_id &&
        catPosting.requestHash === pubOp.request_hash &&
        (pubOp.provider_id === null || String(catPosting.transactionHash).toLowerCase() === pubOp.provider_id.toLowerCase()) &&
        (txHash === null || String(catPosting.transactionHash).toLowerCase() === txHash)
      : null;
    if (catalogReceiptMatchesPublicationOp === false || catalogPostingMatchesPublicationOp === false) {
      explanations.push({
        stage: "publication", field: "publication_catalog_obligations.chain_receipt_json",
        code: "catalog_publication_linkage_mismatch",
        explanation: "Catalog obligation posting or chain receipt disagrees with the publication external operation.",
      });
    }

    const rcRaw = progress.receiptCheck as Record<string, unknown> | undefined;
    const receiptCheck = rcRaw && typeof rcRaw.revision === "number" && typeof rcRaw.until === "number"
      ? { revision: rcRaw.revision, until: rcRaw.until, active: row.revision === rcRaw.revision || nowMs < rcRaw.until } : null;
    const pcRaw = progress.pinCheck as Record<string, unknown> | undefined;
    const pinCheck = pcRaw && typeof pcRaw.step === "string" && typeof pcRaw.revision === "number"
      ? { step: allowEnum(pcRaw.step, new Set(["pin_audio", "pin_lyrics", "pin_manifest"])) ?? "unknown", revision: pcRaw.revision } : null;

    const phase = allowEnum(row.phase, KNOWN_PHASES) ?? "unknown";
    const parked = ["held", "blocked", "failed", "uncertain", "needs_evidence"].includes(phase);
    const terminal = phase === "published" || phase === "failed";
    const resumePhase = parked ? allowEnum(progress.resumePhase, KNOWN_PHASES) : null;
    const jobErr = sanitizeCode(row.error_code);
    if (parked) {
      explanations.push({
        stage: "publication_job", field: "publication_jobs.phase", code: jobErr ?? phase,
        explanation: `Publication job is in phase ${phase}${jobErr ? ` due to ${jobErr}` : ""}.`,
      });
    }
    const leaseActive = row.lease_token !== null && row.lease_until > nowMs;
    const cfgRev = typeof auth.configurationRevision === "number" ? auth.configurationRevision
      : typeof catIntent?.configurationRevision === "number" ? catIntent.configurationRevision : null;
    const pubRev = typeof catIntent?.publicationRevision === "number" ? catIntent.publicationRevision
      : typeof localReceipt?.revision === "number" ? localReceipt.revision : null;

    return {
      jobId: row.job_id,
      submissionId: sanitizeId(row.submission_id) ?? "redacted",
      postId: typeof subRow?.post_id === "string" && NONZERO_BYTES32_RE.test(subRow.post_id) ? subRow.post_id.toLowerCase()
        : typeof catIntent?.postId === "string" && NONZERO_BYTES32_RE.test(catIntent.postId) ? catIntent.postId.toLowerCase() : null,
      phase, resumePhase, errorCode: jobErr,
      policyVersion: allowPolicyVersion(auth.policy),
      configurationRevision: cfgRev, publicationRevision: pubRev, jobRowRevision: Number(row.revision),
      attempts: Number(row.attempts), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      dueAt: Number(row.due_at), overdueMs: !terminal && nowMs > row.due_at ? nowMs - row.due_at : null,
      lease: { active: leaseActive, leaseUntil: row.lease_until > 0 ? Number(row.lease_until) : null, remainingMs: leaseActive ? row.lease_until - nowMs : null },
      catalogObligation: {
        present: Boolean(catRow),
        state: allowEnum(catRow?.state, new Set(["pending", "reserved", "posting", "receipt", "complete"])),
        reservationId: sanitizeId(catRow?.reservation_id),
        hasPosting: Boolean(catRow?.posting_json), hasChainReceipt: Boolean(catRow?.chain_receipt_json),
        hasPromotionReceipt: Boolean(catRow?.promotion_receipt_json),
      },
      steps,
      receiptSlot: {
        status: (txHash ? "offline_not_verified" : "missing_transaction_hash") as
          | "missing_transaction_hash" | "offline_not_verified" | "verified" | "pending_above_safe_head"
          | "receipt_not_found" | "reverted" | "mismatch" | "chain_read_failed",
        transactionHash: txHash,
        blockNumber: typeof localReceipt?.blockNumber === "string" && /^\d+$/.test(localReceipt.blockNumber) ? localReceipt.blockNumber : null,
        blockHash: typeof localReceipt?.blockHash === "string" && NONZERO_BYTES32_RE.test(localReceipt.blockHash) ? localReceipt.blockHash.toLowerCase() : null,
        transactionIndex: null as number | null,
        transactionIndexPresent: false,
        slotMatchesReceipt: null as boolean | null,
        catalogReceiptPresent: Boolean(catChainReceipt),
        catalogReceiptMatchesPublicationOp,
        catalogPostingMatchesPublicationOp,
        receiptCheck, pinCheck,
        errorCode: null as string | null,
      },
    };
  }

  for (const d1File of dbFiles) {
    await withPrivateSqliteSnapshot(d1File, "database", "stateRoots.database", (db) => {
      const tables = new Set((db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name));
      if (expectedCommunityId !== null && tables.has("community_media")) {
        const row = db.prepare(
          `SELECT count(*) AS pending FROM community_media WHERE lower(community_id)=? AND ${UNFINISHED_PUBLIC_REMOVAL}`,
        ).get(expectedCommunityId) as { pending: number };
        pendingRemovals += Number(row.pending);
        mediaTableRead = true;
      }
      if (!tables.has("publication_jobs")) return;
      for (const r of db.prepare("SELECT phase, count(*) AS c FROM publication_jobs GROUP BY phase").all() as Array<{ phase: string; c: number }>) {
        const key = KNOWN_PHASES.has(r.phase) ? r.phase : "other";
        countsByPhase[key] = (countsByPhase[key] ?? 0) + Number(r.c);
        totalJobs += Number(r.c);
      }
      jobTableRead = true;
      if (expectedCommunityId !== null) collectLowBalanceJobs(db);
      if (expectedCommunityId !== null && tables.has("external_operations")) {
        collectUnlistedPosts(db);
        postsRead = true;
      }
      if (!jobId) return;
      const candidate = buildJobView(db, tables, jobId);
      if (candidate) {
        foundCount++;
        if (foundCount > 1) {
          throw new Web2HostInspectError("identity_mismatch", "database", "publication_jobs.job_id",
            "Duplicate publication job found across multiple database files.");
        }
        foundJob = candidate;
      }
    }, afterSnapshotCopyHook);
  }
  if (jobId && !foundJob) {
    throw new Web2HostInspectError("publication_job_not_found", "publication_job", "jobId",
      "Requested publication job was not found in stateRoots.database.");
  }
  const lowCount = lowBalanceJobIds.size;
  if (lowCount > 0) {
    explanations.push({
      stage: "publisher", field: "publication_jobs.error_code", code: LOW_BALANCE_CODE,
      explanation: `Publisher balance is low for ${lowCount} current publication job${lowCount === 1 ? "" : "s"}.`,
    });
  }
  if (pendingRemovals > 0) {
    explanations.push({
      stage: "public_removals", field: "community_media", code: "public_video_removal_unfinished",
      explanation: `${pendingRemovals} removal${pendingRemovals === 1 ? "" : "s"} of public videos unfinished. Do not change the configuration.`,
    });
  }
  if (unlistedPosts > 0) {
    explanations.push({
      stage: "publication", field: "publication_jobs.phase", code: "posted_song_not_listed",
      explanation: `${unlistedPosts} posted song${unlistedPosts === 1 ? " is" : "s are"} still not shown after 15 minutes. Do not post again.`,
    });
  }
  return {
    publications: { databasePresent: dbFiles.length > 0, totalJobs, countsByPhase },
    // Null means unknown, as below.
    publicRemovals: {
      pending: mediaTableRead ? pendingRemovals : null,
    },
    // Null means unknown, as below.
    unlistedPosts: {
      count: postsRead ? unlistedPosts : null,
      oldestConfirmedAt: oldestUnlistedAt as number | null,
    },
    job: foundJob as ReturnType<typeof buildJobView> | null,
    // Null means unknown: no signed community to match, or no job table to read.
    lowBalanceJobs: {
      count: expectedCommunityId !== null && jobTableRead ? lowCount : null,
      latestUpdatedAt: latestLowBalanceAt as number | null,
    },
  };
}

async function readBoundedResponseText(res: Response): Promise<{ ok: true; text: string } | { ok: false; code: string }> {
  if (!res.body) return { ok: true, text: "" };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RPC_RESPONSE_BYTES) {
        await reader.cancel();
        return { ok: false, code: "chain_rpc_response_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, code: "chain_rpc_transport_error" };
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

async function readOnlyRpcCall(
  rpcUrl: string, method: "eth_chainId" | "eth_getBlockByNumber" | "eth_getTransactionReceipt" | "eth_getBalance",
  params: unknown[], transport: (request: Request) => Promise<Response>,
): Promise<{ ok: true; result: unknown } | { ok: false; code: string }> {
  const req = new Request(rpcUrl, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    redirect: "error", signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  let res: Response;
  try { res = await transport(req); } catch (err) {
    const n = err instanceof Error ? err.name : "";
    return { ok: false, code: n === "TimeoutError" || n === "AbortError" ? "chain_rpc_timeout" : "chain_rpc_transport_error" };
  }
  if (res.status >= 300 && res.status < 400) return { ok: false, code: "chain_rpc_redirect_refused" };
  if (!res.ok) return { ok: false, code: "chain_rpc_http_error" };
  const bounded = await readBoundedResponseText(res);
  if (!bounded.ok) return bounded;
  try {
    const parsed = JSON.parse(bounded.text) as { result?: unknown; error?: unknown };
    if (!parsed || typeof parsed !== "object" || "error" in parsed) return { ok: false, code: "chain_rpc_error_response" };
    return { ok: true, result: parsed.result };
  } catch { return { ok: false, code: "chain_rpc_invalid_json" }; }
}

async function verifyChainRead(
  rpcUrl: string | undefined,
  job: Awaited<ReturnType<typeof inspectPublications>>["job"],
  transport: (request: Request) => Promise<Response>,
  explanations: ExplanationItem[],
) {
  const fail = (errorCode: string, chainId: number | null = null) => {
    explanations.push({
      stage: "chain_read", field: "safeHead", code: errorCode,
      explanation: `Read-only chain verification failed (${errorCode}).`,
    });
    return {
      status: "chain_read_failed" as const, chainId, blockNumber: null as string | null, blockHash: null as string | null, errorCode,
    };
  };
  if (typeof rpcUrl !== "string" || !/^https?:\/\//.test(rpcUrl)) return fail("chain_rpc_unconfigured");
  const cid = await readOnlyRpcCall(rpcUrl, "eth_chainId", [], transport);
  if (!cid.ok) return fail(cid.code);
  const parsedChainId = parseHexBigInt(cid.result);
  if (parsedChainId !== EXPECTED_CHAIN_ID) return fail("chain_id_mismatch", parsedChainId !== null ? Number(parsedChainId) : null);

  const safeRes = await readOnlyRpcCall(rpcUrl, "eth_getBlockByNumber", ["safe", false], transport);
  if (!safeRes.ok) return fail(safeRes.code, Number(EXPECTED_CHAIN_ID));
  const safeObj = safeRes.result && typeof safeRes.result === "object" ? (safeRes.result as Record<string, unknown>) : null;
  const safeNum = parseHexBigInt(safeObj?.number);
  const safeHash = typeof safeObj?.hash === "string" && NONZERO_BYTES32_RE.test(safeObj.hash) ? safeObj.hash.toLowerCase() : null;
  if (safeNum === null || safeHash === null) return fail("safe_head_invalid", Number(EXPECTED_CHAIN_ID));

  if (job && job.receiptSlot.transactionHash) {
    const slot = job.receiptSlot;
    const txHash = slot.transactionHash as Hex;
    const recRes = await readOnlyRpcCall(rpcUrl, "eth_getTransactionReceipt", [txHash], transport);
    if (!recRes.ok) {
      slot.status = "chain_read_failed"; slot.errorCode = recRes.code;
      explanations.push({ stage: "chain_read", field: "receiptSlot", code: recRes.code, explanation: `Transaction receipt RPC read failed (${recRes.code}).` });
    } else if (recRes.result === null) {
      slot.status = "receipt_not_found"; slot.errorCode = "reconcile_receipt_not_found";
      explanations.push({ stage: "publication", field: "receiptSlot.transactionHash", code: "reconcile_receipt_not_found", explanation: "Transaction receipt was not found on chain." });
    } else {
      const rec = recRes.result as Record<string, unknown>;
      const recTxHash = typeof rec.transactionHash === "string" && NONZERO_BYTES32_RE.test(rec.transactionHash) ? rec.transactionHash.toLowerCase() : null;
      const recBlockNum = parseHexBigInt(rec.blockNumber);
      const recBlockHash = typeof rec.blockHash === "string" && NONZERO_BYTES32_RE.test(rec.blockHash) ? rec.blockHash.toLowerCase() : null;
      const recIdx = parseHexIndex(rec.transactionIndex);
      if (
        recTxHash !== txHash.toLowerCase() || recBlockNum === null || recBlockHash === null || recIdx === null ||
        (slot.blockNumber !== null && slot.blockNumber !== recBlockNum.toString()) ||
        (slot.blockHash !== null && slot.blockHash !== recBlockHash) ||
        (rec.status !== "0x1" && rec.status !== "0x0")
      ) {
        slot.status = "mismatch"; slot.errorCode = "canonical_transaction_receipt_mismatch";
        explanations.push({ stage: "publication", field: "receiptSlot", code: "canonical_transaction_receipt_mismatch", explanation: "RPC receipt fields disagree with local transaction or persisted receipt." });
      } else if (rec.status === "0x0") {
        slot.status = "reverted"; slot.errorCode = "publication_reverted";
        explanations.push({ stage: "publication", field: "receiptSlot.status", code: "publication_reverted", explanation: "On-chain transaction receipt reported reverted status." });
      } else if (recBlockNum === safeNum && recBlockHash !== safeHash) {
        slot.status = "mismatch"; slot.errorCode = "canonical_transaction_block_mismatch";
        explanations.push({ stage: "publication", field: "receiptSlot.blockHash", code: "canonical_transaction_block_mismatch", explanation: "Receipt block hash disagrees with same-height safe head block hash." });
      } else if (recBlockNum > safeNum) {
        slot.status = "pending_above_safe_head"; slot.blockNumber = recBlockNum.toString();
        slot.blockHash = recBlockHash; slot.transactionIndex = recIdx; slot.transactionIndexPresent = true;
        explanations.push({ stage: "publication", field: "receiptSlot.blockNumber", code: "receipt_above_safe_head", explanation: "Transaction receipt block is above the current safe head." });
      } else {
        const minimalClient = {
          async getBlock({ blockNumber }: { blockNumber: bigint }) {
            const r = await readOnlyRpcCall(rpcUrl, "eth_getBlockByNumber", ["0x" + blockNumber.toString(16), true], transport);
            if (!r.ok) throw new Error(r.code);
            const b = r.result && typeof r.result === "object" ? (r.result as Record<string, unknown>) : null;
            const txs = Array.isArray(b?.transactions)
              ? b!.transactions.map((t) =>
                  t && typeof t === "object"
                    ? {
                        ...(t as Record<string, unknown>),
                        transactionIndex: parseHexIndex((t as { transactionIndex?: unknown }).transactionIndex),
                        blockNumber: parseHexBigInt((t as { blockNumber?: unknown }).blockNumber),
                      }
                    : t,
                )
              : null;
            return { number: parseHexBigInt(b?.number), hash: b?.hash, transactions: txs };
          },
        } as unknown as PublicClient;
        try {
          await canonicalReceiptTransaction(minimalClient, {
            hash: txHash,
            receipt: { transactionHash: txHash, blockNumber: recBlockNum, blockHash: recBlockHash as Hex, transactionIndex: recIdx },
            head: safeNum,
          });
          slot.status = "verified"; slot.blockNumber = recBlockNum.toString(); slot.blockHash = recBlockHash;
          slot.transactionIndex = recIdx; slot.transactionIndexPresent = true; slot.slotMatchesReceipt = true; slot.errorCode = null;
        } catch (err) {
          if (err instanceof CanonicalTransactionError) {
            slot.status = "mismatch"; slot.errorCode = err.code; slot.slotMatchesReceipt = false;
            explanations.push({
              stage: "publication", field: "receiptSlot.transactionIndex", code: err.code,
              explanation: `Canonical receipt slot verification failed (${err.code}).`,
            });
          } else {
            slot.status = "chain_read_failed";
            slot.errorCode = err instanceof Error && SAFE_CODE_RE.test(err.message) ? err.message : "chain_rpc_transport_error";
          }
        }
      }
    }
  }
  return { status: "verified" as const, chainId: Number(EXPECTED_CHAIN_ID), blockNumber: safeNum.toString(), blockHash: safeHash, errorCode: null as string | null };
}

/** Runs only after verifyChainRead confirmed the chain ID and safe block. */
async function readPublisherBalance(
  rpcUrl: string | undefined, address: string | null,
  safeHead: { status: string; blockNumber: string | null },
  transport: (request: Request) => Promise<Response>,
) {
  const view = (status: "not_checked" | "available" | "empty" | "unavailable", blockNumber: string | null = null, wei: string | null = null) =>
    ({ status, blockNumber, wei });
  if (address === null || safeHead.status === "offline_not_checked") return view("not_checked");
  if (rpcUrl === undefined || safeHead.status !== "verified" || safeHead.blockNumber === null) return view("unavailable");
  const res = await readOnlyRpcCall(
    rpcUrl, "eth_getBalance", [address, "0x" + BigInt(safeHead.blockNumber).toString(16)], transport,
  );
  if (!res.ok || typeof res.result !== "string" || !RPC_UINT256_RE.test(res.result)) return view("unavailable");
  const wei = BigInt(res.result);
  return view(wei === 0n ? "empty" : "available", safeHead.blockNumber, wei.toString());
}

export async function inspectWeb2Host(options: InspectWeb2HostOptions) {
  const nowMs = (options.now ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);
  const { configurationFile, jobId } = options;
  const chainReadEnabled = options.chainRead === true;
  const explanations: ExplanationItem[] = [];

  if (typeof configurationFile !== "string" || !isAbsolute(configurationFile) || normalize(configurationFile) !== configurationFile || configurationFile === "/") {
    throw new Web2HostInspectError("invalid_configuration_path", "cli", "configurationFile",
      "Supply an absolute canonical path to web2-local-installation.json.");
  }
  if (jobId !== undefined && !SAFE_ID_RE.test(jobId)) {
    throw new Web2HostInspectError("invalid_job_id", "cli", "jobId", "Job identifier contains disallowed characters or length.");
  }

  const { config, release, runtime, backend, policy } = await loadBootstrapChain(configurationFile);
  const publisherAddress = signedPublisherAddress(policy);
  const { originalPlan, admissionBody, pubActBody, ppActBody } = await loadSignedHostRecords(
    config.trust, runtime.installationId, policy, nowMs, explanations,
  );
  const { nameRecords, ...leases } = await inspectLeasesAndProcesses(backend.controlDirectory!, runtime.installationId, policy, explanations);
  const names = inspectOptionalNames(policy, backend.ensMirrorAdmissionFile, nameRecords, explanations);
  // The service looks at the same two files before it starts a stopped application.
  let activationUnfinished = false;
  for (const name of ["web2-publishing-activation-restart.json", "web2-private-practice-activation-restart.json"])
    if (await readOptionalPrivateJson(join(policy.bindingDirectory, name), "application", name)) activationUnfinished = true;
  const application = inspectAppRestarts(nameRecords, activationUnfinished, explanations);
  const hostJournals = await inspectHostJournals(policy, runtime.wizardDirectory, explanations);
  const { pinJournal, pinWindows, fundedPinStates } = await inspectPinJournal(
    runtime.wizardDirectory, runtime.installationId, nowSec, explanations, options.afterSnapshotCopyHook,
  );
  const queue = await inspectQueueState(policy.graph.stateRoots.jobs, options.afterSnapshotCopyHook);
  const enrollment = originalPlan?.enrollment as Record<string, unknown> | undefined;
  const draftCfg = (originalPlan?.draft as Record<string, unknown> | undefined)?.configuration as Record<string, unknown> | undefined;
  const planCommunityId =
    typeof draftCfg?.communityId === "string" && NONZERO_BYTES32_RE.test(draftCfg.communityId)
      ? draftCfg.communityId.toLowerCase() : null;
  const admissionCommunityId =
    typeof admissionBody?.communityId === "string" && NONZERO_BYTES32_RE.test(admissionBody.communityId)
      ? admissionBody.communityId.toLowerCase() : null;
  if (planCommunityId !== null && admissionCommunityId !== null && planCommunityId !== admissionCommunityId) {
    throw new Web2HostInspectError(
      "identity_mismatch", "installation", "communityId",
      "Signed install plan and host admission disagree on communityId.",
    );
  }
  const communityId = planCommunityId ?? admissionCommunityId;
  if (chainReadEnabled && jobId !== undefined && communityId === null) {
    throw new Web2HostInspectError(
      "identity_mismatch", "chain_read", "communityId",
      "Signed host communityId is required for job chain verification.",
    );
  }

  const { publications, publicRemovals, unlistedPosts, job, lowBalanceJobs } = await inspectPublications(
    policy.graph.stateRoots.database, jobId, communityId, nowMs, fundedPinStates, explanations, options.afterSnapshotCopyHook,
  );

  const chainTransport = options.chainTransport ?? ((r: Request) => fetch(r));
  const safeHead = chainReadEnabled
    ? await verifyChainRead(backend.rpcTransportUrl, job, chainTransport, explanations)
    : { status: "offline_not_checked" as const, chainId: null as number | null, blockNumber: null as string | null, blockHash: null as string | null, errorCode: null as string | null };
  const publisherBalance = await readPublisherBalance(backend.rpcTransportUrl, publisherAddress, safeHead, chainTransport);

  const planRevision = typeof enrollment?.configurationRevision === "number" ? enrollment.configurationRevision
    : typeof draftCfg?.configurationRevision === "number" ? draftCfg.configurationRevision : null;
  const ppRevision = typeof ppActBody?.configurationRevision === "number" ? ppActBody.configurationRevision : null;
  const grant = ((pubActBody?.attachment as Record<string, unknown> | undefined)?.selection as Record<string, unknown> | undefined)?.grant as { validFrom?: number; expiresAt?: number } | undefined;
  const actValidFrom = typeof grant?.validFrom === "number" ? grant.validFrom : null;
  const actExpiresAt = typeof grant?.expiresAt === "number" ? grant.expiresAt : null;
  const actStatus = actValidFrom !== null && actExpiresAt !== null ? windowStatus(nowSec, actValidFrom, actExpiresAt) : ("absent" as const);
  if (actStatus === "expired" || actStatus === "not_yet_valid") {
    explanations.push({
      stage: "owner_window", field: "web2-publishing-activation.json.grant.expiresAt",
      code: actStatus === "expired" ? "owner_window_expired" : "owner_window_not_yet_valid",
      explanation: `Publishing activation grant window is ${actStatus}.`,
    });
  }

  let continuity: Web2HostContinuitySnapshot | undefined;
  let continuityDiff: Web2HostContinuityDiff | undefined;
  if (options.continuity?.enabled) {
    continuity = await captureWeb2HostContinuity(
      {
        capturedAt: nowMs,
        identity: {
          installationId: runtime.installationId,
          communityId,
          canonicalOrigin: policy.origin,
          generation: policy.generation,
          durableScope: policy.graph.durableScope,
          activeConfigurationRevision: ppRevision ?? planRevision,
        },
        wizard: {
          originalPresent: hostJournals.wizardOriginal.present,
          initializedMarkerPresent: hostJournals.wizardOriginal.initializedMarkerPresent,
          initializedMarkerValid: hostJournals.wizardOriginal.markerValid,
          phase: hostJournals.wizardOriginal.phase,
          registrationState: hostJournals.wizardOriginal.registrationState,
        },
      },
      options.continuity,
    );
    if (options.continuity.baseline) {
      continuityDiff = compareContinuityBaseline(options.continuity.baseline, continuity);
    }
  }

  return {
    schema: "pirate.web2-host-inspect/1" as const,
    inspectedAt: nowMs,
    readOnly: true as const,
    chainReadEnabled,
    installation: {
      installationId: runtime.installationId,
      generation: policy.generation,
      origin: policy.origin,
      communityId,
      durableScope: policy.graph.durableScope,
      releaseSourceHead: release.sourceHead,
      releaseArtifactDigest: release.artifactDigest,
      configurationRevision: {
        planRevision,
        activeRevision: ppRevision ?? planRevision,
        source: ppRevision !== null ? "web2-private-practice-activation.json" : planRevision !== null ? "web2-original.json" : "absent",
      },
      installEnrollmentSafeBlock:
        typeof enrollment?.safeBlock === "string" && /^\d+$/.test(enrollment.safeBlock) &&
        typeof enrollment?.safeBlockHash === "string" && NONZERO_BYTES32_RE.test(enrollment.safeBlockHash)
          ? { blockNumber: enrollment.safeBlock, blockHash: enrollment.safeBlockHash.toLowerCase() }
          : null,
      // A first plan can be signed on inclusion. That block was not safe then.
      installEnrollmentIncludedBlock:
        typeof enrollment?.includedBlock === "string" && /^\d+$/.test(enrollment.includedBlock) &&
        typeof enrollment?.includedBlockHash === "string" && NONZERO_BYTES32_RE.test(enrollment.includedBlockHash)
          ? { blockNumber: enrollment.includedBlock, blockHash: enrollment.includedBlockHash.toLowerCase() }
          : null,
    },
    safeHead,
    policy: {
      issuedAt: policy.issuedAt, expiresAt: policy.expiresAt,
      activeAtInspection: nowMs >= policy.issuedAt && nowMs < policy.expiresAt,
      hasRetiredPredecessor: policy.retiredBindingPolicyFile !== undefined || policy.retiredBindingPolicyDigest !== undefined,
      features: {
        privatePractice: isFeatureEnabled(policy.privatePractice),
        privatePracticeTemplate: isFeatureEnabled(policy.privatePracticeTemplate),
        telegram: isFeatureEnabled(policy.telegram),
        live: isFeatureEnabled(policy.live),
        pirateNames: isFeatureEnabled(policy.pirateNames),
      },
      admission: {
        present: Boolean(admissionBody),
        generation: typeof admissionBody?.generation === "number" ? admissionBody.generation : null,
        issuedAt: typeof admissionBody?.issuedAt === "number" ? admissionBody.issuedAt : null,
        expiresAt: typeof admissionBody?.expiresAt === "number" ? admissionBody.expiresAt : null,
        activeAtInspection: typeof admissionBody?.issuedAt === "number" && typeof admissionBody?.expiresAt === "number"
          ? nowMs >= admissionBody.issuedAt && nowMs < admissionBody.expiresAt : null,
      },
    },
    leases,
    names,
    application,
    journals: { ...hostJournals, pinJournal },
    ownerWindow: {
      activationGrant: {
        present: actValidFrom !== null && actExpiresAt !== null,
        validFrom: actValidFrom, expiresAt: actExpiresAt, status: actStatus,
        managedProfileGeneration: typeof pubActBody?.managedProfileGeneration === "number" ? pubActBody.managedProfileGeneration : null,
      },
      pinJournalWindows: pinWindows,
      danceOwnerContextExpiresAtSeconds: typeof ppActBody?.danceOwnerContextExpiresAtSeconds === "number" ? ppActBody.danceOwnerContextExpiresAtSeconds : null,
    },
    queue,
    publisher: { address: publisherAddress, balance: publisherBalance, lowBalanceJobs },
    publications,
    publicRemovals,
    unlistedPosts,
    job,
    ...(continuity !== undefined ? { continuity } : {}),
    ...(continuityDiff !== undefined ? { continuityDiff } : {}),
    explanations,
  };
}

export type Web2HostInspectionReport = Awaited<ReturnType<typeof inspectWeb2Host>>;
