import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, normalize } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Hex } from "viem";
import { canonical } from "../../packages/community/common.ts";
import type { DsRecord } from "../../packages/community-names/hns-ds-lifecycle.ts";
import {
  entranceTlsaOwner,
  probeEntranceDnssecChain,
  reconcileEntranceRecords,
  validateEntranceLeafCertificate,
  type EntranceDnssecVerificationResult,
  type EntranceReconcileReceipt,
} from "../../packages/community-names/hns-entrance-records.ts";
import type { PowerDnsClient } from "../../packages/community-names/pirate-zone-publisher.ts";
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

export interface HnsEntranceDnsAuthority {
  host: string;
  port: number;
}

export interface HnsEntranceReconcileSummary {
  action: "patched" | "unchanged";
  serial: number;
  tlsaOwner: string;
  activeKeyTags: number[];
  preservedRrsetCount: number;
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
}

export interface HnsEntranceE2eReceipt {
  schema: typeof HNS_ENTRANCE_E2E_RECEIPT_SCHEMA;
  installationId: string;
  communityId: Hex;
  hnsHostname: string;
  canonicalOrigin: string;
  httpsPort: number;
  reconcile: HnsEntranceReconcileSummary | null;
  dnssec: {
    udp: HnsEntranceDnssecProbeSummary;
    tcp: HnsEntranceDnssecProbeSummary;
  };
  entrance: {
    tlsProtocol: "TLSv1.3";
    peerSpkiSha256: string;
    redirectStatus: 302;
    redirectLocation: string;
    negativeControls: HnsRedirectEntranceVerification["negativeControls"];
    destination: HnsRedirectEntranceVerification["destination"];
  };
  receiptSha256: string;
}

export type HnsRedirectEntranceHandle = Awaited<
  ReturnType<typeof startHnsRedirectEntrance>
>;

export interface VerifyJoinedHnsEntranceOptions {
  entrance: unknown;
  rotationCertFiles?: readonly string[];
  dnsAuthority: HnsEntranceDnsAuthority;
  parentDs: readonly DsRecord[];
  expectedIpv4?: readonly string[];
  expectedIpv6?: readonly string[];
  dnssecExpectedSpkiSha256?: readonly string[];
  verifyOptions?: VerifyHnsRedirectEntranceOptions;
  nowMs?: number;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
}

export interface ReconcileAndVerifyHnsEntranceOptions
  extends VerifyJoinedHnsEntranceOptions {
  pdns: PowerDnsClient;
  ipv4Addresses?: readonly string[];
  ipv6Addresses?: readonly string[];
  ttl?: number;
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

async function loadAndValidateEntranceCerts(
  entrance: HnsRedirectEntrance,
  rotationCertFiles: readonly string[] | undefined,
  nowMs: number | undefined,
): Promise<{ certBuffers: Buffer[]; activeSpkiSha256: string }> {
  const extraFiles = rotationCertFiles ?? [];
  assert(
    extraFiles.length <= 1,
    "hns_entrance_rotation_cert_limit_exceeded",
  );

  const activePem = await readCanonicalCertFile(entrance.tlsCertFile);
  const activeValidated = validateEntranceLeafCertificate({
    cert: activePem,
    expectedHostname: entrance.hnsHostname,
    nowMs,
  });
  assert(
    entrance.allowedSpkiSha256.includes(activeValidated.spkiSha256),
    "hns_entrance_active_spki_not_allowed",
  );

  const certBuffers: Buffer[] = [activePem];
  const validatedDigests = new Set<string>([activeValidated.spkiSha256]);

  for (const certFile of extraFiles) {
    const pem = await readCanonicalCertFile(certFile);
    const validated = validateEntranceLeafCertificate({
      cert: pem,
      expectedHostname: entrance.hnsHostname,
      nowMs,
    });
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

  return { certBuffers, activeSpkiSha256: activeValidated.spkiSha256 };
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
  };
}

function buildFrozenReceipt(input: {
  entrance: HnsRedirectEntrance;
  reconcile: HnsEntranceReconcileSummary | null;
  udp: HnsEntranceDnssecProbeSummary;
  tcp: HnsEntranceDnssecProbeSummary;
  verification: HnsRedirectEntranceVerification;
}): Readonly<HnsEntranceE2eReceipt> {
  const body = {
    schema: HNS_ENTRANCE_E2E_RECEIPT_SCHEMA,
    installationId: input.entrance.installationId,
    communityId: input.entrance.communityId,
    hnsHostname: input.entrance.hnsHostname,
    canonicalOrigin: input.entrance.canonicalOrigin,
    httpsPort: input.entrance.httpsPort,
    reconcile: input.reconcile,
    dnssec: {
      udp: input.udp,
      tcp: input.tcp,
    },
    entrance: {
      tlsProtocol: input.verification.tlsProtocol,
      peerSpkiSha256: input.verification.peerSpkiSha256,
      redirectStatus: input.verification.redirectStatus,
      redirectLocation: input.verification.redirectLocation,
      negativeControls: { ...input.verification.negativeControls },
      destination: { ...input.verification.destination },
    },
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
  reconcile: HnsEntranceReconcileSummary | null;
  dnsAuthority: HnsEntranceDnsAuthority;
  parentDs: readonly DsRecord[];
  expectedIpv4?: readonly string[];
  expectedIpv6?: readonly string[];
  dnssecExpectedSpkiSha256?: readonly string[];
  verifyOptions?: VerifyHnsRedirectEntranceOptions;
  nowSeconds?: number;
  minRrsigMarginSeconds?: number;
  startupTimeoutMs?: number;
}): Promise<Readonly<HnsEntranceE2eReceipt>> {
  assertDnsAuthority(input.dnsAuthority);
  const expectedTlsaOwner = entranceTlsaOwner(
    input.entrance.hnsHostname,
    input.entrance.httpsPort,
  );
  const expectedSpki =
    input.dnssecExpectedSpkiSha256 ?? input.entrance.allowedSpkiSha256;

  const [udpResult, tcpResult] = await Promise.all([
    probeEntranceDnssecChain({
      host: input.dnsAuthority.host,
      port: input.dnsAuthority.port,
      transport: "udp",
      hostname: input.entrance.hnsHostname,
      parentDs: input.parentDs,
      expectedSpkiSha256: expectedSpki,
      ...(input.expectedIpv4 !== undefined
        ? { expectedIpv4: input.expectedIpv4 }
        : {}),
      ...(input.expectedIpv6 !== undefined
        ? { expectedIpv6: input.expectedIpv6 }
        : {}),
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
      ...(input.expectedIpv4 !== undefined
        ? { expectedIpv4: input.expectedIpv4 }
        : {}),
      ...(input.expectedIpv6 !== undefined
        ? { expectedIpv6: input.expectedIpv6 }
        : {}),
      tlsaPort: input.entrance.httpsPort,
      ...(input.nowSeconds !== undefined ? { nowSeconds: input.nowSeconds } : {}),
      ...(input.minRrsigMarginSeconds !== undefined
        ? { minRrsigMarginSeconds: input.minRrsigMarginSeconds }
        : {}),
    }),
  ]);

  if (!udpResult.valid) {
    throw new Error(
      `hns_entrance_dnssec_udp_failed:${udpResult.errors.join(",")}`,
    );
  }
  if (!tcpResult.valid) {
    throw new Error(
      `hns_entrance_dnssec_tcp_failed:${tcpResult.errors.join(",")}`,
    );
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
    reconcile: input.reconcile,
    udp: udpSummary,
    tcp: tcpSummary,
    verification,
  });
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
  await verifyHnsEntranceTlsFiles(entrance);
  await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
  );
  return await runJoinedVerification({
    entrance,
    reconcile: null,
    dnsAuthority: options.dnsAuthority,
    parentDs: options.parentDs,
    expectedIpv4: options.expectedIpv4,
    expectedIpv6: options.expectedIpv6,
    dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
    verifyOptions: options.verifyOptions,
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
  await verifyHnsEntranceTlsFiles(entrance);
  const { certBuffers } = await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
  );
  const reconcileReceipt = await reconcileEntranceRecords(options.pdns, {
    hostname: entrance.hnsHostname,
    ...(options.ipv4Addresses !== undefined
      ? { ipv4Addresses: options.ipv4Addresses }
      : {}),
    ...(options.ipv6Addresses !== undefined
      ? { ipv6Addresses: options.ipv6Addresses }
      : {}),
    certs: certBuffers,
    ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
    port: entrance.httpsPort,
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    requireExistingZone: true,
  });
  return await runJoinedVerification({
    entrance,
    reconcile: summarizeReconcileReceipt(reconcileReceipt),
    dnsAuthority: options.dnsAuthority,
    parentDs: options.parentDs,
    expectedIpv4: options.expectedIpv4 ?? options.ipv4Addresses,
    expectedIpv6: options.expectedIpv6 ?? options.ipv6Addresses,
    dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
    verifyOptions: options.verifyOptions,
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
  await verifyHnsEntranceTlsFiles(entrance);
  const bindHost = options.bindHost ?? entrance.bindAddress ?? "127.0.0.1";
  await assertEntrancePortAvailable(bindHost, entrance.httpsPort);
  const { certBuffers } = await loadAndValidateEntranceCerts(
    entrance,
    options.rotationCertFiles,
    options.nowMs,
  );

  let reconcileSummary: HnsEntranceReconcileSummary | null = null;
  if (options.pdns) {
    const reconcileReceipt = await reconcileEntranceRecords(options.pdns, {
      hostname: entrance.hnsHostname,
      ...(options.ipv4Addresses !== undefined
        ? { ipv4Addresses: options.ipv4Addresses }
        : {}),
      ...(options.ipv6Addresses !== undefined
        ? { ipv6Addresses: options.ipv6Addresses }
        : {}),
      certs: certBuffers,
      ...(options.ttl !== undefined ? { ttl: options.ttl } : {}),
      port: entrance.httpsPort,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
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
      reconcile: reconcileSummary,
      dnsAuthority: options.dnsAuthority,
      parentDs: options.parentDs,
      expectedIpv4: options.expectedIpv4 ?? options.ipv4Addresses,
      expectedIpv6: options.expectedIpv6 ?? options.ipv6Addresses,
      dnssecExpectedSpkiSha256: options.dnssecExpectedSpkiSha256,
      verifyOptions: options.verifyOptions,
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
