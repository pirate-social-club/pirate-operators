import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

const saved = async (journalPath: string): Promise<Journal> =>
  JSON.parse(await readFile(journalPath, "utf8")) as Journal;

async function earlier<T>(work: () => Promise<T>, seconds = 1860): Promise<T> {
  const now = Date.now;
  Date.now = () => now() - seconds * 1000;
  try {
    return await work();
  } finally {
    Date.now = now;
  }
}

async function approve(f: Fixture) {
  const view = await f.send("prepare", f.prepareInput);
  return f.send("authorize", { signature: await f.sign(view.challenge) });
}

test("ambiguous registration after lost reply settles on explicit redeem via status recheck without repeating redeem or broadcast", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);
    f.dropRedeemReply();

    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);

    await f.restart();
    const reopened = await f.state();
    assert.equal(reopened.registrationRetryRequired, true);
    assert.equal(reopened.enrollmentStep, "confirm");

    let statusCalls = 0;
    let retryRedeemCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/status") statusCalls++;
      if (path === "/redeem") retryRedeemCalls++;
      return forward();
    });

    view = await f.send("redeem", {});
    assert.equal(statusCalls, 1);
    assert.equal(retryRedeemCalls, 0);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollmentStep, "settle");
    assert.equal(
      view.enrollment?.operations.some(
        (op) => op.kind === "registration" && op.state === "dispatched",
      ),
      true,
    );

    const afterSettle = await saved(f.journal);
    assert.equal(afterSettle.pending, null);
    assert.equal(afterSettle.phase, "running");

    await f.mine();
    view = await f.send("registration-status", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("failed status recheck during explicit redeem never repeats redeem, never swallows errors, and preserves ambiguous journal", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);
    f.dropRedeemReply();

    let view = await f.install();
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);

    let statusCalls = 0;
    let retryRedeemCalls = 0;
    let failureMode = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        retryRedeemCalls++;
        return forward();
      }
      if (path === "/status") {
        statusCalls++;
        failureMode++;
        if (failureMode === 1)
          return Response.json({ error: "hosted_unavailable" }, { status: 503 });
        if (failureMode === 2)
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        if (failureMode === 3)
          return Response.json({ error: "request_timeout" }, { status: 408 });
        if (failureMode === 4)
          throw new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          );
        if (failureMode === 5) throw new TypeError("fetch failed");
      }
      return forward();
    });

    for (let i = 1; i <= 5; i++) {
      const failed = await f.post("redeem", {});
      if (i === 3) {
        assert.ok(failed.status === 503 || failed.status === 409);
      } else {
        assert.equal(failed.status, 503);
      }
      assert.equal(statusCalls, i);
      assert.equal(retryRedeemCalls, 0);
      assert.equal(f.redeemDeliveries(), 1);
      assert.equal(f.broadcasts(), 1);

      const state = await f.state();
      assert.equal(state.phase, "unknown");
      assert.equal(state.registrationRetryRequired, true);
      assert.equal(state.enrollmentStep, "confirm");

      const journal = await saved(f.journal);
      assert.equal(journal.pending, "redeem");
      assert.equal(journal.phase, "unknown");
      assert.equal(journal.enrollment, null);
    }

    // Once status is reachable again, explicit redeem settles the existing
    // registration without issuing a second /redeem.
    view = await f.send("redeem", {});
    assert.equal(statusCalls, 6);
    assert.equal(retryRedeemCalls, 0);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.enrollmentStep, "settle");
  } finally {
    await f.close();
  }
});

test("failed status recheck when approval is already expired does not misroute into approval renewal or repeat redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await earlier(() => approve(f));
    f.loseRedeemBeforeDelivery(1);
    const stuck = await f.install();
    assert.equal(stuck.enrollmentStep, "confirm");
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);
    const before = await saved(f.journal);

    let statusCalls = 0;
    let redeemCalls = 0;
    let prepareCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/status") {
        statusCalls++;
        return Response.json({ error: "hosted_unavailable" }, { status: 503 });
      }
      if (path === "/redeem") redeemCalls++;
      if (path === "/prepare") prepareCalls++;
      return forward();
    });

    const failed = await f.post("redeem", {});
    assert.equal(failed.status, 503);
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 0);
    assert.equal(prepareCalls, 0);
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);

    const after = await saved(f.journal);
    assert.equal(after.pending, "redeem");
    assert.equal(after.phase, "unknown");
    assert.equal(after.enrollment, null);
    assert.equal(after.prepared!.expiresAt, before.prepared!.expiresAt);
  } finally {
    await f.close();
  }
});

test("genuine non-delivery confirms absence via status first and delivers explicit redeem once", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);
    f.loseRedeemBeforeDelivery(1);

    let view = await f.install();
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);

    await f.restart();

    const order: string[] = [];
    f.interceptHosted(async (path, forward) => {
      order.push(path);
      return forward();
    });

    view = await f.send("redeem", {});
    assert.deepEqual(order, ["/status", "/readiness", "/redeem"]);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollmentStep, "settle");

    await f.mine();
    view = await f.send("registration-status", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("expired approval with genuine non-delivery rechecks status once without double read and renews approval", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await earlier(() => approve(f));
    f.loseRedeemBeforeDelivery(1);
    const stuck = await f.install();
    assert.equal(stuck.enrollmentStep, "confirm");
    assert.equal(f.redeemDeliveries(), 0);
    assert.equal(f.broadcasts(), 0);

    let statusCalls = 0;
    let redeemCalls = 0;
    let prepareCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/status") statusCalls++;
      if (path === "/redeem") redeemCalls++;
      if (path === "/prepare") prepareCalls++;
      return forward();
    });

    const view = await f.send("redeem", {});
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 1);
    assert.equal(prepareCalls, 1);
    assert.equal(view.enrollmentStep, "approve");
    assert.equal(view.approvalExpired, true);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("replaced approval refused on pre-redeem status preserves authorization renewal without sending redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await earlier(() => approve(f));
    f.loseRedeemBeforeDelivery(1);
    await f.install();

    // Registrar renews the expired approval, but the Wizard loses the /prepare reply.
    f.dropPrepareReply();
    const afterLostRenewal = await f.send("redeem", {});
    assert.equal(afterLostRenewal.enrollmentStep, "confirm");

    await f.restart();

    let statusCalls = 0;
    let redeemCalls = 0;
    let prepareCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/status") statusCalls++;
      if (path === "/redeem") redeemCalls++;
      if (path === "/prepare") prepareCalls++;
      return forward();
    });

    const renewed = await f.send("redeem", {});
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 0);
    assert.equal(prepareCalls, 1);
    assert.equal(renewed.enrollmentStep, "approve");
    assert.equal(renewed.approvalExpired, true);
    assert.equal(renewed.controllerAuthorized, false);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});
