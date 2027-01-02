import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { isInstallationStartTimeout } from "../server/web2-setup.ts";
import {
  isRecoverableSavedInstallView,
  isWeb2SessionEnded,
  safeErrorCode,
  shouldPollWeb2State,
  stoppedFailureFromError,
  stoppedStatusPresentation,
} from "../src/setup/setup-failure.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

test("the Wizard client distinguishes pairing and CSRF denials from other HTTP errors", async () => {
  const snapshot = {
    available: true,
    csrf: "a".repeat(64),
    view: { revision: 1 },
  } as Awaited<ReturnType<ReturnType<typeof createWeb2WizardClient>["state"]>>;
  const responses = [
    { status: 401, body: "Unavailable", ended: true },
    { status: 403, body: '{"error":"operator_authorization_required"}', ended: true },
    { status: 403, body: '{"error":"Setup session expired. Reload the page."}', ended: true },
    { status: 403, body: "Forbidden", ended: false },
    { status: 503, body: "Unavailable", ended: false },
  ];
  for (const { status, body, ended } of responses) {
    const client = createWeb2WizardClient(async () => new Response(body, { status }));
    for (const request of [() => client.state(), () => client.send("telegram-check", {}, snapshot)]) {
      await assert.rejects(request, (error: unknown) => {
        assert.equal((error as { status?: unknown }).status, status);
        assert.equal(isWeb2SessionEnded(error), ended);
        return true;
      });
    }
  }
});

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
  });

  // A browser-side or third-party exception without an HTTP runner status must
  // not surface raw internal codes on the stopped page.
  const localError = Object.assign(new Error("internal stack detail"), {
    code: "internal_secret_code",
  });
  assert.deepEqual(stoppedFailureFromError(localError), {
    kind: "stopped",
    message: "This step did not complete.",
  });

  // Invalid runner error codes are filtered out.
  const badRunner = Object.assign(new Error("line 1\nline 2"), {
    status: 502,
    code: "NOT-VALID-CODE",
  });
  assert.deepEqual(stoppedFailureFromError(badRunner), {
    kind: "stopped",
    message: "This step did not complete.",
  });
});

test("stoppedStatusPresentation stays terse and validates code", () => {
  assert.deepEqual(
    stoppedStatusPresentation({ code: "web2_installation_start_timeout" }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      code: "web2_installation_start_timeout",
      detail: "Your community didn’t answer in time. Wait a moment, then try again.",
    },
  );
  assert.deepEqual(stoppedStatusPresentation({ code: "BadCode" }), {
    title: "Setup stopped",
    line: "Your progress is saved.",
  });
  // An unknown coded refusal never falls back to generic "This step didn't finish."
  // without naming its code, in either English or Arabic.
  const generic = "This step didn’t finish. Try again. If this message returns, check the setup log on this server.";
  assert.deepEqual(
    stoppedStatusPresentation({ code: "web2_future_unknown_code", detail: generic }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      code: "web2_future_unknown_code",
      detail: "Setup stopped. Check the server log for web2_future_unknown_code",
    },
  );
  assert.deepEqual(
    stoppedStatusPresentation({ code: "web2_future_unknown_code", detail: generic, lang: "ar" }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      code: "web2_future_unknown_code",
      detail: "توقّف الإعداد. ابحث في سجلّ الخادم عن web2_future_unknown_code",
    },
  );
  assert.deepEqual(
    stoppedStatusPresentation({ code: "web2_future_unknown_code" }),
    {
      title: "Setup stopped",
      line: "Your progress is saved.",
      code: "web2_future_unknown_code",
      detail: "Setup stopped. Check the server log for web2_future_unknown_code",
    },
  );
  // Owner-actionable refusals keep their own Arabic words.
  assert.equal(
    stoppedStatusPresentation({
      code: "pin_provider_unavailable",
      detail: "This storage plan is full. Raise the plan in the same Filebase account.",
      lang: "ar",
    }).detail,
    "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.",
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "pin_provider_unavailable",
      detail: "This storage bucket is full. Use another storage key, or free space and try again.",
      lang: "ar",
    }).detail,
    "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.",
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "install_directory_unavailable",
      detail: "Waiting for network confirmation.",
      lang: "ar",
    }).detail,
    "بانتظار تأكيد الشبكة.",
  );
  const keysInUseEn =
    "The old server is still running and still sends transactions with the community’s keys. Don’t try again until that server has been destroyed. Then wait five minutes.";
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_keys_in_use",
      detail: keysInUseEn,
    }).detail,
    keysInUseEn,
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_keys_in_use",
      detail: keysInUseEn,
      lang: "ar",
    }).detail,
    "لا يزال الخادم القديم يعمل ويرسل معاملات بمفاتيح المجتمع. لا تحاول قبل تدمير الخادم القديم، ثم انتظر خمس دقائق.",
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_other_release",
      detail: "This server runs another version than the lost server. Nothing changed. Stop and check the setup log on this server.",
      lang: "ar",
    }).detail,
    "يعمل هذا الخادم بإصدار مختلف عن الخادم المفقود. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.",
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_other_release",
      detail: `This server runs release ${"5".repeat(40)}, not the lost server’s ${"4".repeat(40)}. Nothing changed. Stop and check the setup log on this server.`,
      lang: "ar",
    }).detail,
    `يعمل هذا الخادم بالإصدار ${"5".repeat(40)} وليس إصدار الخادم المفقود ${"4".repeat(40)}. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.`,
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_other_release",
      detail: `This server runs release ${"5".repeat(40)}, and the copy’s release note is missing. Nothing changed. Stop and check the setup log on this server.`,
      lang: "ar",
    }).detail,
    `يعمل هذا الخادم بالإصدار ${"5".repeat(40)}، وملاحظة إصدار النسخة مفقودة. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.`,
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "community_return_other_release",
      detail: `This server runs release ${"5".repeat(40)}, and the copy’s release note is damaged. Nothing changed. Stop and check the setup log on this server.`,
      lang: "ar",
    }).detail,
    `يعمل هذا الخادم بالإصدار ${"5".repeat(40)}، وملاحظة إصدار النسخة تالفة. لم يتغيّر شيء. توقّف وراجع سجلّ الإعداد على الخادم.`,
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "web2_telegram_not_connected",
      detail: "No Telegram bot is connected.",
      lang: "ar",
    }).detail,
    "لا يوجد بوت تيليجرام متّصل.",
  );
  assert.equal(
    stoppedStatusPresentation({
      code: "media_storage_generation_changed",
      detail: "The storage key was changed in another window. Enter a new key to replace it.",
      lang: "ar",
    }).detail,
    "تغيّر مفتاح التخزين في نافذة أخرى. أدخل مفتاحاً جديداً لاستبداله.",
  );
  assert.equal(
    safeErrorCode("web2_installation_start_timeout"),
    "web2_installation_start_timeout",
  );
  assert.equal(safeErrorCode("BadCode"), undefined);
});

test("isInstallationStartTimeout matches TimeoutError and AbortError/ABORT_ERR caused by TimeoutError only", async () => {
  assert.equal(
    isInstallationStartTimeout(
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    ),
    true,
  );
  assert.equal(
    isInstallationStartTimeout(
      Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
        code: "ABORT_ERR",
        cause: new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      }),
    ),
    true,
  );
  let realAbortError: unknown;
  try {
    await delay(5000, undefined, { signal: AbortSignal.timeout(1) });
  } catch (error) {
    realAbortError = error;
  }
  assert.equal(isInstallationStartTimeout(realAbortError), true);

  // Manual AbortError without a TimeoutError cause must not be misclassified.
  assert.equal(
    isInstallationStartTimeout(
      Object.assign(new Error("The operation was aborted"), {
        name: "AbortError",
        code: "ABORT_ERR",
      }),
    ),
    false,
  );
  assert.equal(isInstallationStartTimeout(new Error("other failure")), false);
  assert.equal(isInstallationStartTimeout(null), false);
});

test("shouldPollWeb2State polls only for saved-install stops or unfailed server-busy views, leaving non-install stops quiet", () => {
  assert.equal(
    shouldPollWeb2State({
      viewBusy: false,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: true,
    }),
    true,
  );
  assert.equal(
    shouldPollWeb2State({
      viewBusy: true,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: true,
    }),
    true,
  );
  // Non-install stopped screens must stay completely quiet even if viewBusy is set.
  assert.equal(
    shouldPollWeb2State({
      viewBusy: false,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: false,
    }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({
      viewBusy: true,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: false,
    }),
    false,
  );
  assert.equal(
    shouldPollWeb2State({
      viewBusy: false,
      localBusy: false,
      failureKind: "stopped",
    }),
    false,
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
    shouldPollWeb2State({
      viewBusy: false,
      localBusy: true,
      failureKind: "stopped",
      savedInstallStopped: true,
    }),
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
  // Storage stops while the server is still busy keep polling until idle, then stay quiet.
  assert.equal(
    shouldPollWeb2State({
      viewBusy: true,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: false,
      storageBusyStopped: true,
    }),
    true,
  );
  assert.equal(
    shouldPollWeb2State({
      viewBusy: false,
      localBusy: false,
      failureKind: "stopped",
      savedInstallStopped: false,
      storageBusyStopped: true,
    }),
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
