/** Simplified single-issuer first publishing grant wire and verification helpers.
 * Uses one scoped serviceTrust, one fixed ten-year term, and fixed service-wide
 * limits. No out-of-band multi-key Allocation ceremony is required. */
import type { Hex } from "viem";
import { hashJson, canonical, exact, insist, object } from "../../packages/community/common.ts";
import { signingWire } from "../../apps/community-wizard/src/web2-moss-window.ts";
import { ownerAuthorizationTypedData } from "../../packages/community/owner-authorization-typed-data.ts";
import { assertDeployment, parsePlan, parsePolicyDocument, policyHash } from "../../packages/community/hosted-enrollment.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import {
  authenticatedManagedRegistration,
  managedDigest,
  managedGrantScope,
  selectionFor,
  type ManagedPublishingConfiguration,
  type ManagedPublishingRegistration,
} from "../../packages/release/managed-publishing-admission.ts";
import {
  ownerGrantDigest,
  requireOwnerGrantTime,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import type { AttendedReceiver } from "../../deploy/linux/web2-attended-import.ts";
import type { InstalledWeb2ManagedServiceInputs } from "../../deploy/linux/web2-managed-service-inputs.ts";
import { CENTRAL_FIXED_GRANT_LIMITS, CENTRAL_TEN_YEAR_SECONDS, selectedNetwork } from "../network.ts";
import { verifyRecord, type SignedRecord, type TrustAnchor } from "../record-signing.ts";

function checkedSelection(value: unknown, expectedScope: ReturnType<typeof managedGrantScope>) {
  const row = object(value);
  exact(row, ["schema", "admissionReference", "scope", "grant", "selectionDigest"]);
  insist(
    row.schema === "pirate.web2-configured-owner-grant/1" &&
      typeof row.admissionReference === "string" &&
      row.admissionReference.length > 0 &&
      row.admissionReference.length <= 160,
    "managed_grant_selection_invalid",
    409,
  );
  const grant = validateOwnerGrant(row.grant);
  const scope = managedGrantScope(row.scope);
  insist(canonical(scope) === canonical(expectedScope), "managed_grant_scope_changed", 409);
  const { selectionDigest, ...body } = row;
  insist(selectionDigest === hashJson(body), "managed_grant_selection_invalid", 409);
  return {
    schema: "pirate.web2-configured-owner-grant/1" as const,
    admissionReference: row.admissionReference,
    scope,
    grant,
    selectionDigest: selectionDigest as Hex,
  };
}

export function verifyInstalledManagedInputs(
  record: SignedRecord<InstalledWeb2ManagedServiceInputs>,
  trust: TrustAnchor,
  expectedInstallationId: string,
) {
  const body = verifyRecord(structuredClone(record), structuredClone(trust));
  exact(object(body), [
    "schema",
    "installationId",
    "serviceTrust",
    "registration",
    "publisherPolicy",
    ...(Object.hasOwn(body, "collector") ? ["collector"] : []),
    ...(Object.hasOwn(body, "managedProfileHash") ? ["managedProfileHash"] : []),
    ...(Object.hasOwn(body, "managedProfileGeneration") ? ["managedProfileGeneration"] : []),
  ]);
  if (Object.hasOwn(body, "managedProfileHash")) {
    insist(
      typeof body.managedProfileHash === "string" && /^0x[0-9a-f]{64}$/.test(body.managedProfileHash),
      "managed_installed_profile_hash_invalid",
      409,
    );
  }
  if (Object.hasOwn(body, "managedProfileGeneration")) {
    insist(
      body.managedProfileHash &&
        Number.isSafeInteger(body.managedProfileGeneration) &&
        body.managedProfileGeneration! > 0,
      "managed_installed_profile_generation_invalid",
      409,
    );
  }
  exact(object(body.serviceTrust), ["keyId", "spki"]);
  insist(body.schema === "pirate.linux-web2-managed-service-inputs/1", "managed_installed_inputs_unavailable", 503);
  const r = authenticatedManagedRegistration(body.registration, body.serviceTrust);
  const policy = parsePolicyDocument(body.publisherPolicy);
  insist(
    body.installationId === r.scope.hostInstallationId &&
      body.installationId === expectedInstallationId &&
      policy.deployment.chainId === 6343 &&
      policy.deployment.directory === r.deployment.directoryProfile.directory &&
      policy.deployment.directoryCodeHash === r.deployment.directoryProfile.directoryCodeHash &&
      policy.deployment.directoryAbiSha256 === r.deployment.directoryProfile.directoryAbiSha256 &&
      policy.deployment.sourceCommit === r.deployment.directoryProfile.sourceCommit &&
      String(policy.deployment.deploymentBlock) === r.deployment.directoryProfile.deploymentBlock,
    "managed_installed_binding_changed",
    409,
  );
  return { body, r, policy };
}

type Registration = ManagedPublishingRegistration;

export interface GrantTerms extends Pick<
  Registration,
  "scope" | "deployment" | "configurationSha256" | "custody" | "credential" | "moderation"
> {
  schema: "pirate.publishing-grant-terms/1";
  network: string;
  transactionHash: Hex;
  policyHash: Hex;
  planDigest: string;
  validFrom: number;
  expiresAt: number;
  limits: Registration["grant"]["limits"];
  journal: ManagedPublishingConfiguration["journal"];
  managedProfileHash: Hex;
  serviceTrust: TrustAnchor;
  collector?: InstalledWeb2ManagedServiceInputs["collector"];
}

export interface GrantOffer {
  selection: ReturnType<typeof selectionFor>;
  commitment: Hex;
  requestDigest: Hex;
}

export interface Delivery {
  packet: {
    commitment: Hex;
    initialized: Hex;
    record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  };
  sealDigest: Hex;
}

export function assertTenYearTerm(validFrom: number, expiresAt: number) {
  insist(
    Number.isSafeInteger(validFrom) &&
      Number.isSafeInteger(expiresAt) &&
      validFrom > 0 &&
      expiresAt - validFrom === CENTRAL_TEN_YEAR_SECONDS,
    "grant_window_term_invalid",
    409,
  );
}

export function assertFixedLimits(limits: Registration["grant"]["limits"]) {
  insist(
    canonical(limits) === canonical(CENTRAL_FIXED_GRANT_LIMITS),
    "grant_limits_invalid",
    409,
  );
}

export function consentFor({ scope, validFrom, expiresAt, deployment }: Pick<GrantTerms, "scope" | "validFrom" | "expiresAt" | "deployment">) {
  assertTenYearTerm(validFrom, expiresAt);
  const { communityId, ownerWallet, policy, chainId } = scope;
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId,
    ownerWallet,
    policy,
    validFrom,
    expiresAt,
  };
  const typed = ownerAuthorizationTypedData(authorization, {
    schema: "pirate.community-config/4",
    communityId,
    chainId,
    directory: deployment.directoryProfile.directory,
  });
  return { authorization, requestDigest: hashJson(signingWire(typed)) };
}

export function registrationFor(
  terms: GrantTerms,
  original: Registration["registrationOriginal"],
  now = Math.floor(Date.now() / 1000),
): Registration {
  exact(object(terms), [
    "schema", "network", "scope", "deployment", "configurationSha256", "custody", "credential", "moderation",
    "transactionHash", "policyHash", "planDigest", "validFrom", "expiresAt", "limits", "journal",
    "managedProfileHash", "serviceTrust", ...(Object.hasOwn(terms, "collector") ? ["collector"] : []),
  ]);
  const network = selectedNetwork(terms.network);
  const scope = managedGrantScope(terms.scope);
  assertTenYearTerm(terms.validFrom, terms.expiresAt);
  assertFixedLimits(terms.limits);
  insist(
    terms.schema === "pirate.publishing-grant-terms/1" &&
      scope.chainId === network.chainId &&
      terms.planDigest.length === 64 && /^[0-9a-f]{64}$/.test(terms.planDigest) &&
      scope.ownerWallet === scope.controller &&
      scope.publisher !== scope.controller &&
      catalogOwner(scope.policy) &&
      terms.transactionHash === original.transactionHash &&
      scope.deploymentDigest === hashJson(terms.deployment) &&
      scope.communityId === terms.deployment.directoryProfile.communityId &&
      scope.installationId === terms.deployment.directoryProfile.installationId &&
      scope.origin === terms.deployment.origin &&
      scope.postsContract === terms.deployment.posts.address,
    "grant_terms_changed",
    409,
  );
  const custody = {
    keyReference: "publisher",
    generation: 1,
    installationId: scope.hostInstallationId,
    publisher: scope.publisher,
  };
  insist(
    canonical(terms.custody) === canonical({ ...custody, custodyBindingDigest: hashJson(custody) }) &&
      terms.credential.keyReference === "service-auth" &&
      terms.credential.generation === 1,
    "grant_role_changed",
    409,
  );
  managedDigest(terms.managedProfileHash);
  const unsignedGrant: Omit<OwnerBudgetGrant, "sha256"> = {
    schema: "pirate.owner-publishing-grant/1",
    communityId: scope.communityId,
    communityOrigin: scope.origin,
    ownerWallet: scope.ownerWallet,
    policy: scope.policy,
    destination: {
      chainId: scope.chainId,
      postsContract: scope.postsContract,
      publisher: scope.publisher,
    },
    validFrom: terms.validFrom,
    expiresAt: terms.expiresAt,
    limits: terms.limits,
  };
  const grant = validateOwnerGrant({
    ...unsignedGrant,
    sha256: ownerGrantDigest(unsignedGrant as OwnerBudgetGrant),
  });
  requireOwnerGrantTime(grant, now);
  return {
    schema: "pirate.managed-publishing-registration/1",
    issuerKeyId: terms.serviceTrust.keyId,
    admissionReference: "initial:" + hashJson(terms),
    serviceOrigin: terms.deployment.managedOrigin,
    scope,
    grant,
    deployment: terms.deployment,
    configurationSha256: terms.configurationSha256,
    registrationOriginal: original,
    custody: terms.custody,
    credential: terms.credential,
    moderation: terms.moderation,
  };
}

/** Verify the offer returned by POST /v1/publishing-grants/offer directly
 * against the host's pinned terms and reviewed ten-year window. Refuses any
 * shorter actual grant even if advertised settings were longer. */
export function checkedOffer(
  value: unknown,
  expected: GrantTerms,
  now = Math.floor(Date.now() / 1000),
) {
  assertTenYearTerm(expected.validFrom, expected.expiresAt);
  assertFixedLimits(expected.limits);
  const offer = object(value);
  exact(offer, ["selection", "commitment", "requestDigest"]);
  const selection = checkedSelection(
    offer.selection,
    managedGrantScope(expected.scope),
  );
  const { grant } = selection;
  const commitment = hashJson(expected);
  assertTenYearTerm(grant.validFrom, grant.expiresAt);
  insist(
    offer.commitment === commitment &&
      selection.admissionReference === "initial:" + commitment &&
      offer.requestDigest === consentFor(expected).requestDigest &&
      grant.validFrom === expected.validFrom &&
      grant.expiresAt === expected.expiresAt &&
      !grant.earlySupersession &&
      canonical(grant.limits) === canonical(expected.limits),
    "grant_offer_changed",
    409,
  );
  requireOwnerGrantTime(grant, now);
  return selection;
}

/** Verify the sealed delivery returned by POST /v1/publishing-grants/deliver
 * under the single scoped serviceTrust and exact ten-year reviewed term. */
export function checkedDelivery(
  delivery: Delivery,
  expected: GrantTerms,
  now = Math.floor(Date.now() / 1000),
): Omit<AttendedReceiver, "managedInputsFile"> {
  assertTenYearTerm(expected.validFrom, expected.expiresAt);
  assertFixedLimits(expected.limits);
  exact(object(delivery), ["packet", "sealDigest"]);
  const { packet, sealDigest } = delivery;
  exact(object(packet), ["commitment", "initialized", "record"]);
  exact(object(packet.record), ["schema", "keyId", "body", "signature"]);
  const { serviceTrust, scope, credential, planDigest, transactionHash } = expected;
  const installationId = scope.hostInstallationId;
  // Single scoped service issuer signs both outer InstalledWeb2ManagedServiceInputs
  // and inner ManagedPublishingRegistration.
  const { body, r, policy } = verifyInstalledManagedInputs(
    packet.record,
    serviceTrust,
    installationId,
  );
  assertTenYearTerm(r.grant.validFrom, r.grant.expiresAt);
  insist(
    r.grant.validFrom === expected.validFrom && r.grant.expiresAt === expected.expiresAt,
    "grant_window_term_invalid",
    409,
  );
  requireOwnerGrantTime(r.grant, now);
  const plan = parsePlan(r.registrationOriginal.plan);
  assertDeployment(policy, plan);
  insist(
    hashJson(plan.config) === expected.configurationSha256 &&
      plan.config.communityId === scope.communityId &&
      plan.config.installationId === scope.installationId &&
      plan.config.controller === scope.controller &&
      plan.config.publisher === scope.publisher &&
      plan.config.app.origin === scope.origin &&
      plan.config.postsContract === scope.postsContract &&
      canonical(plan.config.policies.admission) === canonical(scope.policy),
    "grant_original_changed",
    409,
  );
  insist(
    hashJson(packet) === managedDigest(sealDigest) &&
      packet.commitment === hashJson(expected) &&
      packet.initialized === hashJson({ journal: expected.journal, registration: body.registration }) &&
      policyHash(policy) === expected.policyHash &&
      canonical(body.serviceTrust) === canonical(serviceTrust) &&
      body.managedProfileGeneration === 1 &&
      body.managedProfileHash === expected.managedProfileHash &&
      canonical(body.collector ?? null) === canonical(expected.collector ?? null) &&
      canonical(r) === canonical(registrationFor(expected, r.registrationOriginal, now)),
    "grant_delivery_changed",
    409,
  );
  return {
    schema: "pirate.attended-managed-import/1",
    inputsTrust: serviceTrust,
    installationId,
    planDigest,
    registrationHash: transactionHash,
    credential,
    sealDigest,
  };
}

export function verifyDeliveryReceipt(
  receipt: unknown,
  delivery: Delivery,
  receiver: AttendedReceiver,
  pin: Hex,
) {
  const { packet, sealDigest } = delivery;
  insist(
    hashJson(receiver) === pin &&
      sealDigest === receiver.sealDigest &&
      hashJson(packet) === sealDigest &&
      canonical(receipt) ===
        canonical({
          commitment: packet.commitment,
          sealDigest,
          handbackDigest: pin,
          recordDigest: hashJson(packet.record),
          credentialDigest: hashJson(receiver.credential),
        }),
    "grant_receipt_changed",
    409,
  );
}
