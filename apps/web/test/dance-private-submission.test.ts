import assert from "node:assert/strict";
import test from "node:test";
import { createDanceClient } from "../src/dance/client.ts";
import { assertDanceReview } from "../src/dance/source/dance-review-api.ts";
import { captureTarget, danceTargetKey } from "../src/dance/source/ports.ts";
import { danceRoute, danceUrl, withoutActivity } from "../src/shell/routing.ts";
import { simulatedCommandStorage } from "./dance-command-storage.ts";
import { danceCaptureV2Fixture } from "../../../test/fixtures/dance-capture-v2.ts";

test("Dance queue route round-trips cleanly and clears activity queries", () => {
  const community = "0x" + "12".repeat(32);
  const current = new URL("https://community.example/?filter=1#/songs");
  const url = danceUrl(current, community, { kind: "queue" });
  assert.equal(url.pathname, `/dance/${encodeURIComponent(community)}/queue`);
  assert.deepEqual(danceRoute(new URL(url.href)), {
    kind: "dance",
    communityId: community,
    route: { kind: "queue" },
  });
  assert.equal(withoutActivity(url).href, current.href);
  assert.deepEqual(
    danceRoute(new URL(`https://community.example/dance/${community}/queue/extra`)),
    { kind: "invalid" },
  );
});

test("private-v2 client requires explicit boolean showPubliclyIfPassed and sends it in POST /api/dance/reviews", async () => {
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
  const target = captureTarget(capture);
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = createDanceClient({
    communityId: target.communityId,
    accountId: target.accountId,
    csrf: "csrf-v2",
    isCurrent: () => true,
    journal: simulatedCommandStorage().journal(),
    captureProfile: {
      version: "pirate.dance-capture-request/2",
      target: {
        communityId: target.communityId,
        songKey: target.songKey,
        songRevision: target.songRevision,
        audioSha256: target.audioSha256,
        reference: target.reference,
        offerId: target.offerId,
      },
      publication: { kind: "private" },
    },
    fetcher: async (url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      sent.push({ url: String(url), body });
      return Response.json({
        version: "pirate.dance/1",
        commandId: body.commandId,
        reviewId: body.captureId,
        revision: 1,
        state: "awaiting_review",
        intentId: null,
      });
    },
  });
  try {
    const cmd = await client.prepareSubmission!(
      danceTargetKey(target),
      capture.captureId,
      "11111111-1111-4111-8111-111111111111",
      "0x" + "cd".repeat(32),
      { showPubliclyIfPassed: false },
    );
    const parsed = JSON.parse(cmd.requestJson!);
    assert.equal(parsed.showPubliclyIfPassed, false);
    await client.dispatchPrepared!(cmd);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, "/api/dance/reviews");
    assert.equal(sent[0]!.body.showPubliclyIfPassed, false);

    await assert.rejects(
      client.decide(capture.captureId, 1, "pass", "v1"),
      /verdict_unavailable/,
    );
  } finally {
    client.dispose();
  }
});

test("assertDanceReview enforces 7 days from sealedAtMs and explicit showPubliclyIfPassed boolean", () => {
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
  const scope = captureTarget(capture);
  const sealedAtMs = capture.reservedAtMs + 5_000;
  const delayedSubmittedAtMs = sealedAtMs + 300_000;
  const baseReview = {
    version: "pirate.dance/1" as const,
    reviewId: capture.captureId,
    revision: 1,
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
      trustedSubmittedAtMs: delayedSubmittedAtMs,
      reviewDeadlineMs: sealedAtMs + 604_800_000,
      mediaRevision: 2,
      showPubliclyIfPassed: false,
    },
    state: "awaiting_review" as const,
    localDenied: false,
    decision: null,
    canonical: null,
  };
  assert.doesNotThrow(() => assertDanceReview(baseReview, scope, capture));
  // Wrongly computing deadline from delayed submittedAtMs must fail validation.
  assert.throws(
    () =>
      assertDanceReview(
        {
          ...baseReview,
          receipt: {
            ...baseReview.receipt,
            reviewDeadlineMs: delayedSubmittedAtMs + 604_800_000,
          },
        },
        scope,
        capture,
      ),
    /target_mismatch/,
  );
});
