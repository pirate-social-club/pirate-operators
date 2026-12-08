// Standalone HNS parent observation, cryptographic DNSSEC RRSIG verification,
// and DS delegation lifecycle state machine (non-rollover verification + key-preservation;
// key rollover transitions and destructive zone retirement are explicitly unsupported
// in Assignment 2).
// Independently owned in pirate-operators; state invariants compared read-only
// against legacy reference specs hns-verification-flow.md,
// hns-ds-delegation-lifecycle.md, and hns-authoritative-dns.md.
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { isIPv4, isIPv6 } from "node:net";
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
  /** Highest block height whose Handshake Urkel tree root is committed (<= chainHeight).
   * When omitted, derived conservatively as floor(chainHeight / treeCommitIntervalBlocks) * treeCommitIntervalBlocks. */
  committedTreeHeight?: number;
  /** Optional block height at which the observed parent resource/DS set was mined on chain (<= chainHeight). */
  resourceUpdatedAtHeight?: number;
  /** Optional Handshake Urkel tree commit interval in blocks reported by the observer (36 main, 5 regtest). */
  treeCommitIntervalBlocks?: number;
}

export interface AuthoritativeZoneHealth {
  checkedAtSeconds: number;
  /** Canonical zone name probed (e.g. "pirate."). */
  probedZone: string;
  /** Canonical IP addresses of delegated authoritative endpoints that ALL passed this probe. */
  probedAddresses: string[];
  liveDnskeys: DnskeyRecord[];
  /** Full DNSKEY identities whose cryptographic RRSIG over the DNSKEY RRset verified. */
  verifiedDnskeySigners: DnskeyRecord[];
  /** Key tags in liveDnskeys whose cryptographic RRSIG over the DNSKEY RRset verified. */
  verifiedDnskeySigningKeyTags: number[];
  /** Full DNSKEY identities whose cryptographic RRSIG over the SOA RRset verified. */
  verifiedSoaSigners?: DnskeyRecord[];
  /** Key tags in liveDnskeys whose cryptographic RRSIG over the SOA RRset verified. */
  verifiedSoaKeyTags: number[];
  /** Cryptographic verification status of required payload RRsets
   * (note: caller supplies requiredPayloads; wildcard/TLSA RRsets are only checked when supplied). */
  verifiedPayloadChecks?: Array<{ name: string; type: string; valid: boolean; keyTag?: number; reason?: string }>;
  /** True ONLY when cryptographic DNSKEY self-signature, SOA signature, and all supplied
   * requiredPayloads signatures verify within temporal margins on every probed endpoint. */
  dnssecValid: boolean;
  detail?: string;
}

export interface DsLifecycleRecord {
  tld: string;
  /** Intended Handshake network bound at creation; observation mismatches fail closed. */
  network: "main" | "regtest";
  delegationSecurity: DelegationSecurityState;
  /** Stored separately from delegationSecurity; key rollover transitions are unsupported in Assignment 2. */
  rolloverState: KeyRolloverState;
  parentDsMatchesLiveDnskey: boolean;
  authoritativeDnssecValid: boolean;
  lastParentObservationAtSeconds: number | null;
  lastParentChainHeight: number | null;
  lastParentBlockHash: string | null;
  lastParentBlockTimeSeconds: number | null;
  lastCommittedTreeHeight: number | null;
  matchingDsDigestKey?: string;
  matchingDsFirstObservedHeight: number | null;
  committedTreeDepthSatisfied: boolean;
  committedTreeBlocksRemaining: number | null;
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
  committedTreeDepthSatisfied: boolean;
  committedTreeBlocksRemaining?: number;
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
}): { valid: boolean; verifiedKeyTag?: number; verifiedDnskey?: DnskeyRecord; reason?: string } {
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
      if (ok) return { valid: true, verifiedKeyTag: rrsig.keyTag, verifiedDnskey: { ...key } };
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

export function canonicalizeIpAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isIPv4(trimmed)) {
    return trimmed
      .split(".")
      .map((part) => String(Number(part)))
      .join(".");
  }
  if (!isIPv6(trimmed)) return null;
  let working = trimmed.toLowerCase();
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Parts = working
      .slice(lastColon + 1)
      .split(".")
      .map(Number);
    if (v4Parts.length !== 4) return null;
    const hi = ((v4Parts[0]! << 8) | v4Parts[1]!).toString(16);
    const lo = ((v4Parts[2]! << 8) | v4Parts[3]!).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = working.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  return groups.map((g) => parseInt(g, 16).toString(16).padStart(4, "0")).join(":");
}

export function createInitialDsLifecycle(
  tld: string,
  network: "main" | "regtest" = "main",
): DsLifecycleRecord {
  return {
    tld: tld.toLowerCase().replace(/\.$/, ""),
    network,
    delegationSecurity: "unknown",
    rolloverState: "none",
    parentDsMatchesLiveDnskey: false,
    authoritativeDnssecValid: false,
    lastParentObservationAtSeconds: null,
    lastParentChainHeight: null,
    lastParentBlockHash: null,
    lastParentBlockTimeSeconds: null,
    lastCommittedTreeHeight: null,
    matchingDsFirstObservedHeight: null,
    committedTreeDepthSatisfied: false,
    committedTreeBlocksRemaining: null,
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
  const priorSecurity =
    state.delegationSecurity === "pending"
      ? (state.pendingEvidence?.priorSecurity ?? "unsecured")
      : state.delegationSecurity;
  next.pendingEvidence = { ...evidence, priorSecurity };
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
  const safeAt = Number.isSafeInteger(nowSeconds) && nowSeconds > 0 ? nowSeconds : Math.floor(Date.now() / 1000);
  next.lastFailure = { stage, code, message, atSeconds: safeAt };
  return next;
}

export interface ApplyObservationOptions {
  /** Reject observations whose chain tip block time is older than observedAtSeconds - maxTipAgeSeconds.
   * Defaults to 10800s (3h) on mainnet; unset on regtest unless explicitly supplied. */
  maxTipAgeSeconds?: number;
  /** Maximum age for pending DS submission evidence before falling back to unsecured/drifted. Default 86400s. */
  maxPendingAgeSeconds?: number;
  /** Resolved IP addresses keyed by normalized parent NS target FQDN (e.g. "ns2.example.net." -> ["10.251.1.20"]).
   * Every parent NS target without inline glue MUST resolve here and be probed before routing is qualified. */
  resolvedDelegatedNsAddresses?: Record<string, readonly string[]>;
  /** Minimum committed-tree confirmation depth (in blocks) required after a matching parent DS is first
   * observed (or after parent.resourceUpdatedAtHeight when provided) before transitioning to `secure`
   * and authorizing authenticated routing. Defaults to 36 blocks on `main` (one Handshake tree interval)
   * and 0 on `regtest` unless explicitly specified. */
  minCommittedTreeDepth?: number;
  /** Handshake Urkel tree commit interval in blocks (defaults to 36 on `main`, 5 on `regtest`). */
  treeCommitIntervalBlocks?: number;
}

function sameDnskey(a: DnskeyRecord, b: DnskeyRecord): boolean {
  return (
    a.flags === b.flags &&
    a.protocol === b.protocol &&
    a.algorithm === b.algorithm &&
    a.publicKeyBase64.replace(/\s+/g, "") === b.publicKeyBase64.replace(/\s+/g, "")
  );
}

function dsMatchesIssuedEntry(entry: IssuedKeysetRecord, ds: DsRecord): boolean {
  if (entry.ds.some((hist) => sameDs(hist, ds))) return true;
  return ds.digestType !== 2 && ds.digestType !== 4 && entry.keyTag === ds.keyTag && entry.algorithm === ds.algorithm;
}

/** Apply a completed Handshake parent observation + cryptographically verified zone health.
 * Validates intended network, TLD match, strict node sync, finite safe-integer height/timestamps,
 * monotonic chain height, tip recency, delegated authority endpoint alignment, required payload
 * verification, and full verifying DNSKEY identity against parent DS. Keeps unsupported rollover
 * fail-closed and distinguishes unsupported owner DS digests from actual operator key loss. */
export function applyParentAndZoneObservation(
  state: DsLifecycleRecord,
  parent: ParentChainObservation,
  zoneHealth: AuthoritativeZoneHealth,
  options: ApplyObservationOptions = {},
): DsLifecycleRecord {
  const observedAtValid = Number.isSafeInteger(parent.observedAtSeconds) && parent.observedAtSeconds > 0;
  const checkedAtValid = Number.isSafeInteger(zoneHealth.checkedAtSeconds) && zoneHealth.checkedAtSeconds > 0;
  const heightValid = Number.isSafeInteger(parent.chainHeight) && parent.chainHeight >= 0;
  const blockTimeValid = Number.isSafeInteger(parent.blockTimeSeconds) && parent.blockTimeSeconds > 0;
  const blockHashValid = typeof parent.bestBlockHash === "string" && parent.bestBlockHash.trim().length > 0;
  const committedHeightValid =
    parent.committedTreeHeight === undefined ||
    (Number.isSafeInteger(parent.committedTreeHeight) &&
      parent.committedTreeHeight >= 0 &&
      parent.committedTreeHeight <= parent.chainHeight);
  const resourceUpdatedValid =
    parent.resourceUpdatedAtHeight === undefined ||
    (Number.isSafeInteger(parent.resourceUpdatedAtHeight) &&
      parent.resourceUpdatedAtHeight >= 0 &&
      parent.resourceUpdatedAtHeight <= parent.chainHeight);
  if (
    !observedAtValid ||
    !checkedAtValid ||
    !heightValid ||
    !blockTimeValid ||
    !blockHashValid ||
    !committedHeightValid ||
    !resourceUpdatedValid
  ) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "invalid_observation_fields",
      "parent or zone health observation contains non-finite or invalid height, hash, tree-commit, or timestamp fields",
      observedAtValid ? parent.observedAtSeconds : Math.floor(Date.now() / 1000),
    );
  }

  if (parent.network !== state.network) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "network_mismatch",
      `parent observation network ${parent.network} does not match tracked network ${state.network}`,
      parent.observedAtSeconds,
    );
  }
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

  // Fail closed on missing sync evidence; derive regtest leniency strictly from state.network.
  const progressOk =
    state.network === "regtest"
      ? parent.verificationProgress === undefined ||
        (Number.isFinite(parent.verificationProgress) && parent.verificationProgress >= 0)
      : typeof parent.verificationProgress === "number" &&
        Number.isFinite(parent.verificationProgress) &&
        parent.verificationProgress >= 0.9999;
  if (parent.synced !== true || !progressOk) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "node_not_synced",
      `observing HNS node is not verified synced (synced=${String(parent.synced)}, verificationProgress=${String(parent.verificationProgress)})`,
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
  if (
    options.minCommittedTreeDepth !== undefined &&
    (!Number.isSafeInteger(options.minCommittedTreeDepth) || options.minCommittedTreeDepth < 0)
  ) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "invalid_tree_depth_policy",
      `minCommittedTreeDepth must be a non-negative safe integer, got ${String(options.minCommittedTreeDepth)}`,
      parent.observedAtSeconds,
    );
  }
  const rawTreeInterval =
    options.treeCommitIntervalBlocks ??
    parent.treeCommitIntervalBlocks ??
    (state.network === "main" ? 36 : 5);
  if (!Number.isSafeInteger(rawTreeInterval) || rawTreeInterval < 1) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "invalid_tree_depth_policy",
      `treeCommitIntervalBlocks must be a positive safe integer, got ${String(rawTreeInterval)}`,
      parent.observedAtSeconds,
    );
  }
  const requiredTreeDepth =
    options.minCommittedTreeDepth ?? (state.network === "main" ? 36 : 0);
  const effectiveCommittedTreeHeight =
    parent.committedTreeHeight ?? Math.floor(parent.chainHeight / rawTreeInterval) * rawTreeInterval;

  if (options.maxTipAgeSeconds !== undefined && (!Number.isFinite(options.maxTipAgeSeconds) || options.maxTipAgeSeconds <= 0)) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "invalid_tip_age_policy",
      `maxTipAgeSeconds must be a finite positive number, got ${String(options.maxTipAgeSeconds)}`,
      parent.observedAtSeconds,
    );
  }
  const effectiveMaxTipAge =
    options.maxTipAgeSeconds ?? (state.network !== "regtest" ? 10_800 : undefined);
  if (
    effectiveMaxTipAge !== undefined &&
    (parent.observedAtSeconds - parent.blockTimeSeconds > effectiveMaxTipAge ||
      parent.blockTimeSeconds - parent.observedAtSeconds > 7_200)
  ) {
    return recordObservationOutage(
      state,
      "observe_parent_ds",
      "stale_chain_tip",
      `HNS node tip block time (${parent.blockTimeSeconds}) falls outside allowed freshness window (${effectiveMaxTipAge}s)`,
      parent.observedAtSeconds,
    );
  }

  const next = structuredClone(state);
  const zone = `${next.tld}.`;
  const eligibleLiveKeys = selectDsEligibleKeys(zoneHealth.liveDnskeys);
  const activeIssuedEntries = next.issuedKeysets.filter((k) => k.retiredAtSeconds === undefined);

  const isTrackedIssuedKey = (live: DnskeyRecord): boolean =>
    activeIssuedEntries.some(
      (issued) =>
        issued.algorithm === live.algorithm &&
        issued.publicKeyBase64.replace(/\s+/g, "") === live.publicKeyBase64.replace(/\s+/g, ""),
    );

  // When issuedKeysets is populated, ONLY tracked issued keys may advertise DS or qualify `secure`.
  const keysForExpectedDs =
    next.issuedKeysets.length > 0 ? eligibleLiveKeys.filter(isTrackedIssuedKey) : eligibleLiveKeys;
  const hasUntrackedLiveKey =
    next.issuedKeysets.length > 0 && eligibleLiveKeys.some((live) => !isTrackedIssuedKey(live));
  const hasMultipleLiveKeys = eligibleLiveKeys.length > 1;

  const liveExpected = keysForExpectedDs.flatMap((k) => [
    computeDsFromDnskey(zone, k, 2),
    computeDsFromDnskey(zone, k, 4),
  ]);

  const annotated: AnnotatedObservedDs[] = parent.dsRecords.map((ds) => {
    const matchesIssuedHistory = next.issuedKeysets.some((entry) => dsMatchesIssuedEntry(entry, ds));
    if (ds.digestType !== 2 && ds.digestType !== 4) {
      return { ...ds, classification: "unverifiable", matchesIssuedHistory };
    }
    const matchesLive = liveExpected.some((exp) => sameDs(exp, ds));
    return {
      ...ds,
      classification: matchesLive ? "matching" : "orphaned",
      matchesIssuedHistory,
    };
  });

  const matchingDsRecords = annotated.filter((d) => d.classification === "matching");
  const parentDsMatches = matchingDsRecords.length > 0;

  // Distinguish actual operator key loss (an unretired issued key is ABSENT from liveDnskeys while
  // parent still holds its exact SHA-256/SHA-384 DS) from an owner publishing an unsupported DS digest
  // (e.g. SHA-1) while our issued key IS still live on the authority!
  const parentMatchesExactUnretiredIssued = parent.dsRecords.some((ds) =>
    activeIssuedEntries.some((entry) => entry.ds.some((hist) => sameDs(hist, ds))),
  );
  const parentMatchesMissingIssuedKey = activeIssuedEntries.some((entry) => {
    const keyStillLive = eligibleLiveKeys.some(
      (live) =>
        live.algorithm === entry.algorithm &&
        live.publicKeyBase64.replace(/\s+/g, "") === entry.publicKeyBase64.replace(/\s+/g, ""),
    );
    if (keyStillLive) return false;
    return parent.dsRecords.some((ds) => entry.ds.some((hist) => sameDs(hist, ds)));
  });

  // Operator-side authority key failure: authority returned no live DNSKEYs at all!
  if (zoneHealth.liveDnskeys.length === 0) {
    if (parentMatchesExactUnretiredIssued || state.delegationSecurity === "secure" || state.delegationSecurity === "bogus") {
      next.delegationSecurity = "bogus";
      if (state.delegationSecurity !== "bogus") next.stateChangedAtSeconds = zoneHealth.checkedAtSeconds;
      next.invariantAlarm = parentMatchesExactUnretiredIssued ? "authority_key_loss_under_active_parent_ds" : undefined;
    }
    next.parentDsMatchesLiveDnskey = false;
    next.authoritativeDnssecValid = false;
    next.lastParentObservationAtSeconds = parent.observedAtSeconds;
    next.lastParentChainHeight = parent.chainHeight;
    next.lastParentBlockHash = parent.bestBlockHash;
    next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
    next.lastCommittedTreeHeight = effectiveCommittedTreeHeight;
    next.matchingDsDigestKey = undefined;
    next.matchingDsFirstObservedHeight = null;
    next.committedTreeDepthSatisfied = false;
    next.committedTreeBlocksRemaining = null;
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

  // Operator-side key replacement/loss under an intact exact parent DS anchor: `bogus` + operator alarm, NOT owner drift.
  if (!parentDsMatches && parentMatchesMissingIssuedKey) {
    next.delegationSecurity = "bogus";
    if (state.delegationSecurity !== "bogus") next.stateChangedAtSeconds = zoneHealth.checkedAtSeconds;
    next.parentDsMatchesLiveDnskey = false;
    next.authoritativeDnssecValid = false;
    next.lastParentObservationAtSeconds = parent.observedAtSeconds;
    next.lastParentChainHeight = parent.chainHeight;
    next.lastParentBlockHash = parent.bestBlockHash;
    next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
    next.lastCommittedTreeHeight = effectiveCommittedTreeHeight;
    next.matchingDsDigestKey = undefined;
    next.matchingDsFirstObservedHeight = null;
    next.committedTreeDepthSatisfied = false;
    next.committedTreeBlocksRemaining = null;
    next.lastZoneHealthCheckedAtSeconds = zoneHealth.checkedAtSeconds;
    next.lastObservationProvider = parent.provider;
    next.observedDs = annotated;
    next.invariantAlarm = "authority_key_mismatch_against_issued_ds";
    next.lastFailure = {
      stage: "check_authority_health",
      code: "authority_key_mismatch_against_issued_ds",
      message: "parent still anchors an unretired issued DS whose key is absent from live authority DNSKEYs",
      atSeconds: zoneHealth.checkedAtSeconds,
    };
    return next;
  }

  next.expectedDs = liveExpected;

  // Bind full verifying DNSKEY identity (not 16-bit keyTag) directly to the matched parent DS!
  const verifiedSigners = (zoneHealth.verifiedDnskeySigners ?? []).filter((signer) =>
    keysForExpectedDs.some((allowed) => sameDnskey(allowed, signer)),
  );
  const verifiedSignerDs = verifiedSigners.flatMap((signer) => [
    computeDsFromDnskey(zone, signer, 2),
    computeDsFromDnskey(zone, signer, 4),
  ]);
  const matchedKeyParticipatesInChain = matchingDsRecords.some((ds) =>
    verifiedSignerDs.some((vds) => sameDs(vds, ds)),
  );

  // Verify the health probe actually covered the delegated zone AND every delegated parent endpoint
  // (all inline GLUE4/GLUE6/SYNTH4/SYNTH6 addresses AND every separate unglued NS target).
  const normalizeNsFqdn = (ns: string) => ns.trim().toLowerCase().replace(/\.$/, "") + ".";
  const probedZoneMatches =
    typeof zoneHealth.probedZone === "string" &&
    zoneHealth.probedZone.toLowerCase().replace(/\.$/, "") + "." === zone;
  const inlineGlueByNs = new Map<string, string[]>();
  const addInlineGlue = (ns: string, address: string) => {
    const key = normalizeNsFqdn(ns);
    const list = inlineGlueByNs.get(key) ?? [];
    list.push(address);
    inlineGlueByNs.set(key, list);
  };
  for (const g of parent.glue4) addInlineGlue(g.ns, g.address);
  for (const g of parent.glue6 ?? []) addInlineGlue(g.ns, g.address);

  const resolvedByNs = new Map<string, readonly string[]>();
  for (const [ns, ips] of Object.entries(options.resolvedDelegatedNsAddresses ?? {})) {
    resolvedByNs.set(normalizeNsFqdn(ns), ips);
  }

  const requiredDelegatedRawIps: string[] = [
    ...parent.glue4.map((g) => g.address),
    ...(parent.glue6 ?? []).map((g) => g.address),
    ...(parent.synth4 ?? []),
    ...(parent.synth6 ?? []),
  ];
  let allNsTargetsAccountedFor = true;
  for (const rawNs of parent.nsTargets) {
    const nsKey = normalizeNsFqdn(rawNs);
    const inlineForNs = inlineGlueByNs.get(nsKey) ?? [];
    const resolvedForNs = resolvedByNs.get(nsKey) ?? [];
    if (inlineForNs.length === 0 && resolvedForNs.length === 0) {
      allNsTargetsAccountedFor = false;
      break;
    }
    requiredDelegatedRawIps.push(...resolvedForNs);
  }

  const canonicalDelegatedIps = requiredDelegatedRawIps.map(canonicalizeIpAddress);
  const canonicalProbedIps = new Set(
    (zoneHealth.probedAddresses ?? [])
      .map(canonicalizeIpAddress)
      .filter((ip): ip is string => ip !== null),
  );
  const unparsedRecordsClear = Array.isArray(parent.unparsedRecordTypes)
    ? parent.unparsedRecordTypes.length === 0
    : false;
  const delegatedAuthorityVerified =
    probedZoneMatches &&
    parent.rootExists &&
    parent.nameState === "CLOSED" &&
    unparsedRecordsClear &&
    allNsTargetsAccountedFor &&
    canonicalDelegatedIps.length > 0 &&
    canonicalDelegatedIps.every((ip) => ip !== null && canonicalProbedIps.has(ip));

  // Condition 4: require at least one cryptographically verified payload RRset alongside DNSKEY & SOA.
  const requiredPayloadsVerified =
    Array.isArray(zoneHealth.verifiedPayloadChecks) &&
    zoneHealth.verifiedPayloadChecks.length > 0 &&
    zoneHealth.verifiedPayloadChecks.every((c) => c.valid);

  const rolloverClear = state.rolloverState === "none" && !hasUntrackedLiveKey && !hasMultipleLiveKeys;
  const fullChainValid =
    rolloverClear &&
    delegatedAuthorityVerified &&
    requiredPayloadsVerified &&
    zoneHealth.dnssecValid &&
    zoneHealth.verifiedSoaKeyTags.length > 0 &&
    matchedKeyParticipatesInChain;

  next.invariantAlarm =
    state.rolloverState !== "none"
      ? "rollover_unsupported"
      : hasUntrackedLiveKey
        ? "authority_untracked_live_key"
        : hasMultipleLiveKeys
          ? "multiple_live_keys_rollover_unsupported"
          : undefined;

  const maxPendingAge =
    options.maxPendingAgeSeconds !== undefined &&
    Number.isFinite(options.maxPendingAgeSeconds) &&
    options.maxPendingAgeSeconds > 0
      ? options.maxPendingAgeSeconds
      : 86_400;

  let matchingDsDigestKey: string | undefined;
  let matchingDsFirstObservedHeight: number | null = null;
  let committedTreeDepthSatisfied = false;
  let committedTreeBlocksRemaining: number | null = null;

  if (parentDsMatches) {
    matchingDsDigestKey = matchingDsRecords.map(formatDsString).sort().join(",");
    if (parent.resourceUpdatedAtHeight !== undefined) {
      matchingDsFirstObservedHeight = parent.resourceUpdatedAtHeight;
    } else if (
      state.matchingDsDigestKey === matchingDsDigestKey &&
      state.matchingDsFirstObservedHeight !== null
    ) {
      matchingDsFirstObservedHeight = state.matchingDsFirstObservedHeight;
    } else {
      matchingDsFirstObservedHeight = parent.chainHeight;
    }
    if (requiredTreeDepth === 0) {
      committedTreeDepthSatisfied = true;
      committedTreeBlocksRemaining = 0;
    } else {
      const observedDepth = parent.chainHeight - matchingDsFirstObservedHeight;
      const depthRemaining = Math.max(0, requiredTreeDepth - observedDepth);
      const boundarySatisfied = effectiveCommittedTreeHeight >= matchingDsFirstObservedHeight;
      const nextBoundaryHeight =
        Math.ceil(matchingDsFirstObservedHeight / rawTreeInterval) * rawTreeInterval;
      const boundaryRemaining = boundarySatisfied
        ? 0
        : Math.max(1, nextBoundaryHeight - parent.chainHeight);
      committedTreeBlocksRemaining = Math.max(depthRemaining, boundaryRemaining);
      committedTreeDepthSatisfied = observedDepth >= requiredTreeDepth && boundarySatisfied;
    }
  }

  let nextSecurity: DelegationSecurityState;
  if (parentDsMatches) {
    if (!fullChainValid) {
      nextSecurity = "bogus";
    } else if (!committedTreeDepthSatisfied) {
      nextSecurity = "pending";
    } else {
      nextSecurity = "secure";
      next.pendingEvidence = undefined;
    }
  } else if (state.delegationSecurity === "secure" || state.delegationSecurity === "bogus" || state.delegationSecurity === "drifted") {
    nextSecurity = "drifted";
  } else if (state.delegationSecurity === "pending" && state.pendingEvidence) {
    const pendingAge = parent.observedAtSeconds - state.pendingEvidence.recordedAtSeconds;
    // A negative age means the acknowledgement arrived while an earlier observation was in flight: keep pending!
    if (pendingAge <= maxPendingAge) {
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
  next.lastParentBlockHash = parent.bestBlockHash;
  next.lastParentBlockTimeSeconds = parent.blockTimeSeconds;
  next.lastCommittedTreeHeight = effectiveCommittedTreeHeight;
  next.matchingDsDigestKey = matchingDsDigestKey;
  next.matchingDsFirstObservedHeight = matchingDsFirstObservedHeight;
  next.committedTreeDepthSatisfied = parentDsMatches && fullChainValid && committedTreeDepthSatisfied;
  next.committedTreeBlocksRemaining = committedTreeBlocksRemaining;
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
  const validClock = Number.isSafeInteger(nowSeconds) && nowSeconds > 0;
  const validWindow = Number.isFinite(maxObservationAgeSeconds) && maxObservationAgeSeconds > 0;
  const parentFresh =
    validClock &&
    validWindow &&
    state.lastParentObservationAtSeconds !== null &&
    nowSeconds >= state.lastParentObservationAtSeconds &&
    nowSeconds - state.lastParentObservationAtSeconds <= maxObservationAgeSeconds;
  const zoneHealthFresh =
    validClock &&
    validWindow &&
    state.lastZoneHealthCheckedAtSeconds !== null &&
    nowSeconds >= state.lastZoneHealthCheckedAtSeconds &&
    nowSeconds - state.lastZoneHealthCheckedAtSeconds <= maxObservationAgeSeconds;
  const observationFresh = parentFresh && zoneHealthFresh;
  const committedTreeDepthSatisfied = state.committedTreeDepthSatisfied === true;
  const secureDelegationVerified =
    state.delegationSecurity === "secure" &&
    state.rolloverState === "none" &&
    !state.invariantAlarm &&
    state.parentDsMatchesLiveDnskey &&
    state.authoritativeDnssecValid &&
    committedTreeDepthSatisfied &&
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
    committedTreeDepthSatisfied,
    ...(state.committedTreeBlocksRemaining !== null && state.committedTreeBlocksRemaining !== undefined
      ? { committedTreeBlocksRemaining: state.committedTreeBlocksRemaining }
      : {}),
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
  /** Current wall-clock time in seconds. */
  nowSeconds: number;
  /** Maximum acceptable age of the parent observation in seconds. */
  maxObservationAgeSeconds: number;
  /** Earliest timestamp at which delegation & DS removal was first continuously confirmed. */
  removedSinceSeconds?: number;
  /** Minimum resolver referral cache window before retirement (default 21600s for hnsd). */
  cacheWindowSeconds?: number;
}

/** Destructive zone retirement is explicitly disabled and unsupported in Assignment 2.
 * Always fails closed (returns false) so no caller can retire a managed zone without
 * dedicated rollover/retirement continuity tracking. */
export function canRetireManagedZone(
  _state: DsLifecycleRecord,
  _parent: ParentChainObservation,
  _pirateNameservers: readonly string[],
  _options?: RetireCheckOptions,
): boolean {
  return false;
}
