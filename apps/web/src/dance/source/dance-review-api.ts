import type { AnyDanceReview, DanceCapture } from "../capture.ts";
import type { DanceReceipt } from "../../../../../packages/dance/contracts.ts";
import type { ReadyMedia } from "../../../../../packages/community-media/contracts.ts";
import { assertCapture, type DanceCaptureTarget } from "./ports.ts";

export type DanceResult =
  | {
      readonly kind: "local_recording";
      readonly state: "uploaded";
      readonly capture: DanceCapture;
      readonly media: ReadyMedia;
    }
  | {
      readonly kind: "review";
      readonly state: AnyDanceReview["state"];
      readonly review: AnyDanceReview;
    }
  | {
      readonly kind: "receipt";
      readonly state: DanceReceipt["state"];
      readonly receipt: DanceReceipt;
    };
export function dancePublicationPending(result: DanceResult) {
  if (result.kind !== "review") return false;
  const { canonical, publicationChoice } = result.review;
  return (
    canonical?.canonical === true &&
    canonical.finality === "safe" &&
    canonical.verdict === "pass" &&
    publicationChoice?.showPubliclyIfPassed === true &&
    publicationChoice.releaseState === "pending"
  );
}
export function danceReviewPending(result: DanceResult) {
  return (
    ["awaiting_review", "decision_pending", "withdrawal_pending"].includes(
      result.state,
    ) ||
    (result.kind === "review" &&
      !!result.review.canonical &&
      !result.review.canonical.canonical)
  );
}
export function danceReviewEditable(result: DanceResult) {
  return (
    result.kind === "local_recording" ||
    (result.kind === "review" &&
      !result.review.localDenied &&
      !result.review.canonical?.canonical &&
      ["awaiting_review", "decision_pending"].includes(result.state))
  );
}
export function assertDanceReview(
  review: AnyDanceReview,
  scope: DanceCaptureTarget,
  capture?: DanceCapture,
) {
  assertCapture(review.capture, scope);
  const r = review.receipt,
    c = review.capture;
  const isPrivateV2 =
    c.version === "pirate.dance/2" && c.publication.kind === "private";
  const deadlineValid = isPrivateV2
    ? typeof r.sealedAtMs === "number" &&
      Number.isSafeInteger(r.sealedAtMs) &&
      r.sealedAtMs >= c.reservedAtMs &&
      r.sealedAtMs <= r.trustedSubmittedAtMs &&
      r.reviewDeadlineMs === r.sealedAtMs + 604800000 &&
      typeof r.showPubliclyIfPassed === "boolean"
    : r.reviewDeadlineMs === r.trustedSubmittedAtMs + 604800000;
  if (
    review.version !== "pirate.dance/1" ||
    review.reviewId !== c.captureId ||
    (capture && capture.captureHash !== c.captureHash) ||
    r.submissionId !== review.reviewId ||
    r.accountId !== scope.accountId ||
    r.communityId !== scope.communityId ||
    !Number.isSafeInteger(r.trustedSubmittedAtMs) ||
    r.trustedSubmittedAtMs < c.reservedAtMs ||
    !Number.isSafeInteger(r.reviewDeadlineMs) ||
    !deadlineValid ||
    review.media.accountId !== scope.accountId ||
    review.media.songKey !== c.songKey ||
    review.media.songRevision !== c.songRevision ||
    review.media.audioSha256 !== c.audioSha256 ||
    review.media.startSample !== c.startSample ||
    review.media.durationSamples !== c.durationSamples
  )
    throw Error("dance_result_target_mismatch");
  if (isPrivateV2) {
    if (review.publicationChoice !== undefined) {
      const pc = review.publicationChoice;
      if (
        !pc ||
        typeof pc !== "object" ||
        typeof pc.showPubliclyIfPassed !== "boolean" ||
        !Number.isSafeInteger(pc.revision) ||
        pc.revision < 1 ||
        typeof pc.closed !== "boolean" ||
        ![
          "pending",
          "not_applicable",
          "private_kept",
          "released",
          "not_permitted",
          "failed",
        ].includes(pc.releaseState)
      )
        throw Error("dance_result_projection_invalid");
    }
    if (review.decision !== null) {
      const d = review.decision;
      if (
        !d ||
        typeof d !== "object" ||
        typeof d.commandId !== "string" ||
        !d.commandId ||
        d.intentId !== d.commandId ||
        typeof d.localIntegrityHash !== "string" ||
        !d.localIntegrityHash ||
        !d.preimage ||
        d.preimage.submissionId !== review.reviewId ||
        !["pass", "not_passed"].includes(d.preimage.verdict)
      )
        throw Error("dance_result_projection_invalid");
    }
    const e = review.canonical;
    if (e !== null) {
      if (
        !review.decision ||
        e.version !== "pirate.dance-verdict/1" ||
        e.verification !== "coordinator-validated/1" ||
        e.commandId !== review.decision.commandId ||
        e.submissionId !== review.reviewId ||
        e.intentIntegrityHash !== review.decision.localIntegrityHash ||
        !["pass", "not_passed"].includes(e.verdict) ||
        typeof e.canonical !== "boolean" ||
        e.removed !== false ||
        !["latest", "safe"].includes(e.finality) ||
        !/^[1-9]\d*$/.test(e.committedAtSeconds) ||
        BigInt(e.committedAtSeconds) > BigInt(Number.MAX_SAFE_INTEGER) / 1000n
      )
        throw Error("dance_result_projection_invalid");
    }
    return;
  }
  if (c.version !== "pirate.dance/1")
    throw Error("dance_result_target_mismatch");
  if (
    review.canonical &&
    (review.canonical.commandId !== review.decision?.commandId ||
      review.canonical.submissionId !== review.reviewId ||
      review.canonical.intentIntegrityHash !==
        review.decision?.localIntegrityHash ||
      review.canonical.source.sourceHash !== c.source.sourceHash)
  )
    throw Error("dance_result_projection_invalid");
  const e = review.canonical;
  if (
    e &&
    (e.version !== "pirate.dance-verdict/1" ||
      e.verification !== "coordinator-validated/1" ||
      !["pass", "not_passed"].includes(e.verdict) ||
      typeof e.canonical !== "boolean" ||
      e.removed !== false ||
      !["latest", "safe"].includes(e.finality) ||
      !/^[1-9]\d*$/.test(e.committedAtSeconds) ||
      BigInt(e.committedAtSeconds) > BigInt(Number.MAX_SAFE_INTEGER) / 1000n ||
      Object.keys(e.source).length !== Object.keys(c.source).length ||
      Object.entries(c.source).some(
        ([key, value]) => e.source[key as keyof typeof e.source] !== value,
      ))
  )
    throw Error("dance_result_projection_invalid");
}
export function danceResultPresentation(result: DanceResult): {
  title: string;
  detail: string;
} {
  if (result.kind === "local_recording" && result.capture.version === "pirate.dance/2" && result.capture.publication.kind === "private")
    return {title:"Saved privately",detail:"Your practice recording stays private."};
  if (result.kind === "local_recording")
    return {
      title: "Ready to submit",
      detail: "This recording has not been submitted for review.",
    };
  if (result.kind === "review") {
    const r = result.review,
      e = r.canonical;
    if (e?.canonical)
      return e.verdict === "pass"
        ? {
            title: "Passed",
            detail:
              e.finality !== "safe"
                ? "Your review is awaiting confirmation."
                : r.publicationChoice?.releaseState === "released"
                  ? "Your dance passed review. Your video was posted to the community feed."
                  : r.publicationChoice?.releaseState === "private_kept"
                    ? "Your dance passed review. Your video stays private."
                    : r.publicationChoice?.releaseState === "not_permitted"
                      ? "Your dance passed review. Your video stays private because public video posting is not currently permitted."
                      : dancePublicationPending(result)
                        ? "Your dance passed review. Your video is being posted to the community feed."
                        : "Your dance passed review.",
          }
        : {
            title: "Not passed",
            detail:
              e.finality !== "safe"
                ? "Your review is awaiting confirmation."
                : r.publicationChoice
                  ? "Your dance did not pass review. Your video was not posted publicly."
                  : "You can return to the song to record another attempt.",
          };
    if (r.localDenied || r.state === "withdrawal_pending")
      return {
        title: "Withdrawal pending",
        detail:
          "Your cancellation is being confirmed.",
      };
    if (e)
      return {
        title: "Review awaiting confirmation",
        detail:
          "Your review is being confirmed.",
      };
    if (r.decision || r.state === "decision_pending")
      return {
        title: "Decision pending",
        detail:
          "Your review is being confirmed.",
      };
    if (r.state === "expired")
      return {
        title: "Not reviewed",
        detail: "This attempt did not receive a review before its deadline.",
      };
    return {
      title: "Waiting for review",
      detail: "There is no review result yet.",
    };
  }
  return {
    title:
      result.state === "withdrawal_pending"
        ? "Withdrawal pending"
        : "Request acknowledged",
    detail:
      "Your cancellation is being confirmed.",
  };
}
export const danceReviewPath = (community: string, id: string) =>
  `/dance/${encodeURIComponent(community)}/reviews/${encodeURIComponent(id)}/recording`;
export const danceResultPath = (community: string, id: string) =>
  `/dance/${encodeURIComponent(community)}/reviews/${encodeURIComponent(id)}`;
