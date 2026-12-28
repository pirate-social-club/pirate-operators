// Offline comparison only. No provider, environment lookup, writer or authority
// to open. Secret bindings are opaque reference identities in this projection.
import { isDeepStrictEqual } from "node:util";
import type { Hex } from "viem";
import { canonical, hashJson, hashText, insist } from "../packages/community/common.ts";
import { assertDeployment, enrollmentDocument, parseEnrollment, parsePolicyDocument, policyHash, type Enrollment } from "../packages/community/hosted-enrollment.ts";
import { hostedCommunityConfiguration } from "../services/hosted-community-runtime.ts";
import { checkPrimaryRoutes, primaryConfiguration, primaryRuntime } from "../services/hosted-primary-runtime.ts";

export type Binding = Readonly<{ name: string; type: "plain_text" | "reference" | "d1" | "vpc_service"; value: string }>;
type Snapshot = readonly Binding[];
type Review = Readonly<{
  before: Snapshot;
  installation: unknown;
  preparation: Hex;
  registrarReference: string;
  until: number;
}>;
type Observations = Record<"before" | "planned" | "stored" | "settings" | "serving" | "retained", Snapshot>;

const refused = "primary_opening_mismatch";
function bindings(rows: Snapshot) {
  const map = new Map(rows.map(row => [row.name, row]));
  insist(map.size === rows.length, refused);
  return map;
}

// The caller must supply an independent pin of the complete reviewed input,
// including the exact installation and original closed binding set. Replaying
// this comparison checks equality only. It cannot authorize another window.
export function comparePrimaryArm(pin: Hex, review: Review, seen: Observations, prepared: Enrollment, now: number) {
  insist(hashJson(review) === pin && Number.isSafeInteger(now) && Number.isSafeInteger(review.until) &&
    review.until >= 1_000_000_000 && review.until <= 9_999_999_999 &&
    review.until > now && review.until <= now + 900 && review.registrarReference.length > 0, refused);
  const e = parseEnrollment(enrollmentDocument(prepared));
  insist(e.inviteId === null && e.allowanceId === null && e.expiresAt > now &&
    e.id === hashText("hosted-enrollment:" + e.plan.commitment) &&
    hashJson(enrollmentDocument(e)) === review.preparation, refused);

  const original = bindings(review.before);
  insist(isDeepStrictEqual(original, bindings(seen.before)), refused);
  const read = (name: string, type: Binding["type"]) => {
    const row = original.get(name);
    insist(row?.type === type && typeof row.value === "string" && row.value.length > 0, refused);
    return row.value;
  };
  const raw = read("HOSTED_COMMUNITY_CONFIGURATION_JSON", "plain_text");
  const config = hostedCommunityConfiguration(JSON.parse(raw));
  const policy = parsePolicyDocument(config.policy);
  assertDeployment(policy, e.plan);
  insist(policy.maxBroadcastAttempts === 1 && e.policyHash === policyHash(policy) &&
    e.noticeSha256 === policy.noticeSha256 && config.primary, refused);
  insist(raw === canonical(config) && read("HOSTED_COMMUNITY_CONFIGURATION_SHA256", "plain_text") === hashText(raw) &&
    read("HOSTED_COMMUNITY_PROFILE", "plain_text") === "hosted-enrollment", refused);
  read("DB", "d1");
  read("HOSTED_PRIMARY_KEYS", "reference");
  const base = config.primary;
  insist(original.size === 5 + base.routes.length, refused);
  for (const route of base.routes) insist(read(route.binding, "vpc_service") === route.serviceId, refused);
  const effective = primaryConfiguration({ ...base,
    installations: [...(base.installations ?? []), review.installation] });
  checkPrimaryRoutes(effective);
  const entry = effective.installations!.at(-1)!;
  const text = canonical(entry);
  insist(text === canonical(review.installation) && entry.previousSequence === 0 &&
    entry.origin === e.plan.config.app.origin && entry.communityId === e.plan.profile.communityId &&
    entry.installationId === e.plan.profile.installationId && entry.enrollmentId === e.id &&
    !base.routes.find(route => route.origin === entry.origin)?.practice, refused);

  const retained: Binding[] = [...review.before,
    { name: "HOSTED_PRIMARY_INSTALLATION", type: "plain_text", value: text }];
  const expected = bindings([...retained,
    { name: "HOSTED_REGISTRAR_PRIVATE_KEY", type: "reference", value: review.registrarReference },
    { name: "HOSTED_REGISTRAR_UNTIL", type: "plain_text", value: String(review.until) }]);
  for (const rows of [seen.planned, seen.stored, seen.settings, seen.serving])
    insist(isDeepStrictEqual(bindings(rows), expected), refused);
  insist(isDeepStrictEqual(bindings(seen.retained), bindings(retained)), refused);

  // Exercise exactly the Worker lookup without changing the package or wiring
  // this projection to a real Worker. No secrets or transport are supplied.
  return Object.freeze({ ...primaryRuntime(effective, {}).primary,
    reviewedOpening: Object.freeze({ preparation: review.preparation, until: review.until }) });
}
