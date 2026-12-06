import assert from "node:assert/strict";
import test from "node:test";
import { createDanceClient } from "../src/dance/client.ts";
import {
  assertDanceReview,
  danceResultPresentation,
} from "../src/dance/source/dance-review-api.ts";
import { createProductionDanceApi } from "../src/dance/source/production-api.ts";
import { captureTarget } from "../src/dance/source/ports.ts";
import { simulatedCommandStorage } from "./dance-command-storage.ts";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";

function privateV2SettledReview(options: {
  verdict: "pass" | "not_passed";
  showPubliclyIfPassed: boolean;
  releaseState: "private_kept" | "released" | "not_permitted" | "not_applicable";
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
      publicityPolicyHash: f.pin.publicityPolicyHash,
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
          publicityPolicyHash: f.pin.publicityPolicyHash,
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
          publicityPolicyHash: f.pin.publicityPolicyHash,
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
        policyHash: f.pin.publicityPolicyHash,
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
      reason: null,
    },
  };
  return { review, scope: captureTarget(capture), capture };
}

test("assertDanceReview validates settled private-v2 verdicts and danceResultPresentation reflects release outcomes", () => {
  const privatePass = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: false,
    releaseState: "private_kept",
  });
  assert.doesNotThrow(() =>
    assertDanceReview(privatePass.review, privatePass.scope, privatePass.capture),
  );
  assert.deepEqual(
    danceResultPresentation({
      kind: "review",
      state: privatePass.review.state,
      review: privatePass.review,
    }),
    {
      title: "Passed",
      detail: "Your dance passed review. Your video stays private.",
    },
  );

  const publicPass = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "released",
    releasedMediaId: "22222222-2222-4222-8222-222222222222",
  });
  assert.doesNotThrow(() =>
    assertDanceReview(publicPass.review, publicPass.scope, publicPass.capture),
  );
  assert.deepEqual(
    danceResultPresentation({
      kind: "review",
      state: publicPass.review.state,
      review: publicPass.review,
    }),
    {
      title: "Passed",
      detail:
        "Your dance passed review. Your video was posted to the community feed.",
    },
  );

  const failed = privateV2SettledReview({
    verdict: "not_passed",
    showPubliclyIfPassed: true,
    releaseState: "not_applicable",
  });
  assert.doesNotThrow(() =>
    assertDanceReview(failed.review, failed.scope, failed.capture),
  );
  assert.deepEqual(
    danceResultPresentation({
      kind: "review",
      state: failed.review.state,
      review: failed.review,
    }),
    {
      title: "Not passed",
      detail:
        "Your dance did not pass review. Your video was not posted publicly.",
    },
  );

  // Tampered canonical evidence without matching decision intent must be rejected.
  assert.throws(
    () =>
      assertDanceReview(
        { ...privatePass.review, decision: null },
        privatePass.scope,
        privatePass.capture,
      ),
    /projection_invalid/,
  );
});

test("DanceClient.updateVisibility posts pending visibility updates and productionApi.decide enforces blind receipts", async () => {
  const f = danceCaptureV2Fixture();
  const c = f.privateCapture;
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = createDanceClient({
    communityId: c.communityId,
    accountId: c.learner.accountId,
    csrf: "csrf-dancer",
    isCurrent: () => true,
    journal: simulatedCommandStorage().journal(),
    fetcher: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ url: String(url), body });
      return Response.json({
        version: "pirate.dance/1",
        commandId: body.commandId,
        reviewId: c.captureId,
        revision: 2,
        state: "awaiting_review",
        intentId: null,
      });
    },
  });
  try {
    const receipt = await client.updateVisibility!(c.captureId, 1, false);
    assert.equal(receipt.revision, 2);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, `/api/dance/reviews/${encodeURIComponent(c.captureId)}/visibility`);
    assert.equal(sent[0]!.body.revision, 1);
    assert.equal(sent[0]!.body.showPubliclyIfPassed, false);
  } finally {
    client.dispose();
  }

  const owner = {
    account: {
      current: () => ({
        communityId: c.communityId,
        accountId: "operator-1",
        sessionKey: "s-op",
        profileLabel: "operator",
      }),
      load: async () => ({
        communityId: c.communityId,
        accountId: "operator-1",
        sessionKey: "s-op",
        profileLabel: "operator",
      }),
      subscribe: () => () => {},
    },
    currentOwner: () => ({
      communityId: c.communityId,
      accountId: "operator-1",
      sessionKey: "s-op",
      profileLabel: "operator",
      csrf: "csrf-op",
    }),
    deny: () => {},
    dispose: () => {},
  };

  let returnExtraKey = false;
  const verdictBodies: Array<Record<string, unknown>> = [];
  const api = createProductionDanceApi({
    owner: owner as never,
    fetcher: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      verdictBodies.push(body);
      assert.equal(
        String(url),
        `/api/dance/reviews/${encodeURIComponent(c.captureId)}/verdict`,
      );
      return Response.json({
        version: "pirate.dance/1",
        commandId: body.commandId,
        reviewId: c.captureId,
        revision: 2,
        state: "decision_pending",
        intentId: body.commandId,
        ...(returnExtraKey ? { wallet: c.learner.wallet } : {}),
      });
    },
  });
  try {
    const receipt = await api.decide(
      c.captureId,
      1,
      "pass",
      "operator-disclosure-v2",
      new AbortController().signal,
      "cmd-op-1",
    );
    assert.equal(receipt.commandId, "cmd-op-1");
    assert.equal(receipt.revision, 2);
    assert.equal(verdictBodies[0]?.consentVersion, "operator-disclosure-v2");

    await assert.rejects(
      api.decide(
        c.captureId,
        1,
        "pass",
        "",
        new AbortController().signal,
        "cmd-op-missing-consent",
      ),
      /dance_review_target_mismatch/,
    );

    returnExtraKey = true;
    await assert.rejects(
      api.decide(
        c.captureId,
        1,
        "pass",
        "operator-disclosure-v2",
        new AbortController().signal,
        "cmd-op-2",
      ),
      /dance_receipt_invalid/,
    );
  } finally {
    api.dispose();
  }
});
