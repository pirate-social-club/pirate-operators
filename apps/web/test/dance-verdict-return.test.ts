import assert from "node:assert/strict";
import test from "node:test";
import { createDanceClient } from "../src/dance/client.ts";
import {
  assertDanceReview,
  dancePublicationPending,
  danceResultPresentation,
  danceReviewEditable,
  danceReviewPending,
} from "../src/dance/source/dance-review-api.ts";
import { createProductionDanceApi } from "../src/dance/source/production-api.ts";
import { simulatedCommandStorage } from "./dance-command-storage.ts";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";
import { privateV2SettledReview } from "./dance-private-v2-fixtures.ts";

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
        "Your dance didn't pass. The result is public, your video isn't.",
    },
  );

  // Without a publication choice the verdict is just as public.
  const { publicationChoice: _choice, ...failedWithoutChoice } = failed.review;
  assert.equal("publicationChoice" in failedWithoutChoice, false);
  assert.doesNotThrow(() =>
    assertDanceReview(failedWithoutChoice, failed.scope, failed.capture),
  );
  assert.deepEqual(
    danceResultPresentation({
      kind: "review",
      state: failedWithoutChoice.state,
      review: failedWithoutChoice,
    }),
    {
      title: "Not passed",
      detail:
        "Your dance didn't pass. The result is public, your video isn't.",
    },
  );

  const pendingPublicPass = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "pending",
    reason: "internal_release_queue_token",
  });
  assert.doesNotThrow(() =>
    assertDanceReview(
      pendingPublicPass.review,
      pendingPublicPass.scope,
      pendingPublicPass.capture,
    ),
  );
  const pendingPublicResult = {
    kind: "review" as const,
    state: pendingPublicPass.review.state,
    review: pendingPublicPass.review,
  };
  const pendingPresentation = danceResultPresentation(pendingPublicResult);
  assert.deepEqual(pendingPresentation, {
    title: "Passed",
    detail:
      "Your dance passed review. Your video is being posted to the community feed.",
  });
  assert.equal(pendingPresentation.detail.includes("internal_release_queue_token"), false);
  assert.equal(danceReviewPending(pendingPublicResult), false);
  assert.equal(danceReviewEditable(pendingPublicResult), false);
  assert.equal(dancePublicationPending(pendingPublicResult), true);

  const pendingPrivatePass = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: false,
    releaseState: "pending",
  });
  assert.equal(
    dancePublicationPending({
      kind: "review",
      state: pendingPrivatePass.review.state,
      review: pendingPrivatePass.review,
    }),
    false,
  );
  assert.equal(
    dancePublicationPending({
      kind: "review",
      state: publicPass.review.state,
      review: publicPass.review,
    }),
    false,
  );
  assert.equal(
    dancePublicationPending({
      kind: "review",
      state: privatePass.review.state,
      review: privatePass.review,
    }),
    false,
  );
  assert.equal(
    dancePublicationPending({
      kind: "review",
      state: failed.review.state,
      review: failed.review,
    }),
    false,
  );
  const failedRelease = privateV2SettledReview({
    verdict: "pass",
    showPubliclyIfPassed: true,
    releaseState: "failed",
  });
  assert.equal(
    dancePublicationPending({
      kind: "review",
      state: failedRelease.review.state,
      review: failedRelease.review,
    }),
    false,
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

    const receiptNoConsent = await api.decide(
      c.captureId,
      1,
      "pass",
      undefined,
      new AbortController().signal,
      "cmd-op-no-disclosure",
    );
    assert.equal(receiptNoConsent.commandId, "cmd-op-no-disclosure");
    assert.equal(Object.hasOwn(verdictBodies[1]!, "consentVersion"), false);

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
