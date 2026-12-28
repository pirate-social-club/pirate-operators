// The host receives a generated fixture credential. Only the external Bot API
// is simulated here. The signed policy, proxy socket, storage and webhook are real.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

type Ingress = (path: string, init?: RequestInit) => Promise<Response>;
const apiOrigin = "https://telegram.paired.test";
const webhookPath = "/api/telegram/webhook";
const botId = 8342015672;
const username = "staging_lessons_bot";
const chatId = 5001;
const nextChat = 5002;
const fileId = "trial-answer";
const uniqueId = "trial-answer-1";
const filePath = "voice/trial-answer.ogg";
const sender = { id: botId, is_bot: true };
const now = () => Math.floor(Date.now() / 1000);

interface Exercise {
  postId: string;
  firstLine: string;
  voice: Uint8Array;
  // Count only speech requests containing this recording at the provider boundary.
  speechCalls(): number;
}
interface Button { text: string; callback_data?: string; url?: string }
interface Delivery {
  method: "sendMessage" | "pinChatMessage";
  chat: number;
  text: string;
  message: number;
  buttons: Button[];
  forceReply: boolean;
}

export function pairedTelegram(origin: string, stateRoot: string) {
  assert.match(origin, /^https:\/\/(?:community\.activation\.example|c-[0-9a-f]{40}\.hosted\.example)$/);
  const credential = String(botId) + ":" + randomBytes(30).toString("base64url");
  let webhookProof = "", webhookUrl = "";
  const registrations: string[] = [];
  const deliveries: Delivery[] = [];
  let exercise: Exercise | undefined;
  let lookups = 0, downloads = 0;
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    // Never include a request URL or body in diagnostics.
    if (url.origin !== apiOrigin || url.search || url.hash) return new Response(null, { status: 403 });
    if (request.method === "GET" && url.pathname === "/file/bot" + credential + "/" + filePath) {
      assert.ok(exercise && lookups > 0);
      downloads++;
      return new Response(new Uint8Array(exercise.voice), {
        headers: { "content-type": "audio/ogg", "content-length": String(exercise.voice.byteLength) },
      });
    }
    const prefix = "/bot" + credential + "/";
    if (!url.pathname.startsWith(prefix) || request.method !== "POST") return new Response(null, { status: 403 });
    const method = url.pathname.slice(prefix.length);
    const body = await request.json() as {
      url?: string; secret_token?: string; allowed_updates?: string[]; drop_pending_updates?: boolean;
      scope?: { type?: string }; commands?: Array<{ command?: string; description?: string }>;
      chat_id?: string | number; text?: string; message_id?: number; file_id?: string;
      reply_markup?: { inline_keyboard?: Button[][]; force_reply?: boolean; selective?: boolean };
    };
    const ok = (result: unknown) => Response.json({ ok: true, result });
    if (method === "getMe") {
      registrations.push(method);
      return ok({ id: botId, is_bot: true, username });
    }
    if (method === "getWebhookInfo") {
      registrations.push(method);
      return ok({ url: webhookUrl });
    }
    if (method === "setWebhook") {
      assert.equal(body.url, origin + webhookPath);
      assert.ok(body.secret_token && /^[a-zA-Z0-9_-]{20,256}$/.test(body.secret_token));
      assert.deepEqual(body.allowed_updates, ["message", "callback_query"]);
      assert.equal(body.drop_pending_updates, false);
      registrations.push(method);
      webhookProof = body.secret_token;
      webhookUrl = body.url;
      return ok(true);
    }
    if (method === "setMyCommands") {
      assert.deepEqual(body.scope, { type: "all_private_chats" });
      assert.deepEqual(
        body.commands?.map((entry) => entry.command),
        ["songs", "resume", "stop", "download", "history", "website", "help"],
      );
      registrations.push(method);
      return ok(true);
    }
    if (method === "getFile") {
      assert.ok(exercise && body.file_id === fileId);
      lookups++;
      return ok({ file_path: filePath, file_size: exercise.voice.byteLength, file_unique_id: uniqueId });
    }
    if (method === "sendMessage" || method === "pinChatMessage") {
      const message = method === "sendMessage" ? 700 + deliveries.length : Number(body.message_id);
      deliveries.push({
        method, chat: Number(body.chat_id), text: body.text ?? "", message,
        buttons: body.reply_markup?.inline_keyboard?.flat() ?? [],
        forceReply: body.reply_markup?.force_reply === true && body.reply_markup.selective === true,
      });
      return ok(method === "sendMessage" ? { message_id: message } : true);
    }
    return new Response(null, { status: 404 });
  };

  const message = (id: number, chat = chatId) => ({
    message_id: id, date: now(), chat: { id: chat, type: "private" }, from: { id: chat, is_bot: false },
  });
  const deliver = (call: Ingress, proof: string, update: unknown) => call(webhookPath, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": proof },
    body: JSON.stringify(update),
  });
  const replay: Array<{ update: unknown; callback?: string }> = [];
  async function accept(call: Ingress, update: unknown, callback?: string) {
    const reply = await deliver(call, webhookProof, update);
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), callback
      ? { method: "answerCallbackQuery", callback_query_id: callback }
      : { ok: true });
  }
  async function record(call: Ingress, update: unknown, callback?: string) {
    await accept(call, update, callback);
    replay.push({ update, callback });
  }
  async function waitForCount(count: number) {
    const deadline = Date.now() + 30_000;
    while (deliveries.length < count && Date.now() < deadline) await delay(100);
    assert.equal(deliveries.length, count, "Unexpected Telegram delivery count");
  }
  function sent(index: number, chat = chatId) {
    const row = deliveries[index]!;
    assert.equal(row.method, "sendMessage");
    assert.equal(row.chat, chat);
    return row;
  }
  function picker(index: number, chat: number, title: string) {
    const row = sent(index, chat);
    assert.ok(row.text.startsWith("Songs"));
    assert.deepEqual(row.buttons.map(button => button.text), [title]);
    const pin = deliveries[index + 1]!;
    assert.equal(pin.method, "pinChatMessage");
    assert.equal(pin.chat, row.chat);
    assert.equal(pin.message, row.message);
    return row;
  }
  function checkSpeech() {
    assert.equal(lookups, 1);
    assert.equal(downloads, 1);
    assert.equal(exercise?.speechCalls(), 1);
  }

  return {
    policy: {
      schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed",
      stateRoot: join(stateRoot, "telegram"), apiOrigin,
    } as const,
    transport,
    fixture: { credential, username },
    /** Connecting a bot makes no journal. Its first update does, and a copy needs one.
     * A chat begins with /start. Until then the bot only asks for it. */
    async firstUse(call: Ingress) {
      assert.equal(deliveries.length, 0);
      await accept(call, { update_id: 1001, message: { ...message(10), text: "/start" } });
      await waitForCount(2);
      // Only the song list is pinned, so this is not an error reply.
      const list = sent(0), pin = deliveries[1]!;
      assert.deepEqual([pin.method, pin.chat, pin.message], ["pinChatMessage", list.chat, list.message]);
      await accept(call, { update_id: 1002, message: { ...message(11), text: "/help" } });
      await waitForCount(3);
      assert.match(sent(2).text, /^Use \/songs to practise/);
    },
    async verify(call: Ingress, directory: string, title: string, input: Exercise) {
      assert.deepEqual(registrations, ["getMe", "getWebhookInfo", "setWebhook", "setMyCommands"]);
      assert.ok(webhookProof.length > 0);
      for (const file of ["bot-token.secret", "webhook-secret.secret", "bot-token-g1.secret", "webhook-secret-g1.secret"]) {
        const saved = await lstat(join(directory, "telegram-bot", file));
        assert.ok(saved.isFile());
        assert.equal(saved.mode & 0o777, 0o600);
      }
      assert.match(input.postId, /^0x[a-f0-9]{64}$/);
      assert.ok(input.voice.byteLength <= 524288);
      const ogg = Buffer.from(input.voice);
      assert.ok(ogg.subarray(0, 4).toString() === "OggS" && ogg.includes("OpusHead"));
      assert.equal(input.speechCalls(), 0);
      exercise = input;
      const start = { update_id: 1001, message: { ...message(10), text: "/start" } };
      assert.equal((await deliver(call, "rejected", start)).status, 401);
      assert.equal(deliveries.length, 0);
      await record(call, start);
      await waitForCount(2);
      const songs = picker(0, chatId, title);
      console.log(JSON.stringify({ event: "paired-telegram-picker", sends: 1, pins: 1 }));

      // Use the opaque callback and actual message ID returned by this bot.
      const data = songs.buttons[0]!.callback_data;
      assert.ok(data && /^[A-Za-z0-9_-]{43}$/.test(data));
      const callback = {
        id: "pick-1002", from: start.message.from, data,
        message: { message_id: songs.message, date: now(), chat: start.message.chat, from: sender },
      };
      await record(call, { update_id: 1002, callback_query: callback }, callback.id);
      await waitForCount(3);
      const prompt = sent(2);
      assert.equal(prompt.text, "Say it back with a voice message:\n" + input.firstLine);
      assert.ok(prompt.forceReply);

      await record(call, {
        update_id: 1003,
        message: {
          ...message(11),
          reply_to_message: { message_id: prompt.message, from: sender },
          voice: {
            file_id: fileId, file_unique_id: uniqueId, duration: 2,
            mime_type: "audio/ogg", file_size: input.voice.byteLength,
          },
        },
      });
      await waitForCount(5);
      assert.equal(sent(3).text, "Correct");
      const next = sent(4);
      assert.ok(next.forceReply && next.text.startsWith("Say it back with a voice message:\n") && next.text !== prompt.text);
      checkSpeech();

      // Match the selected post, even when two catalogue titles are identical.
      await record(call, { update_id: 1004, message: { ...message(12), text: "/website" } });
      await waitForCount(6);
      const website = sent(5);
      assert.deepEqual(website.buttons, [{ text: "Open song", url: origin + "/#song-" + input.postId }]);
      console.log(JSON.stringify({ event: "paired-telegram-voice", postId: input.postId, grade: "correct", downloads }));
      return website.buttons[0]!.url!;
    },
    async verifyRestart(call: Ingress, title: string) {
      assert.equal(replay.length, 4);
      assert.equal(deliveries.length, 6);
      for (const { update, callback } of replay) await accept(call, update, callback);
      assert.equal(deliveries.length, 6);

      // Fresh work after replay must resume at the next line and serve a
      // separate chat. Neither can be satisfied by an old duplicated delivery.
      await accept(call, { update_id: 1005, message: { ...message(13), text: "/resume" } });
      await waitForCount(7);
      assert.equal(sent(6).text, sent(4).text);
      assert.ok(sent(6).forceReply);
      await accept(call, { update_id: 1006, message: { ...message(11, nextChat), text: "/start" } });
      await waitForCount(9);
      picker(0, chatId, title);
      picker(7, nextChat, title);
      checkSpeech();
      assert.deepEqual(registrations, ["getMe", "getWebhookInfo", "setWebhook", "setMyCommands"]);
      console.log(JSON.stringify({ event: "paired-telegram-recovered", updates: 10, replays: 4, sends: 7, pins: 2, downloads }));
    },
  };
}
