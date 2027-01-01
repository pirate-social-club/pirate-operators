/** Host-side first publishing grant client: offer, native consent, delivery,
 * attended import via web2-managed-delivery-cli.ts, durable receipt retention,
 * and post-activation local recovery (including revision 2 with no endpoint call).
 * Uses one pinned service issuer, no Allocation file, an exact 315,360,000-second
 * ten-year term matched to review, and immutable replay. */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Hex } from "viem";
import { canonical, CommunityError, exact, hashJson, insist, object } from "../../packages/community/common.ts";
import { requireAuthorizedOwner } from "../../packages/community/owner-authorization.ts";
import { ownerAuthorizationRecord } from "../../packages/community/owner-authorization-typed-data.ts";
import type { OwnerVerification } from "../../packages/community/owner-authorization-verifier.ts";
import { selectionFor } from "../../packages/release/managed-publishing-admission.ts";
import type { OwnerBudgetGrant } from "../../packages/release/owner-grant.ts";
import type { OperationLease } from "./backend-state.ts";
import { readPrivateJSON, type SignedRecord } from "./installed-records.ts";
import { MANAGED_KEY_CHANNEL_TIMEOUT_MS } from "./managed-key-channel.ts";
import { acceptImport, firstImport, type AttendedReceiver } from "./web2-attended-import.ts";
import {
  assertTenYearPublishingWindow,
  checkedFirstGrantDelivery,
  checkedFirstGrantOffer,
  consentForSelection,
  verifyFirstGrantDeliveryReceipt,
  type GrantDelivery,
  type ReviewedPublishingWindow,
} from "./web2-grant-contract.ts";
import {
  FIRST_GRANT_TRANSPORT_TIMEOUT_MS,
  type FirstGrantTransport,
} from "./web2-grant-transport.ts";
import type { InstalledWeb2ManagedServiceInputs } from "./web2-managed-service-inputs.ts";
import type {
  ConfiguredGrantSelection,
  ManagedOwnerGrantPort,
  PublisherProofSigner,
  Web2PublishingAttachment,
} from "./web2-operator-inputs.ts";
import { authenticateHostManagedInputs } from "./web2-production-bootstrap.ts";
import { configuredGrantSelection } from "./web2-publishing-attachment.ts";
import {
  fileExists,
  loadPinnedDelivery,
  loadSavedConsent,
  loadSavedOffer,
  loadSavedReceipt,
  projectPublicTerms,
  saveConsent,
  saveOffer,
  savePinnedDelivery,
  saveReceipt,
  statePaths,
  verifyAttachmentMatchesOffer,
  verifyInstalledReceiptAndActivation,
  verifyPinnedGrantContext,
  type DeliveryReceipt,
  type GrantClientHost,
  type GrantClientInstallation,
  type InstalledActivationEvidence,
  type PinnedDeliveryState,
  type PinnedGrantContext,
  type PublicGrantView,
} from "./web2-grant-client-state.ts";

export type {
  DeliveryReceipt,
  GrantClientHost,
  GrantClientInstallation,
  InstalledActivationEvidence,
  PublicGrantStatus,
  PublicGrantView,
} from "./web2-grant-client-state.ts";
export type { FirstGrantTransport } from "./web2-grant-transport.ts";
export type { ReviewedPublishingWindow } from "./web2-grant-contract.ts";

const execFileAsync = promisify(execFile);
const DELIVERY_CLI_PATH = fileURLToPath(new URL("./web2-managed-delivery-cli.ts", import.meta.url));

export class GrantTransportUnknown extends CommunityError {
  constructor(code = "grant_transport_unknown") {
    super(code, 503);
  }
}

export interface Web2GrantClientInputs {
  stateDirectory: string;
  managedInputsFile: string;
  pinnedOrigin: string;
  credentialSha256: Hex;
  reviewedWindow: ReviewedPublishingWindow;
  host: GrantClientHost;
  installation: GrantClientInstallation;
  lease: Pick<OperationLease, "installationId" | "assertHeld">;
  publisherProof: Pick<PublisherProofSigner, "selected">;
  ownerVerification: OwnerVerification;
  transport: FirstGrantTransport;
  readActivation?: () => Promise<InstalledActivationEvidence | undefined>;
  now?: () => number;
  timeoutMs?: number;
}

async function runDeliveryCli(
  action: "stage-attended" | "read-attended",
  ctx: PinnedGrantContext,
  pinned: PinnedDeliveryState,
): Promise<unknown> {
  const paths = statePaths(ctx.stateDirectory);
  const args = [
    DELIVERY_CLI_PATH,
    "--action",
    action,
    "--commitment",
    pinned.pin.handbackDigest,
    "--seal-digest",
    pinned.pin.sealDigest,
    "--packet",
    paths.packet,
    "--config",
    paths.receiver,
  ];
  const loaderArgs = process.execArgv.filter(
    (arg, index, all) =>
      arg === "--import" ||
      all[index - 1] === "--import" ||
      arg.startsWith("--import="),
  );
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [...loaderArgs, ...args],
      {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      },
    );
    return JSON.parse(stdout) as unknown;
  } catch (error) {
    const stderr = (error as { stderr?: unknown })?.stderr;
    if (typeof stderr === "string") {
      try {
        const parsed = JSON.parse(stderr) as { error?: unknown };
        if (typeof parsed.error === "string" && /^[a-z][a-z0-9_]{2,96}$/.test(parsed.error)) {
          throw new CommunityError(parsed.error, parsed.error === "install_receipt_unavailable" ? 404 : 409);
        }
      } catch (inner) {
        if (inner instanceof CommunityError) throw inner;
      }
    }
    throw new CommunityError("grant_delivery_cli_failed", 503);
  }
}

export async function createWeb2GrantClient(input: Web2GrantClientInputs) {
  const now = input.now ?? (() => Math.floor(Date.now() / 1000));
  const timeoutMs = input.timeoutMs ?? (FIRST_GRANT_TRANSPORT_TIMEOUT_MS + 5_000);
  insist(
    Number.isSafeInteger(timeoutMs) &&
      timeoutMs > 0 &&
      timeoutMs <= MANAGED_KEY_CHANNEL_TIMEOUT_MS,
    "grant_timeout_invalid",
    409,
  );
  insist(
    input.transport !== null &&
      typeof input.transport === "object" &&
      typeof input.transport.offer === "function" &&
      typeof input.transport.deliver === "function",
    "grant_transport_invalid",
    409,
  );

  const ctx = await verifyPinnedGrantContext({
    stateDirectory: input.stateDirectory,
    managedInputsFile: input.managedInputsFile,
    pinnedOrigin: input.pinnedOrigin,
    credentialSha256: input.credentialSha256,
    reviewedWindow: input.reviewedWindow,
    host: input.host,
    installation: input.installation,
    now,
  });

  const { lease, publisherProof, ownerVerification, readActivation, transport } = input;
  insist(lease.installationId === ctx.expected.scope.hostInstallationId, "grant_lease_mismatch", 409);

  async function requireLeaseAndCustody(): Promise<void> {
    await lease.assertHeld();
    const selected = await publisherProof.selected();
    insist(
      selected.address.toLowerCase() === ctx.expected.custody.publisher.toLowerCase() &&
        selected.custodyBindingDigest === ctx.expected.custody.custodyBindingDigest,
      "grant_custody_changed",
      409,
    );
  }

  async function checkActivated(): Promise<InstalledActivationEvidence | undefined> {
    return readActivation ? readActivation() : undefined;
  }

  async function runTransportCall<T>(call: () => Promise<T>): Promise<T> {
    const deadline = AbortSignal.timeout(timeoutMs);
    let onAbort: (() => void) | undefined;
    try {
      const result = await Promise.race([
        call(),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new GrantTransportUnknown("grant_transport_timeout"));
          deadline.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      await lease.assertHeld();
      return result;
    } catch (error) {
      await lease.assertHeld();
      if (error instanceof GrantTransportUnknown) throw error;
      if (error instanceof CommunityError) {
        if (error.code === "first_grant_transport_unavailable") throw error;
        if (error.code === "first_grant_transport_uncertain" || error.status >= 500) {
          throw new GrantTransportUnknown(error.code);
        }
        throw error;
      }
      throw new GrantTransportUnknown();
    } finally {
      if (onAbort) deadline.removeEventListener("abort", onAbort);
    }
  }

  /** Step 1: Fetch and authenticate the first grant offer against the host's
   * pinned identity and ten-year reviewed window, and retain it privately. */
  async function fetchOffer(opts: { refreshReplayCheck?: boolean } = {}): Promise<PublicGrantView> {
    await requireLeaseAndCustody();
    insist(!(await checkActivated()), "grant_already_activated", 409);

    const existing = await loadSavedOffer(ctx, { requireActiveTime: now() });
    if (existing && !opts.refreshReplayCheck) {
      return {
        status: "offered",
        terms: projectPublicTerms(existing.selection.grant),
        requestDigest: existing.requestDigest,
      };
    }

    const raw = await runTransportCall(() =>
      transport.offer({ communityId: ctx.expected.scope.communityId }),
    );
    const offer = checkedFirstGrantOffer(raw, ctx.expected, now());
    const saved = await saveOffer(ctx, offer);
    return {
      status: "offered",
      terms: projectPublicTerms(saved.selection.grant),
      requestDigest: saved.requestDigest,
    };
  }

  /** Step 2: Authenticate and durably retain the owner's native v2 MOSS consent
   * over the exact saved offer. Refuses conflicting consent or post-activation. */
  async function recordConsent(signedInput: unknown): Promise<PublicGrantView> {
    await requireLeaseAndCustody();
    insist(!(await checkActivated()), "grant_already_activated", 409);

    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    insist(offer, "grant_offer_required", 409);

    const signed = ownerAuthorizationRecord(signedInput);
    const expectedConsent = consentForSelection(
      offer.selection,
      ctx.expected.deployment.directoryProfile.directory,
    );
    insist(
      canonical(signed.authorization) === canonical(expectedConsent.authorization),
      "grant_consent_changed",
      403,
    );
    await requireAuthorizedOwner(
      signed,
      ctx.installation.draft.configuration,
      ctx.expected.scope.ownerWallet,
      now(),
      ownerVerification,
    );
    const saved = await saveConsent(ctx, offer, signed);
    return {
      status: "consented",
      terms: projectPublicTerms(offer.selection.grant),
      requestDigest: saved.requestDigest,
    };
  }

  async function ensureStagedOrRecovered(
    pinned: PinnedDeliveryState,
    allowStage: boolean,
  ): Promise<{
    state: "consented" | "staged" | "imported";
    receipt?: DeliveryReceipt;
  }> {
    const existingReceipt = await loadSavedReceipt(ctx, pinned);
    if (existingReceipt) return { state: "imported", receipt: existingReceipt };

    try {
      const readResult = await runDeliveryCli("read-attended", ctx, pinned);
      const receipt = await saveReceipt(ctx, pinned, readResult);
      return { state: "imported", receipt };
    } catch (error) {
      if (!(error instanceof CommunityError) || error.code !== "install_receipt_unavailable") {
        throw error;
      }
    }

    const gate = { managedInputsFile: ctx.managedInputsFile, inputsTrust: ctx.expected.serviceTrust };
    const installationId = ctx.expected.scope.hostInstallationId;
    const pending = await firstImport(gate, installationId);
    if (pending) {
      insist(
        pending.request.approval === pinned.pin.handbackDigest &&
          pending.request.receiver.sealDigest === pinned.pin.sealDigest &&
          canonical(pending.request.packet) === canonical(pinned.delivery.packet),
        "install_delivery_changed",
        409,
      );
      return { state: "staged" };
    }

    insist(!(await fileExists(ctx.managedInputsFile)), "grant_delivery_inconsistent", 409);
    if (!allowStage) return { state: "consented" };

    assertTenYearPublishingWindow(pinned.delivery.packet.record.body.registration.body.grant, now());
    const staged = await runDeliveryCli("stage-attended", ctx, pinned);
    exact(object(staged), ["admitted", "sealDigest"]);
    insist(
      (staged as { admitted: unknown; sealDigest: unknown }).admitted === false &&
        (staged as { sealDigest: unknown }).sealDigest === pinned.pin.sealDigest,
      "install_delivery_changed",
      409,
    );
    return { state: "staged" };
  }

  /** Step 3 & 4: Deliver the exact saved consent to /v1/publishing-grants/deliver,
   * validate with checkedFirstGrantDelivery + host policy, pin locally, and stage
   * via web2-managed-delivery-cli.ts. Safe to repeat identically on lost return. */
  async function deliverAndStage(): Promise<PublicGrantView> {
    await requireLeaseAndCustody();
    insist(!(await checkActivated()), "grant_already_activated", 409);

    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    insist(offer, "grant_offer_required", 409);
    const consent = await loadSavedConsent(ctx, offer);
    insist(consent, "grant_consent_required", 409);

    let pinned = await loadPinnedDelivery(ctx, { requireActiveTime: now(), offer });
    if (!pinned) {
      await requireAuthorizedOwner(
        consent.signed,
        ctx.installation.draft.configuration,
        ctx.expected.scope.ownerWallet,
        now(),
        ownerVerification,
      );
      const delivery: GrantDelivery = await runTransportCall(() =>
        transport.deliver({
          communityId: ctx.expected.scope.communityId,
          commitment: offer.commitment,
          requestDigest: offer.requestDigest,
          signed: consent.signed,
        }),
      );
      const checked = checkedFirstGrantDelivery(
        delivery,
        { selection: offer.selection, commitment: offer.commitment, requestDigest: offer.requestDigest },
        ctx.expected,
        ctx.host.policy,
        now(),
      );
      const { body, requireOriginal } = authenticateHostManagedInputs(delivery.packet.record, ctx.host);
      requireOriginal({
        draft: ctx.installation.draft,
        transactionHash: ctx.installation.transactionHash,
      });
      const deliveredSelection = selectionFor(body.registration.body);
      insist(
        canonical(deliveredSelection) === canonical(offer.selection),
        "grant_selection_changed",
        409,
      );
      assertTenYearPublishingWindow(body.registration.body.grant, now());
      const receiver: AttendedReceiver = { ...checked, managedInputsFile: ctx.managedInputsFile };
      pinned = await savePinnedDelivery(ctx, offer, delivery, receiver);
    }

    const result = await ensureStagedOrRecovered(pinned, true);
    return {
      status: result.state,
      terms: projectPublicTerms(offer.selection.grant),
      requestDigest: offer.requestDigest,
    };
  }

  /** Step 4b & 5: Complete the attended first import through the existing
   * firstImport + acceptImport gates, verify with read-attended and
   * verifyFirstGrantDeliveryReceipt, and durably retain receipt.json. */
  async function completeAttendedImport(
    attestImport: (approval: Hex) => Promise<string>,
  ): Promise<{ view: PublicGrantView; receipt: DeliveryReceipt }> {
    await requireLeaseAndCustody();
    insist(!(await checkActivated()), "grant_already_activated", 409);

    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    insist(offer, "grant_offer_required", 409);
    const consent = await loadSavedConsent(ctx, offer);
    insist(consent, "grant_consent_required", 409);
    const pinned = await loadPinnedDelivery(ctx, { requireActiveTime: now(), offer });
    insist(pinned, "grant_delivery_required", 409);

    const existingReceipt = await loadSavedReceipt(ctx, pinned);
    if (existingReceipt) {
      return {
        view: {
          status: "imported",
          terms: projectPublicTerms(offer.selection.grant),
          requestDigest: offer.requestDigest,
        },
        receipt: existingReceipt,
      };
    }

    const gate = { managedInputsFile: ctx.managedInputsFile, inputsTrust: ctx.expected.serviceTrust };
    const installationId = ctx.expected.scope.hostInstallationId;
    const proposal = await firstImport(gate, installationId);
    if (proposal) {
      insist(
        proposal.request.approval === pinned.pin.handbackDigest &&
          proposal.request.receiver.sealDigest === pinned.pin.sealDigest &&
          canonical(proposal.request.packet) === canonical(pinned.delivery.packet),
        "install_delivery_changed",
        409,
      );
      const { requireOriginal } = authenticateHostManagedInputs(proposal.request.packet.record, ctx.host);
      requireOriginal({
        draft: ctx.installation.draft,
        transactionHash: ctx.installation.transactionHash,
      });
      insist(
        canonical(selectionFor(proposal.r)) === canonical(offer.selection),
        "grant_selection_changed",
        409,
      );
      const actualCustody = await publisherProof.selected();
      insist(
        actualCustody.custodyBindingDigest === proposal.r.custody.custodyBindingDigest,
        "managed_custody_changed",
        409,
      );
      assertTenYearPublishingWindow(proposal.r.grant, now());
      await acceptImport(proposal, lease, attestImport);
    }

    const readResult = await runDeliveryCli("read-attended", ctx, pinned);
    const receipt = await saveReceipt(ctx, pinned, readResult);
    return {
      view: {
        status: "imported",
        terms: projectPublicTerms(offer.selection.grant),
        requestDigest: offer.requestDigest,
      },
      receipt,
    };
  }

  /** Step 4c: Run real managed prepare after receipt retention and require the
   * prepared selection to equal the saved offer. */
  async function verifyPreparedSelection(
    managedGrant: Pick<ManagedOwnerGrantPort, "prepare">,
  ): Promise<ConfiguredGrantSelection> {
    await requireLeaseAndCustody();
    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    insist(offer, "grant_offer_required", 409);
    const pinned = await loadPinnedDelivery(ctx, { requireActiveTime: now(), offer });
    insist(pinned, "grant_delivery_required", 409);
    const receipt = await loadSavedReceipt(ctx, pinned);
    insist(receipt, "grant_receipt_missing", 409);

    const prepared = await managedGrant.prepare(ctx.expected.scope, ctx.installation.draft);
    const checked = configuredGrantSelection(prepared, ctx.expected.scope);
    insist(canonical(checked) === canonical(offer.selection), "grant_selection_changed", 409);
    return checked;
  }

  /** Gate before allowing activity activation: verifies the durable receipt,
   * installed managed inputs, saved offer/consent, and optional attachment. */
  async function requireReadyForActivation(attachment?: Web2PublishingAttachment): Promise<DeliveryReceipt> {
    await requireLeaseAndCustody();
    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    const consent = await loadSavedConsent(ctx, offer);
    const pinned = await loadPinnedDelivery(ctx, { requireActiveTime: now(), offer });
    insist(offer && consent && pinned, "grant_receipt_missing", 409);
    const receipt = await loadSavedReceipt(ctx, pinned);
    insist(receipt, "grant_receipt_missing", 409);

    insist(await fileExists(ctx.managedInputsFile), "grant_installed_inputs_missing", 409);
    const installed = await readPrivateJSON<SignedRecord<InstalledWeb2ManagedServiceInputs>>(
      ctx.managedInputsFile,
      16 * 1024 ** 2,
    );
    insist(hashJson(installed) === receipt.recordDigest, "grant_installed_inputs_changed", 409);
    const { requireOriginal } = authenticateHostManagedInputs(installed, ctx.host);
    requireOriginal(
      { draft: ctx.installation.draft, transactionHash: ctx.installation.transactionHash },
      attachment ? verifyAttachmentMatchesOffer(ctx, offer, consent, attachment) : undefined,
    );
    verifyFirstGrantDeliveryReceipt(receipt, pinned.delivery, pinned.receiver, pinned.pin.handbackDigest);
    return receipt;
  }

  async function inspectLocal(allowStage: boolean): Promise<PublicGrantView> {
    await requireLeaseAndCustody();

    const activation = await checkActivated();
    if (activation) {
      const { offer } = await verifyInstalledReceiptAndActivation(ctx, activation);
      return {
        status: "activated",
        terms: projectPublicTerms(offer.selection.grant),
        requestDigest: offer.requestDigest,
      };
    }

    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    const consent = await loadSavedConsent(ctx, offer);
    const pinned = await loadPinnedDelivery(ctx, { offer });

    if (!offer) {
      insist(!consent && !pinned, "grant_state_inconsistent", 409);
      return { status: "waiting" };
    }
    if (!consent) {
      insist(!pinned, "grant_state_inconsistent", 409);
      return {
        status: "offered",
        terms: projectPublicTerms(offer.selection.grant),
        requestDigest: offer.requestDigest,
      };
    }
    if (!pinned) {
      return {
        status: "consented",
        terms: projectPublicTerms(offer.selection.grant),
        requestDigest: offer.requestDigest,
      };
    }

    const stagedOrImported = await ensureStagedOrRecovered(pinned, allowStage);
    return {
      status: stagedOrImported.state,
      terms: projectPublicTerms(offer.selection.grant),
      requestDigest: offer.requestDigest,
    };
  }

  const resume = () => inspectLocal(true);
  const publicView = () => inspectLocal(false);

  async function publishingDeliveryTerms(): Promise<"waiting" | OwnerBudgetGrant> {
    const view = await publicView();
    return view.terms ?? "waiting";
  }

  async function preparedSelection(): Promise<ConfiguredGrantSelection> {
    const offer = await loadSavedOffer(ctx, { requireActiveTime: now() });
    insist(offer, "grant_offer_required", 409);
    return structuredClone(offer.selection);
  }

  return {
    fetchOffer,
    recordConsent,
    deliverAndStage,
    completeAttendedImport,
    verifyPreparedSelection,
    preparedSelection,
    requireReadyForActivation,
    resume,
    publicView,
    publishingDeliveryTerms,
  };
}
