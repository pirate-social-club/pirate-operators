import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import type { Journal } from "../apps/community-wizard/server/web2-journal.ts";
import { hostedWizardFixture } from "./fixtures/web2-hosted-wizard.ts";

type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

const saved = async (journalPath: string): Promise<Journal> =>
  JSON.parse(await readFile(journalPath, "utf8"));

async function earlier<T>(work: () => Promise<T>, seconds = 1860) {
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

test("503 JSON on /redeem stays unknown, transient /status reads fail with HTTP 503 hosted_status_unavailable preserving journal, and read settles without second redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);

    let redeemCalls = 0;
    let redeemForwards = 0;
    let statusCalls = 0;
    let statusFailures = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        redeemForwards++;
        const real = await forward();
        assert.equal(real.status, 200);
        return Response.json({ error: "hosted_unavailable" }, { status: 503 });
      }
      if (path === "/status") {
        statusCalls++;
        statusFailures++;
        if (statusFailures === 1)
          return Response.json({ error: "hosted_unavailable" }, { status: 503 });
        if (statusFailures === 2)
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        if (statusFailures === 3)
          return Response.json({ error: "request_timeout" }, { status: 408 });
        if (statusFailures === 4)
          throw new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          );
        if (statusFailures === 5) throw new TypeError("fetch failed");
      }
      return forward();
    });

    // Install triggers inline /redeem. The 503 JSON reply must stay unknown,
    // never surface hosted_request_refused, and never auto-resend /redeem.
    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(statusCalls, 0);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    const journalAfterRedeem = await saved(f.journal);
    assert.equal(journalAfterRedeem.pending, "redeem");
    assert.equal(journalAfterRedeem.phase, "unknown");
    assert.equal(journalAfterRedeem.enrollment, null);

    // Five transient /status read failures (503, 504, 408, TimeoutError,
    // transport loss) must fail with HTTP 503 hosted_status_unavailable,
    // preserve the ambiguous journal, and issue no second /redeem.
    for (let i = 1; i <= 5; i++) {
      const failed = await f.post("registration-status", {});
      assert.equal(failed.status, 503);
      assert.equal(failed.body.code, "hosted_status_unavailable");
      const state = await f.state();
      assert.equal(state.phase, "unknown");
      assert.equal(state.registrationRetryRequired, true);
      assert.equal(state.enrollmentStep, "confirm");
      const journalDuringFailure = await saved(f.journal);
      assert.equal(journalDuringFailure.pending, "redeem");
      assert.equal(journalDuringFailure.phase, "unknown");
      assert.equal(journalDuringFailure.enrollment, null);
      assert.equal(statusCalls, i);
      assert.equal(redeemCalls, 1);
      assert.equal(redeemForwards, 1);
      assert.equal(f.redeemDeliveries(), 1);
      assert.equal(f.broadcasts(), 1);
    }

    // The sixth /status read succeeds and settles the dispatched registration.
    view = await f.send("registration-status", {});
    assert.equal(statusCalls, 6);
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollmentStep, "settle");
    assert.equal(view.enrollment?.operations.length, 1);
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
    assert.equal(view.enrollment?.operations[0]?.state, "dispatched");
    const journalSettled = await saved(f.journal);
    assert.equal(journalSettled.pending, null);
    assert.equal(journalSettled.phase, "running");

    // Mining and reconciling completes registration with still one redeem.
    await f.mine();
    view = await f.send("reconcile", {});
    assert.equal(view.enrollmentStep, "registered");
    assert.equal(view.enrollment?.operations[0]?.state, "consumed");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(f.redeemDeliveries(), 1);
    assert.equal(f.broadcasts(), 1);
  } finally {
    await f.close();
  }
});

test("408 JSON directly on /redeem after dispatch stays unknown and settles via status read without refusal or second redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);

    let redeemCalls = 0;
    let redeemForwards = 0;
    let statusCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        redeemForwards++;
        const real = await forward();
        assert.equal(real.status, 200);
        return Response.json({ error: "request_timeout" }, { status: 408 });
      }
      if (path === "/status") statusCalls++;
      return forward();
    });

    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(statusCalls, 0);
    assert.equal(f.broadcasts(), 1);

    view = await f.send("registration-status", {});
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
    assert.equal(view.enrollment?.operations[0]?.state, "dispatched");
  } finally {
    await f.close();
  }
});

test("client-side timeout on /redeem itself settles via status read without refusal or second redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);

    let redeemCalls = 0;
    let redeemForwards = 0;
    let statusCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        redeemForwards++;
        const real = await forward();
        assert.equal(real.status, 200);
        throw new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
      }
      if (path === "/status") statusCalls++;
      return forward();
    });

    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(statusCalls, 0);
    assert.equal(f.broadcasts(), 1);

    view = await f.send("registration-status", {});
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
    assert.equal(view.enrollment?.operations[0]?.state, "dispatched");
  } finally {
    await f.close();
  }
});

test("504 JSON on /redeem before delivery stays unconfirmed with zero auto-resend until explicit redeem", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await approve(f);

    let redeemCalls = 0;
    let redeemForwards = 0;
    let statusCalls = 0;
    let blockFirstRedeem = true;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        if (blockFirstRedeem) {
          blockFirstRedeem = false;
          return Response.json({ error: "gateway_timeout" }, { status: 504 });
        }
        redeemForwards++;
      }
      if (path === "/status") statusCalls++;
      return forward();
    });

    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 0);
    assert.equal(statusCalls, 0);
    assert.equal(f.broadcasts(), 0);

    // Status read confirms nothing recorded yet; no second /redeem is sent.
    view = await f.send("registration-status", {});
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 0);
    assert.equal(f.broadcasts(), 0);

    // Explicit redeem sends once and settles.
    view = await f.send("redeem", {});
    assert.equal(redeemCalls, 2);
    assert.equal(redeemForwards, 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollment?.operations[0]?.kind, "registration");
  } finally {
    await f.close();
  }
});

test("approval expiring in flight during /redeem + 503 stays unknown and settles via status read", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  const realNow = Date.now;
  try {
    // Valid for 10 seconds at request start.
    await earlier(() => approve(f), 1790);

    let redeemCalls = 0;
    let redeemForwards = 0;
    let statusCalls = 0;
    let offsetMs = 0;
    Date.now = () => realNow() + offsetMs;

    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        redeemForwards++;
        const real = await forward();
        assert.equal(real.status, 200);
        // Expire while /redeem is in flight.
        offsetMs = 20_000;
        return Response.json({ error: "hosted_unavailable" }, { status: 503 });
      }
      if (path === "/status") statusCalls++;
      return forward();
    });

    let view = await f.install();
    assert.equal(view.phase, "unknown");
    assert.equal(view.registrationRetryRequired, true);
    assert.equal(view.enrollmentStep, "confirm");
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(statusCalls, 0);
    assert.equal(f.broadcasts(), 1);

    view = await f.send("registration-status", {});
    assert.equal(statusCalls, 1);
    assert.equal(redeemCalls, 1);
    assert.equal(redeemForwards, 1);
    assert.equal(f.broadcasts(), 1);
    assert.equal(view.registrationRetryRequired, false);
    assert.equal(view.phase, "running");
    assert.equal(view.enrollment?.operations[0]?.state, "dispatched");
  } finally {
    Date.now = realNow;
    await f.close();
  }
});

test("approval already expired before /redeem + 503 enters existing status and approval-expiry recovery", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await earlier(() => approve(f));
    f.loseRedeemBeforeDelivery(1);
    const stuckView = await f.install();
    assert.equal(stuckView.enrollmentStep, "confirm");
    assert.equal(f.broadcasts(), 0);

    let redeemCalls = 0;
    let statusCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        return Response.json({ error: "hosted_unavailable" }, { status: 503 });
      }
      if (path === "/status") {
        statusCalls++;
        return forward();
      }
      if (path === "/prepare") {
        return Response.json({ error: "enrollment_inactive" }, { status: 409 });
      }
      return forward();
    });

    const refused = await f.post("redeem", {});
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, "web2_approval_expired");
    assert.equal(redeemCalls, 1);
    assert.equal(statusCalls, 1);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("genuine 4xx policy, rate-limit, and authorization refusals on /redeem remain refusals", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true });
  try {
    await approve(f);

    let mode: "409" | "429" | "403" = "409";
    let redeemCalls = 0;
    f.interceptHosted(async (path, forward) => {
      if (path === "/redeem") {
        redeemCalls++;
        if (mode === "409")
          return Response.json({ error: "hosted_policy_changed" }, { status: 409 });
        if (mode === "429")
          return Response.json({ error: "rate_limited" }, { status: 429 });
        return Response.json({ error: "controller_proof_invalid" }, { status: 403 });
      }
      return forward();
    });

    const planView = await f.send("installation-prepare", {});
    const plan = planView.installPlan!;
    const install409 = await f.post("install", {
      planId: plan.planId,
      planDigest: plan.planDigest,
      approved: true,
      installationSignature: await f.sign(planView.installationChallenge),
    });
    assert.equal(install409.status, 409);
    assert.equal(install409.body.code, "hosted_request_refused");
    assert.equal(redeemCalls, 1);
    assert.equal(f.broadcasts(), 0);

    mode = "429";
    const redeem429 = await f.post("redeem", {});
    assert.equal(redeem429.status, 429);
    assert.equal(redeem429.body.code, "hosted_request_refused");
    assert.equal(redeemCalls, 2);
    assert.equal(f.broadcasts(), 0);

    mode = "403";
    const redeem403 = await f.post("redeem", {});
    assert.equal(redeem403.status, 409);
    assert.equal(redeem403.body.code, "hosted_authorization_refused");
    assert.equal(redeemCalls, 3);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});

test("setup explains each Handshake refusal without reflecting details or losing the pending redemption", async () => {
  const f = await hostedWizardFixture({ scriptedInstallation: true, holdRegistration: true });
  try {
    await approve(f);
    let reason = "";
    f.interceptHosted(async (path, forward) => path === "/redeem"
      ? Response.json({ error: reason, details: "private diagnostic" }, { status: 503 })
      : forward());
    const view = await f.send("installation-prepare", {});
    const install = {
      planId: view.installPlan!.planId, planDigest: view.installPlan!.planDigest,
      approved: true, installationSignature: await f.sign(view.installationChallenge),
    };
    let first = true;
    for (const [code, wording] of [
      ["hns_verifier_busy", /busy/i], ["hns_sources_disagree", /disagree/i],
      ["hns_name_missing", /couldn’t find/i], ["hns_verifier_unavailable", /unavailable/i],
    ] as const) {
      reason = code;
      const reply: Awaited<ReturnType<typeof f.post>> = first ? await f.post("install", install) : await f.post("redeem", {});
      first = false;
      assert.equal(reply.status, 503);
      assert.equal(reply.body.code, code);
      assert.match(String(reply.body.error), wording);
      assert.doesNotMatch(JSON.stringify(reply.body), /private diagnostic/);
      assert.equal((await saved(f.journal)).pending, "redeem");
      assert.equal((await f.state()).registrationRetryRequired, true);
      assert.equal(f.broadcasts(), 0);
    }
    reason = "hns_verifier_busy_private";
    const result = await f.send("redeem", {});
    assert.equal(result.phase, "unknown");
    assert.equal(result.registrationRetryRequired, true);
    assert.equal(f.broadcasts(), 0);
  } finally {
    await f.close();
  }
});
