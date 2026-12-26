import test from "node:test";
import assert from "node:assert/strict";
import {
  SESSION_REMAINING_HEADER,
  createSessionAnchor,
  formatSessionRemaining,
  isSessionWarning,
  parseSessionRemainingSeconds,
  remainingSessionSeconds,
  shouldExpireSessionLocally,
} from "../src/setup/session-status.ts";
import { storageCurrentStatusLine, storageRowStatus } from "../src/setup/storage-status.ts";
import { createWeb2WizardClient } from "../src/web2-api.ts";

const VALID_CSRF = "a".repeat(64);

function okSnapshotResponse(headers: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({
      available: true,
      csrf: VALID_CSRF,
      view: {
        schema: "pirate.web2-wizard-view/1",
        revision: 1,
        phase: "idle",
        busy: false,
        recipients: [],
      },
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json", ...headers },
    },
  );
}

test("parseSessionRemainingSeconds accepts non-negative integers and tolerates missing or invalid values", () => {
  assert.equal(parseSessionRemainingSeconds("3600"), 3600);
  assert.equal(parseSessionRemainingSeconds(" 42 "), 42);
  assert.equal(parseSessionRemainingSeconds("0"), 0);
  assert.equal(parseSessionRemainingSeconds(null), undefined);
  assert.equal(parseSessionRemainingSeconds(undefined), undefined);
  assert.equal(parseSessionRemainingSeconds(""), undefined);
  assert.equal(parseSessionRemainingSeconds("   "), undefined);
  assert.equal(parseSessionRemainingSeconds("-5"), undefined);
  assert.equal(parseSessionRemainingSeconds("12.5"), undefined);
  assert.equal(parseSessionRemainingSeconds("NaN"), undefined);
  assert.equal(parseSessionRemainingSeconds("Infinity"), undefined);
  assert.equal(parseSessionRemainingSeconds("60s"), undefined);
});

test("monotonic countdown avoids wall-clock skew and clamps at zero", () => {
  // Anchored on monotonic ms, unaffected by system clock changes.
  const anchor = createSessionAnchor(120, 10_000);
  assert.equal(remainingSessionSeconds(anchor, 10_000), 120);
  assert.equal(remainingSessionSeconds(anchor, 10_999), 120);
  assert.equal(remainingSessionSeconds(anchor, 11_000), 119);
  assert.equal(remainingSessionSeconds(anchor, 10_000 + 119_500), 1);
  assert.equal(remainingSessionSeconds(anchor, 10_000 + 120_000), 0);
  assert.equal(remainingSessionSeconds(anchor, 10_000 + 500_000), 0);
  // Monotonic jitter (earlier timestamp) never increases remaining seconds.
  assert.equal(remainingSessionSeconds(anchor, 9_000), 120);
});

test("formatSessionRemaining and warning threshold render compact readable text", () => {
  assert.equal(formatSessionRemaining(604800), "7d 00h");
  assert.equal(formatSessionRemaining(604799), "6d 23h");
  assert.equal(formatSessionRemaining(86399), "23h 59m");
  assert.equal(formatSessionRemaining(3600), "1h 00m");
  assert.equal(formatSessionRemaining(3599), "59m 59s");
  assert.equal(formatSessionRemaining(65), "1m 05s");
  assert.equal(formatSessionRemaining(60), "1m 00s");
  assert.equal(formatSessionRemaining(59), "59s");
  assert.equal(formatSessionRemaining(5), "5s");
  assert.equal(formatSessionRemaining(0), "0s");

  assert.equal(isSessionWarning(301), false);
  assert.equal(isSessionWarning(300), true);
  assert.equal(isSessionWarning(1), true);
  assert.equal(isSessionWarning(0), true);
});

test("shouldExpireSessionLocally delays expiry while work is in flight", () => {
  assert.equal(shouldExpireSessionLocally({ remainingSeconds: 10, busy: false, alreadyEnded: false }), false);
  assert.equal(shouldExpireSessionLocally({ remainingSeconds: 0, busy: true, alreadyEnded: false }), false);
  assert.equal(shouldExpireSessionLocally({ remainingSeconds: 0, busy: false, alreadyEnded: true }), false);
  assert.equal(shouldExpireSessionLocally({ remainingSeconds: 0, busy: false, alreadyEnded: false }), true);
  assert.equal(shouldExpireSessionLocally({ remainingSeconds: undefined, busy: false, alreadyEnded: false }), false);
});

test("createWeb2WizardClient reads X-Pirate-Session-Remaining-Seconds and tolerates missing header", async () => {
  const withHeader = createWeb2WizardClient(async () =>
    okSnapshotResponse({ [SESSION_REMAINING_HEADER]: "2745" }),
  );
  const snap1 = await withHeader.state();
  assert.equal(snap1.sessionRemainingSeconds, 2745);

  const lowercaseHeader = createWeb2WizardClient(async () =>
    okSnapshotResponse({ "x-pirate-session-remaining-seconds": "0" }),
  );
  const snap2 = await lowercaseHeader.state();
  assert.equal(snap2.sessionRemainingSeconds, 0);

  const olderRunner = createWeb2WizardClient(async () => okSnapshotResponse());
  const snap3 = await olderRunner.state();
  assert.equal(snap3.sessionRemainingSeconds, undefined);

  const malformedHeader = createWeb2WizardClient(async () =>
    okSnapshotResponse({ [SESSION_REMAINING_HEADER]: "invalid" }),
  );
  const snap4 = await malformedHeader.state();
  assert.equal(snap4.sessionRemainingSeconds, undefined);
});

test("storageRowStatus projects saved observations, errors, and empty state without exposing secrets", () => {
  assert.deepEqual(storageRowStatus({ state: "empty" }), {
    connected: false,
    warning: false,
    detail: "Not connected",
    canCheck: false,
  });

  assert.deepEqual(
    storageRowStatus({
      state: "saved",
      generation: 1,
      pinCount: 4,
      observation: { outcome: "ok", checkedAt: 1000, pinCount: 4 },
    }),
    {
      connected: true,
      warning: false,
      detail: "Connected",
      canCheck: true,
    },
  );

  assert.deepEqual(
    storageRowStatus({
      state: "saved",
      generation: 1,
      observation: { outcome: "declined", checkedAt: 1000 },
    }),
    {
      connected: false,
      warning: true,
      detail: "Filebase refused the key.",
      canCheck: true,
    },
  );

  assert.deepEqual(
    storageRowStatus({
      state: "saved",
      generation: 1,
      observation: { outcome: "unavailable", checkedAt: 1000 },
    }),
    {
      connected: false,
      warning: true,
      detail: "Couldn’t reach Filebase. Try again.",
      canCheck: true,
    },
  );

  assert.equal(
    storageCurrentStatusLine({ state: "saved", generation: 2, observation: { outcome: "ok", checkedAt: 1000 } }),
    "Current storage: Connected",
  );
  assert.equal(
    storageCurrentStatusLine({ state: "saved", generation: 2, observation: { outcome: "ok", checkedAt: 1000 } }, true),
    "التخزين الحالي: متّصل",
  );
  assert.equal(
    storageCurrentStatusLine({ state: "saved", generation: 2, observation: { outcome: "declined", checkedAt: 1000 } }, true),
    "التخزين الحالي: رفض Filebase المفتاح.",
  );
  assert.equal(
    storageCurrentStatusLine({ state: "empty" }, true),
    "التخزين الحالي: غير متّصل",
  );

  const declined = {
    state: "saved" as const,
    generation: 1,
    observation: { outcome: "declined" as const, checkedAt: 1000 },
  };
  assert.deepEqual(storageRowStatus(declined, "plan-full"), {
    connected: false,
    warning: true,
    detail: "This storage plan is full. Raise the plan in the same Filebase account.",
    canCheck: true,
  });
  assert.deepEqual(storageRowStatus(declined, "plan-full", true), {
    connected: false,
    warning: true,
    detail: "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.",
    canCheck: true,
  });
  assert.deepEqual(storageRowStatus(declined, "bucket-refused"), {
    connected: false,
    warning: true,
    detail: "Filebase refused this bucket. Check in Filebase that it still exists and is active.",
    canCheck: true,
  });
  assert.deepEqual(storageRowStatus(declined, "bucket-refused", true), {
    connected: false,
    warning: true,
    detail: "رفض Filebase هذا المخزن. تحقّق في Filebase من أنه ما زال موجودًا ونشطًا.",
    canCheck: true,
  });

  // HTTP 402 on Check again stores "unavailable" for automatic recovery while still
  // showing the plan-full message immediately for the active check response.
  const unavailable = {
    state: "saved" as const,
    generation: 1,
    observation: { outcome: "unavailable" as const, checkedAt: 1000 },
  };
  assert.deepEqual(storageRowStatus(unavailable, "plan-full"), {
    connected: false,
    warning: true,
    detail: "This storage plan is full. Raise the plan in the same Filebase account.",
    canCheck: true,
  });
  assert.deepEqual(storageRowStatus(unavailable, "plan-full", true), {
    connected: false,
    warning: true,
    detail: "خطة التخزين ممتلئة. ارفع الخطة في نفس حساب Filebase.",
    canCheck: true,
  });
});
