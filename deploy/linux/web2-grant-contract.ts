/** Host-side first publishing grant wire contract and verification.
 * Uses one pinned service issuer (serviceTrust === inputsTrust), separate
 * validated InstalledWeb2ManagedServiceInputs and ManagedPublishingRegistration
 * records, an exact 315,360,000-second ten-year term matched to review, and
 * no out-of-band Allocation file or central/* imports. */
import type { Hex } from "viem";
import { canonical, exact, hashJson, insist, object } from "../../packages/community/common.ts";
import { assertDeployment, parsePlan, policyHash, type HostedPolicy } from "../../packages/community/hosted-enrollment.ts";
import {
  ownerAuthorizationTypedData,
  type OwnerAuthorization,
} from "../../packages/community/owner-authorization-typed-data.ts";
import { catalogOwner } from "../../packages/community/owner-policy.ts";
import {
  managedDigest,
  managedGrantScope,
  selectionFor,
  type ManagedPublishingRegistration,
} from "../../packages/release/managed-publishing-admission.ts";
import {
  requireOwnerGrantTime,
  validateOwnerGrant,
  type OwnerBudgetGrant,
} from "../../packages/release/owner-grant.ts";
import type { SignedRecord, TrustAnchor } from "./installed-records.ts";
import type { AttendedReceiver } from "./web2-attended-import.ts";
import { TEN_YEAR_OWNER_WINDOW_SECONDS } from "./web2-host-provision.ts";
import {
  authenticateInstalledWeb2ManagedServiceInputs,
  type InstalledWeb2ManagedServiceInputs,
} from "./web2-managed-service-inputs.ts";
import { web2NetworkByChainId } from "./web2-network-profile.ts";
import type { ConfiguredGrantSelection } from "./web2-operator-inputs.ts";
import { configuredGrantSelection } from "./web2-publishing-attachment.ts";
import type { CollectorSelection } from "../../packages/recognition/collector-channel.ts";

export { TEN_YEAR_OWNER_WINDOW_SECONDS };

export interface ReviewedPublishingWindow {
  validFrom: number;
  expiresAt: number;
}

export interface GrantOffer {
  selection: ConfiguredGrantSelection;
  commitment: Hex;
  requestDigest: Hex;
}

export interface GrantDelivery {
  packet: {
    commitment: Hex;
    initialized: Hex;
    record: SignedRecord<InstalledWeb2ManagedServiceInputs>;
  };
  sealDigest: Hex;
}

export interface ExpectedFirstGrant {
  scope: ManagedPublishingRegistration["scope"];
  deployment: ManagedPublishingRegistration["deployment"];
  configurationSha256: Hex;
  transactionHash: Hex;
  policyHash: Hex;
  planDigest: string;
  custody: ManagedPublishingRegistration["custody"];
  credential: ManagedPublishingRegistration["credential"];
  serviceTrust: TrustAnchor;
  reviewedWindow: ReviewedPublishingWindow;
  expectCollector: boolean;
}

const signingWire = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (_key, item) =>
      typeof item === "bigint" ? String(item) : item,
    ),
  );

/** Require an active, exact ten-year (315,360,000-second) publishing term. */
export function assertTenYearPublishingWindow(
  window: ReviewedPublishingWindow,
  nowSeconds = Math.floor(Date.now() / 1000),
): ReviewedPublishingWindow {
  const row = object(window);
  const validFrom = row.validFrom;
  const expiresAt = row.expiresAt;
  insist(
    typeof validFrom === "number" &&
      Number.isSafeInteger(validFrom) &&
      validFrom > 0 &&
      typeof expiresAt === "number" &&
      Number.isSafeInteger(expiresAt) &&
      expiresAt > validFrom &&
      expiresAt - validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS,
    "grant_window_invalid",
    409,
  );
  insist(
    Number.isSafeInteger(nowSeconds) && nowSeconds >= validFrom && nowSeconds < expiresAt,
    "owner_grant_outside_window",
    409,
  );
  return { validFrom, expiresAt };
}

export function consentForSelection(
  selection: ConfiguredGrantSelection,
  directory: `0x${string}`,
): {
  authorization: OwnerAuthorization;
  requestDigest: Hex;
} {
  const scope = managedGrantScope(selection.scope);
  web2NetworkByChainId(scope.chainId);
  const authorization: OwnerAuthorization = {
    schema: "pirate.owner-publishing-authorization/2",
    communityId: scope.communityId,
    ownerWallet: scope.ownerWallet,
    policy: scope.policy,
    validFrom: selection.grant.validFrom,
    expiresAt: selection.grant.expiresAt,
  };
  const typed = ownerAuthorizationTypedData(authorization, {
    schema: "pirate.community-config/4",
    communityId: scope.communityId,
    chainId: scope.chainId,
    directory,
  });
  return { authorization, requestDigest: hashJson(signingWire(typed)) };
}

/** Validate a /v1/publishing-grants/offer reply directly against host-pinned
 * installation identity and the reviewed ten-year window without an Allocation file. */
export function checkedFirstGrantOffer(
  raw: unknown,
  expected: ExpectedFirstGrant,
  nowSeconds?: number,
): GrantOffer {
  const offer = object(raw);
  exact(offer, ["selection", "commitment", "requestDigest"]);
  const commitment = managedDigest(offer.commitment);
  const requestDigest = managedDigest(offer.requestDigest);
  const scope = managedGrantScope(expected.scope);
  web2NetworkByChainId(scope.chainId);
  const reviewed = assertTenYearPublishingWindow(expected.reviewedWindow, nowSeconds);

  const selection = configuredGrantSelection(
    offer.selection as ConfiguredGrantSelection,
    scope,
  );
  const grant: OwnerBudgetGrant = validateOwnerGrant(selection.grant);
  const expectedConsent = consentForSelection(
    selection,
    expected.deployment.directoryProfile.directory,
  );
  insist(
    selection.admissionReference === "initial:" + commitment &&
      requestDigest === expectedConsent.requestDigest &&
      !grant.earlySupersession &&
      grant.validFrom === reviewed.validFrom &&
      grant.expiresAt === reviewed.expiresAt &&
      grant.expiresAt - grant.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
      canonical(selection.scope) === canonical(scope) &&
      catalogOwner(scope.policy),
    "grant_offer_changed",
    409,
  );
  assertTenYearPublishingWindow(grant, nowSeconds);
  requireOwnerGrantTime(grant, nowSeconds);
  return { selection, commitment, requestDigest };
}

/** Validate a /v1/publishing-grants/deliver reply using the single pinned
 * serviceTrust across both outer InstalledWeb2ManagedServiceInputs and inner
 * ManagedPublishingRegistration records, enforcing the exact ten-year term
 * and bound host credential digest. */
export function checkedFirstGrantDelivery(
  raw: unknown,
  offer: GrantOffer,
  expected: ExpectedFirstGrant,
  expectedPolicy: HostedPolicy,
  nowSeconds?: number,
): Omit<AttendedReceiver, "managedInputsFile"> {
  const delivery = object(raw);
  exact(delivery, ["packet", "sealDigest"]);
  const packet = object(delivery.packet);
  exact(packet, ["commitment", "initialized", "record"]);
  const commitment = managedDigest(packet.commitment);
  managedDigest(packet.initialized);
  const sealDigest = managedDigest(delivery.sealDigest);
  exact(object(packet.record), ["schema", "keyId", "body", "signature"]);

  const scope = managedGrantScope(expected.scope);
  web2NetworkByChainId(scope.chainId);
  const reviewed = assertTenYearPublishingWindow(expected.reviewedWindow, nowSeconds);

  insist(
    hashJson(packet) === sealDigest && commitment === offer.commitment,
    "grant_delivery_changed",
    409,
  );

  const record = packet.record as SignedRecord<InstalledWeb2ManagedServiceInputs>;
  const { body, r, policy } = authenticateInstalledWeb2ManagedServiceInputs(
    record,
    expected.serviceTrust,
    scope.hostInstallationId,
  );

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
      canonical(plan.config.policies.admission) === canonical(scope.policy) &&
      policyHash(policy) === policyHash(expectedPolicy) &&
      policyHash(policy) === expected.policyHash,
    "grant_original_changed",
    409,
  );

  const deliveredSelection = selectionFor(r);
  insist(
    canonical(body.serviceTrust) === canonical(expected.serviceTrust) &&
      body.managedProfileGeneration === 1 &&
      typeof body.managedProfileHash === "string" &&
      Boolean(managedDigest(body.managedProfileHash)) &&
      Object.hasOwn(body, "collector") === expected.expectCollector &&
      r.admissionReference === offer.selection.admissionReference &&
      r.registrationOriginal.transactionHash === expected.transactionHash &&
      canonical(r.scope) === canonical(scope) &&
      canonical(r.deployment) === canonical(expected.deployment) &&
      r.configurationSha256 === expected.configurationSha256 &&
      canonical(r.custody) === canonical(expected.custody) &&
      canonical(r.credential) === canonical(expected.credential) &&
      !r.grant.earlySupersession &&
      r.grant.validFrom === reviewed.validFrom &&
      r.grant.expiresAt === reviewed.expiresAt &&
      r.grant.expiresAt - r.grant.validFrom === TEN_YEAR_OWNER_WINDOW_SECONDS &&
      canonical(r.grant) === canonical(offer.selection.grant) &&
      canonical(deliveredSelection) === canonical(offer.selection),
    "grant_delivery_changed",
    409,
  );
  assertTenYearPublishingWindow(r.grant, nowSeconds);
  requireOwnerGrantTime(r.grant, nowSeconds);

  return {
    schema: "pirate.attended-managed-import/1",
    inputsTrust: expected.serviceTrust,
    installationId: scope.hostInstallationId,
    planDigest: expected.planDigest,
    registrationHash: expected.transactionHash,
    credential: expected.credential,
    sealDigest,
  };
}

export function verifyFirstGrantDeliveryReceipt(
  receipt: unknown,
  delivery: GrantDelivery,
  receiver: AttendedReceiver,
  pin: Hex,
): void {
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
