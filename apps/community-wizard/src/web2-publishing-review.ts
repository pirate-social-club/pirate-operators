import { decodeFunctionData, formatEther, formatUnits, type Address } from "viem";
import { bytes32, canonical, hashJson, insist, object } from "../../../packages/community/common.ts";
import { address } from "../../../packages/community/manifest-core.ts";
import { ownerAuthorizationTypedData } from "../../../packages/community/owner-authorization-typed-data.ts";
import { danceVerdictsAbi } from "../../../packages/dance-chain/v2/abi.ts";
import { requireOwnerGrantTime, validateOwnerGrant, type OwnerBudgetGrant } from "../../../packages/release/owner-grant.ts";
import { monotonicNow } from "./setup/session-status.ts";
import type { Web2WizardView } from "./web2-api.ts";
import { checkedCommunityActivationBatch, signingWire } from "./web2-moss-window.ts";

const changed = "web2_owner_review_changed";
// Sub-second truncation on server observedAt plus loopback/network RTT can
// place an unskewed browser wall clock slightly ahead of observedAt * 1000.
const UNSKEWED_RTT_TOLERANCE_MS = 2000;

export interface PublishingClockAnchor {
  observedAtSeconds: number;
  wallBaselineMs: number;
  capturedMonotonicMs: number;
}

export function createPublishingClockAnchor(
  observedAtSeconds: number,
  wallMs: number = Date.now(),
  monoMs: number = monotonicNow(),
): PublishingClockAnchor {
  insist(Number.isSafeInteger(observedAtSeconds) && observedAtSeconds > 0, changed);
  const offsetMs = wallMs - observedAtSeconds * 1000;
  const wallBaselineMs =
    offsetMs > 0 && offsetMs <= UNSKEWED_RTT_TOLERANCE_MS
      ? observedAtSeconds * 1000
      : wallMs;
  return {
    observedAtSeconds,
    wallBaselineMs,
    capturedMonotonicMs: monoMs,
  };
}

export function publishingClockNow(
  anchor: PublishingClockAnchor,
  wallMs: number = Date.now(),
  monoMs: number = monotonicNow(),
): number {
  const monoElapsedMs = Math.max(0, monoMs - anchor.capturedMonotonicMs);
  const wallElapsedMs = Math.max(0, wallMs - anchor.wallBaselineMs);
  return anchor.observedAtSeconds + Math.max(monoElapsedMs, wallElapsedMs) / 1000;
}

export function advancePublishingClockAnchor(
  previous: PublishingClockAnchor,
  nextObservedAtSeconds: number,
  wallMs: number = Date.now(),
  monoMs: number = monotonicNow(),
): PublishingClockAnchor {
  insist(Number.isSafeInteger(nextObservedAtSeconds) && nextObservedAtSeconds > 0, changed);
  const floorSeconds = Math.max(nextObservedAtSeconds, publishingClockNow(previous, wallMs, monoMs));
  const offsetMs = wallMs - nextObservedAtSeconds * 1000;
  const wallBaselineMs =
    offsetMs > 0 && offsetMs <= UNSKEWED_RTT_TOLERANCE_MS
      ? floorSeconds * 1000
      : wallMs;
  return {
    observedAtSeconds: floorSeconds,
    wallBaselineMs,
    capturedMonotonicMs: monoMs,
  };
}

function isInactivePreparedPublishing(view: Web2WizardView): boolean {
  const { selection, publishing } = view;
  return Boolean(
    selection &&
      !view.busy &&
      publishing &&
      publishing.authorized === false &&
      publishing.live === false &&
      publishing.attached === false &&
      publishing.pending === false &&
      publishing.grantAttached === false &&
      publishing.activationPending === false &&
      !publishing.renewal,
  );
}

/** The limits and dates approval 3 is about: the saved ones once it is prepared,
 * and until then the ones the operator delivered. */
export const publishingTerms = (view: Web2WizardView): OwnerBudgetGrant | undefined =>
  view.publishing ? view.publishing.selection.grant : view.publishingTerms;

/** Whether approval 3 is open and its dates have not started or have ended. */
export function publishingWindow(view: Web2WizardView, nowSeconds: number): "expired" | "not-started" | undefined {
  if (isExpiredPreparedPublishing(view, nowSeconds)) return "expired";
  if (isFuturePreparedPublishing(view, nowSeconds)) return "not-started";
  const terms = view.publishing === null ? view.publishingTerms : undefined;
  if (terms && nowSeconds >= terms.expiresAt) return "expired";
  if (terms && nowSeconds < terms.validFrom) return "not-started";
}

export function isExpiredPreparedPublishing(
  view: Web2WizardView,
  nowSeconds: number = Date.now() / 1000,
): boolean {
  return (
    isInactivePreparedPublishing(view) &&
    Number.isFinite(nowSeconds) &&
    nowSeconds >= view.publishing!.authorization.expiresAt
  );
}

export function isFuturePreparedPublishing(
  view: Web2WizardView,
  nowSeconds: number = Date.now() / 1000,
): boolean {
  return (
    isInactivePreparedPublishing(view) &&
    Number.isFinite(nowSeconds) &&
    nowSeconds < view.publishing!.authorization.validFrom
  );
}

function utc(seconds: number) {
  // Invalid or unrepresentable dates must never reach the approval screen.
  return new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

/** Checks that the grant is about this community, wallet and server. */
function checkedGrant(view: Web2WizardView, terms: unknown, nowSeconds?: number) {
  const { selection, policy } = view;
  insist(selection, changed);
  const grant = validateOwnerGrant(terms);
  requireOwnerGrantTime(grant, nowSeconds !== undefined ? Math.floor(nowSeconds) : undefined);
  insist(canonical(grant) === canonical(terms) &&
    grant.communityId === selection.communityId && grant.communityOrigin === selection.origin &&
    grant.ownerWallet === selection.controller && grant.destination.publisher === selection.publisher &&
    selection.publisher === view.serverPublisher?.address && grant.destination.chainId === policy.chainId &&
    canonical(grant.policy) === canonical(policy.admissionPolicy), changed);
  return grant;
}

/** What the owner sees before anything is prepared. */
export function publishingOffer(view: Web2WizardView, nowSeconds: number) {
  insist(view.publishing === null && view.publishingTerms, changed);
  return termRows(checkedGrant(view, view.publishingTerms, nowSeconds));
}

export function publishingReview(view: Web2WizardView, nowSeconds?: number) {
  const { selection, publishing, policy } = view;
  insist(selection && !view.busy && publishing?.authorized === false && publishing.live === true &&
    publishing.pending === false && publishing.attached === false && publishing.grantAttached === false &&
    publishing.activationPending === false && !publishing.renewal, changed);
  if (nowSeconds !== undefined) {
    insist(Number.isFinite(nowSeconds) && nowSeconds > 0, changed);
  }
  bytes32(publishing.selection.selectionDigest);
  const grant = checkedGrant(view, publishing.selection.grant, nowSeconds);
  const { communityId, ownerWallet, validFrom, expiresAt } = grant;
  const authorization = {
    schema: "pirate.owner-publishing-authorization/2" as const,
    communityId, ownerWallet, policy: grant.policy, validFrom, expiresAt,
  };
  insist(canonical(authorization) === canonical(publishing.authorization), changed);

  // Reconstruct the native request using the original enrollment directory.
  // MOSS signs the window and policy. Only the managed grant binds the limits.
  const expected = signingWire(ownerAuthorizationTypedData(authorization, {
    schema: "pirate.community-config/4",
    chainId: policy.chainId,
    communityId: selection.communityId,
    directory: address(object(object(view.challenge).domain).verifyingContract),
  }));
  insist(canonical(expected) === canonical(publishing.typedData) &&
    hashJson(expected) === publishing.requestDigest, changed);
  return termRows(grant);
}

function termRows({ validFrom, expiresAt, limits }: OwnerBudgetGrant) {
  // 1 GiB = 2^30 bytes. Multiplying by 5^30 gives an exact base-10 scale.
  const gib = formatUnits(BigInt(limits.pinBytes) * 5n ** 30n, 30);
  const eth = formatEther(BigInt(limits.postFeeWei));
  return {
    window: [
      { label: "Starts", value: utc(validFrom) },
      { label: "Ends", value: utc(expiresAt) },
    ],
    limits: [
      { label: "Songs", value: String(limits.songs) },
      { label: "Storage", value: `${gib} GiB`, detail: `${limits.pinBytes} bytes` },
      { label: "Uploads", value: String(limits.pinAdds) },
      { label: "Song checks", value: String(limits.recognitionRequests) },
      { label: "Post fees", value: `${eth} ETH`, detail: `${limits.postFeeWei} wei` },
    ],
  };
}

/** What approval 4 also gives, read from the very transaction the owner sends.
 * A batch that the signing window would refuse shows nothing. */
export function activationTerms(view: Web2WizardView) {
  if (!view.activation?.batch || !view.selection) return;
  try {
    const { calls } = checkedCommunityActivationBatch(view.activation.batch, view.selection.controller as Address);
    const call = decodeFunctionData({ abi: danceVerdictsAbi, data: calls[1].data });
    if (call.functionName !== "configureOwner") return;
    const { ownerWallet, validFromSeconds, expiresAtSeconds } = call.args[2];
    return {
      window: [
        { label: "Dance results decided by", value: "Your wallet", detail: ownerWallet.toLowerCase() },
        { label: "Starts", value: utc(Number(validFromSeconds)) },
        { label: "Ends", value: utc(Number(expiresAtSeconds)) },
      ],
      limits: [],
    };
  } catch {
    return;
  }
}

/** The setup itself is unchanged, whatever happened to publishing. */
export function requireSameSetup(reviewed: Web2WizardView, current: Web2WizardView) {
  insist(
    reviewed.signingOrigin === current.signingOrigin &&
      canonical(reviewed.serverPublisher) === canonical(current.serverPublisher) &&
      canonical(reviewed.selection) === canonical(current.selection) &&
      canonical(reviewed.policy) === canonical(current.policy),
    changed,
  );
}

/** What was prepared must be exactly what the owner could read before pressing Approve. */
export function requireShownTerms(shown: OwnerBudgetGrant, current: Web2WizardView) {
  const terms = publishingTerms(current);
  insist(terms && canonical(terms) === canonical(shown), changed);
}

export function requireCurrentPublishing(
  reviewed: Web2WizardView,
  current: Web2WizardView,
  nowSeconds?: number,
) {
  requireSameSetup(reviewed, current);
  insist(
    reviewed.revision === current.revision && canonical(reviewed.publishing) === canonical(current.publishing),
    changed,
  );
  publishingReview(current, nowSeconds);
}
