import { test } from "node:test";
import assert from "node:assert/strict";
import { actorKey, TelegramError, type ChatActor } from "../packages/telegram/contracts.ts";
import {
  TelegramDeliveryError,
  type TelegramDeliveryPort,
  type TelegramNativeMessage,
} from "../packages/telegram/messages.ts";
import { telegramApi } from "../services/telegram-api.ts";
import {
  TelegramBot,
  type UpdateReceipt,
} from "../services/telegram-bot.ts";
import {
  TelegramOutbox,
  type TelegramOutbound,
} from "../services/telegram-outbox.ts";
import { telegramRuntime } from "../services/telegram-runtime.ts";
import { transitionKey } from "../services/telegram-transition-store.ts";
import type { TelegramTransition } from "../packages/telegram/transitions.ts";
import { account, actor } from "./telegram-fixture.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { barrier, connect } from "./telegram-repair1-fixture.ts";
import { managedFixture } from "./telegram-managed-fixture.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";

const botToken = `${actor.botId}:local_fixture_bot_token_123456789`;
const apiConfig = {
  botId: actor.botId,
  botToken,
  communityOrigin: "https://community.example",
  scope: {
    communityId: actor.communityId,
    botId: actor.botId,
    generation: actor.generation,
  },
};

function chatActor(id: number): ChatActor {
  return {
    ...actor,
    userId: String(id),
    chatId: String(id),
  };
}

test("defect 1A: a delivery that stays unknown is repeated a few times, then ends without wedging the chat", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const calls: Array<{ method: string; text?: string }> = [];
  const api = telegramApi(apiConfig, (async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { text?: string })
        : {};
    calls.push({ method, text: body.text });
    if (body.text === "Home") {
      return new Response("upstream bad gateway", { status: 502 });
    }
    return Response.json({
      ok: true,
      result: { message_id: 500 + calls.length },
    });
  }) as typeof fetch);

  assert.equal(api.recover, undefined);
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "home-1", { kind: "text", text: "Home", home: true });
  outbox.enqueue(actor, "home-1:pin", { kind: "pin", targetEffect: "home-1" });
  outbox.enqueue(actor, "msg-2", { kind: "text", text: "Follow-up prompt" });

  for (const pause of [5_000, 30_000, 120_000]) {
    await outbox.drain(actor);
    const { nextAt } = f.store.get<TelegramOutbound>(
      `outbox:${actorKey(actor)}:0000000000000001`,
    )!;
    assert.equal(nextAt - f.now(), pause);
    f.advance(pause);
  }
  await outbox.drain(actor);
  await outbox.drain(actor);

  // Four tries, pin cancelled without hitting API, follow-up message
  // delivered cleanly, and outbox-ready cleared.
  assert.deepEqual(calls, [
    ...Array.from({ length: 4 }, () => ({ method: "sendMessage", text: "Home" })),
    { method: "sendMessage", text: "Follow-up prompt" },
  ]);
  assert.equal(f.store.entries("outbox-ready:").length, 0);

  const rows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(rows.length, 3);
  assert.equal(rows[0]!.state, "unknown");
  assert.equal(rows[0]!.unrecoverable, true);
  assert.equal(typeof rows[0]!.escalatedAt, "number");
  assert.equal(rows[0]!.tries, 4);
  assert.equal(rows[1]!.state, "cancelled");
  assert.equal(rows[2]!.state, "sent");

  const escalated = f.store.entries(`outbox-escalated:${actorKey(actor)}:`);
  assert.equal(escalated.length, 1);
});

test("defect 1A (crash recovery): a reply cut off by a restart is sent again before the messages after it", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const sentTexts: string[] = [];
  const api = telegramApi(apiConfig, (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as { text?: string };
    if (body.text) sentTexts.push(body.text);
    return Response.json({ ok: true, result: { message_id: 601 } });
  }) as typeof fetch);
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "crashed-1", { kind: "text", text: "Lost reply" });
  outbox.enqueue(actor, "after-crash-2", { kind: "text", text: "Delivered after restart" });

  const firstKey = `outbox:${actorKey(actor)}:0000000000000001`;
  const row1 = f.store.get<TelegramOutbound>(firstKey)!;
  f.store.set(firstKey, { ...row1, state: "sending", tries: 1 });

  await outbox.drain(actor);
  assert.deepEqual(sentTexts, ["Lost reply", "Delivered after restart"]);
  assert.equal(f.store.get<TelegramOutbound>(firstKey)?.state, "sent");
  assert.equal(f.store.entries("outbox-ready:").length, 0);
});

test("defect 1B: telegramRuntime schedules earliest due nextAt/retryAt instead of a 1-second alarm storm", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const api = telegramApi(apiConfig, (async () =>
    Response.json(
      {
        ok: false,
        error_code: 429,
        description: "Too Many Requests",
        parameters: { retry_after: 60 },
      },
      { status: 429 },
    )) as typeof fetch);
  const outbox = new TelegramOutbox(f.grants, api);
  const bot = new TelegramBot({ ...f.botOptions, outbox });
  outbox.enqueue(actor, "rate-limited-1", { kind: "text", text: "Hello" });

  const alarms: number[] = [];
  const runtime = telegramRuntime(
    bot,
    async (at) => {
      alarms.push(at);
    },
    f.now,
  );

  await runtime.tick();
  const afterFirstTick = alarms.at(-1)!;
  assert.ok(
    afterFirstTick >= f.now() + 60_000,
    `expected alarm at or after 60s retry_after (${f.now() + 60_000}), got ${afterFirstTick} (delta ${afterFirstTick - f.now()}ms)`,
  );

  // Subsequent tick while everything is still in the future must NOT arm +1000ms or +15_000ms.
  alarms.length = 0;
  f.advance(5_000);
  await runtime.tick();
  assert.ok(alarms.length > 0);
  for (const at of alarms) {
    assert.ok(
      at >= f.now() + 55_000,
      `expected future-only tick alarms >= ${f.now() + 55_000}, got ${at} (delta ${at - f.now()}ms)`,
    );
  }

  // Add a second chat with an earlier due time (+10s): runtime must pick the earliest due time!
  const chat2 = chatActor(90002);
  f.grants.start(chat2);
  outbox.enqueue(chat2, "sooner-1", { kind: "text", text: "Sooner" });
  const chat2Key = `outbox:${actorKey(chat2)}:0000000000000001`;
  const chat2Row = f.store.get<TelegramOutbound>(chat2Key)!;
  f.store.set(chat2Key, { ...chat2Row, nextAt: f.now() + 10_000 });

  alarms.length = 0;
  await runtime.tick();
  assert.equal(alarms.at(-1), f.now() + 10_000);

  // Far-future nextAt is cleanly capped at +3600_000ms.
  f.store.delete(`outbox-ready:${actorKey(actor)}`);
  f.store.set(chat2Key, { ...chat2Row, nextAt: f.now() + 86_400_000 });
  alarms.length = 0;
  await runtime.tick();
  assert.equal(alarms.at(-1), f.now() + 3600_000);

  // A 502 is tried again later, and the last one clears outbox-ready and schedules no follow-up alarm in finally.
  f.store.delete(`outbox-ready:${actorKey(chat2)}`);
  const api502 = telegramApi(apiConfig, (async () =>
    new Response("bad gateway", { status: 502 })) as typeof fetch);
  const outbox502 = new TelegramOutbox(f.grants, api502);
  const bot502 = new TelegramBot({ ...f.botOptions, outbox: outbox502 });
  const chat3 = chatActor(90003);
  f.grants.start(chat3);
  outbox502.enqueue(chat3, "single-502", { kind: "text", text: "One shot" });
  alarms.length = 0;
  const runtime502 = telegramRuntime(
    bot502,
    async (at) => {
      alarms.push(at);
    },
    f.now,
  );
  await runtime502.tick();
  assert.deepEqual(alarms, [f.now() + 15_000, f.now() + 5_000]);
  for (const pause of [5_000, 30_000, 120_000]) {
    alarms.length = 0;
    f.advance(pause);
    await runtime502.tick();
  }
  // Only the pre-tick recovery arm (+15_000) fired; finally saw zero pending work and scheduled nothing.
  assert.deepEqual(alarms, [f.now() + 15_000]);
  assert.equal(f.store.entries("outbox-ready:").length, 0);
});

test("defect 2: HTTP 429 honors retry_after with higher retry budget while 400/404/413 cancel immediately and 401 escalates auth fault", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  // 2a. 429 survives 5 consecutive rate limits and succeeds on attempt 6.
  let rateLimitAttempts = 0;
  const api429 = telegramApi(apiConfig, (async () => {
    rateLimitAttempts++;
    if (rateLimitAttempts <= 5) {
      return Response.json(
        {
          ok: false,
          error_code: 429,
          description: `rate limited ${botToken}`,
          parameters: { retry_after: 5 },
        },
        { status: 429 },
      );
    }
    return Response.json({ ok: true, result: { message_id: 777 } });
  }) as typeof fetch);

  const outbox429 = new TelegramOutbox(f.grants, api429);
  outbox429.enqueue(actor, "rl-msg", { kind: "text", text: "Persist through 429" });
  for (let i = 0; i < 6; i++) {
    await outbox429.drain(actor);
    const row = f.store.get<TelegramOutbound>(`outbox:${actorKey(actor)}:0000000000000001`)!;
    if (i < 5) {
      assert.equal(row.state, "pending", `attempt ${i + 1} should remain pending after 429`);
      assert.ok(row.nextAt >= f.now() + 5_000, "429 must honor retry_after");
      f.advance(row.nextAt - f.now());
    } else {
      assert.equal(row.state, "sent");
      assert.equal(row.messageId, 777);
      assert.equal(row.tries, 6);
    }
  }
  assert.equal(rateLimitAttempts, 6);
  assert.equal(f.store.entries("outbox-ready:").length, 0);

  // 2a-exhausted. 8 consecutive HTTP 429s exhaust retry budget cleanly and clear outbox-ready.
  const c429Max = chatActor(80429);
  f.grants.start(c429Max);
  let max429Attempts = 0;
  const api429Always = telegramApi(apiConfig, (async () => {
    max429Attempts++;
    return Response.json(
      { ok: false, error_code: 429, parameters: { retry_after: 2 } },
      { status: 429 },
    );
  }) as typeof fetch);
  const outbox429Max = new TelegramOutbox(f.grants, api429Always);
  outbox429Max.enqueue(c429Max, "rl-max", { kind: "text", text: "Always limited" });
  for (let i = 0; i < 10; i++) {
    await outbox429Max.drain(c429Max);
    const row = f.store.get<TelegramOutbound>(`outbox:${actorKey(c429Max)}:0000000000000001`)!;
    if (row.state === "pending") f.advance(row.nextAt - f.now());
  }
  assert.equal(max429Attempts, 8);
  assert.equal(
    f.store.get<TelegramOutbound>(`outbox:${actorKey(c429Max)}:0000000000000001`)?.state,
    "cancelled",
  );
  assert.equal(f.store.get(`outbox-ready:${actorKey(c429Max)}`), undefined);

  // 2b. Permanent 400, 404, 413 cancel immediately on attempt 1 without wasting 3 retries.
  for (const status of [400, 404, 413] as const) {
    const c = chatActor(80000 + status);
    f.grants.start(c);
    let attempts = 0;
    const apiPerm = telegramApi(apiConfig, (async () => {
      attempts++;
      if (attempts === 1) {
        return Response.json(
          { ok: false, error_code: status, description: "Bad Request" },
          { status },
        );
      }
      return Response.json({ ok: true, result: { message_id: 800 + status } });
    }) as typeof fetch);
    const outboxPerm = new TelegramOutbox(f.grants, apiPerm);
    outboxPerm.enqueue(c, `bad-${status}`, { kind: "text", text: "Invalid payload" });
    outboxPerm.enqueue(c, `good-${status}`, { kind: "text", text: "Valid follow-up" });

    await outboxPerm.drain(c);
    const badRow = f.store.get<TelegramOutbound>(`outbox:${actorKey(c)}:0000000000000001`)!;
    const goodRow = f.store.get<TelegramOutbound>(`outbox:${actorKey(c)}:0000000000000002`)!;
    assert.equal(badRow.state, "cancelled", `HTTP ${status} must cancel immediately`);
    assert.equal(badRow.tries, 1, `HTTP ${status} must not waste retries`);
    assert.equal(goodRow.state, "sent", `HTTP ${status} must not block next message`);
    assert.equal(attempts, 2);
  }

  // 2c. HTTP 401 records auth fault terminal escalation without retry burn or token leak.
  const c401 = chatActor(80401);
  f.grants.start(c401);
  let authAttempts = 0;
  const api401 = telegramApi(apiConfig, (async () => {
    authAttempts++;
    return Response.json(
      { ok: false, error_code: 401, description: `Unauthorized ${botToken}` },
      { status: 401 },
    );
  }) as typeof fetch);
  const outbox401 = new TelegramOutbox(f.grants, api401);
  outbox401.enqueue(c401, "auth-msg", { kind: "text", text: "Auth check" });
  await outbox401.drain(c401);
  f.advance(60_000);
  await outbox401.drain(c401);

  assert.equal(authAttempts, 1, "HTTP 401 must not burn per-message retries");
  const row401 = f.store.get<TelegramOutbound>(`outbox:${actorKey(c401)}:0000000000000001`)!;
  assert.equal(row401.state, "cancelled");
  assert.equal(row401.tries, 1);
  const authFault = f.store.get<Record<string, unknown>>(
    `bot-auth-fault:${actor.communityId}:${actor.botId}:${actor.generation}`,
  );
  assert.ok(authFault, "HTTP 401 must record bot-auth-fault escalation marker");
  assert.equal(JSON.stringify(authFault).includes(botToken), false);
  assert.equal(f.store.get(`outbox-ready:${actorKey(c401)}`), undefined);

  // 2d. HTTP 403 preserves existing blocked-chat behavior.
  const c403 = chatActor(80403);
  f.grants.start(c403);
  let blockAttempts = 0;
  const api403 = telegramApi(apiConfig, (async () => {
    blockAttempts++;
    return Response.json(
      { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
      { status: 403 },
    );
  }) as typeof fetch);
  const outbox403 = new TelegramOutbox(f.grants, api403);
  outbox403.enqueue(c403, "blocked-msg", { kind: "text", text: "Blocked" });
  await outbox403.drain(c403);
  assert.equal(blockAttempts, 1);
  assert.throws(() => f.grants.binding(c403), /telegram_start_required/);
});

test("defect 3A: poison UpdateReceipt terminates after bounded attempts, retains failure code, and clears update-ready", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  let homeCalls = 0;
  f.views.home = async () => {
    homeCalls++;
    throw new TelegramError("telegram_unavailable", 503);
  };

  const update = f.message("/start", 5500);
  assert.equal((await f.webhook(update)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;

  for (let i = 0; i < 8; i++) {
    await f.bot.tick();
    f.advance(31_000);
  }

  assert.equal(homeCalls, 5, "poison update must stop retrying after 5 attempts");
  const receipt = f.store.get<{
    state: string;
    tries?: number;
    failure?: string | null;
  }>(receiptKey)!;
  assert.equal(receipt.state, "failed");
  assert.equal(receipt.tries, 5);
  assert.equal(receipt.failure, "telegram_unavailable");
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);

  // Replaying same update_id stays idempotent (no requeue); conflicting payload still returns 409.
  assert.equal((await f.webhook(update)).status, 200);
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);
  assert.equal(
    (await f.webhook({ ...update, message: { ...update.message, text: "/songs" } })).status,
    409,
  );
});

test("defect 3B: 25 delayed keys at front of update-ready, job-ready, and outbox-ready do not starve ready keys in a single tick(20)", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  // 1) update-ready starvation: 25 delayed receipts before 2 ready receipts.
  for (let i = 0; i < 25; i++) {
    const cid = 10000 + i;
    const upd = {
      update_id: 100 + i,
      message: {
        message_id: 100 + i,
        chat: { id: cid, type: "private" },
        from: { id: cid },
        text: "/start",
      },
    };
    assert.equal((await f.webhook(upd)).status, 200);
    const key = `update:${actor.communityId}:${actor.botId}:${upd.update_id}`;
    const stored = f.store.get<Record<string, unknown>>(key)!;
    f.store.set(key, { ...stored, retryAt: f.now() + 60_000 });
  }
  for (let i = 0; i < 2; i++) {
    const cid = 20000 + i;
    assert.equal(
      (
        await f.webhook({
          update_id: 900 + i,
          message: {
            message_id: 900 + i,
            chat: { id: cid, type: "private" },
            from: { id: cid },
            text: "/start",
          },
        })
      ).status,
      200,
    );
  }
  await f.bot.tick(20);
  assert.equal(
    f.store.get(`update-ready:update:${actor.communityId}:${actor.botId}:900`),
    undefined,
    "ready update 900 must not be starved behind 25 delayed updates in tick(20)",
  );
  assert.equal(
    f.store.get(`update-ready:update:${actor.communityId}:${actor.botId}:901`),
    undefined,
    "ready update 901 must not be starved behind 25 delayed updates in tick(20)",
  );

  // Clean up delayed update-ready keys before testing outbox-ready starvation.
  for (const entry of f.store.entries("update-ready:")) f.store.delete(entry.key);
  for (const entry of f.store.entries("outbox-ready:")) f.store.delete(entry.key);

  // 2) outbox-ready starvation: 25 delayed chats (lexicographically first) before 2 ready chats.
  const sentActors: string[] = [];
  const customDelivery: TelegramDeliveryPort = {
    async send(who: ChatActor, _msg: TelegramNativeMessage) {
      sentActors.push(who.chatId);
      return { messageId: 9000 + sentActors.length };
    },
  };
  const outbox2 = new TelegramOutbox(f.grants, customDelivery);
  const bot2 = new TelegramBot({ ...f.botOptions, outbox: outbox2 });

  // Create 27 chats, sort by actorKey so first 25 are strictly lexicographically ahead of last 2!
  const candidates = Array.from({ length: 27 }, (_, idx) => chatActor(30000 + idx)).sort((a, b) =>
    actorKey(a).localeCompare(actorKey(b)),
  );
  const delayedChats = candidates.slice(0, 25);
  const readyChats = candidates.slice(25);

  for (const c of delayedChats) {
    f.grants.start(c);
    outbox2.enqueue(c, "delayed-outbox", { kind: "text", text: "Wait" });
    const rowKey = `outbox:${actorKey(c)}:0000000000000001`;
    const row = f.store.get<TelegramOutbound>(rowKey)!;
    f.store.set(rowKey, { ...row, nextAt: f.now() + 60_000 });
  }
  for (const c of readyChats) {
    f.grants.start(c);
    outbox2.enqueue(c, "ready-outbox", { kind: "text", text: "Send now" });
  }

  await bot2.tick(20);
  for (const c of readyChats) {
    assert.ok(
      sentActors.includes(c.chatId),
      `ready outbox chat ${c.chatId} must not be starved behind 25 delayed outbox-ready keys in tick(20)`,
    );
  }

  // 3) job-ready starvation: 25 delayed jobs (job-ready:00..24) before 1 ready job (job-ready:zz-ready).
  await f.choose();
  const voiceUpdate = f.voiceUpdate();
  await f.webhook(voiceUpdate);
  // Process just the update so the speech job is queued under job-ready:.
  const voiceKey = `update:${actor.communityId}:${actor.botId}:${voiceUpdate.update_id}`;
  await f.bot.processUpdate(voiceKey);
  const realJobEntry = f.store.entries<string>("job-ready:")[0]!;
  const realJob = f.store.get<TelegramStudyWork>(`speech-job:${realJobEntry.value}`)!;
  // Ensure the ready job key sorts after our 25 delayed job keys.
  f.store.delete(realJobEntry.key);
  const readyJobId = `zz_ready_${realJob.id}`;
  f.store.set(`speech-job:${readyJobId}`, { ...realJob, id: readyJobId });
  f.store.set(`job-ready:${readyJobId}`, readyJobId);

  for (let i = 0; i < 25; i++) {
    const delayedId = `00_delayed_${String(i).padStart(2, "0")}`;
    f.store.set(`speech-job:${delayedId}`, {
      ...realJob,
      id: delayedId,
      state: "retry_wait",
      nextAt: f.now() + 60_000,
    });
    f.store.set(`job-ready:${delayedId}`, delayedId);
  }

  const callsBefore = f.speechCalls();
  await f.bot.tick(20);
  assert.equal(
    f.speechCalls(),
    callsBefore + 1,
    "ready speech job must not be starved behind 25 delayed job-ready keys in tick(20)",
  );
  assert.equal(f.store.get(`job-ready:${readyJobId}`), undefined);
});

test("defect 4: connected bot (linkingAvailable=true) acknowledges non-private/non-message updates with 200 ignored, answers private fallback messages once, and preserves 403/409 guards", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  assert.equal(f.views.linkingAvailable, true);

  const ignoredCases: Array<{ name: string; payload: unknown; expectedIgnored: string }> = [
    {
      name: "my_chat_member",
      payload: {
        update_id: 4001,
        my_chat_member: {
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          date: 1796600000,
          old_chat_member: { status: "member" },
          new_chat_member: { status: "kicked" },
        },
      },
      expectedIgnored: "telegram_update_unsupported",
    },
    {
      name: "edited_message",
      payload: {
        update_id: 4002,
        edited_message: {
          message_id: 2,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          text: "/start",
        },
      },
      expectedIgnored: "telegram_update_unsupported",
    },
    {
      name: "forwarded_message",
      payload: {
        update_id: 4005,
        message: {
          message_id: 5,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          forward_origin: { type: "user" },
          text: "/start",
        },
      },
      expectedIgnored: "telegram_forwarded_message_refused",
    },
    {
      name: "group_message_negative_chat_id",
      payload: {
        update_id: 4006,
        message: {
          message_id: 6,
          chat: { id: -100123456, type: "group" },
          from: { id: Number(actor.userId) },
          text: "/start",
        },
      },
      expectedIgnored: "telegram_private_chat_required",
    },
  ];

  for (const tc of ignoredCases) {
    const res = await f.webhook(tc.payload);
    assert.equal(res.status, 200, `${tc.name} must return 200 to prevent Telegram retry storm`);
    const body = (await res.json()) as { ok?: boolean; ignored?: string };
    assert.equal(body.ok, true, `${tc.name} must return ok: true`);
    assert.equal(body.ignored, tc.expectedIgnored, `${tc.name} ignored code`);
  }

  assert.equal(f.store.entries("update-ready:").length, 0);
  await f.bot.tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.speechCalls(), 0);

  // Private-chat non-command messages return 200 and get one short help reply each.
  const privateFallbackCases = [
    {
      name: "sticker",
      payload: {
        update_id: 4003,
        message: {
          message_id: 3,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          sticker: { file_id: "sticker-1", file_unique_id: "su-1" },
        },
      },
    },
    {
      name: "photo",
      payload: {
        update_id: 4004,
        message: {
          message_id: 4,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          photo: [{ file_id: "photo-1", width: 100, height: 100 }],
        },
      },
    },
    {
      name: "unsupported_command",
      payload: {
        update_id: 4007,
        message: {
          message_id: 7,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          text: "/unknown_command",
        },
      },
    },
    {
      name: "plain_text",
      payload: {
        update_id: 4008,
        message: {
          message_id: 8,
          chat: { id: Number(actor.userId), type: "private" },
          from: { id: Number(actor.userId) },
          text: "hello bot",
        },
      },
    },
  ];
  for (const tc of privateFallbackCases) {
    const before: number = f.sent.length;
    const res = await f.webhook(tc.payload);
    assert.equal(res.status, 200, `${tc.name} must return 200`);
    assert.deepEqual(await res.json(), { ok: true });
    await f.bot.tick();
    assert.equal(f.sent.length, before + 1, `${tc.name} must send one short help reply`);
    const reply = f.sent.at(-1)!;
    assert.equal(reply.message.kind, "text");
    assert.match((reply.message as { text: string }).text, /Use \/songs to practise/);
  }
  assert.equal(f.speechCalls(), 0);

  // /help remains a supported command.
  const beforeHelp = f.sent.length;
  assert.equal((await f.webhook(f.message("/help", 4090))).status, 200);
  await f.bot.tick();
  assert.equal(f.sent.length, beforeHelp + 1);
  assert.ok(
    f.sent.at(-1)!.message.kind === "text" &&
      /Use \/songs to practise/.test((f.sent.at(-1)!.message as { text: string }).text),
  );

  // Security and conflict guards remain strict: 403 invalid secret, 403 wrong bot, 409 conflict.
  const validStart = f.message("/start", 4091);
  const badSecret = await f.webhook(validStart, "wrong-secret");
  assert.equal(badSecret.status, 403);
  assert.equal(((await badSecret.json()) as { error: string }).error, "telegram_webhook_unauthorized");

  assert.equal((await f.webhook(validStart)).status, 200);
  const conflict = await f.webhook({
    ...validStart,
    message: { ...validStart.message, text: "/songs" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(((await conflict.json()) as { error: string }).error, "telegram_update_conflict");

  // Mismatched bot scope registration -> 409 telegram_bot_changed (never ignored as 200).
  const wrongBot = new TelegramBot({
    ...f.botOptions,
    scope: { ...actor, botId: "999999" },
  });
  const wrongBotRes = await wrongBot.webhook(
    new Request("https://community.example/api/telegram/webhook", {
      method: "POST",
      headers: {
        "x-telegram-bot-api-secret-token": f.botOptions.webhookSecret,
        "content-type": "application/json",
      },
      body: JSON.stringify(f.message("/start", 4092)),
    }),
  );
  assert.equal(wrongBotRes.status, 409);
  assert.equal(((await wrongBotRes.json()) as { error: string }).error, "telegram_bot_changed");

  // Malformed payload without update_id -> 400 (not ignored).
  const malformedRes = await f.webhook({ not_an_update: true });
  assert.equal(malformedRes.status, 400);
});

test("r2 finding 1 (P1): concurrent drain respects active send lease without false escalation, pin cancellation, or out-of-order delivery, and recovers after lease expiry", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.start(actor);

  const firstSendPaused = barrier();
  const calls: Array<{ method: string; text?: string; message_id?: number }> = [];
  let pauseFirst = true;
  const api = telegramApi(apiConfig, (async (url, init) => {
    const method = String(url).split("/").at(-1)!;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as { text?: string; message_id?: number })
        : {};
    calls.push({ method, text: body.text, message_id: body.message_id });
    if (pauseFirst) {
      pauseFirst = false;
      await firstSendPaused.pause();
    }
    return Response.json({
      ok: true,
      result: method === "pinChatMessage" ? true : { message_id: 700 + calls.length },
    });
  }) as typeof fetch);

  assert.equal(api.recover, undefined);
  const outbox = new TelegramOutbox(f.grants, api);
  outbox.enqueue(actor, "home-1", { kind: "text", text: "Home", home: true });
  outbox.enqueue(actor, "home-1:pin", { kind: "pin", targetEffect: "home-1" });
  outbox.enqueue(actor, "msg-2", { kind: "text", text: "Ordered follow-up" });

  const firstDrain = outbox.drain(actor);
  await firstSendPaused.waiting;

  // Overlapping drain immediately and halfway through the send lease must NOT escalate,
  // cancel the dependent pin, or send msg-2 out of order.
  await outbox.drain(actor);
  f.advance(10_000);
  await outbox.drain(actor);

  const inFlightRows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(inFlightRows[0]!.state, "sending");
  assert.notEqual(inFlightRows[0]!.unrecoverable, true);
  assert.equal(inFlightRows[1]!.state, "pending");
  assert.equal(inFlightRows[2]!.state, "pending");
  assert.equal(f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length, 0);
  assert.equal(calls.length, 1);

  // Release the in-flight send; strict FIFO order and dependent pin succeed cleanly.
  firstSendPaused.release();
  await firstDrain;

  assert.deepEqual(calls, [
    { method: "sendMessage", text: "Home", message_id: undefined },
    { method: "pinChatMessage", text: undefined, message_id: 701 },
    { method: "sendMessage", text: "Ordered follow-up", message_id: undefined },
  ]);
  const finalRows = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(actor)}:`)
    .map((entry) => entry.value);
  assert.equal(finalRows[0]!.state, "sent");
  assert.notEqual(finalRows[0]!.unrecoverable, true);
  assert.equal(finalRows[0]!.escalatedAt ?? null, null);
  assert.equal(finalRows[0]!.failure ?? null, null);
  assert.equal(finalRows[1]!.state, "sent");
  assert.equal(finalRows[2]!.state, "sent");
  assert.equal(f.store.entries(`outbox-escalated:${actorKey(actor)}:`).length, 0);
  assert.equal(f.store.entries("outbox-ready:").length, 0);

  // Genuinely abandoned/crashed sending row is sent again once the lease expires.
  const chat2 = chatActor(91002);
  f.grants.start(chat2);
  const chat2Calls: Array<{ method: string; text?: string }> = [];
  let abandonedStarted!: () => void;
  const abandonedWaiting = new Promise<void>((resolve) => {
    abandonedStarted = resolve;
  });
  let firstChat2Call = true;
  const crashedDelivery: TelegramDeliveryPort = {
    async send(_who, msg) {
      chat2Calls.push({
        method: msg.kind,
        text: msg.kind === "text" ? msg.text : undefined,
      });
      if (firstChat2Call) {
        firstChat2Call = false;
        abandonedStarted();
        return new Promise(() => {});
      }
      return { messageId: 800 + chat2Calls.length };
    },
  };
  const outbox2 = new TelegramOutbox(f.grants, crashedDelivery);
  outbox2.enqueue(chat2, "crashed-home", { kind: "text", text: "Crashed Home", home: true });
  outbox2.enqueue(chat2, "crashed-home:pin", { kind: "pin", targetEffect: "crashed-home" });
  outbox2.enqueue(chat2, "after-lease", { kind: "text", text: "After Lease" });

  void outbox2.drain(chat2);
  await abandonedWaiting;

  // Before lease expiry: still held, not escalated.
  f.advance(29_000);
  await outbox2.drain(chat2);
  const beforeExpiry = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(chat2)}:`)
    .map((entry) => entry.value);
  assert.equal(beforeExpiry[0]!.state, "sending");
  assert.equal(beforeExpiry[1]!.state, "pending");
  assert.equal(chat2Calls.length, 1);

  // At lease expiry: repeats the abandoned row, then its pin and the follow-up.
  f.advance(1_000);
  await outbox2.drain(chat2);
  const afterExpiry = f.store
    .entries<TelegramOutbound>(`outbox:${actorKey(chat2)}:`)
    .map((entry) => entry.value);
  assert.equal(afterExpiry[0]!.state, "sent");
  assert.equal(afterExpiry[1]!.state, "sent");
  assert.equal(afterExpiry[2]!.state, "sent");
  assert.deepEqual(chat2Calls, [
    { method: "text", text: "Crashed Home" },
    { method: "text", text: "Crashed Home" },
    { method: "pin", text: undefined },
    { method: "text", text: "After Lease" },
  ]);
  assert.equal(f.store.entries(`outbox-escalated:${actorKey(chat2)}:`).length, 0);
  assert.equal(f.store.get(`outbox-ready:${actorKey(chat2)}`), undefined);
});

test("r2 finding 2 (P1): terminal failed and stale-scope UpdateReceipts scrub update.voice file handles while preserving fingerprint dedup", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();

  f.views.study.accept = async () => {
    throw new TelegramError("telegram_unavailable", 503);
  };

  // Case A: terminal failed via catch path after MAX_UPDATE_TRIES attempts.
  const voice1 = f.voiceUpdate();
  const fileId1 = voice1.message.voice.file_id;
  const uniqueId1 = voice1.message.voice.file_unique_id;
  assert.equal((await f.webhook(voice1)).status, 200);
  const key1 = `update:${actor.communityId}:${actor.botId}:${voice1.update_id}`;

  for (let i = 0; i < 6; i++) {
    await f.bot.tick();
    f.advance(31_000);
  }

  const receipt1 = f.store.get<UpdateReceipt>(key1)!;
  assert.equal(receipt1.state, "failed");
  assert.equal(receipt1.tries, 5);
  assert.equal(receipt1.failure, "telegram_unavailable");
  assert.notEqual(receipt1.update.kind, "voice");
  assert.equal(JSON.stringify(receipt1).includes(fileId1), false);
  assert.equal(JSON.stringify(receipt1).includes(uniqueId1), false);
  assert.equal(f.store.get(`update-ready:${key1}`), undefined);

  // Fingerprint preserved: exact replay is 200 idempotent, modified payload is 409 conflict.
  assert.equal((await f.webhook(voice1)).status, 200);
  assert.equal(
    (
      await f.webhook({
        ...voice1,
        message: {
          ...voice1.message,
          voice: { ...voice1.message.voice, duration: 9 },
        },
      })
    ).status,
    409,
  );

  // Case B: terminal failed via pre-claim nextTries > MAX_UPDATE_TRIES path.
  const voice2 = f.voiceUpdate();
  const fileId2 = voice2.message.voice.file_id;
  const uniqueId2 = voice2.message.voice.file_unique_id;
  assert.equal((await f.webhook(voice2)).status, 200);
  const key2 = `update:${actor.communityId}:${actor.botId}:${voice2.update_id}`;
  const seeded2 = f.store.get<UpdateReceipt>(key2)!;
  f.store.set(key2, { ...seeded2, tries: 5 });
  await f.bot.tick();

  const receipt2 = f.store.get<UpdateReceipt>(key2)!;
  assert.equal(receipt2.state, "failed");
  assert.notEqual(receipt2.update.kind, "voice");
  assert.equal(JSON.stringify(receipt2).includes(fileId2), false);
  assert.equal(JSON.stringify(receipt2).includes(uniqueId2), false);

  // Case C: stale-scope terminal complete scrubs voice handle.
  const voice3 = f.voiceUpdate();
  const fileId3 = voice3.message.voice.file_id;
  const uniqueId3 = voice3.message.voice.file_unique_id;
  assert.equal((await f.webhook(voice3)).status, 200);
  const key3 = `update:${actor.communityId}:${actor.botId}:${voice3.update_id}`;
  f.grants.configure({ ...actor, generation: 2, enabled: true });
  await f.bot.tick();

  const receipt3 = f.store.get<UpdateReceipt>(key3)!;
  assert.equal(receipt3.state, "complete");
  assert.notEqual(receipt3.update.kind, "voice");
  assert.equal(JSON.stringify(receipt3).includes(fileId3), false);
  assert.equal(JSON.stringify(receipt3).includes(uniqueId3), false);
});

test("r2 finding 3 (P2): stale slow final attempt cannot commit or overwrite a terminal failed UpdateReceipt", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  const originalHome = f.views.home.bind(f.views);
  const homePaused = barrier();
  f.views.home = async (...args) => {
    await homePaused.pause();
    return originalHome(...args);
  };

  const update = f.message("/start", 5600);
  assert.equal((await f.webhook(update)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;

  // Seed tries = 4 so the next run is attempt 5 (MAX_UPDATE_TRIES).
  const initial = f.store.get<UpdateReceipt>(receiptKey)!;
  f.store.set(receiptKey, { ...initial, tries: 4 });

  const slowAttempt5 = f.bot.processUpdate(receiptKey);
  await homePaused.waiting;

  // Lease expires while attempt 5 is still in flight; another tick exhausts retries and fails the receipt.
  f.advance(31_000);
  await f.bot.processUpdate(receiptKey);

  const failedReceipt = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(failedReceipt.state, "failed");
  assert.equal(typeof failedReceipt.failedAt, "number");
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);

  // Slow attempt 5 returns and must NOT commit its own outbox rows or flip state back to complete.
  homePaused.release();
  await slowAttempt5;

  const afterLateCommit = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(afterLateCommit.state, "failed");
  assert.equal(afterLateCommit.failedAt, failedReceipt.failedAt);
  assert.equal(afterLateCommit.failure, failedReceipt.failure);
  const outboxRows = f.store
    .entries<TelegramOutbound>("outbox:")
    .map((entry) => entry.value);
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0]!.effectId, `${receiptKey}:failed`);
});

test("r2 finding 4 (P2): telegramRuntime.nextDueAt schedules immediately when publication.needsInitialization() is true even with future-delayed publication-ready entries", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  const grant = await connect(f);
  const managed = managedFixture(f.grants);
  await managed.publication.ready();

  // Create a backing-off unlink transition in publication-ready: with nextAt 60s in the future.
  managed.offline(true);
  await assert.rejects(
    managed.publication.unlink(actor, account.accountId, {
      operationId: "delayed_unlink_op_0001",
      expectedGrantId: grant.id,
    }),
  );
  const pubEntries = f.store.entries<string>(
    `publication-ready:${actor.communityId}:`,
  );
  assert.equal(pubEntries.length, 1);
  const opKey = transitionKey(pubEntries[0]!.value);
  const op = f.store.get<TelegramTransition>(opKey)!;
  f.store.set(opKey, { ...op, nextAt: f.now() + 60_000 });

  // Control: initialized publication with only a future-delayed entry schedules at +60s.
  const controlAlarms: number[] = [];
  const controlRuntime = telegramRuntime(
    f.bot,
    async (at) => {
      controlAlarms.push(at);
    },
    f.now,
    managed.publication,
  );
  await controlRuntime.wake();
  assert.deepEqual(controlAlarms, [f.now() + 60_000]);

  // Rotated publication needs initialization while publication-ready: holds the +60s delayed entry.
  const rotatedScope = { ...actor, generation: 2 };
  const rotatedPublication = managed.create({ ...rotatedScope, enabled: true });
  const rotatedBot = new TelegramBot({ ...f.botOptions, scope: rotatedScope });
  const rotatedAlarms: number[] = [];
  const rotatedRuntime = telegramRuntime(
    rotatedBot,
    async (at) => {
      rotatedAlarms.push(at);
    },
    f.now,
    rotatedPublication,
  );

  await rotatedRuntime.wake();
  assert.deepEqual(
    rotatedAlarms,
    [f.now()],
    "publication needing initialization must wake immediately even when publication-ready has future entries",
  );
});

// Failure modes for extended unconfirmed outbox retries (10, 30, 60 min):
// 1. An hour-long Telegram outage drops a reply after ~3 minutes instead of delivering when it returns.
// 2. A delivered retry is sent a second time on a later tick.
// 3. A message whose document expired or whose lesson moved on is still sent after a long pause.
// 4. One member waiting on a 10/30/60 min pause blocks deliveries to other members.
test("hour-long Telegram outage retries across 10/30/60 minute pauses without duplicates, stale sends or blocking others", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  const memberA = chatActor(95001);
  const memberB = chatActor(95002);
  const memberC = chatActor(95003);
  for (const who of [memberA, memberB, memberC]) f.grants.start(who);

  let telegramDown = true;
  const delivered: Array<{ chatId: string; text: string }> = [];
  const api = telegramApi(apiConfig, (async (url, init) => {
    const method = String(url).split("/").pop()!;
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      chat_id?: string | number;
      text?: string;
    };
    if (telegramDown && String(body.chat_id) !== memberB.chatId) {
      return new Response("bad gateway", { status: 502 });
    }
    delivered.push({ chatId: String(body.chat_id), text: body.text ?? method });
    return Response.json({ ok: true, result: { message_id: 900 + delivered.length } });
  }) as typeof fetch);

  const outbox = new TelegramOutbox(f.grants, api);
  const bot = new TelegramBot({ ...f.botOptions, outbox });
  f.store.set(`active-session:${actorKey(memberA)}`, "lesson-a");
  outbox.enqueue(
    memberA,
    "outage-reply",
    { kind: "text", text: "Still valid after outage" },
    { sessionId: "lesson-a", longPauses: true },
  );
  outbox.enqueue(
    memberC,
    "stale-doc",
    {
      kind: "document",
      filename: "history.txt",
      content: "private",
      expiresAt: f.now() + 20 * 60_000,
    },
    { longPauses: true },
  );

  // Fail through 5s, 30s, 2m, 10m, 30m pauses (~42m35s elapsed).
  // Member C's document expires at 20m and is cancelled before sending when due at 42m35s.
  for (const pause of [5_000, 30_000, 120_000, 600_000]) {
    await bot.tick();
    const rowA = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberA)}:0000000000000001`)!;
    assert.equal(rowA.state, "pending", `memberA must stay pending for pause ${pause}`);
    assert.equal(rowA.nextAt - f.now(), pause);
    f.advance(pause);
  }
  await bot.tick();
  const rowA30 = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberA)}:0000000000000001`)!;
  assert.equal(rowA30.state, "pending");
  assert.equal(rowA30.nextAt - f.now(), 1_800_000);

  // While member A is waiting 30 minutes, member B receives messages immediately.
  outbox.enqueue(memberB, "other-member", { kind: "text", text: "Hello B" });
  await bot.tick();
  assert.deepEqual(delivered, [{ chatId: memberB.chatId, text: "Hello B" }]);

  // Advance past 30m (total ~42m35s > 20m expiry of member C's document), fail once more
  // so member A schedules the 60m pause, then bring Telegram back.
  f.advance(1_800_000);
  await bot.tick();
  const rowA60 = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberA)}:0000000000000001`)!;
  assert.equal(rowA60.state, "pending");
  assert.equal(rowA60.nextAt - f.now(), 3_600_000);
  const rowC = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberC)}:0000000000000001`)!;
  assert.equal(rowC.state, "cancelled", "expired document must be cancelled instead of sent");

  // Telegram recovers during the 60m pause; member A receives their reply exactly once.
  telegramDown = false;
  f.advance(3_600_000);
  await bot.tick();
  await bot.tick();
  assert.deepEqual(delivered, [
    { chatId: memberB.chatId, text: "Hello B" },
    { chatId: memberA.chatId, text: "Still valid after outage" },
  ]);
  assert.equal(
    f.store.get<TelegramOutbound>(`outbox:${actorKey(memberA)}:0000000000000001`)?.state,
    "sent",
  );
  assert.equal(f.store.entries("outbox-ready:").length, 0);
});

test("unguarded or unknown-kind messages default to short pauses while allowlisted and guarded ones use long pauses", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  const memberDefault = chatActor(95101);
  const memberMoved = chatActor(95102);
  const memberAllowlisted = chatActor(95103);
  for (const who of [memberDefault, memberMoved, memberAllowlisted])
    f.grants.start(who);

  let telegramDown = true;
  const sent: Array<{ chatId: string; text: string }> = [];
  const api = telegramApi(apiConfig, (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      chat_id?: string | number;
      text?: string;
    };
    if (telegramDown) return new Response("bad gateway", { status: 502 });
    sent.push({ chatId: String(body.chat_id), text: String(body.text ?? "") });
    return Response.json({ ok: true, result: { message_id: 950 + sent.length } });
  }) as typeof fetch);

  const outbox = new TelegramOutbox(f.grants, api);
  // Unknown/unguarded kind (including telegram_answer_pending / :checking / :failed) gets short pauses.
  outbox.enqueue(memberDefault, "update:0:0", {
    kind: "text",
    text: "Checking your answer. Your progress is saved.",
  });
  outbox.enqueue(memberDefault, "unknown-future-kind:1", {
    kind: "text",
    text: "Some unguarded future message",
  });
  f.store.set(`active-session:${actorKey(memberDefault)}`, "lesson-d");
  outbox.enqueue(
    memberDefault,
    "update:1:checking",
    { kind: "text", text: "Checking your answer. Your progress is saved." },
    { sessionId: "lesson-d" },
  );

  for (const seq of ["0000000000000001", "0000000000000002", "0000000000000003"]) {
    for (const pause of [5_000, 30_000, 120_000]) {
      await outbox.drain(memberDefault);
      const row = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberDefault)}:${seq}`)!;
      assert.equal(row.state, "pending");
      assert.equal(row.nextAt - f.now(), pause);
      f.advance(pause);
    }
    await outbox.drain(memberDefault);
    const ended = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberDefault)}:${seq}`)!;
    assert.equal(ended.state, "unknown");
    assert.equal(ended.unrecoverable, true);
    assert.equal(ended.tries, 4);
  }

  // Allowlisted :unsent marked with longPauses gets the 10/30/60m pauses.
  outbox.enqueue(
    memberAllowlisted,
    "song-1:unsent",
    { kind: "text", text: "The song may not have arrived." },
    { longPauses: true },
  );
  for (const pause of [5_000, 30_000, 120_000, 600_000]) {
    await outbox.drain(memberAllowlisted);
    const row = f.store.get<TelegramOutbound>(`outbox:${actorKey(memberAllowlisted)}:0000000000000001`)!;
    assert.equal(row.state, "pending");
    assert.equal(row.nextAt - f.now(), pause);
    f.advance(pause);
  }

  // A :checking notice guarded by sessionId is cancelled if the lesson ends before retry.
  f.store.set(`active-session:${actorKey(memberMoved)}`, "lesson-1");
  outbox.enqueue(
    memberMoved,
    "update:3:checking",
    { kind: "text", text: "Checking your answer. Your progress is saved." },
    { sessionId: "lesson-1" },
  );
  await outbox.drain(memberMoved);
  assert.equal(
    f.store.get<TelegramOutbound>(`outbox:${actorKey(memberMoved)}:0000000000000001`)?.state,
    "pending",
  );
  f.store.set(`active-session:${actorKey(memberMoved)}`, "lesson-2");
  telegramDown = false;
  f.advance(5_000);
  await outbox.drain(memberMoved);
  assert.equal(
    f.store.get<TelegramOutbound>(`outbox:${actorKey(memberMoved)}:0000000000000001`)?.state,
    "cancelled",
  );
  assert.deepEqual(sent, []);
});

test("a daily-limit message unconfirmed at 23:50 is not sent at 00:20", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  const member = chatActor(95201);
  f.grants.start(member);

  // Align clock to 23:50:00 UTC.
  const startOfDay = Math.floor(f.now() / 86_400_000) * 86_400_000;
  const at2350 = startOfDay + 23 * 3_600_000 + 50 * 60_000;
  if (at2350 > f.now()) f.advance(at2350 - f.now());

  let telegramDown = true;
  const sent: string[] = [];
  const api = telegramApi(apiConfig, (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string };
    if (telegramDown) return new Response("bad gateway", { status: 502 });
    sent.push(String(body.text ?? ""));
    return Response.json({ ok: true, result: { message_id: 990 + sent.length } });
  }) as typeof fetch);

  const outbox = new TelegramOutbox(f.grants, api);
  const bot = new TelegramBot({ ...f.botOptions, outbox });
  f.store.set(`active-session:${actorKey(member)}`, "lesson-midnight");
  f.store.set("speech-job:daily-limit-job", {
    id: "daily-limit-job",
    actor: member,
    mode: "linked",
    lessonId: "lesson-midnight",
    songKey: "song-1",
    line: { postId: "post-1" },
    state: "applied",
    grade: null,
    failure: "speech_member_daily_limit_reached",
    resultView: { id: "lesson-midnight", status: "active", mode: "linked" },
    rendered: false,
    nextAt: f.now(),
  });
  await bot.processWork("daily-limit-job");
  const queued = f.store.get<TelegramOutbound>(`outbox:${actorKey(member)}:0000000000000001`)!;
  assert.equal(queued.sessionId, "lesson-midnight", "daily-limit reply keeps sessionId guard");
  assert.equal(queued.longPauses, undefined, "daily-limit reply stays unmarked (short pauses)");

  // Short pauses exhaust at ~23:52:35 UTC; Telegram comes back at 00:20:00 UTC.
  for (const pause of [5_000, 30_000, 120_000]) {
    await outbox.drain(member);
    const row = f.store.get<TelegramOutbound>(`outbox:${actorKey(member)}:0000000000000001`)!;
    assert.equal(row.state, "pending");
    assert.equal(row.nextAt - f.now(), pause);
    f.advance(pause);
  }
  await outbox.drain(member);
  const ended = f.store.get<TelegramOutbound>(`outbox:${actorKey(member)}:0000000000000001`)!;
  assert.equal(ended.state, "unknown");
  assert.equal(ended.unrecoverable, true);
  assert.equal(ended.tries, 4);

  // Advance to 00:20:00 UTC with Telegram healthy: nothing is sent.
  telegramDown = false;
  f.advance(27 * 60_000 + 25_000);
  await bot.tick();
  assert.deepEqual(sent, []);
});
