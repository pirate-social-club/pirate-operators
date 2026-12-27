import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { actorKey, TELEGRAM_HISTORY_MS, TELEGRAM_OPEN_MS } from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { telegramRuntime } from "../services/telegram-runtime.ts";
import { TelegramBot, type UpdateReceipt } from "../services/telegram-bot.ts";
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

async function restore(t: TestContext, source: Fixture, passes: number, moveChats = true, scope = guest) {
  const dir = await mkdtemp(join(tmpdir(), "telegram-return-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "copy.sqlite");
  source.database.prepare("VACUUM INTO ?").run(file);
  for (let i = 0; i < passes; i++) settleTelegram(file, source.now() + i);

  // The fixture bootstraps generation one. Load later copies into a fresh
  // journal after bootstrap so configure never rolls a registration back.
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  f.database.prepare("ATTACH DATABASE ? AS restored").run(file);
  f.database.exec("INSERT OR REPLACE INTO telegram_journal SELECT * FROM restored.telegram_journal; DETACH DATABASE restored");
  f.advance(source.now() - f.now());
  f.grants.configure({ ...scope, enabled: true });
  if (moveChats) keepTelegramChats(f.store, scope, f.now());
  const bot = new TelegramBot({ ...f.botOptions, scope });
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
  await receive(f.message("/start", (scope.generation - 1) * 10));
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

function songButton(f: Fixture, id: number) {
  const home = f.sent.findLast(({ message }) => message.kind === "text" && message.home)!;
  assert.ok(home.message.kind === "text");
  return {
    update_id: id,
    callback_query: {
      id: "song-" + id,
      from: { id: Number(actor.userId) },
      data: home.message.buttons![0][0].data,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  };
}

test("replaying a song selection after a restored final grade recovers just the ending", async (t) => {
  const { source, lesson } = await guestLesson(t);
  for (let i = 1; i < lesson.progress.total; i++) await source.answer();
  const job = await record(source);
  assert.equal(job.state, "assessed");
  assert.ok(job.grade?.correct);
  const { f, receive } = await restore(t, source, 1);
  const selection = songButton(f, 11);
  const key = `update:${guest.communityId}:${guest.botId}:${selection.update_id}`;
  const receipt = () => f.store.get<UpdateReceipt>(key)!;
  const from = f.sent.length;
  const debits = f.store.entries("trial-quota-debit:");
  assert.equal(debits.length, lesson.progress.total);

  // Interrupt the reply transaction after the restored grade has committed.
  const enqueue = f.outbox.enqueue;
  f.outbox.enqueue = () => { throw new Error("fixture_interrupted_before_reply"); };
  await receive(selection);
  f.outbox.enqueue = enqueue;
  const completed = f.trial.record(guest, lesson.id);
  assert.equal(completed.state.status, "completed");
  assert.equal(completed.state.lastAttemptId, job.id);
  assert.equal(f.store.get<TelegramStudyWork>("speech-job:" + job.id)?.state, "applied");
  assert.equal(receipt().state, "processing");
  assert.equal(receipt().returnedAttemptId, undefined);
  assert.equal(receipt().retryAt, f.now() + 30_000);
  assert.equal(f.sent.length, from);

  f.advance(30_001);
  await receive(selection);
  await receive(selection);
  assert.equal(receipt().state, "complete");
  assert.deepEqual(f.sent.slice(from).map(({ message }) =>
    message.kind === "text" ? message.text : message.kind),
    ["This lesson has ended. Use /songs to start another."]);
  assert.equal(f.study.session(guest).view.id, lesson.id);
  assert.equal(f.store.entries("trial:").length, 1);

  await receive(songButton(f, 12));
  const fresh = f.study.session(guest).view;
  assert.notEqual(fresh.id, lesson.id);
  assert.equal(fresh.songKey, lesson.songKey);
  assert.equal(fresh.progress.resolved, 0);
  assert.equal(f.sent.length, from + 2);
  const prompt = f.sent.at(-1)!.message;
  assert.ok(prompt.kind === "voice" && prompt.promptKey === fresh.prompt!.key);
  assert.deepEqual(f.trial.record(guest, lesson.id), completed);
  assert.deepEqual(f.store.entries<{ presentations: number }>("trial-practice:").map(r => r.value.presentations),
    Array(lesson.progress.total).fill(1));
  assert.equal(f.speechCalls() + f.linkedCalls() + f.reservations.size, 0);
  assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
  assert.deepEqual(f.store.entries("trial-quota-debit:"), debits);
});

async function secondReturn(t: TestContext, waiting: boolean, delayed = false) {
  const { source, lesson } = await guestLesson(t);
  const receipts: unknown[][] = [];
  const resolve = source.speech.admission.resolve;
  if (waiting) source.speech.admission.resolve = async (...args) => {
    receipts.push(args);
    await resolve(...args);
    throw new Error("fixture_lost_success_reply");
  };
  const job = await record(source);
  assert.equal(job.state, waiting ? "settling" : "assessed");
  assert.equal(job.resolution?.state, "succeeded");
  assert.ok(job.grade?.correct);
  assert.equal(source.speechCalls(), 1);
  if (delayed) {
    await source.speech.work(job.id);
    const paused = await source.speech.work(job.id);
    assert.equal(paused.nextAt, source.now() + 5_000);
  }
  const first = await restore(t, source, 1);
  assert.equal(first.f.speechCalls(), 0);
  first.f.advance(1000);
  const next = { ...guest, generation: guest.generation + 1 };
  const { f, receive } = await restore(t, first.f, 1, true, next);
  f.speech.admission.resolve = async (...args) => {
    receipts.push(args);
    await resolve(...args);
  };
  return { source, lesson, job, first, next, f, receive, receipts };
}

for (const path of ["lost again", "early song", "budget exhausted", "stop", "timeout", "unknown"])
  test(`a returned guest receipt resumes on the durable alarm (${path})`, async (t) => {
    const early = path !== "lost again" && path !== "budget exhausted";
    const { source, lesson, job, next, f, receive, receipts } = await secondReturn(t, true, early);
    const key = "speech-job:" + job.id;
    const saved = () => f.store.get<TelegramStudyWork>(key)!;
    const resolve = f.speech.admission.resolve;
    if (!early) f.speech.admission.resolve = async (...args) => {
      await resolve(...args);
      if (path === "budget exhausted" || receipts.length === 2)
        throw new Error("fixture_lost_success_reply");
    };
    const from = f.sent.length;
    const update = early ? songButton(f, 21) : f.message("/resume", 21);
    await receive(update);
    assert.equal(f.study.session(next).view.progress.resolved, 0);
    assert.equal(receipts.length, early ? 3 : 2);
    const alarms: number[] = [];
    const runtime = telegramRuntime(new TelegramBot({ ...f.botOptions, scope: next }),
      async at => { alarms.push(at); }, f.now);
    await runtime.wake();
    assert.deepEqual(alarms, [saved().nextAt]);
    if (early) {
      assert.ok(saved().nextAt > f.now());
      f.advance(saved().nextAt - f.now() - 1);
      await runtime.tick();
      assert.equal(receipts.length, 3);
      if (path === "stop") await receive(f.message("/stop", 22));
      if (path === "unknown") {
        const changed = saved();
        changed.resolution!.state = "unknown";
        f.store.set(key, changed);
      }
      if (path === "timeout") f.advance(TELEGRAM_OPEN_MS);
      else f.advance(1);
    }
    await runtime.tick();
    if (path === "budget exhausted") {
      for (const pause of [5_000, 20_000, 60_000]) {
        assert.equal(saved().nextAt, f.now() + pause);
        f.advance(pause);
        await runtime.tick();
      }
    }
    await runtime.tick();
    await receive(update);
    alarms.length = 0;
    await runtime.wake();
    assert.deepEqual(alarms, []);
    const held = ["stop", "timeout", "unknown"].includes(path);
    assert.equal(receipts.length, held ? 3 : early ? 4 : path === "lost again" ? 3 : 6);
    for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
    assert.equal(f.speechCalls() + f.linkedCalls() + f.reservations.size, 0);
    assert.equal(source.speechCalls(), 1);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    assert.deepEqual(f.store.entries("trial-quota-debit:").map(r => r.key), ["trial-quota-debit:" + job.id]);
    const view = f.study.session(next).view;
    assert.equal(view.id, lesson.id);
    assert.equal(view.progress.resolved, held ? 0 : 1);
    assert.equal(saved().state, held ? "settling" : "applied");
    assert.deepEqual(f.store.entries<{ presentations: number }>("trial-practice:").map(r => r.value.presentations),
      held ? [] : [1]);
    const replies = f.sent.slice(from).map(({ message }) =>
      message.kind === "voice" ? message.promptKey : message.kind === "text" ? message.text : message.kind);
    const checking = "Checking your answer. Your progress is saved.";
    assert.ok(replies.filter(r => r === checking).length <= 1);
    const final = replies.filter(r => r !== checking);
    if (path === "stop") assert.ok(final.length === 1 && final[0]?.startsWith("Your lesson has ended."));
    else assert.deepEqual(final, held ? [] : [view.prompt!.key]);
    if (!held) assert.notEqual(view.prompt!.key, lesson.prompt!.key);
  });

for (const [delay, stop] of [[499, false], [500, false], [501, false], [500, true]] as const)
  test(`a returned guest receipt finishes across the open limit (${delay} ms, stop ${stop})`, async (t) => {
    const { source, lesson, job, next, f, receive, receipts } = await secondReturn(t, true);
    const limit = lesson.startedAt + TELEGRAM_OPEN_MS;
    const resolve = f.speech.admission.resolve;
    f.speech.admission.resolve = async (...args) => {
      await resolve(...args);
      if (receipts.length === 2) throw new Error("fixture_lost_success_reply");
      if (stop) await receive(f.message("/stop", 22));
      f.advance(delay);
    };
    f.advance(limit - f.now() - 1_500);
    const from = f.sent.length;
    const update = f.message("/resume", 21);
    await receive(update);
    const checking = "Checking your answer. Your progress is saved.";
    const replies = () => f.sent.slice(from).map(({ message }) =>
      message.kind === "voice" ? message.promptKey : message.kind === "text" ? message.text : message.kind);
    assert.deepEqual(replies(), [checking]);
    assert.equal(receipts.length, 2);

    const alarms: number[] = [];
    const runtime = telegramRuntime(new TelegramBot({ ...f.botOptions, scope: next }),
      async at => { alarms.push(at); }, f.now);
    f.advance(1_000);
    await runtime.tick();
    assert.equal(f.now(), limit - 500 + delay);
    alarms.length = 0;
    await runtime.tick();
    await receive(update);
    await runtime.wake();
    assert.deepEqual(alarms, []);
    assert.equal(receipts.length, 3);
    for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
    assert.equal(f.speechCalls() + f.linkedCalls() + f.reservations.size, 0);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    assert.deepEqual(f.store.entries("trial-quota-debit:"), [{
      key: "trial-quota-debit:" + job.id,
      value: { actor: next, lessonId: lesson.id, day: job.reservedDay },
    }]);

    const view = f.study.session(next).view;
    const saved = f.store.get<TelegramStudyWork>("speech-job:" + job.id)!;
    assert.equal(view.id, lesson.id);
    assert.deepEqual(saved.resolution, job.resolution);
    if (delay < 500) {
      assert.equal(view.status, "active");
      assert.equal(view.progress.resolved, 1);
      assert.equal(saved.state, "applied");
      assert.notEqual(view.prompt!.key, lesson.prompt!.key);
      assert.deepEqual(replies(), [checking, view.prompt!.key]);
      return;
    }
    assert.deepEqual(replies(), [checking, stop
      ? "Your lesson has ended. Your last answer will not be graded. Use /songs to start another."
      : "This lesson has ended. Use /songs to start another."]);
    assert.equal(view.status, "abandoned");
    assert.equal(view.completedAt, stop ? limit - 500 : limit);
    assert.equal(view.progress.resolved, 0);
    assert.equal(view.score, null);
    assert.equal(view.prompt, null);
    assert.equal(saved.state, "cancelled");
    assert.equal(saved.grade, null);
    assert.deepEqual(f.store.entries("trial-practice:"), []);
    const history = f.trial.history(next, lesson.id);
    assert.deepEqual(history.lesson, view);
    assert.equal(history.publication, "never");
    assert.ok(history.lines.every(line => line.firstPassOutcome === null));
    assert.equal(f.trial.record(next, lesson.id).state.currentAttemptId, null);
    f.advance(TELEGRAM_HISTORY_MS + 1);
    assert.equal(telegramTrialRetention(f.trial, next.communityId).erased, 1);
    assert.throws(() => f.trial.history(next, lesson.id), /history_expired/);
    assert.equal(f.store.get("return-assessed:" + job.id), undefined);
  });

for (const cleaned of [false, true])
  test(`first song selection starts fresh after returned guest timeout (cleanup ${cleaned})`, async (t) => {
    const { source, lesson, job, next, f, receive, receipts } = await secondReturn(t, true);
    const cleanup = () => telegramTrialRetention(f.trial, next.communityId);
    f.advance(lesson.startedAt + TELEGRAM_OPEN_MS - f.now());
    if (cleaned) cleanup();
    await receive(f.message("/songs", 21));
    const from = f.sent.length;
    const selection = songButton(f, 22);
    await receive(selection);
    await receive(selection);
    const view = f.study.session(next).view;
    assert.notEqual(view.id, lesson.id);
    assert.equal(view.status, "active");
    assert.equal(view.songKey, lesson.songKey);
    assert.equal(view.progress.resolved, 0);
    assert.equal(f.sent.length, from + 1);
    const prompt = f.sent.at(-1)!.message;
    assert.ok(prompt.kind === "voice" && prompt.promptKey === view.prompt!.key);
    f.advance(TELEGRAM_HISTORY_MS);
    assert.equal(cleanup().erased, 0);
    const history = f.trial.history(next, lesson.id);
    assert.equal(history.lesson.status, "abandoned");
    assert.equal(history.lesson.progress.resolved, 0);
    assert.equal(history.publication, "never");
    f.advance(1);
    assert.equal(cleanup().erased, 1);
    assert.throws(() => f.trial.record(next, lesson.id), /history_expired/);
    assert.equal(f.store.get("speech-job:" + job.id), undefined);
    const evidence = f.store.get<TelegramStudyWork>("job-tombstone:" + job.id)!;
    assert.equal(evidence.state, "settling");
    assert.deepEqual(evidence.resolution, job.resolution);
    assert.equal(evidence.grade, undefined);
    assert.equal(receipts.length, 1);
    assert.equal(f.speechCalls() + f.linkedCalls() + f.reservations.size, 0);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    assert.deepEqual(f.store.entries("trial-quota-debit:"), [{
      key: "trial-quota-debit:" + job.id,
      value: { actor: next, lessonId: lesson.id, day: job.reservedDay },
    }]);
  });

for (const path of ["lost receipt", "song button", "both"])
  test(`a saved guest answer survives a second copy after reconnect (${path})`, async (t) => {
    const waiting = path !== "song button";
    const { source, lesson, job, next, f, receive, receipts } = await secondReturn(t, waiting);
    const from = f.sent.length;
    await receive(path === "lost receipt" ? f.message("/resume", 21) : songButton(f, 21));
    const view = f.study.session(next).view;
    assert.equal(view.id, lesson.id);
    assert.equal(view.progress.resolved, 1);
    assert.notEqual(view.prompt?.key, lesson.prompt!.key);
    const prompt = f.sent.at(-1)!.message;
    assert.ok(prompt.kind === "voice" && prompt.promptKey === view.prompt!.key);
    assert.equal(f.sent.length, from + 1);
    assert.equal(f.speechCalls(), 0);
    assert.equal(f.reservations.size, 0);
    assert.equal(receipts.length, waiting ? 2 : 0);
    if (waiting) assert.deepEqual(receipts[1], receipts[0]);
    const applied = f.store.get<TelegramStudyWork>("speech-job:" + job.id)!;
    assert.equal(applied.state, "applied");
    assert.equal(applied.finishedAt, job.finishedAt);
    assert.deepEqual(applied.resolution, job.resolution);
    assert.deepEqual(f.store.entries("trial-quota-debit:").map(r => r.key), ["trial-quota-debit:" + job.id]);
    assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
    await receive(f.voiceUpdate(22));
    assert.equal(f.study.session(next).view.progress.resolved, 2);
    assert.equal(f.speechCalls(), 1);
    assert.equal(f.store.entries<number>("trial-quota:")[0].value, 2);
  });

for (const end of ["stop", "timeout", "unknown", "delivery", "changed prompt"])
  test(`a guest closes before using a restored grade (${end})`, async (t) => {
    const { source, lesson } = await guestLesson(t);
    const job = await record(source);
    const key = "speech-job:" + job.id;
    assert.equal(job.state, "assessed");
    if (end === "unknown") job.resolution!.state = "unknown";
    if (end === "changed prompt") job.promptKey += "_other";
    source.store.set(key, job);
    const first = await restore(t, source, 1);
    const cleanup = (f: Fixture) => telegramTrialRetention(f.trial, guest.communityId);
    if (end === "timeout") {
      first.f.advance(TELEGRAM_OPEN_MS);
      cleanup(first.f);
    } else await first.receive(first.f.message("/stop", 11));
    assert.equal(first.f.trial.get(guest, lesson.id).status, "abandoned");

    const next = { ...guest, generation: guest.generation + 1 };
    const { f } = await restore(t, first.f, 1, true, next);
    if (end === "delivery") {
      const [index] = f.store.entries<string>("lesson-delivery:");
      const delivery = f.store.get<TelegramOutbound>(index.value)!;
      f.store.set(index.value, { ...delivery, state: "sending" });
    }
    const quota = source.store.entries("trial-quota:");
    const held = end !== "stop" && end !== "timeout";
    f.advance(TELEGRAM_HISTORY_MS);
    assert.equal(cleanup(f).erased, 0);
    assert.equal(f.trial.history(next, lesson.id).lesson.progress.resolved, 0);
    assert.deepEqual(f.store.get<TelegramStudyWork>(key)?.grade, job.grade);
    assert.equal(f.store.entries("trial-quota-debit:").length, 1);
    f.advance(1);
    for (const pass of [1, 2]) {
      const result = cleanup(f);
      assert.equal(result.recoveryHeld, held ? 1 : 0);
      assert.equal(result.erased, !held && pass === 1 ? 1 : 0);
      assert.equal(f.speechCalls(), 0);
      assert.deepEqual(f.store.entries("trial-quota:"), quota);
      if (held) assert.ok(f.store.get(key));
      else {
        assert.equal(f.store.get(key), undefined);
        assert.equal(f.store.entries("session:").length, 0);
        assert.deepEqual(f.store.get<TelegramStudyWork>("job-tombstone:" + job.id)?.resolution, job.resolution);
        assert.throws(() => f.trial.record(next, lesson.id), /history_expired/);
      }
      f.advance(TELEGRAM_HISTORY_MS);
    }
  });

for (const end of ["stop", "timeout", "unknown", "delivery", "changed prompt"])
  test(`a guest closes after a second return with a lost receipt (${end})`, async (t) => {
    const { source, lesson, job, first, next, f, receive, receipts } = await secondReturn(t, true);
    const key = "speech-job:" + job.id;
    const saved = f.store.get<TelegramStudyWork>(key)!;
    assert.equal(saved.state, "settling");
    assert.equal(f.trial.record(next, lesson.id).state.currentAttemptId, job.id);
    if (end === "unknown") saved.resolution!.state = "unknown";
    if (end === "changed prompt") saved.promptKey += "_other";
    f.store.set(key, saved);
    const cleanup = () => telegramTrialRetention(f.trial, next.communityId);
    const from = f.sent.length;
    if (end === "timeout") {
      f.advance(lesson.startedAt + TELEGRAM_OPEN_MS - f.now());
      cleanup();
      assert.equal(f.sent.length, from);
    } else {
      await receive(f.message("/stop", 21));
      assert.equal(f.sent.length, from + 1);
      const reply = f.sent.at(-1)!.message;
      assert.ok(reply.kind === "text" && reply.text.startsWith("Your lesson has ended."));
    }
    if (end === "delivery") {
      const [index] = f.store.entries<string>("lesson-delivery:");
      const delivery = f.store.get<TelegramOutbound>(index.value)!;
      f.store.set(index.value, { ...delivery, state: "unknown", unrecoverable: false });
    }
    f.advance(TELEGRAM_HISTORY_MS);
    assert.equal(cleanup().erased, 0);
    const history = f.trial.history(next, lesson.id);
    assert.equal(history.lesson.status, "abandoned");
    assert.equal(history.lesson.progress.resolved, 0);
    assert.equal(history.lesson.score, null);
    assert.equal(history.publication, "never");
    assert.deepEqual(f.store.get<TelegramStudyWork>(key)?.grade, job.grade);
    assert.deepEqual(f.store.entries("trial-practice:"), []);
    assert.ok(f.store.entries<TelegramOutbound>("outbox:").every(r => !r.value.effectId.startsWith("outcome:")));
    const held = end !== "stop" && end !== "timeout";
    f.advance(1);
    for (const pass of [1, 2]) {
      const result = cleanup();
      assert.equal(result.recoveryHeld, held ? 1 : 0);
      assert.equal(result.erased, !held && pass === 1 ? 1 : 0);
      assert.equal(first.f.speechCalls() + f.speechCalls() + f.linkedCalls(), 0);
      assert.equal(first.f.reservations.size + f.reservations.size, 0);
      assert.equal(source.reservations.size, 1);
      assert.deepEqual(receipts, [[`telegram:${job.id}:${job.retry}`, "succeeded", job.resolution!.evidenceDigest]]);
      assert.deepEqual(f.store.entries("job-ready:"), []);
      assert.deepEqual(f.store.entries("trial-quota:"), source.store.entries("trial-quota:"));
      assert.deepEqual(f.store.entries("trial-quota-debit:"), [{
        key: "trial-quota-debit:" + job.id,
        value: { actor: next, lessonId: lesson.id, day: job.reservedDay },
      }]);
      if (held) {
        assert.equal(f.store.get<TelegramStudyWork>(key)?.state, "settling");
        assert.ok(f.store.entries("session:").length);
      } else {
        assert.throws(() => f.trial.record(next, lesson.id), /history_expired/);
        for (const prefix of ["speech-job:", "session:", "lesson-job:", "lesson-pending:", "return-assessed:"])
          assert.deepEqual(f.store.entries(prefix), []);
        assert.deepEqual(f.store.get("job-tombstone:" + job.id), {
          id: job.id, lessonId: lesson.id, state: "settling", retry: job.retry,
          voiceFingerprint: job.voiceFingerprint, audioDigest: job.audioDigest,
          reservation: job.reservation, resolution: job.resolution, finishedAt: job.finishedAt,
        });
      }
      f.advance(TELEGRAM_HISTORY_MS);
    }
  });
