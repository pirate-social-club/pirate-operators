// Standalone HNS parent observation and DS delegation lifecycle state machine.
// Independently owned in pirate-operators; state invariants compared read-only
// against legacy reference specs hns-verification-flow.md,
// hns-ds-delegation-lifecycle.md, and hns-authoritative-dns.md.
import { createHash } from "node:crypto";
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
  rootExists: boolean;
  nameState: string;
  renewalPeriodEnd: number | null;
  remainingBlocks: number | null;
  nsTargets: string[];
  glue4: Array<{ ns: string; address: string }>;
  txtValues: string[];
  dsRecords: DsRecord[];
}

export interface AuthoritativeZoneHealth {
  checkedAtSeconds: number;
  liveDnskeys: DnskeyRecord[];
  /** Conditions 2-5 of Authenticated Resolution: DNSKEY self-sig, DS-matched key
   * chain participation, SOA/apex/payload RRSIG validity, and temporal margin. */
  dnssecValid: boolean;
  detail?: string;
}

export interface DsLifecycleRecord {
  tld: string;
  delegationSecurity: DelegationSecurityState;
  rolloverState: KeyRolloverState;
  parentDsMatchesLiveDnskey: boolean;
  authoritativeDnssecValid: boolean;
  lastParentObservationAtSeconds: number | null;
  lastObservationProvider: string | null;
  stateChangedAtSeconds: number | null;
  expectedDs: DsRecord[];
  observedDs: AnnotatedObservedDs[];
  issuedKeysets: IssuedKeysetRecord[];
  pendingEvidence?: {
    kind: "txid" | "mempool" | "owner_acknowledged";
    ref: string;
    recordedAtSeconds: number;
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

export function parseDnskeyString(dnskey: string): DnskeyRecord {
  const parts = dnskey.trim().split(/\s+/);
  if (parts.length < 4) throw new Error(`malformed DNSKEY string: ${dnskey}`);
  return {
    flags: Number(parts[0]),
    protocol: Number(parts[1]),
    algorithm: Number(parts[2]),
    publicKeyBase64: parts.slice(3).join(""),
  };
}

export function parseDsString(ds: string): DsRecord {
  const parts = ds.trim().split(/\s+/);
  if (parts.length !== 4) throw new Error(`malformed DS string: ${ds}`);
  return {
    keyTag: Number(parts[0]),
    algorithm: Number(parts[1]),
    digestType: Number(parts[2]),
    digest: parts[3]!.toLowerCase(),
  };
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

export function createInitialDsLifecycle(tld: string): DsLifecycleRecord {
  return {
    tld: tld.toLowerCase().replace(/\.$/, ""),
    delegationSecurity: "unknown",
    rolloverState: "none",
    parentDsMatchesLiveDnskey: false,
    authoritativeDnssecValid: false,
    lastParentObservationAtSeconds: null,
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
  for (const key of keys) {
    if ((key.flags & 0x0100) === 0) continue; // ZONE key flag required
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
  next.pendingEvidence = { ...evidence };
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

/** Apply a completed Handshake parent observation + authoritative DNSSEC health check. */
export function applyParentAndZoneObservation(
  state: DsLifecycleRecord,
  parent: ParentChainObservation,
  zoneHealth: AuthoritativeZoneHealth,
): DsLifecycleRecord {
  const next = structuredClone(state);
  const zone = `${next.tld}.`;
  const liveExpected = zoneHealth.liveDnskeys
    .filter((k) => (k.flags & 0x0100) !== 0)
    .flatMap((k) => [computeDsFromDnskey(zone, k, 2), computeDsFromDnskey(zone, k, 4)]);
  next.expectedDs = liveExpected;
  const allIssuedDs = next.issuedKeysets.flatMap((k) => k.ds);

  const annotated: AnnotatedObservedDs[] = parent.dsRecords.map((ds) => {
    const matchesIssuedHistory = allIssuedDs.some((hist) => sameDs(hist, ds));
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

  const parentDsMatches = annotated.some((d) => d.classification === "matching");
  const hasOrphanedDs = annotated.some((d) => d.classification === "orphaned");

  // Invariant check: orphaned DS during overlap or old_ds_removal_pending means
  // the old DNSKEY was retired before the parent DS was removed.
  next.invariantAlarm =
    (next.rolloverState === "overlap" || next.rolloverState === "old_ds_removal_pending") && hasOrphanedDs
      ? "orphaned_ds_during_rollover_overlap"
      : undefined;

  let nextSecurity: DelegationSecurityState;
  if (parentDsMatches) {
    nextSecurity = zoneHealth.dnssecValid ? "secure" : "bogus";
    next.pendingEvidence = undefined;
  } else if (state.delegationSecurity === "secure" || state.delegationSecurity === "bogus" || state.delegationSecurity === "drifted") {
    nextSecurity = "drifted";
  } else if (state.delegationSecurity === "pending" && state.pendingEvidence) {
    nextSecurity = "pending";
  } else {
    nextSecurity = "unsecured";
  }

  if (nextSecurity !== state.delegationSecurity) {
    next.stateChangedAtSeconds = parent.observedAtSeconds;
  }
  next.delegationSecurity = nextSecurity;
  next.parentDsMatchesLiveDnskey = parentDsMatches;
  next.authoritativeDnssecValid = zoneHealth.dnssecValid;
  next.lastParentObservationAtSeconds = parent.observedAtSeconds;
  next.lastObservationProvider = parent.provider;
  next.observedDs = annotated;
  next.lastFailure = undefined;
  return next;
}

/** Single read-time evaluation of freshness, authenticated routing, and owner DS action signal. */
export function evaluateDsDelegationState(
  state: DsLifecycleRecord,
  nowSeconds: number,
  maxObservationAgeSeconds: number,
): EvaluatedDsSecurityView {
  const observationFresh =
    state.lastParentObservationAtSeconds !== null &&
    nowSeconds >= state.lastParentObservationAtSeconds &&
    nowSeconds - state.lastParentObservationAtSeconds <= maxObservationAgeSeconds;
  const secureDelegationVerified =
    state.delegationSecurity === "secure" &&
    state.parentDsMatchesLiveDnskey &&
    state.authoritativeDnssecValid &&
    observationFresh;
  const dsUpdateRequired =
    !state.parentDsMatchesLiveDnskey &&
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

/** Retention invariant: a zone may be retired ONLY when parent no longer delegates NS
 * to Pirate AND no parent DS corresponds to any entry in issuedKeysets history. */
export function canRetireManagedZone(
  state: DsLifecycleRecord,
  parent: ParentChainObservation,
  pirateNameservers: readonly string[],
): boolean {
  const normalizedPirateNs = new Set(pirateNameservers.map((ns) => ns.toLowerCase().replace(/\.$/, "")));
  const stillDelegatedToPirate = [
    ...parent.nsTargets,
    ...parent.glue4.map((g) => g.ns),
  ].some((ns) => normalizedPirateNs.has(ns.toLowerCase().replace(/\.$/, "")));
  if (stillDelegatedToPirate) return false;
  const allIssuedDs = state.issuedKeysets.flatMap((k) => k.ds);
  const issuedDsStillInParent = parent.dsRecords.some((ds) => allIssuedDs.some((issued) => sameDs(issued, ds)));
  return !issuedDsStillInParent;
}
