/** Real-shaped private v2 Dance capture and settled review fixtures, shared by
 * dance-verdict-return.test.ts and the Dance/Flows/Private review stories.
 * Pure data built from the actual V2 capture fixture; no provider or chain. */
import { captureTarget } from "../src/dance/source/ports.ts";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";

export function privateV2SettledReview(options: {
  verdict: "pass" | "not_passed";
  showPubliclyIfPassed: boolean;
  releaseState:
    | "pending"
    | "private_kept"
    | "released"
    | "not_permitted"
    | "not_applicable"
    | "failed";
  reason?: string;
  releasedMediaId?: string | null;
}) {
  const f = danceCaptureV2Fixture();
  const c = f.privateCapture;
  const capture = {
    ...c,
    consent: {
      accepted: true as const,
      version: "private-fixture/2",
      termsHash: c.termsHash,
      publicityPolicyHash: f.publicityPolicyHash,
      receiptId: "cap-cmd",
      accountId: c.learner.accountId,
      captureId: c.captureId,
      captureHash: c.captureHash,
      acceptedAtMs: c.reservedAtMs + 1,
    },
  };
  const sealedAtMs = capture.reservedAtMs + 5_000;
  const trustedSubmittedAtMs = sealedAtMs + 300_000;
  const reviewDeadlineMs = sealedAtMs + 604_800_000;
  const commandId = "cmd-verdict-1";
  const localIntegrityHash = "0x" + "aa".repeat(32);
  const review = {
    version: "pirate.dance/1" as const,
    reviewId: capture.captureId,
    revision: 2,
    capture,
    media: {
      communityId: capture.communityId,
      accountId: capture.learner.accountId,
      songKey: capture.songKey,
      songRevision: capture.songRevision,
      audioSha256: capture.audioSha256,
      mediaPolicyVersion: capture.mediaPolicyVersion,
      recordingSha256: "0x" + "ab".repeat(32),
      startSample: capture.startSample,
      durationSamples: capture.durationSamples,
    },
    receipt: {
      submissionId: capture.captureId,
      communityId: capture.communityId,
      accountId: capture.learner.accountId,
      mediaId: "11111111-1111-4111-8111-111111111111",
      bindingCommitment: "0x" + "ef".repeat(32),
      sealedAtMs,
      trustedSubmittedAtMs,
      reviewDeadlineMs,
      mediaRevision: 2,
      showPubliclyIfPassed: options.showPubliclyIfPassed,
    },
    state: "canonical" as const,
    localDenied: false,
    decision: {
      intentId: commandId,
      commandId,
      localIntegrityHash,
      preimage: {
        version: "pirate.dance-verdict/1" as const,
        operation: "CommitVerdict" as const,
        commandId,
        submissionId: capture.captureId,
        capture: capture as never,
        media: {
          communityId: capture.communityId,
          accountId: capture.learner.accountId,
          songKey: capture.songKey,
          songRevision: capture.songRevision,
          audioSha256: capture.audioSha256,
          mediaPolicyVersion: capture.mediaPolicyVersion,
          recordingSha256: "0x" + "ab".repeat(32),
          startSample: capture.startSample,
          durationSamples: capture.durationSamples,
        },
        mediaId: "11111111-1111-4111-8111-111111111111",
        mediaGeneration: 2,
        mediaBindingHash: "0x" + "ef".repeat(32),
        trustedSubmittedAtMs,
        reviewDeadlineMs,
        reviewer: {
          accountId: "op-account",
          wallet: "0x0000000000000000000000000000000000000099",
          identityEpoch: 1,
          groupId: "0x" + "11".repeat(32),
          groupEpoch: 1,
          authorizationId: "bind-op",
          knownAliases: [],
          authority: "owner",
          ownerEpoch: 1,
          roleEpoch: 1,
          accountCommitment: "0x" + "22".repeat(32),
          expectedConfigurationRevision: 1,
          expectedRulesEpoch: 0,
          expectedMediaEpoch: 0,
          consentVersion: "operator-disclosure-v2",
          publicityPolicyHash: f.publicityPolicyHash,
          consentAccepted: true as const,
        },
        verdict: options.verdict,
        intentAcceptedAtMs: trustedSubmittedAtMs + 10_000,
        publicationChoiceSnapshot: {
          showPubliclyIfPassed: options.showPubliclyIfPassed,
          choiceRevision: 1,
        },
        reviewerDisclosure: {
          version: "operator-disclosure-v2",
          termsHash: "0x" + "dd".repeat(32),
          publicityPolicyHash: f.publicityPolicyHash,
          acceptedAtMs: trustedSubmittedAtMs + 10_000,
        },
        publicationMode: "local-simulated-chain/1" as const,
      },
    },
    canonical: {
      version: "pirate.dance-verdict/1" as const,
      verification: "coordinator-validated/1" as const,
      commandId,
      submissionId: capture.captureId,
      intentIntegrityHash: localIntegrityHash,
      commandHash: "0x" + "33".repeat(32),
      submissionHash: "0x" + "44".repeat(32),
      source: {
        chainId: 6343,
        address: "0x000000000000000000000000000000000000d202",
        runtimeCodeHash: "0x" + "55".repeat(32),
        fromBlock: "10",
        communityId: capture.communityId,
        publisher: "0x0000000000000000000000000000000000000003",
        policyHash: f.publicityPolicyHash,
        sourceHash: "0x" + "66".repeat(32),
      },
      verdict: options.verdict,
      committedAtSeconds: String(Math.ceil((trustedSubmittedAtMs + 10_000) / 1000)),
      transactionHash: "0x" + "77".repeat(32),
      transactionIndex: 0,
      logIndex: 0,
      blockNumber: "11",
      blockHash: "0x" + "88".repeat(32),
      removed: false as const,
      finality: "safe" as const,
      canonical: true,
      evidenceHash: "0x" + "99".repeat(32),
    },
    publicationChoice: {
      showPubliclyIfPassed: options.showPubliclyIfPassed,
      revision: 1,
      closed: true,
      releaseState: options.releaseState,
      releasedMediaId: options.releasedMediaId ?? null,
      reason: options.reason ?? null,
    },
  };
  return { review, scope: captureTarget(capture), capture };
}
