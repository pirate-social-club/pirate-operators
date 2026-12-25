// Where a person finds the bot's song list, through the bot's own webhook, queue,
// lessons and outbox and the real Bot API client. Telegram is simulated: it keeps
// the chat's messages and pins, and refuses in the words of the real server.
//
// Ways this can fail:
// - /start, /songs or "Songs" under a result changes a list far up the chat;
// - after a deleted list or a cleared chat the bot stays silent, once or for good;
// - one command, or the same update twice, leaves more than one new list;
// - a tap on the list sends a new one instead of turning its page;
// - an old list stays pinned beside the new one, or a late edit takes its place;
// - a list that Telegram calls unchanged has buttons that no longer work;
// - a refused pin, or a refused new list, holds up or repeats what follows;
// - a blocked bot goes on sending, or stays silent after the next /start.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { telegramApi } from "../services/telegram-api.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { TelegramOutbox } from "../services/telegram-outbox.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

interface Shown {
  text: string;
  buttons: { text: string; callback_data?: string }[];
}
const EDIT_GONE = "Bad Request: message to edit not found";

async function chat(t: TestContext, songs = 1) {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  const known = await f.catalog.song(actor, "song-one", null);
  f.catalog.list = async () => ({
    drawAt: null,
    songs: Array.from({ length: songs }, (_, index) =>
      index ? { ...known, key: `song-${index}`, title: `Song ${index}` } : known),
  });
  const messages = new Map<number, Shown>(),
    pins = new Set<number>(),
    calls: string[] = [],
    refusals = new Map<string, string>();
  let last = 100,
    blocked = false,
    loseReply = "";
  const refuse = (error_code: number, description: string) =>
    Response.json({ ok: false, error_code, description }, { status: error_code });
  const transport = (async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    if (String(url).startsWith("https://community.example/"))
      return new Response(new Uint8Array([79, 103, 103, 83, 0, 0, 0, 0, 0, 0, 0, 1]));
    calls.push(method);
    if (blocked) return refuse(403, "Forbidden: bot was blocked by the user");
    const refusal = refusals.get(method);
    if (refusal) return refuse(400, refusal);
    const form = init!.body instanceof FormData ? init!.body : null,
      body = form
        ? { text: String(form.get("caption") ?? "") }
        : (JSON.parse(String(init!.body)) as {
            text?: string; message_id?: number; reply_markup?: { inline_keyboard?: Shown["buttons"][] };
          }),
      id = "message_id" in body ? body.message_id : undefined;
    let result: unknown = true;
    if (method === "pinChatMessage") {
      if (!messages.has(id!)) return refuse(400, "Bad Request: message to pin not found");
      pins.add(id!);
    } else if (method === "unpinChatMessage") {
      if (!messages.has(id!)) return refuse(400, "Bad Request: message to unpin not found");
      pins.delete(id!);
    } else {
      const shown = {
        text: body.text ?? "",
        buttons: "reply_markup" in body ? (body.reply_markup?.inline_keyboard?.flat() ?? []) : [],
      };
      if (method === "editMessageText") {
        if (!messages.has(id!)) return refuse(400, EDIT_GONE);
        if (JSON.stringify(messages.get(id!)) === JSON.stringify(shown))
          return refuse(400, "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message");
      }
      const at = method === "editMessageText" ? id! : ++last;
      messages.set(at, shown);
      result = { message_id: at };
    }
    if (loseReply === method) {
      loseReply = "";
      return new Response("bad gateway", { status: 502 });
    }
    return Response.json({ ok: true, result });
  }) as typeof fetch;
  const outbox = new TelegramOutbox(
      f.grants,
      telegramApi(
        {
          botId: actor.botId,
          botToken: `${actor.botId}:local_fixture_bot_token_123456789`,
          communityOrigin: "https://community.example",
        },
        transport,
      ),
    ),
    bot = new TelegramBot({ ...f.botOptions, outbox });
  let update = 1;
  const deliver = async (value: object) => {
    const response = await bot.webhook(
      new Request("https://community.example/api/telegram/webhook", {
        method: "POST",
        headers: {
          "x-telegram-bot-api-secret-token": f.botOptions.webhookSecret,
          "content-type": "application/json",
        },
        body: JSON.stringify(value),
      }),
    );
    assert.equal(response.status, 200);
  };
  const from = { id: Number(actor.userId) },
    where = { id: Number(actor.userId), type: "private" };
  const lists = () =>
    [...messages].filter(([, { text }]) => /^(Songs|No songs)/.test(text)).map(([id]) => id);
  return {
    f, bot, outbox, deliver, messages, pins, calls, refusals, lists,
    command: (text: string) => ({
      update_id: update,
      message: { message_id: 1000 + update++, chat: where, from, text },
    }),
    tap: (messageId: number, text: string) => {
      const button = messages.get(messageId)!.buttons.find((item) => item.text === text);
      assert.ok(button?.callback_data, `no button ${text}`);
      return {
        update_id: update,
        callback_query: {
          id: `callback-${update++}`, from, data: button.callback_data,
          message: { message_id: messageId, from: { id: Number(actor.botId), is_bot: true }, chat: where },
        },
      };
    },
    /** Delivers it and lets the bot work until it has nothing more to do. */
    async send(value: object) {
      await deliver(value);
      await bot.tick();
      await bot.tick();
    },
    async lesson(list: number) {
      await this.send(this.tap(list, "Midnight Waves"));
      while (f.study.session(actor).view.status === "active") {
        const line = [...messages.keys()].at(-1)!;
        await this.send({
          update_id: update,
          message: {
            message_id: 1000 + update++, chat: where, from,
            reply_to_message: { message_id: line, from: { id: Number(actor.botId), is_bot: true } },
            voice: { file_id: `voice-${update}`, file_unique_id: `unique-${update}`, duration: 4, file_size: 12, mime_type: "audio/ogg" },
          },
        });
      }
    },
    newest: () => [...messages.keys()].at(-1)!,
    block: (value: boolean) => void (blocked = value),
    loseReply: (method: string) => void (loseReply = method),
    settled: () => assert.equal(f.store.entries("outbox-ready:").length, 0),
  };
}

test("after a lesson, Songs under the result and /songs each show one new list at the end", async (t) => {
  const c = await chat(t);
  await c.send(c.command("/start"));
  const [first] = c.lists();
  await c.lesson(first!);
  const result = c.newest();
  assert.match(c.messages.get(result)!.text, /^Great work!/);

  await c.send(c.tap(result, "Songs"));
  assert.equal(c.lists().length, 2);
  assert.equal(c.lists()[1], c.newest());
  assert.deepEqual([...c.pins], [c.newest()]);

  await c.send(c.command("/songs"));
  assert.equal(c.lists().length, 3);
  assert.equal(c.lists()[2], c.newest());
  assert.deepEqual([...c.pins], [c.newest()]);
  assert.ok(!c.calls.includes("editMessageText"));
  // An older list still starts a song.
  await c.send(c.tap(first!, "Midnight Waves"));
  assert.match(c.messages.get(c.newest())!.text, /^Say it back with a voice message:/);
  c.settled();
});

test("a tap on the list turns its page in place, and an unchanged one keeps its buttons", async (t) => {
  const c = await chat(t, 20);
  await c.send(c.command("/songs"));
  const list = c.newest();
  c.loseReply("editMessageText");
  await c.send(c.tap(list, "More songs"));
  // The edit arrived and its answer did not: the bot repeats it.
  c.f.advance(6_000);
  await c.bot.tick();
  assert.deepEqual(c.calls.filter((method) => method === "editMessageText").length, 2);
  await c.send(c.tap(list, "Previous songs"));
  assert.ok(c.messages.get(list)!.buttons.some(({ text }) => text === "Midnight Waves"));
  assert.deepEqual(c.lists(), [list]);
  assert.deepEqual([...c.pins], [list]);
  c.settled();
});

for (const [name, clear] of [["deleted list", false], ["cleared chat", true]] as const)
  test(`a ${name}: the next command shows a new one`, async (t) => {
    const c = await chat(t);
    await c.send(c.command("/start"));
    const list = c.newest();
    await c.send(c.command("/help"));
    if (clear) c.messages.clear();
    else c.messages.delete(list);
    c.pins.clear();
    for (const text of ["/start", "/songs"]) {
      await c.send(c.command(text));
      assert.equal(c.lists().at(-1), c.newest());
      assert.deepEqual([...c.pins], [c.newest()]);
    }
    assert.equal(c.lists().length, 2);
    c.settled();
  });

for (const refusal of [EDIT_GONE, "Bad Request: message can't be edited", "Bad Request: MESSAGE_ID_INVALID"])
  test(`a tap whose edit is refused with "${refusal}" sends one new list`, async (t) => {
    const c = await chat(t, 20);
    await c.send(c.command("/songs"));
    const old = c.newest();
    c.refusals.set("editMessageText", refusal);
    await c.send(c.tap(old, "More songs"));
    assert.equal(c.lists().length, 2);
    const list = c.newest();
    assert.ok(c.messages.get(list)!.buttons.some(({ text }) => text === "Previous songs"));
    assert.deepEqual([...c.pins], [list]);
    // The old one is forgotten: the new one is the list that a tap changes.
    c.refusals.clear();
    await c.send(c.tap(list, "Previous songs"));
    assert.equal(c.lists().length, 2);
    c.settled();
  });

test("when the new list is refused as well, it is tried once and the next command answers", async (t) => {
  const c = await chat(t, 20);
  await c.send(c.command("/songs"));
  const old = c.newest();
  c.refusals.set("editMessageText", EDIT_GONE).set("sendMessage", "Bad Request: refused");
  const before = c.calls.length;
  await c.send(c.tap(old, "More songs"));
  assert.deepEqual(c.calls.slice(before), ["editMessageText", "sendMessage"]);
  c.settled();
  c.refusals.clear();
  await c.send(c.command("/songs"));
  assert.equal(c.lists().at(-1), c.newest());
  assert.deepEqual([...c.pins], [c.newest()]);
});

test("the same command or tap delivered twice gives one new list", async (t) => {
  const c = await chat(t, 20);
  const start = c.command("/start");
  await c.deliver(start);
  await c.send(start);
  await c.send(start);
  assert.equal(c.lists().length, 1);
  c.refusals.set("editMessageText", EDIT_GONE);
  const tap = c.tap(c.newest(), "More songs");
  await c.send(tap);
  await c.send(tap);
  assert.equal(c.lists().length, 2);
  assert.equal(c.calls.filter((method) => method === "sendMessage").length, 2);
  c.settled();
});

test("a refused pin costs only the pin", async (t) => {
  const c = await chat(t);
  await c.send(c.command("/start"));
  c.refusals.set("pinChatMessage", "Bad Request: not enough rights to pin a message");
  await c.send(c.command("/songs"));
  assert.equal(c.lists().length, 2);
  assert.deepEqual([...c.pins], [], "the old list is not the one to go back to");
  await c.send(c.command("/help"));
  assert.match(c.messages.get(c.newest())!.text, /^Use \/songs/);
  c.refusals.clear();
  await c.send(c.command("/songs"));
  assert.deepEqual([...c.pins], [c.newest()]);
  c.settled();
});

test("an edit that arrives after a newer list does not take its place", async (t) => {
  const c = await chat(t, 20);
  await c.send(c.command("/songs"));
  const old = c.newest(), tap = c.tap(old, "More songs");
  // Both are worked on before either is sent.
  await c.deliver(c.command("/songs"));
  await c.deliver({ ...tap, update_id: 50 });
  for (const row of c.f.store.entries<string>("update-ready:")) await c.bot.processUpdate(row.value);
  await c.bot.tick();
  assert.deepEqual(c.lists().length, 2);
  const list = c.lists()[1]!;
  assert.deepEqual([...c.pins], [list]);
  await c.send({ ...c.command("/songs"), update_id: 51 });
  assert.deepEqual([...c.pins], [c.newest()]);
  c.settled();
});

test("a blocked bot stays quiet, and /start after it shows a new list", async (t) => {
  const c = await chat(t);
  await c.send(c.command("/start"));
  c.block(true);
  await c.send(c.command("/songs"));
  const refused = c.calls.length;
  await c.bot.tick();
  c.f.advance(3_600_000);
  await c.bot.tick();
  assert.equal(c.calls.length, refused);
  c.block(false);
  // The person deleted the chat together with the block.
  c.messages.clear();
  c.pins.clear();
  await c.send(c.command("/start"));
  assert.equal(c.lists().length, 1);
  assert.deepEqual([...c.pins], [c.newest()]);
});
