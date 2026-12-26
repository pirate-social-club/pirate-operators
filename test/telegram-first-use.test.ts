// Ways Telegram first-use and command setup can fail:
// 1. Capitalized commands, /command@botname, or /start <word> are silently dropped instead of answered once.
// 2. Voice replies with parameterized or uppercase audio/ogg MIME types are silently dropped instead of graded.
// 3. Plain text, unknown commands, non-text messages, or unsupported voice MIME types in a private chat get
//    zero answer, or give the wrong help depending on whether a lesson is open.
// 4. The lesson prompt fails to tell the person to answer with a voice message (text or combined voice prompt).
// 5. Repeated Telegram webhook delivery produces a second answer, or double-counts the per-person limit.
// 6. Groups, channels, bots, forwarded messages, or wrong webhook secrets are answered instead of ignored/refused.
// 7. A flood of 100 plain texts causes 100 answers instead of stopping at the per-person fallback limit.
// 8. Setup omits setMyCommands for private chats, lists non-guest commands, or fails setup when setMyCommands fails.
import assert from "node:assert/strict";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWeb2TelegramSetup } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import { TELEGRAM_OPEN_MS } from "../packages/telegram/contracts.ts";
import type { TelegramNativeMessage } from "../packages/telegram/messages.ts";
import {
  UNSUPPORTED_REPLY_LIMIT,
  UNSUPPORTED_REPLY_WINDOW_MS,
} from "../services/telegram-bot.ts";
import { botFixture, voiceBytes } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const GUEST_HELP =
  "Use /songs to practise, /stop to end a lesson, or /download to save the current song.";
const OPEN_LESSON_HELP =
  "Reply to the lesson line with a voice message to answer.";
const PROMPT_PREFIX = "Say it back with a voice message:\n";

function privateMessage(
  updateId: number,
  extra: Readonly<Record<string, unknown>>,
  userId = Number(actor.userId),
) {
  return {
    update_id: updateId,
    message: {
      message_id: 2000 + updateId,
      chat: { id: userId, type: "private" },
      from: { id: userId, is_bot: false },
      ...extra,
    },
  };
}

function visibleReplies(
  entries: ReadonlyArray<{ message: TelegramNativeMessage; messageId: number }>,
) {
  return entries.filter(
    (entry) => entry.message.kind !== "pin" && entry.message.kind !== "unpin",
  );
}

async function pickFirstSong(
  f: Awaited<ReturnType<typeof botFixture>>,
  updateId: number,
) {
  const home = f.sent.findLast(
    (item) => item.message.kind === "text" && item.message.home,
  );
  assert.ok(home && home.message.kind === "text");
  const songButton = home.message.buttons!.flat().find((b) => b.data);
  assert.ok(songButton?.data);
  const res = await f.webhook({
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: Number(actor.userId) },
      data: songButton.data,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  });
  assert.equal(res.status, 200);
  await f.bot.tick();
}

test("commands in any case, @botname, /start deep-link word, and voice MIME parameters each get one answer", async (t) => {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);

  // /start with a deep-link word starts the chat and sends the Songs list once,
  // without retaining the deep-link payload in the receipt.
  let before = f.sent.length;
  const deepStart = privateMessage(101, { text: "/start welcome_2026" });
  assert.equal((await f.webhook(deepStart)).status, 200);
  await f.bot.tick();
  const deepReplies = visibleReplies(f.sent.slice(before));
  assert.equal(deepReplies.length, 1);
  assert.equal(deepReplies[0]!.message.kind, "text");
  assert.ok(deepReplies[0]!.message.text.startsWith("Songs"));
  assert.equal(
    JSON.stringify(
      f.store.get(`update:${actor.communityId}:${actor.botId}:101`),
    ).includes("welcome_2026"),
    false,
  );

  // Capitalized command and @botname variants each get exactly one answer.
  for (const [updateId, text, expectHome] of [
    [102, "/START@HarborBot ref-1", true],
    [103, "/Songs", true],
    [104, "/SONGS@harbor_bot", true],
    [105, "/Help", false],
    [106, "/HELP@HarborBot", false],
  ] as const) {
    before = f.sent.length;
    const res = await f.webhook(privateMessage(updateId, { text }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    await f.bot.tick();
    const replies = visibleReplies(f.sent.slice(before));
    assert.equal(replies.length, 1, `${text} must produce exactly one visible answer`);
    assert.equal(replies[0]!.message.kind, "text");
    if (expectHome) {
      assert.ok(replies[0]!.message.text.startsWith("Songs"), text);
    } else {
      assert.equal(replies[0]!.message.text, GUEST_HELP, text);
    }
  }

  // Pick a song and check the combined voice prompt caption asks for a voice message.
  before = f.sent.length;
  await pickFirstSong(f, 107);
  const promptReplies = visibleReplies(f.sent.slice(before));
  assert.equal(promptReplies.length, 1);
  const firstPrompt = promptReplies[0]!;
  assert.equal(firstPrompt.message.kind, "voice");
  assert.ok(firstPrompt.message.caption?.startsWith(PROMPT_PREFIX));
  assert.equal(firstPrompt.message.forceReply, true);

  // Voice replies with MIME parameters and uppercase audio/ogg are accepted and graded once.
  for (const [updateId, mimeType] of [
    [108, "audio/ogg; codecs=opus"],
    [109, "AUDIO/OGG; codecs=opus"],
    [110, "AUDIO/OGG"],
  ] as const) {
    const prompt = f.sent.findLast(
      (item) =>
        (item.message.kind === "text" || item.message.kind === "voice") &&
        item.message.promptKey,
    )!;
    const callsBefore = f.speechCalls();
    before = f.sent.length;
    const voiceUpdate = privateMessage(updateId, {
      reply_to_message: {
        message_id: prompt.messageId,
        from: { id: Number(actor.botId), is_bot: true },
      },
      voice: {
        file_id: `voice-${updateId}`,
        file_unique_id: `uniq-${updateId}`,
        duration: 3,
        file_size: voiceBytes.length,
        mime_type: mimeType,
      },
    });
    const res = await f.webhook(voiceUpdate);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    await f.bot.tick();
    assert.equal(f.speechCalls(), callsBefore + 1, `${mimeType} must reach speech grading`);
    const replies = visibleReplies(f.sent.slice(before));
    assert.equal(replies.length, 2, `${mimeType} must send verdict and next prompt`);
    assert.deepEqual(replies[0]!.message, { kind: "text", text: "Correct" });
    assert.equal(replies[1]!.message.kind, "voice");
    assert.ok(replies[1]!.message.caption?.startsWith(PROMPT_PREFIX));
  }
});

async function sendText(
  f: Awaited<ReturnType<typeof botFixture>>,
  updateId: number,
  text: string,
  userId = Number(actor.userId),
) {
  const res = await f.webhook(privateMessage(updateId, { text }, userId));
  assert.equal(res.status, 200);
  await f.bot.tick();
  return res;
}

test("text-only prompt also asks for a voice message", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await sendText(f, 1, "/start");
  const before = f.sent.length;
  await pickFirstSong(f, 2);
  const replies = visibleReplies(f.sent.slice(before));
  const textPrompt = replies.find((r) => r.message.kind === "text");
  assert.ok(textPrompt && textPrompt.message.kind === "text");
  assert.ok(textPrompt.message.text.startsWith(PROMPT_PREFIX));
});

test("private fallback messages get general help without an open lesson and voice help with one open", async (t) => {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  let nextId = 200;
  await sendText(f, nextId++, "/start");

  // Without an open lesson: plain text, unknown command, malformed command args, and sticker each get GUEST_HELP.
  for (const [payload, label] of [
    [{ text: "hello there" }, "plain text without lesson"],
    [{ text: "/menu" }, "unknown command"],
    [{ text: "/songs extra" }, "non-start command with arg"],
    [{ text: "/start one two" }, "/start with two words"],
    [
      { sticker: { file_id: "stk-1", file_unique_id: "stk-u1" } },
      "sticker without lesson",
    ],
  ] as const) {
    const before = f.sent.length;
    const res = await f.webhook(privateMessage(nextId++, payload));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    await f.bot.tick();
    const replies = visibleReplies(f.sent.slice(before));
    assert.equal(replies.length, 1, `${label} must get one reply`);
    assert.deepEqual(replies[0]!.message, { kind: "text", text: GUEST_HELP });
  }
  assert.equal(f.speechCalls(), 0);

  // Open a lesson: typed lyric line, unknown command, and non-ogg voice get OPEN_LESSON_HELP.
  await pickFirstSong(f, nextId++);
  const prompt = f.sent.findLast(
    (item) => item.message.kind === "voice" && item.message.promptKey,
  )!;
  for (const [payload, label] of [
    [
      {
        text: "I hear the waves calling me home",
        reply_to_message: {
          message_id: prompt.messageId,
          from: { id: Number(actor.botId), is_bot: true },
        },
      },
      "typed reply to lesson line",
    ],
    [{ text: "/skip" }, "unknown command during lesson"],
    [
      {
        reply_to_message: {
          message_id: prompt.messageId,
          from: { id: Number(actor.botId), is_bot: true },
        },
        voice: {
          file_id: "mp4-voice",
          file_unique_id: "mp4-uniq",
          duration: 3,
          file_size: voiceBytes.length,
          mime_type: "audio/mp4",
        },
      },
      "unsupported voice mime_type during lesson",
    ],
  ] as const) {
    const before = f.sent.length;
    const res = await f.webhook(privateMessage(nextId++, payload));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    await f.bot.tick();
    const replies = visibleReplies(f.sent.slice(before));
    assert.equal(replies.length, 1, `${label} must get one reply`);
    assert.deepEqual(replies[0]!.message, {
      kind: "text",
      text: OPEN_LESSON_HELP,
    });
  }
  assert.equal(f.speechCalls(), 0);

  // After /stop closes the lesson, plain text goes back to GUEST_HELP.
  await sendText(f, nextId++, "/stop");
  let before = f.sent.length;
  assert.equal(
    (await f.webhook(privateMessage(nextId++, { text: "still typing" }))).status,
    200,
  );
  await f.bot.tick();
  assert.deepEqual(
    visibleReplies(f.sent.slice(before)).map((r) => r.message),
    [{ kind: "text", text: GUEST_HELP }],
  );

  // After an open lesson expires past TELEGRAM_OPEN_MS, plain text gets GUEST_HELP.
  await sendText(f, nextId++, "/songs");
  await pickFirstSong(f, nextId++);
  f.advance(TELEGRAM_OPEN_MS + 1000);
  before = f.sent.length;
  assert.equal(
    (await f.webhook(privateMessage(nextId++, { text: "back after a month" }))).status,
    200,
  );
  await f.bot.tick();
  assert.deepEqual(
    visibleReplies(f.sent.slice(before)).map((r) => r.message),
    [{ kind: "text", text: GUEST_HELP }],
  );
});

test("repeated deliveries answer once and groups, channels, forwards, bots, and bad secrets stay silent or refused", async (t) => {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  await f.command("/start");

  // Duplicate delivery of plain text, capitalized command, and deep-link /start each answer once.
  for (const [updateId, text] of [
    [301, "hello twice"],
    [302, "/HELP@HarborBot"],
    [303, "/start promo_9"],
  ] as const) {
    const update = privateMessage(updateId, { text });
    const before = f.sent.length;
    const [r1, r2] = await Promise.all([f.webhook(update), f.webhook(update)]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    await f.bot.tick();
    assert.equal((await f.webhook(update)).status, 200);
    await f.bot.tick();
    assert.equal(
      visibleReplies(f.sent.slice(before)).length,
      1,
      `duplicate delivery of ${text} must send exactly one answer`,
    );
  }

  // Duplicate delivery of a parameterized-MIME voice message grades and answers once.
  await pickFirstSong(f, 304);
  const prompt = f.sent.findLast(
    (item) => item.message.kind === "voice" && item.message.promptKey,
  )!;
  const dupVoice = privateMessage(305, {
    reply_to_message: {
      message_id: prompt.messageId,
      from: { id: Number(actor.botId), is_bot: true },
    },
    voice: {
      file_id: "dup-voice-ogg",
      file_unique_id: "dup-uniq-ogg",
      duration: 2,
      file_size: voiceBytes.length,
      mime_type: "audio/ogg; codecs=opus",
    },
  });
  const beforeVoice = f.sent.length;
  await Promise.all([f.webhook(dupVoice), f.webhook(dupVoice)]);
  await f.bot.tick();
  assert.equal((await f.webhook(dupVoice)).status, 200);
  await f.bot.tick();
  assert.equal(f.speechCalls(), 1);
  assert.equal(visibleReplies(f.sent.slice(beforeVoice)).length, 2);

  // Wrong webhook secret fails closed with 403 before parsing.
  const badSecret = await f.webhook(
    privateMessage(306, { text: "unauthorized text" }),
    "wrong-secret",
  );
  assert.equal(badSecret.status, 403);

  // Groups, supergroups, channels, bot senders, sender/chat mismatches, and forwards stay silent.
  const silentCountBefore = f.sent.length;
  for (const [label, payload, expectedIgnored] of [
    [
      "group text",
      {
        update_id: 310,
        message: {
          message_id: 310,
          chat: { id: -100555, type: "group" },
          from: { id: Number(actor.userId), is_bot: false },
          text: "hello group",
        },
      },
      "telegram_private_chat_required",
    ],
    [
      "supergroup command",
      {
        update_id: 311,
        message: {
          message_id: 311,
          chat: { id: -100666, type: "supergroup" },
          from: { id: Number(actor.userId), is_bot: false },
          text: "/songs@HarborBot",
        },
      },
      "telegram_private_chat_required",
    ],
    [
      "channel post",
      {
        update_id: 312,
        channel_post: {
          message_id: 312,
          chat: { id: -100777, type: "channel" },
          text: "channel message",
        },
      },
      "telegram_update_unsupported",
    ],
    [
      "channel message",
      {
        update_id: 313,
        message: {
          message_id: 313,
          chat: { id: -100778, type: "channel" },
          from: { id: Number(actor.userId), is_bot: false },
          text: "channel text",
        },
      },
      "telegram_private_chat_required",
    ],
    [
      "bot sender",
      {
        update_id: 314,
        message: {
          message_id: 314,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId), is_bot: true },
          text: "from a bot",
        },
      },
      "telegram_private_chat_required",
    ],
    [
      "sender mismatch",
      {
        update_id: 315,
        message: {
          message_id: 315,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: 999999, is_bot: false },
          text: "wrong sender",
        },
      },
      "telegram_private_chat_required",
    ],
    [
      "forwarded text",
      {
        update_id: 316,
        message: {
          message_id: 316,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId), is_bot: false },
          forward_origin: { type: "user" },
          text: "forwarded line",
        },
      },
      "telegram_forwarded_message_refused",
    ],
  ] as const) {
    const res = await f.webhook(payload);
    assert.equal(res.status, 200, label);
    assert.deepEqual(await res.json(), { ok: true, ignored: expectedIgnored }, label);
  }
  await f.bot.tick();
  assert.equal(f.sent.length, silentCountBefore);
});

test("100 plain texts from one person stop at the per-person fallback limit without blocking other users or commands", async (t) => {
  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  await f.command("/start");

  // Start a second person's private chat as well.
  const otherUser = Number(actor.userId) + 1;
  assert.equal(
    (await f.webhook(privateMessage(400, { text: "/start" }, otherUser))).status,
    200,
  );
  await f.bot.tick();

  const beforeFlood = f.sent.length;
  let rateLimited = 0;
  for (let i = 0; i < 100; i++) {
    const res = await f.webhook(
      privateMessage(500 + i, { text: `spam text ${i}` }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean; ignored?: string };
    assert.equal(body.ok, true);
    if (body.ignored === "telegram_reply_rate_limited") rateLimited++;
  }
  assert.equal(rateLimited, 100 - UNSUPPORTED_REPLY_LIMIT);

  // Re-delivering an already-accepted update neither duplicates the reply nor fails.
  assert.equal(
    (await f.webhook(privateMessage(500, { text: "spam text 0" }))).status,
    200,
  );

  for (let i = 0; i < 6; i++) await f.bot.tick();
  const floodReplies = visibleReplies(f.sent.slice(beforeFlood));
  assert.equal(floodReplies.length, UNSUPPORTED_REPLY_LIMIT);
  assert.ok(
    floodReplies.every(
      (r) => r.message.kind === "text" && r.message.text === GUEST_HELP,
    ),
  );

  // Another person still gets an answer while the first person is rate-limited.
  const beforeOther = f.sent.length;
  const otherRes = await f.webhook(
    privateMessage(700, { text: "hello from another person" }, otherUser),
  );
  assert.equal(otherRes.status, 200);
  assert.deepEqual(await otherRes.json(), { ok: true });
  await f.bot.tick();
  assert.deepEqual(
    visibleReplies(f.sent.slice(beforeOther)).map((r) => r.message),
    [{ kind: "text", text: GUEST_HELP }],
  );

  // Valid commands still work for the rate-limited person.
  const beforeCommand = f.sent.length;
  assert.equal((await f.webhook(privateMessage(701, { text: "/songs" }))).status, 200);
  await f.bot.tick();
  const songReplies = visibleReplies(f.sent.slice(beforeCommand));
  assert.equal(songReplies.length, 1);
  assert.equal(songReplies[0]!.message.kind, "text");
  assert.ok(songReplies[0]!.message.text.startsWith("Songs"));

  // Once the rate-limit window passes, the person gets help answers again.
  f.advance(UNSUPPORTED_REPLY_WINDOW_MS + 1000);
  const beforeAfterWindow = f.sent.length;
  const afterWindow = await f.webhook(
    privateMessage(702, { text: "hello after window" }),
  );
  assert.equal(afterWindow.status, 200);
  assert.deepEqual(await afterWindow.json(), { ok: true });
  await f.bot.tick();
  assert.deepEqual(
    visibleReplies(f.sent.slice(beforeAfterWindow)).map((r) => r.message),
    [{ kind: "text", text: GUEST_HELP }],
  );
});

test("setup calls setMyCommands for private chats with guest commands after setWebhook, and never fails when setMyCommands fails", async (t) => {
  const bot1Token = "9121969577:FixtureSetupBotOne_0123456789abcdef";
  const bot2Token = "9221969588:FixtureSetupBotTwo_0123456789abcdef";
  const origin = "https://community.example";

  const makeHarness = async (
    setMyCommandsMode: "ok" | "http-503" | "throw",
    failWebhookOnce = false,
  ) => {
    const dir = await mkdtemp(join(tmpdir(), "pirate-tg-setup-commands-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls: Array<{
      method: string;
      botId: string;
      body: Record<string, unknown>;
    }> = [];
    const webhooks = new Map<string, string>();
    let webhookFailuresRemaining = failWebhookOnce ? 1 : 0;
    const transport: typeof fetch = async (input, init) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
      assert.ok(match);
      const [, token, method] = match;
      const botId = token!.split(":")[0]!;
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : {};
      calls.push({ method: method!, botId, body });
      if (method === "getMe") {
        const username =
          botId === "9121969577" ? "harborlightsbot" : "harbornightsbot";
        return Response.json({
          ok: true,
          result: { id: Number(botId), is_bot: true, username },
        });
      }
      if (method === "getWebhookInfo") {
        return Response.json({
          ok: true,
          result: { url: webhooks.get(botId) ?? "" },
        });
      }
      if (method === "setWebhook") {
        if (webhookFailuresRemaining > 0) {
          webhookFailuresRemaining--;
          return Response.json({ ok: false, error_code: 503 }, { status: 503 });
        }
        if (typeof body.url === "string") webhooks.set(botId, body.url);
        return Response.json({ ok: true, result: true });
      }
      if (method === "setMyCommands") {
        if (setMyCommandsMode === "throw") {
          throw new Error("simulated network failure on setMyCommands");
        }
        if (setMyCommandsMode === "http-503") {
          return Response.json({ ok: false, error_code: 503 }, { status: 503 });
        }
        return Response.json({ ok: true, result: true });
      }
      if (method === "deleteWebhook") {
        webhooks.delete(botId);
        return Response.json({ ok: true, result: true });
      }
      return new Response("unknown", { status: 404 });
    };
    const setup = await createWeb2TelegramSetup({ directory: dir, transport });
    return { dir, calls, setup };
  };

  // 1. Happy path: setMyCommands runs right after setWebhook with private scope and guest commands only.
  const ok = await makeHarness("ok", true);
  const unconfirmed = await ok.setup.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "a".repeat(32), baseGeneration: 0 },
    { origin },
  );
  assert.equal(unconfirmed.state, "unconfirmed");
  assert.equal(
    ok.calls.some((c) => c.method === "setMyCommands"),
    false,
    "setMyCommands must not run before setWebhook succeeds",
  );
  const recovered = await ok.setup.act(
    "telegram-check",
    { requestId: "a".repeat(32) },
    { origin },
  );
  assert.equal(recovered.state, "connected");
  assert.deepEqual(
    ok.calls.map((c) => c.method),
    ["getMe", "getWebhookInfo", "setWebhook", "getWebhookInfo", "setWebhook", "setMyCommands"],
  );
  const setCmd = ok.calls.find((c) => c.method === "setMyCommands")!;
  assert.deepEqual(setCmd.body.scope, { type: "all_private_chats" });
  const commands = setCmd.body.commands as Array<{
    command: string;
    description: string;
  }>;
  assert.deepEqual(
    commands.map((c) => c.command),
    ["songs", "resume", "stop", "download", "history", "website", "help"],
  );
  for (const entry of commands) {
    assert.ok(entry.description.length > 0 && entry.description.length <= 256);
    assert.equal(/pirate/i.test(entry.description), false);
  }

  // 2. Failing setMyCommands (HTTP 503 and thrown network error) never fails setup or replacement cleanup.
  for (const mode of ["http-503", "throw"] as const) {
    const failing = await makeHarness(mode);
    const first = await failing.setup.act(
      "telegram-connect",
      { botToken: bot1Token, requestId: "b".repeat(32), baseGeneration: 0 },
      { origin },
    );
    assert.equal(first.state, "connected", `connect must succeed under setMyCommands ${mode}`);
    assert.equal((await failing.setup.read()).state, "connected");
    assert.equal((await lstat(failing.setup.tokenPath)).mode & 0o777, 0o600);
    assert.equal(
      (await readFile(failing.setup.tokenPath, "utf8")).trim(),
      bot1Token,
    );

    const replaced = await failing.setup.act(
      "telegram-connect",
      { botToken: bot2Token, requestId: "c".repeat(32), baseGeneration: 1 },
      { origin },
    );
    assert.equal(replaced.state, "connected", `replacement must succeed under setMyCommands ${mode}`);
    assert.equal(
      failing.calls.some((c) => c.method === "deleteWebhook" && c.botId === "9121969577"),
      true,
      `prior webhook cleanup must still run under setMyCommands ${mode}`,
    );
  }
});

test("connecting checks existing webhook ownership, supports explicit takeover, and disconnecting or replacing never deletes another site's webhook", async (t) => {
  const bot1Id = "9121969577";
  const bot2Id = "9221969588";
  const bot1Token = `${bot1Id}:FixtureOwnershipBotOne_0123456789abc`;
  const bot2Token = `${bot2Id}:FixtureOwnershipBotTwo_0123456789abc`;
  const originA = "https://site-a.example";
  const originB = "https://site-b.example";
  const dirA = await mkdtemp(join(tmpdir(), "pirate-tg-owner-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "pirate-tg-owner-b-"));
  t.after(() => rm(dirA, { recursive: true, force: true }));
  t.after(() => rm(dirB, { recursive: true, force: true }));

  const webhooks = new Map<string, string>();
  const calls: Array<{ method: string; botId: string }> = [];
  let webhookInfoUnavailable = false;
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(url.pathname);
    assert.ok(match);
    const [, token, method] = match;
    const botId = token!.split(":")[0]!;
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : {};
    calls.push({ method: method!, botId });
    if (method === "getMe") {
      return Response.json({
        ok: true,
        result: {
          id: Number(botId),
          is_bot: true,
          username: botId === bot1Id ? "harborlightsbot" : "harbornightsbot",
        },
      });
    }
    if (method === "getWebhookInfo") {
      if (webhookInfoUnavailable)
        return Response.json({ ok: false, error_code: 503 }, { status: 503 });
      return Response.json({
        ok: true,
        result: { url: webhooks.get(botId) ?? "" },
      });
    }
    if (method === "setWebhook") {
      webhooks.set(botId, String(body.url ?? ""));
      return Response.json({ ok: true, result: true });
    }
    if (method === "setMyCommands") {
      return Response.json({ ok: true, result: true });
    }
    if (method === "deleteWebhook") {
      webhooks.delete(botId);
      return Response.json({ ok: true, result: true });
    }
    return new Response("unknown", { status: 404 });
  };

  const setupA = await createWeb2TelegramSetup({ directory: dirA, transport });
  const setupB = await createWeb2TelegramSetup({ directory: dirB, transport });

  // 1. Site A connects bot 1.
  const connA = await setupA.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "1".repeat(32), baseGeneration: 0 },
    { origin: originA },
  );
  assert.equal(connA.state, "connected");
  assert.equal(webhooks.get(bot1Id), `${originA}/api/telegram/webhook`);

  // 2. Site B is refused without takeOver, saves nothing, and leaves site A's webhook intact.
  const callsBeforeB = calls.length;
  const refusedB = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "2".repeat(32), baseGeneration: 0 },
    { origin: originB },
  );
  assert.deepEqual(refusedB, {
    action: "telegram-connect",
    state: "in-use",
    botId: bot1Id,
    username: "@harborlightsbot",
    otherWebhook: "site-a.example",
  });
  assert.equal((await setupB.read()).state, "disconnected");
  assert.equal(webhooks.get(bot1Id), `${originA}/api/telegram/webhook`);
  assert.equal(
    calls.slice(callsBeforeB).some((c) => c.method === "setWebhook"),
    false,
  );

  // Query strings on a foreign webhook URL are never echoed back.
  webhooks.set(bot1Id, "https://foreign.example/hook?token=DO_NOT_LEAK");
  const redacted = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "3".repeat(32), baseGeneration: 0 },
    { origin: originB },
  );
  assert.ok(redacted.action === "telegram-connect" && redacted.state === "in-use");
  assert.equal(redacted.otherWebhook, "foreign.example");
  assert.equal(JSON.stringify(redacted).includes("DO_NOT_LEAK"), false);
  webhooks.set(bot1Id, `${originA}/api/telegram/webhook`);

  // Failing getWebhookInfo fails closed without calling setWebhook.
  webhookInfoUnavailable = true;
  const unavailableB = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "4".repeat(32), baseGeneration: 0 },
    { origin: originB },
  );
  assert.deepEqual(unavailableB, { action: "telegram-connect", state: "unavailable" });
  assert.equal(webhooks.get(bot1Id), `${originA}/api/telegram/webhook`);
  webhookInfoUnavailable = false;

  // 3. Site B explicitly takes over (e.g., old site is gone).
  const takenOver = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "5".repeat(32), baseGeneration: 0, takeOver: true },
    { origin: originB },
  );
  assert.equal(takenOver.state, "connected");
  assert.equal(webhooks.get(bot1Id), `${originB}/api/telegram/webhook`);

  // Same-site reconnect on B succeeds without takeOver.
  const sameSite = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "6".repeat(32), baseGeneration: 1 },
    { origin: originB },
  );
  assert.equal(sameSite.state, "connected");

  // 4. Site A disconnects: sees bot 1 now belongs to site B, skips deleteWebhook,
  //    cleans up locally, and leaves site B's live webhook untouched.
  const deletesBeforeDisconnect = calls.filter((c) => c.method === "deleteWebhook").length;
  const discA = await setupA.act(
    "telegram-disconnect",
    { baseGeneration: 1 },
    { origin: originA },
  );
  assert.deepEqual(discA, {
    action: "telegram-disconnect",
    state: "disconnected",
    generation: 1,
    webhookDeleted: false,
  });
  assert.equal(
    calls.filter((c) => c.method === "deleteWebhook").length,
    deletesBeforeDisconnect,
    "disconnecting A must not call deleteWebhook on B's bot",
  );
  assert.equal(webhooks.get(bot1Id), `${originB}/api/telegram/webhook`);
  await assert.rejects(lstat(setupA.tokenPath), /ENOENT/);

  // 5. Site A connects bot 1 again via takeOver, then B takes it back, then A replaces
  //    with bot 2: A must not delete B's live webhook on bot 1.
  const retakeA = await setupA.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "7".repeat(32), baseGeneration: 1, takeOver: true },
    { origin: originA },
  );
  assert.equal(retakeA.state, "connected");
  const retakeB = await setupB.act(
    "telegram-connect",
    { botToken: bot1Token, requestId: "8".repeat(32), baseGeneration: 2, takeOver: true },
    { origin: originB },
  );
  assert.equal(retakeB.state, "connected");
  assert.equal(webhooks.get(bot1Id), `${originB}/api/telegram/webhook`);

  const deletesBeforeReplace = calls.filter((c) => c.method === "deleteWebhook").length;
  const replaceA = await setupA.act(
    "telegram-connect",
    { botToken: bot2Token, requestId: "9".repeat(32), baseGeneration: 2 },
    { origin: originA },
  );
  assert.ok(replaceA.action === "telegram-connect" && replaceA.state === "connected");
  assert.equal(replaceA.cleanupPending, false);
  assert.equal(
    calls.filter((c) => c.method === "deleteWebhook").length,
    deletesBeforeReplace,
    "replacing bot 1 on A must not call deleteWebhook on B's live webhook",
  );
  assert.equal(webhooks.get(bot1Id), `${originB}/api/telegram/webhook`);
  assert.equal(webhooks.get(bot2Id), `${originA}/api/telegram/webhook`);
});
