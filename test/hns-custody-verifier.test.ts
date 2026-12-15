// Offline tests for non-export HNS DNSSEC custody challenge derivation,
// Branch A (retain) and Branch B (replace) proof verification, post-UPDATE
// diff verification, and the read-only custody CLI.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  buildRrsigSignedData,
  computeDnskeyTag,
  computeDsFromDnskey,
  dnskeyRdataBytes,
  type DnskeyRecord,
} from "../packages/community-names/hns-ds-lifecycle.ts";
import {
  deriveCustodyChallengeDnskey,
  MAX_RRSIG_VALIDITY_SECONDS,
  verifyCommittedUpdateDiff,
  verifyNonExportCustodyProof,
  type CustodyRrsigInput,
  type HsdDsRecord,
  type HsdResource,
  type VerifyCustodyProofInput,
} from "../packages/community-names/hns-custody-verifier.ts";

interface EphemeralDnssecKey {
  dnskey: DnskeyRecord;
  keyTag: number;
  signer: KeyObject;
}

function generateP256Dnskey(flags: 256 | 257): EphemeralDnssecKey {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string };
  const raw = Buffer.concat([Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  const dnskey: DnskeyRecord = {
    flags,
    protocol: 3,
    algorithm: 13,
    publicKeyBase64: raw.toString("base64"),
  };
  return {
    dnskey,
    keyTag: computeDnskeyTag(dnskey),
    signer: pair.privateKey,
  };
}

function generateDistinctKsk(priorTag: number): EphemeralDnssecKey {
  for (let i = 0; i < 64; i++) {
    const candidate = generateP256Dnskey(257);
    if (candidate.keyTag !== priorTag) return candidate;
  }
  throw new Error("failed to generate distinct KSK keyTag");
}

function encodeTxtWire(strings: readonly string[]): Uint8Array {
  const parts = strings.map((s) => {
    const buf = Buffer.from(s, "utf8");
    return Uint8Array.from([buf.length, ...buf]);
  });
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function signRrset(params: {
  ownerName: string;
  rrtype: number;
  labels: number;
  rrsetRdatas: readonly Uint8Array[];
  signerZone: string;
  key: EphemeralDnssecKey;
  inception: number;
  expiration: number;
  originalTtl?: number;
}): CustodyRrsigInput {
  const meta = {
    typeCovered: params.rrtype,
    algorithm: 13,
    labels: params.labels,
    originalTtl: params.originalTtl ?? 300,
    expiration: params.expiration,
    inception: params.inception,
    keyTag: params.key.keyTag,
    signerName: params.signerZone,
  };
  const signedData = buildRrsigSignedData({
    ownerName: params.ownerName,
    rrtype: params.rrtype,
    rrsetCanonicalRdatas: params.rrsetRdatas,
    rrsig: meta,
  });
  const sig = cryptoSign("sha256", signedData, {
    key: params.key.signer,
    dsaEncoding: "ieee-p1363",
  });
  return {
    ...meta,
    signatureBase64: sig.toString("base64"),
  };
}

function buildAnchoredResource(params: {
  root: string;
  nsTargets: readonly string[];
  ksk: DnskeyRecord;
  txtRecords?: readonly string[][];
}): HsdResource {
  const zone = `${params.root}.`;
  const ds2 = computeDsFromDnskey(zone, params.ksk, 2);
  const ds4 = computeDsFromDnskey(zone, params.ksk, 4);
  const txtRecords = params.txtRecords ?? [["v=custody-fixture"]];
  return {
    records: [
      { type: "NS", ns: params.nsTargets[0]! },
      ...txtRecords.slice(0, 1).map((txt) => ({ type: "TXT" as const, txt })),
      {
        type: "DS",
        keyTag: ds2.keyTag,
        algorithm: ds2.algorithm,
        digestType: ds2.digestType,
        digest: ds2.digest,
      },
      {
        type: "DS",
        keyTag: ds4.keyTag,
        algorithm: ds4.algorithm,
        digestType: ds4.digestType,
        digest: ds4.digest,
      },
      ...params.nsTargets.slice(1).map((ns) => ({ type: "NS" as const, ns })),
      ...txtRecords.slice(1).map((txt) => ({ type: "TXT" as const, txt })),
    ],
  };
}

function buildValidFixture(options: {
  mode: "retain" | "replace";
  splitZsk?: boolean;
  root?: string;
  issuedAtSeconds?: number;
  nowSeconds?: number;
  nonceHex?: string;
  rrsigValiditySeconds?: number;
}) {
  const root = options.root ?? "custodytest";
  const zone = `${root}.`;
  const issuedAtSeconds = options.issuedAtSeconds ?? 1_760_000_000;
  const nowSeconds = options.nowSeconds ?? issuedAtSeconds + 45;
  const nonceHex = options.nonceHex ?? randomBytes(24).toString("hex");
  const validity = options.rrsigValiditySeconds ?? 14 * 24 * 60 * 60;
  const inception = nowSeconds - 3600;
  const expiration = inception + validity;
  const expectedNsTargets = ["ns1.authority.example.", "ns2.authority.example."];

  const anchoredKsk = generateP256Dnskey(257);
  const activeKsk = options.mode === "replace" ? generateDistinctKsk(anchoredKsk.keyTag) : anchoredKsk;
  const zsk = options.splitZsk ? generateP256Dnskey(256) : undefined;
  const txtSigner = zsk ?? activeKsk;

  const marker = deriveCustodyChallengeDnskey({ root, issuedAtSeconds, nonceHex });
  const dnskeys: DnskeyRecord[] = zsk
    ? [marker.dnskey, activeKsk.dnskey, zsk.dnskey]
    : [marker.dnskey, activeKsk.dnskey];

  const dnskeyRrsig = signRrset({
    ownerName: zone,
    rrtype: 48,
    labels: 1,
    rrsetRdatas: dnskeys.map(dnskeyRdataBytes),
    signerZone: zone,
    key: activeKsk,
    inception,
    expiration,
  });

  const custodyTxtRrsig = signRrset({
    ownerName: marker.txtOwner,
    rrtype: 16,
    labels: 2,
    rrsetRdatas: [encodeTxtWire([nonceHex])],
    signerZone: zone,
    key: txtSigner,
    inception,
    expiration,
  });

  const before = buildAnchoredResource({
    root,
    nsTargets: expectedNsTargets,
    ksk: anchoredKsk.dnskey,
    txtRecords: [["v=before-first"], ["v=before-second"]],
  });

  const input: VerifyCustodyProofInput = {
    mode: options.mode,
    root,
    issuedAtSeconds,
    nowSeconds,
    nonceHex,
    expectedNsTargets,
    before,
    dnskeys,
    dnskeyRrsigs: [dnskeyRrsig],
    custodyTxtRecords: [[nonceHex]],
    custodyTxtRrsigs: [custodyTxtRrsig],
    ...(options.mode === "replace" ? { replacementDnskey: activeKsk.dnskey } : {}),
  };

  return { input, anchoredKsk, activeKsk, zsk, marker, inception, expiration };
}

test("deriveCustodyChallengeDnskey is deterministic and produces a valid P-256 curve point", () => {
  const nonceHex = randomBytes(24).toString("hex");
  const a = deriveCustodyChallengeDnskey({
    root: "CustodyTest.",
    issuedAtSeconds: 1_760_000_123,
    nonceHex,
  });
  const b = deriveCustodyChallengeDnskey({
    root: "custodytest",
    issuedAtSeconds: 1_760_000_123,
    nonceHex,
  });
  assert.deepEqual(a, b);
  assert.equal(a.root, "custodytest");
  assert.equal(a.dnskey.flags, 0);
  assert.equal(a.dnskey.protocol, 3);
  assert.equal(a.dnskey.algorithm, 13);
  assert.equal(a.dnskeyString, `0 3 13 ${a.dnskey.publicKeyBase64}`);
  assert.equal(a.txtOwner, "_custody.custodytest.");

  const raw = Buffer.from(a.dnskey.publicKeyBase64, "base64");
  assert.equal(raw.length, 64);
  const pubKeyObj = createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(0, 32).toString("base64url"),
      y: raw.subarray(32, 64).toString("base64url"),
    },
    format: "jwk",
  });
  assert.equal(pubKeyObj.asymmetricKeyType, "ec");

  assert.throws(() =>
    deriveCustodyChallengeDnskey({ root: "bad..root", issuedAtSeconds: 1000, nonceHex }),
  );
  assert.throws(() =>
    deriveCustodyChallengeDnskey({ root: "custodytest", issuedAtSeconds: 0, nonceHex }),
  );
  assert.throws(() =>
    deriveCustodyChallengeDnskey({ root: "custodytest", issuedAtSeconds: 1000, nonceHex: "abcd" }),
  );
});

test("Branch A (retain) passes for both CSK and split KSK+ZSK zones", () => {
  const csk = buildValidFixture({ mode: "retain", splitZsk: false });
  const cskResult = verifyNonExportCustodyProof(csk.input);
  assert.equal(cskResult.ok, true);
  assert.equal(cskResult.branch, "retain");
  assert.equal(cskResult.updateRequired, false);
  assert.equal(cskResult.verifiedKskKeyTag, csk.activeKsk.keyTag);
  assert.equal(cskResult.verifiedTxtSignerKeyTag, csk.activeKsk.keyTag);
  assert.equal(cskResult.candidateResource, undefined);

  const split = buildValidFixture({ mode: "retain", splitZsk: true });
  const splitResult = verifyNonExportCustodyProof(split.input);
  assert.equal(splitResult.ok, true);
  assert.equal(splitResult.branch, "retain");
  assert.equal(splitResult.updateRequired, false);
  assert.equal(splitResult.verifiedKskKeyTag, split.activeKsk.keyTag);
  assert.equal(splitResult.verifiedTxtSignerKeyTag, split.zsk!.keyTag);
});

test("Branch B (replace) emits deterministic HSD UPDATE resource preserving NS, TXT, and ordering", () => {
  const fx = buildValidFixture({ mode: "replace", splitZsk: true });
  const res1 = verifyNonExportCustodyProof(fx.input);
  const res2 = verifyNonExportCustodyProof(fx.input);

  assert.equal(res1.ok, true);
  assert.equal(res1.branch, "replace");
  assert.equal(res1.updateRequired, true);
  assert.equal(res1.verifiedKskKeyTag, fx.activeKsk.keyTag);
  assert.equal(res1.verifiedTxtSignerKeyTag, fx.zsk!.keyTag);
  assert.ok(res1.candidateResource);
  assert.equal(res1.candidateResourceSha256, res2.candidateResourceSha256);
  assert.deepEqual(res1.candidateResource, res2.candidateResource);

  // Non-DS records and their relative ordering around the DS slot must be preserved.
  const types = res1.candidateResource.records.map((r) => r.type);
  assert.deepEqual(types, ["NS", "TXT", "DS", "DS", "NS", "TXT"]);
  assert.deepEqual(res1.candidateResource.records[0], fx.input.before.records[0]);
  assert.deepEqual(res1.candidateResource.records[1], fx.input.before.records[1]);
  assert.deepEqual(res1.candidateResource.records[4], fx.input.before.records[4]);
  assert.deepEqual(res1.candidateResource.records[5], fx.input.before.records[5]);

  const dsRecords = res1.candidateResource.records.filter(
    (r): r is HsdDsRecord => r.type === "DS",
  );
  assert.equal(dsRecords.length, 2);
  assert.equal(dsRecords[0]!.keyTag, fx.activeKsk.keyTag);
  assert.equal(dsRecords[0]!.digestType, 2);
  assert.equal(dsRecords[1]!.keyTag, fx.activeKsk.keyTag);
  assert.equal(dsRecords[1]!.digestType, 4);

  // Post-commit diff passes when after === candidate and sibling is unchanged.
  const sibling: HsdResource = {
    records: [
      { type: "NS", ns: "ns1.sibling.example." },
      { type: "TXT", txt: ["v=sibling-stable"] },
    ],
  };
  const diffOk = verifyCommittedUpdateDiff({
    before: fx.input.before,
    candidate: res1.candidateResource,
    after: structuredClone(res1.candidateResource),
    siblingBefore: sibling,
    siblingAfter: structuredClone(sibling),
    expectedNsTargets: fx.input.expectedNsTargets,
  });
  assert.equal(diffOk.ok, true);
  assert.deepEqual(diffOk.reasons, []);
});

test("negative controls: stale, future, and wrong nonce", () => {
  const stale = buildValidFixture({ mode: "retain", issuedAtSeconds: 1_760_000_000, nowSeconds: 1_760_000_301 });
  const staleRes = verifyNonExportCustodyProof(stale.input);
  assert.equal(staleRes.ok, false);
  assert.ok(staleRes.reasons.includes("challenge_expired"));

  const future = buildValidFixture({ mode: "retain", issuedAtSeconds: 1_760_000_100, nowSeconds: 1_760_000_099 });
  const futureRes = verifyNonExportCustodyProof(future.input);
  assert.equal(futureRes.ok, false);
  assert.ok(futureRes.reasons.includes("challenge_issued_in_future"));

  const badNonce = buildValidFixture({ mode: "retain" });
  const badNonceRes = verifyNonExportCustodyProof({ ...badNonce.input, nonceHex: "not-48-hex" });
  assert.equal(badNonceRes.ok, false);
  assert.ok(badNonceRes.reasons.includes("invalid_challenge_nonce"));

  const wrongTxt = buildValidFixture({ mode: "retain" });
  const wrongTxtRes = verifyNonExportCustodyProof({
    ...wrongTxt.input,
    custodyTxtRecords: [[randomBytes(24).toString("hex")]],
  });
  assert.equal(wrongTxtRes.ok, false);
  assert.ok(wrongTxtRes.reasons.includes("custody_txt_nonce_mismatch"));
});

test("negative controls: missing marker, wrong KSK, and partial single-DS match", () => {
  const missingMarker = buildValidFixture({ mode: "retain" });
  const dnskeysWithoutMarker = missingMarker.input.dnskeys.slice(1);
  const missingMarkerRes = verifyNonExportCustodyProof({
    ...missingMarker.input,
    dnskeys: dnskeysWithoutMarker,
  });
  assert.equal(missingMarkerRes.ok, false);
  assert.ok(missingMarkerRes.reasons.includes("missing_challenge_marker_dnskey"));

  // DNSKEY signed by ZSK (flags=256) instead of KSK (flags=257) must fail.
  const zskSigned = buildValidFixture({ mode: "retain", splitZsk: true });
  const badDnskeySig = signRrset({
    ownerName: "custodytest.",
    rrtype: 48,
    labels: 1,
    rrsetRdatas: (zskSigned.input.dnskeys as DnskeyRecord[]).map(dnskeyRdataBytes),
    signerZone: "custodytest.",
    key: zskSigned.zsk!,
    inception: zskSigned.inception,
    expiration: zskSigned.expiration,
  });
  const zskSignedRes = verifyNonExportCustodyProof({
    ...zskSigned.input,
    dnskeyRrsigs: [badDnskeySig],
  });
  assert.equal(zskSignedRes.ok, false);

  // Wrong KSK (valid signature, but not matching anchored DS in retain mode).
  const wrongKsk = buildValidFixture({ mode: "replace" });
  const wrongKskRetain = verifyNonExportCustodyProof({
    ...wrongKsk.input,
    mode: "retain",
  });
  assert.equal(wrongKskRetain.ok, false);
  assert.ok(wrongKskRetain.reasons.includes("anchored_ds_mismatch"));

  // Partial single-DS match: SHA-256 matches, SHA-384 belongs to another key.
  const partial = buildValidFixture({ mode: "retain" });
  const otherKsk = generateDistinctKsk(partial.activeKsk.keyTag);
  const otherDs4 = computeDsFromDnskey("custodytest.", otherKsk.dnskey, 4);
  const partialBefore: HsdResource = {
    records: partial.input.before.records.map((r) =>
      r.type === "DS" && (r as HsdDsRecord).digestType === 4
        ? {
            type: "DS",
            keyTag: otherDs4.keyTag,
            algorithm: otherDs4.algorithm,
            digestType: otherDs4.digestType,
            digest: otherDs4.digest,
          }
        : r,
    ),
  };
  const partialRes = verifyNonExportCustodyProof({
    ...partial.input,
    before: partialBefore,
  });
  assert.equal(partialRes.ok, false);
  assert.ok(partialRes.reasons.includes("anchored_ds_mismatch"));

  // Only SHA-256 DS present (missing SHA-384) must also fail.
  const onlySha256Before: HsdResource = {
    records: partial.input.before.records.filter(
      (r) => !(r.type === "DS" && (r as HsdDsRecord).digestType === 4),
    ),
  };
  const onlySha256Res = verifyNonExportCustodyProof({
    ...partial.input,
    before: onlySha256Before,
  });
  assert.equal(onlySha256Res.ok, false);
  assert.ok(onlySha256Res.reasons.includes("incomplete_anchored_ds_digest_types"));
});

test("negative controls: expired, >21d, and tampered RRSIGs", () => {
  const expired = buildValidFixture({ mode: "retain", rrsigValiditySeconds: 3600 });
  const expiredRes = verifyNonExportCustodyProof(expired.input);
  assert.equal(expiredRes.ok, false);
  assert.ok(expiredRes.reasons.includes("dnskey_rrsig_expired"));

  const over21d = buildValidFixture({
    mode: "retain",
    rrsigValiditySeconds: MAX_RRSIG_VALIDITY_SECONDS + 1,
  });
  const over21dRes = verifyNonExportCustodyProof(over21d.input);
  assert.equal(over21dRes.ok, false);
  assert.ok(over21dRes.reasons.includes("dnskey_rrsig_validity_exceeds_21d"));

  // Tampered DNSKEY RRSIG
  const tamperedDnskey = buildValidFixture({ mode: "retain" });
  const rawSig = Buffer.from(tamperedDnskey.input.dnskeyRrsigs[0]!.signatureBase64!, "base64");
  rawSig[0] = rawSig[0]! ^ 0x01;
  const tamperedDnskeyRes = verifyNonExportCustodyProof({
    ...tamperedDnskey.input,
    dnskeyRrsigs: [
      { ...tamperedDnskey.input.dnskeyRrsigs[0]!, signatureBase64: rawSig.toString("base64") },
    ],
  });
  assert.equal(tamperedDnskeyRes.ok, false);

  // Tampered _custody TXT RRSIG
  const tamperedTxt = buildValidFixture({ mode: "retain", splitZsk: true });
  const txtSig = Buffer.from(tamperedTxt.input.custodyTxtRrsigs[0]!.signatureBase64!, "base64");
  txtSig[txtSig.length - 1] = txtSig[txtSig.length - 1]! ^ 0x80;
  const tamperedTxtRes = verifyNonExportCustodyProof({
    ...tamperedTxt.input,
    custodyTxtRrsigs: [
      { ...tamperedTxt.input.custodyTxtRrsigs[0]!, signatureBase64: txtSig.toString("base64") },
    ],
  });
  assert.equal(tamperedTxtRes.ok, false);
});

test("negative controls: unchanged replacement keyTag, unexpected glue/_evm, NS/TXT/sibling drift", () => {
  // Branch B with unchanged replacement keyTag (same KSK as anchored before).
  const sameKey = buildValidFixture({ mode: "retain" });
  const unchangedTagRes = verifyNonExportCustodyProof({
    ...sameKey.input,
    mode: "replace",
    replacementDnskey: sameKey.activeKsk.dnskey,
  });
  assert.equal(unchangedTagRes.ok, false);
  assert.ok(unchangedTagRes.reasons.includes("replacement_keytag_not_distinct"));

  // Unexpected GLUE4 and GLUE6 in before resource.
  const glue4 = buildValidFixture({ mode: "retain" });
  const glue4Res = verifyNonExportCustodyProof({
    ...glue4.input,
    before: {
      records: [
        ...glue4.input.before.records,
        { type: "GLUE4", ns: "ns1.custodytest.", address: "198.51.100.10" },
      ],
    },
  });
  assert.equal(glue4Res.ok, false);
  assert.ok(glue4Res.reasons.includes("unexpected_glue_record"));

  const glue6Res = verifyNonExportCustodyProof({
    ...glue4.input,
    before: {
      records: [
        ...glue4.input.before.records,
        { type: "GLUE6", ns: "ns1.custodytest.", address: "2001:db8::10" },
      ],
    },
  });
  assert.equal(glue6Res.ok, false);
  assert.ok(glue6Res.reasons.includes("unexpected_glue_record"));

  // Unexpected _evm in before resource.
  const evmRes = verifyNonExportCustodyProof({
    ...glue4.input,
    before: {
      records: [
        ...glue4.input.before.records,
        { type: "TXT", txt: ["_evm=0x0000000000000000000000000000000000000001"] },
      ],
    },
  });
  assert.equal(evmRes.ok, false);
  assert.ok(evmRes.reasons.includes("unexpected_evm_record"));

  // Diff negative controls: NS drift, TXT drift, sibling drift.
  const rep = buildValidFixture({ mode: "replace" });
  const repResult = verifyNonExportCustodyProof(rep.input);
  assert.equal(repResult.ok, true);
  assert.ok(repResult.candidateResource);
  const sibling: HsdResource = {
    records: [{ type: "NS", ns: "ns1.sibling.example." }],
  };

  const nsDriftedAfter: HsdResource = {
    records: repResult.candidateResource.records.map((r, idx) =>
      idx === 0 ? { type: "NS", ns: "ns9.drifted.example." } : r,
    ),
  };
  const nsDrift = verifyCommittedUpdateDiff({
    before: rep.input.before,
    candidate: repResult.candidateResource,
    after: nsDriftedAfter,
    siblingBefore: sibling,
    siblingAfter: structuredClone(sibling),
  });
  assert.equal(nsDrift.ok, false);
  assert.ok(nsDrift.reasons.includes("after_candidate_mismatch"));
  assert.ok(nsDrift.reasons.includes("ns_records_drifted"));

  const txtDriftedAfter: HsdResource = {
    records: repResult.candidateResource.records.map((r) =>
      r.type === "TXT" ? { type: "TXT", txt: ["v=drifted"] } : r,
    ),
  };
  const txtDrift = verifyCommittedUpdateDiff({
    before: rep.input.before,
    candidate: repResult.candidateResource,
    after: txtDriftedAfter,
    siblingBefore: sibling,
    siblingAfter: structuredClone(sibling),
  });
  assert.equal(txtDrift.ok, false);
  assert.ok(txtDrift.reasons.includes("txt_records_drifted"));

  const siblingDrifted: HsdResource = {
    records: [{ type: "NS", ns: "ns2.sibling-changed.example." }],
  };
  const sibDrift = verifyCommittedUpdateDiff({
    before: rep.input.before,
    candidate: repResult.candidateResource,
    after: structuredClone(repResult.candidateResource),
    siblingBefore: sibling,
    siblingAfter: siblingDrifted,
  });
  assert.equal(sibDrift.ok, false);
  assert.ok(sibDrift.reasons.includes("sibling_resource_drifted"));
});

test("read-only CLI smoke across marker, verify-retain, verify-replace, verify-after, and error exit codes", () => {
  const cliPath = resolve("harness/hns-custody-check-cli.ts");
  const dir = mkdtempSync(join(tmpdir(), "hns-custody-cli-"));
  try {
    const nonceHex = randomBytes(24).toString("hex");
    const markerStdout = execFileSync(
      process.execPath,
      [cliPath, "--mode", "marker", "--root", "custodytest", "--issued-at", "1760000000", "--nonce", nonceHex],
      { encoding: "utf8" },
    );
    const markerJson = JSON.parse(markerStdout) as { ok: boolean; marker: { dnskeyString: string } };
    assert.equal(markerJson.ok, true);
    assert.ok(markerJson.marker.dnskeyString.startsWith("0 3 13 "));

    const retainFx = buildValidFixture({ mode: "retain", splitZsk: true });
    const retainFile = join(dir, "retain.json");
    writeFileSync(retainFile, JSON.stringify(retainFx.input));
    const retainStdout = execFileSync(
      process.execPath,
      [cliPath, "--mode", "verify-retain", "--input", retainFile],
      { encoding: "utf8" },
    );
    const retainJson = JSON.parse(retainStdout) as { ok: boolean; updateRequired: boolean };
    assert.equal(retainJson.ok, true);
    assert.equal(retainJson.updateRequired, false);

    const replaceFx = buildValidFixture({ mode: "replace", splitZsk: false });
    const replaceFile = join(dir, "replace.json");
    writeFileSync(replaceFile, JSON.stringify(replaceFx.input));
    const replaceStdout = execFileSync(
      process.execPath,
      [cliPath, "--mode", "verify-replace", "--input", replaceFile],
      { encoding: "utf8" },
    );
    const replaceJson = JSON.parse(replaceStdout) as {
      ok: boolean;
      updateRequired: boolean;
      candidateResource: HsdResource;
    };
    assert.equal(replaceJson.ok, true);
    assert.equal(replaceJson.updateRequired, true);
    assert.ok(replaceJson.candidateResource);

    const sibling: HsdResource = { records: [{ type: "NS", ns: "ns1.sibling.example." }] };
    const afterFile = join(dir, "after.json");
    writeFileSync(
      afterFile,
      JSON.stringify({
        before: replaceFx.input.before,
        candidate: replaceJson.candidateResource,
        after: replaceJson.candidateResource,
        siblingBefore: sibling,
        siblingAfter: sibling,
      }),
    );
    const afterStdout = execFileSync(
      process.execPath,
      [cliPath, "--mode", "verify-after", "--input", afterFile],
      { encoding: "utf8" },
    );
    const afterJson = JSON.parse(afterStdout) as { ok: boolean };
    assert.equal(afterJson.ok, true);

    // Failed verification exits with code 1.
    const badAfterFile = join(dir, "after-bad.json");
    writeFileSync(
      badAfterFile,
      JSON.stringify({
        before: replaceFx.input.before,
        candidate: replaceJson.candidateResource,
        after: replaceJson.candidateResource,
        siblingBefore: sibling,
        siblingAfter: { records: [{ type: "NS", ns: "ns2.sibling-drifted.example." }] },
      }),
    );
    let failStatus: number | undefined;
    try {
      execFileSync(process.execPath, [cliPath, "--mode", "verify-after", "--input", badAfterFile], {
        encoding: "utf8",
      });
    } catch (error) {
      failStatus = (error as { status?: number }).status;
    }
    assert.equal(failStatus, 1);

    // Invalid mode exits with code 2.
    let usageStatus: number | undefined;
    try {
      execFileSync(process.execPath, [cliPath, "--mode", "unknown"], { encoding: "utf8" });
    } catch (error) {
      usageStatus = (error as { status?: number }).status;
    }
    assert.equal(usageStatus, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
