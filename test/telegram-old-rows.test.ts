// What the bot keeps, through the alarm of the installed Durable Object. The
// rows come from real webhook updates, lessons and deliveries.
//
// Ways this can fail:
// - finished rows stay for ever, or only the first page of them goes;
// - the cleanup stops after one run, or while no bot is connected;
// - a message, a reply, a pin or a lesson that is still open is lost;
// - a button that should still work stops working;
// - a recording that waited too long goes and the member is told nothing, or
//   is told more than once, or cannot answer the line again;
// - a recording that can still be graded when the bot is back is dropped;
// - a member whose old rows are gone gets no answer any more.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { TELEGRAM_HISTORY_MS } from "../packages/telegram/contracts.ts";
import { TelegramSignupFreeStateImplementation } from "../services/community-application.ts";
import { telegramCleanup } from "../services/telegram-cleanup.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const DAY = 86_400_000;

async function fixture(t: TestContext) {
  const f = await botFixture();
  t.after(f.dispose);
  t.mock.timers.enable({ apis: ["Date"], now: f.now() });
  let next: number | null = null;
  const alarms = {
    getAlarm: async () => next,
    setAlarm: async (at: number) => void (next = at),
    transaction: async (work: (own: unknown) => Promise<unknown>) => work(alarms),
  } as unknown as TelegramAlarmStorage;
  const storage = Object.assign(alarms, f.storage);
  // The owner has disconnected the bot. Old rows go all the same.
  const object = new TelegramSignupFreeStateImplementation(
    { storage } as unknown as DurableObjectState,
    {
      COMMUNITY_TELEGRAM_SERVICE: {
        fetch: async () => Response.json({ error: "telegram_not_connected" }, { status: 404 }),
      },
    } as never,
    // The chain agrees with the clock. test/telegram-clock.test.ts has the other cases.
    { deployment: {}, freshConfiguration: async () => ({}) } as never,
  );
  return {
    f,
    storage,
    /** The member's recording arrives, and the bot goes away before it is graded. */
    async record(update: unknown = f.voiceUpdate()) {
      assert.equal((await f.webhook(update)).status, 200);
      for (const row of f.store.entries<string>("update-ready:")) await f.bot.processUpdate(row.value);
    },
    count: (prefix: string) => f.store.entries(prefix, 10_000).length,
    /** The alarm rings `days` later. Answers when the next one is set for. */
    async alarm(days = 0) {
      f.advance(days * DAY);
      t.mock.timers.setTime(f.now());
      next = null;
      await object.alarm();
      return next === null ? null : (next as number) - f.now();
    },
  };
}

test("finished rows go after a week, and the finished lesson after thirty days", async (t) => {
  const { f, count, alarm } = await fixture(t);
  await f.choose();
  for (let i = 0; i < 4; i++) await f.answer();
  await f.command("/history");
  const lesson = f.study.session(actor).view.id;
  const outbox = count("outbox:"), buttons = count("action:");
  assert.ok(outbox > 5 && buttons > 0);

  assert.equal(await alarm(), DAY, "it comes back in a day");
  assert.equal(count("update:"), 7);
  assert.equal(count("outbox:"), outbox);

  assert.equal(await alarm(8), DAY);
  assert.equal(count("update:"), 0);
  assert.ok(count("outbox:") < outbox);
  assert.equal(count("action:"), buttons, "buttons work for thirty days");
  assert.equal(f.trial.history(actor, lesson).lesson.status, "completed");
  // The list sent eight days ago still starts a lesson, and the bot answers.
  const home = f.sent.find(({ message }) => message.kind === "text" && message.home)!;
  assert.ok(home.message.kind === "text");
  assert.equal(f.views.action(actor, home.message.buttons![1]![0]!.data!, home.messageId).kind, "song");

  await alarm(TELEGRAM_HISTORY_MS / DAY);
  assert.throws(() => f.trial.history(actor, lesson), /telegram_history_expired/);
  for (const prefix of ["update:", "outbox:", "outbox-effect:", "delivered:", "lesson-delivery:", "prompt-delivery:",
    "action:", "button-message:", "button-current:", "speech-job:", "trial-practice:"])
    assert.equal(count(prefix), 0, prefix);

  const before = f.sent.length;
  await f.choose();
  await f.answer();
  assert.ok(f.sent.length > before + 2, "the member is answered as before");
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
});

test("nothing that is still open goes, however old it is", async (t) => {
  const { f, count, alarm } = await fixture(t);
  await f.choose();
  // A list whose pin has not been sent, a reply that waits, and a message nobody has worked on.
  f.outbox.enqueue(actor, "list", { kind: "text", text: "List", home: true });
  f.outbox.enqueue(actor, "list:pin", { kind: "pin", targetEffect: "list" });
  await f.outbox.drain(actor, 1);
  f.outbox.enqueue(actor, "waiting", { kind: "text", text: "Waiting" });
  await f.webhook(f.message("/settings"));

  await alarm(20);
  assert.equal(count("update-ready:"), 1);
  assert.equal(count("update:"), 1, "only the one nobody has worked on");
  const before = f.sent.length;
  await f.bot.tick();
  assert.deepEqual(
    f.sent.slice(before).map(({ message }) => message.kind === "text" ? message.text : message.kind),
    ["pin", "unpin", "Waiting", "Notifications"],
  );
  assert.equal(count("update-ready:") + count("outbox-ready:"), 0);

  // The line sent twenty days ago can still be answered.
  await alarm(1);
  await f.answer();
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
});

test("one alarm takes all of it, not a first page", async (t) => {
  const { f, count, alarm } = await fixture(t);
  await f.command("/settings");
  const [row] = f.store.entries<object>("update:");
  for (let i = 0; i < 1_201; i++) f.store.set(`update:old:${i}`, row!.value);
  await alarm(8);
  assert.equal(count("update:"), 0);
});

test("a bot that nobody ever connected gets no alarm", async (t) => {
  const { f, alarm } = await fixture(t);
  f.database.exec("DELETE FROM telegram_journal");
  assert.equal(await alarm(), null);
});

for (const away of [2, 75])
  test(`an answer that waited too long is asked for again, once, after ${away} days away`, async (t) => {
    const { f, count, alarm, record } = await fixture(t);
    await f.choose();
    await record();
    const before = f.sent.length;
    for (let day = 0; day <= away; day++) await alarm(day && 1.01);
    assert.equal(f.sent.length, before, "nothing can be said while it is away");

    for (let i = 0; i < 3; i++) await f.bot.tick();
    await alarm(1.01);
    await f.bot.tick();
    const said = f.sent.slice(before).map(({ message }) => message);
    assert.equal(said.length, 1, JSON.stringify(said));
    assert.ok(said[0]!.kind === "text" && /record the line again/.test(said[0]!.text));
    assert.equal(f.speechCalls(), 0);
    assert.equal(count("job-ready:") + count("outbox-ready:"), 0);

    if (away > 30) await f.choose();
    await f.answer();
    assert.equal(f.study.session(actor).view.progress.resolved, 1, "the next answer is graded");
  });

test("answers that can still be graded when the bot is back are graded, however many wait", async (t) => {
  const { f, storage, record } = await fixture(t);
  const other = (update: unknown) => JSON.parse(JSON.stringify(update).replaceAll(actor.userId, "70002"));
  await f.choose();
  await record();
  await f.webhook(other(f.message("/start")));
  await f.bot.tick(1);
  const home = f.sent.findLast(({ message }) => message.kind === "text" && message.home)!;
  assert.ok(home.message.kind === "text");
  const press = f.message("");
  await f.webhook(other({
    update_id: press.update_id,
    callback_query: {
      id: "other-song", from: press.message.from, data: home.message.buttons![1]![0]!.data,
      message: { message_id: home.messageId, from: { id: Number(actor.botId), is_bot: true }, chat: press.message.chat },
    },
  }));
  for (const row of f.store.entries<string>("update-ready:")) await f.bot.processUpdate(row.value);
  await f.outbox.drain({ ...actor, userId: "70002", chatId: "70002" });
  await record(other(f.voiceUpdate()));
  const graded = f.speechCalls();

  f.advance(1.1 * DAY);
  t.mock.timers.setTime(f.now());
  // One tick takes fewer recordings than there are.
  await telegramCleanup(storage as never, async () => {}, () => f.bot.tick(1));
  await f.bot.tick();
  const waiting = f.store.entries<{ state: string; failure: string | null }>("speech-job:").map(({ value }) => value);
  assert.deepEqual(waiting.map(({ state, failure }) => [state, failure]), [["applied", null], ["applied", null]]);
  assert.ok(f.speechCalls() >= graded && f.speechCalls() === 2);
});

test("guest trial-practice rows expire from reads at 30 days and are cleaned up in small steps", async (t) => {
  const { f, count, alarm } = await fixture(t);
  await f.choose();
  const firstLesson = f.study.session(actor).view;
  const firstLineText = firstLesson.prompt!.line.text;
  // Answer only the first line, then end the lesson so line 0 has presentations=1 while lines 1..3 have 0.
  await f.answer();
  assert.equal(count("trial-practice:"), 1);
  f.trial.end(actor, firstLesson.id);

  // Within 30 days: practice row is read, so the next lesson prefers an unpractised line.
  f.advance(TELEGRAM_HISTORY_MS);
  t.mock.timers.setTime(f.now());
  const within = await f.trial.start(actor, "song-one", "within-30d");
  assert.notEqual(within.prompt!.line.text, firstLineText);
  f.trial.end(actor, within.id);

  // Past 30 days without practice (before cleanup runs): row is ignored on start and count resets on practice.
  f.advance(1);
  t.mock.timers.setTime(f.now());
  await f.choose();
  const afterExpiry = f.study.session(actor).view;
  assert.equal(afterExpiry.prompt!.line.text, firstLineText);
  await f.answer();
  const [refreshed] = f.store.entries<{ presentations: number; lastPractisedAt: number }>("trial-practice:");
  assert.equal(refreshed!.value.presentations, 1, "expired practice count must not carry over");
  assert.equal(refreshed!.value.lastPractisedAt, f.now());
  f.trial.end(actor, afterExpiry.id);

  // Seed a backlog of 55 expired practice rows and 5 recent ones to verify bounded small-step cleanup.
  const expiredAt = f.now() - TELEGRAM_HISTORY_MS - 1_000;
  const freshAt = f.now() - DAY;
  for (let i = 0; i < 55; i++) {
    f.store.set(`trial-practice:old:${String(i).padStart(4, "0")}`, {
      text: `Expired line ${i}`,
      language: "en",
      presentations: 3,
      lastPractisedAt: expiredAt,
    });
  }
  for (let i = 0; i < 5; i++) {
    f.store.set(`trial-practice:fresh:${String(i).padStart(4, "0")}`, {
      text: `Fresh line ${i}`,
      language: "en",
      presentations: 1,
      lastPractisedAt: freshAt,
    });
  }
  const initialTotal = count("trial-practice:");
  assert.equal(initialTotal, 61); // 1 refreshed + 55 seeded expired + 5 seeded fresh

  // First alarm: removes at most 20 expired rows and schedules the next step soon (not a whole day).
  const firstDelay = await alarm(0);
  const afterFirst = count("trial-practice:");
  assert.ok(initialTotal - afterFirst > 0 && initialTotal - afterFirst <= 20, `removed ${initialTotal - afterFirst}`);
  assert.ok(firstDelay !== null && firstDelay <= 2 * 60_000, `expected short step delay, got ${firstDelay}`);

  // Subsequent alarms finish the remaining expired rows in small steps, then return to daily cadence.
  let steps = 1;
  let delay: number | null = firstDelay;
  while (delay !== null && delay < DAY / 2 && steps < 10) {
    steps++;
    delay = await alarm(1 / (24 * 60)); // advance 1 minute
  }
  assert.ok(steps >= 3, `expected multiple small steps, got ${steps}`);
  assert.equal(count("trial-practice:"), 6, "only the 6 fresh practice rows remain");
  assert.equal(f.store.get("retention-practice-cursor"), undefined, "cursor cleared once sweep finishes");
  assert.ok(delay !== null && delay > DAY / 2, `expected daily cadence after sweep, got ${delay}`);
});

test("cleanup scans many fresh trial-practice rows in one run with one chain check and still caps deletions", async (t) => {
  const { f, storage, count } = await fixture(t);
  const freshAt = f.now() - DAY;
  for (let i = 0; i < 250; i++) {
    f.store.set(`trial-practice:fresh:${String(i).padStart(4, "0")}`, {
      text: `Fresh line ${i}`,
      language: "en",
      presentations: 1,
      lastPractisedAt: freshAt,
    });
  }
  f.store.set("update:old-finished", {
    state: "complete",
    createdAt: f.now() - 8 * DAY,
  });

  let chainChecks = 0;
  const runCleanup = async () => {
    // Firing a Durable Object alarm clears the scheduled slot before running.
    await (storage as unknown as { setAlarm(at: number | null): Promise<void> }).setAlarm(null);
    chainChecks = 0;
    await telegramCleanup(storage as never, async () => {
      chainChecks++;
    });
  };
  await runCleanup();
  assert.equal(chainChecks, 1, "chain is asked once for the whole run");
  assert.equal(count("trial-practice:"), 250, "all fresh practice rows stay");
  assert.equal(f.store.get("retention-practice-cursor"), undefined, "fresh scan finishes without leaving a cursor");
  assert.equal(count("update:"), 0, "deleteFinished is not starved by fresh trial-practice pages");
  assert.equal((await storage.getAlarm())! - f.now(), DAY, "daily cadence when nothing hits the step limit");

  // Mix 250 fresh rows with 25 expired rows after them: one chain check per alarm, at most 20 deleted per alarm.
  const expiredAt = f.now() - TELEGRAM_HISTORY_MS - 1_000;
  for (let i = 0; i < 25; i++) {
    f.store.set(`trial-practice:z-old:${String(i).padStart(4, "0")}`, {
      text: `Expired line ${i}`,
      language: "en",
      presentations: 2,
      lastPractisedAt: expiredAt,
    });
  }
  f.advance(DAY);
  t.mock.timers.setTime(f.now());
  await runCleanup();
  assert.equal(chainChecks, 1);
  assert.equal(count("trial-practice:"), 255, "first step scans past fresh pages and removes 20 expired rows");
  assert.equal((await storage.getAlarm())! - f.now(), 60_000, "schedules next step in one minute");

  f.advance(60_000);
  t.mock.timers.setTime(f.now());
  await runCleanup();
  assert.equal(chainChecks, 1);
  assert.equal(count("trial-practice:"), 250, "second step removes the remaining 5 expired rows");
  assert.equal(f.store.get("retention-practice-cursor"), undefined);
  assert.equal((await storage.getAlarm())! - f.now(), DAY);
});
