// Disabled incremental guard for the shared arm-intent boundary.
// No production provider, CLI or retry path supplies these fixture-only inputs.
import type { Hex } from "viem";
import { bytes32, canonical, CommunityError, exact, hashJson, insist, object } from "../packages/community/common.ts";
import { planDocument, policyHash } from "../packages/community/hosted-enrollment.ts";
import { checkFirstPreparation, type LedgerPorts, type Selected } from "./enrollment-origin-ledger.ts";
import { unanswered, unopened } from "./launch-registration-window.ts";

/** Minimum remaining authorization lifetime just before the single 900-second opening. */
export const FIRST_OPENING_MIN_REMAINING_SECONDS = 86_400;
/** Stock registrar opening duration in `harness/enrollment-origin-alchemy.ts`. */
export const FIRST_OPENING_WINDOW_SECONDS = 900;

export interface FirstOpeningCapture {
  site: string;
  approved: Hex;
}

export interface FirstOpeningUseRequest {
  review: Hex;
  enrollmentId: Hex;
  hostInstallationId: string;
  approved: Hex;
}

export interface FirstOpeningReceipt extends FirstOpeningUseRequest {
  schema: "pirate.first-opening-use/1";
  attemptId: string;
  firstUse: true;
}

/** Fixture-only evidence sources for the disabled arm-intent boundary guard. */
export interface FirstOpeningGuard {
  capture?: FirstOpeningCapture;
  readApproval?: () => Promise<unknown>;
  claimFirstUse?: (request: FirstOpeningUseRequest) => Promise<unknown>;
}

export interface FirstOpeningBinding {
  target: { prefix: string; accountId: string; databaseId: string; workerId: string; packageDigest: Hex };
  hostInstallationId: string;
  hostPolicyHash: Hex;
  issuerHash: Hex;
  registrar: Hex;
  registrarRevision: string;
  policyHash: Hex;
  noticeSha256: Hex;
  commitment: Hex;
  enrollmentId: Hex;
}

export interface FirstOpeningPreview {
  binding: FirstOpeningBinding;
  before: { versionId: string; armed: boolean; interrupted?: "broken" | "emptied" };
  pending: { nonce: number; requestHash: Hex } | null;
  nonce: number;
  originalHash: Hex | null;
}

export type FirstOpeningPorts = LedgerPorts & { target: FirstOpeningBinding["target"] };
export type FirstOpeningSelected = Selected & { binding: FirstOpeningBinding };

const APPROVAL_KEYS = ["name", "preparation", "hostPolicy", "hostTrust", "credential", "signed"] as const;
const SIGNED_KEYS = ["primary", "policyHash", "noticeSha256", "registrar", "registrarRevision", "commitment", "challenge"] as const;
const RECEIPT_KEYS = ["schema", "review", "enrollmentId", "hostInstallationId", "approved", "attemptId", "firstUse"] as const;

// Any refusal at the arm-intent boundary must terminate the opening without
// entering the unanswered retry loop in `launch-registration-window.ts`.
const RETRYABLE_CODES = new Set<string>([
  ...unanswered,
  ...unopened,
  "registration_inclusion_unconfirmed",
  "registration_export_observation_changed",
  "install_receipt_unavailable",
  "managed_registration_not_safe",
  "managed_canonical_unavailable",
]);

const consumedGuards = new WeakSet<object>();

function terminalError(error: unknown, fallback: string): CommunityError {
  if (
    error instanceof CommunityError &&
    /^[a-z0-9_]{1,96}$/.test(error.code) &&
    !RETRYABLE_CODES.has(error.code)
  ) {
    return error;
  }
  return new CommunityError(fallback);
}

/** Digest one settled pre-plan `first-approval` projection without keeping the signature. */
export function captureFirstOpening(site: string, answer: Record<string, unknown>): FirstOpeningCapture {
  insist(typeof site === "string" && site.length > 0, "first_opening_capture_invalid");
  const record = object(answer);
  exact(record, APPROVAL_KEYS);
  return { site, approved: hashJson(record) };
}

function parseCapture(value: unknown): FirstOpeningCapture {
  if (value === undefined || value === null) throw new CommunityError("first_opening_capture_missing");
  try {
    const record = object(value);
    exact(record, ["site", "approved"]);
    insist(typeof record.site === "string" && record.site.length > 0, "first_opening_capture_invalid");
    return { site: record.site, approved: bytes32(record.approved) };
  } catch {
    throw new CommunityError("first_opening_capture_invalid");
  }
}

function verifyFirstUseReceipt(value: unknown, expected: FirstOpeningUseRequest): void {
  try {
    const receipt = object(value);
    exact(receipt, RECEIPT_KEYS);
    insist(
      receipt.schema === "pirate.first-opening-use/1" &&
      receipt.firstUse === true &&
      typeof receipt.attemptId === "string" &&
      receipt.attemptId.length > 0 &&
      receipt.attemptId.length <= 128 &&
      !/[\x00-\x1f]/.test(receipt.attemptId) &&
      receipt.review === expected.review &&
      receipt.enrollmentId === expected.enrollmentId &&
      receipt.hostInstallationId === expected.hostInstallationId &&
      receipt.approved === expected.approved,
      "first_use_unconfirmed",
    );
  } catch {
    throw new CommunityError("first_use_unconfirmed");
  }
}

/** Shared arm-intent boundary guard. Runs after preflight and worker inspection,
 * immediately before `arm-intent.json` would be created. First use stays disabled
 * and always stops before durable intent or apply. */
export async function enforceFirstOpeningGuard(
  guard: FirstOpeningGuard,
  io: FirstOpeningPorts,
  selected: FirstOpeningSelected,
  preview: FirstOpeningPreview,
  review: Hex,
): Promise<never> {
  insist(guard !== null && typeof guard === "object", "first_opening_capture_missing");
  insist(!consumedGuards.has(guard), "first_opening_already_checked");
  consumedGuards.add(guard);

  const capture = parseCapture(guard.capture);
  if (typeof guard.readApproval !== "function") throw new CommunityError("first_opening_reader_missing");
  if (typeof guard.claimFirstUse !== "function") throw new CommunityError("first_use_proof_missing");

  const { binding, plan } = selected;
  insist(
    hashJson(preview) === review &&
    canonical(preview.binding) === canonical(binding) &&
    preview.before.armed === false &&
    preview.before.interrupted === undefined &&
    preview.pending === null &&
    preview.originalHash === null &&
    hashJson(io.target) === hashJson(binding.target) &&
    binding.hostInstallationId === capture.site &&
    binding.enrollmentId === selected.enrollmentId &&
    typeof selected.primary === "boolean",
    "first_selection_changed",
  );

  // Consume durable first-use proof before any external read so failures or
  // interruptions before `arm-intent.json` cannot reopen the same capture.
  const useRequest: FirstOpeningUseRequest = {
    review,
    enrollmentId: selected.enrollmentId,
    hostInstallationId: binding.hostInstallationId,
    approved: capture.approved,
  };
  let receipt: unknown;
  try {
    receipt = await guard.claimFirstUse(useRequest);
  } catch (error) {
    throw terminalError(error, "first_use_unconfirmed");
  }
  verifyFirstUseReceipt(receipt, useRequest);

  let rawFresh: unknown;
  try {
    rawFresh = await guard.readApproval();
  } catch (error) {
    throw terminalError(error, "first_approval_unavailable");
  }
  let fresh: Record<string, unknown>;
  try {
    fresh = structuredClone(object(rawFresh));
  } catch {
    throw new CommunityError("first_approval_unavailable");
  }
  if (fresh.waiting === true || fresh.connectionLost === true) {
    throw new CommunityError("first_approval_unavailable");
  }
  try {
    exact(fresh, APPROVAL_KEYS);
  } catch {
    throw new CommunityError("first_approval_changed");
  }
  insist(hashJson(fresh) === capture.approved, "first_approval_changed");

  let signed: Record<string, unknown>;
  try {
    signed = object(fresh.signed);
    exact(signed, SIGNED_KEYS);
  } catch {
    throw new CommunityError("first_selection_changed");
  }
  const { profile, config, uri, registrar, registrarRevision } = planDocument(plan);
  insist(
    binding.hostPolicyHash === hashJson(fresh.hostPolicy) &&
    binding.issuerHash === hashJson(fresh.hostTrust) &&
    hashJson(fresh.preparation) === hashJson({ profile, config, uri }) &&
    fresh.name === config.app.label &&
    signed.registrar === registrar &&
    signed.registrarRevision === registrarRevision &&
    signed.primary === selected.primary &&
    signed.commitment === plan.commitment &&
    binding.commitment === plan.commitment &&
    signed.policyHash === binding.policyHash &&
    signed.policyHash === policyHash(io.policy) &&
    signed.noticeSha256 === binding.noticeSha256 &&
    signed.noticeSha256 === io.policy.noticeSha256,
    "first_selection_changed",
  );

  try {
    await checkFirstPreparation(io, selected, signed.challenge);
  } catch (error) {
    throw terminalError(error, "first_opening_check_failed");
  }

  // Keep first use disabled: stop before `arm-intent.json` or any apply.
  throw new CommunityError("first_opening_disabled");
}
