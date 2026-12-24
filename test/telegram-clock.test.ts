// What the bot keeps of finished lessons, when the server's clock is wrong. The
// alarm of the installed Durable Object rings, and the chain is a real one.
//
// Ways this can fail:
// - a clock that runs fast erases lessons whose thirty days are not over, while
//   the bot is disconnected or right after a restart;
// - after a refusal nothing rings again, so the lessons stay for ever;
// - a chain outage counts as a day's work done, or its end erases nothing;
// - everything that is due goes in one alarm, or a later step never comes.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { TelegramTrialRecord } from "../packages/telegram/study-contracts.ts";
import { TelegramSignupFreeStateImplementation } from "../services/community-application.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { web2FirstSongFixture } from "./fixtures/web2-first-song.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const DAY = 86_400_000, LESSONS = 45;

async function fixture(t: TestContext) {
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
  const object = new TelegramSignupFreeStateImplementation(
    { storage: Object.assign(alarms, f.storage) } as unknown as DurableObjectState,
    {
      ...site.application.env,
      TELEGRAM_BOT_TOKEN: undefined,
      COMMUNITY_TELEGRAM_SERVICE: {
        fetch: async () => Response.json({ error: "telegram_not_connected" }, { status: 404 }),
      },
    } as never,
  );
  return {
    f, lesson,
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
    rows: () => f.store.entries("", 10_000).filter(({ key }) => /^(trial|outbox|update|speech-job|action):/.test(key)),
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

  // Somebody sets the clock right. The member still has the lesson.
  site.serverAt(0);
  await site.alarm();
  assert.equal(site.kept(), LESSONS);
  assert.equal(site.f.trial.history(actor, site.lesson).lesson.status, "completed");
});

test("a chain outage of forty days erases nothing, and then a part goes at each alarm", { timeout: 300_000 }, async (t) => {
  const site = await fixture(t);
  for (const day of [10, 31, 40]) {
    site.serverAt(day);
    await site.alarm();
    assert.equal(site.kept(), LESSONS, "day " + day);
  }
  await site.chainAt(40);
  const left = [];
  let next: number | null = null;
  for (let i = 0; i < 3; i++) {
    next = await site.alarm();
    left.push(site.kept());
    if (site.kept()) assert.ok(next !== null && next <= 2 * 60_000, "the next part follows soon: " + next);
    site.serverAt(40 + (i + 1) / 1440);
  }
  assert.deepEqual(left, [25, 5, 0]);
  assert.ok(next !== null && next > DAY / 2, "then once a day again: " + next);
  assert.throws(() => site.f.trial.history(actor, site.lesson), /telegram_history_expired/);
});
