import { test } from "node:test";
import assert from "node:assert/strict";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";
import { actorKey } from "../packages/telegram/contracts.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { TelegramOutbox } from "../services/telegram-outbox.ts";
import { TelegramDeliveryError } from "../packages/telegram/messages.ts";

test("start shows songs immediately; one tap starts a native prompt/audio with no account/provider request", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  const selected = await f.choose();
  assert.equal(selected.response.status, 200);
  assert.equal(f.speechCalls(), 0);
  assert.equal(f.linkedCalls(), 0);
  const text = f.sent
    .filter((item) => item.message.kind === "text")
    .map((item) => (item.message as { text: string }).text);
  assert.ok(text[0].startsWith("Songs"));
  assert.ok(text[1].startsWith("Say it back with a voice message:"));
  assert.equal(
    text.some((value) =>
      /Choose a song to study|voice-access|consent|trial screen|English/.test(
        value,
      ),
    ),
    false,
  );
  assert.ok(f.sent.some((item) => item.message.kind === "pin"));
  assert.ok(f.sent.some((item) => item.message.kind === "voice"));
  assert.equal(f.grants.read(actor), undefined);
});
test("a complete signup-free trial uses the established queue/grader and never publishes or credits an account", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  for (let i = 0; i < 4; i++) await f.answer();
  const view = f.study.session(actor).view;
  assert.equal(view.status, "completed");
  assert.equal(view.score, 100);
  assert.equal(f.speechCalls(), 4);
  assert.equal(f.linkedCalls(), 0);
  assert.equal(f.grants.read(actor), undefined);
  const result = f.sent.findLast(
    (item) =>
      item.message.kind === "text" &&
      item.message.text.startsWith("Great work"),
  )!;
  assert.ok(result);
  assert.equal((result.message as { text: string }).text, "Great work! 100%");
  assert.ok(
    f.reservations.size === 4 &&
      [...f.reservations.values()].every(
        (row) => row.channel === "telegram-trial",
      ),
  );
});
test("duplicate and racing delivery grades once; verdict is delivered before the next prompt", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const update = f.voiceUpdate();
  await Promise.all([f.webhook(update), f.webhook(update)]);
  await Promise.all([f.bot.tick(), f.bot.tick()]);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  const text = f.sent
    .filter((item) => item.message.kind === "text")
    .map((item) => (item.message as { text: string }).text);
  const verdict = text.indexOf("Correct");
  assert.ok(verdict > 0 && text[verdict + 1].startsWith("Say it back with a voice message:"));
  assert.equal(text.filter((value) => value === "Correct").length, 1);
});
test("wrong webhook secret is 403 and group/user mismatch or forwarded voice are ignored with 200 before speech", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const voice = f.voiceUpdate();
  assert.equal((await f.webhook(voice, "wrong-secret")).status, 403);
  const groupRes = await f.webhook({
    ...voice,
    message: {
      ...voice.message,
      chat: { id: Number(actor.userId), type: "group" },
    },
  });
  assert.equal(groupRes.status, 200);
  assert.deepEqual(await groupRes.json(), {
    ok: true,
    ignored: "telegram_private_chat_required",
  });
  const mismatchRes = await f.webhook({
    ...voice,
    message: { ...voice.message, from: { id: 123 } },
  });
  assert.equal(mismatchRes.status, 200);
  assert.deepEqual(await mismatchRes.json(), {
    ok: true,
    ignored: "telegram_private_chat_required",
  });
  const forwardedRes = await f.webhook({
    ...voice,
    message: { ...voice.message, forward_origin: { type: "user" } },
  });
  assert.equal(forwardedRes.status, 200);
  assert.deepEqual(await forwardedRes.json(), {
    ok: true,
    ignored: "telegram_forwarded_message_refused",
  });
  await f.bot.tick();
  assert.equal(f.speechCalls(), 0);
});
test("ambiguous and stale voice replies cannot be assigned to a different prompt", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const old = f.voiceUpdate();
  await f.answer();
  const delayed = {
    ...old,
    update_id: old.update_id + 100,
    message: {
      ...old.message,
      voice: { ...old.message.voice, file_id: "delayed" },
    },
  };
  assert.equal((await f.webhook(delayed)).status, 200);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  assert.ok(
    f.sent.some(
      (item) =>
        item.message.kind === "text" &&
        /current lesson line/.test(item.message.text),
    ),
  );
});
test("admission refusal and known speech failure preserve prompt/progress and counted takes", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const before = f.study.session(actor).view;
  f.admission(false);
  await f.answer();
  assert.equal(f.speechCalls(), 0);
  assert.equal(f.study.session(actor).view.prompt?.key, before.prompt?.key);
  f.admission(true);
  f.fail("known_failed");
  await f.answer();
  assert.equal(f.study.session(actor).view.progress.resolved, 0);
  assert.equal(f.study.session(actor).view.prompt?.take, before.prompt?.take);
  f.fail(null);
  await f.answer();
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
});
test("429 retries are bounded with backoff and never consume a learner take", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  f.fail("known_failed", "speech_rate_limited");
  await f.answer();
  assert.equal(f.speechCalls(), 1);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 1);
  f.advance(1000);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 2);
  assert.equal(f.study.session(actor).view.progress.resolved, 0);
  assert.equal(f.study.session(actor).view.prompt?.take, 1);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 2);
});
test("uncertain speech uses receipt recovery after worker restart without resubmission", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  f.fail("unknown");
  f.recoverReady(false);
  await f.answer();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 0);
  const restarted = new TelegramBot(f.botOptions);
  await restarted.tick();
  assert.equal(f.speechCalls(), 1);
  f.recoverReady(true);
  await restarted.tick();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
});
test("partial trial progress survives a SQLite snapshot restart and has no idle reset", async (t) => {
  const first = await botFixture();
  await first.choose();
  await first.answer();
  const id = first.study.session(actor).view.id;
  const snapshot = first.database
    .prepare("SELECT key,value FROM telegram_journal")
    .all() as { key: string; value: string }[];
  first.dispose();
  const second = await botFixture({ snapshot });
  t.after(second.dispose);
  second.advance(2 * 86400_000);
  const view = await second.study.resume(actor);
  assert.equal(view.id, id);
  assert.equal(view.progress.resolved, 1);
  assert.equal(second.speechCalls(), 0);
});
test("per-user trial cap bounds usage without inventing reward entitlement", async (t) => {
  const f = await botFixture({ dailySpeech: 1 });
  t.after(f.dispose);
  await f.choose();
  await f.answer();
  await f.answer();
  assert.equal(f.speechCalls(), 1);
  assert.equal(f.study.session(actor).view.progress.resolved, 1);
  assert.equal(f.store.entries("grant:").length, 0);
});
test("song download sends the public song and offer reads distinguish unavailable from no offer", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  await f.command("/download");
  const download = f.sent.find((item) => item.message.kind === "song")!;
  assert.ok(
    download.message.kind === "song" &&
      download.message.audio.filename === "song.mp3",
  );
  await f.command("/rewards");
  assert.ok(
    f.sent.some(
      (item) =>
        item.message.kind === "text" &&
        /testnet/.test(item.message.text) &&
        /Trial lessons do not earn/.test(item.message.text),
    ),
  );
  f.offersAvailable(false);
  await f.command("/rewards");
  assert.ok(
    f.sent.some(
      (item) =>
        item.message.kind === "text" &&
        /Reward information is unavailable/.test(item.message.text),
    ),
  );
});
test("unknown message delivery holds ordered work until retained receipt is reconciled", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.deliveryMode("unknown");
  await f.command("/start");
  assert.equal(f.sent.length, 1);
  f.advance(1000);
  await f.bot.tick();
  await f.bot.tick();
  assert.equal(
    f.sent.filter((item) => item.message.kind === "text" && item.message.home)
      .length,
    1,
  );
  assert.ok(f.sent.some((item) => item.message.kind === "pin"));
});
test("bot rotation cancels queued old-generation voice before a paid call", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const update = f.voiceUpdate();
  await f.webhook(update);
  f.grants.configure({ ...actor, generation: 2, enabled: true });
  await f.bot.tick();
  assert.equal(f.speechCalls(), 0);
});
test("completed history remains downloadable for 30 days and stays private/unrewarded", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  for (let i = 0; i < 4; i++) await f.answer();
  const id = f.study.session(actor).view.id;
  f.advance(29 * 86400_000);
  const history = f.trial.history(actor, id);
  assert.equal(history.publication, "never");
  assert.equal(history.rewards, "none");
  f.advance(2 * 86400_000);
  assert.throws(() => f.trial.history(actor, id), /history_expired/);
  assert.equal(
    f.store.get<number>(
      `trial-quota:${actorKey(actor)}:${Math.floor(f.now() / 86400_000)}`,
    ),
    undefined,
  );
});
test("a linked member at their own daily limit is told so, without another prompt", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const replies = await f.views.outcome({
    actor,
    grade: null,
    failure: "speech_member_daily_limit_reached",
    resultView: f.study.session(actor).view,
  } as unknown as Parameters<typeof f.views.outcome>[0]);
  assert.deepEqual(replies, [
    {
      kind: "text",
      text: "You have reached your daily speech practice limit. Try again tomorrow.",
    },
  ]);
  const community = await f.views.outcome({
    actor,
    grade: null,
    failure: "speech_budget_exhausted",
    resultView: f.study.session(actor).view,
  } as unknown as Parameters<typeof f.views.outcome>[0]);
  assert.deepEqual(community, [
    {
      kind: "text",
      text: "The daily speech practice limit is reached. Try again tomorrow.",
    },
  ]);
});

test("the bot without account linking offers no notices and no rewards, also from an old button", async (t) => {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  await f.command("/start");
  // A button that an earlier version sent still stands in the chat.
  const old = f.views.button(actor, "Reminders: off", {
    kind: "preferences",
    key: "reminders",
    value: true,
  });
  f.outbox.enqueue(actor, "old-settings", {
    kind: "text",
    text: "Notifications",
    buttons: [[old]],
  });
  await f.outbox.drain(actor, 5);
  const { messageId } = f.sent.at(-1)!;
  const from = f.sent.length;
  await f.command("/settings");
  await f.command("/rewards");
  await f.command("/help");
  await f.command("/stop");
  await f.webhook({
    update_id: 80_000,
    callback_query: {
      id: "old-settings",
      from: { id: Number(actor.userId) },
      data: old.data,
      message: {
        message_id: messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  });
  await f.bot.tick();
  const help =
    "Use /songs to practise, /stop to end a lesson, or /download to save the current song.";
  assert.deepEqual(
    f.sent.slice(from).map(({ message }) => message),
    [help, help, help, "You have no open lesson. Use /songs to start one.", help].map(
      (text) => ({ kind: "text", text }),
    ),
  );
  assert.equal(f.grants.preferences(actor).reminders, false);
});
test("a song Telegram refuses is not lost in silence", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const texts: string[] = [];
  const outbox = new TelegramOutbox(f.grants, {
    async send(_who, message) {
      if (message.kind === "song")
        throw new TelegramDeliveryError("telegram_delivery_rejected", "known_failed");
      if (message.kind === "text") texts.push(message.text);
      return { messageId: 900 };
    },
  });
  const { publicAudio, title } = await f.catalog.song(actor, "song-one", null);
  outbox.enqueue(actor, "download", { kind: "song", audio: publicAudio, title });
  await outbox.drain(actor);
  assert.deepEqual(texts, [
    "The song may not have arrived. Send /download to try again, or play it on the website.",
  ]);
  assert.equal(f.store.entries("outbox-ready:").length, 0);
});

test("a reply queued before a token change is neither refused nor doubled when its work runs again", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.command("/start");
  const reply = { kind: "text", text: "Correct" } as const;
  f.outbox.enqueue(actor, "graded", reply);
  const next = { ...actor, generation: actor.generation + 1 };
  f.grants.configure({ ...next, enabled: true });
  keepTelegramChats(f.store, next, f.now());
  f.outbox.enqueue(next, "graded", reply);
  assert.throws(
    () => f.outbox.enqueue(next, "graded", { kind: "text", text: "Incorrect" }),
    /telegram_delivery_conflict/,
  );
  await f.outbox.drain(next, 20, next);
  f.outbox.enqueue(next, "graded", reply);
  await f.outbox.drain(next, 20, next);
  assert.equal(f.sent.filter((row) => row.effectId === "graded").length, 1);
});

test("replies lost to a revoked token are owned up to once, under the new token", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const refused = new TelegramOutbox(f.grants, {
    async send() {
      throw new TelegramDeliveryError("telegram_bot_unauthorized", "known_failed");
    },
  });
  for (const id of ["first", "second"])
    refused.enqueue(actor, id, { kind: "text", text: id });
  await refused.drain(actor);
  await refused.drain(actor);
  await f.bot.tick();
  const asked = () =>
    f.sent.filter(({ message }) => message.kind === "text" && message.text === "Send /resume to go on.").length;
  assert.equal(asked(), 0, "nothing is said while the token is dead");

  const next = { ...actor, generation: actor.generation + 1 };
  f.grants.configure({ ...next, enabled: true });
  keepTelegramChats(f.store, next, f.now());
  const successor = new TelegramBot({ ...f.botOptions, scope: next });
  await successor.tick();
  await successor.tick();
  assert.equal(asked(), 1);
  assert.deepEqual(f.store.entries("lost-reply:"), []);
});

test("More songs goes on behind the first list, and Previous songs finds the way back", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  // Three lists of the catalogue, as its real one hands them out.
  const known = await f.catalog.song(actor, "song-one", null),
    lists: Record<string, { from: number; to: number; next: string | null }> = {
      "": { from: 0, to: 30, next: "a" }, a: { from: 30, to: 50, next: "b" }, b: { from: 50, to: 55, next: null },
    };
  f.catalog.list = async (_who, _grant, after) => {
    const { from, to, next } = lists[after ?? ""]!;
    return { drawAt: null, next, songs: Array.from({ length: to - from }, (_, index) =>
      ({ ...known, key: `song-${from + index}`, title: `Song ${from + index}` })) };
  };
  await f.command("/songs");
  const shown = () => {
    const { message, messageId } = f.sent.findLast((item) => item.message.kind === "text" && item.message.home)!;
    assert.ok(message.kind === "text");
    const buttons = message.buttons!.flat();
    return { messageId, buttons, songs: buttons.map((button) => button.text).filter((text) => /^Song \d/.test(text)) };
  };
  let update = 5000;
  const press = async (text: string) => {
    const { buttons, messageId } = shown(), button = buttons.find((item) => item.text === text);
    if (!button) return false;
    const id = update++;
    await f.webhook({ update_id: id, callback_query: { id: `callback-${id}`, from: { id: Number(actor.userId) }, data: button.data,
      message: { message_id: messageId, from: { id: Number(actor.botId), is_bot: true }, chat: { id: Number(actor.userId), type: "private" } } } });
    await f.bot.tick();
    return true;
  };
  const pages = [shown().songs];
  while (pages.length < 20 && await press("More songs")) pages.push(shown().songs);
  assert.deepEqual(pages.flat(), Array.from({ length: 55 }, (_, index) => `Song ${index}`));
  assert.ok(pages.every((page) => page.length <= 12));
  for (const page of pages.slice(0, -1).reverse()) {
    assert.ok(await press("Previous songs"));
    assert.deepEqual(shown().songs, page);
  }
  assert.equal(await press("Previous songs"), false);
});
