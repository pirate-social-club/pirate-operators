/** Real client/journal/controller regressions for definitive 409 dance_offer_closed
 * over named simulated persistence/HTTP/authority boundaries. */
import test from "node:test";
import assert from "node:assert/strict";
import { DanceClientError } from "../src/dance/client.ts";
import {
  hasDanceExpiredOutcome,
  sameOriginalCommand,
} from "../src/dance/journal.ts";
import { createDanceReviewController } from "../src/dance/source/dance-review-controller.ts";
import { createDancePreparationController } from "../src/dance/source/dance-preparation-controller.ts";
import { scope, consent, hash } from "./dance-source-fixtures.ts";
import {
  simulatedTerminalJourney,
  terminalSignal as signal,
} from "./dance-terminal-recovery-fixtures.ts";

const offerClosed = (e: unknown) =>
  e instanceof DanceClientError &&
  e.status === 409 &&
  e.code === "dance_offer_closed" &&
  !e.unknown;

const reviewPosts = (
  requests: ReadonlyArray<{ path: string; body: string | null }>,
) => requests.filter((r) => r.body && r.path.endsWith("reviews"));

const capturePosts = (
  requests: ReadonlyArray<{ path: string; body: string | null }>,
) => requests.filter((r) => r.body && r.path.endsWith("captures"));

test("fresh submit 409 dance_offer_closed settles journal, reconciles journey, acknowledges this command only, and after closeTerminal allows other target without re-send", async () => {
  const x = simulatedTerminalJourney();
  const takeA = await x.prepareTake(scope);
  x.transport.mode = "offer_closed";

  await assert.rejects(x.submit(takeA.ports), (e: unknown) => {
    assert.equal(offerClosed(e), true);
    assert.equal((e as DanceClientError).keptPrivately, true);
    return true;
  });

  const store = takeA.ports.journal;
  const reconciled = await store.read(scope, () => {});
  assert.equal(reconciled.submission, "none");
  assert.equal(reconciled.terminal, "expired");
  const original = reconciled.commands?.submit;
  assert.ok(original);
  assert.equal(hasDanceExpiredOutcome(original), true);
  assert.equal(original.outcome?.status, 409);
  assert.equal(original.outcome?.code, "dance_offer_closed");

  // Command journal settled and acknowledged for this command only (no active/latest hold).
  assert.equal(await takeA.ports.client.retained!(), null);
  const stored = await takeA.ports.client.command!(original.commandId);
  assert.ok(stored && hasDanceExpiredOutcome(stored));
  assert.equal(sameOriginalCommand(original, stored), true);

  // Reloading Target A does not re-send POST /api/dance/reviews.
  const postsAfterA = reviewPosts(x.requests).length;
  assert.equal(postsAfterA, 1);
  const reloadA = x.select(scope);
  await assert.rejects(
    createDanceReviewController(reloadA).load(signal()),
    offerClosed,
  );
  assert.equal(reviewPosts(x.requests).length, postsAfterA);

  // Exercise real Keep private / closeTerminal on Target A before starting Target B.
  await createDancePreparationController(reloadA).closeTerminal(signal());
  assert.equal((await store.read(scope, () => {})).capture, null);

  // Opening and submitting unrelated Target B succeeds without re-sending Target A.
  x.transport.mode = "accepted";
  const takeB = await x.prepareTake(x.scopeB);
  const submittedB = await x.submit(takeB.ports);
  assert.equal(submittedB.result.kind, "review");
  assert.equal(submittedB.result.review.reviewId, takeB.c.captureId);
  const allPosts = reviewPosts(x.requests);
  assert.equal(allPosts.length, postsAfterA + 1);
  assert.equal(
    allPosts.filter((r) => r.body === original.requestJson).length,
    1,
  );
});

test("resumed submit after transport loss settles exact original command on 409 dance_offer_closed", async () => {
  const x = simulatedTerminalJourney();
  const take = await x.prepareTake(scope);
  x.transport.mode = "lost_before_acceptance";
  await assert.rejects(x.submit(take.ports));

  const first = await take.ports.client.retained!();
  assert.ok(first);
  const store = take.ports.journal;
  assert.equal((await store.read(scope, () => {})).submission, "unknown");

  x.transport.mode = "offer_closed";
  const resumed = x.select(scope);
  await assert.rejects(
    createDanceReviewController(resumed).load(signal()),
    offerClosed,
  );

  const reconciled = await store.read(scope, () => {});
  assert.equal(reconciled.submission, "none");
  assert.equal(reconciled.terminal, "expired");
  assert.ok(reconciled.commands?.submit);
  assert.equal(sameOriginalCommand(first, reconciled.commands.submit), true);
  assert.equal(await resumed.client.retained!(), null);

  const posts = reviewPosts(x.requests);
  assert.equal(posts.length, 2);
  assert.equal(posts.every((r) => r.body === first.requestJson), true);
});

test("interrupted reconciliation (before journey save and after journey save before ID-specific ack) reconciles on reload without re-send", async () => {
  // Case A: lifetime loss after durable 409 journal commit, before journey save.
  {
    const x = simulatedTerminalJourney();
    const take = await x.prepareTake(scope);
    x.transport.mode = "offer_closed";

    let armed = true;
    x.transport.outcomeBoundary = () => {
      x.durable.boundary.afterCommit = () => {
        if (armed) {
          armed = false;
          x.lifetime(false);
        }
      };
    };
    await assert.rejects(x.submit(take.ports));

    x.lifetime(true);
    x.durable.boundary.afterCommit = () => {};
    x.transport.outcomeBoundary = () => {};

    const store = take.ports.journal;
    const beforeReload = await store.read(scope, () => {});
    assert.equal(beforeReload.submission, "unknown");
    const originalId = beforeReload.commands?.submit?.commandId;
    assert.ok(originalId);

    const reload = x.select(scope);
    const durableBefore = await reload.client.command!(originalId);
    assert.ok(durableBefore && hasDanceExpiredOutcome(durableBefore));
    assert.equal(durableBefore.outcome.status, 409);
    assert.equal(durableBefore.outcome.code, "dance_offer_closed");

    const postsBeforeReload = reviewPosts(x.requests).length;
    await assert.rejects(
      createDanceReviewController(reload).load(signal()),
      offerClosed,
    );
    assert.equal(reviewPosts(x.requests).length, postsBeforeReload);

    const afterReload = await store.read(scope, () => {});
    assert.equal(afterReload.submission, "none");
    assert.equal(afterReload.terminal, "expired");
    assert.equal(await reload.client.retained!(), null);

    await createDancePreparationController(reload).closeTerminal(signal());
    x.transport.mode = "accepted";
    const takeB = await x.prepareTake(x.scopeB);
    const submittedB = await x.submit(takeB.ports);
    assert.equal(submittedB.result.kind, "review");
  }

  // Case B: lost acknowledgement AFTER journey save, BEFORE ID-specific acknowledgeRecovery.
  {
    const x = simulatedTerminalJourney();
    const take = await x.prepareTake(scope);
    x.transport.mode = "offer_closed";

    const origAck = take.ports.client.acknowledgeRecovery;
    let ackFailedOnce = false;
    take.ports.client.acknowledgeRecovery = async (commandId?: string) => {
      if (!ackFailedOnce) {
        ackFailedOnce = true;
        throw Error("SIMULATED ack loss after journey save");
      }
      return origAck(commandId);
    };
    await assert.rejects(x.submit(take.ports));
    assert.equal(ackFailedOnce, true);

    const store = take.ports.journal;
    const saved = await store.read(scope, () => {});
    assert.equal(saved.submission, "none");
    assert.equal(saved.terminal, "expired");
    // Journal latest is still unacknowledged until reload reconciles and acks this ID.
    const latestBefore = await x.durable.journal().latest(scope);
    assert.ok(latestBefore && hasDanceExpiredOutcome(latestBefore));

    const postsBefore = reviewPosts(x.requests).length;
    const reload = x.select(scope);
    await assert.rejects(
      createDanceReviewController(reload).load(signal()),
      offerClosed,
    );
    assert.equal(reviewPosts(x.requests).length, postsBefore);
    assert.equal(await x.durable.journal().latest(scope), null);
  }
});

test("capture 409 dance_offer_closed: direct, resumed, and interrupted settle cleanly without re-send", async () => {
  // Direct capture 409
  {
    const x = simulatedTerminalJourney();
    const ports = x.select(scope);
    x.transport.captureMode = "offer_closed";
    await assert.rejects(
      createDancePreparationController(ports).start(consent.termsHash, signal()),
      offerClosed,
    );
    const entry = await ports.journal.read(scope, () => {});
    assert.equal(entry.capture, null);
    assert.equal(entry.captureUnknown, false);
    assert.equal(await x.durable.journal().active(scope), null);
    assert.equal(await x.durable.journal().latest(scope), null);
  }

  // Resumed capture 409 after transport loss
  {
    const x = simulatedTerminalJourney();
    const ports = x.select(scope);
    x.transport.captureMode = "lost_before_acceptance";
    await assert.rejects(
      createDancePreparationController(ports).start(consent.termsHash, signal()),
    );
    const active = await x.durable.journal().active(scope);
    assert.ok(active && active.path === "captures");

    x.transport.captureMode = "offer_closed";
    const resumed = x.select(scope);
    await assert.rejects(
      createDancePreparationController(resumed).recover(
        consent.termsHash,
        signal(),
      ),
      offerClosed,
    );
    assert.equal(await x.durable.journal().active(scope), null);
    assert.equal(await x.durable.journal().latest(scope), null);
    assert.equal((await ports.journal.read(scope, () => {})).captureUnknown, false);
    assert.equal(capturePosts(x.requests).length, 2);
  }

  // Interrupted capture reconciliation after durable 409 journal commit
  {
    const x = simulatedTerminalJourney();
    const ports = x.select(scope);
    x.transport.captureMode = "offer_closed";
    let armed = true;
    x.transport.outcomeBoundary = () => {
      x.durable.boundary.afterCommit = () => {
        if (armed) {
          armed = false;
          x.lifetime(false);
        }
      };
    };
    await assert.rejects(
      createDancePreparationController(ports).start(consent.termsHash, signal()),
    );
    x.lifetime(true);
    x.durable.boundary.afterCommit = () => {};
    x.transport.outcomeBoundary = () => {};

    const postsBefore = capturePosts(x.requests).length;
    const reload = x.select(scope);
    await assert.rejects(
      createDancePreparationController(reload).recover(
        consent.termsHash,
        signal(),
      ),
      offerClosed,
    );
    assert.equal(capturePosts(x.requests).length, postsBefore);
    assert.equal((await ports.journal.read(scope, () => {})).captureUnknown, false);
    assert.equal(await x.durable.journal().latest(scope), null);
  }
});

test("auth (401/403), ambiguous (500, 409 dance_fence_changed), malformed journal pairs, and accepted receipts remain preserved", async () => {
  for (const mode of ["auth401", "auth403", "server500", "fence_changed"] as const) {
    const x = simulatedTerminalJourney();
    const take = await x.prepareTake(scope);
    x.transport.mode = mode;
    await assert.rejects(x.submit(take.ports));

    const entry = await take.ports.journal.read(scope, () => {});
    assert.equal(entry.submission, "unknown", `${mode} must keep submission unknown`);
    assert.equal(entry.terminal, null, `${mode} must not mark terminal`);
    // Inspect durable journal directly (client.retained rethrows latched 401/403).
    const active = await x.durable.journal().active(scope);
    assert.ok(active, `${mode} must keep active command in durable journal`);
    assert.equal(hasDanceExpiredOutcome(active), false);
    // Malformed crossed (status, code) pair must be rejected by journal.rejectExpired.
    await assert.rejects(
      x.durable.journal().rejectExpired(active, {
        status: 409,
        code: "dance_capture_expired",
      } as never),
      /dance_journal_conflict/,
    );
  }

  // Accepted receipt stays accepted.
  const x = simulatedTerminalJourney();
  const take = await x.prepareTake(scope);
  x.transport.mode = "accepted";
  const accepted = await x.submit(take.ports);
  assert.equal(accepted.result.kind, "review");
  const entry = await take.ports.journal.read(scope, () => {});
  assert.equal(entry.submission, "accepted");
  assert.equal(entry.terminal, null);
});

test("legacy non-prepared original preserves exact 409 dance_offer_closed across reload and closeTerminal without fabricating metadata", async () => {
  const x = simulatedTerminalJourney(),
    take = await x.prepareTake(scope);
  await x.f.journey.store.exclusive(scope, () => {}, async (h) => {
    await h.save({ submission: "unknown" });
  });
  x.transport.mode = "lost_before_acceptance";
  await assert.rejects(
    take.ports.client.submit(take.c.captureId, "media", hash(16)),
  );
  const original = await take.ports.client.retained!();
  assert.ok(original);
  assert.equal(original.targetKey, undefined);
  assert.equal(original.requestJson, undefined);

  x.transport.mode = "offer_closed";
  const reload = x.select(scope);
  await assert.rejects(
    createDanceReviewController(reload).load(signal()),
    offerClosed,
  );
  const before = reviewPosts(x.requests).length;
  // Second reload repeats exact 409 dance_offer_closed with zero extra POST.
  await assert.rejects(
    createDanceReviewController(reload).load(signal()),
    offerClosed,
  );
  assert.equal(reviewPosts(x.requests).length, before);

  const saved = await reload.client.command!(original.commandId);
  assert.ok(saved && hasDanceExpiredOutcome(saved));
  assert.equal(saved.outcome.status, 409);
  assert.equal(saved.outcome.code, "dance_offer_closed");
  assert.equal(sameOriginalCommand(original, saved), true);
  assert.equal(saved.targetKey, undefined);
  assert.equal(saved.requestJson, undefined);

  const state = await x.f.journey.store.read(scope, () => {});
  assert.equal(state.submission, "none");
  assert.equal(state.terminal, "expired");
  assert.equal(state.commands?.submit, undefined);

  await createDancePreparationController(reload).closeTerminal(signal());
  assert.equal(await x.durable.journal().latest(scope), null);
  assert.equal(
    hasDanceExpiredOutcome((await reload.client.command!(original.commandId))!),
    true,
  );
});
