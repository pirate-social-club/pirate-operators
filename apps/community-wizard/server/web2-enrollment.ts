import { insist } from "../../../packages/community/common.ts";
import { parseEnrollment } from "../../../packages/community/hosted-enrollment.ts";
import type { PreparedHostedEnrollment } from "../../../packages/community-setup/hosted-enrollment-client.ts";
import type { Journal } from "./web2-journal.ts";

/** What registering the community needs next. */
export type EnrollmentStep =
  /** Ask the registrar for an approval to sign. */
  | "prepare"
  /** The controller has to sign it. */
  | "approve"
  /** The site has to run before it can register. */
  | "install"
  /** The site runs and nothing has been sent. */
  | "register"
  /** A request may have reached the registrar. Read its status; only the
   * operator sends another. */
  | "confirm"
  /** The registrar has the registration and it is not final. */
  | "settle"
  | "registered"
  | "reverted";

type Saved = Pick<
  Journal,
  "prepared" | "controllerSignature" | "enrollment" | "pending" | "observation"
>;

export const registrationOf = (saved: Pick<Saved, "enrollment">) =>
  saved.enrollment?.operations.find((op) => op.kind === "registration");

/** Every request that could send the first registration saves pending "redeem"
 * before it leaves, so until a registration is recorded it may have arrived. */
export const registrationUnconfirmed = (
  saved: Pick<Saved, "pending" | "enrollment">,
) => saved.pending === "redeem" && !registrationOf(saved);

export function enrollmentStep(saved: Saved): EnrollmentStep {
  if (!saved.prepared) return "prepare";
  if (!saved.controllerSignature) return "approve";
  const registration = registrationOf(saved);
  if (registration?.state === "consumed") return "registered";
  if (registration?.state === "reverted") return "reverted";
  if (registration) return "settle";
  if (registrationUnconfirmed(saved)) return "confirm";
  return saved.observation?.state === "running" ? "register" : "install";
}

/** An approval can be renewed until its registration finishes. Setup has no
 * invitation to present again, so an invited enrollment cannot be renewed. */
export function approvalRenewable(
  saved: Pick<Saved, "prepared" | "enrollment">,
) {
  const state = registrationOf(saved)?.state;
  return (
    saved.prepared !== null &&
    parseEnrollment(saved.prepared.enrollment).inviteId === null &&
    state !== "consumed" &&
    state !== "reverted"
  );
}

/** Replace an expired approval. The controller signs again and registers as if
 * for the first time: the registrar keeps a single registration per enrollment,
 * so this finds or resends one already sent. An install the host already
 * planned keeps the approval it was planned with. */
export function withRenewedApproval(
  journal: Journal,
  prepared: PreparedHostedEnrollment,
): Journal {
  insist(
    journal.prepared?.enrollmentId === prepared.enrollmentId,
    "hosted_original_changed",
    409,
  );
  insist(
    journal.rejectedAuthorizations.length < 32,
    "web2_authorization_limit",
    409,
  );
  return {
    ...structuredClone(journal),
    prepared: structuredClone(prepared),
    controllerSignature: null,
    recipientProofs: null,
    rejectedAuthorizations: journal.controllerSignature
      ? [
          ...structuredClone(journal.rejectedAuthorizations),
          {
            controller: journal.controllerSignature,
            recipients: structuredClone(journal.recipientProofs),
          },
        ]
      : structuredClone(journal.rejectedAuthorizations),
    installDraft: journal.installPlan
      ? structuredClone(journal.installDraft)
      : null,
    enrollment: null,
    phase: "prepared",
    pending: null,
  };
}
