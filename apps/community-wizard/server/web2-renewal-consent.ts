import type { Address, Hex } from "viem";
import {
  canonical,
  hashJson,
  insist,
} from "../../../packages/community/common.ts";
import {
  ownerAuthorizationRecord,
  ownerAuthorizationTypedData,
} from "../../../packages/community/owner-authorization-typed-data.ts";
import { requireAuthorizedOwner } from "../../../packages/community/owner-authorization.ts";
import type { OwnerVerification } from "../../../packages/community/owner-authorization-verifier.ts";
import type { Web2CommunityConfig } from "../../../packages/community/web2-config-manifest.ts";
import type { RenewalIntent } from "./web2-signing-journal.ts";
import { web2Wire } from "./web2-journal.ts";

export type RenewalAuthority = {
  config: Web2CommunityConfig;
  verification: OwnerVerification;
};

// V2 signs the owner, community, policy and window. Bind the exact managed
// selection (including limits) and both installed originals in the review.
function requestFor(intent: RenewalIntent, directory: Address) {
  const { grant, selectionDigest } = intent.selection;
  const { communityId, ownerWallet, policy, validFrom, expiresAt } = grant;
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId,
    ownerWallet,
    policy,
    validFrom,
    expiresAt,
  };
  const typedData = web2Wire(
    ownerAuthorizationTypedData(authorization, {
      schema: "pirate.community-config/4",
      chainId: intent.selection.scope.chainId,
      directory,
      communityId: intent.selection.scope.communityId,
    }),
  );
  const reviewDigest = hashJson(intent);
  const binding = {
    reviewDigest,
    selectionDigest,
    requestDigest: hashJson({ reviewDigest, selectionDigest, typedData }),
  };
  return { authorization, typedData, binding };
}
function receiptFor(
  intent: RenewalIntent,
  request: ReturnType<typeof requestFor>,
  signature: unknown,
  previous: Hex,
) {
  const accepted = ownerAuthorizationRecord({
    authorization: request.authorization,
    signature,
  });
  insist(
    accepted.signature.toLowerCase() !== previous.toLowerCase(),
    "web2_renewal_signature_reused",
    409,
  );
  const body = {
    schema: "pirate.web2-renewal-consent/1" as const,
    predecessorDigest: intent.predecessorDigest,
    ...request.binding,
    accepted,
  };
  return { ...body, digest: hashJson(body) };
}
export type RenewalConsentReceipt = ReturnType<typeof receiptFor>;

// A passive read establishes only the presence of a matching original.
// Every action revalidates the controller and the live grant independently.
export function checkReceipt(
  intent: RenewalIntent,
  directory: Address | undefined,
  receipt: RenewalConsentReceipt,
  previous: Hex,
) {
  insist(directory, "web2_renewal_unavailable", 503);
  const expected = receiptFor(
    intent,
    requestFor(intent, directory),
    receipt.accepted?.signature,
    previous,
  );
  insist(
    canonical(receipt) === canonical(expected),
    "web2_renewal_conflict",
    409,
  );
}

export async function verifyRenewalConsent(
  intent: RenewalIntent,
  authority: RenewalAuthority,
  previous: Hex,
  retained: RenewalConsentReceipt | null,
  submission: Record<string, unknown> | undefined,
) {
  const { config, verification } = authority;
  const request = requestFor(intent, config.directory);
  if (submission)
    insist(
      submission.requestDigest === request.binding.requestDigest,
      "web2_owner_review_changed",
      409,
    );
  if (!submission && !retained)
    return {
      receipt: null,
      reply: {
        ...request.binding,
        authorized: false as const,
        typedData: request.typedData,
      },
    };
  const receipt = receiptFor(
    intent,
    request,
    submission ? submission.signature : retained!.accepted.signature,
    previous,
  );
  insist(
    !retained || canonical(retained) === canonical(receipt),
    "web2_renewal_conflict",
    409,
  );
  await requireAuthorizedOwner(
    receipt.accepted,
    config,
    request.authorization.ownerWallet,
    undefined,
    verification,
  );
  return { receipt, reply: { ...request.binding, authorized: true as const } };
}
export type RenewalConsentView = Awaited<
  ReturnType<typeof verifyRenewalConsent>
>["reply"];
