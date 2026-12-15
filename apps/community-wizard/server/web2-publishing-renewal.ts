import { createRenewalAttachment } from "./web2-renewal-attachment.ts";
import {
  checkReceipt,
  verifyRenewalConsent,
  type RenewalAuthority,
} from "./web2-renewal-consent.ts";
import type { Address, Hex } from "viem";
import {
  canonical,
  exact,
  hashJson,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { address } from "../../../packages/community/manifest-core.ts";
import {
  assertDeployment,
  parsePlan,
} from "../../../packages/community/hosted-enrollment.ts";
import {
  linuxWeb2DraftFrom,
  type LinuxWeb2Draft,
} from "../../../packages/community-setup/linux-web2-profile.ts";
import {
  managedDigest,
  selectionFor,
} from "../../../packages/release/managed-publishing-admission.ts";
import {
  isValidGrantWindowOrder,
  requireOwnerGrantTime,
  verifyOwnerEarlySupersessionPermit,
} from "../../../packages/release/owner-grant.ts";
import type {
  SignedRecord,
  TrustAnchor,
} from "../../../deploy/linux/installed-records.ts";
import {
  authenticateInstalledWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "../../../deploy/linux/web2-managed-service-inputs.ts";
import type {
  GrantAttachmentObservation,
  ManagedOwnerGrantPort,
} from "../../../deploy/linux/web2-operator-inputs.ts";
import {
  configuredGrantSelection,
  publishingAttachment,
  requireGrantObservation,
} from "../../../deploy/linux/web2-publishing-attachment.ts";
import type {
  createWeb2SigningJournal,
  RenewalIntent,
  SigningJournal,
} from "./web2-signing-journal.ts";

/** Server only. Under the installation lease, verify the original plan,
 * completed upgrade (if any), embedded attachment or applied activation,
 * consumed draft and absence of outstanding operations on every read.
 * Prove B active and enabled independently of historical prepare/reconcile.
 * Null means authoritative absence of a preparation. Unknown must throw.
 * Each method supplies only its own write capability, pinned to B. */
export interface Web2PublishingRenewal {
  managedInputsTrust: TrustAnchor;
  inspect(draft: LinuxWeb2Draft): Promise<{
    host: {
      state: "settled";
      installationId: string;
      planId: string;
      originalPlanDigest: string;
      activePlanDigest: string;
      upgradeDigest: string | null;
      activationDigest: string | null;
      privatePracticeActivationDigest?: string;
      attachmentDigest: Hex;
      draftDigest: Hex;
      registrationTransaction: Hex;
    };
    previous: SignedRecord<InstalledWeb2ManagedServiceInputs>;
    successor: SignedRecord<InstalledWeb2ManagedServiceInputs>;
    journal: { epoch: Hex; restoreAnchorSha256: Hex };
    previousAdmission: GrantAttachmentObservation;
    currentSelectionDigest: Hex;
    successorAdmission: GrantAttachmentObservation | null;
    prepare: ManagedOwnerGrantPort["prepare"];
  }>;
  /** Read both admissions afresh. B must be prepared or attached. */
  inspectAttachment?(draft: LinuxWeb2Draft): Promise<RenewalAttachmentProof>;
}

type PreparationProof = Awaited<ReturnType<Web2PublishingRenewal["inspect"]>>;
export type RenewalAttachmentProof = Omit<
  PreparationProof,
  "prepare" | "successorAdmission"
> & {
  successorAdmission: GrantAttachmentObservation;
  attach: ManagedOwnerGrantPort["attach"];
};

const conflict = "web2_renewal_conflict";
const changed = "web2_renewal_original_changed";
const digest = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

function checkProof(
  proof: PreparationProof | RenewalAttachmentProof,
  attachment: boolean,
  trust: TrustAnchor,
  draft: LinuxWeb2Draft,
  j: SigningJournal,
  now: number,
) {
  const method = attachment ? "attach" : "prepare";
  const fields = object(proof);
  exact(fields, [
    "host",
    "previous",
    "successor",
    "journal",
    "previousAdmission",
    "currentSelectionDigest",
    "successorAdmission",
    method,
  ]);
  exact(object(proof.host), [
    "state",
    "installationId",
    "planId",
    "originalPlanDigest",
    "activePlanDigest",
    "upgradeDigest",
    "activationDigest",
    ...(proof.host.privatePracticeActivationDigest !== undefined
      ? ["privatePracticeActivationDigest"]
      : []),
    "attachmentDigest",
    "draftDigest",
    "registrationTransaction",
  ]);
  exact(object(proof.journal), ["epoch", "restoreAnchorSha256"]);
  insist(typeof fields[method] === "function", "web2_renewal_unavailable", 503);
  const {
    host,
    previous,
    successor,
    journal,
    previousAdmission,
    successorAdmission,
    currentSelectionDigest,
  } = proof;
  const { scope } = j.selection;
  const registration = draft.enrollment.operations.find(
    (op) => op.kind === "registration",
  );
  insist(
    host.state === "settled" &&
      host.installationId === scope.hostInstallationId &&
      host.planId === "web2-" + scope.enrollmentId.slice(2) &&
      digest(host.originalPlanDigest) &&
      digest(host.activePlanDigest) &&
      (host.originalPlanDigest === host.activePlanDigest
        ? host.upgradeDigest === null
        : digest(host.upgradeDigest)) &&
      (host.activationDigest === null || digest(host.activationDigest)) &&
      (host.privatePracticeActivationDigest === undefined ||
        (host.activationDigest !== null &&
          digest(host.privatePracticeActivationDigest))) &&
      host.attachmentDigest === j.attachment!.digest &&
      host.draftDigest === hashJson(draft) &&
      registration?.transactionHash &&
      host.registrationTransaction === registration.transactionHash,
    changed,
    409,
  );
  const authenticate = (record: typeof previous) =>
    authenticateInstalledWeb2ManagedServiceInputs(
      record,
      trust,
      scope.hostInstallationId,
    );
  const a = authenticate(previous),
    b = authenticate(successor);
  insist(
    canonical(selectionFor(a.r)) === canonical(j.selection) &&
      canonical(a.body.serviceTrust) === canonical(b.body.serviceTrust) &&
      canonical(a.body.publisherPolicy) === canonical(b.body.publisherPolicy) &&
      a.r.custody.custodyBindingDigest === j.custodyBindingDigest &&
      canonical(a.r.custody) === canonical(b.r.custody) &&
      a.r.configurationSha256 === hashJson(draft.configuration) &&
      a.r.configurationSha256 === b.r.configurationSha256 &&
      a.r.registrationOriginal.transactionHash ===
        registration.transactionHash &&
      canonical(a.r.registrationOriginal) ===
        canonical(b.r.registrationOriginal),
    changed,
    409,
  );
  const plan = parsePlan(a.r.registrationOriginal.plan);
  assertDeployment(a.policy, plan);
  insist(
    canonical(plan.config) === canonical(draft.configuration) &&
      plan.uri === draft.enrollment.configurationUri,
    changed,
    409,
  );
  const selection = configuredGrantSelection(selectionFor(b.r), scope);
  checkSuccessor(j, selection);
  insist(Number.isSafeInteger(now), "owner_grant_outside_window", 403);
  requireOwnerGrantTime(selection.grant, now);
  insist(
    requireGrantObservation(previousAdmission, j.selection).state ===
      "attached" &&
      currentSelectionDigest === selection.selectionDigest &&
      (successorAdmission === null
        ? !attachment
        : requireGrantObservation(successorAdmission, selection).state ===
            "absent" ||
          (attachment && successorAdmission.state === "attached")),
    "web2_renewal_unsettled",
    409,
  );
  const bindingDigest = hashJson({
    host,
    previous: hashJson(previous),
    successor: hashJson(successor),
    epoch: managedDigest(journal.epoch),
    restoreAnchorSha256: managedDigest(journal.restoreAnchorSha256),
  });
  return { selection, bindingDigest, prepared: successorAdmission !== null };
}

function checkSuccessor(
  j: SigningJournal,
  selection: RenewalIntent["selection"],
) {
  insist(
    selection.admissionReference !== j.selection.admissionReference &&
      selection.grant.sha256 !== j.selection.grant.sha256,
    conflict,
    409,
  );
  insist(
    isValidGrantWindowOrder(j.selection.grant, selection.grant, {
      previousAdmissionReference: j.selection.admissionReference,
      successorAdmissionReference: selection.admissionReference,
    }),
    "owner_budget_window_overlap",
    409,
  );
}

function view(
  intent: RenewalIntent,
  state: "review" | "preparing" | "pending" | "attaching" | "attached",
  authorized = false,
  requestDigest?: Hex,
) {
  const { grant, selectionDigest } = intent.selection;
  return {
    state,
    reviewDigest: hashJson(intent),
    selection: { grant, selectionDigest },
    ...(requestDigest ? { requestDigest } : {}),
    ...(authorized ? { authorized: true as const } : {}),
  };
}

export async function createPublishingRenewal(
  journal: Awaited<ReturnType<typeof createWeb2SigningJournal>>,
  port: Web2PublishingRenewal | undefined,
  directory: Address | undefined,
  now: () => number,
  verify: (
    draft: LinuxWeb2Draft,
    j: SigningJournal,
    practiceDigest: string | undefined,
  ) => Promise<RenewalAuthority>,
) {
  let current: ReturnType<typeof view> | undefined;
  let busy = false;
  let receiptDigest: Hex | undefined;
  let attempts = 0;
  async function reload() {
    const retained = await journal.renewal();
    if (current && current.state !== "review")
      insist(
        retained &&
          hashJson(retained.intent) === current.reviewDigest &&
          (current.state === "preparing" || retained.pending) &&
          retained.attempts >= attempts &&
          (current.state !== "attached" || retained.confirmed),
        conflict,
        409,
      );
    if (retained) {
      const { intent, pending } = retained;
      exact(object(intent), [
        "schema",
        "predecessorDigest",
        "bindingDigest",
        "selection",
      ]);
      insist(intent.schema === "pirate.web2-renewal-intent/1", conflict, 409);
      managedDigest(intent.bindingDigest);
      const j = journal.value;
      insist(j && hashJson(j) === intent.predecessorDigest, conflict, 409);
      const checkedSelection = configuredGrantSelection(
        intent.selection,
        j.selection.scope,
      );
      checkSuccessor(j, checkedSelection);
      if (j.selection.grant.expiresAt > checkedSelection.grant.validFrom) {
        await verifyOwnerEarlySupersessionPermit(
          j.selection.grant,
          checkedSelection.grant,
          {
            previousAdmissionReference: j.selection.admissionReference,
            successorAdmissionReference: checkedSelection.admissionReference,
          },
        );
      }
      const { receipt } = retained;
      insist(
        !receiptDigest || receipt?.digest === receiptDigest,
        conflict,
        409,
      );
      if (receipt) {
        checkReceipt(intent, directory, receipt, j.accepted!.signature);
        receiptDigest = receipt.digest;
      }
      attempts = retained.attempts;
      // After dispatch the prepare-only consent request may no longer work.
      // Expose the request binding for recovery, never the accepted bytes.
      current =
        attempts && receipt
          ? view(
              intent,
              retained.confirmed ? "attached" : "attaching",
              true,
              receipt.requestDigest,
            )
          : view(intent, pending ? "pending" : "preparing", Boolean(receipt));
    }
    return retained;
  }
  await reload();
  const attachmentAction = createRenewalAttachment(journal, reload, now);
  async function act(
    action:
      | "publishing-renewal-review"
      | "publishing-renewal-prepare"
      | "publishing-renewal-request"
      | "publishing-renewal-authorize"
      | "publishing-renewal-attach"
      | "publishing-renewal-reconcile",
    body: Record<string, unknown>,
    value: LinuxWeb2Draft,
    observe?: (proof: RenewalAttachmentProof) => void,
  ) {
    const authorize = action === "publishing-renewal-authorize";
    const consent = authorize || action === "publishing-renewal-request";
    const attach = action === "publishing-renewal-attach";
    const attaching = attach || action === "publishing-renewal-reconcile";
    const confirm =
      attach || authorize || action === "publishing-renewal-prepare";
    exact(body, [
      "ownerWallet",
      "rolesReviewed",
      ...(confirm ? ["reviewed"] : []),
      ...(confirm || consent || attaching ? ["reviewDigest"] : []),
      ...(consent || attaching ? ["selectionDigest"] : []),
      ...(attaching ? ["requestDigest"] : []),
      ...(attach && Object.hasOwn(body, "retryDigest") ? ["retryDigest"] : []),
      ...(authorize ? ["requestDigest", "signature"] : []),
    ]);
    insist(body.rolesReviewed === true, "web2_roles_review_required", 409);
    insist(port, "web2_renewal_unavailable", 503);
    if (confirm)
      insist(body.reviewed === true, "web2_renewal_review_changed", 409);
    const owner = address(body.ownerWallet),
      draft = linuxWeb2DraftFrom(value);
    insist(
      draft.enrollment.operations.some((op) => op.kind === "registration") &&
        draft.enrollment.operations.every(
          (op) =>
            op.state === "consumed" && op.receipt != null && op.transactionHash,
        ),
      "web2_renewal_unsettled",
      409,
    );
    const j = await journal.settled(),
      attachment = publishingAttachment(j.attachment!);
    insist(
      owner === j.selection.scope.ownerWallet,
      "web2_original_owner_nomination_changed",
      409,
    );
    insist(
      canonical(attachment.selection) === canonical(j.selection) &&
        canonical(attachment.authorization) === canonical(j.accepted) &&
        canonical(attachment.authorization.authorization) ===
          canonical(j.authorization) &&
        attachment.custodyBindingDigest === j.custodyBindingDigest,
      changed,
      409,
    );
    const saved = await reload();
    if (observe)
      insist(
        action === "publishing-renewal-reconcile" && saved?.confirmed,
        conflict,
        409,
      );
    if (consent || attaching) {
      insist(saved?.pending, "web2_renewal_pending_required", 409);
      insist(
        body.reviewDigest === hashJson(saved.intent) &&
          body.selectionDigest === saved.intent.selection.selectionDigest,
        "web2_renewal_review_changed",
        409,
      );
    }
    const predecessorDigest = hashJson(j);
    const checkedProof = async <
      T extends PreparationProof | RenewalAttachmentProof,
    >(
      proof: T,
    ) => {
      const authority = await verify(
        draft,
        j,
        proof.host.privatePracticeActivationDigest,
      );
      const configuration = hashJson(authority.config);
      insist(
        hashJson(await journal.settled()) === predecessorDigest,
        conflict,
        409,
      );
      const { selection, bindingDigest, prepared } = checkProof(
        proof,
        attaching,
        port.managedInputsTrust,
        draft,
        j,
        now(),
      );
      if (j.selection.grant.expiresAt > selection.grant.validFrom) {
        await verifyOwnerEarlySupersessionPermit(
          j.selection.grant,
          selection.grant,
          {
            previousAdmissionReference: j.selection.admissionReference,
            successorAdmissionReference: selection.admissionReference,
            now: now(),
          },
        );
      }
      const intent: RenewalIntent = {
        schema: "pirate.web2-renewal-intent/1",
        predecessorDigest,
        bindingDigest: hashJson({ configuration, bindingDigest }),
        selection,
      };
      insist(
        !saved ||
          (canonical(saved.intent) === canonical(intent) &&
            (!saved.pending || prepared)),
        conflict,
        409,
      );
      return { intent, prepared, proof, authority };
    };
    if (attaching) {
      insist(
        typeof port.inspectAttachment === "function",
        "web2_renewal_unavailable",
        503,
      );
      return attachmentAction(
        attach,
        body,
        draft,
        saved,
        j.accepted!.signature,
        async () => {
          const checked = await checkedProof(
            await port.inspectAttachment!(structuredClone(draft)),
          );
          observe?.(checked.proof);
          return checked;
        },
      );
    }
    insist(!saved?.attempts, conflict, 409);
    const inspect = async () =>
      checkedProof(await port.inspect(structuredClone(draft)));
    const { intent, prepared, authority } = await inspect();
    if (consent) {
      const { receipt, reply } = await verifyRenewalConsent(
        intent,
        authority,
        j.accepted!.signature,
        saved!.receipt,
        authorize ? body : undefined,
      );
      // Verifying even the historical controller awaits RPC. Recheck the
      // managed and host proof and custody before returning either reply.
      await inspect();
      const latest = await reload();
      insist(
        latest?.pending &&
          !latest.attempts &&
          canonical(latest.intent) === canonical(intent) &&
          (!latest.receipt || canonical(latest.receipt) === canonical(receipt)),
        conflict,
        409,
      );
      requireOwnerGrantTime(intent.selection.grant, now());
      if (authorize && receipt) {
        await journal.retainConsent(intent, receipt, now);
        receiptDigest = receipt.digest;
        current = view(intent, "pending", true);
        requireOwnerGrantTime(intent.selection.grant, now());
      }
      return reply;
    }
    if (!confirm) {
      if (!saved) current = view(intent, "review");
      return;
    }
    insist(
      body.reviewDigest === hashJson(intent),
      "web2_renewal_review_changed",
      409,
    );
    if (saved?.pending) return;
    await journal.retainRenewal(intent, false, now);
    current = view(intent, "preparing");
    // Re-read after the durable fence. Never repeat an acknowledged prepare.
    const checked = await inspect();
    insist(
      canonical(checked.intent) === canonical(intent) &&
        (!prepared || checked.prepared),
      conflict,
      409,
    );
    if (!checked.prepared) {
      const scope = j.selection.scope;
      const result = configuredGrantSelection(
        await checked.proof.prepare(
          structuredClone(scope),
          structuredClone(draft),
        ),
        scope,
      );
      insist(canonical(result) === canonical(intent.selection), conflict, 409);
      const after = await inspect();
      insist(
        after.prepared && canonical(after.intent) === canonical(intent),
        conflict,
        409,
      );
    }
    await journal.retainRenewal(intent, true, now);
    current = view(intent, "pending");
  }
  return {
    // Internal installer read. Never return signed records through a Wizard action.
    async confirmed(value: LinuxWeb2Draft) {
      insist(!busy, "web2_renewal_busy", 409);
      busy = true;
      try {
        const draft = structuredClone(value);
        const saved = await reload();
        insist(
          saved?.confirmed && saved.receipt,
          "web2_renewal_confirmation_required",
          409,
        );
        const { intent, receipt } = saved;
        let latest: RenewalAttachmentProof | undefined;
        await act(
          "publishing-renewal-reconcile",
          {
            ownerWallet: intent.selection.scope.ownerWallet,
            rolesReviewed: true,
            reviewDigest: hashJson(intent),
            selectionDigest: intent.selection.selectionDigest,
            requestDigest: receipt.requestDigest,
          },
          draft,
          (proof) => {
            latest = proof;
          },
        );
        insist(
          latest &&
            latest.successorAdmission.state === "attached" &&
            canonical(await reload()) === canonical(saved),
          conflict,
          409,
        );
        const predecessor = await journal.settled();
        insist(
          hashJson(predecessor) === intent.predecessorDigest,
          conflict,
          409,
        );
        const payload = {
          schema: "pirate.web2-publishing-attachment/1" as const,
          selection: intent.selection,
          authorization: receipt.accepted,
          custodyBindingDigest: predecessor.custodyBindingDigest,
        };
        requireOwnerGrantTime(intent.selection.grant, now());
        const { host, previous, successor } = latest;
        return structuredClone({
          host,
          previous,
          successor,
          reviewDigest: hashJson(intent),
          attachment: publishingAttachment({
            ...payload,
            digest: hashJson(payload),
          }),
        });
      } finally {
        busy = false;
      }
    },
    async act(
      action: Parameters<typeof act>[0],
      body: Record<string, unknown>,
      draft: LinuxWeb2Draft,
    ) {
      insist(!busy, "web2_renewal_busy", 409);
      busy = true;
      try {
        return await act(action, body, draft);
      } finally {
        busy = false;
      }
    },
    reload,
    snapshot: () => structuredClone(current),
  };
}
