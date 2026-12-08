import test from "node:test";
import assert from "node:assert/strict";
import { hashJson } from "../packages/community/common.ts";
import {
  parseDanceCaptureV2,
  parseStoredDanceCapture,
  hashPrivateDanceCaptureV2,
  parseCaptureRequestV2,
} from "../packages/dance/capture-v2.ts";
import { validateCapture } from "../packages/dance/validation.ts";
import { danceCaptureV2Fixture, word } from "./fixtures/dance-capture-v2.ts";

test("private V2 uses the independent domain-separated snapshot and never constructs publication bytes", () => {
  const f = danceCaptureV2Fixture();
  assert.equal(
    hashPrivateDanceCaptureV2(f.privateSnapshot),
    f.privateCapture.captureHash,
  );
  assert.equal(
    hashPrivateDanceCaptureV2(f.privateCapture),
    f.privateCapture.captureHash,
  );
  const parsed = parseDanceCaptureV2(f.privateCapture, false);
  assert.deepEqual(parsed, f.privateCapture);
  assert.equal(parsed.canonical, null);
  assert.ok(Object.isFrozen(parsed.publication));
  f.privateCapture.consent = f.receipt(f.privateCapture);
  assert.equal(hashPrivateDanceCaptureV2(f.privateCapture), parsed.captureHash);
  assert.deepEqual(parseDanceCaptureV2(f.privateCapture), f.privateCapture);
});

test("reservation without media consent is explicit", () => {
  const f = danceCaptureV2Fixture();
  assert.throws(
    () => parseDanceCaptureV2(f.privateCapture),
    /dance_consent_required/,
  );
  assert.equal(parseDanceCaptureV2(f.privateCapture, false).consent, null);
});

for (const kind of [
  "publication-bound",
  "private ABI",
  "legacy authority",
  "extra field",
  "extra learner",
  "extra expected",
  "wrong version",
  "UUID ID",
  "zero ID",
  "trailing ID",
  "bad hash",
] as const)
  test(`closed private schema rejects ${kind}`, () => {
    const f = danceCaptureV2Fixture(),
      c = f.privateCapture;
    const value: unknown =
      kind === "publication-bound"
        ? { ...c, publication: { kind: "publication-bound", publicationCommandId: word(31) } }
        : kind === "private ABI"
          ? { ...c, canonical: { encoding: "pirate.dance-capture-abi/2" } }
          : kind === "legacy authority"
            ? { ...c, source: f.legacy.source }
            : kind === "extra field"
              ? { ...c, ignored: true }
              : kind === "extra learner"
                ? {
                    ...c,
                    learner: {
                      ...c.learner,
                      authorizationId: word(31),
                    },
                  }
                : kind === "extra expected"
                  ? { ...c, expected: { ...c.expected, ownerEpoch: 7 } }
                  : kind === "wrong version"
                    ? { ...c, version: "pirate.dance/3" }
                    : kind === "UUID ID"
                      ? {
                          ...c,
                          captureId: "11111111-1111-4111-8111-111111111111",
                        }
                      : kind === "zero ID"
                        ? { ...c, captureId: word(0) }
                        : kind === "trailing ID"
                          ? { ...c, captureId: c.captureId + "\n" }
                          : { ...c, captureHash: word(999) };
    assert.throws(() => parseDanceCaptureV2(value, false));
  });

for (const kind of [
  "before reservation",
  "at expiry",
  "wrong account",
  "wrong capture",
  "wrong hash",
  "wrong terms",
  "extra receipt",
] as const)
  test(`separate media consent rejects ${kind}`, () => {
    const f = danceCaptureV2Fixture();
    const receipt = f.receipt(f.privateCapture);
    if (kind === "before reservation")
      receipt.acceptedAtMs = f.privateCapture.reservedAtMs - 1;
    if (kind === "at expiry") receipt.acceptedAtMs = f.privateCapture.expiresAtMs;
    if (kind === "wrong account") receipt.accountId = "foreign_private_account";
    if (kind === "wrong capture") receipt.captureId = word(999);
    if (kind === "wrong hash") receipt.captureHash = word(999);
    if (kind === "wrong terms") receipt.termsHash = word(999);
    f.privateCapture.consent = receipt;
    assert.throws(() =>
      parseDanceCaptureV2(
        kind === "extra receipt"
          ? {
              ...f.privateCapture,
              consent: { ...receipt, ignored: true },
            }
          : f.privateCapture,
      ),
    );
  });

test("consent accepts inclusive reservation and last valid millisecond, without changing capture identity", () => {
  const f = danceCaptureV2Fixture();
  for (const acceptedAtMs of [
    f.privateCapture.reservedAtMs,
    f.privateCapture.expiresAtMs - 1,
  ]) {
    const receipt = { ...f.receipt(f.privateCapture), acceptedAtMs };
    const parsed = parseDanceCaptureV2({ ...f.privateCapture, consent: receipt });
    assert.equal(parsed.captureHash, f.privateCapture.captureHash);
  }
});

test("all resource fields belong to the private snapshot, and non-private modes are refused", () => {
  const f = danceCaptureV2Fixture();
  const changed = {
    ...f.privateCapture,
    expected: { ...f.privateCapture.expected, mediaEpoch: 1 },
  };
  assert.throws(() => parseDanceCaptureV2(changed, false));
  const { captureHash: _hash, consent: _receipt, ...snapshot } = changed;
  const rehashed = {
    ...changed,
    captureHash: hashJson({
      schema: "pirate.dance-private-capture/2",
      capture: snapshot,
    }),
  };
  assert.equal(parseDanceCaptureV2(rehashed, false).canonical, null);
  assert.throws(() =>
    parseDanceCaptureV2(
      { ...f.privateCapture, publication: { kind: "publication-bound" } },
      false,
    ),
  );
});

test("V1 dispatch delegates unchanged legacy validation without inventing V2 authority", () => {
  const f = danceCaptureV2Fixture();
  validateCapture(f.legacy, false);
  assert.deepEqual(parseStoredDanceCapture(f.legacy, false), f.legacy);
  assert.throws(
    () => parseStoredDanceCapture(f.legacy),
    /dance_consent_required/,
  );
  assert.deepEqual(
    parseStoredDanceCapture(f.privateCapture, false),
    f.privateCapture,
  );
  assert.throws(() =>
    parseStoredDanceCapture(
      { ...f.privateCapture, version: "pirate.dance/unknown" },
      false,
    ),
  );
});

test("new requests are closed DTOs, preserve the durable Dance command, and refuse non-private publication modes", () => {
  const f = danceCaptureV2Fixture();
  const request = {
    version: "pirate.dance-capture-request/2",
    commandId: "dance_command_01",
    target: {
      communityId: f.privateCapture.communityId,
      songKey: f.privateCapture.songKey,
      songRevision: f.privateCapture.songRevision,
      audioSha256: f.privateCapture.audioSha256,
      reference: {
        id: f.privateCapture.reference!.id,
        revision: f.privateCapture.reference!.revision,
      },
      offerId: f.privateCapture.offer!.offerId,
    },
    publication: { kind: "private" },
    consent: {
      accepted: true,
      version: "dance-consent-fixture/2",
      termsHash: f.privateCapture.termsHash,
      publicityPolicyHash: f.publicityPolicyHash,
    },
  };
  assert.deepEqual(parseCaptureRequestV2(request), request);
  for (const value of [
    { ...request, ignored: true },
    { ...request, captureId: f.privateCapture.captureId },
    {
      ...request,
      publication: { kind: "private", publicationCommandId: word(999) },
    },
    {
      ...request,
      publication: {
        kind: "publication-bound",
        publicationCommandId: word(31),
      },
    },
    { ...request, target: { ...request.target, authorizationId: word(999) } },
  ])
    assert.throws(() => parseCaptureRequestV2(value));
});
