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
    "action:", "button-message:", "button-current:", "speech-job:"])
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
