/** Offline Linux Web2 upgrade candidate preparation and reproducible-build
 * verification. Verifies the existing installation boot entry, either an external
 * independent release approval with paired reproducible build archives (without
 * extraction) or one shipped release under its digest, lockfiles, policy/mount/feature continuity, append-only SQLite
 * schema equivalence, and legacy activation vs successor signing admission
 * lineage before emitting reviewable diff, signing request, immutable plan
 * digest, and a private Web2UpgradeOperationConfiguration JSON. */
import assert from "node:assert/strict";
import { requireLiveGraph, selectsPaidLive, type Web2LiveOptIn } from "./web2-live-release.ts";
import { parseWeb2GiveUpLiveTransition, type Web2GiveUpLiveTransition } from "./web2-live-paid-state.ts";
import { knownBackendConfigurationKeys } from "./web2-backend-configuration.ts";
import { policySpeechUnits, requireMaintenanceGraph, requireMaintenanceContinuity, speechRaiseKeys, speechRaises, type SpeechRaises, type Web2MaintenanceTransition } from "./web2-maintenance-transition.ts";
import { verifyWeb2DrawingKeySelection } from "./web2-drawing-key.ts";
import { requireDockerBinaryContinuity, type Web2DockerBinaryTransition } from "./web2-docker-transition.ts";
import { verifyBeeShipment, verifyBeeSuccessor } from "./web2-bee-shipment.ts";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { Hex } from "viem";
import { canonical, exact, insist, object } from "../../packages/community/common.ts";
import { parsePolicyDocument } from "../../packages/community/hosted-enrollment.ts";
import {
  parseInstallationPlanCommitment,
  type Web2InstallationPlanCommitment,
} from "../../packages/community/web2-installation-commitment.ts";
import { web2PrivatePracticeActivationBody } from "../../packages/community/web2-private-practice-activation.ts";
import { web2PublishingActivationBody } from "../../packages/community/web2-publishing-activation.ts";
import { hash, privateDirectory, privateFile, syncDirectory } from "./backend-state.ts";
import {
  assertIndependentTrustAnchors,
  canonicalDigest,
  canonicalPublicKeyIdentity,
  readPrivateJSON,
  readPrivateText,
  verifyRecord,
  type SignedRecord,
  type TrustAnchor,
} from "./installed-records.ts";
import {
  installedExecutionPaths,
  type Web2BootstrapRelease,
} from "./installed-release.ts";
import type { InstalledContainer } from "./local-target-controller.ts";
import type { Web2SigningAdmission } from "./managed-key-channel.ts";
import type { HnsRedirectTls } from "./hns-redirect-entrance.ts";
import { publicIngressFrom } from "./public-ingress.ts";
import { verifySharedBinding } from "./shared-ingress.ts";
import { readUpgradeEnsPage, requireFirstEnsPublishContinuity, reviewEnsPageChange, type EnsPageRequest } from "./web2-upgrade-names.ts";
import {
  validateAppendOnlyMigrationTransition,
  type MigrationPlanEntry,
} from "./web2-append-only-migrations.ts";
import { verifyAppendOnlySchemaEquivalence } from "./web2-append-only-backup.ts";
import {
  listenerFilesMatch,
  normalizeWeb2BuildInputs,
  type Web2BuildInputs,
} from "./web2-build-inputs.ts";
import { defaultOwnerWindowMs } from "./web2-host-provision.ts";
import {
  selectWeb2PrivateDance,
  validateWeb2SchemaPlan,
  type Web2SchemaPlan,
} from "./web2-initialization.ts";
import type { Web2LaunchConfiguration } from "./web2-launch.ts";
import {
  drawingSenderContinues,
  web2PrivatePracticeRevisionBinding,
  type Web2PrivatePracticePolicySelection,
} from "./web2-private-practice-release.ts";
import type {
  Web2HostAdmission,
  Web2InstallPlan,
} from "./web2-profile-authority.ts";
import { assertNoInProgressRenewalOrActivationRestart } from "./web2-renewal-upgrade.ts";
import {
  optionalWeb2Record,
  optionalWeb2RestoreRecord,
  validateWeb2SuccessorFeatures,
  web2TargetDigest,
  type Web2RuntimeBindingPolicy,
} from "./web2-runtime-binding.ts";
import { resolveWeb2ServiceBootCommand } from "./web2-service-boot.ts";
import type { Web2LocalInstallationConfiguration } from "./web2-service.ts";
import {
  assertNoInProgressWeb2Upgrade,
  deriveWeb2SuccessorInputs,
  extractConfiguredMirrors,
  insistPolicyInstallation,
  isKnownLegacy17KeyCompatibleBootstrapRelease,
  readPreservedCollector,
  readVerifiedCompletedWeb2Upgrade,
  requireCollectorLaunch,
  requireDiscussionMigration,
  requireDiscussionUpgrade,
  verifyOperatorSigner,
  type Web2ServiceSpeechKeyReference,
  type Web2UpgradeReadbackExpectation,
} from "./web2-state-preserving-upgrade.ts";
import { checkAddedTelegramStorage, validateWeb2TelegramPolicy, type Web2TelegramOptIn } from "./web2-telegram-release.ts";
import { checkTelegramSelection, type TelegramExpectation } from "./web2-upgrade-telegram.ts";
import { checkShippedArchive, readShippedRelease, type Web2ShippedRelease } from "./web2-upgrade-release.ts";
import type { Web2UpgradeOperationConfiguration } from "./web2-upgrade-cli.ts";

const RESERVED_OWNER_BINDING_NAMES = new Set([
  "COMMUNITY_NAME",
  "PLAN_ID",
  "OWNER_GRANT_JSON",
  "OWNER_AUTHORIZATION_JSON",
  "WEB2_PUBLISHING_ATTACHMENT_SHA256",
  "WEB2_PUBLISHING_ATTACHMENT_JSON",
  "WEB2_PUBLISHING_SELECTION_SHA256",
  "OWNER_GRANT_ADMISSION_REFERENCE",
  "NATIVE_APPLICATION_ORIGINAL_JSON",
  "NATIVE_APPLICATION_UPGRADE_JSON",
  "NATIVE_READBACK_KEY",
]);

const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_IN_MEMORY_JSON_BYTES = 16 * 1024 ** 2;

export interface Web2ApprovedReleaseRecord {
  schema: "pirate.web2-approved-release/1";
  releaseId: string;
  profile: "web2-first-song/1";
  sourceHead: string;
  sourceTree: string;
  imageId: string;
  installedReleaseRoot: string;
  targetDigest: string;
  parametersDigest: string;
  /** Required only for an already shipped client on a distinct successor. */
  beeShipmentSha256?: string;
  requiredControllerSigner: string;
  artifactDigest: Hex;
  sourceDigest: Hex;
  fileModesDigest: string;
  lockfiles: {
    root: string;
    web: string;
    communityWizard: string;
  };
  migrationPlanSha256: string;
  web2SchemaOverlays: ReadonlyArray<{ name: string; sha256: string }>;
  scope: {
    installationId?: string;
    origin?: string;
    communityId?: string;
    allowedPriorSourceHeads?: readonly string[];
    minPriorGeneration?: number;
    maxPriorGeneration?: number;
    allowAppendOnlyMigrations: boolean;
    allowedMigrationProfileIds?: readonly string[];
  };
  issuedAt: number;
  restartDeadlineAt: number;
}

export interface Web2CandidateBuildBundle {
  buildInputsFile: string;
  builtArtifactsFile: string;
  archiveFile: string;
  lockfiles: {
    web: string;
    communityWizard: string;
  };
}

/** A release approved for one server, with both of its builds. */
export interface Web2ApprovedBuilds {
  approval: {
    recordFile: string;
    trustFile: string;
    expectedTrustPublicKeySha256?: string;
  };
  primaryBuild: Web2CandidateBuildBundle;
  pairedBuild: Web2CandidateBuildBundle;
  release?: undefined;
}

/** A shipped release under its digest. It changes only the version. */
export interface Web2ShippedBuild {
  release: Web2ShippedRelease;
  approval?: undefined;
  primaryBuild?: undefined;
  pairedBuild?: undefined;
}

export type Web2UpgradePrepareConfiguration = (Web2ApprovedBuilds | Web2ShippedBuild) & {
  schema: "pirate.linux-web2-upgrade-prepare/1";
  serviceConfigurationFile: string;
  candidate: {
    installedReleaseRoot: string;
    imageId: string;
    successorContainers: ReadonlyArray<{
      key: string;
      name: string;
      configurationDigest: string;
      argv?: string[];
      extraRoles?: readonly string[];
      extraMounts?: InstalledContainer["mounts"];
    }>;
    mirrors?: readonly string[];
    privatePractice?: Web2PrivatePracticePolicySelection;
    extraStateRoots?: Record<string, string>;
    maintenanceIntervalSeconds?: 60;
    /** Reviewed SHA-256 of the new Docker client. Omit it to keep the installed one. */
    dockerSha256?: string;
    live?: Web2LiveOptIn;
    /** Adds the Wizard's Telegram step to an installation without it. Its
     * folder is always `<state>/data/telegram`. */
    telegram?: Web2TelegramOptIn;
    /** Adds a Handshake name to a site without one. */
    hnsRedirect?: HnsRedirectTls;
    /** Adds an ENS name to a site without one: the signed admission of the page
     * in this release, and the SHA-256 of its bytes. The page joins the mirrors. */
    ensMirrorAdmission?: { file: string; sha256: string };
    ensPageChange?: EnsPageRequest;
    /** One-attempt owner commitment to give up one blocking Live on a proven-down site. */
    giveUpLive?: Web2GiveUpLiveTransition;
    issuedAt: number;
    expiresAt?: number;
    serviceSpeech?: Web2ServiceSpeechKeyReference;
    readback?: Web2UpgradeReadbackExpectation;
    expectedTelegram?: TelegramExpectation;
    signingAdmissionPaths?: {
      bootstrapFile: string;
      bindingPolicyFile: string;
    };
  } & SpeechRaises;
  signingAdmissionsFile?: string;
  signedInputs?: {
    successorBootstrapFile?: string;
    successorPolicyFile?: string;
    controllerApprovalFile?: string;
  };
  outputs: {
    outputDirectory: string;
  };
};

/** Names the raised speech units only when this upgrade sets them. */
export interface Web2UpgradeReviewDiff extends SpeechRaises {
  maintenanceTransition?: Web2MaintenanceTransition;
  dockerBinaryTransition?: Web2DockerBinaryTransition;
  livePolicyDigest?: string;
  giveUpLive?: Web2GiveUpLiveTransition;
  /** Present only when this upgrade adds Telegram. */
  addedTelegram?: Web2RuntimeBindingPolicy["telegram"];
  /** Present only when this upgrade adds a name. */
  addedNames?: { hns?: string; ens?: string };
  ensPageChange?: Web2RuntimeBindingPolicy["target"]["ensPageChange"];
  schema: "pirate.linux-web2-upgrade-review-diff/1";
  planDigest: string;
  installationId: string;
  origin: string;
  releaseId: string;
  generation: {
    originalPlan: number;
    prior: number;
    target: number;
  };
  source: {
    priorHead: string;
    targetHead: string;
    priorTree: string;
    targetTree: string;
  };
  releaseRoot: {
    prior: string;
    target: string;
  };
  imageId: {
    prior: string;
    target: string;
  };
  files: {
    addedCount: number;
    removedCount: number;
    changedCount: number;
    unchangedCount: number;
    sampleAdded: string[];
    sampleRemoved: string[];
    sampleChanged: string[];
  };
  lockfiles: {
    root: string;
    web: string;
    communityWizard: string;
  };
  containers: Array<{
    key: string;
    priorName: string;
    targetName: string;
    priorImageId: string;
    targetImageId: string;
    addedRoles: string[];
    addedMountCount: number;
  }>;
  migrationTransition: {
    mode: "same_schema" | "append_only";
    profileId: string | null;
    priorCount: number;
    successorCount: number;
    appendedMigrations: Array<{ name: string; sha256: string }>;
    schemaEquivalenceVerified: boolean;
    overlayDigests: Array<{ name: string; sha256: string }>;
  };
  reproducibleBuild: {
    rawInventorySha256Identical: boolean;
    normalizedBuildInputsIdentical: boolean;
    normalizedBuildInputsDigest: string;
    archiveContentsIdentical: boolean;
    archiveModesIdentical: boolean;
    fileModesDigest: string;
    primaryArchiveSha256: string;
    pairedArchiveSha256: string;
  };
  signingAdmissions: {
    verified: boolean;
    successorGeneration: number;
    legacyActivationGeneration: number;
  };
  approval?: {
    releaseId: string;
    trustKeyId: string;
    trustPublicKeySha256: string;
    restartDeadlineAt: number;
  };
  release?: { shipmentSha256: string; restartDeadlineAt: number };
}

export interface Web2UpgradeSigningRequest {
  schema: "pirate.linux-web2-upgrade-signing-request/1";
  planDigest: string;
  installationId: string;
  targetDigest: string;
  requiredSigners: {
    hostIssuer: { keyId: string; spkiSha256: string };
    controller: { address: string; chainId: number; verifyingContract: string };
    /** Absent for a shipped release, which its digest names instead. */
    releaseApproval?: { keyId: string; spkiSha256: string };
  };
  shipmentSha256?: string;
  successorBootstrapBody: Web2BootstrapRelease;
  successorPolicyBody: Web2RuntimeBindingPolicy;
  unsignedControllerCommitment: Omit<
    Web2InstallationPlanCommitment,
    "schema" | "controllerSignature"
  >;
  controllerCommitmentTypedData: ReturnType<
    typeof deriveWeb2SuccessorInputs
  >["controllerCommitmentTypedData"];
  expectedSigningAdmissions: Web2SigningAdmission[];
}

export interface Web2UpgradePrepareOutcome {
  schema: "pirate.linux-web2-upgrade-prepare-summary/1";
  planDigest: string;
  installationId: string;
  priorGeneration: number;
  targetGeneration: number;
  allSignaturesSupplied: boolean;
  missingSignatures: Array<
    "successorBootstrap" | "successorPolicy" | "controllerApproval"
  >;
  controllerSignatureVerification:
    | "not_supplied"
    | "deferred_to_runner_chain_authority";
  reproducibleBuild: {
    rawInventorySha256Identical: boolean;
    normalizedBuildInputsIdentical: boolean;
    archiveContentsIdentical: boolean;
    archiveModesIdentical: boolean;
  };
  outputPaths: {
    reviewDiffFile: string;
    signingRequestFile: string;
    operationConfigFile: string;
    planSummaryFile: string;
  };
}

interface BuiltArtifactsDocument {
  releaseSchema: "pirate.complete-linux-web2-release/1" | "pirate.complete-linux-release/1";
  files: Record<string, string>;
  sourceHashes: Record<string, string>;
  execution: Web2BootstrapRelease["execution"];
  output: string;
  inventorySha256: string;
  dockerExecuted: boolean;
  qualification: string;
}

interface MigrationPlanFile {
  schema: "pirate.linux-migration-plan/1";
  qualificationOnly: true;
  releaseSha256: string;
  migrations: MigrationPlanEntry[];
  web2Schema: Web2SchemaPlan;
}

interface InspectedArchive {
  archiveSha256: string;
  files: Record<string, string>;
  fileModes: Record<string, string>;
  migrationPlanBytes: Buffer;
}

function assertNormalizedAbsolutePath(value: unknown, code: string): string {
  insist(
    typeof value === "string" &&
      isAbsolute(value) &&
      normalize(value) === value &&
      value !== "/",
    code,
    400,
  );
  return value;
}

function assertHex64(value: unknown, code: string): string {
  insist(typeof value === "string" && /^[a-f0-9]{64}$/.test(value), code, 400);
  return value;
}

function assertBytes32(value: unknown, code: string): Hex {
  insist(typeof value === "string" && /^0x[a-f0-9]{64}$/.test(value), code, 400);
  return value as Hex;
}

function assertAddress(value: unknown, code: string): string {
  insist(typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value), code, 400);
  return value;
}

function screenNoSecrets(value: unknown, code: string) {
  const text = JSON.stringify(value, function (this: unknown, key, val: unknown) {
    if (
      (key === "files" || key === "sourceHashes") &&
      val !== null &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      return Object.values(val);
    }
    if (key === "sessionCookieFile" && typeof val === "string") {
      return "<redacted-private-path>";
    }
    return val;
  });
  insist(
    !/fixtureIssuerKey|issuerPrivateKey|privateKey/i.test(text),
    code,
    400,
  );
  insist(
    !/\bsessionCookie\b|sessionSecret|sessionToken|pirate_session/i.test(text),
    code,
    400,
  );
}

async function readPrivateBytes(
  path: string,
  maxBytes = MAX_IN_MEMORY_JSON_BYTES,
): Promise<Buffer> {
  const file = await privateFile(path, maxBytes);
  try {
    const a = await file.stat({ bigint: true });
    const bytes = await file.readFile();
    const b = await file.stat({ bigint: true });
    insist(
      a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs,
      "web2_prepare_input_changed_during_read",
      409,
    );
    return bytes;
  } finally {
    await file.close();
  }
}

async function ensureFreshPrivateOutputDirectory(dir: string) {
  assertNormalizedAbsolutePath(dir, "web2_prepare_output_directory_invalid");
  await privateDirectory(dirname(dir));
  try {
    await mkdir(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      insist(false, "web2_prepare_output_directory_exists", 409);
    }
    throw error;
  }
  await chmod(dir, 0o700);
  await privateDirectory(dir);
}

async function writePrivateExclusiveJSON(
  directory: string,
  filename: string,
  value: unknown,
): Promise<string> {
  screenNoSecrets(value, "web2_prepare_output_secret_refused");
  const targetPath = join(directory, filename);
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n", "utf8");
  const handle = await open(
    targetPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncDirectory(directory);
  return targetPath;
}

function parseOctalField(buf: Buffer, start: number, end: number): number {
  const raw = buf.subarray(start, end).toString("ascii").replace(/\0.*$/, "").trim();
  if (!raw) return 0;
  insist(/^[0-7]+$/.test(raw), "web2_prepare_archive_header_invalid", 400);
  return Number.parseInt(raw, 8);
}

function verifyTarHeaderChecksum(header: Buffer): void {
  const stored = parseOctalField(header, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  }
  insist(sum === stored, "web2_prepare_archive_checksum_invalid", 400);
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  let idx = 0;
  while (idx < data.length) {
    const space = data.indexOf(0x20, idx);
    insist(space > idx, "web2_prepare_archive_pax_invalid", 400);
    const lenText = data.subarray(idx, space).toString("ascii");
    insist(/^[1-9][0-9]*$/.test(lenText), "web2_prepare_archive_pax_invalid", 400);
    const byteLen = Number.parseInt(lenText, 10);
    insist(
      Number.isSafeInteger(byteLen) &&
        byteLen > space - idx + 2 &&
        idx + byteLen <= data.length &&
        data[idx + byteLen - 1] === 0x0a,
      "web2_prepare_archive_pax_invalid",
      400,
    );
    const body = data.subarray(space + 1, idx + byteLen - 1).toString("utf8");
    const eq = body.indexOf("=");
    insist(eq > 0, "web2_prepare_archive_pax_invalid", 400);
    result[body.slice(0, eq)] = body.slice(eq + 1);
    idx += byteLen;
  }
  return result;
}

/** Stream-inspect a tar or tar.gz archive in memory without extracting any file
 * to disk. Computes exact per-file SHA-256 digests and POSIX modes while
 * rejecting symlinks, hardlinks, path traversal, and non-regular entries. */
async function inspectTarArchiveWithoutExtraction(
  archivePath: string,
): Promise<InspectedArchive> {
  assertNormalizedAbsolutePath(archivePath, "web2_prepare_archive_path_invalid");
  const file = await privateFile(archivePath, MAX_ARCHIVE_BYTES);
  const rawHash = createHash("sha256");
  const rawEntries = new Map<string, { sha256: string; mode: string }>();
  const migrationPlanCandidates = new Map<string, Buffer>();

  try {
    const stBefore = await file.stat({ bigint: true });
    const magic = Buffer.alloc(2);
    const { bytesRead } = await file.read(magic, 0, 2, 0);
    insist(bytesRead === 2, "web2_prepare_archive_too_small", 400);
    const isGzip = magic[0] === 0x1f && magic[1] === 0x8b;

    const rawStream = file.createReadStream({ start: 0, autoClose: false });
    rawStream.on("data", (chunk: Buffer | string) => {
      rawHash.update(chunk);
    });
    const tarStream: Readable = isGzip
      ? rawStream.pipe(createGunzip())
      : rawStream;

    let buffer: Buffer = Buffer.alloc(0);
    let expandedBytes = 0;
    let state: "header" | "body" | "pad" = "header";
    let remaining = 0;
    let padRemaining = 0;
    let currentType = "";
    let currentPath = "";
    let currentMode = "";
    let currentHash: ReturnType<typeof createHash> | undefined;
    let currentCapture: Buffer[] | undefined;
    let currentCaptureBytes = 0;
    let pendingPax: Record<string, string> | undefined;
    let pendingGnuLongName: string | undefined;
    let zeroBlocks = 0;

    const validateSafeTarPath = (raw: string, allowTrailingSlash: boolean): string => {
      let cleaned = raw;
      if (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
      if (allowTrailingSlash) {
        while (cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
      }
      insist(
        cleaned.length > 0 &&
          !cleaned.startsWith("/") &&
          !cleaned.includes("\0") &&
          cleaned
            .split("/")
            .every((seg) => seg.length > 0 && seg !== "." && seg !== ".."),
        "web2_prepare_archive_path_unsafe",
        400,
      );
      return cleaned;
    };

    const processChunk = (chunk: Buffer) => {
      expandedBytes += chunk.length;
      insist(
        expandedBytes <= MAX_ARCHIVE_EXPANDED_BYTES,
        "web2_prepare_archive_expanded_size_exceeded",
        400,
      );
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length > 0) {
        if (state === "header") {
          if (buffer.length < 512) break;
          const header = buffer.subarray(0, 512);
          buffer = buffer.subarray(512);
          if (header.every((b: number) => b === 0)) {
            insist(
              pendingPax === undefined && pendingGnuLongName === undefined,
              "web2_prepare_archive_dangling_metadata",
              400,
            );
            zeroBlocks++;
            continue;
          }
          insist(zeroBlocks === 0, "web2_prepare_archive_trailing_data", 400);
          verifyTarHeaderChecksum(header);
          const nameRaw = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
          const prefixRaw = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
          const ustarPath = prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw;
          const mode = parseOctalField(header, 100, 108);
          let size = parseOctalField(header, 124, 136);
          const typeflag = header.subarray(156, 157).toString("ascii") || "0";

          if (typeflag === "x") {
            currentType = "x";
            remaining = size;
            padRemaining = (512 - (size % 512)) % 512;
            currentCapture = [];
            currentCaptureBytes = 0;
            state = remaining > 0 ? "body" : padRemaining > 0 ? "pad" : "header";
            continue;
          }
          if (typeflag === "L") {
            currentType = "L";
            remaining = size;
            padRemaining = (512 - (size % 512)) % 512;
            currentCapture = [];
            currentCaptureBytes = 0;
            state = remaining > 0 ? "body" : padRemaining > 0 ? "pad" : "header";
            continue;
          }

          const rawEntryPath = pendingPax?.path ?? pendingGnuLongName ?? ustarPath;
          if (pendingPax?.size !== undefined) {
            const paxSize = Number.parseInt(pendingPax.size, 10);
            insist(Number.isSafeInteger(paxSize) && paxSize >= 0, "web2_prepare_archive_pax_invalid", 400);
            size = paxSize;
          }
          pendingPax = undefined;
          pendingGnuLongName = undefined;

          if (typeflag === "5") {
            // Validate directory path and immutable mode 0555 before skipping.
            if (rawEntryPath !== "./" && rawEntryPath !== ".") {
              validateSafeTarPath(rawEntryPath, true);
            }
            insist(size === 0, "web2_prepare_archive_directory_size_nonzero", 400);
            insist(
              !(mode & 0o7000) && !(mode & 0o222) && (mode & 0o777) === 0o555,
              "web2_prepare_archive_mode_unsafe",
              400,
            );
            continue;
          }
          insist(
            typeflag === "0" || typeflag === "\0",
            "web2_prepare_archive_entry_unsupported",
            400,
          );
          const entryPath = validateSafeTarPath(rawEntryPath, false);
          insist(
            !(mode & 0o7000) && !(mode & 0o222),
            "web2_prepare_archive_mode_unsafe",
            400,
          );
          insist(!rawEntries.has(entryPath), "web2_prepare_archive_duplicate_path", 400);

          currentType = "0";
          currentPath = entryPath;
          currentMode = (mode & 0o7777).toString(8).padStart(4, "0");
          currentHash = createHash("sha256");
          const segments = entryPath.split("/");
          const isTopLevelMigrationPlan =
            (segments.length === 1 && segments[0] === "migration-plan.json") ||
            (segments.length === 2 && segments[1] === "migration-plan.json");
          currentCapture = isTopLevelMigrationPlan ? [] : undefined;
          currentCaptureBytes = 0;
          remaining = size;
          padRemaining = (512 - (size % 512)) % 512;

          if (remaining === 0) {
            rawEntries.set(currentPath, {
              sha256: currentHash.digest("hex"),
              mode: currentMode,
            });
            if (currentCapture) {
              migrationPlanCandidates.set(currentPath, Buffer.alloc(0));
            }
            state = padRemaining > 0 ? "pad" : "header";
          } else {
            state = "body";
          }
        } else if (state === "body") {
          const take = Math.min(remaining, buffer.length);
          const slice = buffer.subarray(0, take);
          buffer = buffer.subarray(take);
          remaining -= take;

          if (currentType === "0") {
            currentHash!.update(slice);
            if (currentCapture) {
              currentCaptureBytes += slice.length;
              insist(
                currentCaptureBytes <= MAX_IN_MEMORY_JSON_BYTES,
                "web2_prepare_archive_migration_plan_too_large",
                400,
              );
              currentCapture.push(Buffer.from(slice));
            }
          } else {
            currentCaptureBytes += slice.length;
            insist(currentCaptureBytes <= 65536, "web2_prepare_archive_pax_too_large", 400);
            currentCapture!.push(Buffer.from(slice));
          }

          if (remaining === 0) {
            if (currentType === "0") {
              rawEntries.set(currentPath, {
                sha256: currentHash!.digest("hex"),
                mode: currentMode,
              });
              if (currentCapture) {
                migrationPlanCandidates.set(
                  currentPath,
                  Buffer.concat(currentCapture),
                );
              }
            } else if (currentType === "x") {
              pendingPax = parsePaxRecords(Buffer.concat(currentCapture!));
            } else if (currentType === "L") {
              pendingGnuLongName = Buffer.concat(currentCapture!)
                .toString("utf8")
                .replace(/\0+$/, "");
            }
            currentCapture = undefined;
            state = padRemaining > 0 ? "pad" : "header";
          }
        } else {
          const skip = Math.min(padRemaining, buffer.length);
          buffer = buffer.subarray(skip);
          padRemaining -= skip;
          if (padRemaining === 0) state = "header";
        }
      }
    };

    for await (const chunk of tarStream) {
      processChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    insist(
      pendingPax === undefined && pendingGnuLongName === undefined,
      "web2_prepare_archive_dangling_metadata",
      400,
    );
    insist(
      zeroBlocks >= 2,
      "web2_prepare_archive_missing_eof_blocks",
      400,
    );
    insist(
      state === "header" && buffer.length === 0 && rawEntries.size > 0,
      "web2_prepare_archive_truncated",
      400,
    );
    const stAfter = await file.stat({ bigint: true });
    insist(
      stBefore.dev === stAfter.dev &&
        stBefore.ino === stAfter.ino &&
        stBefore.size === stAfter.size &&
        stBefore.mtimeNs === stAfter.mtimeNs &&
        stBefore.ctimeNs === stAfter.ctimeNs,
      "web2_prepare_archive_changed_during_read",
      409,
    );
  } finally {
    await file.close();
  }

  // Strip an optional consistent single top-level directory prefix (e.g. "release/").
  const allRawPaths = [...rawEntries.keys()].sort();
  let topPrefix = "";
  const firstSlash = allRawPaths[0]!.indexOf("/");
  if (firstSlash > 0) {
    const candidatePrefix = allRawPaths[0]!.slice(0, firstSlash + 1);
    const hasTopLevelMigrationPlan = allRawPaths.includes("migration-plan.json");
    if (
      !hasTopLevelMigrationPlan &&
      allRawPaths.every((p) => p.startsWith(candidatePrefix))
    ) {
      topPrefix = candidatePrefix;
    }
  }

  const files: Record<string, string> = Object.create(null);
  const fileModes: Record<string, string> = Object.create(null);
  for (const rawPath of allRawPaths) {
    const normalizedPath = topPrefix ? rawPath.slice(topPrefix.length) : rawPath;
    insist(normalizedPath.length > 0, "web2_prepare_archive_path_unsafe", 400);
    const entry = rawEntries.get(rawPath)!;
    const numericMode = Number.parseInt(entry.mode, 8);
    // Enforce exact release-tree-modes.ts contract: source/backend.ts=0400,
    // executables=0555, all other regular files=0444, never writable.
    const expectedMode =
      (numericMode & 0o111) !== 0
        ? 0o555
        : normalizedPath === "source/backend.ts"
          ? 0o400
          : 0o444;
    insist(
      (numericMode & 0o7777) === expectedMode,
      "web2_prepare_archive_mode_unsafe",
      400,
    );
    files[normalizedPath] = entry.sha256;
    fileModes[normalizedPath] = entry.mode;
  }
  insist(
    fileModes["toolchain/node"] === "0555" && fileModes["workerd"] === "0555",
    "web2_prepare_archive_executable_required",
    409,
  );

  const expectedMigrationRaw = topPrefix
    ? `${topPrefix}migration-plan.json`
    : "migration-plan.json";
  const migrationPlanBytes = migrationPlanCandidates.get(expectedMigrationRaw);
  insist(
    migrationPlanBytes !== undefined,
    "web2_prepare_archive_migration_plan_missing",
    400,
  );

  return {
    archiveSha256: rawHash.digest("hex"),
    files,
    fileModes,
    migrationPlanBytes,
  };
}

function parseMigrationPlanDocument(
  bytes: Buffer,
  expectedSha256: string,
): MigrationPlanFile {
  insist(
    hash(bytes) === expectedSha256,
    "web2_prepare_migration_plan_digest_mismatch",
    409,
  );
  const plan = JSON.parse(bytes.toString("utf8")) as MigrationPlanFile;
  insist(
    plan?.schema === "pirate.linux-migration-plan/1" &&
      plan.qualificationOnly === true &&
      typeof plan.releaseSha256 === "string" &&
      /^[a-f0-9]{64}$/.test(plan.releaseSha256) &&
      Array.isArray(plan.migrations) &&
      plan.migrations.length > 0 &&
      plan.web2Schema?.schema === "pirate.linux-web2-schema/1",
    "web2_prepare_migration_plan_invalid",
    409,
  );
  return plan;
}

async function readVerifiedPriorMigrationPlan(
  path: string,
  expectedSha256: string,
): Promise<MigrationPlanFile> {
  insist(
    (await realpath(path)) === path,
    "web2_prepare_prior_migration_plan_symlink_refused",
    409,
  );
  const bytes = await readFile(path);
  insist(
    bytes.length <= MAX_IN_MEMORY_JSON_BYTES,
    "web2_prepare_migration_plan_too_large",
    409,
  );
  return parseMigrationPlanDocument(bytes, expectedSha256);
}

function parseApprovedReleaseRecord(raw: unknown): Web2ApprovedReleaseRecord {
  const row = object(raw);
  exact(row, [
    "schema",
    "releaseId",
    "profile",
    "sourceHead",
    "sourceTree",
    "imageId",
    "installedReleaseRoot",
    "targetDigest",
    "parametersDigest",
    ...(Object.hasOwn(row, "beeShipmentSha256") ? ["beeShipmentSha256"] : []),
    "requiredControllerSigner",
    "artifactDigest",
    "sourceDigest",
    "fileModesDigest",
    "lockfiles",
    "migrationPlanSha256",
    "web2SchemaOverlays",
    "scope",
    "issuedAt",
    "restartDeadlineAt",
  ]);
  insist(
    row.schema === "pirate.web2-approved-release/1" &&
      typeof row.releaseId === "string" &&
      row.releaseId.length > 0 &&
      row.releaseId.length <= 128 &&
      row.profile === "web2-first-song/1" &&
      typeof row.sourceHead === "string" &&
      /^[a-f0-9]{40}$/.test(row.sourceHead) &&
      typeof row.sourceTree === "string" &&
      /^[a-f0-9]{40}$/.test(row.sourceTree) &&
      typeof row.imageId === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(row.imageId),
    "web2_prepare_approval_record_invalid",
    400,
  );
  assertNormalizedAbsolutePath(
    row.installedReleaseRoot,
    "web2_prepare_approval_record_invalid",
  );
  assertHex64(row.targetDigest, "web2_prepare_approval_record_invalid");
  assertHex64(row.parametersDigest, "web2_prepare_approval_record_invalid");
  if (Object.hasOwn(row, "beeShipmentSha256"))
    assertHex64(row.beeShipmentSha256, "web2_prepare_approval_record_invalid");
  assertAddress(
    row.requiredControllerSigner,
    "web2_prepare_approval_record_invalid",
  );
  assertBytes32(row.artifactDigest, "web2_prepare_approval_record_invalid");
  assertBytes32(row.sourceDigest, "web2_prepare_approval_record_invalid");
  assertHex64(row.fileModesDigest, "web2_prepare_approval_record_invalid");
  assertHex64(row.migrationPlanSha256, "web2_prepare_approval_record_invalid");

  const lockfiles = object(row.lockfiles);
  exact(lockfiles, ["root", "web", "communityWizard"]);
  assertHex64(lockfiles.root, "web2_prepare_approval_record_invalid");
  assertHex64(lockfiles.web, "web2_prepare_approval_record_invalid");
  assertHex64(lockfiles.communityWizard, "web2_prepare_approval_record_invalid");

  insist(
    Array.isArray(row.web2SchemaOverlays) && row.web2SchemaOverlays.length === 3,
    "web2_prepare_approval_record_invalid",
    400,
  );
  for (const overlay of row.web2SchemaOverlays) {
    const o = object(overlay);
    exact(o, ["name", "sha256"]);
    insist(typeof o.name === "string" && o.name.length > 0, "web2_prepare_approval_record_invalid", 400);
    assertHex64(o.sha256, "web2_prepare_approval_record_invalid");
  }

  const scope = object(row.scope);
  exact(scope, [
    ...(Object.hasOwn(scope, "installationId") ? ["installationId"] : []),
    ...(Object.hasOwn(scope, "origin") ? ["origin"] : []),
    ...(Object.hasOwn(scope, "communityId") ? ["communityId"] : []),
    ...(Object.hasOwn(scope, "allowedPriorSourceHeads")
      ? ["allowedPriorSourceHeads"]
      : []),
    ...(Object.hasOwn(scope, "minPriorGeneration") ? ["minPriorGeneration"] : []),
    ...(Object.hasOwn(scope, "maxPriorGeneration") ? ["maxPriorGeneration"] : []),
    "allowAppendOnlyMigrations",
    ...(Object.hasOwn(scope, "allowedMigrationProfileIds")
      ? ["allowedMigrationProfileIds"]
      : []),
  ]);
  if (scope.installationId !== undefined) {
    insist(
      typeof scope.installationId === "string" && scope.installationId.length > 0,
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  if (scope.origin !== undefined) {
    insist(
      typeof scope.origin === "string" && scope.origin.startsWith("https://"),
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  if (scope.communityId !== undefined) {
    assertBytes32(scope.communityId, "web2_prepare_approval_record_invalid");
  }
  if (scope.allowedPriorSourceHeads !== undefined) {
    insist(
      Array.isArray(scope.allowedPriorSourceHeads) &&
        scope.allowedPriorSourceHeads.length > 0 &&
        scope.allowedPriorSourceHeads.every(
          (h) => typeof h === "string" && /^[a-f0-9]{40}$/.test(h),
        ),
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  if (scope.minPriorGeneration !== undefined) {
    insist(
      typeof scope.minPriorGeneration === "number" &&
        Number.isSafeInteger(scope.minPriorGeneration) &&
        scope.minPriorGeneration > 0,
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  if (scope.maxPriorGeneration !== undefined) {
    insist(
      typeof scope.maxPriorGeneration === "number" &&
        Number.isSafeInteger(scope.maxPriorGeneration) &&
        scope.maxPriorGeneration > 0 &&
        (scope.minPriorGeneration === undefined ||
          scope.maxPriorGeneration >= (scope.minPriorGeneration as number)),
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  if (scope.allowedMigrationProfileIds !== undefined) {
    insist(
      Array.isArray(scope.allowedMigrationProfileIds) &&
        scope.allowedMigrationProfileIds.length > 0 &&
        scope.allowedMigrationProfileIds.every(
          (id) => typeof id === "string" && id.length > 0 && id.length <= 128,
        ),
      "web2_prepare_approval_record_invalid",
      400,
    );
  }
  insist(
    typeof scope.allowAppendOnlyMigrations === "boolean" &&
      Number.isSafeInteger(row.issuedAt) &&
      Number.isSafeInteger(row.restartDeadlineAt) &&
      (row.restartDeadlineAt as number) > (row.issuedAt as number),
    "web2_prepare_approval_record_invalid",
    400,
  );

  return row as unknown as Web2ApprovedReleaseRecord;
}

function validateReadbackExpectation(
  raw: unknown,
): Web2UpgradeReadbackExpectation {
  const row = object(raw);
  const allowed = [
    "expectedPostId",
    "expectedPostAudioRange",
    "expectedPostAudioRangeSha256",
    "sessionCookieFile",
    "expectedSessionAuthorId",
    "expectedProfileDisplayName",
    "timeoutMs",
  ];
  exact(
    row,
    allowed.filter((k) => Object.hasOwn(row, k)),
  );
  if (row.timeoutMs !== undefined) {
    insist(
      typeof row.timeoutMs === "number" &&
        Number.isSafeInteger(row.timeoutMs) &&
        row.timeoutMs >= 5000 &&
        row.timeoutMs <= 120_000,
      "web2_prepare_readback_invalid",
      400,
    );
  }
  if (row.expectedPostId !== undefined) {
    assertBytes32(row.expectedPostId, "web2_prepare_readback_invalid");
  }
  if (row.expectedPostAudioRange !== undefined) {
    insist(
      typeof row.expectedPostAudioRange === "string" &&
        /^bytes=[0-9]+-[0-9]+$/.test(row.expectedPostAudioRange),
      "web2_prepare_readback_invalid",
      400,
    );
  }
  if (row.expectedPostAudioRangeSha256 !== undefined) {
    insist(
      row.expectedPostId !== undefined,
      "web2_prepare_readback_invalid",
      400,
    );
    assertHex64(row.expectedPostAudioRangeSha256, "web2_prepare_readback_invalid");
  }
  if (row.sessionCookieFile !== undefined) {
    assertNormalizedAbsolutePath(
      row.sessionCookieFile,
      "web2_prepare_readback_invalid",
    );
  }
  if (row.expectedSessionAuthorId !== undefined) {
    insist(
      row.sessionCookieFile !== undefined &&
        typeof row.expectedSessionAuthorId === "string" &&
        /^0x[a-fA-F0-9]{40,64}$/.test(row.expectedSessionAuthorId),
      "web2_prepare_readback_invalid",
      400,
    );
  }
  if (row.expectedProfileDisplayName !== undefined) {
    insist(
      row.sessionCookieFile !== undefined &&
        typeof row.expectedProfileDisplayName === "string" &&
        row.expectedProfileDisplayName.length > 0 &&
        row.expectedProfileDisplayName.length <= 256,
      "web2_prepare_readback_invalid",
      400,
    );
  }
  return row as Web2UpgradeReadbackExpectation;
}

function validateServiceSpeechReference(
  raw: unknown,
  reservedKeyRefs: ReadonlySet<string>,
): Web2ServiceSpeechKeyReference {
  const row = object(raw);
  exact(row, ["keyRef", "keyGeneration"]);
  insist(
    typeof row.keyRef === "string" &&
      row.keyRef.length > 0 &&
      row.keyRef.length <= 256 &&
      !/[\x00-\x1f\x7f\u2028\u2029]/.test(row.keyRef) &&
      typeof row.keyGeneration === "number" &&
      Number.isSafeInteger(row.keyGeneration) &&
      row.keyGeneration > 0,
    "web2_prepare_service_speech_invalid",
    400,
  );
  insist(
    !reservedKeyRefs.has(row.keyRef),
    "web2_prepare_service_speech_reserved_key_ref",
    409,
  );
  return { keyRef: row.keyRef, keyGeneration: row.keyGeneration };
}

function validatePrivatePracticeContinuityPreStop(
  priorSelection: Web2PrivatePracticePolicySelection | undefined,
  successorSelection: Web2PrivatePracticePolicySelection | undefined,
) {
  const learning = priorSelection?.learning;
  const nextLearning = successorSelection?.learning;
  if (learning) {
    const profile = (selected: typeof learning) =>
      canonical({
        contract: selected.contract,
        releaseHash: selected.releaseHash,
        speechAdmission: selected.speechAdmission,
      });
    insist(
      nextLearning &&
        (!learning.study || nextLearning.study) &&
        (!learning.karaoke || nextLearning.karaoke) &&
        profile(nextLearning) === profile(learning),
      "web2_prepare_study_profile_changed",
      409,
    );
    const operatorState = ({ karaokeOperator: o, speechBudget }: typeof learning) =>
      canonical({
        service: o.service,
        role: o.role ?? o.service,
        stateRoot: o.stateRoot ?? null,
        speechBudget,
      });
    insist(
      operatorState(nextLearning) === operatorState(learning),
      "web2_prepare_state_root_changed",
      409,
    );
    const resultSigner = ({ karaokeOperator: o }: typeof learning) =>
      canonical({
        address: o.address.toLowerCase(),
        signatureChainId: o.signatureChainId,
      });
    insist(
      resultSigner(nextLearning) === resultSigner(learning),
      "web2_prepare_karaoke_operator_changed",
      409,
    );
  }
  const dance = priorSelection?.dance;
  const nextDance = successorSelection?.dance;
  if (dance) {
    insist(
      nextDance &&
        canonical(nextDance.policy) === canonical(dance.policy) &&
        canonical(nextDance.source) === canonical(dance.source),
      "web2_prepare_dance_policy_changed",
      409,
    );
    insist(
      nextDance.rendererStateRoot === dance.rendererStateRoot,
      "web2_prepare_state_root_changed",
      409,
    );
  }
}

export function validatePolicyContinuityPreStop(
  prior: Web2RuntimeBindingPolicy,
  successor: Web2RuntimeBindingPolicy,
  bootstrap: Web2BootstrapRelease,
  installationId: string,
) {
  insistPolicyInstallation(prior, installationId);
  insistPolicyInstallation(successor, installationId);
  insist(
    successor.bootstrapArtifactDigest === bootstrap.artifactDigest &&
      successor.bootstrapSourceDigest === bootstrap.sourceDigest &&
      successor.graph.releaseRoot === bootstrap.root &&
      successor.graph.stateRoots.configuration === successor.bindingDirectory,
    "web2_prepare_policy_invalid",
    409,
  );
  insist(
    Number.isSafeInteger(prior.generation) &&
      prior.generation > 0 &&
      successor.generation === prior.generation + 1,
    "web2_prepare_generation_not_increasing",
    409,
  );
  insist(
    successor.origin === prior.origin &&
      successor.hostFingerprint === prior.hostFingerprint &&
      successor.graph.durableScope === prior.graph.durableScope &&
      successor.bindingDirectory === prior.bindingDirectory &&
      successor.currentAdmissionFile === prior.currentAdmissionFile &&
      successor.nativeRuntimeDirectory === prior.nativeRuntimeDirectory &&
      successor.target.daemonId === prior.target.daemonId &&
      successor.target.stateRoot === prior.target.stateRoot &&
      successor.target.maintenanceDirectory === prior.target.maintenanceDirectory &&
      successor.target.resourceDirectory === prior.target.resourceDirectory &&
      successor.preassignedCommunityKey === prior.preassignedCommunityKey &&
      successor.retiredBindingPolicyFile === prior.retiredBindingPolicyFile &&
      successor.retiredBindingPolicyDigest === prior.retiredBindingPolicyDigest,
    "web2_prepare_installation_identity_changed",
    409,
  );
  for (const role of [
    "configuration",
    "database",
    "objects",
    "jobs",
    "scheduler",
    "readiness",
  ]) {
    insist(
      typeof prior.graph.stateRoots[role] === "string" &&
        successor.graph.stateRoots[role] === prior.graph.stateRoots[role],
      "web2_prepare_state_root_changed",
      409,
    );
  }
  for (const [role, path] of Object.entries(prior.graph.stateRoots)) {
    insist(
      successor.graph.stateRoots[role] === path,
      "web2_prepare_state_root_changed",
      409,
    );
  }

  insist(
    !(prior.privatePractice && prior.privatePracticeTemplate) &&
      !(successor.privatePractice && successor.privatePracticeTemplate),
    "web2_private_practice_template_conflict",
    409,
  );
  insist(
    drawingSenderContinues(
      prior.privatePractice ?? prior.privatePracticeTemplate,
      successor.privatePractice ?? successor.privatePracticeTemplate,
    ),
    "web2_prepare_drawing_sender_changed",
    409,
  );
  validatePrivatePracticeContinuityPreStop(
    prior.privatePractice,
    successor.privatePractice,
  );
  if (prior.privatePracticeTemplate) {
    insist(
      Boolean(successor.privatePracticeTemplate) &&
        canonical(successor.privatePracticeTemplate) ===
          canonical(prior.privatePracticeTemplate),
      "web2_prepare_private_practice_template_changed",
      409,
    );
    validatePrivatePracticeContinuityPreStop(
      prior.privatePracticeTemplate,
      successor.privatePracticeTemplate,
    );
  }
  if (prior.telegram?.enabled) {
    insist(
      successor.telegram?.enabled &&
        successor.telegram.stateRoot === prior.telegram.stateRoot,
      "web2_prepare_telegram_changed",
      409,
    );
  }
  if (prior.live?.enabled) {
    insist(successor.live?.enabled, "web2_prepare_live_changed", 409);
  }
  if (prior.target.giveUpLive !== undefined) {
    parseWeb2GiveUpLiveTransition(prior.target.giveUpLive);
  }
  if (successor.target.giveUpLive !== undefined) {
    const giveUp = parseWeb2GiveUpLiveTransition(successor.target.giveUpLive);
    insist(
      Boolean(prior.live?.enabled) && giveUp.paid === selectsPaidLive(prior.live),
      "web2_live_give_up_invalid",
      409,
    );
    insist(
      giveUp.approvalNonce !== prior.target.giveUpLive?.approvalNonce,
      "web2_live_give_up_nonce_reused",
      409,
    );
  }
  if (prior.pirateNames?.enabled) {
    const strip = ({
      tokenLifetimeSeconds: _t,
      timeoutMs: _m,
      ...rest
    }: NonNullable<typeof prior.pirateNames>) => canonical(rest);
    insist(
      successor.pirateNames?.enabled &&
        strip(successor.pirateNames) === strip(prior.pirateNames),
      "web2_prepare_pirate_names_changed",
      409,
    );
  }

  const allowedAddedRoles = new Set<string>();
  const nextPractice =
    successor.privatePractice ?? successor.privatePracticeTemplate;
  if (nextPractice) {
    web2PrivatePracticeRevisionBinding(nextPractice);
    if (nextPractice.learning?.study || nextPractice.learning?.karaoke) {
      allowedAddedRoles.add(
        nextPractice.learning.karaokeOperator.role ??
          nextPractice.learning.karaokeOperator.service,
      );
    }
    if (nextPractice.dance?.rendererUpstreamUrl) {
      allowedAddedRoles.add(
        nextPractice.dance.rendererRole ?? nextPractice.dance.rendererService,
      );
    }
  }
  if (successor.telegram) {
    validateWeb2TelegramPolicy(successor.telegram);
    allowedAddedRoles.add("telegram");
  }

  const priorPractice = prior.privatePractice ?? prior.privatePracticeTemplate;
  const durableRootSet = new Set(
    [
      ...Object.values(prior.graph.stateRoots),
      priorPractice?.learning?.karaokeOperator.stateRoot,
      priorPractice?.dance?.rendererStateRoot,
      prior.telegram?.enabled ? prior.telegram.stateRoot : undefined,
    ].filter((root): root is string => root !== undefined),
  );

  insist(
    successor.target.containers.length === prior.target.containers.length &&
      successor.target.containers.length > 0,
    "web2_prepare_container_topology_changed",
    409,
  );
  for (const priorSpec of prior.target.containers) {
    const nextSpec = successor.target.containers.find(
      (c) => c.key === priorSpec.key,
    );
    const priorRoles = new Set(priorSpec.roles);
    const nextRoles = new Set(nextSpec?.roles ?? []);
    const rolesCompatible =
      nextSpec !== undefined &&
      priorSpec.roles.every((r) => nextRoles.has(r)) &&
      nextSpec.roles.every((r) => priorRoles.has(r) || allowedAddedRoles.has(r));
    insist(
      nextSpec !== undefined &&
        nextSpec.ingress === priorSpec.ingress &&
        nextSpec.user === priorSpec.user &&
        rolesCompatible &&
        canonical(nextSpec.ports) === canonical(priorSpec.ports),
      "web2_prepare_container_spec_mismatch",
      409,
    );
    for (const priorMount of priorSpec.mounts) {
      if (!durableRootSet.has(priorMount.source)) continue;
      const match = nextSpec.mounts.find(
        (m) =>
          m.source === priorMount.source &&
          m.target === priorMount.target &&
          m.readOnly === priorMount.readOnly,
      );
      insist(match !== undefined, "web2_prepare_durable_mount_changed", 409);
    }
    const launchArg = nextSpec.argv[nextSpec.argv.length - 1] ?? "";
    const launchMounted = nextSpec.mounts.some(
      (m) => launchArg === m.target || launchArg.startsWith(m.target + "/"),
    );
    insist(
      (nextSpec.argv[0] ?? "").startsWith(successor.graph.releaseRoot + "/") &&
        launchMounted,
      "web2_prepare_container_argv_invalid",
      409,
    );
  }

  insist(
    !successor.graph.applicationBindings.some((b) =>
      RESERVED_OWNER_BINDING_NAMES.has(b.name),
    ),
    "web2_prepare_reserved_binding_refused",
    409,
  );
  extractConfiguredMirrors(successor.graph);
}

async function verifyBuildBundle(
  bundle: Web2CandidateBuildBundle,
  approval: Web2ApprovedReleaseRecord,
) {
  const buildInputsFile = assertNormalizedAbsolutePath(
    bundle.buildInputsFile,
    "web2_prepare_build_inputs_path_invalid",
  );
  const builtArtifactsFile = assertNormalizedAbsolutePath(
    bundle.builtArtifactsFile,
    "web2_prepare_built_artifacts_path_invalid",
  );
  const archiveFile = assertNormalizedAbsolutePath(
    bundle.archiveFile,
    "web2_prepare_archive_path_invalid",
  );
  const lockWebPath = assertNormalizedAbsolutePath(
    bundle.lockfiles.web,
    "web2_prepare_lockfile_path_invalid",
  );
  const lockWizardPath = assertNormalizedAbsolutePath(
    bundle.lockfiles.communityWizard,
    "web2_prepare_lockfile_path_invalid",
  );

  const rawBuildInputsBytes = await readPrivateBytes(buildInputsFile);
  const rawInventorySha256 = hash(rawBuildInputsBytes);
  const buildInputs = JSON.parse(
    rawBuildInputsBytes.toString("utf8"),
  ) as Web2BuildInputs;
  const builtArtifacts = await readPrivateJSON<BuiltArtifactsDocument>(
    builtArtifactsFile,
    MAX_IN_MEMORY_JSON_BYTES,
  );

  insist(
    builtArtifacts.inventorySha256 === rawInventorySha256,
    "web2_prepare_build_inputs_digest_mismatch",
    409,
  );
  insist(
    buildInputs.profile === "web2-first-song/1" &&
      builtArtifacts.releaseSchema === "pirate.complete-linux-web2-release/1",
    "web2_prepare_profile_mismatch",
    409,
  );
  insist(
    buildInputs.sourceHead === approval.sourceHead &&
      buildInputs.sourceTree === approval.sourceTree,
    "web2_prepare_source_identity_mismatch",
    409,
  );

  const archive = await inspectTarArchiveWithoutExtraction(archiveFile);
  insist(
    canonicalDigest(archive.files) === canonicalDigest(builtArtifacts.files),
    "web2_prepare_archive_contents_mismatch",
    409,
  );
  insist(
    `0x${canonicalDigest(archive.files)}` === approval.artifactDigest,
    "web2_prepare_approval_artifact_digest_mismatch",
    409,
  );
  insist(
    `0x${canonicalDigest(builtArtifacts.sourceHashes)}` === approval.sourceDigest,
    "web2_prepare_approval_source_digest_mismatch",
    409,
  );
  insist(
    canonicalDigest(archive.fileModes) === approval.fileModesDigest,
    "web2_prepare_archive_modes_mismatch",
    409,
  );

  // Cross-check build-inputs.json inventory against archive outputs (build-complete-artifacts.ts:98-152).
  for (const row of buildInputs.backendModules) {
    insist(
      row.output.startsWith("source/") && archive.files[row.output] === row.sha256,
      "web2_prepare_build_inputs_archive_mismatch",
      409,
    );
  }
  for (const row of buildInputs.toolchainModules) {
    insist(
      row.output.startsWith("toolchain/node_modules/") &&
        archive.files[row.output] === row.sha256 &&
        (!row.executable || archive.fileModes[row.output] === "0555"),
      "web2_prepare_build_inputs_archive_mismatch",
      409,
    );
  }
  for (const row of [...buildInputs.nativeModules, ...buildInputs.licenses]) {
    insist(
      archive.files[row.output] === row.sha256,
      "web2_prepare_build_inputs_archive_mismatch",
      409,
    );
  }
  for (const row of buildInputs.wizardFiles) {
    insist(
      archive.files["wizard/" + row.path] === row.sha256,
      "web2_prepare_build_inputs_archive_mismatch",
      409,
    );
  }
  insist(
    listenerFilesMatch(buildInputs.listenerFiles, archive.files) &&
      listenerFilesMatch(buildInputs.memberFiles, archive.files, "member"),
    "web2_prepare_build_inputs_archive_mismatch",
    409,
  );
  insist(
    archive.files["toolchain/node"] === buildInputs.node.sha256 &&
      archive.files["workerd"] === buildInputs.native.sha256 &&
      archive.files["workerd.capnp"] === buildInputs.schema.sha256,
    "web2_prepare_build_inputs_archive_mismatch",
    409,
  );

  // Bidirectional sourceHashes <-> archive files verification (installed-release.ts:95-100).
  for (const [path, sha] of Object.entries(builtArtifacts.sourceHashes)) {
    insist(
      !path.startsWith("/") &&
        path.split("/").every((seg) => seg.length > 0 && seg !== "." && seg !== "..") &&
        archive.files["source/" + path] === sha,
      "web2_prepare_source_hashes_mismatch",
      409,
    );
  }
  for (const [path, sha] of Object.entries(archive.files)) {
    if (path.startsWith("source/") && !path.split("/").includes("node_modules")) {
      insist(
        builtArtifacts.sourceHashes[path.slice(7)] === sha,
        "web2_prepare_source_hashes_mismatch",
        409,
      );
    }
  }

  const rootLockSha256 = archive.files["source/package-lock.json"];
  const webLockSha256 = hash(await readPrivateBytes(lockWebPath));
  const wizardLockSha256 = hash(await readPrivateBytes(lockWizardPath));
  insist(
    rootLockSha256 === approval.lockfiles.root &&
      webLockSha256 === approval.lockfiles.web &&
      wizardLockSha256 === approval.lockfiles.communityWizard,
    "web2_prepare_lockfile_mismatch",
    409,
  );

  const normalizedBuildInputs = normalizeWeb2BuildInputs(buildInputs);
  return {
    canonicalPaths: {
      buildInputsFile: await realpath(buildInputsFile),
      builtArtifactsFile: await realpath(builtArtifactsFile),
      archiveFile: await realpath(archiveFile),
    },
    rawInventorySha256,
    normalizedBuildInputsDigest: canonicalDigest(normalizedBuildInputs),
    buildInputs,
    builtArtifacts,
    archive,
    lockfiles: {
      root: rootLockSha256,
      web: webLockSha256,
      communityWizard: wizardLockSha256,
    },
  };
}

/** Verify the external independent release approval record and its trust pin. */
async function readReleaseApproval(cfg: Web2ApprovedBuilds & Pick<Web2UpgradePrepareConfiguration, "candidate">, trust: TrustAnchor) {
  const approvalTrustFile = assertNormalizedAbsolutePath(
    cfg.approval.trustFile,
    "web2_prepare_approval_trust_path_invalid",
  );
  const approvalRecordFile = assertNormalizedAbsolutePath(
    cfg.approval.recordFile,
    "web2_prepare_approval_record_path_invalid",
  );
  const forbiddenBuildDirs = [
    dirname(cfg.primaryBuild.archiveFile),
    dirname(cfg.pairedBuild.archiveFile),
    cfg.candidate.installedReleaseRoot,
  ];
  assertExternalToPaths(
    await realpath(approvalTrustFile),
    forbiddenBuildDirs,
    "web2_prepare_approval_trust_not_external",
  );
  assertExternalToPaths(
    await realpath(approvalRecordFile),
    forbiddenBuildDirs,
    "web2_prepare_approval_record_not_external",
  );

  const approvalTrust = await readPrivateJSON<TrustAnchor>(approvalTrustFile);
  assertIndependentTrustAnchors(trust, approvalTrust);
  const approvalTrustPublicKeySha256 = canonicalPublicKeyIdentity(approvalTrust);
  if (cfg.approval.expectedTrustPublicKeySha256 !== undefined) {
    insist(
      approvalTrustPublicKeySha256 === cfg.approval.expectedTrustPublicKeySha256,
      "web2_prepare_approval_trust_pin_mismatch",
      409,
    );
  }
  const signedApproval = await readPrivateJSON<SignedRecord<unknown>>(
    approvalRecordFile,
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const approval = parseApprovedReleaseRecord(
    verifyRecord(signedApproval, approvalTrust),
  );
  return { approval, approvalTrust, approvalTrustPublicKeySha256, signedApproval };
}

/** What later checks need to know about a release. A shipped release names no
 * server, so nothing was approved about this one except by its owner. */
type ReleaseFacts = Omit<Web2ApprovedReleaseRecord, "schema" | "profile" | "targetDigest" | "parametersDigest" | "web2SchemaOverlays"> &
  Partial<Pick<Web2ApprovedReleaseRecord, "targetDigest" | "parametersDigest" | "web2SchemaOverlays">>;

function shippedFacts(
  shipped: Awaited<ReturnType<typeof readShippedRelease>>,
  cfg: Web2UpgradePrepareConfiguration,
  generation: number,
  requiredControllerSigner: string,
): ReleaseFacts {
  const { manifest, body } = shipped;
  // Only the version changes, and the names that the owner approves with it.
  // Every other choice needs its own approval.
  exact(object(cfg.candidate), ["installedReleaseRoot", "imageId", "successorContainers", "issuedAt", "expiresAt",
    ...["expectedTelegram", "readback", "signingAdmissionPaths", "hnsRedirect", "ensMirrorAdmission", "ensPageChange", "giveUpLive", ...speechRaiseKeys].filter((name) => Object.hasOwn(cfg.candidate, name))]);
  return {
    releaseId: `${manifest.sourceHead.slice(0, 12)}-gen-${generation}`,
    sourceHead: manifest.sourceHead,
    sourceTree: manifest.sourceTree,
    imageId: body.imageId,
    installedReleaseRoot: body.root,
    requiredControllerSigner,
    artifactDigest: body.artifactDigest as Hex,
    sourceDigest: body.sourceDigest as Hex,
    fileModesDigest: manifest.fileModesDigest,
    lockfiles: manifest.lockfiles,
    migrationPlanSha256: manifest.migrationPlanSha256,
    scope: { allowAppendOnlyMigrations: true },
    issuedAt: cfg.candidate.issuedAt,
    restartDeadlineAt: cfg.release!.restartDeadlineAt,
  };
}

/** As `verifyBuildBundle`. CI compared the build inputs before it shipped. */
async function verifyShippedBuild(shipped: Awaited<ReturnType<typeof readShippedRelease>>) {
  const archive = await inspectTarArchiveWithoutExtraction(shipped.archiveFile);
  checkShippedArchive(shipped, archive);
  const { files, sourceHashes, execution } = shipped.body;
  return {
    normalizedBuildInputsDigest: shipped.manifest.reproducibleBuild.normalizedBuildInputsDigest,
    buildInputs: null,
    builtArtifacts: { files, sourceHashes, execution },
    archive,
    lockfiles: shipped.manifest.lockfiles,
  };
}

async function verifyPairedBuilds(cfg: Web2ApprovedBuilds, approval: Web2ApprovedReleaseRecord) {
  const primary = await verifyBuildBundle(cfg.primaryBuild, approval);
  const paired = await verifyBuildBundle(cfg.pairedBuild, approval);

  insist(
    primary.canonicalPaths.archiveFile !== paired.canonicalPaths.archiveFile &&
      primary.canonicalPaths.buildInputsFile !==
        paired.canonicalPaths.buildInputsFile &&
      primary.canonicalPaths.builtArtifactsFile !==
        paired.canonicalPaths.builtArtifactsFile &&
      primary.builtArtifacts.output !== paired.builtArtifacts.output,
    "web2_prepare_paired_build_not_distinct",
    409,
  );
  insist(
    primary.normalizedBuildInputsDigest === paired.normalizedBuildInputsDigest &&
      canonicalDigest(primary.archive.files) ===
        canonicalDigest(paired.archive.files) &&
      canonicalDigest(primary.archive.fileModes) ===
        canonicalDigest(paired.archive.fileModes) &&
      canonicalDigest(primary.builtArtifacts.sourceHashes) ===
        canonicalDigest(paired.builtArtifacts.sourceHashes) &&
      canonicalDigest(primary.builtArtifacts.execution) ===
        canonicalDigest(paired.builtArtifacts.execution) &&
      canonicalDigest(primary.lockfiles) === canonicalDigest(paired.lockfiles),
    "web2_prepare_paired_build_mismatch",
    409,
  );
  return { primary, paired };
}

function buildExpectedSigningAdmissions(input: {
  nextGeneration: number;
  originalPlanGeneration: number;
  bindingDirectory: string;
  currentAdmissionFile: string;
  bootstrapFile: string;
  bindingPolicyFile: string;
  durableScope: string;
  hostFingerprint: string;
  releaseArtifactDigest: string;
  releaseSourceDigest: string;
  targetDigest: string;
  registrationAuthority: Web2InstallPlan["registrationAuthority"];
}): Web2SigningAdmission[] {
  const originalPlanFile = join(input.bindingDirectory, "web2-original.json");
  const boundRuntimeFile = join(
    input.bindingDirectory,
    "web2-upgrade-bound-runtime.json",
  );
  return [
    {
      purpose: "full-release",
      generation: input.nextGeneration,
      bootstrapFile: input.bootstrapFile,
      durableScope: input.durableScope,
    },
    {
      purpose: "application-release",
      generation: input.nextGeneration,
      bootstrapFile: input.bootstrapFile,
      durableScope: input.durableScope,
    },
    {
      purpose: "host-admission",
      generation: input.nextGeneration,
      hostFingerprint: input.hostFingerprint,
      releaseArtifactDigest: input.releaseArtifactDigest,
      targetDigest: input.targetDigest,
    },
    {
      purpose: "install-plan",
      generation: input.nextGeneration,
      durableScope: input.durableScope,
      hostFingerprint: input.hostFingerprint,
      releaseArtifactDigest: input.releaseArtifactDigest,
      releaseSourceDigest: input.releaseSourceDigest,
      targetDigest: input.targetDigest,
      registeredPlan: {
        currentAdmissionFile: input.currentAdmissionFile,
        registrationAuthority: input.registrationAuthority,
        boundRuntimeFile,
        bindingPolicyFile: input.bindingPolicyFile,
      },
    },
    {
      purpose: "publishing-activation",
      generation: input.originalPlanGeneration,
      installPlanFile: originalPlanFile,
    },
    {
      purpose: "private-practice-activation",
      generation: input.originalPlanGeneration,
      installPlanFile: originalPlanFile,
    },
  ];
}

function verifySigningAdmissions(
  supplied: Web2SigningAdmission[],
  input: {
    nextGeneration: number;
    originalPlanGeneration: number;
    bindingDirectory: string;
    currentAdmissionFile: string;
    bootstrapFile: string;
    bindingPolicyFile: string;
    durableScope: string;
    hostFingerprint: string;
    releaseArtifactDigest: string;
    releaseSourceDigest: string;
    targetDigest: string;
    registrationAuthority: Web2InstallPlan["registrationAuthority"];
  },
) {
  insist(
    Array.isArray(supplied) && supplied.length > 0,
    "web2_prepare_signing_admissions_invalid",
    400,
  );
  const originalPlanFile = join(input.bindingDirectory, "web2-original.json");
  const boundRuntimeFile = join(
    input.bindingDirectory,
    "web2-upgrade-bound-runtime.json",
  );
  const requiredSuccessorPurposes = new Set([
    "full-release",
    "application-release",
    "host-admission",
    "install-plan",
  ]);
  const seenPurposes = new Set<string>();

  for (const admission of supplied) {
    insist(
      !seenPurposes.has(admission.purpose),
      "web2_prepare_signing_admission_duplicate_purpose",
      409,
    );
    seenPurposes.add(admission.purpose);

    if (
      admission.purpose === "full-release" ||
      admission.purpose === "application-release"
    ) {
      insist(
        admission.generation === input.nextGeneration,
        "web2_prepare_signing_admission_generation_mismatch",
        409,
      );
      insist(
        admission.durableScope === input.durableScope &&
          admission.bootstrapFile === input.bootstrapFile,
        "web2_prepare_signing_admission_mismatch",
        409,
      );
    } else if (admission.purpose === "host-admission") {
      insist(
        admission.generation === input.nextGeneration,
        "web2_prepare_signing_admission_generation_mismatch",
        409,
      );
      insist(
        admission.hostFingerprint === input.hostFingerprint &&
          admission.releaseArtifactDigest === input.releaseArtifactDigest &&
          admission.targetDigest === input.targetDigest,
        "web2_prepare_signing_admission_mismatch",
        409,
      );
    } else if (admission.purpose === "install-plan") {
      insist(
        admission.generation === input.nextGeneration,
        "web2_prepare_signing_admission_generation_mismatch",
        409,
      );
      insist(
        admission.durableScope === input.durableScope &&
          admission.hostFingerprint === input.hostFingerprint &&
          admission.releaseArtifactDigest === input.releaseArtifactDigest &&
          admission.releaseSourceDigest === input.releaseSourceDigest &&
          admission.targetDigest === input.targetDigest &&
          admission.registeredPlan?.currentAdmissionFile ===
            input.currentAdmissionFile &&
          admission.registeredPlan?.boundRuntimeFile === boundRuntimeFile &&
          admission.registeredPlan?.bindingPolicyFile ===
            input.bindingPolicyFile &&
          canonicalDigest(admission.registeredPlan?.registrationAuthority) ===
            canonicalDigest(input.registrationAuthority),
        "web2_prepare_signing_admission_mismatch",
        409,
      );
    } else if (
      admission.purpose === "publishing-activation" ||
      admission.purpose === "private-practice-activation"
    ) {
      // Legacy activation lineage MUST remain pinned to the immutable original
      // plan generation (which may predate priorPolicy.generation).
      insist(
        admission.generation === input.originalPlanGeneration &&
          admission.installPlanFile === originalPlanFile,
        "web2_prepare_activation_admission_lineage_mismatch",
        409,
      );
    } else {
      insist(false, "web2_prepare_signing_admission_purpose_unknown", 400);
    }
  }

  for (const purpose of requiredSuccessorPurposes) {
    insist(
      seenPurposes.has(purpose),
      "web2_prepare_signing_admission_missing",
      409,
    );
  }
}

function assertExternalToPaths(path: string, forbiddenDirs: string[], code: string) {
  for (const dir of forbiddenDirs) {
    const rel = relative(dir, path);
    insist(
      rel === ".." || rel.startsWith("../") || isAbsolute(rel),
      code,
      400,
    );
  }
}

export async function prepareWeb2UpgradeCandidate(
  configurationFile: string,
  options?: { now?: () => number },
): Promise<Web2UpgradePrepareOutcome> {
  assertNormalizedAbsolutePath(
    configurationFile,
    "web2_prepare_configuration_path_invalid",
  );
  const nowFn = options?.now ?? Date.now;
  const nowMs = nowFn();
  insist(Number.isSafeInteger(nowMs) && nowMs > 0, "web2_prepare_clock_invalid", 400);

  const cfg = await readPrivateJSON<Web2UpgradePrepareConfiguration>(
    configurationFile,
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const row = object(cfg);
  exact(row, [
    "schema",
    "serviceConfigurationFile",
    ...(Object.hasOwn(row, "release") ? ["release"] : ["approval", "primaryBuild", "pairedBuild"]),
    "candidate",
    ...(Object.hasOwn(row, "signingAdmissionsFile") ? ["signingAdmissionsFile"] : []),
    ...(Object.hasOwn(row, "signedInputs") ? ["signedInputs"] : []),
    "outputs",
  ]);
  insist(
    cfg.schema === "pirate.linux-web2-upgrade-prepare/1",
    "web2_prepare_configuration_schema_invalid",
    400,
  );
  screenNoSecrets(cfg, "web2_prepare_configuration_secret_refused");

  // 1. Verify existing installation boot entry via resolveWeb2ServiceBootCommand.
  const serviceConfigurationFile = assertNormalizedAbsolutePath(
    cfg.serviceConfigurationFile,
    "web2_prepare_service_configuration_invalid",
  );
  const boot = await resolveWeb2ServiceBootCommand(serviceConfigurationFile);
  const localConfig = await readPrivateJSON<Web2LocalInstallationConfiguration>(
    serviceConfigurationFile,
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const trust = localConfig.trust;
  const priorBootstrap = verifyRecord(localConfig.release, trust);

  // 2. Read and verify private service-secrets/backend.json beside boot entry.
  const serviceDir = dirname(serviceConfigurationFile);
  const backendConfigurationFile = join(serviceDir, "service-secrets/backend.json");
  await privateDirectory(dirname(backendConfigurationFile));
  const backendConfig = await readPrivateJSON<Record<string, unknown>>(
    backendConfigurationFile,
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const backendHasSpeech = Object.hasOwn(backendConfig, "speech");
  insist(
    backendConfig.schema === "pirate.production-web2-bootstrap/1" &&
      knownBackendConfigurationKeys(backendConfig) &&
      backendConfig.installationId === boot.installationId &&
      canonicalDigest(backendConfig.trust) === canonicalDigest(trust),
    "web2_prepare_backend_configuration_mismatch",
    409,
  );
  screenNoSecrets(backendConfig, "web2_prepare_backend_secret_refused");

  const backendBootstrap = verifyRecord(
    backendConfig.bootstrap as SignedRecord<Web2BootstrapRelease>,
    trust,
  );
  const signedPriorPolicy =
    backendConfig.bindingPolicy as SignedRecord<Web2RuntimeBindingPolicy>;
  const priorPolicy = verifyRecord(signedPriorPolicy, trust);
  insistPolicyInstallation(priorPolicy, boot.installationId);
  insist(
    backendBootstrap.root === boot.releaseRoot &&
      backendBootstrap.artifactDigest === boot.artifactDigest &&
      backendBootstrap.sourceDigest === priorBootstrap.sourceDigest &&
      priorPolicy.graph.releaseRoot === boot.releaseRoot &&
      priorPolicy.bootstrapArtifactDigest === boot.artifactDigest &&
      priorPolicy.bootstrapSourceDigest === priorBootstrap.sourceDigest,
    "web2_prepare_prior_policy_boot_mismatch",
    409,
  );

  const wizardObj = object(backendConfig.wizard);
  const parsedHostedPolicy = parsePolicyDocument(wizardObj.policy);
  insist(
    parsedHostedPolicy.deployment.chainId === 6343,
    "web2_prepare_wrong_application_chain",
    409,
  );

  // 3. Reject active upgrade/restore journals, verify predecessor bound host
  // admission, immutable gen-1 original, launch, and multi-generation lineage.
  const bindingDir = priorPolicy.bindingDirectory;
  const activeUpgradeJournal = await optionalWeb2Record(
    join(bindingDir, "web2-upgrade-journal.json"),
  );
  const activeRestoreJournal = await optionalWeb2RestoreRecord(
    join(bindingDir, "web2-restore-journal.json"),
  );
  insist(
    activeUpgradeJournal === null && activeRestoreJournal === null,
    "web2_prepare_upgrade_or_restore_in_progress",
    409,
  );
  await assertNoInProgressWeb2Upgrade(bindingDir);
  const wizardDirectory = assertNormalizedAbsolutePath(
    backendConfig.wizardDirectory,
    "web2_prepare_wizard_directory_invalid",
  );
  await assertNoInProgressRenewalOrActivationRestart(bindingDir, wizardDirectory);

  const signedOriginalPlan = await readPrivateJSON<SignedRecord<Web2InstallPlan>>(
    join(bindingDir, "web2-original.json"),
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const originalPlan = verifyRecord(signedOriginalPlan, trust);
  insist(
    originalPlan.schema === "pirate.linux-web2-install-plan/1" &&
      originalPlan.installationId === boot.installationId &&
      originalPlan.durableScope === priorPolicy.graph.durableScope &&
      originalPlan.hostFingerprint === priorPolicy.hostFingerprint &&
      originalPlan.draft.origin === priorPolicy.origin,
    "web2_prepare_original_plan_mismatch",
    409,
  );
  const requiredControllerSigner = assertAddress(
    originalPlan.draft.configuration.controller,
    "web2_prepare_controller_address_invalid",
  );

  // Verify predecessor host admission as historical lineage (not live authority,
  // so an expired signed predecessor can still prepare a successor upgrade).
  // Reject never-bound, mismatched, future-issued, or revoked predecessors.
  const priorTargetDigest = web2TargetDigest(
    priorPolicy.target,
    publicIngressFrom(priorPolicy.ingress),
    priorPolicy.nativeRuntimeDirectory,
  );
  let signedPriorAdmission: SignedRecord<Web2HostAdmission>;
  try {
    signedPriorAdmission = await readPrivateJSON<SignedRecord<Web2HostAdmission>>(
      priorPolicy.currentAdmissionFile,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      insist(false, "web2_prepare_predecessor_unbound", 409);
    }
    throw error;
  }
  const priorAdmission = verifyRecord(signedPriorAdmission, trust);
  exact(object(priorAdmission), [
    "schema",
    "installationId",
    "directoryInstallationId",
    "communityId",
    "generation",
    "issuedAt",
    "expiresAt",
    "hostFingerprint",
    "releaseArtifactDigest",
    "targetDigest",
    "draftDigest",
    "revokedPlanIds",
  ]);
  insist(
    priorAdmission.schema === "pirate.linux-web2-host-admission/1" &&
      priorAdmission.installationId === boot.installationId &&
      priorAdmission.directoryInstallationId ===
        originalPlan.draft.enrollment.installationId &&
      priorAdmission.communityId === originalPlan.draft.enrollment.communityId &&
      priorAdmission.draftDigest === canonicalDigest(originalPlan.draft) &&
      priorAdmission.releaseArtifactDigest === priorPolicy.bootstrapArtifactDigest &&
      priorAdmission.targetDigest === priorTargetDigest &&
      priorAdmission.hostFingerprint === priorPolicy.hostFingerprint,
    "web2_prepare_prior_admission_binding_mismatch",
    409,
  );
  insist(
    Number.isSafeInteger(priorAdmission.generation) &&
      priorAdmission.generation === priorPolicy.generation &&
      priorAdmission.generation > 0,
    "web2_prepare_prior_admission_generation_mismatch",
    409,
  );
  insist(
    Number.isSafeInteger(priorAdmission.issuedAt) &&
      Number.isSafeInteger(priorAdmission.expiresAt) &&
      priorAdmission.issuedAt <= nowMs &&
      priorAdmission.issuedAt < priorAdmission.expiresAt,
    "web2_prepare_prior_admission_window_invalid",
    409,
  );
  insist(
    Array.isArray(priorAdmission.revokedPlanIds) &&
      priorAdmission.revokedPlanIds.every((x) => typeof x === "string") &&
      !priorAdmission.revokedPlanIds.includes(originalPlan.planId),
    "web2_prepare_prior_admission_plan_revoked",
    409,
  );
  const priorAdmissionDigest = canonicalDigest(signedPriorAdmission);

  // Prove multi-generation lineage whenever priorPolicy.generation > originalPlan.generation.
  const verifiedCompletedUpgrade = await readVerifiedCompletedWeb2Upgrade({
    policy: signedPriorPolicy,
    bootstrap: localConfig.release,
    trust,
  });
  if (priorPolicy.generation === originalPlan.generation) {
    insist(
      verifiedCompletedUpgrade === null,
      "web2_prepare_prior_upgrade_lineage_unexpected",
      409,
    );
  } else {
    insist(
      priorPolicy.generation > originalPlan.generation &&
        verifiedCompletedUpgrade !== null &&
        verifiedCompletedUpgrade.completed.generation === priorPolicy.generation,
      "web2_prepare_prior_upgrade_lineage_missing",
      409,
    );
  }

  const existingLaunch = await readPrivateJSON<Web2LaunchConfiguration>(
    join(bindingDir, "web2-launch.json"),
    MAX_IN_MEMORY_JSON_BYTES,
  );
  const existingLaunchRelease = verifyRecord(existingLaunch.release, trust);
  requireMaintenanceGraph(priorPolicy, existingLaunchRelease.graph);
  requireLiveGraph(priorPolicy, existingLaunchRelease.graph);
  insist(
    existingLaunchRelease.artifactDigest === priorPolicy.bootstrapArtifactDigest &&
      existingLaunchRelease.graph.installationId === boot.installationId,
    "web2_prepare_launch_release_mismatch",
    409,
  );
  if (existingLaunch.upgradeDigest !== undefined) {
    insist(
      verifiedCompletedUpgrade !== null &&
        verifiedCompletedUpgrade.upgradeDigest ===
          existingLaunch.upgradeDigest,
      "web2_prepare_launch_upgrade_lineage_mismatch",
      409,
    );
  }

  // Verify existing publishing activation (if present) stays valid against immutable original.
  const activationFile = join(
    dirname(priorPolicy.currentAdmissionFile),
    "web2-publishing-activation.json",
  );
  try {
    const rawActivation = await readPrivateText(activationFile);
    if (rawActivation.length > 0) {
      web2PublishingActivationBody(
        verifyRecord(JSON.parse(rawActivation) as SignedRecord<unknown>, trust),
        originalPlan,
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // 4. The release: approved for this server, or shipped under its digest.
  const shipped = cfg.release ? await readShippedRelease(cfg.release) : null;
  const approved = cfg.approval ? await readReleaseApproval(cfg, trust) : null;
  const approval: ReleaseFacts = approved?.approval ??
    shippedFacts(shipped!, cfg, priorPolicy.generation + 1, requiredControllerSigner);

  insist(
    approval.issuedAt <= nowMs,
    "web2_prepare_approval_not_yet_valid",
    409,
  );
  insist(
    nowMs < approval.restartDeadlineAt,
    "web2_prepare_approval_restart_deadline_expired",
    409,
  );
  const { issuedAt: candidateIssuedAt, expiresAt: candidateExpiresAt } =
    defaultOwnerWindowMs(cfg.candidate.issuedAt, cfg.candidate.expiresAt);
  insist(
    candidateIssuedAt <= nowMs && nowMs < candidateExpiresAt,
    "web2_prepare_candidate_window_invalid",
    409,
  );
  if (priorPolicy.expiresAt > nowMs || priorAdmission.expiresAt > nowMs) {
    const priorFloorMs = Math.max(priorPolicy.expiresAt, priorAdmission.expiresAt);
    insist(
      candidateExpiresAt >= priorFloorMs,
      "web2_prepare_candidate_lifetime_shortened",
      409,
    );
  }
  insist(
    candidateIssuedAt < approval.restartDeadlineAt &&
      approval.restartDeadlineAt <= candidateExpiresAt,
    "web2_prepare_restart_deadline_outside_admission_window",
    409,
  );

  if (approval.scope.installationId !== undefined) {
    insist(
      approval.scope.installationId === boot.installationId,
      "web2_prepare_approval_scope_installation_mismatch",
      409,
    );
  }
  if (approval.scope.origin !== undefined) {
    insist(
      approval.scope.origin === priorPolicy.origin,
      "web2_prepare_approval_scope_origin_mismatch",
      409,
    );
  }
  if (approval.scope.communityId !== undefined) {
    insist(
      approval.scope.communityId.toLowerCase() ===
        originalPlan.draft.enrollment.communityId.toLowerCase(),
      "web2_prepare_approval_scope_community_mismatch",
      409,
    );
  }
  if (approval.scope.allowedPriorSourceHeads !== undefined) {
    insist(
      approval.scope.allowedPriorSourceHeads.includes(boot.sourceHead),
      "web2_prepare_unsupported_predecessor_head",
      409,
    );
  }
  if (approval.scope.minPriorGeneration !== undefined) {
    insist(
      priorPolicy.generation >= approval.scope.minPriorGeneration,
      "web2_prepare_unsupported_predecessor_generation",
      409,
    );
  }
  if (approval.scope.maxPriorGeneration !== undefined) {
    insist(
      priorPolicy.generation <= approval.scope.maxPriorGeneration,
      "web2_prepare_unsupported_predecessor_generation",
      409,
    );
  }
  insist(
    approval.requiredControllerSigner.toLowerCase() ===
      requiredControllerSigner.toLowerCase(),
    "web2_prepare_approval_signer_mismatch",
    409,
  );
  insist(
    cfg.candidate.imageId === approval.imageId,
    "web2_prepare_approval_image_mismatch",
    409,
  );
  insist(
    cfg.candidate.installedReleaseRoot === approval.installedReleaseRoot,
    "web2_prepare_approval_release_root_mismatch",
    409,
  );
  insist(
    cfg.candidate.installedReleaseRoot !== priorPolicy.graph.releaseRoot,
    "web2_prepare_release_root_not_distinct",
    409,
  );

  // 5. Verify primary and paired reproducible builds without extracting archives.
  const builds = cfg.release ? null : await verifyPairedBuilds(cfg, approved!.approval);
  const primary = builds?.primary ?? await verifyShippedBuild(shipped!);
  const pairedArchiveSha256 = builds?.paired.archive.archiveSha256 ?? primary.archive.archiveSha256;
  const rawInventorySha256Identical = builds
    ? builds.primary.rawInventorySha256 === builds.paired.rawInventorySha256
    : shipped!.manifest.reproducibleBuild.rawInventorySha256Identical;

  // Only a planned upgrade is refused. The way back after a failed switch never
  // comes here, so it cannot be stopped by this.
  const hasPage = (files: Readonly<Record<string, string>>) =>
    Object.keys(files).some((path) => path.startsWith("listener/"));
  insist(
    !hasPage(priorBootstrap.files) ||
      hasPage(primary.archive.files) ||
      (!Object.hasOwn(backendConfig, "ensMirrorAdmissionFile") &&
        priorPolicy.ensMirrorAdmissionSha256 === undefined),
    "web2_prepare_listener_removed",
    409,
  );

  // 6. Derive successor inputs using deriveWeb2SuccessorInputs and verify continuity.
  if (Object.hasOwn(cfg.candidate, "dockerSha256")) {
    assertHex64(cfg.candidate.dockerSha256, "web2_prepare_docker_sha256_invalid");
  }
  const { hnsRedirect, ensMirrorAdmission } = cfg.candidate, raised = speechRaises(cfg.candidate);
  insist(hnsRedirect === undefined || priorPolicy.ingress.hnsRedirect === undefined, "web2_prepare_hns_name_installed", 409);
  if (ensMirrorAdmission !== undefined) {
    insist(!Object.hasOwn(backendConfig, "ensMirrorAdmissionFile") && priorPolicy.ensMirrorAdmissionSha256 === undefined,
      "web2_prepare_ens_name_installed", 409);
    insist(cfg.candidate.mirrors === undefined, "web2_prepare_ens_mirrors_derived", 409);
  }
  const ensPage = ensMirrorAdmission === undefined ? undefined : await readUpgradeEnsPage({
    admission: ensMirrorAdmission, trust, installationId: priorPolicy.installationId, canonicalOrigin: priorPolicy.origin,
    communityId: originalPlan.draft.enrollment.communityId, sourceHead: approval.sourceHead,
    ingress: priorPolicy.ingress, listed: extractConfiguredMirrors(priorPolicy.graph),
  });
  const proposal = cfg.candidate.ensPageChange;
  if (proposal !== undefined)
    insist(shipped && !ensMirrorAdmission && cfg.candidate.mirrors === undefined, "web2_prepare_ens_change_invalid", 409);
  const replacement = proposal === undefined ? undefined : await reviewEnsPageChange({
    trust, prior: priorPolicy, wizardDirectory, admissionFile: backendConfig.ensMirrorAdmissionFile,
  }, proposal, shipped!.body, originalPlan.draft.enrollment.communityId);
  const mirrors = replacement?.mirrors ?? ensPage?.mirrors ?? cfg.candidate.mirrors;
  const admission = proposal ?? ensMirrorAdmission;
  const giveUpLive = cfg.candidate.giveUpLive === undefined
    ? undefined
    : parseWeb2GiveUpLiveTransition(cfg.candidate.giveUpLive);
  const derived = deriveWeb2SuccessorInputs({
    sourceHead: approval.sourceHead,
    sourceTree: approval.sourceTree,
    installedReleaseRoot: cfg.candidate.installedReleaseRoot,
    imageId: approval.imageId,
    builtArtifacts: {
      files: primary.builtArtifacts.files,
      sourceHashes: primary.builtArtifacts.sourceHashes,
      execution: primary.builtArtifacts.execution,
    },
    priorPolicy,
    originalPlan,
    successorContainers: cfg.candidate.successorContainers,
    maintenanceIntervalSeconds: cfg.candidate.maintenanceIntervalSeconds,
    dockerSha256: cfg.candidate.dockerSha256,
    live: cfg.candidate.live,
    telegram: cfg.candidate.telegram,
    speechRaises: raised,
    hnsRedirect,
    ensMirrorAdmissionSha256: admission?.sha256,
    ensPageChange: replacement?.change,
    ...(giveUpLive !== undefined ? { giveUpLive } : {}),
    ...(mirrors !== undefined ? { mirrors } : {}),
    ...(cfg.candidate.privatePractice !== undefined
      ? { privatePractice: cfg.candidate.privatePractice }
      : {}),
    ...(cfg.candidate.extraStateRoots !== undefined
      ? { extraStateRoots: cfg.candidate.extraStateRoots }
      : {}),
    issuedAt: candidateIssuedAt,
    expiresAt: candidateExpiresAt,
  });

  insist(
    shipped !== null || derived.targetDigest === approval.targetDigest,
    "web2_prepare_approval_target_digest_mismatch",
    409,
  );
  // The derived release must be the shipped one, also in its image and folder.
  insist(!shipped || canonicalDigest(derived.successorBootstrapBody) === canonicalDigest(shipped.body),
    "web2_prepare_shipment_release_mismatch", 409);
  const pinned = approved !== null && cfg.approval?.expectedTrustPublicKeySha256 === approved.approvalTrustPublicKeySha256;
  const { maintenanceTransition, livePolicyDigest, dockerBinaryTransition } = derived.successorPolicyBody.target;
  if (cfg.candidate.live !== undefined) {
    insist(!Object.hasOwn(cfg.candidate, "extraAllowedOrigins"), "web2_prepare_live_origins_derived", 409);
    insist(pinned,
      "web2_prepare_live_approval_pin_required", 409);
  }
  if (cfg.candidate.telegram !== undefined) {
    insist(pinned,
      "web2_prepare_telegram_approval_pin_required", 409);
    // Refuse here, before anyone signs. The runner checks again.
    await checkAddedTelegramStorage(priorPolicy, derived.successorPolicyBody);
  }
  // Refuse here, before anyone signs.
  policySpeechUnits(derived.successorPolicyBody);
  if (Object.keys(raised).length)
    insist(shipped !== null || pinned, "web2_prepare_speech_units_approval_pin_required", 409);
  if (hnsRedirect || ensPage)
    insist(shipped !== null || pinned, "web2_prepare_names_approval_pin_required", 409);
  // Refuse here, before anyone signs. The switch and the new version check again.
  if (hnsRedirect) {
    const canonicalIngress = backendConfig.canonicalIngress as { port: number; caFile: string } | undefined;
    insist(canonicalIngress, "web2_prepare_hns_ingress_missing", 409);
    const agent = object(backendConfig.keyAgent);
    await verifySharedBinding(publicIngressFrom(derived.successorPolicyBody.ingress), derived.successorPolicyBody, canonicalIngress, [
      serviceDir, String(backendConfig.wizardDirectory), String(backendConfig.controlDirectory), String(agent.web2SigningDirectory),
      dirname(String(agent.socket)), dirname(String(backendConfig.keyAuthenticationFile)), dirname(String(backendConfig.managedInputsFile)),
    ]);
  }
  if (maintenanceTransition) {
    insist(pinned,
      "web2_prepare_maintenance_approval_pin_required", 409);
  }
  if (dockerBinaryTransition) {
    insist(pinned,
      "web2_prepare_docker_binary_approval_pin_required", 409);
  }
  if (giveUpLive) {
    insist(shipped !== null || pinned,
      "web2_prepare_give_up_live_approval_pin_required", 409);
  }
  requireMaintenanceContinuity(priorPolicy, derived.successorPolicyBody);
  requireDockerBinaryContinuity(priorPolicy, derived.successorPolicyBody);
  installedExecutionPaths(derived.successorBootstrapBody);
  for (const requiredNativeFile of [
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
    "workerd",
    "workerd.capnp",
    "full-launch.mjs",
    "migration-plan.json",
  ]) {
    insist(
      Object.hasOwn(derived.successorBootstrapBody.files, requiredNativeFile),
      "web2_prepare_native_runtime_closure_missing",
      409,
    );
  }
  insist(
    Object.hasOwn(
      derived.successorBootstrapBody.sourceHashes,
      "services/community-application.ts",
    ) &&
      Object.hasOwn(
        derived.successorBootstrapBody.sourceHashes,
        "services/linux-community.ts",
      ),
    "web2_prepare_owning_application_source_missing",
    409,
  );
  const oldPin = priorPolicy.liveClient?.shipmentSha256;
  const newPin = approval.beeShipmentSha256;
  if (oldPin !== undefined) {
    insist(newPin && newPin !== oldPin, "web2_prepare_bee_restage_required", 409);
    insist(primary.archive.archiveSha256 === pairedArchiveSha256,
      "web2_prepare_bee_paired_archive_mismatch", 409);
    await verifyBeeShipment(priorBootstrap, oldPin);
    // Derivation cloned the signed prior selection. Never accept a replacement client.
    derived.successorPolicyBody.liveClient!.shipmentSha256 = newPin;
  } else {
    insist(newPin === undefined, "web2_prepare_bee_restage_unexpected", 409);
  }
  await verifyBeeSuccessor(priorPolicy, derived.successorPolicyBody,
    derived.successorBootstrapBody, primary.archive.archiveSha256);
  validatePolicyContinuityPreStop(
    priorPolicy,
    derived.successorPolicyBody,
    derived.successorBootstrapBody,
    boot.installationId,
  );
  await validateWeb2SuccessorFeatures(
    priorPolicy,
    derived.successorPolicyBody,
    derived.successorBootstrapBody,
    primary.archive.migrationPlanBytes,
  );

  // The update asks all of this again, but by then the site has stopped.
  const nextPolicy = derived.successorPolicyBody;
  await verifyOperatorSigner(priorPolicy, nextPolicy);
  await verifyWeb2DrawingKeySelection(nextPolicy.graph, nextPolicy.privatePractice ?? nextPolicy.privatePracticeTemplate);
  requireCollectorLaunch(priorPolicy, existingLaunch, originalPlan, verifiedCompletedUpgrade?.upgrade, trust, existingLaunchRelease);
  const discussion = await requireDiscussionUpgrade({
    planFiles: await readdir(bindingDir), priorPolicy, successorPolicy: nextPolicy, bootstrap: derived.successorBootstrapBody,
    originalPlan, launch: existingLaunch, launchGraph: existingLaunchRelease.graph,
  });

  // Verify existing private-practice template activation (if present) against immutable original + template.
  const practiceTemplate =
    derived.successorPolicyBody.privatePracticeTemplate ??
    priorPolicy.privatePracticeTemplate;
  if (practiceTemplate) {
    const privatePracticeActivationFile = join(
      dirname(priorPolicy.currentAdmissionFile),
      "web2-private-practice-activation.json",
    );
    try {
      const rawPrivatePractice = await readPrivateText(
        privatePracticeActivationFile,
      );
      if (rawPrivatePractice.length > 0) {
        web2PrivatePracticeActivationBody(
          verifyRecord(
            JSON.parse(rawPrivatePractice) as SignedRecord<unknown>,
            trust,
          ),
          originalPlan,
          practiceTemplate,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  // Verify 17-key legacy backend speech requirement pre-stop and match existing speech when supplied.
  const { reserved: reservedKeyRefs } = await readPreservedCollector({
    backendConfig, originalPlan, trust, priorPolicyBody: priorPolicy, successorPolicyBody: nextPolicy,
  });
  const normalizedServiceSpeech =
    cfg.candidate.serviceSpeech !== undefined
      ? validateServiceSpeechReference(
          cfg.candidate.serviceSpeech,
          reservedKeyRefs,
        )
      : undefined;
  if (backendHasSpeech) validateServiceSpeechReference(backendConfig.speech, reservedKeyRefs);
  if (backendHasSpeech && normalizedServiceSpeech !== undefined) {
    insist(
      canonicalDigest(normalizedServiceSpeech) ===
        canonicalDigest(backendConfig.speech),
      "web2_prepare_service_speech_mismatch",
      409,
    );
  }
  if (
    !backendHasSpeech &&
    !isKnownLegacy17KeyCompatibleBootstrapRelease(derived.successorBootstrapBody)
  ) {
    insist(
      normalizedServiceSpeech !== undefined,
      "web2_prepare_service_speech_required",
      409,
    );
  }
  const validatedReadback =
    cfg.candidate.readback !== undefined
      ? validateReadbackExpectation(cfg.candidate.readback)
      : undefined;

  const { expectedTelegram } = cfg.candidate;
  checkTelegramSelection(priorPolicy, derived.successorPolicyBody, expectedTelegram);
  const telegramSelection = expectedTelegram ? { expectedTelegram } : {};
  const candidateParametersDigest = canonicalDigest({
    ...telegramSelection,
    ...(cfg.candidate.live !== undefined ? { live: cfg.candidate.live } : {}),
    ...(cfg.candidate.telegram !== undefined ? { telegram: cfg.candidate.telegram } : {}),
    ...raised,
    ...(hnsRedirect ? { hnsRedirect } : {}),
    ...(ensMirrorAdmission ? { ensMirrorAdmission } : {}),
    ...(maintenanceTransition ? { maintenanceTransition } : {}),
    ...(dockerBinaryTransition ? { dockerBinaryTransition } : {}),
    ...(giveUpLive ? { giveUpLive } : {}),
    issuedAt: candidateIssuedAt,
    expiresAt: candidateExpiresAt,
    restartDeadlineAt: approval.restartDeadlineAt,
    mirrors: cfg.candidate.mirrors ?? null,
    privatePractice: cfg.candidate.privatePractice ?? null,
    extraStateRoots: cfg.candidate.extraStateRoots ?? null,
    serviceSpeech: normalizedServiceSpeech ?? null,
  });
  insist(
    shipped !== null || candidateParametersDigest === approval.parametersDigest,
    "web2_prepare_approval_parameters_mismatch",
    409,
  );

  // 7. Verify migrations and Web2 schema overlays (same-schema or bounded append-only).
  const priorMigrationPlan = await readVerifiedPriorMigrationPlan(
    priorPolicy.graph.migrationPlanFile,
    priorBootstrap.files["migration-plan.json"]!,
  );
  const successorMigrationPlan = parseMigrationPlanDocument(
    primary.archive.migrationPlanBytes,
    approval.migrationPlanSha256,
  );
  if (discussion) requireDiscussionMigration(derived.successorBootstrapBody, successorMigrationPlan.migrations);
  insist(
    primary.builtArtifacts.files["migration-plan.json"] ===
      approval.migrationPlanSha256,
    "web2_prepare_migration_plan_digest_mismatch",
    409,
  );
  const successorOverlayRefs = successorMigrationPlan.web2Schema.overlays.map(
    ({ name, sha256: s }) => ({ name, sha256: s }),
  );
  insist(
    !primary.buildInputs || (canonical(successorOverlayRefs) === canonical(approval.web2SchemaOverlays) &&
      canonical(successorOverlayRefs) ===
        canonical(primary.buildInputs.web2Schema ?? [])),
    "web2_prepare_overlay_digest_mismatch",
    409,
  );
  const successorMigrationRefs = successorMigrationPlan.migrations.map(
    ({ name, sha256: s }) => ({ name, sha256: s }),
  );
  insist(
    !primary.buildInputs || canonical(successorMigrationRefs) ===
      canonical(primary.buildInputs.migrations),
    "web2_prepare_build_inputs_migrations_mismatch",
    409,
  );
  for (const m of successorMigrationPlan.migrations) {
    insist(
      primary.archive.files["sql/" + m.name] === m.sha256,
      "web2_prepare_sql_archive_ledger_mismatch",
      409,
    );
  }
  for (const o of successorMigrationPlan.web2Schema.overlays) {
    const base = o.name.split("/").at(-1);
    insist(
      typeof base === "string" &&
        base.length > 0 &&
        primary.archive.files["sql/" + base] === o.sha256,
      "web2_prepare_sql_archive_ledger_mismatch",
      409,
    );
  }

  const migrationTransition = await validateAppendOnlyMigrationTransition(
    priorMigrationPlan.migrations,
    successorMigrationPlan.migrations,
  );
  let schemaEquivalenceVerified = false;
  if (migrationTransition.mode === "same_schema") {
    insist(
      canonical(priorMigrationPlan.web2Schema) ===
        canonical(successorMigrationPlan.web2Schema),
      "web2_prepare_schema_drift_refused",
      409,
    );
    await validateWeb2SchemaPlan(priorMigrationPlan.web2Schema, {
      privateDance: selectWeb2PrivateDance(priorMigrationPlan.migrations),
    });
    await validateWeb2SchemaPlan(successorMigrationPlan.web2Schema, {
      privateDance: selectWeb2PrivateDance(successorMigrationPlan.migrations),
    });
  } else {
    insist(
      approval.scope.allowAppendOnlyMigrations === true,
      "web2_prepare_append_only_migration_not_approved",
      409,
    );
    if (approval.scope.allowedMigrationProfileIds !== undefined) {
      insist(
        migrationTransition.profileId !== null &&
          approval.scope.allowedMigrationProfileIds.includes(
            migrationTransition.profileId,
          ),
        "web2_prepare_append_only_profile_not_approved",
        409,
      );
    }
    await verifyAppendOnlySchemaEquivalence(
      priorMigrationPlan,
      successorMigrationPlan,
    );
    schemaEquivalenceVerified = true;
  }

  // 8. Differentiate legacy activation lineage from successor signing admissions.
  const nextGeneration = derived.successorPolicyBody.generation;
  const resolvedBootstrapAdmissionFile =
    cfg.signedInputs?.successorBootstrapFile ??
    cfg.candidate.signingAdmissionPaths?.bootstrapFile ??
    join(cfg.outputs.outputDirectory, "signed-successor-bootstrap.json");
  const resolvedPolicyAdmissionFile =
    cfg.signedInputs?.successorPolicyFile ??
    cfg.candidate.signingAdmissionPaths?.bindingPolicyFile ??
    join(cfg.outputs.outputDirectory, "signed-successor-policy.json");
  assertNormalizedAbsolutePath(
    resolvedBootstrapAdmissionFile,
    "web2_prepare_signing_admission_path_invalid",
  );
  assertNormalizedAbsolutePath(
    resolvedPolicyAdmissionFile,
    "web2_prepare_signing_admission_path_invalid",
  );

  const expectedSigningAdmissions = buildExpectedSigningAdmissions({
    nextGeneration,
    originalPlanGeneration: originalPlan.generation,
    bindingDirectory: bindingDir,
    currentAdmissionFile: join(bindingDir, "web2-upgrade-admission.json"),
    bootstrapFile: resolvedBootstrapAdmissionFile,
    bindingPolicyFile: resolvedPolicyAdmissionFile,
    durableScope: priorPolicy.graph.durableScope,
    hostFingerprint: priorPolicy.hostFingerprint,
    releaseArtifactDigest: derived.successorBootstrapBody.artifactDigest,
    releaseSourceDigest: derived.successorBootstrapBody.sourceDigest,
    targetDigest: derived.targetDigest,
    registrationAuthority: originalPlan.registrationAuthority,
  });

  let signingAdmissionsVerified = false;
  if (cfg.signingAdmissionsFile !== undefined) {
    insist(
      (cfg.signedInputs?.successorBootstrapFile !== undefined ||
        cfg.candidate.signingAdmissionPaths?.bootstrapFile !== undefined) &&
        (cfg.signedInputs?.successorPolicyFile !== undefined ||
          cfg.candidate.signingAdmissionPaths?.bindingPolicyFile !== undefined),
      "web2_prepare_signing_admission_paths_required",
      400,
    );
    const admissionsFile = assertNormalizedAbsolutePath(
      cfg.signingAdmissionsFile,
      "web2_prepare_signing_admissions_path_invalid",
    );
    const suppliedAdmissions = await readPrivateJSON<Web2SigningAdmission[]>(
      admissionsFile,
      MAX_IN_MEMORY_JSON_BYTES,
    );
    verifySigningAdmissions(suppliedAdmissions, {
      nextGeneration,
      originalPlanGeneration: originalPlan.generation,
      bindingDirectory: bindingDir,
      currentAdmissionFile: join(bindingDir, "web2-upgrade-admission.json"),
      bootstrapFile: resolvedBootstrapAdmissionFile,
      bindingPolicyFile: resolvedPolicyAdmissionFile,
      durableScope: priorPolicy.graph.durableScope,
      hostFingerprint: priorPolicy.hostFingerprint,
      releaseArtifactDigest: derived.successorBootstrapBody.artifactDigest,
      releaseSourceDigest: derived.successorBootstrapBody.sourceDigest,
      targetDigest: derived.targetDigest,
      registrationAuthority: originalPlan.registrationAuthority,
    });
    signingAdmissionsVerified = true;
  }

  // 9. Verify any supplied pre-signed inputs against derived unsigned bodies.
  let signedSuccessorBootstrap: SignedRecord<Web2BootstrapRelease> | undefined;
  let signedSuccessorPolicy: SignedRecord<Web2RuntimeBindingPolicy> | undefined;
  let controllerApproval: Web2InstallationPlanCommitment | undefined;

  if (cfg.signedInputs?.successorBootstrapFile !== undefined) {
    const raw = await readPrivateJSON<SignedRecord<Web2BootstrapRelease>>(
      assertNormalizedAbsolutePath(
        cfg.signedInputs.successorBootstrapFile,
        "web2_prepare_signed_bootstrap_path_invalid",
      ),
      MAX_IN_MEMORY_JSON_BYTES,
    );
    const verified = verifyRecord(raw, trust);
    insist(
      canonicalDigest(verified) ===
        canonicalDigest(derived.successorBootstrapBody),
      "web2_prepare_signed_bootstrap_mismatch",
      409,
    );
    signedSuccessorBootstrap = raw;
  }
  if (cfg.signedInputs?.successorPolicyFile !== undefined) {
    const raw = await readPrivateJSON<SignedRecord<Web2RuntimeBindingPolicy>>(
      assertNormalizedAbsolutePath(
        cfg.signedInputs.successorPolicyFile,
        "web2_prepare_signed_policy_path_invalid",
      ),
      MAX_IN_MEMORY_JSON_BYTES,
    );
    const verified = verifyRecord(raw, trust);
    insist(
      canonicalDigest(verified) === canonicalDigest(derived.successorPolicyBody),
      "web2_prepare_signed_policy_mismatch",
      409,
    );
    signedSuccessorPolicy = raw;
  }
  if (cfg.signedInputs?.controllerApprovalFile !== undefined) {
    const raw = await readPrivateJSON<unknown>(
      assertNormalizedAbsolutePath(
        cfg.signedInputs.controllerApprovalFile,
        "web2_prepare_controller_approval_path_invalid",
      ),
      MAX_IN_MEMORY_JSON_BYTES,
    );
    const parsed = parseInstallationPlanCommitment(raw);
    const {
      schema: _schema,
      controllerSignature: _sig,
      ...commitmentFields
    } = parsed;
    insist(
      canonicalDigest(commitmentFields) ===
        canonicalDigest(derived.unsignedControllerCommitment),
      "web2_prepare_controller_approval_mismatch",
      409,
    );
    controllerApproval = parsed;
  }

  const missingSignatures: Web2UpgradePrepareOutcome["missingSignatures"] = [];
  if (!signedSuccessorBootstrap) missingSignatures.push("successorBootstrap");
  if (!signedSuccessorPolicy) missingSignatures.push("successorPolicy");
  if (!controllerApproval) missingSignatures.push("controllerApproval");
  const allSignaturesSupplied = missingSignatures.length === 0;

  // Build unsigned base of Web2UpgradeOperationConfiguration first so its
  // canonical digest is bound into planDigest (and stays stable once signatures are added).
  const keyAgentObj = object(backendConfig.keyAgent);
  const unsignedOperationBase: Web2UpgradeOperationConfiguration = {
    schema: "pirate.linux-web2-upgrade-operation/1",
    installationId: boot.installationId,
    controlDirectory: assertNormalizedAbsolutePath(
      backendConfig.controlDirectory,
      "web2_prepare_control_directory_invalid",
    ),
    trust,
    priorPolicy: signedPriorPolicy,
    keyAuthenticationFile: assertNormalizedAbsolutePath(
      backendConfig.keyAuthenticationFile,
      "web2_prepare_key_auth_file_invalid",
    ),
    keyAgent: {
      socket: assertNormalizedAbsolutePath(
        keyAgentObj.socket,
        "web2_prepare_key_agent_socket_invalid",
      ),
      web2SigningDirectory: assertNormalizedAbsolutePath(
        keyAgentObj.web2SigningDirectory,
        "web2_prepare_key_agent_signing_dir_invalid",
      ),
    },
    rpcTransportUrl: String(backendConfig.rpcTransportUrl),
    policy: wizardObj.policy,
    serviceConfigurationFile,
    ...(normalizedServiceSpeech ? { serviceSpeech: normalizedServiceSpeech } : {}),
    ...(admission ? { ensMirrorAdmissionFile: admission.file } : {}),
    ...telegramSelection,
    ...(validatedReadback ? { readback: validatedReadback } : {}),
  };

  // 10. Compute immutable plan digest and build outputs.
  const planDigest = canonicalDigest({
    schema: "pirate.linux-web2-upgrade-plan/1",
    installationId: boot.installationId,
    originalPlanDigest: canonicalDigest(originalPlan),
    priorPolicyDigest: canonicalDigest(signedPriorPolicy),
    priorBootstrapDigest: canonicalDigest(localConfig.release),
    priorAdmissionDigest,
    unsignedOperationDigest: canonicalDigest(unsignedOperationBase),
    ...(approved
      ? {
          approvalRecordDigest: canonicalDigest(approved.signedApproval),
          approvalTrustPublicKeySha256: approved.approvalTrustPublicKeySha256,
        }
      : { release: cfg.release }),
    normalizedBuildInputsDigest: primary.normalizedBuildInputsDigest,
    artifactDigest: approval.artifactDigest,
    sourceDigest: approval.sourceDigest,
    fileModesDigest: approval.fileModesDigest,
    lockfiles: primary.lockfiles,
    migrationTransition: {
      mode: migrationTransition.mode,
      profileId: migrationTransition.profileId,
      priorLedgerDigest: migrationTransition.priorLedgerDigest,
      successorLedgerDigest: migrationTransition.successorLedgerDigest,
      appendedDigest: migrationTransition.appendedDigest,
    },
    successorBootstrapBodyDigest: canonicalDigest(derived.successorBootstrapBody),
    successorPolicyBodyDigest: canonicalDigest(derived.successorPolicyBody),
    targetDigest: derived.targetDigest,
    unsignedControllerCommitmentDigest: canonicalDigest(
      derived.unsignedControllerCommitment,
    ),
  });

  const priorFiles = priorBootstrap.files;
  const targetFiles = derived.successorBootstrapBody.files;
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  let unchangedCount = 0;
  for (const path of Object.keys(targetFiles).sort()) {
    if (!Object.hasOwn(priorFiles, path)) added.push(path);
    else if (priorFiles[path] !== targetFiles[path]) changed.push(path);
    else unchangedCount++;
  }
  for (const path of Object.keys(priorFiles).sort()) {
    if (!Object.hasOwn(targetFiles, path)) removed.push(path);
  }

  const reviewDiff: Web2UpgradeReviewDiff = {
    schema: "pirate.linux-web2-upgrade-review-diff/1",
    planDigest,
    installationId: boot.installationId,
    origin: priorPolicy.origin,
    releaseId: approval.releaseId,
    ...(cfg.candidate.live !== undefined || selectsPaidLive(priorPolicy.live) ? { livePolicyDigest } : {}),
    ...(maintenanceTransition ? { maintenanceTransition } : {}),
    ...(dockerBinaryTransition ? { dockerBinaryTransition } : {}),
    ...(giveUpLive ? { giveUpLive } : {}),
    ...(cfg.candidate.telegram !== undefined ? { addedTelegram: derived.successorPolicyBody.telegram } : {}),
    ...raised,
    ...(replacement && { ensPageChange: replacement.change }),
    ...(hnsRedirect || ensPage
      ? { addedNames: { ...(hnsRedirect ? { hns: hnsRedirect.hnsHostname } : {}), ...(ensPage ? { ens: ensPage.ens } : {}) } } : {}),
    generation: {
      originalPlan: originalPlan.generation,
      prior: priorPolicy.generation,
      target: nextGeneration,
    },
    source: {
      priorHead: priorBootstrap.sourceHead,
      targetHead: approval.sourceHead,
      priorTree: priorBootstrap.sourceTree,
      targetTree: approval.sourceTree,
    },
    releaseRoot: {
      prior: priorPolicy.graph.releaseRoot,
      target: derived.successorPolicyBody.graph.releaseRoot,
    },
    imageId: {
      prior: priorBootstrap.imageId,
      target: approval.imageId,
    },
    files: {
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      unchangedCount,
      sampleAdded: added.slice(0, 25),
      sampleRemoved: removed.slice(0, 25),
      sampleChanged: changed.slice(0, 25),
    },
    lockfiles: primary.lockfiles,
    containers: priorPolicy.target.containers.map((priorSpec) => {
      const nextSpec = derived.successorPolicyBody.target.containers.find(
        (c) => c.key === priorSpec.key,
      )!;
      const priorRoles = new Set(priorSpec.roles);
      return {
        key: priorSpec.key,
        priorName: priorSpec.name,
        targetName: nextSpec.name,
        priorImageId: priorSpec.imageId,
        targetImageId: nextSpec.imageId,
        addedRoles: nextSpec.roles.filter((r) => !priorRoles.has(r)),
        addedMountCount: nextSpec.mounts.length - priorSpec.mounts.length,
      };
    }),
    migrationTransition: {
      mode: migrationTransition.mode,
      profileId: migrationTransition.profileId,
      priorCount: migrationTransition.priorCount,
      successorCount: migrationTransition.successorCount,
      appendedMigrations: migrationTransition.appended.map(({ name, sha256: s }) => ({
        name,
        sha256: s,
      })),
      schemaEquivalenceVerified,
      overlayDigests: successorOverlayRefs,
    },
    reproducibleBuild: {
      rawInventorySha256Identical,
      normalizedBuildInputsIdentical: true,
      normalizedBuildInputsDigest: primary.normalizedBuildInputsDigest,
      archiveContentsIdentical: true,
      archiveModesIdentical: true,
      fileModesDigest: approval.fileModesDigest,
      primaryArchiveSha256: primary.archive.archiveSha256,
      pairedArchiveSha256,
    },
    signingAdmissions: {
      verified: signingAdmissionsVerified,
      successorGeneration: nextGeneration,
      legacyActivationGeneration: originalPlan.generation,
    },
    ...(approved
      ? {
          approval: {
            releaseId: approval.releaseId,
            trustKeyId: approved.approvalTrust.keyId,
            trustPublicKeySha256: approved.approvalTrustPublicKeySha256,
            restartDeadlineAt: approval.restartDeadlineAt,
          },
        }
      : {
          release: {
            shipmentSha256: cfg.release!.shipmentSha256,
            restartDeadlineAt: approval.restartDeadlineAt,
          },
        }),
  };

  const signingRequest: Web2UpgradeSigningRequest = {
    schema: "pirate.linux-web2-upgrade-signing-request/1",
    planDigest,
    installationId: boot.installationId,
    targetDigest: derived.targetDigest,
    requiredSigners: {
      hostIssuer: {
        keyId: trust.keyId,
        spkiSha256: canonicalPublicKeyIdentity(trust),
      },
      controller: {
        address: requiredControllerSigner,
        chainId: derived.controllerCommitmentTypedData.domain.chainId,
        verifyingContract:
          derived.controllerCommitmentTypedData.domain.verifyingContract,
      },
      ...(approved
        ? {
            releaseApproval: {
              keyId: approved.approvalTrust.keyId,
              spkiSha256: approved.approvalTrustPublicKeySha256,
            },
          }
        : {}),
    },
    ...(cfg.release ? { shipmentSha256: cfg.release.shipmentSha256 } : {}),
    successorBootstrapBody: derived.successorBootstrapBody,
    successorPolicyBody: derived.successorPolicyBody,
    unsignedControllerCommitment: derived.unsignedControllerCommitment,
    controllerCommitmentTypedData: derived.controllerCommitmentTypedData,
    expectedSigningAdmissions,
  };

  // Always emit an actual Web2UpgradeOperationConfiguration matching
  // web2-upgrade-cli.ts schema, omitting any missing optional signed inputs.
  const operationConfig: Web2UpgradeOperationConfiguration = {
    ...unsignedOperationBase,
    ...(signedSuccessorBootstrap
      ? { successorBootstrap: signedSuccessorBootstrap }
      : {}),
    ...(signedSuccessorPolicy ? { successorPolicy: signedSuccessorPolicy } : {}),
    ...(controllerApproval ? { controllerApproval } : {}),
  };

  // Re-check validity window right before writing outputs to refuse expiry during archive scan.
  const writeNowMs = nowFn();
  insist(
    Number.isSafeInteger(writeNowMs) &&
      writeNowMs < approval.restartDeadlineAt,
    "web2_prepare_approval_restart_deadline_expired",
    409,
  );
  insist(
    writeNowMs < candidateExpiresAt,
    "web2_prepare_candidate_window_invalid",
    409,
  );

  if (priorPolicy.ensMirrorAdmissionSha256 !== undefined) {
    const runtime = await readPrivateJSON<{ wizardDirectory: string }>(localConfig.runtimeProfileFile);
    insist(runtime.wizardDirectory === wizardDirectory, "web2_prepare_backend_configuration_mismatch", 409);
    await requireFirstEnsPublishContinuity(wizardDirectory, priorPolicy, derived.successorPolicyBody);
  }

  const outDir = cfg.outputs.outputDirectory;
  await ensureFreshPrivateOutputDirectory(outDir);
  const reviewDiffFile = await writePrivateExclusiveJSON(
    outDir,
    "review-diff.json",
    reviewDiff,
  );
  const signingRequestFile = await writePrivateExclusiveJSON(
    outDir,
    "signing-request.json",
    signingRequest,
  );
  const operationConfigFile = await writePrivateExclusiveJSON(
    outDir,
    "operation-config.json",
    operationConfig,
  );

  const outcome: Web2UpgradePrepareOutcome = {
    schema: "pirate.linux-web2-upgrade-prepare-summary/1",
    planDigest,
    installationId: boot.installationId,
    priorGeneration: priorPolicy.generation,
    targetGeneration: nextGeneration,
    allSignaturesSupplied,
    missingSignatures,
    controllerSignatureVerification: controllerApproval
      ? "deferred_to_runner_chain_authority"
      : "not_supplied",
    reproducibleBuild: {
      rawInventorySha256Identical,
      normalizedBuildInputsIdentical: true,
      archiveContentsIdentical: true,
      archiveModesIdentical: true,
    },
    outputPaths: {
      reviewDiffFile,
      signingRequestFile,
      operationConfigFile,
      planSummaryFile: join(outDir, "plan-summary.json"),
    },
  };
  await writePrivateExclusiveJSON(outDir, "plan-summary.json", outcome);
  return outcome;
}
