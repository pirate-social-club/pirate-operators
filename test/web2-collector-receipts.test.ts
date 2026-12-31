import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonical } from "../packages/community/common.ts";
import type { Web2PrivatePracticeActivation } from "../packages/community/web2-private-practice-activation.ts";
import type { Web2PublishingActivation } from "../packages/community/web2-publishing-activation.ts";
import type { Web2InstallPlan } from "../deploy/linux/web2-profile-authority.ts";
import { compareSettledCollectorReceipts as compare } from "../deploy/linux/web2-collector-receipts.ts";

// Same IDs can restart between writes or after both. A retired pair, a mixed
// recovery, a future row or crossing starts must fail even with reciprocal pins.
// Sequential approval can omit the first pin. Renewal can leave an old one.
// Neither excuses missing evidence, a wrong body or noncanonical bytes.
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const digest = (body: unknown) => sha(canonical(body));
const line = (row: unknown) => canonical(row) + "\n";

// Synthetic fragments at the boundary after signature and plan verification.
const identity = { planId: "original", installationId: "fixture", generation: 1 };
const originalPlan = { ...identity, draft: { revision: 1 } } as unknown as Web2InstallPlan;
const binding = { ...identity, draftDigest: "0x" + digest(originalPlan.draft) };
const plan = { planId: identity.planId, planDigest: digest(originalPlan) };
const publishingBody = (generation: number) => ({
  ...binding, schema: "pirate.web2-publishing-activation/1",
  managedProfileGeneration: generation,
}) as Web2PublishingActivation;
const first = publishingBody(1);
const fields = {
  configurationRevision: 2, activationTransactionHash: "0x" + "1".repeat(64),
  learningRecords: "0x" + "2".repeat(40),
};
const practice = {
  ...binding, schema: "pirate.web2-private-practice-activation/1", ...fields,
} as Web2PrivatePracticeActivation;

function start(app: number, worker = app) {
  const time = (tick: number) => `2026-01-01T00:00:00.00000000${tick}Z`;
  return [
    { key: "app", id: "a".repeat(64), startedAt: time(app) },
    { key: "worker", id: "b".repeat(64), startedAt: time(worker) },
  ];
}

function pub(containers = start(1), verified = first, paired = true) {
  return { verified, applied: line({
    schema: "pirate.web2-publishing-activation-applied/1", ...plan,
    activationDigest: digest(verified), containers,
    ...(paired ? { privatePracticeActivationDigest: digest(practice) } : {}),
  }) };
}

function pair() {
  return {
    originalPlan, running: start(2), publishing: pub(),
    practice: { verified: practice, applied: line({
      schema: "pirate.web2-private-practice-activation-applied/1", ...plan,
      activationDigest: digest(practice), containers: start(2), ...fields,
      restartElapsedMs: 31, publishingActivationDigest: digest(first),
    }) },
  };
}

function change(applied: string, patch: object) {
  return line({ ...JSON.parse(applied), ...patch });
}

test("installed publishing alone requires explicit selection and no companion", () => {
  const input = { ...pair(), practice: "unselected" as const };
  assert.throws(() => compare(input));
  for (const generation of [1, 2, 3]) {
    const publishing = pub(start(1), publishingBody(generation), false);
    compare({ ...input, publishing });
    assert.throws(() => compare({ ...input, publishing, running: [] }));
    assert.throws(() => compare({ ...input, publishing, practice: undefined! }));
  }
});

test("sequential approval and completion after the first rename survive cold restart", () => {
  for (const publishing of [pub(start(1), first, false), pub()]) {
    const input = { ...pair(), publishing };
    assert.throws(() => compare({ ...input, practice: { verified: practice, applied: "" } }));
    compare(input);
    compare({ ...input, running: start(3) });
    input.practice.applied = change(input.practice.applied, { publishingActivationDigest: digest(publishingBody(2)) });
    assert.throws(() => compare(input));
  }
});

test("two publishing renewals retain the independently witnessed first practice bytes", () => {
  const retainedSha256 = sha(pair().practice.applied); // Snapshot before either renewal.
  const input = pair();
  for (const generation of [2, 3]) {
    const publishing = pub(start(generation + 1), publishingBody(generation));
    const renewed = { ...input, publishing, running: start(generation + 1) };
    assert.throws(() => compare(renewed));
    const kept = { ...input.practice, retainedSha256 };
    compare({ ...renewed, practice: kept });
    compare({ ...renewed, practice: kept, running: start(5) });
    const applied = change(kept.applied, { restartElapsedMs: 32 });
    assert.throws(() => compare({ ...renewed, practice: { ...kept, applied } }));
    const missing = pub(renewed.running, publishing.verified, false);
    assert.throws(() => compare({ ...renewed, practice: kept, publishing: missing }));
  }
});

test("equal lifetimes require both current bindings, including after a later start", () => {
  const input = { ...pair(), publishing: pub(start(2)), running: start(3) };
  compare(input);
  const same = start(2).map(row => ({ ...row, startedAt: row.startedAt.replace("Z", "+00:00") }));
  assert.throws(() => compare({ ...input, publishing: pub(same, first, false) }));
  assert.throws(() => compare({ ...input, publishing: pub(start(2), first, false) }));
  input.practice.applied = change(input.practice.applied, { publishingActivationDigest: "c".repeat(64) });
  assert.throws(() => compare(input));
});

test("retired or mixed IDs, absent inspection and unordered starts cannot settle", () => {
  const input = pair();
  const retired = start(3).map(row => ({ ...row, id: sha(row.id) }));
  const invalid = start(3);
  invalid[0].startedAt = "invalid";
  for (const running of [undefined!, [], retired, invalid, start(1), start(3, 1), start(3).reverse()]) {
    assert.throws(() => compare({ ...input, running }));
  }
  for (const rows of [retired, start(3), start(3, 1), start(2).reverse()]) {
    assert.throws(() => compare({ ...input, publishing: pub(rows) }));
  }
  const current = pub(start(2));
  const future = change(input.practice.applied, { containers: start(3) });
  assert.throws(() => compare({ ...input, publishing: current, practice: { verified: practice, applied: future } }));
  // Both rows precede inspection but neither precedes the other.
  assert.throws(() => compare({ ...input, running: start(4), publishing: pub(start(3, 1)) }));
});

test("each canonical row binds the original plan, full body and projected practice fields", () => {
  const input = pair();
  assert.throws(() => compare({ ...input, publishing: { ...input.publishing, verified: undefined! } }));
  assert.throws(() => compare({ ...input, practice: { ...input.practice, verified: undefined! } }));
  assert.throws(() => compare({ ...input, publishing: { ...input.publishing, verified: publishingBody(3) } }));
  const other = { ...first, installationId: "other" };
  assert.throws(() => compare({ ...input, publishing: pub(start(1), other, false), practice: "unselected" }));
  for (const receipt of [input.publishing, input.practice]) {
    const { applied } = receipt;
    for (const bad of [applied.trim(), " " + applied, change(applied, { extra: true }),
      change(applied, { planDigest: "0".repeat(64) }), change(applied, { activationDigest: "f".repeat(64) })]) {
      receipt.applied = bad;
      assert.throws(() => compare(input));
    }
    receipt.applied = applied;
  }
  const malformed = change(input.publishing.applied, { privatePracticeActivationDigest: "bad" });
  assert.throws(() => compare({ ...input, publishing: { verified: first, applied: malformed } }));
  const { applied } = input.practice;
  for (const patch of [{ configurationRevision: 3 }, { activationTransactionHash: "0x" + "4".repeat(64) },
    { learningRecords: "0x" + "5".repeat(40) }, { danceVerdicts: fields.learningRecords },
    { restartElapsedMs: -1 }, { restartElapsedMs: 0.5 }]) {
    assert.throws(() => compare({ ...input, practice: { verified: practice, applied: change(applied, patch) } }));
  }
  const dance = { danceVerdicts: `0x${"6".repeat(40)}` as const, danceOwnerContextExpiresAtSeconds: 123 };
  const verified = { ...practice, ...dance };
  const withDance = change(applied, { ...dance, activationDigest: digest(verified) });
  compare({ ...input, publishing: pub(start(1), first, false), practice: { verified, applied: withDance } });
  const wrong = change(withDance, { danceOwnerContextExpiresAtSeconds: 124 });
  assert.throws(() => compare({ ...input, publishing: pub(start(1), first, false), practice: { verified, applied: wrong } }));
});
