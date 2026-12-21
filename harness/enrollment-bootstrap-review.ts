import { insist } from "../packages/community/common.ts";
import type { HostedPolicy } from "../packages/community/hosted-enrollment.ts";

/** Used when a request names no revision. The shared registrar was at 9 when this was written. */
export const defaultRegistrarRevision = "9";

const names = ["registrarRevision"] as const;
export type ReviewedValues = Partial<Record<(typeof names)[number], string>>;

/** The optional request fields that are present. The caller's exact() admits only these. */
export const reviewedNames = (request: Record<string, unknown>) =>
  names.filter((name) => Object.hasOwn(request, name));

const positive = (value: unknown, limit: bigint): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) && BigInt(value) <= limit;

/**
 * A policy that departs from revision 9 must be confirmed by the same value
 * beside it in the request. The result is saved in plan.json, so the review
 * digest covers it. The chain grant is still compared separately.
 */
export function reviewedValues(request: Record<string, unknown>, policy: HostedPolicy): ReviewedValues {
  const reviewed: ReviewedValues = {};
  if (Object.hasOwn(request, "registrarRevision")) {
    const revision = request.registrarRevision;
    insist(positive(revision, 2n ** 64n - 1n), "bootstrap_registrar_revision_invalid");
    insist(policy.registrarRevision === revision, "bootstrap_registrar_revision_unreviewed");
    reviewed.registrarRevision = revision;
  } else insist(policy.registrarRevision === defaultRegistrarRevision, "bootstrap_policy_invalid");
  return reviewed;
}
