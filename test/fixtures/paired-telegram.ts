// The host receives a generated fixture credential. Only the external Bot API
// is simulated. The signed policy, proxy socket, storage and webhook are real.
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

export function pairedTelegram(origin: string, stateRoot: string) {
  assert.match(origin, /^https:\/\/(?:community\.activation\.example|c-[0-9a-f]{40}\.hosted\.example)$/);
  const credential = String(botId) + ":" + randomBytes(30).toString("base64url");
  let webhookProof = "";
  const registrations: string[] = [];
  const deliveries: Array<{method: string; chat: number; text: string; titles: string[]; message: number}> = [];
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    // Never include a request URL or body in diagnostics.
    if (url.origin !== apiOrigin || !url.pathname.startsWith("/bot" + credential + "/") ||
        request.method !== "POST" || url.search || url.hash) return new Response(null, { status: 403 });
    const method = url.pathname.slice(("/bot" + credential + "/").length);
    const body = await request.json() as {
      url?: string; secret_token?: string; allowed_updates?: string[]; drop_pending_updates?: boolean;
      chat_id?: string | number; text?: string; message_id?: number;
      reply_markup?: { inline_keyboard: Array<Array<{ text: string }>> };
    };
    const ok = (result: unknown) => Response.json({ ok: true, result });
    if (method === "getMe") {
      registrations.push(method);
      return ok({ id: botId, is_bot: true, username });
    }
    if (method === "setWebhook") {
      assert.equal(body.url, origin + webhookPath);
      assert.ok(body.secret_token && /^[a-zA-Z0-9_-]{20,256}$/.test(body.secret_token));
      assert.deepEqual(body.allowed_updates, ["message", "callback_query"]);
      assert.equal(body.drop_pending_updates, false);
      registrations.push(method);
      webhookProof = body.secret_token;
      return ok(true);
    }
    if (method === "sendMessage" || method === "pinChatMessage") {
      const message = method === "sendMessage" ? 700 + deliveries.length : Number(body.message_id);
      deliveries.push({
        method, chat: Number(body.chat_id), text: body.text ?? "", message,
        titles: body.reply_markup?.inline_keyboard.flat().map((button) => button.text) ?? [],
      });
      return ok(method === "sendMessage" ? { message_id: message } : true);
    }
    return new Response(null, { status: 404 });
  };

  const start = {
    update_id: 1001,
    message: {
      message_id: 10, date: Math.floor(Date.now() / 1000),
      chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false }, text: "/start",
    },
  };
  const deliver = (call: Ingress, proof: string, update = start) => call(webhookPath, {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": proof },
    body: JSON.stringify(update),
  });
  const check = async (count: number, title: string) => {
    const deadline = Date.now() + 30_000;
    while (deliveries.length < count * 2 && Date.now() < deadline) await delay(100);
    assert.equal(deliveries.length, count * 2);
    for (let i = 0; i < count; i++) {
      const picker = deliveries[2 * i]!;
      const pin = deliveries[2 * i + 1]!;
      assert.equal(picker.method, "sendMessage");
      assert.equal(picker.chat, i === 0 ? chatId : nextChat);
      assert.ok(picker.text.startsWith("Songs"));
      assert.deepEqual(picker.titles, [title]);
      assert.equal(pin.method, "pinChatMessage");
      assert.equal(pin.chat, picker.chat);
      assert.equal(pin.message, picker.message);
    }
  };
  return {
    policy: {
      schema: "pirate.web2-telegram-policy/1", enabled: true, mode: "wizard-managed",
      stateRoot: join(stateRoot, "telegram"), apiOrigin,
    } as const,
    transport,
    fixture: { credential, username },
    async verify(call: Ingress, directory: string, title: string) {
      assert.deepEqual(registrations, ["getMe", "setWebhook"]);
      assert.ok(webhookProof.length > 0);
      for (const file of ["bot-token.secret", "webhook-secret.secret", "bot-token-g1.secret", "webhook-secret-g1.secret"]) {
        const saved = await lstat(join(directory, "telegram-bot", file));
        assert.ok(saved.isFile());
        assert.equal(saved.mode & 0o777, 0o600);
      }
      assert.equal((await deliver(call, "rejected")).status, 401);
      assert.equal(deliveries.length, 0);
      start.message.date = Math.floor(Date.now() / 1000);
      assert.equal((await deliver(call, webhookProof)).status, 200);
      await check(1, title);
      console.log(JSON.stringify({ event: "paired-telegram-picker", sends: 1, pins: 1 }));
    },
    async verifyRestart(call: Ingress, title: string) {
      assert.equal((await deliver(call, webhookProof)).status, 200);
      // A response for another chat cannot be a duplicate of the replayed
      // request. Check the recipient and its pinned message, then the totals.
      const later = {
        ...start, update_id: 1002,
        message: {
          ...start.message, message_id: 11, date: Math.floor(Date.now() / 1000),
          chat: { id: nextChat, type: "private" }, from: { id: nextChat, is_bot: false },
        },
      };
      assert.equal((await deliver(call, webhookProof, later)).status, 200);
      await check(2, title);
      assert.deepEqual(registrations, ["getMe", "setWebhook"]);
      console.log(JSON.stringify({ event: "paired-telegram-recovered", updates: 3, sends: 2, pins: 2 }));
    },
  };
}
