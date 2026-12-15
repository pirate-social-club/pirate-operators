import {
  bytes32,
  canonical,
  exact,
  hashJson,
  insist,
  object,
} from "../../../packages/community/common.ts";
import { address } from "../../../packages/community/manifest-core.ts";
import { ownerAuthorizationTypedData } from "../../../packages/community/owner-authorization-typed-data.ts";
import {
  isValidGrantWindowOrder,
  validateOwnerGrant,
  requireOwnerGrantTime,
  type OwnerBudgetGrant,
} from "../../../packages/release/owner-grant.ts";
import type { Web2Snapshot, Web2WizardView } from "./web2-api.ts";
import { signingWire } from "./web2-moss-window.ts";

const changed = "web2_renewal_review_changed";

function authorization({
  communityId,
  ownerWallet,
  policy,
  validFrom,
  expiresAt,
}: OwnerBudgetGrant) {
  return {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId,
    ownerWallet,
    policy,
    validFrom,
    expiresAt,
  };
}

// Run on the explicit sign click, using the pending view and its immediate
// request reply. The controller signs for the separately nominated owner.
export function renewalApproval(
  reviewed: Web2WizardView,
  reply: Web2Snapshot["view"],
  now: number,
) {
  const { selection, publishing, policy } = reviewed;
  const renewal = publishing?.renewal,
    offer = reply.renewalConsent;
  insist(
    selection &&
      publishing?.attached === true &&
      publishing.authorized === true &&
      renewal?.state === "pending" &&
      offer &&
      !reply.renewalRetry &&
      Number.isSafeInteger(reviewed.revision) &&
      reply.revision === reviewed.revision + 1 &&
      canonical(reply.selection) === canonical(selection) &&
      canonical(reply.policy) === canonical(policy) &&
      canonical(reply.publishing) === canonical(publishing),
    changed,
  );
  const grant = validateOwnerGrant(renewal.selection.grant),
    old = validateOwnerGrant(publishing.selection.grant);
  const expectedController = address(selection.controller);
  insist(
    Number.isSafeInteger(now) &&
      grant.communityId === selection.communityId &&
      grant.communityOrigin === selection.origin &&
      grant.ownerWallet === old.ownerWallet &&
      old.communityId === selection.communityId &&
      old.communityOrigin === selection.origin &&
      grant.destination.chainId === policy.chainId &&
      grant.destination.publisher === selection.publisher &&
      canonical(grant.destination) === canonical(old.destination) &&
      canonical(grant.policy) === canonical(old.policy) &&
      isValidGrantWindowOrder(old, grant) &&
      canonical(authorization(old)) === canonical(publishing.authorization),
    changed,
  );
  requireOwnerGrantTime(grant, now);
  const config = {
    schema: "pirate.community-config/4" as const,
    chainId: policy.chainId,
    communityId: selection.communityId,
    directory: address(
      object(object(publishing.typedData).domain).verifyingContract,
    ),
  };
  const previous = signingWire(
    ownerAuthorizationTypedData(authorization(old), config),
  );
  insist(
    canonical(previous) === canonical(publishing.typedData) &&
      hashJson(previous) === publishing.requestDigest,
    changed,
  );
  const data = ownerAuthorizationTypedData(authorization(grant), config);
  const typedData = signingWire(data);
  const reviewDigest = bytes32(renewal.reviewDigest),
    selectionDigest = bytes32(renewal.selection.selectionDigest);
  // The server binds the reviewed selection and its limits. The wallet
  // protocol hashes only the EIP-712 data in its JSON representation.
  const requestDigest = hashJson({ reviewDigest, selectionDigest, typedData });
  exact(object(offer), [
    "reviewDigest",
    "selectionDigest",
    "requestDigest",
    "authorized",
    ...(offer.authorized ? [] : ["typedData"]),
  ]);
  insist(
    selectionDigest !== bytes32(publishing.selection.selectionDigest) &&
      typeof offer.authorized === "boolean" &&
      offer.authorized === (renewal.authorized ?? false) &&
      offer.reviewDigest === reviewDigest &&
      offer.selectionDigest === selectionDigest &&
      offer.requestDigest === requestDigest,
    changed,
  );
  const binding = {
    ownerWallet: grant.ownerWallet,
    rolesReviewed: true,
    reviewDigest,
    selectionDigest,
    requestDigest,
  };
  if (offer.authorized) return { binding, wallet: null };
  insist(canonical(offer.typedData) === canonical(typedData), changed);
  return {
    binding,
    wallet: { expectedController, data, requestDigest: hashJson(typedData) },
  };
}
