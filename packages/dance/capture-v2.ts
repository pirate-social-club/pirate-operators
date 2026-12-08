/** Pure private capture DTO validation for pirate.dance/2. No ID allocation,
 * authentication, storage or publication. */
import type { Address, Hex } from "viem";
import {
  exact,
  hashJson,
  insist,
  integer,
  object,
  text,
} from "../community/common.ts";
import { rewardId } from "../rewards/validation.ts";
import {
  DANCE_PRIVATE_MEDIA_POLICY,
  DANCE_VERSION,
  type DanceCapture,
  type DanceConsentAcceptance,
  type DanceConsentReceipt,
} from "./contracts.ts";
import type { DanceProductionTarget } from "./production.ts";
import { validateCapture } from "./validation.ts";

type CaptureFieldsV2 = Readonly<
  Omit<
    DanceCapture,
    | "version"
    | "captureId"
    | "learner"
    | "source"
    | "expected"
    | "captureHash"
    | "consent"
  > & {
    version: "pirate.dance/2";
    captureId: Hex;
    learner: Readonly<{ accountId: string; wallet: Hex }>;
    captureHash: Hex;
    consent: DanceConsentReceipt | null;
  }
>;
export type PrivateCaptureV2 = CaptureFieldsV2 &
  Readonly<{
    publication: { readonly kind: "private" };
    canonical: null;
    expected: Readonly<{
      configurationRevision: number;
      rulesEpoch: number;
      mediaEpoch: number;
    }>;
  }>;
export type DanceCaptureV2 = PrivateCaptureV2;
export type StoredDanceCapture = DanceCapture | DanceCaptureV2;
export type CaptureRequestV2 = Readonly<{
  version: "pirate.dance-capture-request/2";
  commandId: string;
  target: DanceProductionTarget;
  publication: { readonly kind: "private" };
  consent: DanceConsentAcceptance;
}>;
export type PrivateCaptureSnapshotV2 = Omit<
  PrivateCaptureV2,
  "captureHash" | "consent"
>;

const snapshotKeys = [
  "version",
  "captureId",
  "communityId",
  "learner",
  "songKey",
  "songRevision",
  "songDurationSamples",
  "manifestSha256",
  "audioSha256",
  "mediaPolicyVersion",
  "mediaPolicyHash",
  "reference",
  "startSample",
  "durationSamples",
  "policy",
  "rulesHash",
  "termsHash",
  "rubricHash",
  "rubricText",
  "offer",
  "reservedAtMs",
  "expiresAtMs",
  "expected",
  "publication",
  "canonical",
];
const captureKeys = [...snapshotKeys, "captureHash", "consent"];
const uint = (v: unknown, min = 0) => integer(v, min, Number.MAX_SAFE_INTEGER);
const strictAddress = (v: unknown): Address => {
  insist(
    typeof v === "string" &&
      /^0x[0-9a-f]{40}(?![\s\S])/.test(v) &&
      BigInt(v) !== 0n,
    "dance_v2_address_invalid",
  );
  return v as Address;
};
const strictDigest = (v: unknown): Hex => {
  insist(
    typeof v === "string" &&
      /^0x[0-9a-f]{64}(?![\s\S])/.test(v) &&
      BigInt(v) !== 0n,
    "dance_v2_digest_invalid",
  );
  return v as Hex;
};
const id = (v: unknown) => {
  insist(
    typeof v === "string" && /^[a-zA-Z0-9_:-]{1,128}(?![\s\S])/.test(v),
    "dance_invalid_id",
  );
  return v;
};
const label = (v: unknown) => {
  const s = text(v, 128);
  insist(
    s.length > 0 && !/[\u0000-\u001f\u007f]/.test(s),
    "dance_v2_label_invalid",
  );
  return s;
};
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}

function fields(c: Record<string, unknown>) {
  insist(
    c.version === "pirate.dance/2" &&
      c.policy === "moderator-review-policy-v2" &&
      c.mediaPolicyVersion === DANCE_PRIVATE_MEDIA_POLICY.version,
    "dance_policy_mismatch",
  );
  [
    c.captureId,
    c.communityId,
    c.songKey,
    c.manifestSha256,
    c.audioSha256,
    c.mediaPolicyHash,
    c.rulesHash,
    c.termsHash,
    c.rubricHash,
  ].forEach((v) => strictDigest(v));
  const learner = object(c.learner);
  exact(learner, ["accountId", "wallet"]);
  id(learner.accountId);
  strictAddress(learner.wallet);
  uint(c.songRevision, 1);
  const samples = uint(c.songDurationSamples, 1);
  const start = uint(c.startSample),
    duration = integer(c.durationSamples, 288000, 1440000);
  insist(
    Number.isSafeInteger(start + duration) && start + duration <= samples,
    "dance_interval_invalid",
  );
  insist(text(c.rubricText, 65536).length > 0, "dance_rubric_invalid");
  const reserved = uint(c.reservedAtMs, 1),
    expiry = uint(c.expiresAtMs, 1);
  insist(reserved < expiry, "dance_capture_expired", 410);
  if (c.reference !== null) {
    const r = object(c.reference);
    exact(r, ["id", "revision", "epoch", "segmentId", "segmentLayoutSha256"]);
    id(r.id);
    id(r.segmentId);
    strictDigest(r.segmentLayoutSha256);
    uint(r.revision, 1);
    uint(r.epoch, 1);
  }
  if (c.offer !== null) {
    const o = object(c.offer);
    exact(o, [
      "offerId",
      "offerIdCommitment",
      "inputHash",
      "sourceHash",
      "opensAtMs",
      "cutoffAtMs",
    ]);
    rewardId(id(o.offerId));
    [o.offerIdCommitment, o.inputHash, o.sourceHash].forEach((v) =>
      strictDigest(v),
    );
    insist(
      uint(o.opensAtMs, 1) < uint(o.cutoffAtMs, 1),
      "dance_offer_binding_mismatch",
    );
  }
}

function privateFields(c: Record<string, unknown>) {
  const p = object(c.publication);
  exact(p, ["kind"]);
  insist(
    p.kind === "private" && c.canonical === null,
    "dance_v2_private_publication_forbidden",
  );
  const e = object(c.expected);
  exact(e, ["configurationRevision", "rulesEpoch", "mediaEpoch"]);
  uint(e.configurationRevision, 1);
  uint(e.rulesEpoch);
  uint(e.mediaEpoch);
}

/** Integrity only, never reward eligibility. Hash the exact private reservation
 * snapshot, excluding its self-hash and later, separately accepted media receipt.
 * Accept either that snapshot or a full private DTO; reject every other field. */
export function hashPrivateDanceCaptureV2(
  value: PrivateCaptureSnapshotV2 | PrivateCaptureV2,
): Hex {
  const c = object(value);
  exact(
    c,
    Object.hasOwn(c, "captureHash") || Object.hasOwn(c, "consent")
      ? captureKeys
      : snapshotKeys,
  );
  fields(c);
  privateFields(c);
  const snapshot = Object.fromEntries(snapshotKeys.map((key) => [key, c[key]]));
  return hashJson({
    schema: "pirate.dance-private-capture/2",
    capture: snapshot,
  });
}

function mediaConsent(c: CaptureFieldsV2, requireConsent: boolean) {
  if (requireConsent) insist(c.consent !== null, "dance_consent_required", 403);
  if (c.consent === null) return;
  const r = object(c.consent);
  exact(r, [
    "accepted",
    "version",
    "termsHash",
    "publicityPolicyHash",
    "receiptId",
    "accountId",
    "captureId",
    "captureHash",
    "acceptedAtMs",
  ]);
  label(r.version);
  id(r.receiptId);
  id(r.accountId);
  strictDigest(r.publicityPolicyHash);
  insist(
    r.accepted === true &&
      r.accountId === c.learner.accountId &&
      strictDigest(r.captureId) === c.captureId &&
      strictDigest(r.captureHash) === c.captureHash &&
      strictDigest(r.termsHash) === c.termsHash &&
      uint(r.acceptedAtMs, 1) >= c.reservedAtMs &&
      uint(r.acceptedAtMs, 1) < c.expiresAtMs,
    "dance_consent_binding_mismatch",
  );
}

export function parseDanceCaptureV2(
  value: unknown,
  requireConsent = true,
): DanceCaptureV2 {
  const c = object(value);
  exact(c, captureKeys);
  fields(c);
  strictDigest(c.captureHash);
  privateFields(c);
  insist(
    hashPrivateDanceCaptureV2(c as unknown as PrivateCaptureV2) ===
      c.captureHash,
    "dance_v2_private_hash_mismatch",
  );
  mediaConsent(c as unknown as PrivateCaptureV2, requireConsent);
  return frozen(structuredClone(c)) as unknown as DanceCaptureV2;
}

export function parseStoredDanceCapture(
  value: unknown,
  requireConsent = true,
): StoredDanceCapture {
  if (
    value &&
    typeof value === "object" &&
    "version" in value &&
    value.version === DANCE_VERSION
  ) {
    const legacy = value as DanceCapture;
    validateCapture(legacy, requireConsent);
    return legacy;
  }
  return parseDanceCaptureV2(value, requireConsent);
}

/** Request syntax only. Capture allocation and the later trusted media-consent
 * receipt remain separate caller-owned operations. */
export function parseCaptureRequestV2(value: unknown): CaptureRequestV2 {
  const r = object(value);
  exact(r, ["version", "commandId", "target", "publication", "consent"]);
  insist(
    r.version === "pirate.dance-capture-request/2",
    "dance_v2_request_invalid",
  );
  id(r.commandId);
  const t = object(r.target);
  exact(t, [
    "communityId",
    "songKey",
    "songRevision",
    "audioSha256",
    "reference",
    "offerId",
  ]);
  [t.communityId, t.songKey, t.audioSha256].forEach((v) => strictDigest(v));
  uint(t.songRevision, 1);
  if (t.reference !== null) {
    const ref = object(t.reference);
    exact(ref, ["id", "revision"]);
    id(ref.id);
    uint(ref.revision, 1);
  }
  if (t.offerId !== null) id(t.offerId);
  const p = object(r.publication);
  exact(p, ["kind"]);
  insist(p.kind === "private", "dance_v2_publication_invalid");
  const c = object(r.consent);
  exact(c, ["accepted", "version", "termsHash", "publicityPolicyHash"]);
  insist(c.accepted === true, "dance_consent_required", 403);
  label(c.version);
  strictDigest(c.termsHash);
  strictDigest(c.publicityPolicyHash);
  return frozen(structuredClone(r)) as unknown as CaptureRequestV2;
}
