// An unconfirmed deletion, a lost answer, an early offset, a second poller,
// a rejected update, or an unanswered button can strand or duplicate a chat.
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createWeb2TelegramSetup } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import { communityTelegramService } from "../deploy/linux/community-telegram-service.ts";
import { telegramValue } from "../apps/community-wizard/src/setup/settings-values.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actorKey } from "../packages/telegram/contracts.ts";
import { actor } from "./telegram-fixture.ts";

const origin = "https://community.example";
const botToken = actor.botId + ":" + "T".repeat(35);
const connect = { baseGeneration: 0, requestId: "a".repeat(32), botToken };
const ok = (result: unknown) => Response.json({ ok: true, result });
type Poll = { offset: number; limit: number; timeout: number; allowed_updates: string[] };
type Setup = Awaited<ReturnType<typeof createWeb2TelegramSetup>>;
type Wait = (ms: number, signal: AbortSignal) => Promise<void>;
type Start = (ports: {
  wait?: Wait;
  assertHeld(): Promise<void>;
  deliver(request: Request): Promise<Response>;
}) => Promise<() => Promise<void>>;

async function until(done: () => boolean | Promise<boolean>) {
  const end = Date.now() + 8000;
  while (!(await done())) {
    assert(Date.now() < end, "timed out waiting for Telegram");
    await delay(10);
  }
}

async function fixture(t: TestContext, primary = true) {
  const directory = await mkdtemp(join(tmpdir(), "telegram-outbound-"));
  const bot = await botFixture({ guestsOnly: true });
  const calls: string[] = [], polls: Poll[] = [], answers: unknown[] = [], delivered: number[] = [];
  const stops: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    bot.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  const api = {
    hook: "", loseDelete: false, loseDelivery: false, held: true, aborted: 0, leaseReadError: false,
    next: async (_poll: Poll): Promise<Response | undefined> => undefined,
  };
  const transport: typeof fetch = async (url, init) => {
    const method = String(url).split("/").pop()!;
    calls.push(method);
    const body = JSON.parse(String(init?.body));
    if (method === "getMe") return ok({ id: Number(actor.botId), username: "fixture_bot", is_bot: true });
    if (method === "getWebhookInfo") return ok({ url: api.hook });
    if (method === "deleteWebhook") {
      if (body.drop_pending_updates !== false) throw new Error("queue lost");
      api.hook = "";
      if (api.loseDelete) throw new Error("lost");
    }
    if (method === "answerCallbackQuery") answers.push(body);
    if (method !== "getUpdates") return ok(true);
    polls.push(body);
    const result = await api.next(body);
    if (result) return result;
    const signal = init!.signal!;
    return new Promise<Response>((_, reject) => {
      const stop = () => { api.aborted++; reject(new Error("stopped")); };
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    });
  };
  const options = { directory, transport,
    ...(primary ? { primary: { hostnameMode: "hns-primary" as const, origin } } : {}) };
  const open = () => createWeb2TelegramSetup(options);
  const setup = await open();
  async function start(owner: Setup = setup, wait?: Wait) {
    const verify = communityTelegramService({ setup: owner, transport });
    assert("startPolling" in owner && typeof owner.startPolling === "function");
    const stop = await (owner.startPolling as Start)({
      wait,
      async assertHeld() {
        assert(api.held, "web2_service_control_changed");
        if (api.leaseReadError) throw Object.assign(new Error("read failed"), { code: "EIO" });
      },
      async deliver(request) {
        assert.equal(request.url, origin + "/api/telegram/webhook");
        assert.equal(request.method, "POST");
        const checked = await verify(new Request("https://telegram.internal/v1/verify-webhook", {
          method: "POST", headers: request.headers,
        }));
        assert.equal(checked.status, 200);
        const update = await request.json() as { update_id: number };
        delivered.push(update.update_id);
        const reply = await bot.webhook(update);
        if (api.loseDelivery) throw new Error("lost after commit");
        return reply;
      },
    });
    stops.push(stop);
    return stop;
  }
  return { api, setup, open, bot, start, calls, polls, answers, delivered,
    async connect() {
      const result = await setup.act("telegram-connect", connect, { origin });
      assert.equal(result.state, "connected");
      assert.deepEqual(calls, ["getMe", "getWebhookInfo", primary ? "deleteWebhook" : "setWebhook", "setMyCommands"]);
    },
  };
}

test("only a Handshake primary removes a webhook, preserving ownership and pending messages on a lost answer", async t => {
  const f = await fixture(t);
  f.api.hook = "https://other.example/webhook";
  assert.equal((await f.setup.act("telegram-connect", connect, { origin })).state, "in-use");
  assert.deepEqual(f.calls, ["getMe", "getWebhookInfo"]);
  f.api.loseDelete = true;
  assert.equal((await f.setup.act("telegram-connect", { ...connect, takeOver: true }, { origin })).state, "unconfirmed");
  assert.equal((await f.setup.read()).state, "pending");
  f.api.loseDelete = false;
  assert.equal((await (await f.open()).act("telegram-check", {}, { origin })).state, "connected");
  assert.equal(f.calls.includes("setWebhook"), false);
  await f.start();
  await until(() => f.polls.length === 1);
  assert.match(telegramValue(await f.setup.read()).text, /Connected/);
});

test("the ordinary address keeps its webhook and makes no polling request", async t => {
  const f = await fixture(t, false);
  await f.connect();
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
});

test("receipt precedes confirmation, survives lost handler and fetch replies, restart and a return without the offset", async t => {
  const f = await fixture(t);
  await f.connect();
  const update = f.bot.message("/help", 71);
  f.api.next = async () => ok([update]);
  f.api.loseDelivery = true;
  const stop = await f.start();
  await until(() => Boolean(f.bot.store.get("update:" + actor.communityId + ":" + actor.botId + ":71")));
  await stop();
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, 1);
  f.api.loseDelivery = false;
  f.api.next = async ({ offset }) => {
    if (offset === 0) return ok([update]);
    if (f.polls.length === 3) throw new Error("lost confirmation");
    return undefined;
  };
  const restart = await f.start(await f.open());
  await until(() => f.polls.length === 4);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 72, 72]);
  await restart();
  const resume = await f.start(await f.open());
  await until(() => f.polls.length === 5);
  assert.equal(f.polls[4]!.offset, 72);
  await resume();
  // A site return strips the token and keeps the generation and Telegram journal.
  await writeFile(f.setup.statePath, JSON.stringify({
    schema: "pirate.web2-telegram-setup/1", state: "disconnected", generation: 1, updatedAt: 1,
  }));
  const restored = await f.open();
  assert.equal((await restored.act("telegram-connect", { ...connect, baseGeneration: 1 }, { origin })).state, "connected");
  await f.start(restored);
  await until(() => f.polls.length === 7);
  assert.deepEqual(f.polls.slice(-2).map(p => p.offset), [0, 72]);
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, 1);
});

test("a refused update is recorded without its body and cannot strand the next message", async t => {
  const f = await fixture(t);
  await f.connect();
  await f.bot.webhook(f.bot.message("/start", 12));
  f.api.next = async ({ offset }) => offset === 0 ? ok([f.bot.message("/help", 12)])
    : offset === 13 ? ok([f.bot.message("/songs", 14)]) : undefined;
  await f.start();
  await until(() => f.polls.length === 3);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 13, 15]);
  const raw = await readFile(f.setup.statePath, "utf8");
  assert.deepEqual(JSON.parse(raw).lastRefusal, { updateId: 12, status: 409 });
  assert(!raw.includes("/help") && !raw.includes(botToken));
  assert(f.bot.store.get("update:" + actor.communityId + ":" + actor.botId + ":14"));
});

test("button replies reach Telegram through answerCallbackQuery", async t => {
  const f = await fixture(t);
  await f.connect();
  const button = { update_id: 8, callback_query: {
    id: "button-8", data: "a".repeat(43), from: { id: Number(actor.userId) },
    message: { message_id: 10, chat: { id: Number(actor.userId), type: "private" },
      from: { is_bot: true, id: Number(actor.botId) } },
  } };
  f.api.next = async ({ offset }) => offset === 0 ? ok([button]) : undefined;
  await f.start();
  await until(() => f.polls.length === 2);
  assert.deepEqual(f.answers, [{ callback_query_id: "button-8" }]);
  assert.equal(f.polls[1]!.offset, 9);
});

test("one lease holder long polls, backs off on a fast empty answer and aborts promptly", async t => {
  const f = await fixture(t);
  await f.connect();
  f.api.next = async () => f.polls.length === 1 ? ok([]) : undefined;
  const stop = await f.start();
  await until(() => f.polls.length === 1);
  await assert.rejects(f.start(await f.open()), /telegram_polling_active/);
  await delay(200);
  assert.equal(f.polls.length, 1);
  assert(f.polls[0]!.timeout >= 20 && f.polls[0]!.timeout <= 50);
  assert.deepEqual(f.polls[0]!.allowed_updates, ["message", "callback_query"]);
  await until(() => f.polls.length === 2);
  const began = Date.now();
  await stop();
  assert(Date.now() - began < 1000);
  assert.equal(f.api.aborted, 1);
  f.api.held = false;
  await assert.rejects(f.start());
  assert.equal(f.polls.length, 2);
});

// Hold each delay until released. A busy retry, a premature acknowledgement,
// or a wait that ignores disconnect must be visible without sleeping for minutes.
function retryClock() {
  const waits: { ms: number; signal: AbortSignal; finish(): void }[] = [];
  const wait: Wait = (ms, signal) => new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    waits.push({ ms, signal, finish() {
      signal.removeEventListener("abort", abort);
      resolve();
    } });
  });
  return { waits, wait };
}

test("a revoked bot retries every fifteen minutes and setup reports the refusal", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  f.api.next = async () => Response.json({ ok: false, error_code: 401 }, { status: 401 });
  await f.start(f.setup, wait);
  await until(async () => telegramValue(await f.setup.read()).warning === true);
  for (let i = 0; i < 4; i++) {
    await until(() => waits.length === i + 1);
    assert.equal(waits[i]!.ms, 900_000);
    assert.equal(f.polls.length, i + 1);
    if (i < 3) waits[i]!.finish();
  }
  assert.equal((await f.setup.act("telegram-check", {}, { origin })).state, "declined");
  await until(() => waits.length === 5);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 0, 0]);
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
  assert.equal((await f.setup.act("telegram-disconnect", { baseGeneration: 1 }, { origin })).state, "disconnected");
  assert(waits[4]!.signal.aborted);
  assert.equal(f.polls.length, 4);
});

test("resumed service waits for connection and drains on disconnect", async t => {
  const f = await fixture(t);
  await f.start();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.setup.act("telegram-connect", connect, { origin })).state, "connected");
  await until(() => f.polls.length === 1);
  assert(f.calls.indexOf("deleteWebhook") < f.calls.indexOf("getUpdates"));
  assert.equal((await f.setup.act("telegram-disconnect", { baseGeneration: 1 }, { origin })).state, "disconnected");
  assert.equal(f.api.aborted, 1);
  assert.equal(f.polls.length, 1);
});

test("a competing provider consumer slows the loop without acknowledging anything", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  f.api.next = async () => Response.json({ ok: false, error_code: 409 }, { status: 409 });
  await f.start(f.setup, wait);
  await until(async () => telegramValue(await f.setup.read()).warning === true);
  for (const [i, ms] of [60_000, 300_000, 300_000].entries()) {
    await until(() => waits.length === i + 1);
    assert.equal(waits[i]!.ms, ms);
    assert.equal(f.polls.length, i + 1);
    if (i < 2) waits[i]!.finish();
  }
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 0]);
  assert.deepEqual(f.delivered, []);
});

test("one conflict clears automatically on the first good reply and delivery resumes", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  f.api.next = async () => {
    if (f.polls.length === 1) return new Response(null, { status: 409 });
    if (f.polls.length === 2) return ok([f.bot.message("/help", 34)]);
  };
  await f.start(f.setup, wait);
  await until(() => waits.length === 1);
  assert.equal(telegramValue(await f.setup.read()).warning, true);
  assert.equal(waits[0]!.ms, 60_000);
  waits[0]!.finish();
  await until(() => f.polls.length === 3);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 35]);
  assert.deepEqual(f.delivered, [34]);
  assert.match(telegramValue(await f.setup.read()).text, /Connected/);
});

test("a restart during a token warning retries at the saved offset and an empty reply clears it", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  f.api.next = async () => f.polls.length === 1 ? ok([f.bot.message("/help", 4)])
    : new Response(null, { status: 404 });
  const stop = await f.start(f.setup, wait);
  await until(() => waits.length === 1);
  assert.equal(waits[0]!.ms, 900_000);
  await stop();
  assert(waits[0]!.signal.aborted);
  const reopened = await f.open();
  assert.equal(telegramValue(await reopened.read()).warning, true);
  f.api.next = async () => ok([]);
  await f.start(reopened, wait);
  await until(async () => telegramValue(await reopened.read()).text === "Connected");
  assert.deepEqual(f.polls.map(p => p.offset), [0, 5, 5]);
  assert.deepEqual(f.delivered, [4]);
});

test("an earlier webhook at the same host never exposes its path, token or query", async t => {
  for (const primary of [true, false]) {
    const f = await fixture(t, primary);
    f.api.hook = origin + "/private/" + botToken + "?old=1";
    const result = await f.setup.act("telegram-connect", connect, { origin });
    assert(result.action === "telegram-connect" && result.state === "in-use");
    assert.equal(result.otherWebhook, "community.example");
    assert(!JSON.stringify(result).includes(botToken));
    assert.deepEqual(f.calls, ["getMe", "getWebhookInfo"]);
  }
});

test("a rolled-back receipt returns 503 on the webhook and retries the same update when polling", async t => {
  const f = await fixture(t);
  await f.connect();
  const update = f.bot.message("/help", 18);
  f.bot.database.exec(`CREATE TEMP TRIGGER refuse_ready BEFORE INSERT ON telegram_journal
    WHEN NEW.key LIKE 'update-ready:%' BEGIN SELECT RAISE(ABORT,'no space'); END;`);
  const webhook = await f.bot.webhook(update);
  assert.equal(webhook.status, 503);
  assert(!(await webhook.text()).includes("no space"));
  const { waits, wait } = retryClock();
  f.api.next = async ({ offset }) => offset === 0 ? ok([update]) : undefined;
  await f.start(f.setup, wait);
  await until(() => waits.length === 1);
  assert.deepEqual(f.polls.map(p => p.offset), [0]);
  assert.equal(f.bot.store.get("update:" + actor.communityId + ":" + actor.botId + ":18"), undefined);
  assert.equal(JSON.parse(await readFile(f.setup.statePath, "utf8")).lastRefusal, undefined);
  f.bot.database.exec("DROP TRIGGER refuse_ready");
  waits[0]!.finish();
  await until(() => f.polls.length === 3);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 19]);
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, 1);
});

test("chat ordering survives a restart but an old high number cannot silence a new sequence", async t => {
  const f = await fixture(t);
  await f.bot.webhook(f.bot.message("/songs", 900000));
  await f.bot.bot.tick();
  const snapshot = f.bot.database.prepare("SELECT key,value FROM telegram_journal").all() as
    { key: string; value: string }[];
  const restarted = await botFixture({ guestsOnly: true, snapshot });
  t.after(restarted.dispose);
  restarted.advance(86_400_000 - 1);
  await restarted.webhook(restarted.message("/start", 100));
  await restarted.bot.tick();
  assert.equal(restarted.sent.length, 0);
  restarted.advance(2);
  await restarted.webhook(restarted.message("/start", 101));
  await restarted.bot.tick();
  assert(restarted.sent.some(row => row.message.kind === "text" && row.message.home));
});

test("a lower /stop works after a quiet week and fences an earlier song choice", async t => {
  const f = await fixture(t);
  // The guest bot has no account row before the first song.
  await f.bot.command("/start");
  const home = f.bot.sent.find(row => row.message.kind === "text" && row.message.home);
  assert(home && home.message.kind === "text");
  const button = home.message.buttons!.flat().find(item => item.data);
  assert(button?.data);
  const chosen = await f.bot.webhook({
    update_id: 2,
    callback_query: {
      id: "choose-song", from: { id: Number(actor.userId) }, data: button.data,
      message: { message_id: home.messageId, chat: { id: Number(actor.userId), type: "private" },
        from: { id: Number(actor.botId), is_bot: true } },
    },
  });
  assert.equal(chosen.status, 200);
  await f.bot.bot.tick();
  const lesson = f.bot.study.session(actor).view.id;
  await f.bot.webhook(f.bot.message("/songs", 900000));
  await f.bot.bot.tick();
  f.bot.advance(7 * 86_400_000 + 1);
  await f.bot.webhook(f.bot.message("/stop", 100));
  await f.bot.bot.tick();
  assert.equal(f.bot.trial.get(actor, lesson).status, "abandoned");
  const sent = f.bot.sent.length;
  await f.bot.webhook(f.bot.message("/songs", 99));
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, sent);
});

test("a legacy chat number without a time cannot silence a new command", async t => {
  const f = await fixture(t);
  f.bot.store.set("control:" + actorKey(actor), 900000);
  await f.bot.command("/start");
  assert(f.bot.sent.some(row => row.message.kind === "text" && row.message.home));
});

test("one failed state read after setup resumes one reader at the saved offset", async t => {
  const f = await fixture(t);
  await f.connect();
  const saved = JSON.parse(await readFile(f.setup.statePath, "utf8"));
  saved.nextUpdate = { offset: 72, at: Math.floor(Date.now() / 1000) };
  await writeFile(f.setup.statePath, JSON.stringify(saved));

  // Reconciliation succeeds. Only the reader's first open of this state file fails.
  const open = fs.promises.open;
  let reads = 0;
  fs.promises.open = async (...args) => {
    if (args[0] === f.setup.statePath && ++reads === 2)
      throw Object.assign(new Error("read failed"), { code: "EIO" });
    return open(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { fs.promises.open = open; syncBuiltinESMExports(); });

  const owner = await f.open();
  const { waits, wait } = retryClock();
  const stop = await f.start(owner, wait);
  await until(() => waits.length === 1);
  assert.equal(waits[0]!.ms, 1000);
  assert.equal(f.polls.length, 0);
  assert.equal((await owner.read()).polling, "stopped");
  await assert.rejects(f.start(), /telegram_polling_active/);
  waits[0]!.finish();
  await until(() => f.polls.length === 1);
  assert.equal((await owner.read()).polling, "connected");
  await stop();
  assert.deepEqual(f.polls.map(p => p.offset), [72]);
  assert.equal(f.api.aborted, 1);
  assert.deepEqual(JSON.parse(await readFile(owner.statePath, "utf8")), saved);
});

test("an unreadable lease pauses fetching, a proven loss stops it and Settings follows the reader", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  f.api.leaseReadError = true;
  await f.start(f.setup, wait);
  await until(() => waits.length === 1);
  assert.equal(waits[0]!.ms, 1000);
  assert.equal(f.polls.length, 0);
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
  f.api.leaseReadError = false;
  f.api.next = async () => ok([]);
  waits[0]!.finish();
  await until(() => waits.length === 2);
  assert.equal(f.polls.length, 1);
  assert.match(telegramValue(await f.setup.read()).text, /Connected/);
  f.api.leaseReadError = true;
  waits[1]!.finish();
  await until(() => waits.length === 3);
  assert.equal(f.polls.length, 1);
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
  f.api.held = false;
  waits[2]!.finish();
  await delay(100);
  assert.equal(waits.length, 3);
  assert.equal(f.polls.length, 1);
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
});

test("a stopped polling service never appears connected in Settings", async t => {
  const f = await fixture(t);
  await f.connect();
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
  const stop = await f.start();
  await until(() => f.polls.length === 1);
  assert.match(telegramValue(await f.setup.read()).text, /Connected/);
  await stop();
  assert.doesNotMatch(telegramValue(await f.setup.read()).text, /Connected/);
});

// An alarm can run a week after receipt. Neither a late command nor a late
// stop can renew the previous sequence, even if it runs first after restart.
for (const queued of ["/songs", "/stop"]) {
  test("a queued " + queued + " keeps its arrival time across a quiet week and restart", async t => {
    const source = await botFixture();
    t.after(source.dispose);
    await source.choose();
    const lesson = source.study.session(actor).view.id;
    assert.equal((await source.webhook(source.message(queued, 900000))).status, 200);
    const snapshot = source.database.prepare("SELECT key,value FROM telegram_journal").all() as
      { key: string; value: string }[];
    const restarted = await botFixture({ snapshot });
    t.after(restarted.dispose);
    restarted.advance(7 * 86_400_000 + 1);
    await restarted.bot.tick();
    assert(restarted.sent.some(row => row.message.kind === "text"));
    const before = restarted.sent.length;
    await restarted.webhook(restarted.message("/start", 100));
    await restarted.bot.tick();
    assert(restarted.sent.slice(before).some(row => row.message.kind === "text" && row.message.home));
    await restarted.webhook(restarted.message("/stop", 101));
    await restarted.bot.tick();
    assert.equal(restarted.trial.get(actor, lesson).status, "abandoned");
    const afterStop = restarted.sent.length;
    await restarted.webhook(restarted.message("/songs", 99));
    await restarted.bot.tick();
    assert.equal(restarted.sent.length, afterStop);
  });
}

test("a late high-numbered stop cannot replace a newer sequence or end its lesson", async t => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.webhook(f.message("/stop", 900000));
  f.advance(7 * 86_400_000 + 1);
  // Process the new arrival before the older pending stop.
  await f.webhook(f.message("/start", 100));
  await f.bot.processUpdate("update:" + actor.communityId + ":" + actor.botId + ":100");
  const lesson = await f.study.start(actor, "song-one", "100");
  await f.bot.tick();
  assert.equal(f.trial.get(actor, lesson.id).status, "active");
  const before = f.sent.length;
  await f.webhook(f.message("/songs", 101));
  await f.bot.tick();
  assert(f.sent.slice(before).some(row => row.message.kind === "text" && row.message.home));
});

// Force the real atomic rename to fail even on a runner that can write
// through read-only permission bits. Restore the last committed file before
// Settings reads it, just as after a write failure with no space left.
async function blockStateWrite(setup: Setup) {
  const saved = setup.statePath + ".saved";
  await rename(setup.statePath, saved);
  await mkdir(setup.statePath, { mode: 0o700 });
  return async () => {
    await rmdir(setup.statePath);
    await rename(saved, setup.statePath);
  };
}

for (const status of [401, 409]) {
  test("a failed warning write keeps the " + status + " warning and remaining delay through a check", async t => {
    const f = await fixture(t);
    await f.connect();
    const { waits, wait } = retryClock();
    let restore!: () => Promise<void>;
    f.api.next = async () => {
      if (f.polls.length === 1) {
        restore = await blockStateWrite(f.setup);
        return new Response(null, { status });
      }
      return ok([]);
    };
    await f.start(f.setup, wait);
    await until(() => waits.length === 1);
    await restore();
    const ms = status === 401 ? 900_000 : 60_000;
    assert.equal(waits[0]!.ms, ms);
    assert.equal(JSON.parse(await readFile(f.setup.statePath, "utf8")).polling, "connected");
    assert.equal(telegramValue(await f.setup.read()).warning, true);
    assert.equal((await f.setup.act("telegram-check", {}, { origin })).state,
      status === 401 ? "declined" : "unavailable");
    await until(() => waits.length === 2);
    assert(waits[0]!.signal.aborted);
    assert(waits[1]!.ms > 0 && waits[1]!.ms <= ms);
    assert.equal(f.polls.length, 1);
    assert.equal(telegramValue(await f.setup.read()).warning, true);
    waits[1]!.finish();
    await until(() => waits.length === 3);
    assert.deepEqual(f.polls.map(p => p.offset), [0, 0]);
    assert.equal(telegramValue(await f.setup.read()).text, "Connected");
  });
}

test("a failed offset write leaves the receipt replayable without a second job", async t => {
  const f = await fixture(t);
  await f.connect();
  const { waits, wait } = retryClock();
  let restore!: () => Promise<void>;
  const webhook = f.bot.webhook;
  f.bot.webhook = async (...args) => {
    const response = await webhook(...args);
    if (f.delivered.length === 1) restore = await blockStateWrite(f.setup);
    return response;
  };
  f.api.next = async ({ offset }) => offset === 0 ? ok([f.bot.message("/help", 92)]) : undefined;
  await f.start(f.setup, wait);
  await until(() => waits.length === 1);
  await restore();
  assert.equal(JSON.parse(await readFile(f.setup.statePath, "utf8")).nextUpdate, undefined);
  assert.deepEqual(f.polls.map(p => p.offset), [0]);
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, 1);
  waits[0]!.finish();
  await until(() => f.polls.length === 3);
  assert.deepEqual(f.polls.map(p => p.offset), [0, 0, 93]);
  await f.bot.bot.tick();
  assert.equal(f.bot.sent.length, 1);
});
