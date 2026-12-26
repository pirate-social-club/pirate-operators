import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { actorKey, TELEGRAM_HISTORY_MS, TELEGRAM_OPEN_MS } from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { telegramTrialRetention } from "../services/telegram-retention.ts";
import type { TelegramOutbound } from "../services/telegram-outbox.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const guest = { ...actor, generation: actor.generation + 1 };
type Fixture = Awaited<ReturnType<typeof botFixture>>;

async function record(source: Fixture) {
  await source.webhook(source.voiceUpdate());
  for (const row of source.store.entries<string>("update-ready:"))
    await source.bot.processUpdate(row.value);
  const [ready] = source.store.entries<string>("job-ready:");
  await source.speech.work(ready.value);
  const key = "speech-job:" + ready.value;
  return source.store.get<TelegramStudyWork>(key)!;
}

async function restore(t: TestContext, source: Fixture, passes: number, moveChats = true) {
  const dir = await mkdtemp(join(tmpdir(), "telegram-return-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "copy.sqlite");
  source.database.prepare("VACUUM INTO ?").run(file);
  for (let i = 0; i < passes; i++) settleTelegram(file, source.now() + i);

  const f = await botFixture({ path: file, guestsOnly: true });
  t.after(f.dispose);
  f.grants.configure({ ...guest, enabled: true });
  if (moveChats) keepTelegramChats(f.store, guest, f.now());
  const bot = new TelegramBot({ ...f.botOptions, scope: guest });
  async function receive(update: unknown) {
    const response = await bot.webhook(new Request("https://community.example/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": bot.webhookSecret,
      },
      body: JSON.stringify(update),
    }));
    assert.equal(response.status, 200);
    await bot.tick();
  }
  await receive(f.message("/start", 10));
  return { f, receive };
}

for (const passes of [1, 2])
  test(`a guest can answer the same prompt after a refused recording and ${passes} return settlement(s)`, async (t) => {
    const source = await botFixture({ guestsOnly: true });
    t.after(source.dispose);
    const other = { ...actor, userId: "70002", chatId: "70002" };
    source.grants.start(other);
    const unrelated = await source.study.start(other, "song-one", "other");
    const otherKey = `trial:${actorKey(other)}:${unrelated.id}`;
    const lesson = await source.study.start(actor, "song-one", "first");
    await source.command("/resume");
    await source.answer();
    const before = source.study.session(actor).view;
    assert.equal(before.progress.resolved, 1);
    const [applied] = source.store.entries<TelegramStudyWork>("speech-job:");
    assert.equal(applied.value.state, "applied");
    assert.ok(applied.value.grade?.correct);

    // Copy after the download refusal commits but before study.work applies it.
    source.files.read = async () => {
      throw Object.assign(new Error("unreadable"), { status: 400 });
    };
    const refused = await record(source);
    const key = "speech-job:" + refused.id;
    assert.equal(refused.state, "refused");
    assert.equal(refused.failure, "telegram_recording_unreadable");
    assert.equal(source.trial.record(actor, lesson.id).state.currentAttemptId, refused.id);
    const { f, receive } = await restore(t, source, passes, false);
    const start = f.sent.length;
    await receive(f.message("/resume", 11));
    assert.deepEqual(f.study.session(guest).view, before);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    assert.deepEqual(f.store.entries("trial-quota-debit:"), source.store.entries("trial-quota-debit:"));
    assert.equal(f.speechCalls(), 0);
    assert.equal(f.sent.length, start + 1);
    const prompt = f.sent.at(-1)!.message;
    assert.ok(prompt.kind === "voice" && prompt.promptKey === before.prompt!.key);

    const answer = f.voiceUpdate(12);
    await receive(answer);
    await receive(answer);
    const after = f.study.session(guest).view;
    const replies = f.sent.slice(start + 1).map(({ message }) =>
      message.kind === "text" ? message.text : message.kind,
    );
    assert.equal(after.progress.resolved, 2, JSON.stringify(replies));
    assert.equal(after.id, lesson.id);
    assert.notEqual(after.prompt?.key, before.prompt!.key);
    assert.deepEqual(replies, ["Correct", "voice"]);
    assert.equal(f.speechCalls(), 1);
    assert.equal(f.store.entries<number>("trial-quota:")[0].value, 2);
    assert.equal(f.store.entries("speech-job:").length, 3);
    assert.deepEqual(f.store.get(key), refused);
    assert.deepEqual(f.store.get(applied.key), applied.value);
    assert.deepEqual(f.store.get(otherKey), source.store.get(otherKey));
  });

async function guestLesson(t: TestContext) {
  const source = await botFixture({ guestsOnly: true });
  t.after(source.dispose);
  const lesson = await source.study.start(actor, "song-one", "first");
  await source.command("/resume");
  return { source, lesson };
}

for (const passes of [1, 2])
  test(`resume applies a saved guest grade once after ${passes} return settlement(s)`, async (t) => {
    const { source, lesson } = await guestLesson(t);
    const job = await record(source);
    assert.equal(job.state, "assessed");
    assert.equal(job.resolution?.state, "succeeded");
    assert.ok(job.grade?.correct);
    assert.equal(source.speechCalls(), 1);
    assert.equal(source.trial.record(actor, lesson.id).state.currentAttemptId, job.id);
    const { f, receive } = await restore(t, source, passes);
    assert.deepEqual(f.store.entries("job-ready:"), []);
    assert.equal(f.study.session(guest).view.progress.resolved, 0);
    const start = f.sent.length;
    await receive(f.message("/resume", 11));
    const view = f.study.session(guest).view;
    assert.equal(view.progress.resolved, 1);
    assert.equal(view.id, lesson.id);
    assert.notEqual(view.prompt?.key, lesson.prompt!.key);
    await receive(f.message("/resume", 12));
    assert.deepEqual(f.study.session(guest).view, view);
    assert.equal(f.sent.length, start + 2);
    for (const { message, effectId } of f.sent) {
      assert.ok(!effectId?.startsWith("outcome:"));
      if (message.kind === "voice") assert.equal(message.promptKey, view.prompt!.key);
    }
    assert.equal(f.sent.at(-1)!.message.kind, "voice");
    const applied = f.store.get<TelegramStudyWork>("speech-job:" + job.id)!;
    assert.equal(applied.state, "applied");
    assert.equal(applied.voice, null);
    assert.deepEqual(applied.grade, job.grade);
    assert.deepEqual(applied.resolution, job.resolution);
    assert.equal(applied.finishedAt, job.finishedAt);
    assert.equal(f.trial.record(guest, lesson.id).state.lastAttemptId, job.id);
    assert.deepEqual(f.store.entries<{ presentations: number }>("trial-practice:").map(r => r.value.presentations), [1]);
    assert.equal(f.speechCalls(), 0);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    assert.deepEqual(f.store.entries("trial-quota-debit:"), [{
      key: "trial-quota-debit:" + job.id,
      value: { actor: guest, lessonId: lesson.id, day: job.reservedDay },
    }]);

    const answer = f.voiceUpdate(13);
    await receive(answer);
    await receive(answer);
    assert.equal(f.study.session(guest).view.progress.resolved, 2);
    assert.equal(f.speechCalls(), 1);
    assert.equal(f.store.entries<number>("trial-quota:")[0].value, 2);
    assert.equal(f.store.entries("trial-quota-debit:").length, 2);
    assert.equal(f.store.entries("speech-job:").length, 2);
    assert.deepEqual(f.sent.slice(start + 2).map(({ message }) =>
      message.kind === "text" ? message.text : message.kind), ["Correct", "voice"]);
    assert.equal(f.linkedCalls(), 0);
  });

for (const change of ["unknown", "malformed", "attempt", "prompt", "song", "scope", "withdrawn", "debit", "line",
  "authority", "late", "expired", "linked"]) {
  test(`resume cannot award a saved grade with changed evidence or permission (${change})`, async (t) => {
    const { source, lesson } = await guestLesson(t);
    const job = await record(source);
    assert.equal(job.state, "assessed");
    const key = "speech-job:" + job.id;
    if (change === "unknown") job.resolution!.state = "unknown";
    if (change === "attempt") job.id += "_other";
    if (change === "debit") source.store.delete("trial-quota-debit:" + job.id);
    if (change === "line") job.line.lineId += "_other";
    if (change === "prompt") job.promptKey += "_other";
    if (change === "song") job.songKey = "other";
    if (change === "scope") job.actor.botId = "90002";
    if (change === "late") job.finishedAt = lesson.startedAt + TELEGRAM_OPEN_MS;
    if (change === "linked") job.mode = "linked";
    source.store.set(key, change === "malformed" ? { ...job, grade: { correct: true } } : job);
    const { f, receive } = await restore(t, source, 2);
    if (change === "withdrawn") f.catalog.withdrawn = async () => true;
    if (change === "expired") f.advance(TELEGRAM_OPEN_MS);
    if (change === "authority")
      f.store.set(`grant:${guest.communityId}:${guest.botId}:${guest.userId}`, { revokedAt: null });
    await receive(f.message("/resume", 11));
    assert.equal(f.trial.get(guest, lesson.id).progress.resolved, 0);
    assert.deepEqual(f.store.entries("trial-practice:"), []);
    assert.notEqual(f.store.get<TelegramStudyWork>(key)?.state, "applied");
    assert.equal(f.speechCalls() + f.linkedCalls(), 0);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
  });
}

for (const hold of ["none", "unknown", "unsettled", "delivery"])
  test(`closed guest history after a restored refusal respects expiry and recovery holds (${hold})`, async (t) => {
    const { source, lesson } = await guestLesson(t);
    source.files.read = async () => {
      throw Object.assign(new Error("unreadable"), { status: 400 });
    };
    const refused = await record(source);
    const key = "speech-job:" + refused.id;
    assert.equal(refused.state, "refused");
    assert.equal(refused.failure, "telegram_recording_unreadable");
    assert.equal(source.store.entries("trial-quota-debit:").length, 0);
    if (hold === "unsettled")
      source.store.delete(`lesson-pending:${actorKey(actor)}:${lesson.id}`);
    if (hold === "unknown")
      source.store.set(key, { ...refused, resolution: { state: "unknown", evidenceDigest: refused.voiceFingerprint } });
    const { f, receive } = await restore(t, source, 2);
    await receive(f.message("/resume", 11));
    await receive(f.voiceUpdate(12));
    const held = hold === "unknown" || hold === "unsettled";
    assert.equal(f.study.session(guest).view.progress.resolved, held ? 0 : 1);
    assert.equal(f.speechCalls(), held ? 0 : 1);
    assert.equal(f.store.entries("trial-quota-debit:").length, held ? 0 : 1);
    const quota = f.store.entries("trial-quota:");
    const original = f.store.get<TelegramStudyWork>(key)!;
    assert.equal(original.state, "refused");
    assert.equal(original.failure, refused.failure);
    f.advance(1000);
    await receive(f.message("/stop", 13));
    assert.equal(f.trial.get(guest, lesson.id).status, "abandoned");
    const prefix = `${actorKey(guest)}:${lesson.id}`;
    if (hold === "delivery") {
      const [index] = f.store.entries<string>("lesson-delivery:" + prefix + ":");
      const delivery = f.store.get<TelegramOutbound>(index.value)!;
      f.store.set(index.value, { ...delivery, state: "unknown", unrecoverable: false });
    }
    const cleanup = () => telegramTrialRetention(f.trial, guest.communityId);
    f.advance(TELEGRAM_HISTORY_MS);
    assert.equal(cleanup().erased, 0);
    assert.deepEqual(f.store.get(key), original);
    assert.equal(f.trial.history(guest, lesson.id).lesson.status, "abandoned");
    f.advance(1);
    for (const pass of [1, 2]) {
      const result = cleanup();
      assert.equal(result.recoveryHeld, hold === "none" ? 0 : 1);
      assert.equal(result.erased, hold === "none" && pass === 1 ? 1 : 0);
      assert.deepEqual(f.store.entries("trial-quota:"), quota);
      if (hold === "none") {
        assert.equal(f.store.get("session:" + prefix), undefined);
        assert.equal(f.store.get(key), undefined);
        assert.deepEqual(f.store.entries("lesson-job:" + prefix + ":"), []);
        const evidence = f.store.get<TelegramStudyWork>("job-tombstone:" + refused.id)!;
        assert.equal(evidence.state, "refused");
        assert.equal(evidence.failure, refused.failure);
        assert.deepEqual(evidence.reservation, refused.reservation);
        assert.throws(() => f.trial.record(guest, lesson.id), /history_expired/);
      } else {
        assert.deepEqual(f.store.get(key), original);
        assert.ok(f.store.get("session:" + prefix));
      }
      f.advance(60 * 86_400_000);
    }
  });
