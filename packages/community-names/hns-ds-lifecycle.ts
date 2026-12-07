// Standalone HNS parent observation, cryptographic DNSSEC RRSIG verification,
// and DS delegation lifecycle state machine (non-rollover verification + key-preservation;
// key rollover transitions and destructive zone retirement are explicitly unsupported
// in Assignment 2).
// Independently owned in pirate-operators; state invariants compared read-only
// against legacy reference specs hns-verification-flow.md,
// hns-ds-delegation-lifecycle.md, and hns-authoritative-dns.md.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { encodeName } from "./v4-codec.ts";

export type DelegationSecurityState = "unknown" | "unsecured" | "pending" | "secure" | "bogus" | "drifted";

export type KeyRolloverState =
  | "none"
  | "required"
  | "new_key_prepublished"
  | "new_ds_pending"
  | "overlap"
  | "old_ds_removal_pending";

export type FailureStage =
  | "verify_ownership"
  | "provision_zone"
  | "check_authority_health"
  | "observe_parent_ds";

export interface DnskeyRecord {
  flags: number;
  protocol: number;
  algorithm: number;
  publicKeyBase64: string;
}

export interface DsRecord {
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: string; // lowercase hex
}

export interface RrsigVerificationInput {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature: Uint8Array;
}

export interface AnnotatedObservedDs extends DsRecord {
  classification: "matching" | "orphaned" | "unverifiable";
  matchesIssuedHistory: boolean;
}

export interface IssuedKeysetRecord {
  keyTag: number;
  algorithm: number;
  flags: number;
  publicKeyBase64: string;
  ds: DsRecord[];
  activatedAtSeconds: number;
  retiredAtSeconds?: number;
}

export interface ParentChainObservation {
  provider: string;
  network: string;
  tld: string;
  chainHeight: number;
  bestBlockHash: string;
  blockTimeSeconds: number;
  observedAtSeconds: number;
  /** Node sync verification progress from getblockchaininfo (0..1). */
  verificationProgress?: number;
  /** True only when the observing node is verified caught up to chain tip. */
  synced?: boolean;
  rootExists: boolean;
  nameState: string;
  renewalPeriodEnd: number | null;
  remainingBlocks: number | null;
  nsTargets: string[];
  glue4: Array<{ ns: string; address: string }>;
  glue6?: Array<{ ns: string; address: string }>;
  synth4?: string[];
  synth6?: string[];
  txtValues: string[];
  dsRecords: DsRecord[];
  /** Any HNS resource record types returned by the node that were not parsed. */
  unparsedRecordTypes?: string[];
}

export interface AuthoritativeZoneHealth {
  checkedAtSeconds: number;
  liveDnskeys: DnskeyRecord[];
  /** Key tags in liveDnskeys whose cryptographic RRSIG over the DNSKEY RRset verified. */
  verifiedDnskeySigningKeyTags: number[];
  /** Key tags in liveDnskeys whose cryptographic RRSIG over the SOA RRset verified. */
  verifiedSoaKeyTags: number[];
  /** Cryptographic verification status of any additional checked payload RRsets
   * (note: caller supplies requiredPayloads; wildcard/TLSA RRsets are only checked when supplied). */
  verifiedPayloadChecks?: Array<{ name: string; type: string; valid: boolean; keyTag?: number; reason?: string }>;
  /** True ONLY when cryptographic DNSKEY self-signature, SOA signature, and all supplied
   * requiredPayloads signatures verify within temporal margins. */
  dnssecValid: boolean;
  detail?: string;
}

export interface DsLifecycleRecord {
  tld: string;
  delegationSecurity: DelegationSecurityState;
  /** Stored separately from delegationSecurity; key rollover transitions are unsupported in Assignment 2. */
  rolloverState: KeyRolloverState;
  parentDsMatchesLiveDnskey: boolean;
  authoritativeDnssecValid: boolean;
  lastParentObservationAtSeconds: number | null;
  lastParentChainHeight: number | null;
  lastParentBlockTimeSeconds: number | null;
  lastZoneHealthCheckedAtSeconds: number | null;
  lastObservationProvider: string | null;
  stateChangedAtSeconds: number | null;
  expectedDs: DsRecord[];
  observedDs: AnnotatedObservedDs[];
  issuedKeysets: IssuedKeysetRecord[];
  pendingEvidence?: {
    kind: "txid" | "mempool" | "owner_acknowledged";
    ref: string;
    recordedAtSeconds: number;
    priorSecurity?: DelegationSecurityState;
  };
  lastFailure?: {
    stage: FailureStage;
    code: string;
    message: string;
    atSeconds: number;
  };
  invariantAlarm?: string;
}

export interface EvaluatedDsSecurityView {
  tld: string;
  delegationSecurity: DelegationSecurityState;
  rolloverState: KeyRolloverState;
  parentDsMatchesLiveDnskey: boolean;
  authoritativeDnssecValid: boolean;
  observationFresh: boolean;
  /** Single derived predicate; authenticatedRoutingAllowed is an exact alias. */
  secureDelegationVerified: boolean;
  authenticatedRoutingAllowed: boolean;
  dsUpdateRequired: boolean;
  invariantAlarm?: string;
  lastFailure?: DsLifecycleRecord["lastFailure"];
}

/** RFC 4034 Appendix B key tag calculation over DNSKEY RDATA wire bytes. */
export function computeDnskeyTag(key: DnskeyRecord): number {
  const rdata = dnskeyRdataBytes(key);
  let ac = 0;
  for (let i = 0; i < rdata.length; i++) {
    ac += (i & 1) === 1 ? rdata[i]! : rdata[i]! << 8;
  }
  ac += (ac >> 16) & 0xffff;
  return ac & 0xffff;
}

export function dnskeyRdataBytes(key: DnskeyRecord): Uint8Array {
  const pub = Buffer.from(key.publicKeyBase64.replace(/\s+/g, ""), "base64");
  const out = new Uint8Array(4 + pub.length);
  out[0] = (key.flags >> 8) & 0xff;
  out[1] = key.flags & 0xff;
  out[2] = key.protocol & 0xff;
  out[3] = key.algorithm & 0xff;
  out.set(pub, 4);
  return out;
}

/** RFC 4034 Section 5.1.4 DS digest over canonical wire owner name + DNSKEY RDATA. */
export function computeDsFromDnskey(
  ownerZone: string,
  key: DnskeyRecord,
  digestType: 2 | 4 = 2,
): DsRecord {
  const canonicalOwner = ownerZone.toLowerCase().replace(/\.$/, "") + ".";
  const ownerWire = encodeName(canonicalOwner);
  const rdata = dnskeyRdataBytes(key);
  const hashAlg = digestType === 2 ? "sha256" : "sha384";
  const digest = createHash(hashAlg).update(ownerWire).update(rdata).digest("hex");
  return {
    keyTag: computeDnskeyTag(key),
    algorithm: key.algorithm,
    digestType,
    digest,
  };
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return a.length - b.length;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Build the RFC 4034 section 3.1.8.1 signed wire payload for an RRset and RRSIG. */
export function buildRrsigSignedData(input: {
  ownerName: string;
  rrtype: number;
  rrsetCanonicalRdatas: readonly Uint8Array[];
  rrsig: Omit<RrsigVerificationInput, "signature">;
}): Uint8Array {
  const normalizedOwner = input.ownerName.toLowerCase().replace(/\.$/, "");
  const ownerLabels = normalizedOwner ? normalizedOwner.split(".") : [];
  if (input.rrsig.labels > ownerLabels.length) {
    throw new Error(`RRSIG labels (${input.rrsig.labels}) exceeds owner label count (${ownerLabels.length})`);
  }
  const signedOwner =
    input.rrsig.labels === ownerLabels.length
      ? `${normalizedOwner}.`
      : `*.${ownerLabels.slice(ownerLabels.length - input.rrsig.labels).join(".")}.`;
  const ownerWire = encodeName(signedOwner);
  const signerWire = encodeName(input.rrsig.signerName.toLowerCase());

  const prefix = new Uint8Array(18);
  const pv = new DataView(prefix.buffer);
  pv.setUint16(0, input.rrsig.typeCovered);
  prefix[2] = input.rrsig.algorithm;
  prefix[3] = input.rrsig.labels;
  pv.setUint32(4, input.rrsig.originalTtl);
  pv.setUint32(8, input.rrsig.expiration);
  pv.setUint32(12, input.rrsig.inception);
  pv.setUint16(16, input.rrsig.keyTag);

  const sortedRdatas = [...input.rrsetCanonicalRdatas].sort(compareBytes);
  const rrParts: Uint8Array[] = [prefix, signerWire];
  for (const rdata of sortedRdatas) {
    const hdr = new Uint8Array(10);
    const hv = new DataView(hdr.buffer);
    hv.setUint16(0, input.rrtype);
    hv.setUint16(2, 1); // IN
    hv.setUint32(4, input.rrsig.originalTtl);
    hv.setUint16(8, rdata.length);
    rrParts.push(ownerWire, hdr, rdata);
  }
  return concatBytes(rrParts);
}

/** Cryptographically verify an RFC 4034/4035 RRSIG against candidate DNSKEYs (alg 13, 14, 15). */
export function verifyRrsetRrsig(input: {
  ownerName: string;
  rrtype: number;
  rrsetCanonicalRdatas: readonly Uint8Array[];
  rrsig: RrsigVerificationInput;
  dnskeys: readonly DnskeyRecord[];
  expectedSignerZone: string;
  nowSeconds: number;
  minMarginSeconds: number;
}): { valid: boolean; verifiedKeyTag?: number; reason?: string } {
  const { rrsig } = input;
  const expectedSigner = input.expectedSignerZone.toLowerCase().replace(/\.$/, "") + ".";
  if (rrsig.typeCovered !== input.rrtype) return { valid: false, reason: "rrsig_type_mismatch" };
  if (rrsig.signerName.toLowerCase() !== expectedSigner) return { valid: false, reason: "rrsig_signer_mismatch" };
  if (rrsig.inception > input.nowSeconds) return { valid: false, reason: "rrsig_not_yet_valid" };
  if (rrsig.expiration <= input.nowSeconds + input.minMarginSeconds) return { valid: false, reason: "rrsig_expired_or_near_expiry" };
  if (input.rrsetCanonicalRdatas.length === 0) return { valid: false, reason: "empty_rrset" };

  let signedData: Uint8Array;
  try {
    signedData = buildRrsigSignedData(input);
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : "invalid_rrsig_wire" };
  }

  const candidates = input.dnskeys.filter(
    (k) => (k.flags & 0x0100) !== 0 && k.protocol === 3 && k.algorithm === rrsig.algorithm && computeDnskeyTag(k) === rrsig.keyTag,
  );
  if (candidates.length === 0) return { valid: false, reason: "no_matching_dnskey" };

  for (const key of candidates) {
    const pub = Buffer.from(key.publicKeyBase64.replace(/\s+/g, ""), "base64");
    try {
      let ok = false;
      if (key.algorithm === 13 && pub.length === 64) {
        const keyObj = createPublicKey({
          key: {
            kty: "EC",
            crv: "P-256",
            x: pub.subarray(0, 32).toString("base64url"),
            y: pub.subarray(32, 64).toString("base64url"),
          },
          format: "jwk",
        });
        ok = cryptoVerify("sha256", signedData, { key: keyObj, dsaEncoding: "ieee-p1363" }, rrsig.signature);
      } else if (key.algorithm === 14 && pub.length === 96) {
        const keyObj = createPublicKey({
          key: {
            kty: "EC",
            crv: "P-384",
            x: pub.subarray(0, 48).toString("base64url"),
            y: pub.subarray(48, 96).toString("base64url"),
          },
          format: "jwk",
        });
        ok = cryptoVerify("sha384", signedData, { key: keyObj, dsaEncoding: "ieee-p1363" }, rrsig.signature);
      } else if (key.algorithm === 15 && pub.length === 32) {
        const keyObj = createPublicKey({
          key: { kty: "OKP", crv: "Ed25519", x: pub.toString("base64url") },
          format: "jwk",
        });
        ok = cryptoVerify(null, signedData, keyObj, rrsig.signature);
      } else {
        continue;
      }
      if (ok) return { valid: true, verifiedKeyTag: rrsig.keyTag };
    } catch {
      continue;
    }
  }
  return { valid: false, reason: "cryptographic_signature_invalid" };
}

function parseStrictUint(raw: string, max: number, label: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`malformed ${label}: ${raw}`);
  const val = Number(raw);
  if (!Number.isSafeInteger(val) || val < 0 || val > max) {
    throw new Error(`out-of-range ${label}: ${raw}`);
  }
  return val;
}

export function parseDnskeyString(dnskey: string): DnskeyRecord {
  const parts = dnskey.trim().split(/\s+/);
  if (parts.length < 4) throw new Error(`malformed DNSKEY string: ${dnskey}`);
  const flags = parseStrictUint(parts[0]!, 65535, "DNSKEY flags");
  const protocol = parseStrictUint(parts[1]!, 255, "DNSKEY protocol");
  const algorithm = parseStrictUint(parts[2]!, 255, "DNSKEY algorithm");
  const publicKeyBase64 = parts.slice(3).join("");
  if (protocol !== 3 || !/^[A-Za-z0-9+/]+={0,2}$/.test(publicKeyBase64) || publicKeyBase64.length % 4 !== 0) {
    throw new Error(`malformed DNSKEY string: ${dnskey}`);
  }
  return { flags, protocol, algorithm, publicKeyBase64 };
}

export function parseDsString(ds: string): DsRecord {
  const parts = ds.trim().split(/\s+/);
  if (parts.length !== 4) throw new Error(`malformed DS string: ${ds}`);
  const keyTag = parseStrictUint(parts[0]!, 65535, "DS keyTag");
  const algorithm = parseStrictUint(parts[1]!, 255, "DS algorithm");
  const digestType = parseStrictUint(parts[2]!, 255, "DS digestType");
  const digest = parts[3]!.toLowerCase();
  if (!/^[0-9a-f]+$/.test(digest) || digest.length % 2 !== 0) {
    throw new Error(`malformed DS digest hex: ${ds}`);
  }
  if (digestType === 2 && digest.length !== 64) {
    throw new Error(`invalid SHA-256 DS digest length: ${ds}`);
  }
  if (digestType === 4 && digest.length !== 96) {
    throw new Error(`invalid SHA-384 DS digest length: ${ds}`);
  }
  return { keyTag, algorithm, digestType, digest };
}

export function formatDsString(ds: DsRecord): string {
  return `${ds.keyTag} ${ds.algorithm} ${ds.digestType} ${ds.digest.toLowerCase()}`;
}

export function sameDs(a: DsRecord, b: DsRecord): boolean {
  return (
    a.keyTag === b.keyTag &&
    a.algorithm === b.algorithm &&
    a.digestType === b.digestType &&
    a.digest.toLowerCase() === b.digest.toLowerCase()
  );
}

function isDsEligibleDnskey(key: DnskeyRecord): boolean {
  // Must have Zone Key bit (0x0100), must NOT have Revoke bit (0x0080), and protocol must be 3.
  return key.protocol === 3 && (key.flags & 0x0100) !== 0 && (key.flags & 0x0080) === 0;
}

function selectDsEligibleKeys(keys: readonly DnskeyRecord[]): DnskeyRecord[] {
  const eligible = keys.filter(isDsEligibleDnskey);
  const sepKeys = eligible.filter((k) => (k.flags & 0x0001) !== 0);
  // Prefer KSK/CSK (SEP flag 257) when present so ZSKs (256) are not advertised as DS targets.
  return sepKeys.length > 0 ? sepKeys : eligible;
}

export function createInitialDsLifecycle(tld: string): DsLifecycleRecord {
  return {
    tld: tld.toLowerCase().replace(/\.$/, ""),
    delegationSecurity: "unknown",
    rolloverState: "none",
    parentDsMatchesLiveDnskey: false,
    authoritativeDnssecValid: false,
    lastParentObservationAtSeconds: null,
    lastParentChainHeight: null,
    lastParentBlockTimeSeconds: null,
    lastZoneHealthCheckedAtSeconds: null,
    lastObservationProvider: null,
    stateChangedAtSeconds: null,
    expectedDs: [],
    observedDs: [],
    issuedKeysets: [],
  };
}

export function recordIssuedKeyset(
  state: DsLifecycleRecord,
  zone: string,
  keys: readonly DnskeyRecord[],
  nowSeconds: number,
): DsLifecycleRecord {
  const next = structuredClone(state);
  const expected: DsRecord[] = [];
  for (const key of selectDsEligibleKeys(keys)) {
    const ds2 = computeDsFromDnskey(zone, key, 2);
    const ds4 = computeDsFromDnskey(zone, key, 4);
    expected.push(ds2, ds4);
    const exists = next.issuedKeysets.some(
      (entry) =>
        entry.keyTag === ds2.keyTag &&
        entry.algorithm === key.algorithm &&
        entry.publicKeyBase64 === key.publicKeyBase64,
    );
    if (!exists) {
      next.issuedKeysets.push({
        keyTag: ds2.keyTag,
        algorithm: key.algorithm,
        flags: key.flags,
        publicKeyBase64: key.publicKeyBase64,
        ds: [ds2, ds4],
        activatedAtSeconds: nowSeconds,
      });
    }
  }
  next.expectedDs = expected;
  return next;
}

export function markDsSubmissionPending(
  state: DsLifecycleRecord,
  evidence: { kind: "txid" | "mempool" | "owner_acknowledged"; ref: string; recordedAtSeconds: number },
): DsLifecycleRecord {
  const next = structuredClone(state);
  next.pendingEvidence = { ...evidence, priorSecurity: state.delegationSecurity };
  if (next.delegationSecurity === "unknown" || next.delegationSecurity === "unsecured" || next.delegationSecurity === "drifted") {
    next.delegationSecurity = "pending";
    next.stateChangedAtSeconds = evidence.recordedAtSeconds;
  }
  return next;
}

/** Provider outage preserves prior delegationSecurity and lets observationFresh lapse naturally. */
export function recordObservationOutage(
  state: DsLifecycleRecord,
  stage: FailureStage,
  code: string,
  message: string,
  nowSeconds: number,
): DsLifecycleRecord {
  const next = structuredClone(state);
  next.lastFailure = { stage, code, message, atSeconds: nowSeconds };
  return next;
}

export interface ApplyObservationOptions {
  /** Reject observations whose chain tip block time is older than observedAtSeconds - maxTipAgeSeconds.
   * Defaults to 3600s on mainnet; unset on regtest unless explicitly supplied. */
  maxTipAgeSeconds?: number;
  /** Maximum age for pending DS submission evidence before falling back to unsecured/drifted. Default 86400s. */
  maxPendingAgeSeconds?: number;
}

function dsMatchesIssuedEntry(entry: IssuedKeysetRecord, ds: DsRecord): boolean {
  if (entry.ds.some((hist) => sameDs(hist, ds))) return true;
  // Also catch non-2/4 digest types referencing the exact issued keyTag + algorithm.
  return ds.digestType !== 2 && ds.digestType !== 4 && entry.keyTag === ds.keyTag && entry.algorithm === ds.algorithm;
}

/** Apply a completed Handshake parent observation + cryptographically verified zone health.
 * Validates TLD match, node catch-up, monotonic chain height, and tip recency; distinguishes
 * operator-side authority key failures from owner parent drift; and enforces cryptographic
 * DNSKEY/SOA/payload verification plus DS-matched key chain participation. */
export function applyParentAndZoneObservation(
  state: DsLifecycleRecord,
  parent: ParentChainObservation,
  zoneHealth: AuthoritativeZoneHealth,
  options: ApplyObservationOptions = {},
): DsLifecycleRecord {
  const observedTld = parent.tld.toLowerCase().replace(/\.$/, "");
  if (observedTld !== state.tld) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "tld_mismatch",
      `parent observation TLD ${observedTld} does not match tracked TLD ${state.tld}`,
      parent.observedAtSeconds,
    );
  }
  const nodeSynced =
    parent.synced !== false &&
    (parent.network === "regtest" && parent.synced === true
      ? true
      : parent.verificationProgress === undefined || parent.verificationProgress >= 0.9999);
  if (!nodeSynced) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "node_not_synced",
      `observing HNS node is not synced (verificationProgress=${parent.verificationProgress ?? "unknown"})`,
      parent.observedAtSeconds,
    );
  }
  if (state.lastParentChainHeight !== null && parent.chainHeight < state.lastParentChainHeight) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "chain_height_regression",
      `observed chain height ${parent.chainHeight} regressed below prior ${state.lastParentChainHeight}`,
      parent.observedAtSeconds,
    );
  }
  const effectiveMaxTipAge =
    options.maxTipAgeSeconds ?? (parent.network !== "regtest" ? 3600 : undefined);
  if (
    effectiveMaxTipAge !== undefined &&
    Number.isFinite(effectiveMaxTipAge) &&
    parent.observedAtSeconds - parent.blockTimeSeconds > effectiveMaxTipAge
  ) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "stale_chain_tip",
      `HNS node tip block time (${parent.blockTimeSeconds}) is older than allowed ${effectiveMaxTipAge}s`,
      parent.observedAtSeconds,
    );
  }

  const next = structuredClone(state);
  const zone = `${next.tld}.`;
  const eligibleLiveKeys = selectDsEligibleKeys(zoneHealth.liveDnskeys);
  const activeIssuedEntries = next.issuedKeysets.filter((k) => k.retiredAtSeconds === undefined);

  // Only advertise DS values for keys tracked in issuedKeysets (or all eligible live keys if none recorded yet).
  const keysForExpectedDs =
    next.issuedKeysets.length > 0
      ? eligibleLiveKeys.filter((live) =>
          next.issuedKeysets.some(
            (issued) =>
              issued.algorithm === live.algorithm &&
              issued.publicKeyBase64 === live.publicKeyBase64 &&
              issued.retiredAtSeconds === undefined,
          ),
        )
      : eligibleLiveKeys;
  const liveExpected = keysForExpectedDs.flatMap((k) => [
    computeDsFromDnskey(zone, k, 2),
    computeDsFromDnskey(zone, k, 4),
  ]);
  const liveAllEligibleDs = eligibleLiveKeys.flatMap((k) => [
    computeDsFromDnskey(zone, k, 2),
    computeDsFromDnskey(zone, k, 4),
  ]);

  const annotated: AnnotatedObservedDs[] = parent.dsRecords.map((ds) => {
    const matchesIssuedHistory = next.issuedKeysets.some((entry) => dsMatchesIssuedEntry(entry, ds));
    if (ds.digestType !== 2 && ds.digestType !== 4) {
      return { ...ds, classification: "unverifiable", matchesIssuedHistory };
    }
    const matchesLive = liveAllEligibleDs.some((exp) => sameDs(exp, ds));
    return {
      ...ds,
      classification: matchesLive ? "matching" : "orphaned",
      matchesIssuedHistory,
    };
  });

  const matchingDsRecords = annotated.filter((d) => d.classification === "matching");
  const parentDsMatches = matchingDsRecords.length > 0;
  const hasOrphanedIssuedDs = annotated.some((d) => d.classification === "orphaned" && d.matchesIssuedHistory);
  const parentMatchesUnretiredIssued = parent.dsRecords.some((ds) =>
    activeIssuedEntries.some((entry) => dsMatchesIssuedEntry(entry, ds)),
  );

  // Operator-side authority key failure: authority returned no live DNSKEYs at all!
  // Never misreport authority key loss as owner parent drift or wipe expectedDs.
  if (zoneHealth.liveDnskeys.length === 0) {
    if (parentMatchesUnretiredIssued || state.delegationSecurity === "secure" || state.delegationSecurity === "bogus") {
      next.delegationSecurity = "bogus";
      if (state.delegationSecurity !== "bogus") next.stateChangedAtSeconds = zoneHealth.checkedAtSeconds;
      next.invariantAlarm = parentMatchesUnretiredIssued ? "authority_key_loss_under_active_parent_ds" : undefined;
    }
    next.parentDsMatchesLiveDnskey = false;
    next.authoritativeDnssecValid = false;
    next.lastParentObservationAtSeconds = parent.observedAtSeconds;
    next.lastParentChainHeight = parent.chainHeight;
    next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
    next.lastZoneHealthCheckedAtSeconds = zoneHealth.checkedAtSeconds;
    next.lastObservationProvider = parent.provider;
    next.observedDs = annotated;
    next.lastFailure = {
      stage: "check_authority_health",
      code: "authority_missing_dnskeys",
      message: zoneHealth.detail ?? "authoritative nameserver returned no DNSKEY records",
      atSeconds: zoneHealth.checkedAtSeconds,
    };
    return next;
  }

  // Operator-side key replacement under an intact parent DS anchor (parent still holds our unretired issued DS,
  // but live authority no longer serves that key): classify as `bogus` + operator alarm, NOT owner `drifted`!
  if (!parentDsMatches && parentMatchesUnretiredIssued) {
    next.delegationSecurity = "bogus";
    if (state.delegationSecurity !== "bogus") next.stateChangedAtSeconds = zoneHealth.checkedAtSeconds;
    next.parentDsMatchesLiveDnskey = false;
    next.authoritativeDnssecValid = false;
    next.lastParentObservationAtSeconds = parent.observedAtSeconds;
    next.lastParentChainHeight = parent.chainHeight;
    next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
    next.lastZoneHealthCheckedAtSeconds = zoneHealth.checkedAtSeconds;
    next.lastObservationProvider = parent.provider;
    next.observedDs = annotated;
    next.invariantAlarm = "authority_key_mismatch_against_issued_ds";
    next.lastFailure = {
      stage: "check_authority_health",
      code: "authority_key_mismatch_against_issued_ds",
      message: "parent still anchors an unretired issued DS that is absent from live authority DNSKEYs",
      atSeconds: zoneHealth.checkedAtSeconds,
    };
    return next;
  }

  next.expectedDs = liveExpected;

  // Condition 3 (chain participation): at least one DS-matched key MUST have
  // cryptographically signed the live DNSKEY RRset (not merely be present in it).
  const verifiedKeySet = new Set(zoneHealth.verifiedDnskeySigningKeyTags);
  const matchedKeyParticipatesInChain = matchingDsRecords.some((ds) => verifiedKeySet.has(ds.keyTag));
  const fullChainValid = zoneHealth.dnssecValid && zoneHealth.verifiedSoaKeyTags.length > 0 && matchedKeyParticipatesInChain;

  next.invariantAlarm =
    (next.rolloverState === "overlap" || next.rolloverState === "old_ds_removal_pending") && hasOrphanedIssuedDs
      ? "orphaned_ds_during_rollover_overlap"
      : next.issuedKeysets.length > 0 && liveExpected.length === 0
        ? "authority_untracked_live_key"
        : undefined;

  const maxPendingAge = options.maxPendingAgeSeconds ?? 86400;
  let nextSecurity: DelegationSecurityState;
  if (parentDsMatches) {
    nextSecurity = fullChainValid ? "secure" : "bogus";
    next.pendingEvidence = undefined;
  } else if (state.delegationSecurity === "secure" || state.delegationSecurity === "bogus" || state.delegationSecurity === "drifted") {
    nextSecurity = "drifted";
  } else if (state.delegationSecurity === "pending" && state.pendingEvidence) {
    const pendingAge = parent.observedAtSeconds - state.pendingEvidence.recordedAtSeconds;
    if (pendingAge >= 0 && pendingAge <= maxPendingAge) {
      nextSecurity = "pending";
    } else {
      nextSecurity = state.pendingEvidence.priorSecurity === "drifted" ? "drifted" : "unsecured";
      next.pendingEvidence = undefined;
    }
  } else {
    nextSecurity = "unsecured";
  }

  if (nextSecurity !== state.delegationSecurity) {
    next.stateChangedAtSeconds = parent.observedAtSeconds;
  }
  next.delegationSecurity = nextSecurity;
  next.parentDsMatchesLiveDnskey = parentDsMatches;
  next.authoritativeDnssecValid = parentDsMatches ? fullChainValid : zoneHealth.dnssecValid;
  next.lastParentObservationAtSeconds = parent.observedAtSeconds;
  next.lastParentChainHeight = parent.chainHeight;
  next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
  next.lastZoneHealthCheckedAtSeconds = zoneHealth.checkedAtSeconds;
  next.lastObservationProvider = parent.provider;
  next.observedDs = annotated;
  next.lastFailure = undefined;
  return next;
}

/** Single read-time evaluation of freshness (both parent observation AND authority health),
 * authenticated routing, and owner DS action signal. */
export function evaluateDsDelegationState(
  state: DsLifecycleRecord,
  nowSeconds: number,
  maxObservationAgeSeconds: number,
): EvaluatedDsSecurityView {
  const validWindow = Number.isFinite(maxObservationAgeSeconds) && maxObservationAgeSeconds > 0;
  const parentFresh =
    validWindow &&
    state.lastParentObservationAtSeconds !== null &&
    nowSeconds >= state.lastParentObservationAtSeconds &&
    nowSeconds - state.lastParentObservationAtSeconds <= maxObservationAgeSeconds;
  const zoneHealthFresh =
    validWindow &&
    state.lastZoneHealthCheckedAtSeconds !== null &&
    nowSeconds >= state.lastZoneHealthCheckedAtSeconds &&
    nowSeconds - state.lastZoneHealthCheckedAtSeconds <= maxObservationAgeSeconds;
  const observationFresh = parentFresh && zoneHealthFresh;
  const secureDelegationVerified =
    state.delegationSecurity === "secure" &&
    state.parentDsMatchesLiveDnskey &&
    state.authoritativeDnssecValid &&
    observationFresh;
  const dsUpdateRequired =
    !state.parentDsMatchesLiveDnskey &&
    state.expectedDs.length > 0 &&
    (state.delegationSecurity === "unsecured" || state.delegationSecurity === "drifted");
  return {
    tld: state.tld,
    delegationSecurity: state.delegationSecurity,
    rolloverState: state.rolloverState,
    parentDsMatchesLiveDnskey: state.parentDsMatchesLiveDnskey,
    authoritativeDnssecValid: state.authoritativeDnssecValid,
    observationFresh,
    secureDelegationVerified,
    authenticatedRoutingAllowed: secureDelegationVerified,
    dsUpdateRequired,
    ...(state.invariantAlarm ? { invariantAlarm: state.invariantAlarm } : {}),
    ...(state.lastFailure ? { lastFailure: state.lastFailure } : {}),
  };
}

export interface RetireCheckOptions {
  /** Operator glue IPv4/IPv6 addresses to compare against GLUE4, GLUE6, SYNTH4, SYNTH6. */
  pirateGlueAddresses?: readonly string[];
  /** Current wall-clock time in seconds (required to verify freshness and cache window). */
  nowSeconds: number;
  /** Maximum acceptable age of the parent observation in seconds. */
  maxObservationAgeSeconds: number;
  /** Earliest timestamp at which delegation & DS removal was first continuously confirmed. */
  removedSinceSeconds?: number;
  /** Minimum resolver referral cache window before retirement (default 21600s for hnsd). */
  cacheWindowSeconds?: number;
}

/** Fail-closed retention invariant: a zone may NEVER be retired on a wrong-name, unsynced,
 * stale, missing-root, or unparsed-record observation, while any Pirate nameserver/glue or
 * any issued DS remains in the parent, or before the resolver referral cache window has elapsed.
 * Note: destructive zone retirement is explicitly unsupported in Assignment 2. */
export function canRetireManagedZone(
  state: DsLifecycleRecord,
  parent: ParentChainObservation,
  pirateNameservers: readonly string[],
  options?: RetireCheckOptions,
): boolean {
  if (!options) return false;
  if (parent.tld.toLowerCase().replace(/\.$/, "") !== state.tld) return false;
  if (parent.synced === false) return false;
  if (
    !(parent.network === "regtest" && parent.synced === true) &&
    parent.verificationProgress !== undefined &&
    parent.verificationProgress < 0.9999
  ) {
    return false;
  }
  if (!parent.rootExists || parent.nameState !== "CLOSED") return false;
  if (!Number.isFinite(options.maxObservationAgeSeconds) || options.maxObservationAgeSeconds <= 0) return false;
  if (
    options.nowSeconds < parent.observedAtSeconds ||
    options.nowSeconds - parent.observedAtSeconds > options.maxObservationAgeSeconds
  ) {
    return false;
  }
  if ((parent.unparsedRecordTypes?.length ?? 0) > 0) return false;

  const normalizedPirateNs = new Set(pirateNameservers.map((ns) => ns.toLowerCase().replace(/\.$/, "")));
  const observedNsNames = [
    ...parent.nsTargets,
    ...parent.glue4.map((g) => g.ns),
    ...(parent.glue6 ?? []).map((g) => g.ns),
  ];
  if (observedNsNames.some((ns) => normalizedPirateNs.has(ns.toLowerCase().replace(/\.$/, "")))) {
    return false;
  }

  const normalizedPirateIps = new Set((options.pirateGlueAddresses ?? []).map((ip) => ip.trim().toLowerCase()));
  if (normalizedPirateIps.size > 0) {
    const observedIps = [
      ...parent.glue4.map((g) => g.address),
      ...(parent.glue6 ?? []).map((g) => g.address),
      ...(parent.synth4 ?? []),
      ...(parent.synth6 ?? []),
    ];
    if (observedIps.some((ip) => normalizedPirateIps.has(ip.trim().toLowerCase()))) {
      return false;
    }
  }

  const issuedDsStillInParent = parent.dsRecords.some((ds) =>
    state.issuedKeysets.some((entry) => dsMatchesIssuedEntry(entry, ds)),
  );
  if (issuedDsStillInParent) return false;

  const cacheWindow = options.cacheWindowSeconds ?? 21_600;
  if (
    options.removedSinceSeconds === undefined ||
    !Number.isFinite(cacheWindow) ||
    cacheWindow < 0 ||
    options.nowSeconds - options.removedSinceSeconds < cacheWindow
  ) {
    return false;
  }
  return true;
}
