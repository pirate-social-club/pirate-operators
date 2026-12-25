// A guest changes the song or stops in the middle of a lesson, through the
// bot's own webhook, queue, lessons, speech jobs and outbox, with the limits and
// the wording of an installed site. Telegram, the speech provider and the
// community's speech ledger are simulated.
//
// Ways this can fail:
// - the new song is refused, or the old lesson stays open beside it;
// - the guest is not told that the old lesson has ended;
// - an answer not yet sent is sent anyway, or costs a unit;
// - an answer already sent is graded into the new song, or answered later;
// - a pick that lost to a later one still ends the open lesson;
// - a song picked before /stop starts after it;
// - after /stop the bot is silent, or asks for a line that is gone.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const SWITCHED =
  "Your other lesson has ended. If you pick that song again, it starts over.";
const SWITCHED_WAITING =
  "Your other lesson has ended. Your last answer there will not be graded. If you pick that song again, it starts over.";

async function guest(t: TestContext) {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  const one = await f.catalog.song(actor, "song-one", null),
    two = {
      ...one,
      key: "song-two",
      title: "Second Song",
      song: { ...one.song, postId: "0x" + "c".repeat(64) },
    },
    lines = await f.catalog.lines(one.song);
  let failing = false;
  f.catalog.list = async () => ({ songs: [one, two], drawAt: null });
  f.catalog.song = async (_who, key) => {
    if (failing) throw new Error("catalog_away");
    return key === "song-two" ? two : one;
  };
  f.catalog.lines = async ({ postId }) =>
    lines.map((line) => ({ ...line, postId }));
  await f.command("/start");
  let callback = 5_000;
  /** Queues a press on a song, as Telegram delivers it. */
  const press = async (title: string) => {
    const { message, messageId } = f.sent.findLast(
        (item) => item.message.kind === "text" && item.message.home,
      )!,
      id = callback++;
    assert.ok(message.kind === "text");
    const response = await f.webhook({
      update_id: id,
      callback_query: {
        id: `callback-${id}`,
        from: { id: Number(actor.userId) },
        data: message
          .buttons!.flat()
          .find((button) => button.text === title)!.data,
        message: {
          message_id: messageId,
          from: { id: Number(actor.botId), is_bot: true },
          chat: { id: Number(actor.userId), type: "private" },
        },
      },
    });
    assert.equal(response.status, 200);
  };
  const say = async (text: string) => {
    await f.webhook(f.message(text, callback++));
    await f.bot.tick();
  };
  return {
    f,
    press,
    say,
    async pick(title: string) {
      await press(title);
      await f.bot.tick();
    },
    async answer() {
      await f.webhook(f.voiceUpdate(callback++));
      await f.bot.tick();
    },
    voice: async () => void (await f.webhook(f.voiceUpdate(callback++))),
    /** What the guest reads after `from`. */
    read: (from: number) =>
      f.sent.slice(from).flatMap(({ message }) =>
        message.kind === "text"
          ? [message.text]
          : message.kind === "voice"
            ? [message.caption ?? ""]
            : [],
      ),
    lesson: () => f.study.session(actor).view,
    jobs: () =>
      f.store
        .entries<TelegramStudyWork>("speech-job:")
        .map(({ value }) => value.state)
        .sort(),
    job: () => f.store.entries<TelegramStudyWork>("speech-job:")[0]!.value,
    units: () =>
      f.store
        .entries<number>("trial-quota:")
        .reduce((sum, row) => sum + row.value, 0),
    failing: (value: boolean) => void (failing = value),
  };
}

test("another song starts at once, and the first one starts over", async (t) => {
  const { f, pick, answer, read, lesson } = await guest(t);
  await pick("Midnight Waves");
  await answer();
  const first = lesson();
  assert.equal(first.progress.resolved, 1);

  let from = f.sent.length;
  await pick("Second Song");
  const second = lesson();
  assert.deepEqual(
    [second.songKey, second.status, second.progress.resolved],
    ["song-two", "active", 0],
  );
  assert.deepEqual(read(from), [
    SWITCHED,
    `Say it back with a voice message:\n${second.prompt!.line.text}`,
  ]);
  assert.equal(f.trial.get(actor, first.id).status, "abandoned");
  await answer();
  assert.equal(lesson().progress.resolved, 1);

  // The song of the open lesson goes on, and nothing has ended.
  from = f.sent.length;
  await pick("Second Song");
  assert.equal(lesson().id, second.id);
  assert.equal(lesson().progress.resolved, 1);
  assert.equal(read(from).length, 1);

  from = f.sent.length;
  await pick("Midnight Waves");
  assert.notEqual(lesson().id, first.id);
  assert.equal(lesson().progress.resolved, 0);
  assert.equal(read(from)[0], SWITCHED);
  assert.equal(f.trial.get(actor, second.id).status, "abandoned");
});

test("an answer that was not sent yet is dropped with its lesson and costs nothing", async (t) => {
  const { f, pick, press, voice, read, lesson, job, units } = await guest(t);
  await pick("Midnight Waves");
  const from = f.sent.length;
  await voice();
  await press("Second Song");
  await f.bot.tick();
  await f.bot.tick();
  assert.deepEqual(read(from), [
    SWITCHED_WAITING,
    `Say it back with a voice message:\n${lesson().prompt!.line.text}`,
  ]);
  assert.deepEqual([job().state, job().voice], ["cancelled", null]);
  assert.deepEqual([f.speechCalls(), units()], [0, 0]);
  assert.equal(lesson().progress.resolved, 0);
});

test("an answer already sent is not graded into the new song", async (t) => {
  const { f, pick, answer, read, lesson, job } = await guest(t);
  await pick("Midnight Waves");
  f.fail("unknown");
  f.recoverReady(false);
  await answer();
  assert.equal(job().state, "uncertain");
  const from = f.sent.length;
  await pick("Second Song");
  f.fail(null);
  f.recoverReady(true);
  await f.bot.tick();
  assert.deepEqual([job().state, job().grade], ["cancelled", null]);
  assert.deepEqual(read(from), [
    SWITCHED_WAITING,
    `Say it back with a voice message:\n${lesson().prompt!.line.text}`,
  ]);
  assert.equal(lesson().progress.resolved, 0);
  assert.equal(f.speechCalls(), 1);
  await answer();
  assert.equal(lesson().progress.resolved, 1);
});

test("a pick that lost to a later choice ends nothing", async (t) => {
  const { f, pick, lesson } = await guest(t);
  await pick("Midnight Waves");
  const { id } = lesson();
  await assert.rejects(
    f.study.start(actor, "song-two", "late", 1),
    /telegram_control_stale/,
  );
  assert.equal(f.trial.get(actor, id).status, "active");
  assert.equal(lesson().id, id);
});

test("/stop ends the lesson, and the bot says how to go on", async (t) => {
  const { f, pick, say, voice, answer, read, lesson, jobs, units } =
    await guest(t);
  await pick("Midnight Waves");
  await answer();
  const { id } = lesson();
  await voice();
  let from = f.sent.length;
  await say("/stop");
  assert.deepEqual(read(from), [
    "Your lesson has ended. Your last answer will not be graded. Use /songs to start another.",
  ]);
  assert.equal(f.trial.get(actor, id).status, "abandoned");
  assert.deepEqual([jobs(), units()], [["applied", "cancelled"], 1]);

  from = f.sent.length;
  await answer();
  await say("/resume");
  await say("/stop");
  assert.deepEqual(read(from), [
    "Use /songs to continue.",
    "This lesson has ended. Use /songs to start another.",
    "You have no open lesson. Use /songs to start one.",
  ]);
  assert.deepEqual([f.speechCalls(), units()], [1, 1]);

  from = f.sent.length;
  await pick("Midnight Waves");
  assert.notEqual(lesson().id, id);
  assert.deepEqual(read(from), [
    `Say it back with a voice message:\n${lesson().prompt!.line.text}`,
  ]);
});

test("a song picked before /stop does not start after it", async (t) => {
  const { f, pick, say, read, failing } = await guest(t);
  failing(true);
  await pick("Second Song");
  await say("/stop");
  failing(false);
  const from = f.sent.length;
  f.advance(30_000);
  await f.bot.tick();
  assert.deepEqual(read(from), []);
  assert.equal(f.store.entries("trial:").length, 0);
});

test("a guest who has not practised reads that the day's free practice is taken", async (t) => {
  const { f, pick, answer, read, units } = await guest(t);
  await pick("Midnight Waves");
  f.admission(false);
  const from = f.sent.length;
  await answer();
  assert.deepEqual(read(from), [
    "Today’s free practice is taken. Try again tomorrow.",
  ]);
  assert.deepEqual([f.speechCalls(), units()], [0, 0]);
});
