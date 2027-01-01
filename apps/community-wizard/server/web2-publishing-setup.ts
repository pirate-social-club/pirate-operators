import type { Web2SetupInputs } from "./web2-setup.ts";
import type { SelectionInput } from "./web2-journal.ts";
import { bytes32, publicId } from "../../../packages/community/common.ts";
import { directoryInstanceId } from "../../../packages/community/shared-identity.ts";
import {
  parseWeb2ProfileDocument as parseProfile,
  web2ProfileDocument,
} from "../../../packages/community/web2-directory.ts";
import { validateWeb2Configuration } from "../../../packages/community/web2-config-manifest.ts";
import { preparePin } from "../../../packages/community/ipfs.ts";
import { prepareWeb2Registration } from "../../../packages/community/web2-registration-chain.ts";
import {
  assertDeployment,
  type HostedPolicy,
} from "../../../packages/community/hosted-enrollment.ts";
import {
  isWeb2Deployment,
  validateCommunityDeploymentProfile,
} from "../../../services/community-deployment-profile.ts";
import type { Address, Hex } from "viem";
import {
  canonical,
  CommunityError,
  exact,
  hashJson,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { address } from "../../../packages/community/manifest-core.ts";
import { ownerOnly } from "../../../packages/community/owner-policy.ts";
import { ownerAuthorizationTypedData, ownerAuthorizationRecord } from "../../../packages/community/owner-authorization-typed-data.ts";
import { validateOwnerAuthorization, requireAuthorizedOwner } from "../../../packages/community/owner-authorization.ts";
import { readWeb2Community } from "../../../packages/community/web2-directory-reader.ts";
import { parseWeb2ProfileDocument } from "../../../packages/community/web2-directory.ts";
import type { LinuxWeb2Draft } from "../../../packages/community-setup/linux-web2-profile.ts";
import {
  authenticateWeb2Enrollment,
  liveWeb2RegistrationAnchor,
  ownWeb2ChainAuthority,
  type Web2ChainAuthority,
  type Web2PrivatePracticeRevisionBinding,
} from "../../../deploy/linux/web2-profile-authority.ts";
import {
  configuredGrantSelection,
  publishingAttachment,
  requireGrantObservation,
} from "../../../deploy/linux/web2-publishing-attachment.ts";
import type {
  ManagedOwnerGrantPort,
  OwnerGrantScope,
  PublisherProofSigner,
  Web2PublishingAttachment,
} from "../../../deploy/linux/web2-operator-inputs.ts";
import {
  createPublishingRenewal,
  type Web2PublishingRenewal,
} from "./web2-publishing-renewal.ts";
import { unusableRead } from "./web2-activation-setup.ts";
import { createWeb2SigningJournal } from "./web2-signing-journal.ts";
import { web2Wire } from "./web2-journal.ts";

export interface Web2PublishingInputs {
  chain: Web2ChainAuthority;
  grants: ManagedOwnerGrantPort;
  renewal?: Web2PublishingRenewal;
  /** A long-lived first-install session must stop using inclusion after settlement. */
  initialSetupPending?(): Promise<boolean>;
  /** Whether setup recorded the registration before its block was safe. */
  registrationMayMove?(): Promise<boolean>;
  /** Optional request-scoped enrollment verifier used inside one attachment read. */
  authenticateEnrollment?(draft: LinuxWeb2Draft, initialSetup: boolean): Promise<unknown>;
  /** Optional dynamic rev >= 2 private-practice revision binding once
   * post-enrollment activation has written web2-private-practice-activation.json. */
  resolvePrivatePracticeRevision?(): Promise<
    (Web2PrivatePracticeRevisionBinding & {
      activation?: { digest: string; configurationSha256: Hex };
    }) | undefined
  >;
  activate?(
    attachment: Web2PublishingAttachment,
    draft: LinuxWeb2Draft,
  ): Promise<void | string>;
}
export type Web2PublishingView = ReturnType<
  Awaited<ReturnType<typeof createWeb2PublishingSetup>>["snapshot"]
>;

export async function createWeb2PublishingSetup(
  directory: string,
  input: {
    hostInstallationId?: string;
    publisher?: PublisherProofSigner;
    publishing?: Web2PublishingInputs;
    checkActivationAdmission?(): Promise<void>;
    activateRuntime?(
      attachment: Web2PublishingAttachment,
      activationDigest: string,
    ): Promise<void>;
    now(): number;
  },
) {
  const journal = await createWeb2SigningJournal(directory),
    chain = input.publishing
      ? ownWeb2ChainAuthority(input.publishing.chain)
      : null;
  const renewal = await createPublishingRenewal(
    journal,
    input.publishing?.renewal,
    chain?.deployment.directory,
    input.now,
    async (draft, j, practiceDigest) => {
      const c = await context(draft, j.selection.scope.ownerWallet, {
        renewal: { practiceDigest },
      });
      insist(
        canonical(c.scope) === canonical(j.selection.scope) &&
          c.selected.custodyBindingDigest === j.custodyBindingDigest,
        "web2_configured_grant_changed",
        409,
      );
      // Authenticate the expired original for identity only.
      await validateOwnerAuthorization(j.accepted, c.config, c.verification);
      insist(
        canonical(await input.publisher!.selected()) === canonical(c.selected),
        "publisher_custody_binding_changed",
        409,
      );
      return c;
    },
  );
  function snapshot(nowSeconds = input.now()) {
    const j = journal.value;
    if (!j) return null;
    insist(chain, "web2_publishing_authority_unavailable", 503);
    const typedData = web2Wire(
      ownerAuthorizationTypedData(j.authorization, {
        schema: "pirate.community-config/4",
        chainId: j.selection.scope.chainId,
        directory: chain.deployment.directory,
        communityId: j.selection.scope.communityId,
      }),
    );
    const successor = renewal.snapshot();
    return {
      // The authenticated admission reference remains service-side.
      selection: {
        grant: j.selection.grant,
        selectionDigest: j.selection.selectionDigest,
      },
      authorization: j.authorization,
      typedData,
      requestDigest: hashJson(typedData),
      live:
        nowSeconds >= j.authorization.validFrom &&
        nowSeconds < j.authorization.expiresAt,
      authorized: Boolean(j.accepted),
      grantAttached: Boolean(j.attachment),
      activationPending: Boolean(j.attachment) && j.attachmentPending,
      attached: Boolean(j.attachment) && !j.attachmentPending,
      pending: j.attachmentPending,
      ...(successor ? { renewal: successor } : {}),
    };
  }
  async function context(
    draft: LinuxWeb2Draft,
    ownerWallet: Address,
    options?: {
      skipInitialConfigRecheck?: boolean;
      renewal?: { practiceDigest: string | undefined };
    },
  ) {
    insist(
      chain && input.publisher && input.publishing && input.hostInstallationId,
      "web2_publishing_authority_unavailable",
      503,
    );
    // A pending revision may complete setup. Only the already applied,
    // signed activation observed by the host can participate in renewal.
    const resolveRevision = async () => {
      const resolved = await input.publishing?.resolvePrivatePracticeRevision?.();
      const revision = resolved ?? chain.privatePracticeRevision;
      if (options?.renewal) {
        const digest = options.renewal.practiceDigest;
        insist(
          digest === undefined
            ? revision === undefined
            : resolved?.activation?.digest === digest &&
                resolved.configurationRevision === 2,
          "web2_renewal_practice_changed",
          409,
        );
      }
      return { revision, activation: resolved?.activation };
    };
    const initialSetup = chain.initialSetup === true && !options?.renewal &&
      (!input.publishing.initialSetupPending || await input.publishing.initialSetupPending());
    const { revision: ppRev, activation } = await resolveRevision();
    const effectiveChain = ppRev
      ? ownWeb2ChainAuthority({ ...chain, privatePracticeRevision: ppRev })
      : chain;
    await (input.publishing.authenticateEnrollment
      ? input.publishing.authenticateEnrollment(draft, initialSetup)
      : authenticateWeb2Enrollment({ ...effectiveChain, initialSetup,
          registrationMayMove: (await input.publishing.registrationMayMove?.()) === true }, draft));
    const config = draft.configuration;
    insist(
      config.configurationRevision === 1 &&
        config.chainId === 6343 &&
        ownerOnly(config.policies.admission),
      "web2_first_song_configuration_required",
      409,
    );
    const selected = await input.publisher.selected();
    insist(
      selected.address === config.publisher &&
        selected.address !== config.controller,
      "web2_server_publisher_changed",
      409,
    );
    const scope: OwnerGrantScope = {
      schema: "pirate.web2-owner-grant-scope/1",
      enrollmentId: draft.enrollment.enrollmentId,
      installationId: config.installationId,
      hostInstallationId: input.hostInstallationId,
      deploymentDigest: hashJson(draft.deployment),
      communityId: config.communityId,
      origin: config.app.origin,
      controller: config.controller,
      ownerWallet,
      policy: config.policies.admission,
      chainId: 6343,
      postsContract: config.postsContract,
      publisher: config.publisher,
    };
    const zeroAddress = "0x0000000000000000000000000000000000000000";
    const currentConfiguration = async () => {
      const { revision: activePpRev, activation: current } = await resolveRevision();
      const initialRegistration = initialSetup
        ? await liveWeb2RegistrationAnchor(chain.client, draft)
        : undefined;
      const read = await readWeb2Community(
        chain.client,
        parseWeb2ProfileDocument(draft.deployment.directoryProfile),
        {
          now: chain.now,
          maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds,
        },
        chain.send,
        chain.cache,
        undefined,
        initialSetup ? "latest" : "safe",
        initialRegistration,
      );
      if (options?.renewal && activation)
        insist(
          current?.configurationSha256 === activation.configurationSha256 &&
            hashJson(read.config) === activation.configurationSha256,
          "web2_renewal_practice_changed",
          409,
        );
      if (read.eligibility.status !== "available") {
        throw unusableRead(read.eligibility, "web2_publishing_authority_unavailable");
      }
      const rev1 = read.history[0];
      const matches = activePpRev
        ? Boolean(
            rev1 &&
              canonical(rev1) === canonical(config) &&
              rev1.configurationRevision === 1 &&
              rev1.learningRecords === zeroAddress &&
              read.config.configurationRevision >= 2 &&
              (activePpRev.configurationRevision === undefined ||
                read.config.configurationRevision ===
                  activePpRev.configurationRevision) &&
              read.config.communityId === config.communityId &&
              read.config.controller === config.controller &&
              read.config.publisher === config.publisher &&
              read.config.operatorPayments === config.operatorPayments &&
              read.config.app.origin === config.app.origin &&
              read.config.postsContract === config.postsContract &&
              canonical(read.config.policies.admission) ===
                canonical(config.policies.admission) &&
              read.config.learningRecords.toLowerCase() ===
                activePpRev.learningContract.toLowerCase(),
          )
        : canonical(read.config) === canonical(config);
      insist(matches, "web2_first_song_configuration_changed", 409);
      return read.config;
    };
    if (!options?.skipInitialConfigRecheck) await currentConfiguration();
    const activeConfig = ppRev
      ? {
          ...config,
          configurationRevision: ppRev.configurationRevision ?? 2,
          learningRecords: ppRev.learningContract.toLowerCase() as Address,
        }
      : config;
    return {
      config: activeConfig,
      scope,
      selected,
      verification: {
        setup: initialSetup,
        client: chain.client,
        currentConfiguration,
        now: input.now,
        maxSafeBlockAgeSeconds: chain.maxSafeBlockAgeSeconds,
      },
    };
  }
  async function reselect(
    draft: LinuxWeb2Draft,
    options?: { skipIntermediateConfigRecheck?: boolean },
  ) {
    await journal.reload();
    const j = journal.value;
    insist(j, "web2_publishing_review_required", 409);
    const c = await context(draft, j.selection.scope.ownerWallet, {
      skipInitialConfigRecheck: options?.skipIntermediateConfigRecheck,
    });
    // A settled attachment already has a managed original. Preparing by
    // scope here could silently create a different selection after rotation.
    const settled = Boolean(j.attachment) && !j.attachmentPending;
    const grants = input.publishing!.grants;
    const selected = configuredGrantSelection(
      settled
        ? j.selection
        : await grants.prepare(structuredClone(c.scope), draft),
      c.scope,
    );
    insist(
      canonical(selected) === canonical(j.selection) &&
        j.custodyBindingDigest === c.selected.custodyBindingDigest,
      "web2_configured_grant_changed",
      409,
    );
    insist(
      j.authorization.schema === "pirate.owner-publishing-authorization/2" &&
        j.authorization.communityId === j.selection.grant.communityId &&
        j.authorization.ownerWallet === j.selection.grant.ownerWallet &&
        canonical(j.authorization.policy) ===
          canonical(j.selection.grant.policy) &&
        j.authorization.validFrom === j.selection.grant.validFrom &&
        j.authorization.expiresAt === j.selection.grant.expiresAt,
      "web2_original_authorization_changed",
      409,
    );
    let readback: ReturnType<typeof requireGrantObservation> | undefined;
    if (settled) {
      try {
        readback = requireGrantObservation(
          await grants.reconcile(selected.selectionDigest, draft),
          selected,
        );
      } catch (error) {
        if (error instanceof CommunityError && error.code === "managed_selection_changed")
          throw new CommunityError("web2_configured_grant_changed", 409);
        throw error;
      }
      insist(
        readback.state === "attached",
        "web2_managed_grant_admission_unavailable",
        503,
      );
    }
    if (!options?.skipIntermediateConfigRecheck)
      await c.verification.currentConfiguration();
    return { j, c, readback };
  }
  async function act(
    action: string,
    body: Record<string, unknown>,
    draft: LinuxWeb2Draft,
  ) {
    await journal.reload();
    if (
      action === "publishing-renewal-review" ||
      action === "publishing-renewal-prepare" ||
      action === "publishing-renewal-request" ||
      action === "publishing-renewal-attach" ||
      action === "publishing-renewal-reconcile" ||
      action === "publishing-renewal-authorize"
    )
      return renewal.act(action, body, draft);
    if (action === "publishing-prepare") {
      exact(body, ["ownerWallet", "rolesReviewed"]);
      insist(body.rolesReviewed === true, "web2_roles_review_required", 409);
      const ownerWallet = address(body.ownerWallet);
      const previous = journal.value;
      if (previous) {
        insist(
          previous.selection.scope.ownerWallet === ownerWallet,
          "web2_original_owner_nomination_changed",
          409,
        );
        await reselect(draft);
        return;
      }
      const c = await context(draft, ownerWallet),
        selection = configuredGrantSelection(
          await input.publishing!.grants.prepare(structuredClone(c.scope), draft),
          c.scope,
        ),
        grant = selection.grant;
      await c.verification.currentConfiguration();
      insist(
        canonical(await input.publisher!.selected()) === canonical(c.selected),
        "publisher_custody_binding_changed",
        409,
      );
      insist(
        input.now() >= grant.validFrom && input.now() < grant.expiresAt,
        "owner_grant_outside_window",
        403,
      );
      await journal.save({
        schema: "pirate.web2-signing-sidecar/1",
        selection,
        custodyBindingDigest: c.selected.custodyBindingDigest,
        authorization: {
          schema: "pirate.owner-publishing-authorization/2",
          communityId: grant.communityId,
          ownerWallet: grant.ownerWallet,
          policy: grant.policy,
          validFrom: grant.validFrom,
          expiresAt: grant.expiresAt,
        },
        accepted: null,
        attachmentPending: false,
        attachment: null,
      });
      return;
    }
    // Reject replacement bytes before any provider interaction.
    const saved = journal.value;
    insist(saved, "web2_publishing_review_required", 409);
    if (action === "publishing-authorize") {
      exact(body, ["signature", "requestDigest", "reviewed"]);
      insist(
        body.reviewed === true &&
          body.requestDigest === snapshot()!.requestDigest,
        "web2_owner_review_changed",
        409,
      );
      if (saved.accepted)
        insist(
          body.signature === saved.accepted.signature,
          "web2_original_authorization_changed",
          409,
        );
    } else exact(body, []);
    const { j, c, readback } = await reselect(draft);
    if (action === "publishing-authorize") {
      if (!j.accepted) {
        const accepted=ownerAuthorizationRecord({authorization:j.authorization,signature:body.signature});
        await requireAuthorizedOwner(accepted,c.config,j.authorization.ownerWallet,undefined,c.verification);
        await journal.save({ ...j, accepted });
      }
      return;
    }
    insist(
      action === "publishing-attach" || action === "publishing-reconcile",
      "unknown_web2_action",
      404,
    );
    const port = input.publishing!.grants;
    if (!j.accepted) {
      await port.reconcile(j.selection.selectionDigest, draft);
      return;
    }
    await validateOwnerAuthorization(j.accepted, c.config, c.verification);
    if (port.deliver) await port.deliver(j.accepted, draft);
    // Retain before attach. After an unknown reply, reconcile the original
    // before any retry. The configured service owns its idempotency/admission.
    let observation = readback ?? requireGrantObservation(
      await port.reconcile(j.selection.selectionDigest, draft),
      j.selection,
    );
    if (action === "publishing-attach" && observation.state === "absent") {
      await requireAuthorizedOwner(j.accepted,c.config,j.authorization.ownerWallet,undefined,c.verification);
      // Before issuing a new managed grant attach on an already-installed
      // community, check that enough host admission remains to restart and
      // verify capabilities. Pre-install attachment has no running service.
      await input.checkActivationAdmission?.();
      await journal.save({ ...j, attachmentPending: true });
      insist(
        input.now() >= j.authorization.validFrom &&
          input.now() < j.authorization.expiresAt,
        "owner_authorization_outside_window",
        403,
      );
      try {
        observation = requireGrantObservation(
          await port.attach(j.selection.selectionDigest, draft),
          j.selection,
        );
      } catch (error) {
        if (error instanceof CommunityError) throw error;
        throw new CommunityError(
          "web2_managed_grant_admission_unavailable",
          503,
        );
      }
    }
    if(observation.state === "absent") {
      // Authenticated absence releases only the pending-attempt hold. It never
      // replaces the selected grant, accepted bytes or signed window.
      await journal.save({...j,attachmentPending:false});
      return;
    }
    insist(
      observation.state === "attached",
      "web2_managed_grant_admission_unavailable",
      503,
    );
    await validateOwnerAuthorization(j.accepted, c.config, c.verification);
    const original = {
      schema: "pirate.web2-publishing-attachment/1" as const,
      selection: j.selection,
      authorization: j.accepted,
      custodyBindingDigest: j.custodyBindingDigest,
    };
    const attachment = publishingAttachment({
      ...original,
      digest: hashJson(original),
    });
    // Persist the confirmed managed grant attachment before fallible local
    // activation signing/writing or runtime restart so grantAttached stays
    // truthful if either local step fails.
    await journal.save({ ...j, attachmentPending: true, attachment });
    const activationDigest = await input.publishing?.activate?.(attachment, draft);
    try {
      await input.activateRuntime?.(attachment, activationDigest ?? attachment.digest);
    } catch (error) {
      if (
        error instanceof CommunityError &&
        error.code === "web2_host_admission_buffer_insufficient"
      ) {
        throw new CommunityError(
          "web2_publishing_attached_admission_insufficient",
          409,
        );
      }
      throw error;
    }
    await journal.save({ ...j, attachmentPending: false, attachment });
  }
  return {
    snapshot,
    act,
    confirmedRenewal: renewal.confirmed,
    async assertReselectionAvailable() {
      // An interrupted intent write or another reader can leave the view stale.
      await journal.reload();
      insist(
        !journal.value?.attachmentPending && !(await renewal.reload()),
        "web2_reselection_unavailable",
        409,
      );
    },
    async attachment(draft: LinuxWeb2Draft): Promise<Web2PublishingAttachment> {
      const { j, c, readback } = await reselect(draft, {
        skipIntermediateConfigRecheck: true,
      });
      insist(
        j.attachment && j.accepted,
        "web2_publishing_attachment_required",
        409,
      );
      const observation = readback ?? requireGrantObservation(
        await input.publishing!.grants.reconcile(j.selection.selectionDigest, draft),
        j.selection,
      );
      insist(
        observation.state === "attached",
        "web2_managed_grant_admission_unavailable",
        503,
      );
      await requireAuthorizedOwner(j.accepted,c.config,j.authorization.ownerWallet,undefined,c.verification);
      return publishingAttachment(j.attachment);
    },
  };
}

/** Revision 1 is the approved first-song policy. The registrar publishes it
 * during registration; no controller configuration transaction is invented. */
export async function prepareWeb2WizardRegistration(
  policy: HostedPolicy,
  configuration: Web2SetupInputs["configuration"],
  template: Web2SetupInputs["deployment"],
  selected: SelectionInput,
  preassignedCommunityKey?: Hex,
  reservedInstallationId?: Hex,
  memberOrigins?: string[],
) {
  const communityKey =
      preassignedCommunityKey !== undefined
        ? bytes32(preassignedCommunityKey.toLowerCase())
        : publicId(),
    installationId = reservedInstallationId === undefined ? publicId() : bytes32(reservedInstallationId);
  const profile = parseProfile({
    ...policy.deployment,
    deploymentBlock: String(policy.deployment.deploymentBlock),
    communityKey,
    installationId,
    communityId: directoryInstanceId(policy.deployment.chainId, communityKey),
  });
  const config = validateWeb2Configuration(
    {
      schema: "pirate.community-config/4",
      chainId: profile.chainId,
      directory: profile.directory,
      communityKey,
      communityId: profile.communityId,
      installationId,
      controller: selected.controller,
      publisher: selected.publisher,
      configurationRevision: 1,
      postsContract: template.posts.address,
      operatorPayments: configuration.operatorPayments,
      learningRecords: "0x0000000000000000000000000000000000000000",
      app: { label: selected.name, origin: selected.origin, ...(memberOrigins && { memberOrigins }) },
      feed: {
        signingKeyId: configuration.signingKeyId,
        endpoint: selected.origin + "/api/feed",
      },
      policies: configuration.policies,
      publisherRevocations: [],
    },
    profile,
  );
  const pin = await preparePin(
    new TextEncoder().encode(canonical(config)),
    "application/json",
  );
  const plan = prepareWeb2Registration(
    profile,
    config,
    pin.uri,
    policy.registrar,
    BigInt(policy.registrarRevision),
  );
  assertDeployment(policy, plan);
  const deployment = validateCommunityDeploymentProfile({
    ...template,
    schema: "pirate.community-deployment/2",
    name: selected.name,
    origin: selected.origin,
    planId: plan.commitment.slice(2),
    directoryProfile: web2ProfileDocument(profile),
  });
  insist(isWeb2Deployment(deployment), "web2_deployment_required");
  return { plan, deployment };
}
