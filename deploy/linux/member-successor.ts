/** Disabled. No handler imports this module. This contract only records the
 * paired selection. It cannot issue an admission, sign, pack or publish. */
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseMemberInstall } from "../../apps/community-wizard/server/web2-ens-mirror-admission.ts";
import { exact, insist, object } from "../../packages/community/common.ts";
import { privateDirectory, rawDigest, syncDirectory, writePrivateFileOnce } from "./backend-state.ts";
import { readPrivateBytes } from "./installed-records.ts";
import type { PhoneAddress } from "./phone-address.ts";
import { canonicalProfile, profileDigest } from "./profile-canonical.ts";

// Trusted host projections only, re-read under the installation lease.
// The current, published member admission and policy have already been
// verified under installed trust. Both trust digests cover { keyId, spki }.
// The release is the verified bootstrap plus checkHostEnsRelease(request, "member")
// and checkRelease() results. No field here comes from browser JSON.
export interface MemberSuccessorFacts {
  installed: {
    installationId: string;
    canonicalOrigin: string;
    communityId: string;
    ens: string;
    member: Record<string, unknown>;
    policyGeneration: number;
    policyDigest: string;
    admissionSha256: string;
    publicationPin: string;
    trustDigest: string;
    ingress: { kind: string; origin: string; ipv4: string; phone: PhoneAddress };
    savedOrigins: string[];
  };
  issuerTrustDigest: string;
  installedPhonePublicKey: string;
  release: {
    bootstrapDigest: string;
    sourceHead: string;
    version: string;
    inventorySha256: string;
    packerSha256: string;
  };
}

// A fresh, host-assigned public review ID for this separate pairing.
// Authentication and expiry belong to the paired host, never to this ID.
interface ReplacementPairing { purpose: string; reviewId: string }

const changed = "ens_member_successor_changed";
const slot = "member-replacement-reservation.json";
const isDigest = (value: unknown) => typeof value === "string" && rawDigest(value);

export function memberSuccessorReview(facts: MemberSuccessorFacts, pairing: ReplacementPairing) {
  const { installed, release, issuerTrustDigest, installedPhonePublicKey } = facts;
  const { policyGeneration, policyDigest, admissionSha256, publicationPin, trustDigest, ingress } = installed;
  const { bootstrapDigest, sourceHead, version, inventorySha256, packerSha256 } = release;
  const { reviewId } = pairing;
  insist(pairing.purpose === "replace-member" &&
    [reviewId, policyDigest, admissionSha256, publicationPin, trustDigest, bootstrapDigest].every(isDigest) &&
    Number.isSafeInteger(policyGeneration) && policyGeneration > 0 && issuerTrustDigest === trustDigest, changed, 409);

  const previous = parseMemberInstall(installed.member);
  insist(previous.installationId === installed.installationId && previous.ens === installed.ens &&
    previous.canonicalOrigin === installed.canonicalOrigin && previous.expectedCommunityId === installed.communityId &&
    ingress.kind === "hns-primary" && ingress.origin === previous.canonicalOrigin &&
    ingress.ipv4 === previous.phone.ipv4 && installedPhonePublicKey === previous.phone.publicKey &&
    isDeepStrictEqual(ingress.phone, previous.phone) &&
    isDeepStrictEqual(installed.savedOrigins, previous.phone.origins) &&
    previous.phone.origins[0] === "https://" + previous.ens && previous.sourceCommit !== sourceHead, changed, 409);

  // The protocol generation stays at 2 even after several policy upgrades.
  const member = parseMemberInstall({ ...previous, sourceCommit: sourceHead, version, inventorySha256, packerSha256 });
  const review = { schema: "pirate.member-replacement-review/1" as const, reviewId,
    policyGeneration, policyDigest, admissionSha256, publicationPin, trustDigest, bootstrapDigest, member };
  return { review, digest: profileDigest(review) };
}

function reservation(facts: MemberSuccessorFacts, pairing: ReplacementPairing, expected: unknown) {
  const { review, digest } = memberSuccessorReview(facts, pairing);
  insist(digest === expected, changed, 409);
  const bytes = Buffer.from(canonicalProfile({ schema: "pirate.member-replacement-reservation/1", review, digest }) + "\n");
  insist(bytes.length <= 65_536, changed, 409);
  return { bytes, digest };
}

async function confirm(directory: string, record: ReturnType<typeof reservation>) {
  const saved = await readPrivateBytes(join(directory, slot), 65_536);
  insist(saved.equals(record.bytes), changed, 409);
  // Also finish the durability barrier after a crash just after linking.
  await syncDirectory(directory);
  return record.digest;
}

/** Call only on an authenticated Finish for this pairing. The fixed private
 * directory belongs to the installation, never a release, pairing or attempt.
 * Even an identical second Finish encounters EEXIST. Never retry issuance. */
export async function reserveMemberSuccessor(directory: string, facts: MemberSuccessorFacts,
  pairing: ReplacementPairing, value: unknown) {
  const choice = object(value);
  exact(choice, ["action", "digest"]);
  insist(choice.action === "approve-replacement", changed, 409);
  const record = reservation(facts, pairing, choice.digest);
  await privateDirectory(directory);
  await writePrivateFileOnce(join(directory, slot), record.bytes);
  return confirm(directory, record);
}

/** Lost reply or restart. Require the original review ID and digest. Missing
 * or conflicting state stays blocked. This never creates or releases a slot. */
export async function checkMemberReservation(directory: string, facts: MemberSuccessorFacts,
  pairing: ReplacementPairing, digest: string) {
  const record = reservation(facts, pairing, digest);
  await privateDirectory(directory);
  return confirm(directory, record);
}
