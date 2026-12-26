import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { actorKey } from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

for (const passes of [1, 2])
  test(`a guest can answer the same prompt after a refused recording and ${passes} return settlement(s)`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "telegram-return-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "copy.sqlite");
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
    await source.webhook(source.voiceUpdate());
    for (const row of source.store.entries<string>("update-ready:"))
      await source.bot.processUpdate(row.value);
    const [ready] = source.store.entries<string>("job-ready:");
    await source.speech.work(ready.value);
    const key = "speech-job:" + ready.value;
    const refused = source.store.get<TelegramStudyWork>(key)!;
    assert.equal(refused.state, "refused");
    assert.equal(refused.failure, "telegram_recording_unreadable");
    assert.equal(source.trial.record(actor, lesson.id).state.currentAttemptId, refused.id);
    source.database.prepare("VACUUM INTO ?").run(file);
    for (let i = 0; i < passes; i++) settleTelegram(file, source.now() + i);

    const f = await botFixture({ path: file, guestsOnly: true });
    t.after(f.dispose);
    const guest = { ...actor, generation: actor.generation + 1 };
    f.grants.configure({ ...guest, enabled: true });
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
