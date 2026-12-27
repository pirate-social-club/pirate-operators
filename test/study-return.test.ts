import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { placeCommunityReturn } from "../deploy/linux/community-return-files.ts";
import { holdReturnedSpeech } from "../deploy/linux/community-return-speech.ts";
import { settleOperator } from "../deploy/linux/community-return-settle.ts";
import { digest } from "../packages/protocol/index.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type { StudyLesson, StudyLessonSubmission } from "../packages/study/lesson.ts";
import { studyPrivateV5Profile, studyV5RewardResultKey, type StudyPrivateV5Profile } from "../packages/study/private-v5.ts";
import { readPublicStudyResults } from "../services/learning-public-readback.ts";
import { type SpeechChannel, speechMemberDigest } from "../services/study-speech-admission.ts";
import { json, path, privateStudyV5Fixture, recording } from "./study-private-v5-runtime-fixture.ts";
import { openBudget, returnedPractice, restoreStudyRows } from "./fixtures/study-return.ts";

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "study-return-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
}

test("two returns from the same copy must not spend an unresolved day again", (t) => {
  const root = scratch(t);
  const policy = {
    communityId: digest("community"), keyGeneration: "shared", dailyUnits: 5,
    websiteStudyReservedUnits: 3, telegramTrialUnits: 1, perAccountDailyUnits: 2,
  };
  const member = (digit: string) => speechMemberDigest(policy.communityId, "0x" + digit.repeat(40));
  const first = member("1"), second = member("2");
  const midnight = Date.UTC(2026, 11, 28);
  let now = midnight - 120_000;
  const original = join(root, "original.sqlite"), copy = join(root, "copy.sqlite");
  const open = (file: string) => openBudget(file, policy, () => now);
  let site = open(original);
  t.after(() => site.close());
  const calls: string[] = [];
  const request = (requestId: string, channel: SpeechChannel, memberDigest?: string) => ({
    communityId: policy.communityId, keyGeneration: policy.keyGeneration, units: 1,
    requestId, channel, memberDigest, payloadDigest: digest(requestId),
  });
  function send(id: string, channel: SpeechChannel, account?: string, lost = false) {
    site.admission.reserve(request(id, channel, account));
    if (!site.admission.dispatch(id).dispatch) return;
    // Only the simulated provider sees all sites. No return can query this log.
    calls.push(id);
    site.admission.resolve(id, lost ? "unknown" : "succeeded", digest({ id, lost }));
  }
  const web = "website-study";
  send("pending", web, first, true);
  const pending = site.admission.get("pending");
  assert.equal(pending?.state, "unknown");
  site.close();
  copyFileSync(original, copy);
  const snapshot = readFileSync(copy);
  assert.deepEqual(readFileSync(original), snapshot);

  site = open(original);
  site.admission.reserve(request("unsent", web, first));
  site.admission.resolve("unsent", "refused", digest("never sent"));
  assert.equal(site.admission.dispatch("unsent").dispatch, false);
  send("lost", web, first, true);
  assert.equal(site.admission.get("lost")?.state, "unknown");
  send("lost", web, first);
  assert.throws(() => send("member", web, first), /speech_member_daily_limit_reached/);
  send("guest", "telegram-trial");
  assert.throws(() => send("trial", "telegram-trial"), /speech_trial_budget_exhausted/);
  send("linked", "telegram-linked", second);
  assert.throws(() => send("other", "processing"), /speech_website_capacity_reserved/);
  send("last", web, second);
  assert.throws(() => send("over", web, first), /speech_budget_exhausted/);
  assert.deepEqual(calls, ["pending", "lost", "guest", "linked", "last"]);

  const totals: number[] = [calls.length];
  for (const round of [1, 2]) {
    site.close();
    const file = join(root, `return-${round}.sqlite`);
    copyFileSync(copy, file);
    assert.deepEqual(readFileSync(file), snapshot);
    settleOperator(file, 7);
    now = midnight - (3 - round) * 1000;
    site = open(file);
    assert.deepEqual(site.admission.get("pending"), pending);
    assert.equal(site.admission.dispatch("pending").dispatch, false);
    for (const [channel, account] of [
      [web, first], ["telegram-trial", undefined], ["telegram-linked", second], [web, second],
    ] as const) {
      try {
        send(`${round}-${channel}-${account === first ? 1 : 2}`, channel, account);
      } catch (error) {
        assert.match(String(error), /speech_budget_exhausted|speech_member_daily_limit_reached|speech_trial_budget_exhausted|speech_website_capacity_reserved/);
      }
    }
    totals.push(calls.length);
  }
  assert.deepEqual(readFileSync(copy), snapshot);
  now = midnight;
  send("fresh", web, first);
  send("pending", web, first);
  assert.deepEqual(site.admission.get("pending"), pending);
  assert.deepEqual(calls.slice(totals[2]), ["fresh"]);
  t.diagnostic(JSON.stringify({ totals, calls }));
  assert.deepEqual(totals, [5, 5, 5], "no additional dispatch until the next UTC day");
});

test("return distinguishes a changed speech baseline from a raise without losing private Study history",
  { timeout: 180_000 }, async (t) => {
    const root = scratch(t);
    const f = await privateStudyV5Fixture(19738, { dailyUnits: 11 });
    t.after(() => f.dispose());
    const profile = studyPrivateV5Profile(JSON.parse(f.env.STUDY_PRIVATE_V5_PROFILE!));
    const file = join(root, "budget.sqlite"), restored = join(root, "returned.sqlite");
    let site = openBudget(file, f.policy, f.clock);
    t.after(() => site.close());
    function bind(profile: StudyPrivateV5Profile, speech: string) {
      for (const env of [f.env, f.operatorEnv]) {
        env.STUDY_PRIVATE_V5_PROFILE = JSON.stringify(profile);
        env.SPEECH_ADMISSION_CONFIG = speech;
        env.SPEECH_BUDGET = site.binding;
      }
    }
    bind(profile, JSON.stringify(f.policy));
    let auth = await f.login();
    async function answer(lesson: StudyLesson) {
      const { presentationNumber, takeNumber } = lesson.current!;
      const route = path(lesson.lessonId) + "/attempts";
      const { attempt } = await json<{ attempt: StudyAttempt }>(
        await f.post(route, { presentationNumber, takeNumber }, auth),
      );
      f.heard(attempt.line.text);
      const graded = await json<StudyLessonSubmission>(
        await f.call(route + "/" + attempt.attemptId + "/audio", recording(auth)),
      );
      assert.equal(graded.attempt.state, "assessed");
      return graded.lesson;
    }
    let { lesson } = await f.start(auth);
    for (let line = 0; line < 10; line++) lesson = await answer(lesson);
    assert.equal(lesson.status, "completed");
    const active = await answer((await f.start(auth)).lesson);
    assert.equal(active.progress.firstPassCorrect, 1);
    assert.equal(f.calls(), 11);
    assert.equal(site.admission.hasCapacity("website-study"), false);
    const resultKey = studyV5RewardResultKey(auth["x-study-account"], lesson.song.postId, lesson.lessonId);
    const signed = () => f.db.prepare("SELECT value FROM karaoke_state WHERE key=?").bind(resultKey).first<string>("value");
    const result = await signed();
    assert(result);
    assert.equal(JSON.parse(result).result.body.profileHash, digest(profile));
    const history = async () => json(await f.post(path(lesson.lessonId) + "/history", {}, auth));
    const before = await history();
    const results = (selection: StudyPrivateV5Profile) => readPublicStudyResults({
      db: f.db, communityId: profile.communityId, profileHash: digest(selection),
    });
    const page = await results(profile);
    assert.deepEqual(page.items.map((row) => row.lessonId), [lesson.lessonId]);

    site.close();
    copyFileSync(file, restored);
    settleOperator(restored, 7);
    await restoreStudyRows(f.db);
    auth = await f.login();
    const { original, changed, raised } = await returnedPractice(root, profile, f.policy);
    async function reopen() {
      bind(original.profile, original.speech);
      const resumed = await json<StudyLesson>(await f.get(path(active.lessonId), auth));
      assert.deepEqual(resumed.progress, active.progress);
      assert.equal(resumed.lessonId, active.lessonId);
      assert.deepEqual(await history(), before);
      assert.deepEqual(await results(original.profile), page);
      assert.equal(await signed(), result);
      return resumed;
    }
    site = openBudget(restored, f.policy, f.clock);
    await reopen();
    assert.equal(site.admission.hasCapacity("website-study"), false);
    site.close();

    // Refuse the incompatible baseline on the copied ledger. Inspect its effect
    // on isolated read handlers only, without ever starting a replacement site.
    assert.throws(() => openBudget(restored, JSON.parse(changed.speech), f.clock), /speech_admission_policy_changed/);
    site = openBudget(restored, f.policy, f.clock);
    bind(changed.profile, changed.speech);
    const refused = await f.get(path(active.lessonId), auth);
    assert.equal(refused.status, 409, await refused.clone().text());
    assert.deepEqual(await refused.json(), { error: "study_private_v5_entry_changed" });
    assert.deepEqual((await results(changed.profile)).items, []);
    assert.deepEqual(await history(), before);
    assert.equal(await signed(), result);
    assert.equal(f.calls(), 11);
    site.close();

    site = openBudget(restored, f.policy, f.clock, raised.speechDailyUnits);
    const resumed = await reopen();
    const progress = await answer(resumed);
    assert.equal(progress.progress.firstPassCorrect, 2);
    assert.equal(f.calls(), 12);
    assert.equal(site.admission.hasCapacity("website-study"), false);
    assert.equal((await f.lessonRow(active.lessonId)).state.privateV5.profileHash, digest(profile));
    assert.deepEqual(await results(original.profile), page);
    assert.equal(await signed(), result);
    t.diagnostic(JSON.stringify({
      speechPolicyHash: [profile.speechPolicyHash, changed.profile.speechPolicyHash],
      profileHash: [digest(profile), digest(changed.profile)], calls: f.calls(),
    }));
  });

test("a placed speech ledger withholds even unexpired work through the return day", async (t) => {
  const root = scratch(t), opened = join(root, "opened");
  const ledger = "data/operator/budget.sqlite";
  for (const folder of ["state/data/operator", "state/wizard", "keys", "setup/public"])
    await mkdir(join(opened, folder), { recursive: true, mode: 0o700 });
  await writeFile(join(opened, "setup/public/identities.json"), "{}");
  await writeFile(join(opened, "state/wizard/web2-wizard-original.json"), JSON.stringify({
    schema: "pirate.web2-wizard-original/1", revision: 1,
    enrollment: { operations: [{ kind: "registration", state: "consumed" }] },
  }));
  const policy = {
    communityId: digest("community"), keyGeneration: "shared", dailyUnits: 5,
    websiteStudyReservedUnits: 3, telegramTrialUnits: 1, perAccountDailyUnits: 2,
  };
  const midnight = Date.UTC(2026, 11, 28);
  let now = midnight - 30_000;
  const request = (requestId: string, channel: SpeechChannel = "website-study") => ({
    communityId: policy.communityId, keyGeneration: policy.keyGeneration, units: 1,
    requestId, channel, memberDigest: digest("member"), payloadDigest: digest(requestId),
  });
  const copy = join(opened, "state", ledger);
  const original = openBudget(copy, policy, () => now);
  try {
    original.admission.reserve(request("lost"));
    assert(original.admission.dispatch("lost").dispatch);
    original.admission.resolve("lost", "unknown", digest("response missing"));
    original.admission.reserve(request("waiting"));
    original.admission.reserve(request("in-flight", "telegram-trial"));
    assert(original.admission.dispatch("in-flight").dispatch);
    assert(original.admission.hasCapacity("website-study"));
  } finally { original.close(); }
  const snapshot = readFileSync(copy);
  const other = join(root, "other.sqlite");
  settleOperator(other, 7);
  const before = readFileSync(other);
  assert.throws(() => holdReturnedSpeech([other], now), /community_return_speech_missing/);
  assert.deepEqual(readFileSync(other), before);
  for (const round of ["first", "second"]) {
    now = midnight - 1;
    const state = join(root, round, "state"), keys = join(root, round, "keys"), setup = join(root, round, "setup");
    for (const folder of ["maintenance", "data", "plans", "wizard", "service", "inputs"])
      await mkdir(join(state, folder), { recursive: true, mode: 0o700 });
    for (const folder of [keys, join(setup, "public")])
      await mkdir(folder, { recursive: true, mode: 0o700 });
    await placeCommunityReturn({ opened, state, keys, setup, copySha256: "a".repeat(64) });
    const file = join(state, ledger);
    assert.deepEqual(readFileSync(file), snapshot);
    settleOperator(file, 7);
    holdReturnedSpeech([other, file], now);
    holdReturnedSpeech([file], now);
    const site = openBudget(file, policy, () => now, 6);
    try {
      const { admission } = site;
      const lost = admission.get("lost");
      assert.equal(lost?.state, "unknown");
      assert.equal(admission.dispatch("waiting").dispatch, false);
      assert.throws(() => admission.dispatch("in-flight"), /speech_dispatch_already_claimed/);
      admission.resolve("waiting", "refused", digest("unsent"));
      for (const channel of ["website-study", "website-karaoke", "telegram-trial", "telegram-linked", "processing"] as const) {
        assert.equal(admission.hasCapacity(channel), false);
        assert.throws(() => admission.reserve(request(channel, channel)), /speech_budget_exhausted/);
      }
      assert.deepEqual(admission.get("lost"), lost);
    } finally { site.close(); }
    const reopened = openBudget(file, policy, () => now);
    try {
      const { admission } = reopened;
      assert.equal(admission.hasCapacity("website-study"), false);
      if (round === "first") continue;
      now = midnight;
      assert.equal(admission.dispatch("lost").dispatch, false);
      assert.equal(admission.get("lost")?.state, "unknown");
      assert.throws(() => admission.dispatch("in-flight"), /speech_dispatch_already_claimed/);
      assert.equal(admission.get("in-flight")?.state, "dispatched");
      assert(admission.hasCapacity("website-study"));
      admission.reserve(request("fresh"));
      assert(admission.dispatch("fresh").dispatch);
    } finally { reopened.close(); }
  }
  assert.deepEqual(readFileSync(copy), snapshot);
});
