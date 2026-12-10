import assert from "node:assert/strict";
import test from "node:test";
import {
  isRecoverableSavedInstallView,
  safeErrorCode,
  safeStoppedDetail,
  shouldPollWeb2State,
  stoppedFailureFromError,
  stoppedStatusPresentation,
} from "../src/setup/setup-failure.ts";

test("stoppedFailureFromError keeps validated runner codes and hides non-runner internals", () => {
  const runnerError = Object.assign(
    new Error(
      "The community did not answer before the startup wait expired. Your approval is saved; wait for it to finish or try again.",
    ),
    { status: 503, code: "web2_installation_start_timeout" },
  );
  assert.deepEqual(stoppedFailureFromError(runnerError), {
    kind: "stopped",
    message:
      "The community did not answer before the startup wait expired. Your approval is saved; wait for it to finish or try again.",
    code: "web2_installation_start_timeout",
    detail:
      "The community did not answer before the startup wait expired. Your approval is saved; wait for it to finish or try again.",
  });

  // A browser-side or third-party exception without an HTTP runner status must
  // not surface raw internal messages or codes on the stopped page.
  const localError = Object.assign(new Error("internal stack detail"), {
    code: "internal_secret_code",
  });
  assert.deepEqual(stoppedFailureFromError(localError), {
    kind: "stopped",
    message: "internal stack detail",
  });

  // Invalid or multiline runner fields are filtered out.
  const badRunner = Object.assign(new Error("line 1\nline 2"), {
    status: 502,
    code: "NOT-VALID-CODE",
  });
  assert.deepEqual(stoppedFailureFromError(badRunner), {
    kind: "stopped",
    message: "line 1\nline 2",
  });
});

test("stoppedStatusPresentation validates code and detail", () => {
  assert.deepEqual(
    stoppedStatusPresentation({
      code: "web2_installation_start_timeout",
      detail: "Your approval is saved; try again.",
    }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      detail: "Your approval is saved; try again.",
      code: "web2_installation_start_timeout",
    },
  );
  assert.equal(safeErrorCode("web2_installation_start_timeout"), "web2_installation_start_timeout");
  assert.equal(safeErrorCode("BadCode"), undefined);
  assert.equal(safeStoppedDetail("ok line"), "ok line");
  assert.equal(safeStoppedDetail("two\nlines"), undefined);
});

test("shouldPollWeb2State polls while stopped or server-busy, never during active requests or terminal session states", () => {
  assert.equal(
    shouldPollWeb2State({ viewBusy: false, localBusy: false, failureKind: "stopped" }),
    true,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: true, localBusy: false, failureKind: "stopped" }),
    true,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: true, localBusy: false, failureKind: undefined }),
    true,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: false, localBusy: false, failureKind: undefined }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: false, localBusy: true, failureKind: "stopped" }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: true, localBusy: false, failureKind: "session-ended" }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: true, localBusy: false, failureKind: "connection-lost" }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({ viewBusy: true, localBusy: false, failureKind: "approval" }),
    false,
  );
});

test("isRecoverableSavedInstallView matches only an approved, unconfirmed, non-running saved install plan", () => {
  const plan = { planId: "web2-abc", planDigest: "d".repeat(64) };
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: true,
      installationUnconfirmed: true,
      installPlan: plan,
      observation: null,
    }),
    true,
  );
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: true,
      installationUnconfirmed: true,
      installPlan: plan,
      observation: { state: "unavailable" },
    }),
    true,
  );
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: true,
      installationUnconfirmed: true,
      installPlan: plan,
      observation: { state: "running" },
    }),
    false,
  );
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: true,
      installationUnconfirmed: false,
      installPlan: plan,
      observation: { state: "unavailable" },
    }),
    false,
  );
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: false,
      installationUnconfirmed: true,
      installPlan: plan,
      observation: null,
    }),
    false,
  );
  assert.equal(
    isRecoverableSavedInstallView({
      installationApproved: true,
      installationUnconfirmed: true,
      installPlan: null,
      observation: null,
    }),
    false,
  );
});
