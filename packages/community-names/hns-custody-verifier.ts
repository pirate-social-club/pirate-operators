// Pure public-input-only non-export DNSSEC custody challenge, proof verifier,
// and conditional unsigned Handshake (HSD) UPDATE resource builder.
import { createHash, ECDH } from "node:crypto";
import {
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  parseDnskeyString,
  sameDs,
  verifyRrsetRrsig,
  type DnskeyRecord,
  type DsRecord,
  type RrsigVerificationInput,
} from "./hns-ds-lifecycle.ts";

export const MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS = 300;
export const MAX_RRSIG_VALIDITY_SECONDS = 21 * 24 * 60 * 60; // 21 days
const DNS_TYPE_TXT = 16;
const DNS_TYPE_DNSKEY = 48;
const MAX_MARKER_DERIVATION_ATTEMPTS = 4096;

export interface HsdNsRecord {
  type: "NS";
  ns: string;
}

export interface HsdDsRecord {
  type: "DS";
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: string;
}

export interface HsdTxtRecord {
  type: "TXT";
  txt: string[];
}

export interface HsdUnknownRecord {
  type: string;
  [key: string]: unknown;
}

export type HsdResourceRecord = HsdNsRecord | HsdDsRecord | HsdTxtRecord | HsdUnknownRecord;

export interface HsdResource {
  records: HsdResourceRecord[];
}

export interface CustodyChallengeInput {
  root: string;
  issuedAtSeconds: number;
  nonceHex: string;
}

export interface CustodyChallengeMarker {
  root: string;
  issuedAtSeconds: number;
  nonceHex: string;
  counter: number;
  dnskey: DnskeyRecord;
  dnskeyString: string;
  keyTag: number;
  txtOwner: string;
  txtValue: string;
}

export interface CustodyRrsigInput {
  typeCovered: number;
  algorithm: number;
  labels: number;
  originalTtl: number;
  expiration: number;
  inception: number;
  keyTag: number;
  signerName: string;
  signature?: Uint8Array;
  signatureBase64?: string;
}

export interface VerifyCustodyProofInput {
  mode: "retain" | "replace";
  root: string;
  issuedAtSeconds: number;
  nowSeconds: number;
  nonceHex: string;
  expectedNsTargets: readonly string[];
  before: HsdResource;
  dnskeys: readonly (DnskeyRecord | string)[];
  dnskeyRrsigs: readonly CustodyRrsigInput[];
  custodyTxtRecords: readonly (readonly string[])[];
  custodyTxtRrsigs: readonly CustodyRrsigInput[];
  replacementDnskey?: DnskeyRecord | string;
}

export interface VerifyCustodyProofResult {
  ok: boolean;
  branch: "retain" | "replace";
  root: string;
  updateRequired: boolean;
  challenge?: CustodyChallengeMarker;
  verifiedKskKeyTag?: number;
  verifiedTxtSignerKeyTag?: number;
  anchoredDs?: DsRecord[];
  replacementDs?: DsRecord[];
  candidateResource?: HsdResource;
  candidateResourceSha256?: string;
  reasons: string[];
}

export interface CommittedUpdateDiffInput {
  before: HsdResource;
  candidate: HsdResource;
  after: HsdResource;
  siblingBefore: HsdResource;
  siblingAfter: HsdResource;
  expectedNsTargets?: readonly string[];
}

export interface CommittedUpdateDiffResult {
  ok: boolean;
  reasons: string[];
  beforeSha256?: string;
  candidateSha256?: string;
  afterSha256?: string;
  siblingBeforeSha256?: string;
  siblingAfterSha256?: string;
}

function normalizeRootLabel(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeFqdn(raw: string): string {
  const trimmed = raw.trim().toLowerCase().replace(/\.+$/, "");
  return trimmed.length > 0 ? `${trimmed}.` : "";
}

function isStrictNonceHex(raw: string): boolean {
  return typeof raw === "string" && /^[0-9a-f]{48}$/.test(raw);
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isUintInRange(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

function sameDnskey(a: DnskeyRecord, b: DnskeyRecord): boolean {
  return (
    a.flags === b.flags &&
    a.protocol === b.protocol &&
    a.algorithm === b.algorithm &&
    a.publicKeyBase64.replace(/\s+/g, "") === b.publicKeyBase64.replace(/\s+/g, "")
  );
}

function parseDnskeyEntry(entry: DnskeyRecord | string): DnskeyRecord | null {
  if (typeof entry === "string") {
    try {
      return parseDnskeyString(entry);
    } catch {
      return null;
    }
  }
  if (
    !entry ||
    typeof entry !== "object" ||
    !isUintInRange(entry.flags, 65535) ||
    !isUintInRange(entry.protocol, 255) ||
    !isUintInRange(entry.algorithm, 255) ||
    typeof entry.publicKeyBase64 !== "string"
  ) {
    return null;
  }
  const b64 = entry.publicKeyBase64.replace(/\s+/g, "");
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    return null;
  }
  return {
    flags: entry.flags,
    protocol: entry.protocol,
    algorithm: entry.algorithm,
    publicKeyBase64: b64,
  };
}

function isValidP256DnskeyBytes(key: DnskeyRecord): boolean {
  if (key.protocol !== 3 || key.algorithm !== 13) return false;
  const raw = Buffer.from(key.publicKeyBase64.replace(/\s+/g, ""), "base64");
  return raw.length === 64;
}

function isEligibleAlg13Ksk(key: DnskeyRecord): boolean {
  return key.flags === 257 && isValidP256DnskeyBytes(key);
}

function isEligibleAlg13ZoneKey(key: DnskeyRecord): boolean {
  return (key.flags === 256 || key.flags === 257) && isValidP256DnskeyBytes(key);
}

function encodeTxtRdata(strings: readonly string[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const part of strings) {
    const encoded = Buffer.from(part, "utf8");
    if (encoded.length > 255) {
      throw new Error("TXT character-string exceeds 255 bytes");
    }
    const chunk = new Uint8Array(1 + encoded.length);
    chunk[0] = encoded.length;
    chunk.set(encoded, 1);
    chunks.push(chunk);
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function normalizeRrsigInput(raw: CustodyRrsigInput): RrsigVerificationInput | null {
  if (
    !raw ||
    typeof raw !== "object" ||
    !isUintInRange(raw.typeCovered, 65535) ||
    !isUintInRange(raw.algorithm, 255) ||
    !isUintInRange(raw.labels, 255) ||
    !isUintInRange(raw.originalTtl, 0xffffffff) ||
    !isUintInRange(raw.expiration, 0xffffffff) ||
    !isUintInRange(raw.inception, 0xffffffff) ||
    !isUintInRange(raw.keyTag, 65535) ||
    typeof raw.signerName !== "string" ||
    raw.signerName.trim().length === 0
  ) {
    return null;
  }
  let signature: Uint8Array;
  if (raw.signature instanceof Uint8Array) {
    signature = raw.signature;
  } else if (typeof raw.signatureBase64 === "string") {
    const clean = raw.signatureBase64.replace(/\s+/g, "");
    if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) {
      return null;
    }
    signature = Uint8Array.from(Buffer.from(clean, "base64"));
  } else {
    return null;
  }
  if (signature.length === 0) return null;
  return {
    typeCovered: raw.typeCovered,
    algorithm: raw.algorithm,
    labels: raw.labels,
    originalTtl: raw.originalTtl,
    expiration: raw.expiration,
    inception: raw.inception,
    keyTag: raw.keyTag,
    signerName: normalizeFqdn(raw.signerName),
    signature,
  };
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function sha256CanonicalJson(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function containsEvmMarker(value: unknown): boolean {
  if (typeof value === "string") return /_evm/i.test(value);
  if (Array.isArray(value)) return value.some(containsEvmMarker);
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/_evm/i.test(k) || containsEvmMarker(v)) return true;
    }
  }
  return false;
}

interface ValidatedHsdResource {
  ok: boolean;
  reasons: string[];
  nsTargets: string[];
  dsRecords: DsRecord[];
  txtRecords: string[][];
  nonDsRecords: Array<HsdNsRecord | HsdTxtRecord>;
}

function validateHsdResource(
  resource: HsdResource | undefined,
  expectedNsTargets?: readonly string[],
): ValidatedHsdResource {
  const reasons: string[] = [];
  const nsTargets: string[] = [];
  const dsRecords: DsRecord[] = [];
  const txtRecords: string[][] = [];
  const nonDsRecords: Array<HsdNsRecord | HsdTxtRecord> = [];

  if (!resource || typeof resource !== "object" || !Array.isArray(resource.records)) {
    return { ok: false, reasons: ["invalid_hsd_resource"], nsTargets, dsRecords, txtRecords, nonDsRecords };
  }

  for (const rec of resource.records) {
    if (!rec || typeof rec !== "object" || typeof rec.type !== "string") {
      reasons.push("malformed_hsd_record");
      continue;
    }
    if (rec.type === "GLUE4" || rec.type === "GLUE6") {
      reasons.push("unexpected_glue_record");
      continue;
    }
    if (containsEvmMarker(rec)) {
      reasons.push("unexpected_evm_record");
      continue;
    }
    if (rec.type === "NS") {
      const ns = (rec as HsdNsRecord).ns;
      if (typeof ns !== "string" || normalizeFqdn(ns).length === 0) {
        reasons.push("malformed_ns_record");
        continue;
      }
      nsTargets.push(normalizeFqdn(ns));
      nonDsRecords.push({ type: "NS", ns });
    } else if (rec.type === "TXT") {
      const txt = (rec as HsdTxtRecord).txt;
      if (!Array.isArray(txt) || !txt.every((s) => typeof s === "string")) {
        reasons.push("malformed_txt_record");
        continue;
      }
      txtRecords.push([...txt]);
      nonDsRecords.push({ type: "TXT", txt: [...txt] });
    } else if (rec.type === "DS") {
      const ds = rec as HsdDsRecord;
      const digest = typeof ds.digest === "string" ? ds.digest.toLowerCase() : "";
      const validHex = /^[0-9a-f]+$/.test(digest) && digest.length % 2 === 0;
      const validLen =
        (ds.digestType === 2 && digest.length === 64) ||
        (ds.digestType === 4 && digest.length === 96) ||
        (ds.digestType !== 2 && ds.digestType !== 4 && digest.length > 0);
      if (
        !isUintInRange(ds.keyTag, 65535) ||
        !isUintInRange(ds.algorithm, 255) ||
        !isUintInRange(ds.digestType, 255) ||
        !validHex ||
        !validLen
      ) {
        reasons.push("malformed_ds_record");
        continue;
      }
      dsRecords.push({
        keyTag: ds.keyTag,
        algorithm: ds.algorithm,
        digestType: ds.digestType,
        digest,
      });
    } else {
      reasons.push(`unexpected_hsd_record_type:${rec.type}`);
    }
  }

  if (expectedNsTargets !== undefined) {
    const normalizedExpected = expectedNsTargets.map(normalizeFqdn).filter((v) => v.length > 0);
    if (normalizedExpected.length === 0 || normalizedExpected.length !== expectedNsTargets.length) {
      reasons.push("invalid_expected_ns_targets");
    } else {
      const actualSorted = [...nsTargets].sort();
      const expectedSorted = [...normalizedExpected].sort();
      const match =
        actualSorted.length === expectedSorted.length &&
        actualSorted.every((val, idx) => val === expectedSorted[idx]);
      if (!match) {
        reasons.push("unexpected_ns_targets");
      }
    }
  }

  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)],
    nsTargets,
    dsRecords,
    txtRecords,
    nonDsRecords,
  };
}

/**
 * Derive a deterministic non-signing P-256 curve-point custody challenge marker
 * (`0 3 13 <base64>`) by hashing `root:issuedAtSeconds:nonceHex:i` and taking
 * the first compressed `0x02 || X` point on NIST P-256 (uncompressed 64-byte X||Y).
 */
export function deriveCustodyChallengeDnskey(input: CustodyChallengeInput): CustodyChallengeMarker {
  const root = normalizeRootLabel(input.root);
  if (!root) {
    throw new Error("invalid_custody_root");
  }
  if (!isPositiveSafeInt(input.issuedAtSeconds)) {
    throw new Error("invalid_issued_at_seconds");
  }
  if (!isStrictNonceHex(input.nonceHex)) {
    throw new Error("invalid_challenge_nonce");
  }

  for (let i = 0; i < MAX_MARKER_DERIVATION_ATTEMPTS; i++) {
    const seed = `${root}:${input.issuedAtSeconds}:${input.nonceHex}:${i}`;
    const xHex = createHash("sha256").update(seed, "utf8").digest("hex");
    try {
      const uncompressed = ECDH.convertKey(
        `02${xHex}`,
        "prime256v1",
        "hex",
        "hex",
        "uncompressed",
      );
      const bytes =
        typeof uncompressed === "string"
          ? Buffer.from(uncompressed, "hex")
          : Buffer.from(uncompressed);
      if (bytes.length !== 65 || bytes[0] !== 0x04) continue;
      if ((bytes[64]! & 1) !== 0) continue;
      const publicKeyBase64 = bytes.subarray(1, 65).toString("base64");
      const dnskey: DnskeyRecord = {
        flags: 0,
        protocol: 3,
        algorithm: 13,
        publicKeyBase64,
      };
      return {
        root,
        issuedAtSeconds: input.issuedAtSeconds,
        nonceHex: input.nonceHex,
        counter: i,
        dnskey,
        dnskeyString: `0 3 13 ${publicKeyBase64}`,
        keyTag: computeDnskeyTag(dnskey),
        txtOwner: `_custody.${root}.`,
        txtValue: input.nonceHex,
      };
    } catch {
      continue;
    }
  }
  throw new Error("custody_marker_derivation_exhausted");
}

function checkRrsigValidityWindow(
  rrsig: RrsigVerificationInput,
  nowSeconds: number,
  label: "dnskey" | "custody_txt",
): string | null {
  if (rrsig.inception > nowSeconds) return `${label}_rrsig_not_yet_valid`;
  if (rrsig.expiration <= nowSeconds) return `${label}_rrsig_expired`;
  const span = rrsig.expiration - rrsig.inception;
  if (span <= 0 || span > MAX_RRSIG_VALIDITY_SECONDS) {
    return `${label}_rrsig_validity_exceeds_21d`;
  }
  return null;
}

function buildReplacementCandidateResource(
  before: HsdResource,
  replacementDs: readonly DsRecord[],
): HsdResource {
  const dsObjects: HsdDsRecord[] = replacementDs.map((ds) => ({
    type: "DS",
    keyTag: ds.keyTag,
    algorithm: ds.algorithm,
    digestType: ds.digestType,
    digest: ds.digest.toLowerCase(),
  }));

  const out: HsdResourceRecord[] = [];
  let inserted = false;
  for (const rec of before.records) {
    if (rec.type === "DS") {
      if (!inserted) {
        out.push(...dsObjects);
        inserted = true;
      }
      continue;
    }
    if (rec.type === "NS") {
      out.push({ type: "NS", ns: (rec as HsdNsRecord).ns });
    } else if (rec.type === "TXT") {
      out.push({ type: "TXT", txt: [...(rec as HsdTxtRecord).txt] });
    }
  }
  if (!inserted) {
    out.push(...dsObjects);
  }
  return { records: out };
}

/**
 * Verify a non-export DNSSEC signing-custody proof over public inputs only.
 * Branch A ("retain"): requires ALL anchored SHA-256 and SHA-384 DS records to match.
 * Branch B ("replace"): requires an independently supplied replacement KSK/CSK in the
 * signed DNSKEY RRset with a distinct keyTag and DS pair, and emits a deterministic
 * unsigned full HSD UPDATE resource JSON replacing ONLY DS records.
 */
export function verifyNonExportCustodyProof(
  input: VerifyCustodyProofInput,
): VerifyCustodyProofResult {
  const branch = input.mode === "replace" ? "replace" : "retain";
  const fail = (reasons: string[], extra?: Partial<VerifyCustodyProofResult>): VerifyCustodyProofResult => ({
    ok: false,
    branch,
    root: normalizeRootLabel(input.root) ?? String(input.root ?? ""),
    updateRequired: false,
    reasons: [...new Set(reasons)],
    ...extra,
  });

  if (input.mode !== "retain" && input.mode !== "replace") {
    return fail(["invalid_mode"]);
  }

  const root = normalizeRootLabel(input.root);
  if (!root) return fail(["invalid_custody_root"]);
  if (!isPositiveSafeInt(input.issuedAtSeconds)) return fail(["invalid_issued_at_seconds"]);
  if (!isPositiveSafeInt(input.nowSeconds)) return fail(["invalid_now_seconds"]);
  if (!isStrictNonceHex(input.nonceHex)) return fail(["invalid_challenge_nonce"]);

  const age = input.nowSeconds - input.issuedAtSeconds;
  if (age < 0) return fail(["challenge_issued_in_future"]);
  if (age > MAX_CUSTODY_CHALLENGE_WINDOW_SECONDS) return fail(["challenge_expired"]);

  const beforeCheck = validateHsdResource(input.before, input.expectedNsTargets);
  if (!beforeCheck.ok) {
    return fail(beforeCheck.reasons);
  }

  const challenge = deriveCustodyChallengeDnskey({
    root,
    issuedAtSeconds: input.issuedAtSeconds,
    nonceHex: input.nonceHex,
  });

  if (!Array.isArray(input.dnskeys) || input.dnskeys.length === 0) {
    return fail(["empty_dnskey_rrset"], { challenge });
  }
  const parsedDnskeys: DnskeyRecord[] = [];
  for (const rawKey of input.dnskeys) {
    const parsed = parseDnskeyEntry(rawKey);
    if (!parsed) return fail(["malformed_dnskey_record"], { challenge });
    parsedDnskeys.push(parsed);
  }

  const hasMarker = parsedDnskeys.some((k) => sameDnskey(k, challenge.dnskey));
  if (!hasMarker) {
    return fail(["missing_challenge_marker_dnskey"], { challenge });
  }

  const eligibleKsks = parsedDnskeys.filter(isEligibleAlg13Ksk);
  if (eligibleKsks.length === 0) {
    return fail(["no_eligible_ksk"], { challenge });
  }
  const eligibleZoneKeys = parsedDnskeys.filter(isEligibleAlg13ZoneKey);

  if (!Array.isArray(input.dnskeyRrsigs) || input.dnskeyRrsigs.length === 0) {
    return fail(["missing_dnskey_rrsig"], { challenge });
  }

  const zone = `${root}.`;
  const dnskeyRdatas = parsedDnskeys.map(dnskeyRdataBytes);
  const verifiedKsks: DnskeyRecord[] = [];
  const dnskeySigFailures: string[] = [];

  for (const rawSig of input.dnskeyRrsigs) {
    const sig = normalizeRrsigInput(rawSig);
    if (!sig) {
      dnskeySigFailures.push("malformed_dnskey_rrsig");
      continue;
    }
    const windowErr = checkRrsigValidityWindow(sig, input.nowSeconds, "dnskey");
    if (windowErr) {
      dnskeySigFailures.push(windowErr);
      continue;
    }
    const res = verifyRrsetRrsig({
      ownerName: zone,
      rrtype: DNS_TYPE_DNSKEY,
      rrsetCanonicalRdatas: dnskeyRdatas,
      rrsig: sig,
      dnskeys: eligibleKsks,
      expectedSignerZone: zone,
      nowSeconds: input.nowSeconds,
      minMarginSeconds: 0,
    });
    if (res.valid && res.verifiedDnskey) {
      verifiedKsks.push(res.verifiedDnskey);
    } else {
      dnskeySigFailures.push(`dnskey_${res.reason ?? "rrsig_invalid"}`);
    }
  }

  if (verifiedKsks.length === 0) {
    return fail(dnskeySigFailures.length > 0 ? dnskeySigFailures : ["dnskey_rrsig_invalid"], {
      challenge,
    });
  }

  // Validate _custody.<root>. TXT RRset equals [nonceHex]
  if (
    !Array.isArray(input.custodyTxtRecords) ||
    input.custodyTxtRecords.length !== 1 ||
    !Array.isArray(input.custodyTxtRecords[0]) ||
    input.custodyTxtRecords[0].length !== 1 ||
    input.custodyTxtRecords[0][0] !== input.nonceHex
  ) {
    return fail(["custody_txt_nonce_mismatch"], { challenge });
  }

  if (!Array.isArray(input.custodyTxtRrsigs) || input.custodyTxtRrsigs.length === 0) {
    return fail(["missing_custody_txt_rrsig"], { challenge });
  }

  const txtRdata = encodeTxtRdata([input.nonceHex]);
  let verifiedTxtSignerKeyTag: number | undefined;
  const txtSigFailures: string[] = [];

  for (const rawSig of input.custodyTxtRrsigs) {
    const sig = normalizeRrsigInput(rawSig);
    if (!sig) {
      txtSigFailures.push("malformed_custody_txt_rrsig");
      continue;
    }
    const windowErr = checkRrsigValidityWindow(sig, input.nowSeconds, "custody_txt");
    if (windowErr) {
      txtSigFailures.push(windowErr);
      continue;
    }
    const res = verifyRrsetRrsig({
      ownerName: challenge.txtOwner,
      rrtype: DNS_TYPE_TXT,
      rrsetCanonicalRdatas: [txtRdata],
      rrsig: sig,
      dnskeys: eligibleZoneKeys,
      expectedSignerZone: zone,
      nowSeconds: input.nowSeconds,
      minMarginSeconds: 0,
    });
    if (res.valid && res.verifiedKeyTag !== undefined) {
      verifiedTxtSignerKeyTag = res.verifiedKeyTag;
      break;
    } else {
      txtSigFailures.push(`custody_txt_${res.reason ?? "rrsig_invalid"}`);
    }
  }

  if (verifiedTxtSignerKeyTag === undefined) {
    return fail(txtSigFailures.length > 0 ? txtSigFailures : ["custody_txt_rrsig_invalid"], {
      challenge,
    });
  }

  if (branch === "retain") {
    const anchoredDs = beforeCheck.dsRecords;
    if (anchoredDs.length === 0) {
      return fail(["missing_anchored_ds"], { challenge });
    }
    if (anchoredDs.some((ds) => ds.digestType !== 2 && ds.digestType !== 4)) {
      return fail(["unsupported_anchored_ds_digest_type"], { challenge });
    }
    const hasSha256 = anchoredDs.some((ds) => ds.digestType === 2);
    const hasSha384 = anchoredDs.some((ds) => ds.digestType === 4);
    if (!hasSha256 || !hasSha384) {
      return fail(["incomplete_anchored_ds_digest_types"], { challenge });
    }

    const verifiedKskDsPairs = verifiedKsks.map((ksk) => ({
      keyTag: computeDnskeyTag(ksk),
      ds2: computeDsFromDnskey(zone, ksk, 2),
      ds4: computeDsFromDnskey(zone, ksk, 4),
    }));

    // Require ALL anchored SHA-256 and SHA-384 DS records to match verified KSKs,
    // and at least one verified KSK to have both its SHA-256 and SHA-384 anchored.
    const allAnchoredMatchVerifiedKsk = anchoredDs.every((ds) =>
      verifiedKskDsPairs.some((pair) => sameDs(ds, pair.ds2) || sameDs(ds, pair.ds4)),
    );
    const completePair = verifiedKskDsPairs.find(
      (pair) =>
        anchoredDs.some((ds) => sameDs(ds, pair.ds2)) &&
        anchoredDs.some((ds) => sameDs(ds, pair.ds4)),
    );

    if (!allAnchoredMatchVerifiedKsk || !completePair) {
      return fail(["anchored_ds_mismatch"], { challenge });
    }

    return {
      ok: true,
      branch: "retain",
      root,
      updateRequired: false,
      challenge,
      verifiedKskKeyTag: completePair.keyTag,
      verifiedTxtSignerKeyTag,
      anchoredDs,
      reasons: [],
    };
  }

  // Branch B: replace
  if (!input.replacementDnskey) {
    return fail(["missing_replacement_dnskey"], { challenge });
  }
  const replacementKey = parseDnskeyEntry(input.replacementDnskey);
  if (!replacementKey || !isEligibleAlg13Ksk(replacementKey)) {
    return fail(["invalid_replacement_dnskey"], { challenge });
  }
  const replacementVerified = verifiedKsks.some((k) => sameDnskey(k, replacementKey));
  if (!replacementVerified) {
    return fail(["replacement_dnskey_not_verified_ksk"], { challenge });
  }

  const replacementKeyTag = computeDnskeyTag(replacementKey);
  const replacementDs: DsRecord[] = [
    computeDsFromDnskey(zone, replacementKey, 2),
    computeDsFromDnskey(zone, replacementKey, 4),
  ];

  if (beforeCheck.dsRecords.some((ds) => ds.keyTag === replacementKeyTag)) {
    return fail(["replacement_keytag_not_distinct"], { challenge });
  }
  if (
    beforeCheck.dsRecords.some((ds) => replacementDs.some((rep) => sameDs(ds, rep)))
  ) {
    return fail(["replacement_ds_not_distinct"], { challenge });
  }

  const candidateResource = buildReplacementCandidateResource(input.before, replacementDs);
  const candidateResourceSha256 = sha256CanonicalJson(candidateResource);

  return {
    ok: true,
    branch: "replace",
    root,
    updateRequired: true,
    challenge,
    verifiedKskKeyTag: replacementKeyTag,
    verifiedTxtSignerKeyTag,
    anchoredDs: beforeCheck.dsRecords,
    replacementDs,
    candidateResource,
    candidateResourceSha256,
    reasons: [],
  };
}

/**
 * Verify post-commit Handshake resource diff after an UPDATE transaction:
 * confirms after === candidate, non-DS records (NS, TXT, and ordering) are
 * unchanged from before, and the sibling resource is completely unchanged.
 */
export function verifyCommittedUpdateDiff(
  input: CommittedUpdateDiffInput,
): CommittedUpdateDiffResult {
  const reasons: string[] = [];

  const beforeCheck = validateHsdResource(input.before, input.expectedNsTargets);
  if (!beforeCheck.ok) {
    reasons.push(...beforeCheck.reasons.map((r) => `before_${r}`));
  }
  const candidateCheck = validateHsdResource(input.candidate, input.expectedNsTargets);
  if (!candidateCheck.ok) {
    reasons.push(...candidateCheck.reasons.map((r) => `candidate_${r}`));
  }
  const afterCheck = validateHsdResource(input.after, input.expectedNsTargets);
  if (!afterCheck.ok) {
    reasons.push(...afterCheck.reasons.map((r) => `after_${r}`));
  }

  if (
    !input.siblingBefore ||
    typeof input.siblingBefore !== "object" ||
    !Array.isArray(input.siblingBefore.records)
  ) {
    reasons.push("invalid_sibling_before");
  }
  if (
    !input.siblingAfter ||
    typeof input.siblingAfter !== "object" ||
    !Array.isArray(input.siblingAfter.records)
  ) {
    reasons.push("invalid_sibling_after");
  }

  if (reasons.length > 0) {
    return { ok: false, reasons: [...new Set(reasons)] };
  }

  const beforeSha256 = sha256CanonicalJson(input.before);
  const candidateSha256 = sha256CanonicalJson(input.candidate);
  const afterSha256 = sha256CanonicalJson(input.after);
  const siblingBeforeSha256 = sha256CanonicalJson(input.siblingBefore);
  const siblingAfterSha256 = sha256CanonicalJson(input.siblingAfter);

  if (afterSha256 !== candidateSha256) {
    reasons.push("after_candidate_mismatch");
  }

  const beforeNs = beforeCheck.nonDsRecords.filter((r) => r.type === "NS");
  const afterNs = afterCheck.nonDsRecords.filter((r) => r.type === "NS");
  if (canonicalJson(beforeNs) !== canonicalJson(afterNs)) {
    reasons.push("ns_records_drifted");
  }

  const beforeTxt = beforeCheck.nonDsRecords.filter((r) => r.type === "TXT");
  const afterTxt = afterCheck.nonDsRecords.filter((r) => r.type === "TXT");
  if (canonicalJson(beforeTxt) !== canonicalJson(afterTxt)) {
    reasons.push("txt_records_drifted");
  }

  if (
    canonicalJson(beforeNs) === canonicalJson(afterNs) &&
    canonicalJson(beforeTxt) === canonicalJson(afterTxt) &&
    canonicalJson(beforeCheck.nonDsRecords) !== canonicalJson(afterCheck.nonDsRecords)
  ) {
    reasons.push("non_ds_order_drifted");
  }

  if (siblingBeforeSha256 !== siblingAfterSha256) {
    reasons.push("sibling_resource_drifted");
  }

  return {
    ok: reasons.length === 0,
    reasons: [...new Set(reasons)],
    beforeSha256,
    candidateSha256,
    afterSha256,
    siblingBeforeSha256,
    siblingAfterSha256,
  };
}
