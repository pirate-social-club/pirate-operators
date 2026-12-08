/** Shared production-safe Dance V2 verdict publisher contract and wire capture
 * mapping. Kept strictly separate from dance-private-verdict-publisher.ts so
 * services/community-application.ts never bundles the simulated publisher. */
import { zeroHash, type Address, type Hex } from "viem";
import { bytes32, hashJson } from "../packages/community/common.ts";
import type {
  DanceCanonicalEvidence,
  DanceDecisionIntent,
  DanceSourcePin,
  DanceVerdict,
} from "../packages/dance/contracts.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import {
  danceAccountCommitment,
  danceOfferId,
  danceSingletonId,
  type DanceCapture as WireDanceCapture,
} from "../packages/dance-chain/v2/wire.ts";
import type { DancePublicationSourceV2 } from "./dance-publication-source.ts";
import type { DancePrivateReview } from "./dance-private-review.ts";

export interface DanceReferenceRegistrationInput {
  referenceId: string;
  revision: number;
  epoch: number;
  segmentLayoutSha256: Hex;
  configurationRevision: number;
}

export interface DanceReferenceRegistrationReceipt {
  wireReferenceId: Hex;
  epoch: bigint;
  revision: bigint;
  segmentLayoutSha256: Hex;
  active: boolean;
  transactionHash: Hex | null;
}

export function wireDanceReferenceId(referenceId: string): Hex {
  return hashJson({
    schema: "pirate.dance-ref/2",
    id: referenceId,
  });
}

export interface DancePrivateVerdictPublisher {
  readonly mode: "local-simulated-chain/1" | "canonical-chain/1";
  readonly source: DanceSourcePin;
  ensureReference?(
    input: DanceReferenceRegistrationInput,
  ): Promise<DanceReferenceRegistrationReceipt>;
  publish(input: {
    review: DancePrivateReview;
    intent: DanceDecisionIntent;
    verdict: DanceVerdict;
    committedAtMs: number;
  }): Promise<DanceCanonicalEvidence>;
}

/** Deterministic mapping from a D1-retained PrivateCaptureV2 to the canonical
 * V2 wire capture tuple. Deliberately omits showPubliclyIfPassed so private-
 * video and public-video passes are identical to rewardDanceV2Reader. */
export function wireCaptureFromPrivateV2(input: {
  source: DancePublicationSourceV2;
  capture: PrivateCaptureV2;
  songPostId: Hex;
  publicationGrantId?: Hex;
}): WireDanceCapture {
  const { source, capture, songPostId } = input;
  const domain = source.domain;
  const learner = capture.learner.wallet.toLowerCase() as Address;
  const accountCommitment = danceAccountCommitment(
    domain,
    capture.learner.accountId,
    learner,
  );
  const groupId = danceSingletonId(domain, accountCommitment);
  const referenceSelection: WireDanceCapture["referenceSelection"] =
    capture.reference
      ? {
          present: true,
          id: wireDanceReferenceId(capture.reference.id),
          revision: BigInt(capture.reference.revision),
          epoch: BigInt(capture.reference.epoch),
          segmentLayoutSha256: capture.reference.segmentLayoutSha256 as Hex,
          segmentId: hashJson({
            schema: "pirate.dance-segment/2",
            id: capture.reference.segmentId,
          }),
          startSample: BigInt(capture.startSample),
          durationSamples: BigInt(capture.durationSamples),
        }
      : {
          present: false,
          id: zeroHash,
          revision: 0n,
          epoch: 0n,
          segmentLayoutSha256: zeroHash,
          segmentId: zeroHash,
          startSample: BigInt(capture.startSample),
          durationSamples: BigInt(capture.durationSamples),
        };
  const offer: WireDanceCapture["offer"] = capture.offer
    ? {
        present: true,
        offerIdCommitment: danceOfferId(domain, capture.offer.offerId),
        inputHash: capture.offer.inputHash as Hex,
        sourceHash: capture.offer.sourceHash as Hex,
        opensAtMs: BigInt(capture.offer.opensAtMs),
        cutoffAtMs: BigInt(capture.offer.cutoffAtMs),
      }
    : {
        present: false,
        offerIdCommitment: zeroHash,
        inputHash: zeroHash,
        sourceHash: zeroHash,
        opensAtMs: 0n,
        cutoffAtMs: 0n,
      };
  return {
    captureId: capture.captureId,
    accountCommitment,
    learner,
    identityEpoch: 1n,
    groupId,
    groupEpoch: 1n,
    publicationGrantId: input.publicationGrantId ?? zeroHash,
    reservedAtMs: BigInt(capture.reservedAtMs),
    song: {
      chainId: domain.chainId,
      posts: source.pin.posts,
      communityId: domain.communityId,
      postId: bytes32(songPostId),
      revision: BigInt(capture.songRevision),
      manifestSha256: capture.manifestSha256 as Hex,
      audioSha256: capture.audioSha256 as Hex,
    },
    rulesSha256: capture.rulesHash as Hex,
    termsSha256: capture.termsHash as Hex,
    rubricSha256: capture.rubricHash as Hex,
    mediaPolicySha256: capture.mediaPolicyHash as Hex,
    referenceSelection,
    offer,
  };
}
