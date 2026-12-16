import assert from "node:assert/strict";
import test from "node:test";
import { decodeEventLog, keccak256, stringToHex, type Address, type Hex } from "viem";
import { hashJson } from "../packages/community/common.ts";
import {
  DANCE_SOURCE,
  DANCE_VERSION,
  REVIEW_WINDOW_MS,
  type DanceCapture,
  type DanceDecisionIntent,
  type DanceMediaBinding,
} from "../packages/dance/contracts.ts";
import type { PrivateCaptureV2 } from "../packages/dance/capture-v2.ts";
import { danceVerdictsAbi } from "../packages/dance-chain/v2/abi.ts";
import {
  danceAccountCommitment,
  danceOfferId,
  danceSubmissionId,
} from "../packages/dance-chain/v2/wire.ts";
import type { DancePrivateReview } from "../services/dance-private-review.ts";
import {
  createLocalDancePublicationSourceV2,
  createLocalSimulatedVerdictPublisher,
} from "../services/dance-private-verdict-publisher.ts";

const h = (label: string): Hex => keccak256(stringToHex(label));

test("local Dance V2 verdict publisher enforces exact [opensAtMs, cutoffAtMs) second boundaries", async () => {
  const communityId = h("dance-v2-boundary-community");
  const directory = "0x000000000000000000000000000000000000d101" as Address;
  const posts = "0x000000000000000000000000000000000000e101" as Address;
  const songPostId = h("dance-v2-boundary-song-post");
  const songKey = h("dance-v2-boundary-song-key");
  const audioSha256 = h("dance-v2-boundary-audio");
  const manifestSha256 = h("dance-v2-boundary-manifest");
  const learnerAccountId = "acct_learner_boundary";
  const learnerWallet = "0x0000000000000000000000000000000000001001" as Address;
  const reviewerAccountId = "acct_reviewer_boundary";
  const reviewerWallet = "0x0000000000000000000000000000000000002002" as Address;
  const offerId = "offer_v2_boundary_01";

  const opensSec = 1_760_000_100;
  const cutoffSec = opensSec + 10;
  const opensAtMs = opensSec * 1000;
  const cutoffAtMs = cutoffSec * 1000;

  const v2SourceBundle = createLocalDancePublicationSourceV2({
    communityId,
    directory,
    posts,
  });
  const publisher = createLocalSimulatedVerdictPublisher({
    source: v2SourceBundle.source,
    sourcePin: v2SourceBundle.sourcePin,
    runtimeCode: v2SourceBundle.runtimeCode,
    songPostIdForKey: (key) => (key === songKey ? songPostId : null),
    baseTimestampSeconds: BigInt(opensSec - 2),
  });
  const offerIdCommitment = danceOfferId(v2SourceBundle.source.domain, offerId);
  const reviewerCommitment = danceAccountCommitment(
    v2SourceBundle.source.domain,
    reviewerAccountId,
    reviewerWallet,
  );

  // Pre-open commits do not throw in services/dance-private-verdict-publisher.ts:506;
  // they emit category=1 (Pass) with withinFrozenOfferWindow=false.
  const cases: ReadonlyArray<{
    name: string;
    submittedAtMs: number;
    committedAtMs: number;
    expectedSec: bigint;
    expectedWithin: boolean;
  }> = [
    {
      name: "one_second_before_open",
      submittedAtMs: opensAtMs - 1000,
      committedAtMs: opensAtMs - 1000,
      expectedSec: BigInt(opensSec - 1),
      expectedWithin: false,
    },
    {
      name: "at_open",
      submittedAtMs: opensAtMs,
      committedAtMs: opensAtMs,
      expectedSec: BigInt(opensSec),
      expectedWithin: true,
    },
    {
      name: "one_second_before_cutoff",
      submittedAtMs: cutoffAtMs - 1000,
      committedAtMs: cutoffAtMs - 1000,
      expectedSec: BigInt(cutoffSec - 1),
      expectedWithin: true,
    },
    {
      name: "at_cutoff",
      submittedAtMs: cutoffAtMs - 1000,
      committedAtMs: cutoffAtMs,
      expectedSec: BigInt(cutoffSec),
      expectedWithin: false,
    },
    {
      name: "one_second_after_cutoff",
      submittedAtMs: cutoffAtMs - 1000,
      committedAtMs: cutoffAtMs + 1000,
      expectedSec: BigInt(cutoffSec + 1),
      expectedWithin: false,
    },
  ];

  for (const c of cases) {
    const captureId = h(`cap-${c.name}`);
    const recordingSha256 = h(`rec-${c.name}`);
    const mediaId = `media_${c.name}`;
    const capture: PrivateCaptureV2 = {
      version: "pirate.dance/2",
      captureId,
      communityId,
      learner: {
        accountId: learnerAccountId,
        wallet: learnerWallet,
      },
      songKey,
      songRevision: 1,
      songDurationSamples: 288_000,
      manifestSha256,
      audioSha256,
      mediaPolicyVersion: "pirate.community-media-policy/1",
      mediaPolicyHash: h("media-policy"),
      reference: null,
      startSample: 0,
      durationSamples: 288_000,
      policy: "moderator-review-policy-v2",
      rulesHash: h("rules"),
      termsHash: h("terms"),
      rubricHash: h("rubric"),
      rubricText: "Stay on rhythm.",
      offer: {
        offerId,
        offerIdCommitment,
        inputHash: h("offer-input-hash"),
        sourceHash: v2SourceBundle.source.sourceHash,
        opensAtMs,
        cutoffAtMs,
      },
      reservedAtMs: c.submittedAtMs - 1000,
      expiresAtMs: c.submittedAtMs + 60_000,
      captureHash: h(`caphash-${c.name}`),
      consent: null,
      publication: { kind: "private" },
      canonical: null,
      expected: {
        configurationRevision: 1,
        rulesEpoch: 0,
        mediaEpoch: 0,
      },
    };
    const media: DanceMediaBinding = {
      communityId,
      accountId: learnerAccountId,
      songKey,
      songRevision: 1,
      audioSha256,
      mediaPolicyVersion: "pirate.community-media-policy/1",
      recordingSha256,
      startSample: 0,
      durationSamples: 288_000,
    };
    const submissionId = danceSubmissionId(
      v2SourceBundle.source.domain,
      learnerWallet,
      captureId,
    );
    const review: DancePrivateReview = {
      version: DANCE_VERSION,
      reviewId: captureId,
      revision: 1,
      capture,
      media,
      receipt: {
        submissionId: captureId,
        communityId,
        accountId: learnerAccountId,
        mediaId,
        bindingCommitment: h(`bind-${c.name}`),
        trustedSubmittedAtMs: c.submittedAtMs,
        reviewDeadlineMs: c.submittedAtMs + REVIEW_WINDOW_MS,
        mediaRevision: 1,
      },
      state: "decision_pending",
      localDenied: false,
      decision: null,
      canonical: null,
    };
    const intent: DanceDecisionIntent = {
      intentId: `intent_${c.name}`,
      commandId: `cmd_verdict_${c.name}`,
      preimage: {
        version: DANCE_SOURCE,
        operation: "CommitVerdict",
        commandId: `cmd_verdict_${c.name}`,
        submissionId,
        capture: {
          ...capture,
          version: DANCE_VERSION,
          learner: {
            accountId: learnerAccountId,
            wallet: learnerWallet,
            active: true,
            identityEpoch: 1,
            groupId: h("learner-group"),
            groupEpoch: 1,
            knownAliases: [],
            authorizationId: "auth_learner_1",
            accountCommitment: danceAccountCommitment(
              v2SourceBundle.source.domain,
              learnerAccountId,
              learnerWallet,
            ),
          },
          source: v2SourceBundle.sourcePin,
          expected: {
            ownerEpoch: 1,
            configurationRevision: 1,
            rulesEpoch: 0,
            mediaEpoch: 0,
          },
        } satisfies DanceCapture,
        media,
        mediaId,
        mediaGeneration: 1,
        mediaBindingHash: h(`mbind-${c.name}`),
        trustedSubmittedAtMs: c.submittedAtMs,
        reviewDeadlineMs: c.submittedAtMs + REVIEW_WINDOW_MS,
        reviewer: {
          accountId: reviewerAccountId,
          wallet: reviewerWallet,
          identityEpoch: 1,
          groupId: h("reviewer-group"),
          groupEpoch: 1,
          authorizationId: "auth_owner_1",
          knownAliases: [],
          authority: "owner",
          ownerEpoch: 1,
          roleEpoch: 1,
          accountCommitment: reviewerCommitment,
          expectedConfigurationRevision: 1,
          expectedRulesEpoch: 0,
          expectedMediaEpoch: 0,
          consentVersion: "reviewer-consent-v1",
          publicityPolicyHash: h("publicity-policy"),
          consentAccepted: true,
        },
        verdict: "pass",
        intentAcceptedAtMs: c.submittedAtMs,
      },
      localIntegrityHash: hashJson({ case: c.name }),
    };

    const evidence = await publisher.publish({
      review,
      intent,
      verdict: "pass",
      committedAtMs: c.committedAtMs,
    });
    assert.equal(
      evidence.committedAtSeconds,
      c.expectedSec.toString(),
      `${c.name}: committedAtSeconds mismatch`,
    );

    const emitted = publisher.events.find(
      (ev) => ev.reviewId === captureId && ev.commandId === intent.commandId,
    );
    assert.ok(emitted, `${c.name}: expected emitted VerdictCommittedV2 event`);
    const [topic0, ...restTopics] = emitted.log.topics;
    assert.ok(topic0, `${c.name}: expected topic0`);
    const decoded = decodeEventLog({
      abi: danceVerdictsAbi,
      data: emitted.log.data,
      topics: [topic0, ...restTopics],
    });
    assert.equal(decoded.eventName, "VerdictCommittedV2");
    assert.equal(
      decoded.args.verdict.committedAtSeconds,
      c.expectedSec,
      `${c.name}: log committedAtSeconds mismatch`,
    );
    assert.equal(decoded.args.verdict.category, 1, `${c.name}: expected Pass category`);
    assert.equal(
      decoded.args.verdict.withinFrozenOfferWindow,
      c.expectedWithin,
      `${c.name}: withinFrozenOfferWindow mismatch`,
    );
  }
});
