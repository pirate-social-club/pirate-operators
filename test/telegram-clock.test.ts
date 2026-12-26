// What the bot keeps of finished lessons, when the server's clock is wrong. The
// alarm of the installed Durable Object rings, and the chain is a real one.
//
// Ways this can fail:
// - a clock that runs fast erases lessons whose thirty days are not over, while
//   the bot is disconnected or right after a restart;
// - after a refusal nothing rings again, so the lessons stay for ever;
// - a chain outage counts as a day's work done, or its end erases nothing;
// - everything that is due goes in one alarm, or a later step never comes;
// - an alarm set while the clock was ahead stays at that far date once the clock
//   is right, also one that an older version stored, so nothing goes any more;
// - every message asks a chain that is out again, or a new object forgets it;
// - a member's answer waits for a chain that hangs, or its late answer is lost;
// - the clock jumps while the chain is answering, and the answer still counts.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { TelegramTrialRecord } from "../packages/telegram/study-contracts.ts";
import { communityScheduled, TelegramSignupFreeStateImplementation } from "../services/community-application.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const DAY = 86_400_000, MINUTE = 60_000, LESSONS = 45;

/** `chain` answers in place of the real one. */
async function fixture(t: TestContext, chain?: () => Promise<unknown>) {
  const site = await web2FirstSongFixture();
  t.after(site.close);
  const f = await botFixture();
  t.after(f.dispose);
  const real = Date.now, start = real();
  let ahead = 0;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + ahead;
  const bot = () => f.advance(Date.now() - f.now());
  bot();
  await f.choose();
  for (let i = 0; i < 4; i++) await f.answer();
  const lesson = f.study.session(actor).view.id;
  // Many members have finished one by now.
  const [row] = f.store.entries<TelegramTrialRecord>("trial:");
  for (let i = 1; i < LESSONS; i++) {
    const id = "trial_" + String(i).padStart(3, "0");
    f.store.set(row!.key.replace(row!.value.id, id), { ...row!.value, id });
  }

  let next: number | null = null;
  const alarms = {
    getAlarm: async () => next,
    setAlarm: async (at: number) => void (next = at),
    transaction: async (work: (own: unknown) => Promise<unknown>) => work(alarms),
  } as unknown as TelegramAlarmStorage;
  const begin = () => new TelegramSignupFreeStateImplementation(
    { storage: Object.assign(alarms, f.storage) } as unknown as DurableObjectState,
    {
      ...site.application.env,
      TELEGRAM_BOT_TOKEN: undefined,
      COMMUNITY_TELEGRAM_SERVICE: {
        fetch: async () => Response.json({ error: "telegram_not_connected" }, { status: 404 }),
      },
    } as never,
    chain && { deployment: {}, freshConfiguration: chain } as never,
  );
  let object = begin();
  site.application.env.TELEGRAM_SIGNUP_FREE = {
    // As a binding does, it makes a request of an address.
    getByName: () => ({ fetch: (input: string, init: RequestInit) => object.fetch(new Request(input, init)) }),
  } as never;
  return {
    f, lesson,
    /** workerd drops an object that is idle, and the next alarm starts a new one. */
    dropObject: () => void (object = begin()),
    /** One tick of the site. What else fails in it is not asked. */
    minute: () => communityScheduled(site.application.env).catch(() => undefined),
    setAlarm: (at: number | null) => void (next = at),
    /** Rings the stored alarm if its time has come, as the server would. */
    async ringDue() {
      if (next === null || next > Date.now()) return false;
      next = null;
      await object.alarm();
      return true;
    },
    serverAt(days: number) {
      ahead = days * DAY;
      bot();
    },
    async chainAt(days: number) {
      await site.chain.rpc("evm_setNextBlockTimestamp", [Math.floor((start + days * DAY) / 1000) - 200]);
      // Enough blocks, a second apart, that the safe one has the new time too.
      await site.chain.rpc("anvil_mine", ["0x80"]);
    },
    /** Rings the alarm. Answers how long until the next one, if there is one. */
    async alarm() {
      next = null;
      await object.alarm();
      return next === null ? null : (next as number) - Date.now();
    },
    kept: () => f.store.entries<TelegramTrialRecord>("trial:", 10_000)
      .filter(({ value }) => value.historyDeletedAt === null).length,
    rows: () => f.store.entries("", 10_000).filter(({ key }) => /^(trial|trial-practice|outbox|update|speech-job|action):/.test(key)),
  };
}

test("a server clock that is 31 days fast erases nothing the bot keeps", { timeout: 300_000 }, async (t) => {
  const site = await fixture(t);
  const before = site.rows();
  assert.equal(site.kept(), LESSONS);
  site.serverAt(31);
  const next = await site.alarm();
  assert.equal(site.kept(), LESSONS);
  assert.deepEqual(site.rows(), before);
  assert.ok(next !== null && next <= 10 * 60_000, "it asks again soon: " + next);

  // Somebody sets the clock right. The member still has the lesson, and nobody
  // has to write to the bot for the clean-up to go on.
  site.serverAt(0);
  assert.equal(await site.ringDue(), false, "the alarm waits for the wrong day");
  await site.minute();
  assert.equal(await site.ringDue(), true, "the site's minute job has brought it back");
  assert.equal(site.kept(), LESSONS);
  assert.equal(site.f.trial.history(actor, site.lesson).lesson.status, "completed");
  await site.chainAt(31);
  site.serverAt(31);
  assert.equal(await site.ringDue(), true);
  assert.equal(site.kept(), LESSONS - 20, "what is really due goes");
});

test("dates that an older version stored under a fast clock are brought back too", { timeout: 300_000 }, async (t) => {
  const site = await fixture(t);
  const far = Date.now() + 400 * DAY;
  site.f.store.set("cleanup-at", far);
  site.setAlarm(far);
  await site.chainAt(31);
  site.serverAt(31);
  await site.minute();
  assert.equal(await site.ringDue(), true);
  assert.equal(site.kept(), LESSONS - 20);
});

test("the minute job wakes a bot that has no alarm, and none where no bot ever was", { timeout: 300_000 }, async (t) => {
  const site = await fixture(t);
  await site.chainAt(31);
  site.serverAt(31);
  site.setAlarm(null);
  await site.minute();
  assert.equal(await site.ringDue(), true);
  assert.equal(site.kept(), LESSONS - 20);

  site.f.database.exec("DELETE FROM telegram_journal");
  site.setAlarm(null);
  await site.minute();
  assert.equal(await site.ringDue(), false);
});

test("a chain that is out is asked once in five minutes, whatever rings", { timeout: 300_000 }, async (t) => {
  let asked = 0;
  const site = await fixture(t, async () => { asked++; throw new Error("community_authority_unavailable"); });
  const at = (minutes: number) => site.serverAt(31 + minutes * MINUTE / DAY);
  // A member's messages ring it every half minute, and the object comes and goes.
  for (let half = 0; half < 9; half++) {
    at(half / 2);
    if (half % 3 === 2) site.dropObject();
    await site.alarm();
  }
  assert.equal(asked, 1);
  at(5.5);
  await site.alarm();
  assert.equal(asked, 2);
  assert.equal(site.kept(), LESSONS);
  // With the clock put back, that question lies in the future and holds up nothing.
  site.serverAt(0);
  await site.alarm();
  assert.equal(asked, 3);
});

test("an alarm does not wait for a chain that hangs, and its late answer still counts", { timeout: 300_000 }, async (t) => {
  let asked = 0, answer!: () => void;
  const site = await fixture(t, () => { asked++; return new Promise<void>((done) => { answer = done; }); });
  site.serverAt(31);
  let begun = performance.now();
  await site.alarm();
  assert.ok(performance.now() - begun < 5_000, "the next answer to a member can be made");
  begun = performance.now();
  await site.alarm();
  assert.ok(performance.now() - begun < 900, "the second one does not wait at all");
  assert.equal(asked, 1);
  assert.equal(site.kept(), LESSONS);

  answer();
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(await site.ringDue(), true);
  assert.equal(site.kept(), LESSONS - 20);
});

test("a chain outage of forty days erases nothing, and then a part goes at each alarm", { timeout: 300_000 }, async (t) => {
  const site = await fixture(t);
  for (const day of [10, 31, 40]) {
    site.serverAt(day);
    await site.alarm();
    assert.equal(site.kept(), LESSONS, "day " + day);
  }
  // It has just been asked, so it is asked again after five minutes.
  const back = 40 + 6 / 1440;
  await site.chainAt(back);
  site.serverAt(back);
  const left = [];
  let next: number | null = null;
  for (let i = 0; i < 3; i++) {
    next = await site.alarm();
    left.push(site.kept());
    if (site.kept()) assert.ok(next !== null && next <= 2 * 60_000, "the next part follows soon: " + next);
    site.serverAt(back + (i + 1) / 1440);
  }
  assert.deepEqual(left, [25, 5, 0]);
  assert.ok(next !== null && next > DAY / 2, "then once a day again: " + next);
  assert.throws(() => site.f.trial.history(actor, site.lesson), /telegram_history_expired/);
});

test("an answer does not count for a clock that jumped while the chain was asked", { timeout: 300_000 }, async (t) => {
  let answer!: () => void;
  const site = await fixture(t, () => new Promise<void>((done) => { answer = done; }));
  await site.alarm();
  site.serverAt(31);
  answer();
  await new Promise((done) => setTimeout(done, 20));
  await site.ringDue();
  assert.equal(site.kept(), LESSONS);
});
