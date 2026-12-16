import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Hex } from "viem";
import { canonical, integer, object, text } from "../../packages/community/common.ts";
import {
  MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS,
  verifyCommittedUpdateDiff,
  verifyNonExportCustodyProof,
  type CommittedUpdateDiffInput,
  type VerifyCustodyProofInput,
} from "../../packages/community-names/hns-custody-verifier.ts";
import type { DsRecord } from "../../packages/community-names/hns-ds-lifecycle.ts";
import {
  entranceTlsaOwner,
  parseEntranceHostname,
  probeEntranceDnssecChain,
  reconcileEntranceRecords,
  validateEntranceLeafCertificate,
  type EntranceDnssecVerificationResult,
  type EntranceReconcileReceipt,
  type EntranceReconcileRetryRecord,
} from "../../packages/community-names/hns-entrance-records.ts";
import {
  normalizeFqdn,
  type PowerDnsClient,
} from "../../packages/community-names/pirate-zone-publisher.ts";
import type { OperationLease } from "./backend-state.ts";
import {
  hnsRedirectEntranceFrom,
  startHnsRedirectEntrance,
  verifyHnsEntranceTlsFiles,
  verifyHnsRedirectEntrance,
  type HnsRedirectEntrance,
  type HnsRedirectEntranceVerification,
  type VerifyHnsRedirectEntranceOptions,
} from "./hns-redirect-entrance.ts";

export const HNS_ENTRANCE_E2E_RECEIPT_SCHEMA =
  "pirate.hns-entrance-e2e-receipt/1" as const;

const MAX_CERT_FILE_BYTES = 65536;
const DEFAULT_MIN_CERT_REMAINING_VALIDITY_MS = 3_600_000;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const HEX_SHA384_RE = /^[0-9a-f]{96}$/;

export interface HnsEntranceDnsAuthority {
  host: string;
  port: number;
}

export interface HnsEntranceParentDsSource {
  mode: "operator_supplied_proof";
  root: string;
  branch: "retain" | "replace";
  keyTags: number[];
  verifiedKskKeyTag: number;
  verifiedTxtSignerKeyTag: number;
  issuedAtSeconds: number;
  observedAtSeconds: number;
  challengeWindowSeconds: number;
  custodyEvidenceSha256: string;
}

export type HnsEntranceCustodyEvidenceInput =
  | VerifyCustodyProofInput
  | {
      proofInput: VerifyCustodyProofInput;
      commitDiffInput?: CommittedUpdateDiffInput;
    };

export interface HnsEntranceReconcileSummary {
  action: "patched" | "unchanged";
  serial: number;
  tlsaOwner: string;
  activeKeyTags: number[];
  preservedRrsetCount: number;
  attempts: number;
  retryEvidence: EntranceReconcileRetryRecord[];
  warnings: string[];
  minCertValidTo: string;
}

export class HnsEntranceJoinError extends Error {
  readonly code: string;
  readonly reconcile: HnsEntranceReconcileSummary | null;

  constructor(options: {
    code: string;
    reconcile: HnsEntranceReconcileSummary | null;
    cause?: unknown;
  }) {
    const reconcileTag = options.reconcile
      ? ` (reconcileAction=${options.reconcile.action}, serial=${options.reconcile.serial}, attempts=${options.reconcile.attempts})`
      : "";
    super(`${options.code}${reconcileTag}`, { cause: options.cause });
    this.name = "HnsEntranceJoinError";
    this.code = options.code;
    this.reconcile = options.reconcile;
  }
}

export interface HnsEntranceDnssecProbeSummary {
  transport: "udp" | "tcp";
  zone: string;
  tlsaOwner: string;
  matchedDsCount: number;
  verifiedDnskeyKeyTags: number[];
  verifiedSoaKeyTags: number[];
  verifiedNsKeyTags: number[];
  verifiedAddressKeyTags: number[];
  verifiedTlsaKeyTags: number[];
  observedTlsa: string[];
  observedIpv4: string[];
  observedIpv6: string[];
  minRrsigValidTo: string | null;
}

export interface HnsEntranceE2eReceipt {
  schema: typeof HNS_ENTRANCE_E2E_RECEIPT_SCHEMA;
  installationId: string;
  communityId: Hex;
  hnsHostname: string;
  canonicalOrigin: string;
  httpsPort: number;
  parentDsSource: HnsEntranceParentDsSource;
  reconcile: HnsEntranceReconcileSummary | null;
  dnssec: {
    udp: HnsEntranceDnssecProbeSummary;
    tcp: HnsEntranceDnssecProbeSummary;
  };
  entrance: {
    tlsProtocol: "TLSv1.3";
    peerSpkiSha256: string;
    certValidTo: string;
    minPinnedCertValidTo: string;
    redirectStatus: 302;
    redirectLocation: string;
    negativeControls: HnsRedirectEntranceVerification["negativeControls"];
    destination: HnsRedirectEntranceVerification["destination"];
  };
  validTo: string;
  receiptSha256: string;
}

export type HnsRedirectEntranceHandle = Awaited<
  ReturnType<typeof startHnsRedirectEntrance>
>;

export interface VerifyJoinedHnsEntranceOptions {
  entrance: unknown;
  rotationCertFiles?: readonly string[];
  dnsAuthority: HnsEntranceDnsAuthority;
  /** Raw Handshake custody proof inputs verified in-process via G3 to derive parent DS. */
  custodyEvidence: HnsEntranceCustodyEvidenceInput;
  /** Explicit IPv4 expectations (pass `[]` for IPv6-only). */
  expectedIpv4: readonly string[];
  /** Explicit IPv6 expectations (pass `[]` for IPv4-only). */
  expectedIpv6: readonly string[];
  dnssecExpectedSpkiSha256?: readonly string[];
  verifyOptions?: VerifyHnsRedirectEntranceOptions;
  nowMs?: number;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
  minCertRemainingValidityMs?: number;
}

export interface ReconcileAndVerifyHnsEntranceOptions
  extends VerifyJoinedHnsEntranceOptions {
  pdns: PowerDnsClient;
  /** Explicit IPv4 target addresses (pass `[]` for IPv6-only). */
  ipv4Addresses: readonly string[];
  /** Explicit IPv6 target addresses (pass `[]` for IPv4-only). */
  ipv6Addresses: readonly string[];
  ttl?: number;
  maxConcurrentRetries?: number;
}

export interface StartAndVerifyHnsEntranceOptions
  extends VerifyJoinedHnsEntranceOptions {
  lease: OperationLease;
  assertCurrent?: () => Promise<void>;
  bindHost?: string;
  pdns?: PowerDnsClient;
  ipv4Addresses?: readonly string[];
  ipv6Addresses?: readonly string[];
  ttl?: number;
  maxConcurrentRetries?: number;
  startupTimeoutMs?: number;
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

function assertDnsAuthority(authority: HnsEntranceDnsAuthority): void {
  assert(
    typeof authority.host === "string" &&
      authority.host.trim().length > 0 &&
      Number.isSafeInteger(authority.port) &&
      authority.port >= 1 &&
      authority.port <= 65535,
    "hns_entrance_dns_authority_invalid",
  );
}

async function readCanonicalCertFile(filePath: string): Promise<Buffer> {
  assert(
    typeof filePath === "string" &&
      isAbsolute(filePath) &&
      normalize(filePath) === filePath &&
      filePath !== "/" &&
      !/[\x00-\x1f\x7f]/.test(filePath),
    "hns_entrance_cert_path_invalid",
  );
  assert.equal(
    await realpath(filePath),
    filePath,
    "hns_entrance_cert_file_not_canonical",
  );
  const before = await lstat(filePath);
  assert(before.isFile() && before.nlink === 1, "hns_entrance_cert_file_invalid");
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    assert(
      stat.dev === before.dev &&
        stat.ino === before.ino &&
        stat.isFile() &&
        stat.nlink === 1 &&
        stat.size > 0 &&
        stat.size <= MAX_CERT_FILE_BYTES,
      "hns_entrance_cert_file_invalid",
    );
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function parseVerifiedDsRecord(value: unknown): DsRecord {
  const row = object(value);
  const keyTag = integer(row.keyTag, 0, 65535);
  const algorithm = integer(row.algorithm, 1, 255);
  const digestType = integer(row.digestType, 1, 255);
  const digest = text(row.digest, 128).trim().toLowerCase();
  assert(
    (digestType === 2 && HEX_SHA256_RE.test(digest)) ||
      (digestType === 4 && HEX_SHA384_RE.test(digest)),
    "hns_entrance_custody_ds_invalid",
  );
  return { keyTag, algorithm, digestType, digest };
}

function assertNotPrecomputedCustodyResult(row: Record<string, unknown>): void {
  assert(
    !Object.hasOwn(row, "ok") &&
      !Object.hasOwn(row, "anchoredDs") &&
      !Object.hasOwn(row, "replacementDs") &&
      !Object.hasOwn(row, "custody") &&
      !Object.hasOwn(row, "commitDiff"),
    "hns_entrance_custody_raw_input_required",
  );
}

/**
 * Verify operator-supplied raw Handshake custody inputs in-process via
 * `verifyNonExportCustodyProof` (and `verifyCommittedUpdateDiff` when `replace`
 * requires an HSD UPDATE) without trusting any pre-computed `ok` result.
 *
 * Evidence boundary (`operator_supplied_proof`):
 * Neither time nor parent DS is independently anchored by an operator-supplied
 * signed input alone. Before live use, the live tool must fetch the `hsd`
 * resource with block height and name state, issue the nonce, take both
 * timestamps locally, and fetch `DNSKEY`/`TXT`/`RRSIG` in one run under 300s.
 */
export function verifyCustodyEvidenceForParentDs(
  input: unknown,
  expectedZone: string,
): { parentDs: DsRecord[]; source: HnsEntranceParentDsSource } {
  const envelope = object(input);
  assertNotPrecomputedCustodyResult(envelope);

  let proofInput: VerifyCustodyProofInput;
  let commitDiffInput: CommittedUpdateDiffInput | undefined;
  if (Object.hasOwn(envelope, "proofInput")) {
    const allowedWrapperKeys = Object.hasOwn(envelope, "commitDiffInput")
      ? ["proofInput", "commitDiffInput"]
      : ["proofInput"];
    const actualKeys = Object.keys(envelope);
    assert(
      actualKeys.length === allowedWrapperKeys.length &&
        allowedWrapperKeys.every((key) => Object.hasOwn(envelope, key)),
      "hns_entrance_custody_evidence_envelope_invalid",
    );
    const proofRow = object(envelope.proofInput);
    assertNotPrecomputedCustodyResult(proofRow);
    proofInput = proofRow as unknown as VerifyCustodyProofInput;
    if (envelope.commitDiffInput !== undefined) {
      const diffRow = object(envelope.commitDiffInput);
      assert(
        !Object.hasOwn(diffRow, "ok") &&
          !Object.hasOwn(diffRow, "reasons") &&
          !Object.hasOwn(diffRow, "candidateSha256"),
        "hns_entrance_custody_raw_input_required",
      );
      commitDiffInput = diffRow as unknown as CommittedUpdateDiffInput;
    }
  } else {
    proofInput = envelope as unknown as VerifyCustodyProofInput;
  }

  const proofResult = verifyNonExportCustodyProof(proofInput);
  assert(
    proofResult.ok === true && proofResult.reasons.length === 0,
    `hns_entrance_custody_proof_failed:${proofResult.reasons.join(",")}`,
  );
  const root = normalizeFqdn(proofResult.root);
  const wantedZone = normalizeFqdn(expectedZone);
  assert(root === wantedZone, "hns_entrance_custody_zone_mismatch");

  const challengeWindowSeconds =
    proofInput.nowSeconds - proofInput.issuedAtSeconds;
  assert(
    Number.isSafeInteger(challengeWindowSeconds) &&
      challengeWindowSeconds >= 0 &&
      challengeWindowSeconds <= MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS,
    "hns_entrance_custody_window_invalid",
  );
  assert(
    typeof proofResult.verifiedKskKeyTag === "number" &&
      typeof proofResult.verifiedTxtSignerKeyTag === "number",
    "hns_entrance_custody_signer_tags_missing",
  );

  let rawDsList: readonly DsRecord[] | undefined;
  if (proofResult.branch === "retain") {
    assert(
      proofResult.updateRequired === false,
      "hns_entrance_custody_retain_update_unexpected",
    );
    rawDsList = proofResult.anchoredDs;
  } else {
    rawDsList = proofResult.replacementDs;
    if (proofResult.updateRequired === true) {
      assert(
        commitDiffInput !== undefined,
        "hns_entrance_custody_update_uncommitted",
      );
      const diffResult = verifyCommittedUpdateDiff(commitDiffInput);
      assert(
        diffResult.ok === true && diffResult.reasons.length === 0,
        `hns_entrance_custody_commit_diff_failed:${diffResult.reasons.join(",")}`,
      );
      const expectedCandidateSha = text(
        proofResult.candidateResourceSha256,
        128,
      ).toLowerCase();
      const observedCandidateSha = text(
        diffResult.candidateSha256,
        128,
      ).toLowerCase();
      assert(
        expectedCandidateSha === observedCandidateSha,
        "hns_entrance_custody_commit_diff_mismatch",
      );
    }
  }

  assert(
    Array.isArray(rawDsList) && rawDsList.length > 0,
    "hns_entrance_custody_ds_missing",
  );
  const byKey = new Map<string, DsRecord>();
  for (const entry of rawDsList) {
    const parsed = parseVerifiedDsRecord(entry);
    byKey.set(
      `${parsed.keyTag}:${parsed.algorithm}:${parsed.digestType}:${parsed.digest}`,
      parsed,
    );
  }
  const parentDs = Array.from(byKey.values()).sort((a, b) =>
    a.keyTag !== b.keyTag
      ? a.keyTag - b.keyTag
      : a.digestType !== b.digestType
        ? a.digestType - b.digestType
        : a.digest.localeCompare(b.digest),
  );
  const keyTags = Array.from(new Set(parentDs.map((d) => d.keyTag))).sort(
    (a, b) => a - b,
  );
  const custodyEvidenceSha256 = createHash("sha256")
    .update(canonical(input), "utf8")
    .digest("hex");

  return {
    parentDs,
    source: {
      mode: "operator_supplied_proof",
      root,
      branch: proofResult.branch,
      keyTags,
      verifiedKskKeyTag: proofResult.verifiedKskKeyTag,
      verifiedTxtSignerKeyTag: proofResult.verifiedTxtSignerKeyTag,
      issuedAtSeconds: proofInput.issuedAtSeconds,
      observedAtSeconds: proofInput.nowSeconds,
      challengeWindowSeconds,
      custodyEvidenceSha256,
    },
  };
}

function assertExplicitAddressFamilies(
  ipv4: readonly string[],
  ipv6: readonly string[],
): void {
  assert(
    Array.isArray(ipv4) && Array.isArray(ipv6),
    "hns_entrance_explicit_address_families_required",
  );
  assert(
    ipv4.length > 0 || ipv6.length > 0,
    "hns_entrance_address_required",
  );
}

async function loadAndValidateEntranceCerts(
  entrance: HnsRedirectEntrance,
  rotationCertFiles: readonly string[] | undefined,
  nowMs: number | undefined,
  minRemainingValidityMs: number | undefined,
): Promise<{
  certBuffers: Buffer[];
  activeSpkiSha256: string;
  activeCertValidToMs: number;
  activeCertValidToIso: string;
  minPinnedCertValidToMs: number;
  minPinnedCertValidToIso: string;
}> {
  const extraFiles = rotationCertFiles ?? [];
  assert(
    extraFiles.length <= 1,
    "hns_entrance_rotation_cert_limit_exceeded",
  );
  const effectiveMinRemainingMs =
    minRemainingValidityMs ?? DEFAULT_MIN_CERT_REMAINING_VALIDITY_MS;

  const activePem = await readCanonicalCertFile(entrance.tlsCertFile);
  const activeValidated = validateEntranceLeafCertificate({
    cert: activePem,
    expectedHostname: entrance.hnsHostname,
    nowMs,
    minRemainingValidityMs: effectiveMinRemainingMs,
  });
  assert(
    entrance.allowedSpkiSha256.includes(activeValidated.spkiSha256),
    "hns_entrance_active_spki_not_allowed",
  );

  const certBuffers: Buffer[] = [activePem];
  const validatedDigests = new Set<string>([activeValidated.spkiSha256]);
  let minPinnedCertValidToMs = activeValidated.validToMs;

  for (const certFile of extraFiles) {
    const pem = await readCanonicalCertFile(certFile);
    const validated = validateEntranceLeafCertificate({
      cert: pem,
      expectedHostname: entrance.hnsHostname,
      nowMs,
      minRemainingValidityMs: effectiveMinRemainingMs,
    });
    if (validated.validToMs < minPinnedCertValidToMs) {
      minPinnedCertValidToMs = validated.validToMs;
    }
    certBuffers.push(pem);
    validatedDigests.add(validated.spkiSha256);
  }

  const expectedPins = [...entrance.allowedSpkiSha256].sort();
  const actualPins = Array.from(validatedDigests).sort();
  assert(
    expectedPins.length === actualPins.length &&
      expectedPins.every((pin, index) => pin === actualPins[index]),
    "hns_entrance_cert_pin_set_mismatch",
  );

  return {
    certBuffers,
    activeSpkiSha256: activeValidated.spkiSha256,
    activeCertValidToMs: activeValidated.validToMs,
    activeCertValidToIso: activeValidated.validToIso,
    minPinnedCertValidToMs,
    minPinnedCertValidToIso: new Date(minPinnedCertValidToMs).toISOString(),
  };
}

function summarizeDnssecProbe(
  transport: "udp" | "tcp",
  result: EntranceDnssecVerificationResult,
): HnsEntranceDnssecProbeSummary {
  return {
    transport,
    zone: result.zone,
    tlsaOwner: result.tlsaOwner,
    matchedDsCount: result.matchedDsCount,
    verifiedDnskeyKeyTags: [...result.verifiedDnskeyKeyTags],
    verifiedSoaKeyTags: [...result.verifiedSoaKeyTags],
    verifiedNsKeyTags: [...result.verifiedNsKeyTags],
    verifiedAddressKeyTags: [...result.verifiedAddressKeyTags],
    verifiedTlsaKeyTags: [...result.verifiedTlsaKeyTags],
    observedTlsa: result.observedTlsa
      .map((record) => record.certificateAssociationData)
      .sort(),
    observedIpv4: [...result.observedIpv4],
    observedIpv6: [...result.observedIpv6],
    minRrsigValidTo: result.minRrsigValidToIso,
  };
}

function summarizeReconcileReceipt(
  receipt: EntranceReconcileReceipt,
): HnsEntranceReconcileSummary {
  return {
    action: receipt.action,
    serial: receipt.serial,
    tlsaOwner: receipt.tlsaOwner,
    activeKeyTags: [...receipt.activeKeyTags],
    preservedRrsetCount: receipt.preservedRrsetCount,
    attempts: receipt.attempts,
    retryEvidence: receipt.retryEvidence.map((entry) => ({
      ...entry,
      changedRecords: entry.changedRecords.map((record) => ({
        ...record,
        ...(record.beforeRecords !== undefined
          ? { beforeRecords: [...record.beforeRecords] }
          : {}),
        ...(record.afterRecords !== undefined
          ? { afterRecords: [...record.afterRecords] }
          : {}),
      })),
    })),
    warnings: [...receipt.warnings],
    minCertValidTo: receipt.minCertValidToIso,
  };
}

function earliestIsoTimestamp(candidates: readonly (string | null)[]): string {
  const validMs = candidates
    .filter((value): value is string => typeof value === "string")
    .map((value) => Date.parse(value))
    .filter((ms) => Number.isFinite(ms));
  assert(validMs.length > 0, "hns_entrance_valid_to_missing");
  return new Date(Math.min(...validMs)).toISOString();
}

function buildFrozenReceipt(input: {
  entrance: HnsRedirectEntrance;
  parentDsSource: HnsEntranceParentDsSource;
  reconcile: HnsEntranceReconcileSummary | null;
  udp: HnsEntranceDnssecProbeSummary;
  tcp: HnsEntranceDnssecProbeSummary;
  verification: HnsRedirectEntranceVerification;
  certValidTo: string;
  minPinnedCertValidTo: string;
}): Readonly<HnsEntranceE2eReceipt> {
  const validTo = earliestIsoTimestamp([
    input.minPinnedCertValidTo,
    input.udp.minRrsigValidTo,
    input.tcp.minRrsigValidTo,
  ]);
  const body = {
    schema: HNS_ENTRANCE_E2E_RECEIPT_SCHEMA,
    installationId: input.entrance.installationId,
    communityId: input.entrance.communityId,
    hnsHostname: input.entrance.hnsHostname,
    canonicalOrigin: input.entrance.canonicalOrigin,
    httpsPort: input.entrance.httpsPort,
    parentDsSource: {
      ...input.parentDsSource,
      keyTags: [...input.parentDsSource.keyTags],
    },
    reconcile: input.reconcile,
    dnssec: {
      udp: input.udp,
      tcp: input.tcp,
    },
    entrance: {
      tlsProtocol: input.verification.tlsProtocol,
      peerSpkiSha256: input.verification.peerSpkiSha256,
      certValidTo: input.certValidTo,
      minPinnedCertValidTo: input.minPinnedCertValidTo,
      redirectStatus: input.verification.redirectStatus,
      redirectLocation: input.verification.redirectLocation,
      negativeControls: { ...input.verification.negativeControls },
      destination: { ...input.verification.destination },
    },
    validTo,
  };
  const receiptSha256 = createHash("sha256")
    .update(canonical(body), "utf8")
    .digest("hex");
  return deepFreeze({ ...body, receiptSha256 });
}

function isTransientConnectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE";
}

async function verifyEntranceWhenReady(
  entrance: HnsRedirectEntrance,
  verifyOptions: VerifyHnsRedirectEntranceOptions | undefined,
  startupTimeoutMs: number,
): Promise<HnsRedirectEntranceVerification> {
  const deadline = performance.now() + startupTimeoutMs;
  for (;;) {
    try {
      return await verifyHnsRedirectEntrance(entrance, verifyOptions);
    } catch (error) {
      if (!isTransientConnectError(error) || performance.now() >= deadline) {
        throw error;
      }
      await delay(50);
    }
  }
}

async function runJoinedVerification(input: {
  entrance: HnsRedirectEntrance;
  parentDsSource: HnsEntranceParentDsSource;
  reconcile: HnsEntranceReconcileSummary | null;
  dnsAuthority: HnsEntranceDnsAuthority;
  parentDs: readonly DsRecord[];
  expectedIpv4: readonly string[];
  expectedIpv6: readonly string[];
  dnssecExpectedSpkiSha256?: readonly string[];
  verifyOptions?: VerifyHnsRedirectEntranceOptions;
  certValidTo: string;
  minPinnedCertValidTo: string;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
  startupTimeoutMs?: number;
}): Promise<Readonly<HnsEntranceE2eReceipt>> {
  assertDnsAuthority(input.dnsAuthority);
  assertExplicitAddressFamilies(input.expectedIpv4, input.expectedIpv6);
  const expectedTlsaOwner = entranceTlsaOwner(
    input.entrance.hnsHostname,
    input.entrance.httpsPort,
  );
  const expectedSpki =
    input.dnssecExpectedSpkiSha256 ?? input.entrance.allowedSpkiSha256;

  const failWithContext = (code: string, cause?: unknown): never => {
    throw new HnsEntranceJoinError({
      code,
      reconcile: input.reconcile,
      cause,
    });
  };

  try {
    const [udpResult, tcpResult] = await Promise.all([
      probeEntranceDnssecChain({
        host: input.dnsAuthority.host,
        port: input.dnsAuthority.port,
        transport: "udp",
        hostname: input.entrance.hnsHostname,
        parentDs: input.parentDs,
        expectedSpkiSha256: expectedSpki,
        expectedIpv4: input.expectedIpv4,
        expectedIpv6: input.expectedIpv6,
        tlsaPort: input.entrance.httpsPort,
        ...(input.nowSeconds !== undefined ? { nowSeconds: input.nowSeconds } : {}),
        ...(input.minRrsigMarginSeconds !== undefined
          ? { minRrsigMarginSeconds: input.minRrsigMarginSeconds }
          : {}),
      }),
      probeEntranceDnssecChain({
        host: input.dnsAuthority.host,
        port: input.dnsAuthority.port,
        transport: "tcp",
        hostname: input.entrance.hnsHostname,
        parentDs: input.parentDs,
        expectedSpkiSha256: expectedSpki,
        expectedIpv4: input.expectedIpv4,
        expectedIpv6: input.expectedIpv6,
        tlsaPort: input.entrance.httpsPort,
        ...(input.nowSeconds !== undefined ? { nowSeconds: input.nowSeconds } : {}),
        ...(input.minRrsigMarginSeconds !== undefined
          ? { minRrsigMarginSeconds: input.minRrsigMarginSeconds }
          : {}),
      }),
    ]);

    if (!udpResult.valid) {
      failWithContext(`hns_entrance_dnssec_udp_failed:${udpResult.errors.join(",")}`);
    }
    if (!tcpResult.valid) {
      failWithContext(`hns_entrance_dnssec_tcp_failed:${tcpResult.errors.join(",")}`);
    }

    const verification =
      input.startupTimeoutMs !== undefined
        ? await verifyEntranceWhenReady(
            input.entrance,
            input.verifyOptions,
            input.startupTimeoutMs,
          )
        : await verifyHnsRedirectEntrance(input.entrance, input.verifyOptions);

    const udpSummary = summarizeDnssecProbe("udp", udpResult);
    const tcpSummary = summarizeDnssecProbe("tcp", tcpResult);

    assert(
      udpSummary.tlsaOwner === expectedTlsaOwner &&
        tcpSummary.tlsaOwner === expectedTlsaOwner,
      "hns_entrance_dnssec_tlsa_owner_mismatch",
    );
    assert(
      udpSummary.observedTlsa.length === tcpSummary.observedTlsa.length &&
        udpSummary.observedTlsa.every(
          (digest, index) => digest === tcpSummary.observedTlsa[index],
        ),
      "hns_entrance_dnssec_udp_tcp_tlsa_divergence",
    );
    assert(
      udpSummary.observedTlsa.includes(verification.peerSpkiSha256) &&
        tcpSummary.observedTlsa.includes(verification.peerSpkiSha256),
      "hns_entrance_dnssec_tlsa_peer_spki_mismatch",
    );

    return buildFrozenReceipt({
      entrance: input.entrance,
      parentDsSource: input.parentDsSource,
      reconcile: input.reconcile,
      udp: udpSummary,
      tcp: tcpSummary,
      verification,
      certValidTo: input.certValidTo,
      minPinnedCertValidTo: input.minPinnedCertValidTo,
    });
  } catch (error) {
    if (error instanceof HnsEntranceJoinError) {
      throw error;
    }
    const code =
      error instanceof Error && error.message.trim().length > 0
        ? error.message.trim().split(/\r?\n/, 1)[0]!
        : "hns_entrance_join_verification_failed";
    throw new HnsEntranceJoinError({
      code,
      reconcile: input.reconcile,
      cause: error,
    });
  }
}

/** Fail closed if `(host, port)` is already occupied so wildcard ingress ports
 * are never collided with or disturbed. */
export async function assertEntrancePortAvailable(
  host: string,
  port: number,
): Promise<void> {
  assert(
    typeof host === "string" &&
      host.trim().length > 0 &&
      Number.isSafeInteger(port) &&
      port >= 1 &&
      port <= 65535,
    `hns_entrance_invalid_bind_target:${host}:${port}`,
  );
  const probe = createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        reject(new Error(`hns_entrance_port_in_use:${host}:${port}`));
        return;
      }
      reject(
        new Error(
          `hns_entrance_port_bind_failed:${host}:${port}:${error.code ?? error.message}`,
        ),
      );
    });
    probe.listen({ host, port, exclusive: true }, () => {
      probe.close((closeError) => {
        if (closeError) reject(closeError);
        else resolve();
      });
    });
  });
}

/** Stop an owned HNS redirect entrance and prove its TCP port is released. */
export async function stopAndVerifyHnsEntranceReleased(
  handle: Pick<HnsRedirectEntranceHandle, "stop">,
  host: string,
  port: number,
): Promise<void> {
  await handle.stop();
  await assertEntrancePortAvailable(host, port);
}

/** Read-only end-to-end verification of an already-running HNS entrance against
 * both UDP and TCP authoritative DNSSEC/TLSA chains and its destination origin. */
export async function verifyJoinedHnsEntrance(
  options: VerifyJoinedHnsEntranceOptions,
): Promise<Readonly<HnsEntranceE2eReceipt>> {
  const entrance = hnsRedirectEntranceFrom(options.entrance);
  assertExplicitAddressFamilies(options.expectedIpv4, options.expectedIpv6);
  const parsedHost = parseEntranceHostname(entrance.hnsHostname);
  const { parentDs, source: parentDsSource } = verifyCustodyEvidenceForParentDs(
    options.custodyEvidence,
    parsedHost.zone,
  );
  await verifyHnsEntranceTlsFiles(entrance);
  const loadedCerts = await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
    options.minCertRemainingValidityMs,
  );
  return await runJoinedVerification({
    entrance,
    parentDsSource,
    reconcile: null,
    dnsAuthority: options.dnsAuthority,
    parentDs,
    expectedIpv4: options.expectedIpv4,
    expectedIpv6: options.expectedIpv6,
    dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
    verifyOptions: options.verifyOptions,
    certValidTo: loadedCerts.activeCertValidToIso,
    minPinnedCertValidTo: loadedCerts.minPinnedCertValidToIso,
    nowSeconds: options.nowSeconds,
    minRrsigMarginSeconds: options.minRrsigMarginSeconds,
  });
}

/** Reconcile PowerDNS entrance records, then verify authoritative UDP/TCP
 * DNSSEC/TLSA chains and the live Caddy HNS redirect entrance end to end. */
export async function reconcileAndVerifyHnsEntrance(
  options: ReconcileAndVerifyHnsEntranceOptions,
): Promise<Readonly<HnsEntranceE2eReceipt>> {
  const entrance = hnsRedirectEntranceFrom(options.entrance);
  assertExplicitAddressFamilies(options.ipv4Addresses, options.ipv6Addresses);
  assertExplicitAddressFamilies(options.expectedIpv4, options.expectedIpv6);
  const parsedHost = parseEntranceHostname(entrance.hnsHostname);
  const { parentDs, source: parentDsSource } = verifyCustodyEvidenceForParentDs(
    options.custodyEvidence,
    parsedHost.zone,
  );
  await verifyHnsEntranceTlsFiles(entrance);
  const loadedCerts = await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
    options.minCertRemainingValidityMs,
  );
  const reconcileReceipt = await reconcileEntranceRecords(options.pdns, {
    hostname: entrance.hnsHostname,
    ipv4Addresses: options.ipv4Addresses,
    ipv6Addresses: options.ipv6Addresses,
    certs: loadedCerts.certBuffers,
    ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
    port: entrance.httpsPort,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    minCertRemainingValidityMs:
      options.minCertRemainingValidityMs ?? DEFAULT_MIN_CERT_REMAINING_VALIDITY_MS,
    ...(options.maxConcurrentRetries !== undefined
      ? { maxConcurrentRetries: options.maxConcurrentRetries }
      : {}),
    requireExistingZone: true,
  });
  return await runJoinedVerification({
    entrance,
    parentDsSource,
    reconcile: summarizeReconcileReceipt(reconcileReceipt),
    dnsAuthority: options.dnsAuthority,
    parentDs,
    expectedIpv4: options.expectedIpv4,
    expectedIpv6: options.expectedIpv6,
    dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
    verifyOptions: options.verifyOptions,
    certValidTo: loadedCerts.activeCertValidToIso,
    minPinnedCertValidTo: loadedCerts.minPinnedCertValidToIso,
    nowSeconds: options.nowSeconds,
    minRrsigMarginSeconds: options.minRrsigMarginSeconds,
  });
}

/** Enforce port availability before spawn, optionally reconcile PowerDNS,
 * start isolated pinned Caddy, and verify the full DNSSEC + TLSA + TLS 1.3
 * redirect join with guaranteed teardown on any verification failure. */
export async function startAndVerifyHnsEntrance(
  options: StartAndVerifyHnsEntranceOptions,
): Promise<{
  handle: HnsRedirectEntranceHandle;
  receipt: Readonly<HnsEntranceE2eReceipt>;
}> {
  const entrance = hnsRedirectEntranceFrom(options.entrance);
  assertExplicitAddressFamilies(options.expectedIpv4, options.expectedIpv6);
  const parsedHost = parseEntranceHostname(entrance.hnsHostname);
  const { parentDs, source: parentDsSource } = verifyCustodyEvidenceForParentDs(
    options.custodyEvidence,
    parsedHost.zone,
  );
  await verifyHnsEntranceTlsFiles(entrance);
  const bindHost = options.bindHost ?? entrance.bindAddress ?? "127.0.0.1";
  await assertEntrancePortAvailable(bindHost, entrance.httpsPort);
  const loadedCerts = await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
    options.minCertRemainingValidityMs,
  );

  let reconcileSummary: HnsEntranceReconcileSummary | null = null;
  if (options.pdns) {
    const writeIpv4 = options.ipv4Addresses ?? options.expectedIpv4;
    const writeIpv6 = options.ipv6Addresses ?? options.expectedIpv6;
    assertExplicitAddressFamilies(writeIpv4, writeIpv6);
    const reconcileReceipt = await reconcileEntranceRecords(options.pdns, {
      hostname: entrance.hnsHostname,
      ipv4Addresses: writeIpv4,
      ipv6Addresses: writeIpv6,
      certs: loadedCerts.certBuffers,
      ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
      port: entrance.httpsPort,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      minCertRemainingValidityMs:
        options.minCertRemainingValidityMs ?? DEFAULT_MIN_CERT_REMAINING_VALIDITY_MS,
      ...(options.maxConcurrentRetries !== undefined
        ? { maxConcurrentRetries: options.maxConcurrentRetries }
        : {}),
      requireExistingZone: true,
    });
    reconcileSummary = summarizeReconcileReceipt(reconcileReceipt);
  }

  const assertCurrent =
    options.assertCurrent ?? (() => options.lease.assertHeld());
  const handle = await startHnsRedirectEntrance(
    entrance,
    options.lease,
    assertCurrent,
  );
  let verified = false;
  try {
    const receipt = await runJoinedVerification({
      entrance,
      parentDsSource,
      reconcile: reconcileSummary,
      dnsAuthority: options.dnsAuthority,
      parentDs,
      expectedIpv4: options.expectedIpv4,
      expectedIpv6: options.expectedIpv6,
      dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
      verifyOptions: options.verifyOptions,
      certValidTo: loadedCerts.activeCertValidToIso,
      minPinnedCertValidTo: loadedCerts.minPinnedCertValidToIso,
      nowSeconds: options.nowSeconds,
      minRrsigMarginSeconds: options.minRrsigMarginSeconds,
      startupTimeoutMs: options.startupTimeoutMs ?? 8000,
    });
    verified = true;
    return { handle, receipt };
  } finally {
    if (!verified) {
      await stopAndVerifyHnsEntranceReleased(
        handle,
        bindHost,
        entrance.httpsPort,
      );
    }
  }
}
