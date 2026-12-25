// Voice answers while the host's key service is away, through the bot's own
// alarms, the host's speech service and the community's speech ledger. Only the
// clock, Telegram and the speech provider are simulated.
//
// Ways this can fail:
// - the answer is lost, or is sent more than once when the service is back;
// - a try that sent nothing costs a unit;
// - one waiting answer holds up another member;
// - an answer that expires is never mentioned, or more than once;
// - the member cannot answer the line again afterwards.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { communitySpeechService } from "../deploy/linux/community-speech-service.ts";
import { makeStudySpeechServiceTranscriber } from "../packages/study/speech-transcriber.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { CommunitySpeechAdmission } from "../services/study-speech-admission.ts";
import {
  telegramAlarmScheduler,
  type TelegramAlarmStorage,
} from "../services/telegram-alarm.ts";
import { telegramCleanup } from "../services/telegram-cleanup.ts";
import { telegramRuntime } from "../services/telegram-runtime.ts";
import { TelegramTrialSpeech } from "../services/telegram-speech.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor, journalFixture } from "./telegram-fixture.ts";

const SECOND = 1_000,
  MINUTE = 60 * SECOND,
  DAY = 24 * 60 * MINUTE;
const OTHER = "70002";

async function fixture(t: TestContext) {
  const f = await botFixture(),
    ledger = journalFixture();
  t.after(f.dispose);
  t.after(ledger.close);
  t.mock.timers.enable({ apis: ["Date"], now: f.now() });
  let away = false,
    sent = 0;
  const service = communitySpeechService({
    vault: {
      async useApiKey(use) {
        if (away)
          throw Object.assign(new Error("connect ENOENT"), { code: "ENOENT" });
        return use("fixture-key");
      },
    },
    async send() {
      sent++;
      const line = f.study.session(actor).view.prompt?.line.text ?? "";
      return Response.json({ text: line, language_code: "en" });
    },
  });
  f.study.options.speech = new TelegramTrialSpeech({
    store: f.store,
    config: f.speech.config,
    admission: new CommunitySpeechAdmission(
      ledger.storage as never,
      {
        ...f.speech.config,
        dailyUnits: 5,
        websiteStudyReservedUnits: 1,
        telegramTrialUnits: 4,
      },
      f.now,
    ),
    transcriber: makeStudySpeechServiceTranscriber({
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        service(new Request(input, init)),
    }),
    files: f.files,
    permit: (job) => f.study.permit(job as TelegramStudyWork),
    beforeSubmission: (job) =>
      f.study.beforeSubmission(job as TelegramStudyWork),
    now: f.now,
  });
  await f.choose();

  let next: number | null = null;
  const alarms = {
    getAlarm: async () => next,
    setAlarm: async (at: number) => void (next = at),
    transaction: async (work: (own: unknown) => Promise<unknown>) =>
      work(alarms),
  } as unknown as TelegramAlarmStorage;
  const storage = Object.assign(alarms, f.storage),
    runtime = telegramRuntime(f.bot, telegramAlarmScheduler(storage), f.now);
  const clock = (at: number) => {
    f.advance(at - f.now());
    t.mock.timers.setTime(at);
  };
  return {
    f,
    service: (value: "away" | "back") => void (away = value === "away"),
    sent: () => sent,
    async post(update: unknown) {
      const response = await runtime.webhook(
        new Request("https://community.example/api/telegram/webhook", {
          method: "POST",
          headers: {
            "x-telegram-bot-api-secret-token": f.botOptions.webhookSecret,
            "content-type": "application/json",
          },
          body: JSON.stringify(update),
        }),
      );
      assert.equal(response.status, 200);
    },
    /** Rings every alarm that falls due within `ms`, as the Durable Object does. */
    async run(ms: number) {
      const end = f.now() + ms;
      while (next !== null && next <= end) {
        clock(Math.max(next, f.now()));
        next = null;
        await runtime.tick();
        await telegramCleanup(storage as never, async () => {}, () => runtime.tick());
      }
      clock(end);
    },
    job: (userId: string) =>
      f.store
        .entries<TelegramStudyWork>("speech-job:")
        .map(({ value }) => value)
        .findLast((job) => job.actor.userId === userId)!,
    communityUnits: () =>
      Number(
        ledger.database
          .prepare(
            "SELECT count(*) n FROM speech_reservations WHERE state NOT IN ('refused','cancelled')",
          )
          .get()!.n,
      ),
    memberUnits: () =>
      f.store
        .entries<number>("trial-quota:")
        .reduce((sum, row) => sum + row.value, 0),
    texts: (from: number) =>
      f.sent
        .slice(from)
        .flatMap(({ message }) =>
          message.kind === "text" ? [message.text] : [],
        ),
  };
}

test("an answer waits out ten minutes without the key service and is sent once", { timeout: 60_000 }, async (t) => {
  const { f, service, sent, post, run, job, communityUnits, texts } =
    await fixture(t);
  const before = f.sent.length;
  service("away");
  await post(f.voiceUpdate());
  const pauses: number[] = [];
  await run(SECOND);
  for (let tries = 1; tries <= 5; tries++) {
    const waiting = job(actor.userId);
    assert.equal(waiting.state, "retry_wait");
    assert.equal(waiting.unsentTries, tries);
    if (tries === 5) break;
    pauses.push(Math.round((waiting.nextAt - f.now()) / SECOND));
    await run(waiting.nextAt - f.now());
  }
  assert.deepEqual(
    pauses.map((pause) => Math.round(pause / 30) * 30),
    [30, 60, 120, 240],
  );
  assert.deepEqual([sent(), communityUnits()], [0, 0]);
  assert.deepEqual(texts(before), [], "the member is told nothing while it waits");

  // Meanwhile the bot answers another member, whose answer waits as well.
  const other = (update: unknown) =>
    JSON.parse(JSON.stringify(update).replaceAll(actor.userId, OTHER));
  await post(other(f.message("/start")));
  await run(2 * SECOND);
  const home = f.sent.findLast(
    ({ message }) => message.kind === "text" && message.home,
  )!;
  assert.ok(home.message.kind === "text" && f.sent.indexOf(home) >= before);
  const press = f.message("");
  await post(
    other({
      update_id: press.update_id,
      callback_query: {
        id: "other-song",
        from: press.message.from,
        data: home.message.buttons![1]![0]!.data,
        message: {
          message_id: home.messageId,
          from: { id: Number(actor.botId), is_bot: true },
          chat: press.message.chat,
        },
      },
    }),
  );
  await run(2 * SECOND);

  // The key service is back. A new answer is graded at once, the old one soon.
  service("back");
  await post(other(f.voiceUpdate()));
  await run(2 * SECOND);
  assert.equal(job(OTHER).state, "applied");
  assert.ok(job(OTHER).grade);
  assert.equal(job(actor.userId).state, "retry_wait");
  assert.deepEqual([sent(), communityUnits()], [1, 1]);
  await run(5 * MINUTE);
  assert.equal(job(actor.userId).state, "applied");
  assert.equal(job(actor.userId).grade?.correct, true);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  await run(DAY);
  assert.deepEqual([sent(), communityUnits()], [2, 2]);
  assert.ok(!texts(before).some((text) => /unavailable|record the line again/.test(text)));
});

test("an answer that waits for longer than a day is asked for again, once, and cost nothing", { timeout: 60_000 }, async (t) => {
  const { f, service, sent, post, run, job, communityUnits, memberUnits, texts } =
    await fixture(t);
  const before = f.sent.length;
  service("away");
  await post(f.voiceUpdate());
  await run(DAY - MINUTE);
  assert.equal(job(actor.userId).state, "retry_wait");
  assert.deepEqual(texts(before), []);

  await run(3 * DAY);
  const said = texts(before);
  assert.equal(f.sent.length - before, 1, JSON.stringify(said));
  assert.match(said[0]!, /record the line again/);
  assert.equal(job(actor.userId).state, "cancelled");
  assert.equal(job(actor.userId).voice, null);
  assert.deepEqual([sent(), communityUnits(), memberUnits()], [0, 0, 0]);

  service("back");
  await post(f.voiceUpdate());
  await run(MINUTE);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  assert.deepEqual([sent(), communityUnits(), memberUnits()], [1, 1, 1]);
});
