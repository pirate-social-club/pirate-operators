/** Fresh-host provisioning library for Linux Web2 installations.
 * Composes backend-production-web2.ts, web2-production-bootstrap.ts,
 * bootstrap-local-target.ts, and managed-key-channel.ts with zero import side
 * effects. Never manufactures signatures or overwrites failed attempts. */
import assert from "node:assert/strict";
import { verifyBeeShipment } from "./web2-bee-shipment.ts";
import { packSignedBee, validateBeeSelection } from "./web2-bee-pack.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, normalize, resolve as resolvePath } from "node:path";
import { canonical } from "../../packages/community/common.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import { address } from "../../packages/community/manifest-core.ts";
import { directoryInstanceId, sharedBytes32 } from "../../packages/community/shared-identity.ts";
import {
  TEN_YEAR_OWNER_WINDOW_SECONDS,
  type ReviewedPublishingWindow,
} from "./web2-grant-contract.ts";
import {
  verifyFirstGrantBootstrapEvidence,
  type FirstGrantBootstrapEvidence,
} from "./web2-grant-transport.ts";
import {
  installationReference,
  privateDirectory,
  privateFile,
  processIdentity,
  safeId,
  syncDirectory,
  type OperationLease,
} from "./backend-state.ts";
import type { PairedOperatorInputs } from "./bootstrap-local-target.ts";
import { linuxCreateRuntimeProfileFrom } from "./create-runtime-profile.ts";
import {
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  installedExecutionPaths,
  verifyWeb2BootstrapRelease,
  type InstalledArtifactVerificationScope,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import { requireBootParentPath } from "./local-installation.ts";
import { createManagedKeyClient, startManagedKeyAgent } from "./managed-key-channel.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { hasManualEntrance, reportRedirectDisabled, verifySharedBinding } from "./shared-ingress.ts";
import { assertDockerSocketGid, readDockerSocketGid } from "./web2-docker-socket.ts";
import { readSignedWeb2EnsMirrorAdmission } from "./web2-ens-mirror.ts";
import { validateProductionWeb2BootstrapConfiguration } from "./web2-production-bootstrap.ts";
import { requireQuicknetPublisher, verifyPaidLiveRelease, type Web2RuntimeBindingPolicy } from "./web2-runtime-binding.ts";
import { resolveWeb2ServiceBootCommand } from "./web2-service-boot.ts";
import { validateWeb2TelegramPolicy } from "./web2-telegram-release.ts";

export type Web2ProvisionAction = "prepare" | "provision" | "status" | "verify-shutdown";
export type Web2ProvisionSignatureKind = "bootstrap" | "binding-policy";

/** Default owner validity window for host runtime binding policy and host
 * admission: 10 years in seconds, converted explicitly to milliseconds where
 * policy and admission timestamps use Unix epoch milliseconds. */
export { TEN_YEAR_OWNER_WINDOW_SECONDS };
export const TEN_YEAR_OWNER_WINDOW_MS = TEN_YEAR_OWNER_WINDOW_SECONDS * 1_000;
const MIN_EPOCH_MS = 1_000_000_000_000;
const HEX64 = /^[a-f0-9]{64}$/;
const KINDS: readonly Web2ProvisionSignatureKind[] = ["bootstrap", "binding-policy"];
const UNSAFE_ARGV_CHARS = /[\s"'`$%;&|<>\\*?[\]{}()\x00-\x1f\x7f]/;

const UNIT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,120}\.service$/;
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{2,96}$/;

function assertUnitName(name: string): string {
  assert(
    typeof name === "string" && UNIT_NAME_RE.test(name) && !name.includes(".."),
    "web2_provision_systemd_unit_name_invalid",
  );
  return name;
}

const REQUIRED_STATE_ROOTS = ["configuration", "database", "objects", "jobs", "scheduler", "readiness"] as const;

export interface Web2SystemdUnitConfig {
  unitName: string;
  /** Must be "/etc/systemd/system" (live) or an explicit offline staging root
   * ending with "/etc/systemd/system" (staged). Provisioning never writes here. */
  systemDirectory: string;
  serviceUser: string;
  keyAgentUnit?: string;
  /** When true, provision fails closed unless the admin has already installed
   * and enabled the unit under systemDirectory/multi-user.target.wants. */
  requireEnabled?: boolean;
}

export interface SystemdUnitEnablementProof {
  enabled: true;
  enablementScope: "live" | "staged";
  systemdExecuted: false;
  unitName: string;
  emittedUnitPath: string;
  unitPath: string;
  symlinkPath: string;
  symlinkTarget: string;
  execStart: string;
  unitSha256: string;
  wantedBy: "multi-user.target";
  keyAgentUnit: string;
  userLingerUsed: false;
  standardOutputSuppressed: true;
  emittedStatus?: "created" | "reused";
}

export interface SystemdUnitPendingStatus {
  enabled: false;
  enablementScope: "live" | "staged";
  systemdExecuted: false;
  unitName: string;
  emittedUnitPath: string;
  unitPath: string;
  symlinkPath: string;
  execStart: string;
  unitSha256: string;
  wantedBy: "multi-user.target";
  keyAgentUnit: string;
  userLingerUsed: false;
  standardOutputSuppressed: true;
  emittedStatus?: "created" | "reused";
}

export interface Web2HostProvisionConfig {
  schema: "pirate.linux-web2-host-provision/1";
  installationId: string;
  issuerDigest: string;
  priorCommitment?: string;
  trust: TrustAnchor;
  managedInputsTrust: TrustAnchor;
  roles: {
    requiredRoles: string[];
    media: { keyRef: string; keyGeneration: number };
    speech: { keyRef: string; keyGeneration: number };
    publisherCustody: { keyReference: string; generation: number; publisher: string };
  };
  directories: {
    serviceDirectory: string;
    controlDirectory: string;
    wizardDirectory: string;
    pairingNonceDirectory: string;
    bindingDirectory: string;
    nativeRuntimeDirectory: string;
    web2SigningDirectory: string;
    provisionStateDirectory: string;
  };
  keyAuthenticationFile: string;
  keyAgentSocket: string;
  managedInputsFile: string;
  rpcTransportUrl: string;
  signingOrigin: string;
  dns: { serverIpv4: string };
  tls: {
    upstreamCaFile: string;
    upstreamCaSha256: string;
    canonicalIngressCaFile: string;
    canonicalIngressCaSha256: string;
    canonicalIngressPort: number;
    ingressExecutable: string;
    ingressExecutableSha256: string;
    serverCertFile?: string;
    serverKeyFile?: string;
  };
  runtime: { frontPort: number; innerPort: number };
  ensMirrorAdmissionFile?: string;
  publisherMinimumWei?: string;
  firstGrant?: {
    stateDirectory: string;
    evidenceFile: string;
    serviceOrigin: string;
    managedOrigin: string;
    credentialSha256: `0x${string}`;
    publishingWindow: ReviewedPublishingWindow;
  };
  wizard: { controller?: string; notice: string; deployment: unknown; configuration: unknown; policy: unknown };
  bootstrapBody: Web2BootstrapRelease;
  bindingPolicyBody: Omit<Web2RuntimeBindingPolicy, "issuedAt" | "expiresAt"> & {
    issuedAt?: number;
    expiresAt?: number;
  };
  systemd?: Web2SystemdUnitConfig;
  temporaryAgent?: { socket: string; pid?: number; startTicks?: string };
}

export interface SigningEventRecord {
  schema: "pirate.web2-provision-signing-event/1";
  attemptId: string;
  kind: Web2ProvisionSignatureKind;
  phase: "start" | "end";
  at: number;
  issuerDigest: string;
  commitmentDigest: string;
  candidateDigest: string;
  outcome?: "signed" | "failed" | "aborted";
  signedRecordDigest?: string;
  errorCode?: string;
}

export interface VerifiedSigningPair {
  attemptId: string;
  kind: Web2ProvisionSignatureKind;
  startedAt: number;
  endedAt: number;
  outcome: "signed" | "failed" | "aborted";
  candidateDigest: string;
  signedRecordDigest?: string;
  errorCode?: string;
}

export interface TemporaryAgentShutdownConfirmation {
  confirmed: true;
  socket: string;
  pid?: number;
  checkedAt: number;
}

export interface Web2HostProvisionOptions {
  attemptId?: string;
  bootstrapSignatureFile?: string;
  bindingPolicySignatureFile?: string;
  temporaryAgent?: { socket?: string; pid?: number; startTicks?: string };
  collectSignature?: (request: {
    attemptId: string;
    kind: Web2ProvisionSignatureKind;
    issuerDigest: string;
    commitmentDigest: string;
    candidateDigest: string;
    body: unknown;
  }) => Promise<SignedRecord<unknown> | null | undefined>;
  now?: () => number;
  verificationScope?: InstalledArtifactVerificationScope;
}

interface CommitmentRecord {
  schema: "pirate.web2-host-provision-commitment-record/1";
  installationId: string;
  issuerDigest: string;
  commitmentDigest: string;
  policyIssuedAt: number;
  policyExpiresAt: number;
  recordedAt: number;
  /** Group in the committed unit. Absent on hosts provisioned before the unit
   * had one, which keep their original unit bytes. */
  dockerSocketGid?: number;
  /** The committed unit recreates this directory and starts after Docker.
   * Absent on hosts provisioned earlier, which keep their original unit. */
  unitRuntimeDirectory?: string;
}

function absPath(value: unknown, code = "web2_provision_path_invalid"): string {
  assert(
    typeof value === "string" &&
      value.length > 1 &&
      value.length <= 4096 &&
      !/[\x00-\x1f\x7f]/.test(value) &&
      isAbsolute(value) &&
      normalize(value) === value,
    code,
  );
  return value;
}

function pathsOverlap(a: string, b: string): boolean {
  return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
}

async function sha256File(path: string): Promise<string> {
  const canonicalPath = absPath(path);
  const info = await lstat(canonicalPath);
  assert(info.isFile() && !info.isSymbolicLink(), "web2_provision_tls_file_invalid");
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(canonicalPath)) digest.update(chunk as Uint8Array);
  return digest.digest("hex");
}

async function writeExclusiveJSON(path: string, value: unknown): Promise<void> {
  const bytes = Buffer.from(canonical(value) + "\n");
  const fh = await open(
    path,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(bytes);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await syncDirectory(dirname(path));
}

async function ensurePrivateDir(path: string, create: boolean): Promise<"existing" | "created" | "missing"> {
  const dir = absPath(path);
  try {
    await privateDirectory(dir);
    return "existing";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (!create) return "missing";
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await privateDirectory(dir);
    return "created";
  }
}

async function writeOrReusePrivateJSON(path: string, value: unknown): Promise<"created" | "reused"> {
  const bytes = Buffer.from(canonical(value) + "\n");
  try {
    const existing = await privateFile(path, 16 * 1024 ** 2);
    try {
      const current = await existing.readFile();
      assert(current.equals(bytes), "web2_provision_existing_material_mismatch");
      return "reused";
    } finally {
      await existing.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writeExclusiveJSON(path, value);
    return "created";
  }
}

async function readOptionalPrivateJSON<T>(path: string): Promise<T | null> {
  try {
    return await readPrivateJSON<T>(path, 16 * 1024 ** 2);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** A lost commitment.json is rebuilt from surviving files. The unit that was
 * already emitted then says which group and runtime directory it was
 * committed with, if any. */
async function readEmittedUnitSelection(
  path: string,
): Promise<(Pick<CommitmentRecord, "dockerSocketGid" | "unitRuntimeDirectory"> & { unitSha256: string }) | null> {
  let unit: string;
  try {
    const file = await privateFile(path, 65536);
    try {
      unit = await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const group = /^SupplementaryGroups=(.*)$/m.exec(unit);
  const runtime = /^RuntimeDirectory=(.*)$/m.exec(unit);
  return {
    unitSha256: createHash("sha256").update(unit).digest("hex"),
    ...(group ? { dockerSocketGid: assertDockerSocketGid(Number(group[1])) } : {}),
    ...(runtime ? { unitRuntimeDirectory: "/run/" + runtime[1] } : {}),
  };
}

function screenProvisionConfig(cfg: Web2HostProvisionConfig): void {
  const screened = JSON.stringify(cfg, function (this: unknown, key, value: unknown) {
    if (
      this === cfg.bootstrapBody &&
      (key === "files" || key === "sourceHashes") &&
      value !== null &&
      typeof value === "object"
    )
      return Object.values(value);
    return value;
  });
  assert(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey|\bsessionCookie\b|sessionSecret|sessionToken|pirate_session/i.test(
      screened,
    ),
    "web2_provision_secret_material_refused",
  );
}

/** Return an epoch-millisecond validity window defaulting to
 * TEN_YEAR_OWNER_WINDOW_SECONDS (10 * 365 * 86_400 s). Refuses second-scaled
 * timestamps so host runtime binding policy and host admission never mix units. */
export function defaultOwnerWindowMs(
  issuedAtMs: number,
  expiresAtMs?: number,
): { issuedAt: number; expiresAt: number } {
  assert(
    Number.isSafeInteger(issuedAtMs) && issuedAtMs >= MIN_EPOCH_MS,
    "web2_provision_owner_window_units_invalid",
  );
  const resolvedExpiresAt =
    expiresAtMs === undefined ? issuedAtMs + TEN_YEAR_OWNER_WINDOW_MS : expiresAtMs;
  assert(
    Number.isSafeInteger(resolvedExpiresAt) &&
      resolvedExpiresAt >= MIN_EPOCH_MS &&
      resolvedExpiresAt > issuedAtMs,
    "web2_provision_owner_window_units_invalid",
  );
  return { issuedAt: issuedAtMs, expiresAt: resolvedExpiresAt };
}

/** Apply the default 10-year owner window (in epoch milliseconds) to a host
 * admission candidate when expiresAt is omitted. */
export function defaultHostAdmissionWindow<T extends { issuedAt?: number; expiresAt?: number }>(
  admission: T,
  nowMs: number = Date.now(),
): T & { issuedAt: number; expiresAt: number } {
  const window = defaultOwnerWindowMs(admission.issuedAt ?? nowMs, admission.expiresAt);
  return { ...admission, ...window };
}

function assertSystemdSystemDirectory(dir: string): { path: string; scope: "live" | "staged" } {
  const clean = absPath(dir, "web2_provision_systemd_path_invalid");
  assert(
    !/(?:^|\/)(?:\.config\/systemd|systemd\/user|linger)(?:\/|$)/.test(clean),
    "web2_provision_systemd_user_linger_refused",
  );
  if (clean === "/etc/systemd/system") return { path: clean, scope: "live" };
  assert(clean.endsWith("/etc/systemd/system"), "web2_provision_systemd_root_invalid");
  return { path: clean, scope: "staged" };
}

function assertNonRootServiceUser(serviceUser: string): void {
  assert(/^[a-z_][a-z0-9_-]{0,31}$/.test(serviceUser), "web2_provision_systemd_user_invalid");
  assert(serviceUser !== "root", "web2_provision_systemd_root_user_refused");
  const uid = process.getuid?.();
  assert(uid !== undefined && uid !== 0, "web2_provision_systemd_root_user_refused");
  assert.equal(serviceUser, userInfo().username, "web2_provision_systemd_user_uid_mismatch");
}

export function resolveSystemdBootExecStart(
  bootstrapBody: Web2BootstrapRelease,
  localInstallationPath: string,
): { node: string; loader: string; bootEntry: string; configPath: string; execStart: string } {
  const execution = installedExecutionPaths(bootstrapBody);
  assert(
    Object.hasOwn(bootstrapBody.files, "source/deploy/linux/web2-service-boot.ts"),
    "web2_provision_boot_selector_missing",
  );
  const bootEntry = join(bootstrapBody.sourceRoot, "deploy/linux/web2-service-boot.ts");
  const configPath = absPath(localInstallationPath, "web2_provision_systemd_path_invalid");
  for (const token of [execution.node, execution.loader, bootEntry, configPath]) {
    assert(!UNSAFE_ARGV_CHARS.test(token), "web2_provision_systemd_argv_unsafe");
  }
  return {
    node: execution.node,
    loader: execution.loader,
    bootEntry,
    configPath,
    execStart: `${execution.node} --import ${execution.loader} ${bootEntry} ${configPath}`,
  };
}

/** Name of the native runtime directory relative to /run, as RuntimeDirectory=
 * takes it. The allowed characters exclude systemd's separators, specifiers,
 * escapes and quotes. systemd itself refuses "private". */
export function systemdRuntimeDirectoryName(directory: string): string {
  const code = "web2_provision_systemd_runtime_directory_invalid";
  const clean = absPath(directory, code);
  assert(clean.startsWith("/run/"), code);
  const name = clean.slice("/run/".length);
  const parts = name.split("/");
  assert(parts.every((part) => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part)) &&
    parts[0] !== "private" && parts[0] !== "user", code);
  return name;
}

export function renderSystemdSystemUnit(input: {
  installationId: string;
  unitName: string;
  serviceUser: string;
  keyAgentUnit?: string;
  execStart: string;
  /** Numeric group that owns the configured Docker socket. Processes the
   * service starts on the host, such as the public ingress, inherit it. */
  dockerSocketGid?: number;
  /** Native runtime directory under /run that systemd recreates on each start.
   * Absent renders the unit that earlier releases committed. */
  runtimeDirectory?: string;
  /** Only to reproduce a unit committed before the file limit was added. */
  previousUnit?: boolean;
}): string {
  assertUnitName(input.unitName);
  assertNonRootServiceUser(input.serviceUser);
  const keyAgentUnit = assertUnitName(input.keyAgentUnit ?? "pirate-managed-key-agent.service");
  assert(installationReference(input.installationId), "web2_provision_installation_id_invalid");
  const runtimeName =
    input.runtimeDirectory === undefined ? undefined : systemdRuntimeDirectoryName(input.runtimeDirectory);
  // Ordering uses Wants=, never Requires= or BindsTo=. A Docker or key agent
  // restart must not stop this service, because a killed stop keeps its lease.
  const dependencies = [
    "network-online.target",
    ...(runtimeName === undefined ? [] : ["docker.socket", "docker.service"]),
    keyAgentUnit,
  ].join(" ");
  // web2-service.ts writes a fresh pairing code to stdout; suppress stdout so
  // journald never captures pairing secrets (operator pairs in foreground).
  return [
    "[Unit]",
    `Description=Pirate Web2 Host Service (${input.installationId})`,
    `After=${dependencies}`,
    `Wants=${dependencies}`,
    "",
    "[Service]",
    "Type=simple",
    ...(input.previousUnit ? [] : ["LimitNOFILE=65536"]),
    `User=${input.serviceUser}`,
    ...(input.dockerSocketGid === undefined
      ? []
      : [`SupplementaryGroups=${assertDockerSocketGid(input.dockerSocketGid)}`]),
    // Application containers outlive a service stop and keep this directory
    // mounted, so only a reboot may remove it.
    ...(runtimeName === undefined
      ? []
      : [`RuntimeDirectory=${runtimeName}`, "RuntimeDirectoryMode=0700", "RuntimeDirectoryPreserve=yes"]),
    `ExecStart=${input.execStart}`,
    "StandardOutput=null",
    "StandardError=journal",
    "Restart=on-failure",
    "RestartSec=5",
    "Environment=PATH=/usr/bin:/bin",
    "UMask=0077",
    "",
    "[Install]",
    "WantedBy=multi-user.target",
    "",
  ].join("\n");
}

export function validateSystemdSystemUnit(
  unitContent: string,
  expected: {
    installationId: string;
    unitName: string;
    execStart: string;
    serviceUser: string;
    keyAgentUnit?: string;
    dockerSocketGid?: number;
    runtimeDirectory?: string;
    previousUnit?: boolean;
  },
): string {
  assert(
    !/enable-linger|loginctl|systemd\/user|--user|NODE_PATH|NODE_OPTIONS/i.test(unitContent),
    "web2_provision_systemd_user_linger_refused",
  );
  const exactExpected = renderSystemdSystemUnit(expected);
  assert.equal(unitContent, exactExpected, "web2_provision_systemd_unit_content_mismatch");
  return createHash("sha256").update(unitContent, "utf8").digest("hex");
}

export async function verifySystemdSystemUnitEnabled(
  config: Web2SystemdUnitConfig,
  expected: {
    installationId: string;
    execStart: string;
    emittedUnitPath: string;
    dockerSocketGid?: number;
    runtimeDirectory?: string;
    previousUnit?: boolean;
  },
): Promise<SystemdUnitEnablementProof> {
  const { path: systemDir, scope } = assertSystemdSystemDirectory(config.systemDirectory);
  const wantsDir = join(systemDir, "multi-user.target.wants");
  assertUnitName(config.unitName);
  const keyAgentUnit = assertUnitName(config.keyAgentUnit ?? "pirate-managed-key-agent.service");
  const unitPath = join(systemDir, config.unitName);
  const symlinkPath = join(wantsDir, config.unitName);
  const sysStat = await lstat(systemDir);
  assert(sysStat.isDirectory() && !sysStat.isSymbolicLink() && !(sysStat.mode & 0o022), "web2_provision_systemd_dir_writable");
  const wantsStat = await lstat(wantsDir);
  assert(wantsStat.isDirectory() && !wantsStat.isSymbolicLink() && !(wantsStat.mode & 0o022), "web2_provision_systemd_dir_writable");
  const unitStat = await lstat(unitPath);
  assert(unitStat.isFile() && !unitStat.isSymbolicLink() && !(unitStat.mode & 0o022), "web2_provision_systemd_unit_invalid");
  const canonicalUnit = await realpath(unitPath);
  assert.equal(canonicalUnit, unitPath, "web2_provision_systemd_unit_invalid");
  const content = await readFile(unitPath, "utf8");
  const unitSha256 = validateSystemdSystemUnit(content, {
    installationId: expected.installationId,
    unitName: config.unitName,
    execStart: expected.execStart,
    serviceUser: config.serviceUser,
    keyAgentUnit,
    dockerSocketGid: expected.dockerSocketGid,
    runtimeDirectory: expected.runtimeDirectory,
    previousUnit: expected.previousUnit,
  });
  const linkStat = await lstat(symlinkPath);
  assert(linkStat.isSymbolicLink(), "web2_provision_systemd_enablement_symlink_required");
  const symlinkTarget = await readlink(symlinkPath);
  const resolvedTarget = resolvePath(dirname(symlinkPath), symlinkTarget);
  const canonicalLink = await realpath(symlinkPath);
  assert(
    resolvedTarget === unitPath && canonicalLink === canonicalUnit,
    "web2_provision_systemd_enablement_target_mismatch",
  );
  return {
    enabled: true,
    enablementScope: scope,
    systemdExecuted: false,
    unitName: config.unitName,
    emittedUnitPath: expected.emittedUnitPath,
    unitPath,
    symlinkPath,
    symlinkTarget,
    execStart: expected.execStart,
    unitSha256,
    wantedBy: "multi-user.target",
    keyAgentUnit,
    userLingerUsed: false,
    standardOutputSuppressed: true,
  };
}

/** Unprivileged step: emit/reuse the exact rendered unit privately under
 * provisionStateDirectory, then perform a strictly read-only check of
 * systemDirectory and its canonical multi-user.target.wants symlink. */
export async function emitAndCheckSystemdSystemUnit(input: {
  installationId: string;
  provisionStateDirectory: string;
  config: Web2SystemdUnitConfig;
  execStart: string;
  dockerSocketGid?: number;
  runtimeDirectory?: string;
  previousUnit?: boolean;
  writePrivateUnit: boolean;
}): Promise<SystemdUnitEnablementProof | SystemdUnitPendingStatus> {
  const { path: systemDir, scope } = assertSystemdSystemDirectory(input.config.systemDirectory);
  const keyAgentUnit = input.config.keyAgentUnit ?? "pirate-managed-key-agent.service";
  const rendered = renderSystemdSystemUnit({
    installationId: input.installationId,
    unitName: input.config.unitName,
    serviceUser: input.config.serviceUser,
    keyAgentUnit,
    execStart: input.execStart,
    dockerSocketGid: input.dockerSocketGid,
    runtimeDirectory: input.runtimeDirectory,
    previousUnit: input.previousUnit,
  });
  const unitSha256 = validateSystemdSystemUnit(rendered, {
    installationId: input.installationId,
    unitName: input.config.unitName,
    execStart: input.execStart,
    serviceUser: input.config.serviceUser,
    keyAgentUnit,
    dockerSocketGid: input.dockerSocketGid,
    runtimeDirectory: input.runtimeDirectory,
    previousUnit: input.previousUnit,
  });
  const emittedUnitPath = join(absPath(input.provisionStateDirectory), input.config.unitName);
  let emittedStatus: "created" | "reused" | undefined;
  if (input.writePrivateUnit) {
    const expectedBytes = Buffer.from(rendered, "utf8");
    try {
      const existing = await privateFile(emittedUnitPath, 65536);
      try {
        assert((await existing.readFile()).equals(expectedBytes), "web2_provision_existing_material_mismatch");
        emittedStatus = "reused";
      } finally {
        await existing.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const fh = await open(
        emittedUnitPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await fh.writeFile(expectedBytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await syncDirectory(dirname(emittedUnitPath));
      emittedStatus = "created";
    }
  }
  try {
    const proof = await verifySystemdSystemUnitEnabled(input.config, {
      installationId: input.installationId,
      execStart: input.execStart,
      emittedUnitPath,
      dockerSocketGid: input.dockerSocketGid,
      runtimeDirectory: input.runtimeDirectory,
      previousUnit: input.previousUnit,
    });
    return { ...proof, ...(emittedStatus ? { emittedStatus } : {}) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (input.config.requireEnabled && input.writePrivateUnit) {
        throw new Error("web2_provision_systemd_not_enabled");
      }
      return {
        enabled: false,
        enablementScope: scope,
        systemdExecuted: false,
        unitName: input.config.unitName,
        emittedUnitPath,
        unitPath: join(systemDir, input.config.unitName),
        symlinkPath: join(systemDir, "multi-user.target.wants", input.config.unitName),
        execStart: input.execStart,
        unitSha256,
        wantedBy: "multi-user.target",
        keyAgentUnit,
        userLingerUsed: false,
        standardOutputSuppressed: true,
        ...(emittedStatus ? { emittedStatus } : {}),
      };
    }
    throw error;
  }
}

export async function confirmTemporaryAgentShutdown(target: {
  socket: string;
  pid?: number;
  startTicks?: string;
  now?: () => number;
}): Promise<TemporaryAgentShutdownConfirmation> {
  const socketPath = absPath(target.socket, "web2_provision_temporary_agent_socket_invalid");
  const probe = await new Promise<"closed" | "alive" | Error>((resolve) => {
    const client = connect(socketPath);
    let settled = false;
    const done = (result: "closed" | "alive" | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(new Error("web2_provision_temporary_agent_shutdown_uncertain")), 1500);
    client.once("connect", () => done("alive"));
    client.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") done("closed");
      else done(err);
    });
  });
  assert(probe !== "alive", "web2_provision_temporary_agent_still_running");
  if (probe instanceof Error) throw new Error("web2_provision_temporary_agent_shutdown_uncertain");
  if (target.pid !== undefined) {
    assert(Number.isSafeInteger(target.pid) && target.pid > 0, "web2_provision_temporary_agent_pid_invalid");
    const observed = await processIdentity(target.pid);
    if (observed !== null) {
      assert(
        target.startTicks !== undefined && observed.hostStartTicks !== target.startTicks,
        "web2_provision_temporary_agent_still_running",
      );
    }
  }
  return {
    confirmed: true,
    socket: socketPath,
    ...(target.pid !== undefined ? { pid: target.pid } : {}),
    checkedAt: (target.now ?? Date.now)(),
  };
}

/** Compose managed-key-channel.ts: start a temporary managed key agent, verify
 * an authenticated key roundtrip, close it, and confirm shutdown. */
export async function runTemporaryKeyAgentVerification(input: {
  socket: string;
  directory: string;
  installationId: string;
  authenticationKey: Uint8Array;
  lease: OperationLease;
  keys: ReadonlyArray<{ ref: string; generation: number; path: string; bytes: number }>;
  signingKeyFile: string;
  trust: TrustAnchor;
  capturedRoots: string[];
  probeKeyRef: { ref: string; generation: number; bytes: number };
  now?: () => number;
}): Promise<TemporaryAgentShutdownConfirmation> {
  const agent = await startManagedKeyAgent({
    socket: input.socket,
    directory: input.directory,
    installationId: input.installationId,
    authenticationKey: input.authenticationKey,
    lease: input.lease,
    keys: input.keys,
    signingKeyFile: input.signingKeyFile,
    trust: input.trust,
    permittedProfileDigests: new Set(),
    capturedRoots: input.capturedRoots,
  });
  let client: Awaited<ReturnType<typeof createManagedKeyClient>> | undefined;
  try {
    client = await createManagedKeyClient({
      socket: input.socket,
      installationId: input.installationId,
      authenticationKey: input.authenticationKey,
      lease: input.lease,
    });
    await client.withSecret(input.probeKeyRef.ref, input.probeKeyRef.generation, async (secret) => {
      assert.equal(secret.byteLength, input.probeKeyRef.bytes, "web2_provision_temp_agent_key_mismatch");
    });
  } finally {
    client?.dispose();
    await agent.close();
  }
  return confirmTemporaryAgentShutdown({ socket: input.socket, now: input.now });
}

export function validatePairedLoopbackContract(
  input: Pick<PairedOperatorInputs, "installationId" | "frontPort" | "innerPort" | "pairingNonceDirectory">,
  forbiddenPorts: readonly number[],
): void {
  assert(installationReference(input.installationId), "web2_provision_installation_id_invalid");
  assert(
    Number.isSafeInteger(input.frontPort) &&
      input.frontPort > 0 &&
      input.frontPort <= 65535 &&
      Number.isSafeInteger(input.innerPort) &&
      input.innerPort > 0 &&
      input.innerPort <= 65535 &&
      input.frontPort !== input.innerPort &&
      !forbiddenPorts.includes(input.frontPort) &&
      !forbiddenPorts.includes(input.innerPort),
    "web2_provision_runtime_port_conflict",
  );
  absPath(input.pairingNonceDirectory);
}

async function auditSigningPairs(input: {
  provisionStateDirectory: string;
  trust: TrustAnchor;
  expectedIssuerDigest: string;
  expectedCommitmentDigest: string;
  expectedCandidates: Record<Web2ProvisionSignatureKind, { digest: string; body: unknown }>;
}): Promise<{
  pairs: VerifiedSigningPair[];
  incompleteStarts: SigningEventRecord[];
  interruptedSigned: Array<{
    attemptId: string;
    kind: Web2ProvisionSignatureKind;
    startedAt: number;
    record: SignedRecord<unknown>;
  }>;
  signedByKind: Partial<Record<Web2ProvisionSignatureKind, { record: SignedRecord<unknown>; pair: VerifiedSigningPair }>>;
}> {
  const attemptsDir = join(input.provisionStateDirectory, "attempts");
  let entries: string[];
  try {
    entries = (await readdir(attemptsDir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { pairs: [], incompleteStarts: [], interruptedSigned: [], signedByKind: {} };
    }
    throw error;
  }
  const pairs: VerifiedSigningPair[] = [];
  const incompleteStarts: SigningEventRecord[] = [];
  const interruptedSigned: Array<{
    attemptId: string;
    kind: Web2ProvisionSignatureKind;
    startedAt: number;
    record: SignedRecord<unknown>;
  }> = [];
  const signedByKind: Partial<
    Record<Web2ProvisionSignatureKind, { record: SignedRecord<unknown>; pair: VerifiedSigningPair }>
  > = {};

  for (const attemptId of entries) {
    assert(safeId(attemptId), "web2_provision_signing_pair_invalid");
    const dir = join(attemptsDir, attemptId);
    await privateDirectory(dir);
    for (const kind of KINDS) {
      const start = await readOptionalPrivateJSON<SigningEventRecord>(join(dir, `start-${kind}.json`));
      const end = await readOptionalPrivateJSON<SigningEventRecord>(join(dir, `end-${kind}.json`));
      const signed = await readOptionalPrivateJSON<SignedRecord<unknown>>(join(dir, `signed-${kind}.json`));
      if (!start && !end && !signed) continue;
      assert(start !== null, "web2_provision_signing_pair_invalid");
      assert(
        start.schema === "pirate.web2-provision-signing-event/1" &&
          start.attemptId === attemptId &&
          start.kind === kind &&
          start.phase === "start" &&
          start.issuerDigest === input.expectedIssuerDigest &&
          start.commitmentDigest === input.expectedCommitmentDigest &&
          start.candidateDigest === input.expectedCandidates[kind].digest &&
          Number.isSafeInteger(start.at) &&
          start.at > 0,
        "web2_provision_signing_pair_invalid",
      );
      if (!end) {
        incompleteStarts.push(start);
        if (signed) {
          const verified = verifyRecord(signed, input.trust);
          assert.equal(
            canonical(verified),
            canonical(input.expectedCandidates[kind].body),
            "web2_provision_signing_pair_invalid",
          );
          interruptedSigned.push({ attemptId, kind, startedAt: start.at, record: signed });
        }
        continue;
      }
      assert(
        end.schema === "pirate.web2-provision-signing-event/1" &&
          end.attemptId === attemptId &&
          end.kind === kind &&
          end.phase === "end" &&
          end.issuerDigest === start.issuerDigest &&
          end.commitmentDigest === start.commitmentDigest &&
          end.candidateDigest === start.candidateDigest &&
          Number.isSafeInteger(end.at) &&
          end.at >= start.at &&
          (end.outcome === "signed" || end.outcome === "failed" || end.outcome === "aborted"),
        "web2_provision_signing_pair_invalid",
      );
      const pair: VerifiedSigningPair = {
        attemptId,
        kind,
        startedAt: start.at,
        endedAt: end.at,
        outcome: end.outcome,
        candidateDigest: start.candidateDigest,
        ...(end.signedRecordDigest ? { signedRecordDigest: end.signedRecordDigest } : {}),
        ...(end.errorCode ? { errorCode: end.errorCode } : {}),
      };
      pairs.push(pair);
      if (end.outcome === "signed") {
        assert(signed !== null && HEX64.test(end.signedRecordDigest ?? ""), "web2_provision_signing_pair_invalid");
        assert.equal(canonicalDigest(signed), end.signedRecordDigest, "web2_provision_signing_pair_invalid");
        const verified = verifyRecord(signed, input.trust);
        assert.equal(
          canonical(verified),
          canonical(input.expectedCandidates[kind].body),
          "web2_provision_signing_pair_invalid",
        );
        signedByKind[kind] = { record: signed, pair };
      } else {
        assert(
          signed === null && end.signedRecordDigest === undefined,
          "web2_provision_signing_pair_invalid",
        );
      }
    }
  }
  interruptedSigned.sort((a, b) => a.startedAt - b.startedAt || a.attemptId.localeCompare(b.attemptId));
  return { pairs, incompleteStarts, interruptedSigned, signedByKind };
}

/** The image has a read-only root. An allowed host path alone cannot
 * supply the per-boot directory to the application launcher. */
function requireNativeRuntimeMount(cfg: Web2HostProvisionConfig) {
  const { target, nativeRuntimeDirectory: runtime, bindingDirectory } = cfg.bindingPolicyBody;
  const code = "web2_provision_native_runtime_mount_invalid";
  assert(!runtime.endsWith("/") && !runtime.includes(",") && Array.isArray(target.allowedWritableRoots) &&
    target.allowedWritableRoots.some((root) =>
      runtime === absPath(root, code) || runtime.startsWith(root + "/")), code);
  assert(Array.isArray(target.containers), code);
  const apps = target.containers.filter((c) =>
    c?.key === "application" || (Array.isArray(c?.roles) && c.roles.includes("application")));
  const app = apps[0];
  assert(apps.length === 1 && app && Array.isArray(app.roles) && app.roles.includes("application") &&
    app.imageId === cfg.bootstrapBody.imageId && Array.isArray(app.mounts), code);
  const release = cfg.bootstrapBody.root;
  assert.deepEqual(app.argv, [
    join(release, cfg.bootstrapBody.execution.node),
    join(release, "full-launch.mjs"),
    join(bindingDirectory, "web2-launch.json"),
  ], code);
  const overlapping = app.mounts.filter((mount) => {
    const destination = absPath(mount?.target, code);
    assert(!destination.endsWith("/"), code);
    return pathsOverlap(destination, runtime);
  });
  const mount = overlapping[0];
  assert(overlapping.length === 1 && mount?.source === runtime &&
    mount.target === runtime && mount.readOnly === false, code);
}

/** Whether an earlier run finished with exactly this signed policy. The receipt
 * is the last file of a run. A later fault in the file of an optional name then
 * switches off that name at a start, so it must not stop a repeated run. Any
 * doubt counts as unfinished, and the commitment is compared in either case. */
async function provisionedEarlier(cfg: Web2HostProvisionConfig): Promise<boolean> {
  try {
    const state = absPath(cfg.directories.provisionStateDirectory);
    const committed = await readPrivateJSON<CommitmentRecord>(join(state, "commitment.json"));
    assert(HEX64.test(committed.commitmentDigest));
    const receipt = await readPrivateJSON<{ commitmentDigest: string; bindingPolicyRecordDigest: string }>(
      join(state, `provision-receipt-${committed.commitmentDigest}.json`));
    const { bindingPolicy } = await readPrivateJSON<{ bindingPolicy: SignedRecord<Web2RuntimeBindingPolicy> }>(
      join(absPath(cfg.directories.serviceDirectory), "service-secrets", "backend.json"), 16 * 1024 ** 2);
    const body = verifyRecord(bindingPolicy, cfg.trust);
    const { issuedAt = body.issuedAt, expiresAt = body.expiresAt } = cfg.bindingPolicyBody;
    return receipt.commitmentDigest === committed.commitmentDigest &&
      receipt.bindingPolicyRecordDigest === canonicalDigest(bindingPolicy) &&
      canonical(body) === canonical({ ...cfg.bindingPolicyBody, issuedAt, expiresAt });
  } catch {
    return false;
  }
}

async function preflight(
  cfg: Web2HostProvisionConfig, createDirs: boolean, now: () => number,
  configurationFile: string, options: Web2HostProvisionOptions,
) {
  assert(cfg && cfg.schema === "pirate.linux-web2-host-provision/1", "web2_provision_schema_invalid");
  assert(installationReference(cfg.installationId), "web2_provision_installation_id_invalid");
  if (cfg.publisherMinimumWei !== undefined) {
    assert(
      typeof cfg.publisherMinimumWei === "string" &&
        /^[1-9][0-9]{0,30}$/.test(cfg.publisherMinimumWei),
      "web2_provision_publisher_minimum_wei_invalid",
    );
  }
  if (cfg.firstGrant !== undefined) {
    const fg = cfg.firstGrant;
    assert(
      fg !== null && typeof fg === "object" && !Array.isArray(fg),
      "web2_provision_first_grant_invalid",
    );
    assert.deepEqual(
      Object.keys(fg).sort(),
      ["credentialSha256", "evidenceFile", "managedOrigin", "publishingWindow", "serviceOrigin", "stateDirectory"],
      "web2_provision_first_grant_invalid",
    );
    absPath(fg.stateDirectory, "web2_provision_first_grant_invalid");
    absPath(fg.evidenceFile, "web2_provision_first_grant_invalid");
    assert(
      typeof fg.serviceOrigin === "string" &&
        fg.serviceOrigin.startsWith("https://") &&
        new URL(fg.serviceOrigin).origin === fg.serviceOrigin &&
        typeof fg.managedOrigin === "string" &&
        fg.managedOrigin.startsWith("https://") &&
        new URL(fg.managedOrigin).origin === fg.managedOrigin &&
        typeof fg.credentialSha256 === "string" &&
        /^0x[0-9a-f]{64}$/.test(fg.credentialSha256) &&
        fg.publishingWindow !== null &&
        typeof fg.publishingWindow === "object" &&
        !Array.isArray(fg.publishingWindow) &&
        Number.isSafeInteger(fg.publishingWindow.validFrom) &&
        Number.isSafeInteger(fg.publishingWindow.expiresAt) &&
        fg.publishingWindow.expiresAt - fg.publishingWindow.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
        cfg.bindingPolicyBody.generation === 1 &&
        Boolean(cfg.bindingPolicyBody.publisherCustody) &&
        typeof cfg.wizard.controller === "string" &&
        cfg.bindingPolicyBody.graph.allowedOrigins.includes(fg.serviceOrigin) &&
        cfg.bindingPolicyBody.graph.allowedOrigins.includes(fg.managedOrigin) &&
        cfg.bindingPolicyBody.graph.applicationBindings.some(
          (b) => b.name === "SERVICE_CREDENTIAL_SHA256" && b.text === fg.credentialSha256,
        ),
      "web2_provision_first_grant_invalid",
    );
  }
  screenProvisionConfig(cfg);
  validateBeeSelection(cfg.bindingPolicyBody);
  await verifyPaidLiveRelease(cfg.bindingPolicyBody, cfg.bootstrapBody);
  if (cfg.bindingPolicyBody.liveClient?.shipmentSha256)
    await verifyBeeShipment(cfg.bootstrapBody, cfg.bindingPolicyBody.liveClient.shipmentSha256);

  // The commitment covers the signed policy, and the policy names the exact
  // bytes of the admission. A commitment from before this field had no digest,
  // and only such a host can repeat its own run without one.
  const admissionSha256 = cfg.bindingPolicyBody.ensMirrorAdmissionSha256;
  assert(
    admissionSha256 === undefined
      ? cfg.ensMirrorAdmissionFile === undefined ||
        await readOptionalPrivateJSON(join(absPath(cfg.directories.provisionStateDirectory), "commitment.json")) !== null
      : cfg.ensMirrorAdmissionFile !== undefined && HEX64.test(admissionSha256),
    "web2_provision_ens_mirror_admission_digest_required",
  );
  const installed = await provisionedEarlier(cfg);
  // Status only reads, so a fault in the file cannot hide the rest of it.
  if (cfg.ensMirrorAdmissionFile !== undefined && createDirs && !installed) {
    try {
      await readSignedWeb2EnsMirrorAdmission({
        admissionFile: absPath(cfg.ensMirrorAdmissionFile), optional: false, expectedSha256: admissionSha256,
        trust: cfg.trust, installationId: cfg.installationId, canonicalOrigin: cfg.bindingPolicyBody.origin,
      });
    } catch (error) {
      const changed = error instanceof Error && error.message === "web2_ens_mirror_admission_digest_mismatch";
      throw new Error(changed ? "web2_provision_ens_mirror_admission_changed"
        : "web2_provision_ens_mirror_admission_invalid", { cause: error });
    }
  }

  // 1. Issuer digest vs prior commitment
  const issuerDigest = canonicalPublicKeyIdentity(cfg.trust);
  assert(HEX64.test(cfg.issuerDigest) && cfg.issuerDigest === issuerDigest, "web2_provision_issuer_digest_mismatch");
  canonicalPublicKeyIdentity(cfg.managedInputsTrust);
  if (cfg.priorCommitment !== undefined) {
    assert(HEX64.test(cfg.priorCommitment), "web2_provision_prior_commitment_invalid");
    assert(cfg.priorCommitment !== issuerDigest, "web2_provision_issuer_commitment_conflated");
  }

  // 2. Role identities & binding directory parity
  const { media, speech, publisherCustody, requiredRoles } = cfg.roles;
  assert(
    Array.isArray(requiredRoles) &&
      requiredRoles.length > 0 &&
      requiredRoles.every((r) => typeof r === "string" && r.length > 0 && !/\s/.test(r)) &&
      new Set(requiredRoles).size === requiredRoles.length,
    "web2_provision_required_roles_mismatch",
  );
  assert.deepEqual(
    [...requiredRoles].sort(),
    [...(cfg.bindingPolicyBody.graph.requiredRoles ?? [])].sort(),
    "web2_provision_required_roles_mismatch",
  );
  const refs = [media.keyRef, speech.keyRef, publisherCustody.keyReference];
  assert(
    refs.every((r) => typeof r === "string" && r.length > 0 && r.length <= 256) && new Set(refs).size === 3,
    "web2_provision_role_key_ref_reused",
  );
  assert(
    Number.isSafeInteger(media.keyGeneration) &&
      media.keyGeneration > 0 &&
      Number.isSafeInteger(speech.keyGeneration) &&
      speech.keyGeneration > 0 &&
      Number.isSafeInteger(publisherCustody.generation) &&
      publisherCustody.generation > 0 &&
      /^0x[a-fA-F0-9]{40}$/.test(publisherCustody.publisher),
    "web2_provision_role_custody_invalid",
  );
  if (cfg.bindingPolicyBody.publisherCustody) {
    assert.deepEqual(cfg.bindingPolicyBody.publisherCustody, publisherCustody, "web2_provision_role_custody_mismatch");
  }
  requireQuicknetPublisher({ ...cfg.bindingPolicyBody, publisherCustody });
  const d = cfg.directories;
  assert.equal(cfg.bindingPolicyBody.installationId, cfg.installationId, "web2_provision_installation_id_mismatch");
  assert.equal(cfg.bindingPolicyBody.graph.installationId, cfg.installationId, "web2_provision_installation_id_mismatch");
  const targetObj = cfg.bindingPolicyBody.target as { installationId?: unknown; socket?: unknown } | undefined;
  assert(
    targetObj && targetObj.installationId === cfg.installationId,
    "web2_provision_target_installation_mismatch",
  );
  assert.equal(cfg.bindingPolicyBody.bootstrapArtifactDigest, cfg.bootstrapBody.artifactDigest, "web2_provision_bootstrap_digest_mismatch");
  assert.equal(cfg.bindingPolicyBody.bootstrapSourceDigest, cfg.bootstrapBody.sourceDigest, "web2_provision_bootstrap_digest_mismatch");
  assert.equal(absPath(cfg.bindingPolicyBody.graph.releaseRoot), absPath(cfg.bootstrapBody.root), "web2_provision_release_root_mismatch");
  assert.equal(absPath(cfg.bindingPolicyBody.bindingDirectory), absPath(d.bindingDirectory), "web2_provision_binding_dir_mismatch");
  assert.equal(absPath(cfg.bindingPolicyBody.nativeRuntimeDirectory), absPath(d.nativeRuntimeDirectory), "web2_provision_native_runtime_dir_mismatch");

  // Reject an unbootable location before creating directories or retaining a
  // signing attempt. ensurePrivateDir checks custody once the path exists.
  requireBootParentPath(d.nativeRuntimeDirectory);

  // 3. Private directories, six required stateRoots, and isolation
  const serviceSecretsDir = join(absPath(d.serviceDirectory), "service-secrets");
  const attemptsDir = join(absPath(d.provisionStateDirectory), "attempts");
  const keyAgentDir = dirname(absPath(cfg.keyAgentSocket));
  assert(!pathsOverlap(absPath(d.web2SigningDirectory), keyAgentDir), "web2_provision_directory_overlap_refused");
  for (const outsideRelease of [d.provisionStateDirectory, d.wizardDirectory, d.pairingNonceDirectory]) {
    assert(
      !pathsOverlap(absPath(outsideRelease), absPath(cfg.bootstrapBody.root)),
      "web2_provision_directory_overlap_refused",
    );
  }
  const stateRoots = cfg.bindingPolicyBody.graph.stateRoots as Record<string, string | undefined>;
  assert(stateRoots && typeof stateRoots === "object", "web2_provision_state_roots_required");
  for (const reqRoot of REQUIRED_STATE_ROOTS) {
    assert(typeof stateRoots[reqRoot] === "string" && stateRoots[reqRoot]!.length > 0, "web2_provision_state_roots_required");
  }
  assert.equal(absPath(stateRoots.configuration), absPath(d.bindingDirectory), "web2_provision_binding_dir_mismatch");
  const checkedDirs: Record<string, string> = {
    ...d,
    serviceSecretsDirectory: serviceSecretsDir,
    attemptsDirectory: attemptsDir,
    ingressDataDirectory: absPath(cfg.bindingPolicyBody.ingress.dataDirectory),
  };
  for (const [rootName, rootPath] of Object.entries(stateRoots)) {
    if (typeof rootPath === "string" && rootPath.length > 0) {
      const cleanRoot = absPath(rootPath);
      assert(!pathsOverlap(cleanRoot, keyAgentDir), "web2_provision_directory_overlap_refused");
      assert(!pathsOverlap(cleanRoot, absPath(cfg.bootstrapBody.root)), "web2_provision_directory_overlap_refused");
      checkedDirs[`stateRoot:${rootName}`] = cleanRoot;
    }
  }
  if (cfg.bindingPolicyBody.telegram !== undefined) {
    validateWeb2TelegramPolicy(cfg.bindingPolicyBody.telegram);
    if (cfg.bindingPolicyBody.telegram.enabled) {
      const telegramStateRoot = absPath(
        cfg.bindingPolicyBody.telegram.stateRoot,
        "web2_telegram_state_root_invalid",
      );
      assert(!telegramStateRoot.endsWith("/"), "web2_telegram_state_root_invalid");
      assert(!pathsOverlap(telegramStateRoot, keyAgentDir), "web2_provision_directory_overlap_refused");
      assert(
        !pathsOverlap(telegramStateRoot, absPath(cfg.bootstrapBody.root)),
        "web2_provision_directory_overlap_refused",
      );
      for (const existingDir of Object.values(checkedDirs)) {
        assert(
          !pathsOverlap(telegramStateRoot, absPath(existingDir)),
          "web2_provision_directory_overlap_refused",
        );
      }
      const targetWithRoots = cfg.bindingPolicyBody.target as
        | { allowedWritableRoots?: unknown }
        | undefined;
      const rawAllowedRoots = targetWithRoots?.allowedWritableRoots;
      assert(
        Array.isArray(rawAllowedRoots) &&
          rawAllowedRoots.every((r) => typeof r === "string"),
        "web2_provision_telegram_state_root_unwritable",
      );
      const allowedRoots = (rawAllowedRoots as string[]).map((r) =>
        absPath(r, "web2_provision_telegram_state_root_unwritable").replace(/\/+$/, ""),
      );
      assert(
        allowedRoots.some(
          (allowed) =>
            telegramStateRoot === allowed ||
            telegramStateRoot.startsWith(allowed + "/"),
        ),
        "web2_provision_telegram_state_root_unwritable",
      );
      checkedDirs["stateRoot:telegram"] = telegramStateRoot;
    }
  }
  requireNativeRuntimeMount(cfg);
  // Reject overlap before creating even an empty service or state directory.
  const sharedIngress = hasManualEntrance(cfg.bindingPolicyBody.ingress)
    ? publicIngressFrom(cfg.bindingPolicyBody.ingress) : undefined;
  if (sharedIngress) {
    const channel = resolveTemporaryAgentTarget(cfg, options.temporaryAgent);
    // As at a start: an admission path that leads nowhere exposes nothing.
    const admission = cfg.ensMirrorAdmissionFile;
    const reachable = admission !== undefined &&
      (!installed || await realpath(admission).then(() => true, () => false));
    const reason = await verifySharedBinding(sharedIngress, cfg.bindingPolicyBody, {
      port: cfg.tls.canonicalIngressPort, caFile: absPath(cfg.tls.canonicalIngressCaFile),
    }, [
      ...Object.values(checkedDirs), keyAgentDir, dirname(cfg.keyAuthenticationFile),
      dirname(configurationFile), dirname(cfg.managedInputsFile),
      ...(channel ? [dirname(channel.socket)] : []),
      ...(options.bootstrapSignatureFile ? [options.bootstrapSignatureFile] : []),
      ...(options.bindingPolicySignatureFile ? [options.bindingPolicySignatureFile] : []),
      ...(reachable ? [admission] : []),
      ...(cfg.systemd ? [cfg.systemd.systemDirectory] : []),
    ], installed ? "restart" : "required");
    if (reason) reportRedirectDisabled(sharedIngress.hnsRedirect!.hnsHostname, reason);
  }
  const dirStatuses: Record<string, string> = {};
  for (const [name, dirPath] of Object.entries(checkedDirs)) {
    dirStatuses[name] = await ensurePrivateDir(dirPath, createDirs);
  }
  const authHandle = await privateFile(absPath(cfg.keyAuthenticationFile), 32);
  let authBytes: Buffer | undefined;
  try {
    authBytes = await authHandle.readFile();
    assert.equal(authBytes.length, 32, "web2_provision_key_auth_invalid");
  } finally {
    authBytes?.fill(0);
    await authHandle.close();
  }

  // 4. Bind TLS and runtime material
  const ingress = sharedIngress ?? publicIngressFrom(cfg.bindingPolicyBody.ingress);
  assert.equal(ingress.origin, cfg.bindingPolicyBody.origin, "web2_provision_tls_origin_mismatch");
  assert.equal(cfg.tls.canonicalIngressPort, ingress.httpsPort, "web2_provision_tls_port_mismatch");
  assert.equal(absPath(cfg.tls.upstreamCaFile), ingress.upstreamCaFile, "web2_provision_tls_digest_mismatch");
  assert.equal(absPath(cfg.tls.ingressExecutable), ingress.executable, "web2_provision_tls_digest_mismatch");
  const upstreamCaActual = await sha256File(cfg.tls.upstreamCaFile);
  const canonicalCaActual = await sha256File(cfg.tls.canonicalIngressCaFile);
  const execActual = await sha256File(cfg.tls.ingressExecutable);
  assert(
    upstreamCaActual === cfg.tls.upstreamCaSha256 &&
      upstreamCaActual === ingress.upstreamCaSha256 &&
      canonicalCaActual === cfg.tls.canonicalIngressCaSha256 &&
      execActual === cfg.tls.ingressExecutableSha256 &&
      execActual === ingress.executableSha256,
    "web2_provision_tls_digest_mismatch",
  );
  const graphTls = (cfg.bindingPolicyBody.graph as { tls?: { certificateFile?: unknown; keyFile?: unknown } }).tls;
  assert(
    graphTls &&
      typeof graphTls.certificateFile === "string" &&
      typeof graphTls.keyFile === "string",
    "web2_provision_graph_tls_required",
  );
  const certFile = absPath(graphTls.certificateFile, "web2_provision_graph_tls_required");
  const keyFile = absPath(graphTls.keyFile, "web2_provision_graph_tls_required");
  if (cfg.tls.serverCertFile) {
    assert.equal(certFile, absPath(cfg.tls.serverCertFile), "web2_provision_tls_digest_mismatch");
  }
  if (cfg.tls.serverKeyFile) {
    assert.equal(keyFile, absPath(cfg.tls.serverKeyFile), "web2_provision_tls_digest_mismatch");
  }
  const serverCertSha256 = await sha256File(certFile);
  const keyHandle = await privateFile(keyFile, 65536);
  await keyHandle.close();

  const execution = installedExecutionPaths(cfg.bootstrapBody);
  const upstreamPort = Number(new URL(ingress.upstream).port);
  validatePairedLoopbackContract(
    {
      installationId: cfg.installationId,
      frontPort: cfg.runtime.frontPort,
      innerPort: cfg.runtime.innerPort,
      pairingNonceDirectory: d.pairingNonceDirectory,
    },
    [ingress.httpPort, ingress.httpsPort, upstreamPort],
  );
  const runtimeProfileBody = {
    schema: "pirate.linux-web2-runtime/1" as const,
    installationId: cfg.installationId,
    backendConfigurationFile: execution.backend,
    wizardDirectory: d.wizardDirectory,
    pairingNonceDirectory: d.pairingNonceDirectory,
    frontPort: cfg.runtime.frontPort,
    innerPort: cfg.runtime.innerPort,
  };
  linuxCreateRuntimeProfileFrom({ ...runtimeProfileBody, schema: "pirate.linux-create-runtime/1" });

  // 5. Persist issuance once (stable across prepare/provision/reuse) and compute commitment
  const commitmentFile = join(d.provisionStateDirectory, "commitment.json");
  const priorDurable = await readOptionalPrivateJSON<CommitmentRecord>(commitmentFile);
  const backendPath = join(serviceSecretsDir, "backend.json");
  const existingBackend = await readOptionalPrivateJSON<Record<string, unknown>>(backendPath);
  let existingSignedPolicy: SignedRecord<Web2RuntimeBindingPolicy> | null = null;
  if (existingBackend?.schema === "pirate.production-web2-bootstrap/1" && existingBackend.bindingPolicy) {
    const candidate = existingBackend.bindingPolicy as SignedRecord<Web2RuntimeBindingPolicy>;
    verifyRecord(candidate, cfg.trust);
    existingSignedPolicy = candidate;
  }
  const resolvedIssuedAt =
    cfg.bindingPolicyBody.issuedAt ??
    priorDurable?.policyIssuedAt ??
    existingSignedPolicy?.body.issuedAt ??
    now();
  const resolvedExpiresAt =
    cfg.bindingPolicyBody.expiresAt ??
    priorDurable?.policyExpiresAt ??
    existingSignedPolicy?.body.expiresAt;
  const ownerWindow = defaultOwnerWindowMs(resolvedIssuedAt, resolvedExpiresAt);
  const resolvedBindingPolicyBody: Web2RuntimeBindingPolicy = {
    ...cfg.bindingPolicyBody,
    issuedAt: ownerWindow.issuedAt,
    expiresAt: ownerWindow.expiresAt,
  };

  const localInstallationPath = join(absPath(d.serviceDirectory), "web2-local-installation.json");
  let unitInputs: Parameters<typeof renderSystemdSystemUnit>[0] | undefined;
  let emittedDigest: string | undefined;
  let dockerSocketGid: number | undefined;
  let unitRuntimeDirectory: string | undefined;
  if (cfg.systemd) {
    assertSystemdSystemDirectory(cfg.systemd.systemDirectory);
    const { execStart } = resolveSystemdBootExecStart(cfg.bootstrapBody, localInstallationPath);
    // The first commitment fixes the socket's group. Later runs reuse it, so a
    // unit without one stays without one and read-only status needs no Docker.
    const readLiveGid = () =>
      readDockerSocketGid(absPath(targetObj.socket, "web2_provision_docker_socket_invalid"));
    const emitted = priorDurable ? null :
      await readEmittedUnitSelection(join(d.provisionStateDirectory, assertUnitName(cfg.systemd.unitName)));
    emittedDigest = emitted?.unitSha256;
    const committed = priorDurable ?? emitted;
    if (committed) {
      dockerSocketGid = committed.dockerSocketGid;
      if (dockerSocketGid !== undefined && createDirs) {
        assert.equal(await readLiveGid(), dockerSocketGid, "web2_provision_docker_socket_group_changed");
      }
      unitRuntimeDirectory = committed.unitRuntimeDirectory;
      if (unitRuntimeDirectory !== undefined) {
        assert.equal(
          unitRuntimeDirectory,
          absPath(d.nativeRuntimeDirectory),
          "web2_provision_native_runtime_dir_mismatch",
        );
      }
    } else {
      if (targetObj.socket !== undefined) dockerSocketGid = await readLiveGid();
      unitRuntimeDirectory = absPath(d.nativeRuntimeDirectory);
    }
    unitInputs = {
      installationId: cfg.installationId,
      unitName: cfg.systemd.unitName,
      serviceUser: cfg.systemd.serviceUser,
      keyAgentUnit: cfg.systemd.keyAgentUnit,
      execStart,
      dockerSocketGid,
      runtimeDirectory: unitRuntimeDirectory,
    };
  }

  const bootstrapCandidateDigest = canonicalDigest(cfg.bootstrapBody);
  const bindingPolicyCandidateDigest = canonicalDigest(resolvedBindingPolicyBody);
  const tlsBindingDigest = canonicalDigest({
    origin: ingress.origin,
    ...(ingress.tls.kind === "hns-primary" ? { tls: ingress.tls } : {}),
    ...(ingress.hnsRedirect ? { hnsRedirect: ingress.hnsRedirect } : {}),
    upstreamCaSha256: upstreamCaActual,
    canonicalIngressCaSha256: canonicalCaActual,
    canonicalIngressPort: cfg.tls.canonicalIngressPort,
    ingressExecutableSha256: execActual,
    ...(serverCertSha256 ? { serverCertSha256 } : {}),
  });
  // Never change a previously approved unit on a retry. Its complete
  // commitment, including the exact historical bytes, must still match.
  function commitment(previousUnit: boolean) {
    const unit = unitInputs && { ...unitInputs, previousUnit };
    const systemdSpec = unit ? {
      execStart: unit.execStart,
      unitSha256: validateSystemdSystemUnit(renderSystemdSystemUnit(unit), unit),
    } : null;
    const runtimeBindingDigest = canonicalDigest({
      runtimeProfile: runtimeProfileBody,
      ...(systemdSpec ? { systemd: systemdSpec } : {}),
    });
    const commitmentDigest = canonicalDigest({
      schema: "pirate.web2-host-provision-commitment/1",
      installationId: cfg.installationId,
      issuerDigest,
      bootstrapCandidateDigest,
      bindingPolicyCandidateDigest,
      tlsBindingDigest,
      runtimeBindingDigest,
      ...(cfg.publisherMinimumWei !== undefined ? { publisherMinimumWei: cfg.publisherMinimumWei } : {}),
      ...(cfg.firstGrant !== undefined ? { firstGrant: cfg.firstGrant } : {}),
    });
    return { systemdSpec, runtimeBindingDigest, commitmentDigest };
  }
  const expected = priorDurable?.commitmentDigest ?? cfg.priorCommitment;
  const current = commitment(false);
  const previousUnit = Boolean(unitInputs && (expected
    ? current.commitmentDigest !== expected && commitment(true).commitmentDigest === expected
    : emittedDigest && current.systemdSpec?.unitSha256 !== emittedDigest));
  const { commitmentDigest, runtimeBindingDigest, systemdSpec } = previousUnit ? commitment(true) : current;
  if (emittedDigest) assert.equal(systemdSpec?.unitSha256, emittedDigest, "web2_provision_existing_material_mismatch");
  assert(commitmentDigest !== issuerDigest, "web2_provision_issuer_commitment_conflated");

  if (priorDurable) {
    assert(
      priorDurable.schema === "pirate.web2-host-provision-commitment-record/1" &&
        priorDurable.installationId === cfg.installationId,
      "web2_provision_prior_commitment_mismatch",
    );
    assert.equal(priorDurable.issuerDigest, issuerDigest, "web2_provision_issuer_digest_mismatch");
    assert(priorDurable.commitmentDigest !== issuerDigest, "web2_provision_issuer_commitment_conflated");
    if (cfg.priorCommitment !== undefined) {
      assert.equal(priorDurable.commitmentDigest, cfg.priorCommitment, "web2_provision_prior_commitment_mismatch");
    }
    assert.equal(priorDurable.commitmentDigest, commitmentDigest, "web2_provision_prior_commitment_mismatch");
  } else if (cfg.priorCommitment !== undefined) {
    assert.equal(cfg.priorCommitment, commitmentDigest, "web2_provision_prior_commitment_mismatch");
  }

  return {
    issuerDigest,
    commitmentDigest,
    priorDurable,
    commitmentFile,
    ownerWindow,
    bootstrapCandidateDigest,
    bindingPolicyCandidateDigest,
    resolvedBindingPolicyBody,
    tlsBindingDigest,
    runtimeBindingDigest,
    runtimeProfileBody,
    systemdSpec,
    previousUnit,
    dockerSocketGid,
    unitRuntimeDirectory,
    backendPath,
    existingBackend,
    serviceSecretsDir,
    attemptsDir,
    dirStatuses,
  };
}

function resolveTemporaryAgentTarget(
  cfg: Web2HostProvisionConfig,
  override?: { socket?: string; pid?: number; startTicks?: string },
): { socket: string; pid?: number; startTicks?: string } | null {
  if (cfg.temporaryAgent && override) {
    if (override.socket !== undefined) {
      assert.equal(
        absPath(override.socket, "web2_provision_temporary_agent_socket_invalid"),
        absPath(cfg.temporaryAgent.socket, "web2_provision_temporary_agent_socket_invalid"),
        "web2_provision_temporary_agent_socket_mismatch",
      );
    }
    if (cfg.temporaryAgent.pid !== undefined && override.pid !== undefined) {
      assert.equal(override.pid, cfg.temporaryAgent.pid, "web2_provision_temporary_agent_identity_mismatch");
    }
    if (cfg.temporaryAgent.startTicks !== undefined && override.startTicks !== undefined) {
      assert.equal(
        override.startTicks,
        cfg.temporaryAgent.startTicks,
        "web2_provision_temporary_agent_identity_mismatch",
      );
    }
    return {
      socket: cfg.temporaryAgent.socket,
      pid: override.pid ?? cfg.temporaryAgent.pid,
      startTicks: override.startTicks ?? cfg.temporaryAgent.startTicks,
    };
  }
  if (cfg.temporaryAgent) return cfg.temporaryAgent;
  if (override) {
    assert(override.socket !== undefined, "web2_provision_temporary_agent_socket_invalid");
    return { socket: override.socket, pid: override.pid, startTicks: override.startTicks };
  }
  return null;
}

function computeReadiness(
  systemdUnit: SystemdUnitEnablementProof | SystemdUnitPendingStatus | null,
  temporaryAgentShutdown: TemporaryAgentShutdownConfirmation | { confirmed: false; errorCode: string } | null,
  readOnlyStatus: boolean,
): { ready: boolean; pendingReasons: string[] } {
  const pendingReasons: string[] = [];
  if (readOnlyStatus) pendingReasons.push("status_read_only_reprovision_required");
  if (!systemdUnit) pendingReasons.push("systemd_unit_not_configured");
  else if (!systemdUnit.enabled) pendingReasons.push("systemd_unit_not_enabled");
  else if (systemdUnit.enablementScope !== "live") pendingReasons.push("systemd_unit_staged_only");
  if (!temporaryAgentShutdown) pendingReasons.push("temporary_agent_not_configured");
  else if (!temporaryAgentShutdown.confirmed) pendingReasons.push("temporary_agent_shutdown_unconfirmed");
  return { ready: pendingReasons.length === 0, pendingReasons };
}

export async function runWeb2HostProvision(
  configurationFile: string,
  action: Web2ProvisionAction,
  options: Web2HostProvisionOptions = {},
) {
  const now = options.now ?? Date.now;
  assert(
    action === "prepare" || action === "provision" || action === "status" || action === "verify-shutdown",
    "web2_provision_action_invalid",
  );
  const cfg = await readPrivateJSON<Web2HostProvisionConfig>(absPath(configurationFile), 16 * 1024 ** 2);
  if (action === "verify-shutdown") {
    const target = resolveTemporaryAgentTarget(cfg, options.temporaryAgent);
    assert(target, "web2_provision_temporary_agent_required");
    return confirmTemporaryAgentShutdown({ ...target, now });
  }

  const state = await preflight(cfg, action !== "status", now, configurationFile, options);
  const candidateByKind: Record<Web2ProvisionSignatureKind, { digest: string; body: unknown }> = {
    bootstrap: { digest: state.bootstrapCandidateDigest, body: cfg.bootstrapBody },
    "binding-policy": { digest: state.bindingPolicyCandidateDigest, body: state.resolvedBindingPolicyBody },
  };
  const audit = await auditSigningPairs({
    provisionStateDirectory: cfg.directories.provisionStateDirectory,
    trust: cfg.trust,
    expectedIssuerDigest: state.issuerDigest,
    expectedCommitmentDigest: state.commitmentDigest,
    expectedCandidates: candidateByKind,
  });

  // Reuse verified signed records untouched (never re-sign or mutate body)
  const reusableSignatures: Partial<Record<Web2ProvisionSignatureKind, SignedRecord<unknown>>> = {};
  for (const kind of KINDS) {
    if (audit.signedByKind[kind]) reusableSignatures[kind] = audit.signedByKind[kind]!.record;
  }
  for (const item of audit.interruptedSigned) {
    if (!reusableSignatures[item.kind]) reusableSignatures[item.kind] = item.record;
  }
  if (state.existingBackend && state.existingBackend.schema === "pirate.production-web2-bootstrap/1") {
    const tryReuse = (kind: Web2ProvisionSignatureKind, rec: unknown) => {
      if (reusableSignatures[kind] || !rec) return;
      const body = verifyRecord(rec as SignedRecord<unknown>, cfg.trust);
      if (canonical(body) === canonical(candidateByKind[kind].body)) {
        reusableSignatures[kind] = rec as SignedRecord<unknown>;
      }
    };
    tryReuse("bootstrap", state.existingBackend.bootstrap);
    tryReuse("binding-policy", state.existingBackend.bindingPolicy);
  }

  if (action === "status") {
    const systemdUnit =
      cfg.systemd && state.systemdSpec
        ? await emitAndCheckSystemdSystemUnit({
            installationId: cfg.installationId,
            provisionStateDirectory: cfg.directories.provisionStateDirectory,
            config: cfg.systemd,
            execStart: state.systemdSpec.execStart,
            dockerSocketGid: state.dockerSocketGid,
            runtimeDirectory: state.unitRuntimeDirectory,
            previousUnit: state.previousUnit,
            writePrivateUnit: false,
          })
        : null;
    const tempTarget = resolveTemporaryAgentTarget(cfg, options.temporaryAgent);
    let temporaryAgentShutdown: TemporaryAgentShutdownConfirmation | { confirmed: false; errorCode: string } | null =
      null;
    if (tempTarget) {
      try {
        temporaryAgentShutdown = await confirmTemporaryAgentShutdown({ ...tempTarget, now });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "";
        temporaryAgentShutdown = {
          confirmed: false,
          errorCode: SAFE_CODE_RE.test(msg) ? msg : "web2_provision_temporary_agent_shutdown_unconfirmed",
        };
      }
    }
    return {
      action,
      installationId: cfg.installationId,
      issuerDigest: state.issuerDigest,
      commitmentDigest: state.commitmentDigest,
      priorCommitment: cfg.priorCommitment ?? null,
      directories: state.dirStatuses,
      signingPairs: audit.pairs,
      incompleteStarts: audit.incompleteStarts,
      reusableSignatures: Object.keys(reusableSignatures),
      systemdUnit,
      temporaryAgentShutdown,
      readiness: computeReadiness(systemdUnit, temporaryAgentShutdown, true),
    };
  }

  if (!state.priorDurable) {
    await writeExclusiveJSON(state.commitmentFile, {
      schema: "pirate.web2-host-provision-commitment-record/1",
      installationId: cfg.installationId,
      issuerDigest: state.issuerDigest,
      commitmentDigest: state.commitmentDigest,
      policyIssuedAt: state.ownerWindow.issuedAt,
      policyExpiresAt: state.ownerWindow.expiresAt,
      recordedAt: now(),
      ...(state.dockerSocketGid === undefined ? {} : { dockerSocketGid: state.dockerSocketGid }),
      ...(state.unitRuntimeDirectory === undefined ? {} : { unitRuntimeDirectory: state.unitRuntimeDirectory }),
    } satisfies CommitmentRecord);
  }

  // Finalize ALL interrupted signed-before-end attempts in time-order without overwriting signed-<kind>.json
  const finalizedInterrupted = new Set<string>();
  for (const item of audit.interruptedSigned) {
    const attemptDir = join(state.attemptsDir, item.attemptId);
    await writeExclusiveJSON(join(attemptDir, `end-${item.kind}.json`), {
      schema: "pirate.web2-provision-signing-event/1",
      attemptId: item.attemptId,
      kind: item.kind,
      phase: "end",
      at: Math.max(now(), item.startedAt),
      issuerDigest: state.issuerDigest,
      commitmentDigest: state.commitmentDigest,
      candidateDigest: candidateByKind[item.kind].digest,
      outcome: "signed",
      signedRecordDigest: canonicalDigest(item.record),
    } satisfies SigningEventRecord);
    finalizedInterrupted.add(`${item.attemptId}:${item.kind}`);
  }

  const missingKinds = KINDS.filter((k) => !reusableSignatures[k]);

  if (action === "prepare") {
    const attemptId = options.attemptId ?? `attempt-${randomUUID()}`;
    assert(safeId(attemptId), "web2_provision_attempt_id_invalid");
    const attemptDir = join(state.attemptsDir, attemptId);
    await mkdir(attemptDir, { mode: 0o700 });
    await privateDirectory(attemptDir);
    await writeExclusiveJSON(join(attemptDir, "attempt.json"), {
      schema: "pirate.web2-provision-attempt/1",
      attemptId,
      installationId: cfg.installationId,
      issuerDigest: state.issuerDigest,
      commitmentDigest: state.commitmentDigest,
      priorCommitment: cfg.priorCommitment ?? null,
      createdAt: now(),
    });
    const signingRequests: Record<string, string> = {};
    for (const kind of missingKinds) {
      const reqPath = join(attemptDir, `request-${kind}.json`);
      await writeExclusiveJSON(reqPath, {
        schema: "pirate.web2-provision-signing-request/1",
        attemptId,
        kind,
        issuerDigest: state.issuerDigest,
        commitmentDigest: state.commitmentDigest,
        candidateDigest: candidateByKind[kind].digest,
        body: candidateByKind[kind].body,
      });
      await writeExclusiveJSON(join(attemptDir, `start-${kind}.json`), {
        schema: "pirate.web2-provision-signing-event/1",
        attemptId,
        kind,
        phase: "start",
        at: now(),
        issuerDigest: state.issuerDigest,
        commitmentDigest: state.commitmentDigest,
        candidateDigest: candidateByKind[kind].digest,
      } satisfies SigningEventRecord);
      signingRequests[kind] = reqPath;
    }
    return {
      action,
      attemptId,
      installationId: cfg.installationId,
      issuerDigest: state.issuerDigest,
      commitmentDigest: state.commitmentDigest,
      dockerSocketGid: state.dockerSocketGid ?? null,
      priorCommitment: cfg.priorCommitment ?? null,
      reusedSignatures: Object.keys(reusableSignatures),
      signingRequests,
    };
  }

  // action === "provision": collect missing signatures without overwriting failed attempts
  const collected: Partial<Record<Web2ProvisionSignatureKind, SignedRecord<unknown>>> = { ...reusableSignatures };
  const sigFiles: Record<Web2ProvisionSignatureKind, string | undefined> = {
    bootstrap: options.bootstrapSignatureFile,
    "binding-policy": options.bindingPolicySignatureFile,
  };
  let activeAttemptId = options.attemptId;
  if (missingKinds.length > 0) {
    let attemptDir: string;
    if (activeAttemptId) {
      assert(safeId(activeAttemptId), "web2_provision_attempt_id_invalid");
      attemptDir = join(state.attemptsDir, activeAttemptId);
      const hasConflict = await Promise.all(
        missingKinds.map((k) => readOptionalPrivateJSON(join(attemptDir, `end-${k}.json`))),
      );
      if (hasConflict.some((e) => e !== null)) {
        activeAttemptId = `attempt-${randomUUID()}`;
        attemptDir = join(state.attemptsDir, activeAttemptId);
      }
    } else {
      activeAttemptId = `attempt-${randomUUID()}`;
      attemptDir = join(state.attemptsDir, activeAttemptId);
    }
    if ((await ensurePrivateDir(attemptDir, true)) === "created") {
      await writeExclusiveJSON(join(attemptDir, "attempt.json"), {
        schema: "pirate.web2-provision-attempt/1",
        attemptId: activeAttemptId,
        installationId: cfg.installationId,
        issuerDigest: state.issuerDigest,
        commitmentDigest: state.commitmentDigest,
        priorCommitment: cfg.priorCommitment ?? null,
        createdAt: now(),
      });
    }
    for (const kind of missingKinds) {
      const startPath = join(attemptDir, `start-${kind}.json`);
      const existingStart = await readOptionalPrivateJSON<SigningEventRecord>(startPath);
      let startedAt: number;
      if (existingStart) {
        assert(
          existingStart.schema === "pirate.web2-provision-signing-event/1" &&
            existingStart.attemptId === activeAttemptId &&
            existingStart.kind === kind &&
            existingStart.phase === "start" &&
            existingStart.issuerDigest === state.issuerDigest &&
            existingStart.commitmentDigest === state.commitmentDigest &&
            existingStart.candidateDigest === candidateByKind[kind].digest,
          "web2_provision_signing_pair_invalid",
        );
        startedAt = existingStart.at;
      } else {
        startedAt = now();
        await writeExclusiveJSON(startPath, {
          schema: "pirate.web2-provision-signing-event/1",
          attemptId: activeAttemptId,
          kind,
          phase: "start",
          at: startedAt,
          issuerDigest: state.issuerDigest,
          commitmentDigest: state.commitmentDigest,
          candidateDigest: candidateByKind[kind].digest,
        } satisfies SigningEventRecord);
      }
      const recordFail = async (errorCode: string): Promise<never> => {
        await writeExclusiveJSON(join(attemptDir, `end-${kind}.json`), {
          schema: "pirate.web2-provision-signing-event/1",
          attemptId: activeAttemptId!,
          kind,
          phase: "end",
          at: Math.max(now(), startedAt),
          issuerDigest: state.issuerDigest,
          commitmentDigest: state.commitmentDigest,
          candidateDigest: candidateByKind[kind].digest,
          outcome: "failed",
          errorCode,
        } satisfies SigningEventRecord);
        throw new Error(errorCode);
      };
      let candidateRecord: SignedRecord<unknown> | null | undefined;
      try {
        if (sigFiles[kind]) {
          candidateRecord = await readPrivateJSON<SignedRecord<unknown>>(absPath(sigFiles[kind]), 16 * 1024 ** 2);
        } else if (options.collectSignature) {
          candidateRecord = await options.collectSignature({
            attemptId: activeAttemptId,
            kind,
            issuerDigest: state.issuerDigest,
            commitmentDigest: state.commitmentDigest,
            candidateDigest: candidateByKind[kind].digest,
            body: candidateByKind[kind].body,
          });
        }
      } catch {
        await recordFail("web2_provision_signature_invalid");
      }
      if (!candidateRecord) await recordFail("web2_provision_signature_required");
      try {
        const verified = verifyRecord(candidateRecord!, cfg.trust);
        assert.equal(canonical(verified), canonical(candidateByKind[kind].body), "web2_provision_signature_invalid");
        if (kind === "bootstrap") {
          await verifyWeb2BootstrapRelease(candidateRecord as SignedRecord<Web2BootstrapRelease>, cfg.trust, options.verificationScope);
        }
      } catch {
        await recordFail("web2_provision_signature_invalid");
      }
      await writeExclusiveJSON(join(attemptDir, `signed-${kind}.json`), candidateRecord);
      await writeExclusiveJSON(join(attemptDir, `end-${kind}.json`), {
        schema: "pirate.web2-provision-signing-event/1",
        attemptId: activeAttemptId,
        kind,
        phase: "end",
        at: Math.max(now(), startedAt),
        issuerDigest: state.issuerDigest,
        commitmentDigest: state.commitmentDigest,
        candidateDigest: candidateByKind[kind].digest,
        outcome: "signed",
        signedRecordDigest: canonicalDigest(candidateRecord),
      } satisfies SigningEventRecord);
      collected[kind] = candidateRecord!;
    }
  }

  // Abort any superseded unpaired starts from earlier attempts so no unresolved starts remain at publish
  for (const start of audit.incompleteStarts) {
    if (finalizedInterrupted.has(`${start.attemptId}:${start.kind}`)) continue;
    if (start.attemptId === activeAttemptId && missingKinds.includes(start.kind)) continue;
    const endPath = join(state.attemptsDir, start.attemptId, `end-${start.kind}.json`);
    if ((await readOptionalPrivateJSON(endPath)) === null) {
      await writeExclusiveJSON(endPath, {
        schema: "pirate.web2-provision-signing-event/1",
        attemptId: start.attemptId,
        kind: start.kind,
        phase: "end",
        at: Math.max(now(), start.at),
        issuerDigest: start.issuerDigest,
        commitmentDigest: start.commitmentDigest,
        candidateDigest: start.candidateDigest,
        outcome: "aborted",
        errorCode: "web2_provision_attempt_superseded",
      } satisfies SigningEventRecord);
    }
  }

  // Re-verify all signing start/end pairs (zero unresolved starts) and confirm bound temporary agent shutdown
  const finalAudit = await auditSigningPairs({
    provisionStateDirectory: cfg.directories.provisionStateDirectory,
    trust: cfg.trust,
    expectedIssuerDigest: state.issuerDigest,
    expectedCommitmentDigest: state.commitmentDigest,
    expectedCandidates: candidateByKind,
  });
  assert.equal(finalAudit.incompleteStarts.length, 0, "web2_provision_unresolved_signing_start");
  const tempTarget = resolveTemporaryAgentTarget(cfg, options.temporaryAgent);
  const temporaryAgentShutdown = tempTarget ? await confirmTemporaryAgentShutdown({ ...tempTarget, now }) : null;

  const bootstrapRecord = collected.bootstrap as SignedRecord<Web2BootstrapRelease>;
  const bindingPolicyRecord = collected["binding-policy"] as SignedRecord<Web2RuntimeBindingPolicy>;
  await verifyWeb2BootstrapRelease(bootstrapRecord, cfg.trust, options.verificationScope);

  if (cfg.firstGrant !== undefined) {
    const evidenceRecord = await readPrivateJSON<SignedRecord<FirstGrantBootstrapEvidence>>(
      absPath(cfg.firstGrant.evidenceFile, "web2_provision_first_grant_invalid"),
      256 * 1024,
    );
    const parsedPolicy = parsePolicyDocument(cfg.wizard.policy);
    const expectedCommunityId =
      bindingPolicyRecord.body.preassignedCommunityKey !== undefined
        ? (directoryInstanceId(
            parsedPolicy.deployment.chainId,
            sharedBytes32(bindingPolicyRecord.body.preassignedCommunityKey),
          ).toLowerCase() as `0x${string}`)
        : undefined;
    const verifiedEvidence = verifyFirstGrantBootstrapEvidence(evidenceRecord, cfg.trust, {
      installationId: cfg.installationId,
      attended: {
        managedInputsFile: cfg.managedInputsFile,
        inputsTrust: cfg.managedInputsTrust,
      },
      bindingPolicyDigest: canonicalDigest(bindingPolicyRecord),
      siteOrigin: bindingPolicyRecord.body.origin,
      publisher: address(bindingPolicyRecord.body.publisherCustody!.publisher),
      ...(expectedCommunityId ? { communityId: expectedCommunityId } : {}),
      allowedOrigins: bindingPolicyRecord.body.graph.allowedOrigins,
      policyWindow: {
        issuedAt: bindingPolicyRecord.body.issuedAt,
        expiresAt: bindingPolicyRecord.body.expiresAt,
      },
      now,
    });
    await ensurePrivateDir(absPath(cfg.firstGrant.stateDirectory, "web2_provision_first_grant_invalid"), true);
    assert(
      verifiedEvidence.serviceOrigin === cfg.firstGrant.serviceOrigin &&
        (verifiedEvidence.managedOrigin ?? verifiedEvidence.serviceOrigin) === cfg.firstGrant.managedOrigin &&
        verifiedEvidence.credentialSha256 === cfg.firstGrant.credentialSha256 &&
        verifiedEvidence.ownerWallet === address(cfg.wizard.controller!) &&
        verifiedEvidence.directory === address(parsedPolicy.deployment.directory) &&
        verifiedEvidence.publishingWindow.validFrom === cfg.firstGrant.publishingWindow.validFrom &&
        verifiedEvidence.publishingWindow.expiresAt === cfg.firstGrant.publishingWindow.expiresAt,
      "web2_provision_first_grant_invalid",
    );
  }

  const backendConfig = {
    schema: "pirate.production-web2-bootstrap/1" as const,
    installationId: cfg.installationId,
    controlDirectory: cfg.directories.controlDirectory,
    bootstrap: bootstrapRecord,
    trust: cfg.trust,
    bindingPolicy: bindingPolicyRecord,
    keyAuthenticationFile: cfg.keyAuthenticationFile,
    keyAgent: { socket: cfg.keyAgentSocket, web2SigningDirectory: cfg.directories.web2SigningDirectory },
    managedInputsFile: cfg.managedInputsFile,
    managedInputsTrust: cfg.managedInputsTrust,
    rpcTransportUrl: cfg.rpcTransportUrl,
    signingOrigin: cfg.signingOrigin,
    wizardDirectory: cfg.directories.wizardDirectory,
    media: cfg.roles.media,
    speech: cfg.roles.speech,
    dns: cfg.dns,
    canonicalIngress: { port: cfg.tls.canonicalIngressPort, caFile: cfg.tls.canonicalIngressCaFile },
    ...(cfg.ensMirrorAdmissionFile ? { ensMirrorAdmissionFile: cfg.ensMirrorAdmissionFile } : {}),
    ...(cfg.publisherMinimumWei !== undefined ? { publisherMinimumWei: cfg.publisherMinimumWei } : {}),
    ...(cfg.firstGrant !== undefined
      ? {
          firstGrant: {
            stateDirectory: cfg.firstGrant.stateDirectory,
            serviceOrigin: cfg.firstGrant.serviceOrigin,
            managedOrigin: cfg.firstGrant.managedOrigin,
            credentialSha256: cfg.firstGrant.credentialSha256,
            publishingWindow: cfg.firstGrant.publishingWindow,
          },
        }
      : {}),
    wizard: cfg.wizard,
  };
  await validateProductionWeb2BootstrapConfiguration(backendConfig);

  const runtimeProfilePath = join(cfg.directories.serviceDirectory, "web2-runtime-profile.json");
  const localInstallationPath = join(cfg.directories.serviceDirectory, "web2-local-installation.json");
  const localInstallationConfig = {
    schema: "pirate.web2-local-installation/1" as const,
    release: bootstrapRecord,
    trust: cfg.trust,
    runtimeProfileFile: runtimeProfilePath,
  };

  // Stage the deterministic private descriptor only after both signature checks.
  // Existing policies produce exactly the previous receipt, paths and files.
  const beePack = bindingPolicyRecord.body.liveClient
    ? packSignedBee(bindingPolicyRecord, cfg.trust, state.bindingPolicyCandidateDigest, now())
    : undefined;
  const beePath = join(cfg.directories.provisionStateDirectory, "bee-client-pack.json");
  const beeStatus = beePack ? await writeOrReusePrivateJSON(beePath, beePack) : undefined;
  const backendStatus = await writeOrReusePrivateJSON(state.backendPath, backendConfig);
  const runtimeStatus = await writeOrReusePrivateJSON(runtimeProfilePath, state.runtimeProfileBody);
  const bootStatus = await writeOrReusePrivateJSON(localInstallationPath, localInstallationConfig);
  const bootCommand = await resolveWeb2ServiceBootCommand(localInstallationPath, process.env, options.verificationScope);
  const systemdUnit =
    cfg.systemd && state.systemdSpec
      ? await emitAndCheckSystemdSystemUnit({
          installationId: cfg.installationId,
          provisionStateDirectory: cfg.directories.provisionStateDirectory,
          config: cfg.systemd,
          execStart: state.systemdSpec.execStart,
          dockerSocketGid: state.dockerSocketGid,
          runtimeDirectory: state.unitRuntimeDirectory,
          previousUnit: state.previousUnit,
          writePrivateUnit: true,
        })
      : null;

  // Persist strictly stable receipt (no per-run statuses, timestamps, or optional
  // caller-supplied priorCommitment) so idempotent retries reuse it cleanly.
  const receiptPath = join(cfg.directories.provisionStateDirectory, `provision-receipt-${state.commitmentDigest}.json`);
  const stableReceipt = {
    schema: "pirate.web2-host-provision-receipt/1" as const,
    installationId: cfg.installationId,
    issuerDigest: state.issuerDigest,
    commitmentDigest: state.commitmentDigest,
    bootstrapRecordDigest: canonicalDigest(bootstrapRecord),
    bindingPolicyRecordDigest: canonicalDigest(bindingPolicyRecord),
    ...(beePack ? { beePackDigest: canonicalDigest(beePack) } : {}),
    bootArtifactDigest: bootCommand.artifactDigest,
    systemdUnitSha256: systemdUnit?.unitSha256 ?? null,
    temporaryAgentSocket: temporaryAgentShutdown?.socket ?? null,
  };
  const receiptStatus = await writeOrReusePrivateJSON(receiptPath, stableReceipt);

  return {
    action,
    receipt: stableReceipt,
    readiness: computeReadiness(systemdUnit, temporaryAgentShutdown, false),
    diagnostics: {
      priorCommitment: cfg.priorCommitment ?? null,
      reusedSignatures: Object.keys(reusableSignatures),
      files: {
        ...(beeStatus ? { beePack: beeStatus } : {}),
        backend: backendStatus,
        runtimeProfile: runtimeStatus,
        localInstallation: bootStatus,
        receipt: receiptStatus,
      },
      signingPairs: finalAudit.pairs,
      temporaryAgentShutdown,
      systemdUnit,
      paths: {
        ...(beePack ? { beePack: beePath } : {}),
        backend: state.backendPath,
        runtimeProfile: runtimeProfilePath,
        localInstallation: localInstallationPath,
        receipt: receiptPath,
      },
    },
  };
}
