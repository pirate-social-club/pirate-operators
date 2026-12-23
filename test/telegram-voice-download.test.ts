import assert from "node:assert/strict";
import { test } from "node:test";
import { telegramApi } from "../services/telegram-api.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { actor } from "./telegram-fixture.ts";
import { botFixture, voiceBytes } from "./telegram-bot-fixture.ts";

const token = `${actor.botId}:${"T".repeat(35)}`;
type Answer = "ok" | "down" | "expired" | "not-audio" | "wait";

/** The bot with the real Bot API client in front of a simulated Telegram. */
async function fixture(t: import("node:test").TestContext) {
  const f = await botFixture();
  t.after(f.dispose);
  let answer: Answer = "ok",
    asked = 0;
  f.files.read = telegramApi(
    {
      botId: actor.botId,
      botToken: token,
      communityOrigin: "https://community.example",
    },
    async (input) => {
      const url = String(input);
      if (url.includes("/file/"))
        return new Response(
          answer === "not-audio" ? "this is not a voice note" : voiceBytes,
        );
      asked++;
      if (answer === "down") throw new Error(`cannot reach ${url}`);
      if (answer === "expired")
        return Response.json({ ok: false, error_code: 400 }, { status: 400 });
      if (answer === "wait")
        return Response.json(
          { ok: false, error_code: 429, parameters: { retry_after: 90 } },
          { status: 429 },
        );
      return Response.json({ ok: true, result: { file_path: "voice/1.oga" } });
    },
  ).read as typeof f.files.read;
  await f.choose();
  const job = () =>
    f.store.entries<TelegramStudyWork>("speech-job:").at(-1)!.value;
  return {
    ...f,
    job,
    telegram: (value: Answer) => {
      answer = value;
    },
    asked: () => asked,
    unitsUsed: () =>
      f.store
        .entries<number>("trial-quota:")
        .reduce((sum, row) => sum + row.value, 0),
    texts: () =>
      f.sent.flatMap(({ message }) =>
        message.kind === "text" ? [message.text] : [],
      ),
  };
}

test("a recording Telegram cannot deliver ends after five tries, costs nothing and frees the lesson", async (t) => {
  const f = await fixture(t);
  f.telegram("down");
  await f.answer();
  const pauses: number[] = [];
  while (f.job().state === "queued") {
    assert.equal(f.asked(), pauses.length + 1);
    const pause = f.job().nextAt - f.now();
    pauses.push(pause);
    // Before its time the job stays quiet.
    await f.bot.tick();
    assert.equal(f.asked(), pauses.length);
    f.advance(pause);
    await f.bot.tick();
  }
  assert.equal(f.asked(), 5);
  assert.deepEqual(
    pauses,
    [...pauses].sort((a, b) => a - b),
  );
  assert.ok(pauses[0]! >= 1000 && pauses.at(-1)! > pauses[0]!);
  assert.ok(
    f
      .texts()
      .includes(
        "I couldn’t get your recording from Telegram. It didn’t count. Please record the line again.",
      ),
  );
  assert.equal(f.unitsUsed(), 0);
  assert.equal(f.speechCalls(), 0);
  assert.ok(
    !JSON.stringify([f.store.entries(""), f.sent]).includes(token),
    "the bot token was stored or sent",
  );
  // The same lesson takes the next recording.
  f.telegram("ok");
  await f.answer();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  assert.equal(f.unitsUsed(), 1);
});

for (const refused of ["expired", "not-audio"] as const)
  test(`a recording that can never be read (${refused}) is answered at once and costs nothing`, async (t) => {
    const f = await fixture(t);
    f.telegram(refused);
    await f.answer();
    assert.equal(f.asked(), 1);
    assert.equal(f.job().state, "applied");
    assert.ok(
      f
        .texts()
        .includes(
          "I couldn’t open that recording. It didn’t count. Please record the line again.",
        ),
    );
    assert.equal(f.unitsUsed(), 0);
    f.telegram("ok");
    await f.answer();
    assert.equal(f.study.session(actor).view.progress.resolved, 1);
  });

test("a short outage waits as long as Telegram asks and then grades the same recording once", async (t) => {
  const f = await fixture(t);
  f.telegram("wait");
  await f.answer();
  assert.ok(f.job().nextAt - f.now() >= 90_000);
  f.telegram("ok");
  f.advance(90_000);
  await f.bot.tick();
  assert.equal(f.asked(), 2);
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  assert.equal(f.unitsUsed(), 1);
});
