import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { createWeb2TelegramSetup } from "../apps/community-wizard/server/web2-telegram-setup.ts";
import { TelegramCopy } from "../deploy/linux/community-copy-telegram.ts";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { actorKey, TELEGRAM_HISTORY_MS, type ChatActor } from "../packages/telegram/contracts.ts";
import { TelegramDeliveryError } from "../packages/telegram/messages.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { telegramCleanup } from "../services/telegram-cleanup.ts";
import type { TelegramOutbound } from "../services/telegram-outbox.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { journalSite } from "./fixtures/telegram-journal-return.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

type Bot = Awaited<ReturnType<typeof botFixture>>;

async function cleanup(bot: Bot) {
  const alarms = {
    getAlarm: async () => null, setAlarm: async () => {},
    transaction: async (operation: (own: unknown) => Promise<unknown>) => operation(alarms),
  } as unknown as TelegramAlarmStorage;
  await telegramCleanup(Object.assign(alarms, bot.storage), async () => {});
}

function rows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT key,value FROM telegram_journal ORDER BY key").all(); }
  finally { db.close(); }
}

async function connectedSite(t: TestContext) {
  const site = await journalSite(t);
  assert.equal((await site.connect(site.state, 0)).state, "connected");
  await mkdir(dirname(site.file), { recursive: true, mode: 0o700 });
  const bot = await botFixture({ path: site.file, communityId: site.communityId, guestsOnly: true });
  return { bot, site };
}

async function roundTrip(t: TestContext,
  prepare: (bot: Bot, owner: string, site: Awaited<ReturnType<typeof journalSite>>) => Promise<void>,
  intact: boolean | ((bot: Bot, who: ChatActor) => Promise<void>) = false) {
  const { bot, site } = await connectedSite(t);
  try {
    bot.advance(Date.now() - bot.now());
    await prepare(bot, actorKey({ ...actor, communityId: site.communityId }), site);
  } finally { bot.dispose(); }
  const before = rows(site.file);
  const copy = await site.copyAndPlace();
  assert.deepEqual(rows(copy.path), before);
  if (intact) {
    assert.deepEqual(copy.problems, []);
    assert.equal(copy.receipt, "sha256");
    assert.equal(copy.advanced, true);
    if (typeof intact === "function") {
      settleTelegram(copy.path);
      const result = await site.connect(copy.placed, actor.generation);
      assert(result.state === "connected" && result.generation === 2);
      const who = { ...actor, communityId: site.communityId, generation: result.generation };
      const restored = await botFixture({ path: copy.path, communityId: site.communityId, guestsOnly: true });
      try {
        restored.advance(Date.now() - restored.now());
        restored.grants.configure({ ...who, enabled: true });
        keepTelegramChats(restored.store, who, restored.now());
        await intact(restored, who);
      } finally { restored.dispose(); }
    }
    return;
  }
  assert(copy.problems.some(row => row.object === "state/data/telegram"));
  assert.equal(copy.receipt, undefined);
  assert.equal(copy.advanced, false);
  let requests = 0;
  const wizard = await createWeb2TelegramSetup({
    directory: join(copy.placed, "wizard/telegram-bot"), apiOrigin: "https://bot.invalid",
    async transport() { requests++; throw Error("unexpected_bot_request"); },
  });
  assert.equal((await wizard.read()).state, "disconnected");
  const result = await wizard.act("telegram-connect", {
    baseGeneration: actor.generation, botToken: actor.botId + ":" + randomBytes(24).toString("base64url"),
    requestId: randomBytes(16).toString("hex"),
  }, { origin: site.origin });
  assert.equal(result.state, "unavailable");
  assert.equal(requests, 0);
}

for (const damage of ["lost sequence", "inflated sequence", "head beyond allocation", "missing ID", "wrong ID", "orphan ID"]) {
  test(`a sent reply with ${damage} keeps its evidence and blocks reconnect`, t => roundTrip(t, async (bot, owner) => {
    await bot.command("/help");
    const { store } = bot;
    const [row] = store.entries<TelegramOutbound>("outbox:");
    assert.equal(row.value.state, "sent");
    assert.equal(store.get("outbox-sequence:" + owner), 1);
    assert.equal(store.get("outbox-head:" + owner), 2);
    const id = `delivered:${owner}:${row.value.effectId}`;
    assert.equal(store.get(id), row.value.messageId);
    if (damage === "lost sequence") store.delete("outbox-sequence:" + owner);
    if (damage === "inflated sequence") store.set("outbox-sequence:" + owner, 2);
    if (damage === "head beyond allocation") store.set("outbox-head:" + owner, 3);
    if (damage === "missing ID") store.delete(id);
    if (damage === "wrong ID") store.set(id, row.value.messageId! + 1);
    if (damage === "orphan ID") {
      store.delete(store.entries("update:")[0].key);
      store.delete(store.entries("outbox-effect:")[0].key);
      store.delete(row.key);
    }
  }));
}

for (const damage of ["none", "head", "sequence"]) {
  test(`an empty queue after cleanup ${damage === "none" ? "remains valid" : "cannot lose its " + damage}`, t => roundTrip(t, async (bot, owner) => {
    bot.advance(-8 * 86_400_000);
    await bot.command("/help");
    await cleanup(bot);
    assert.equal(bot.store.entries("outbox:").length, 0);
    assert.equal(bot.store.entries("delivered:").length, 0);
    assert.equal(bot.store.get("outbox-head:" + owner), 2);
    assert.equal(bot.store.get("outbox-sequence:" + owner), 1);
    if (damage !== "none") bot.store.delete(`outbox-${damage}:${owner}`);
  }, damage === "none"));
}

for (const damage of ["none", "skipped waiting row", "interior gap", "low sequence"]) {
  test(`a new queue ${damage === "none" ? "allows an implicit first head" : "rejects a " + damage}`, t => roundTrip(t, async (bot, owner) => {
    const who = bot.botOptions.scope;
    for (const effect of ["first", "middle", "last"]) bot.outbox.enqueue(who, effect, { kind: "text", text: effect });
    assert.equal(bot.store.get("outbox-head:" + owner), undefined);
    if (damage === "skipped waiting row") bot.store.set("outbox-head:" + owner, 2);
    if (damage === "low sequence") bot.store.set("outbox-sequence:" + owner, 2);
    if (damage === "interior gap") {
      const middle = bot.store.entries("outbox:")[1];
      const index = bot.store.entries<string>("outbox-effect:").find(row => row.value === middle.key);
      assert(index);
      bot.store.delete(index.key);
      bot.store.delete(middle.key);
    }
  }, damage === "none"));
}

test("a delivered nested effect keeps its complete ID after cleanup of an earlier slot", t => roundTrip(t, async (bot, owner) => {
  bot.advance(-8 * 86_400_000);
  await bot.command("/help");
  bot.advance(8 * 86_400_000);
  await bot.command("/help");
  const { value } = bot.store.entries<TelegramOutbound>("outbox:")[1];
  const nested = value.effectId + ":unsent";
  bot.outbox.enqueue(value.actor, nested, { kind: "text", text: "Follow-up" });
  assert.equal(await bot.outbox.drain(value.actor), 1);
  assert(bot.store.get(`delivered:${owner}:${nested}`));
  await cleanup(bot);
  assert.deepEqual(bot.store.entries<TelegramOutbound>("outbox:").map(row => row.value.sequence), [2, 3]);
}, true));

for (const missing of ["active-session", "session", "trial", "lesson-pending", "speech-job", "current attempt", "none"]) {
  test(missing === "none" ? "a copied assessment applies once on resume" : `loss of ${missing} holds a saved assessment`, async t => {
    await roundTrip(t, async (bot, owner) => {
      const who = { ...actor, communityId: bot.botOptions.scope.communityId };
      const lesson = await bot.study.start(who, "song-one", "first");
      await bot.command("/resume");
      assert.equal((await bot.webhook(bot.voiceUpdate())).status, 200);
      for (const row of bot.store.entries<string>("update-ready:")) await bot.bot.processUpdate(row.value);
      const [ready] = bot.store.entries<string>("job-ready:");
      await bot.speech.work(ready.value);
      assert.equal(bot.store.get<TelegramStudyWork>("speech-job:" + ready.value)?.state, "assessed");
      assert.equal(bot.trial.record(who, lesson.id).state.currentAttemptId, ready.value);
      assert.equal(bot.store.get(`lesson-pending:${owner}:${lesson.id}`), ready.value);
      if (missing === "current attempt") {
        const record = bot.trial.record(who, lesson.id);
        bot.store.set(`trial:${owner}:${lesson.id}`, { ...record, state: { ...record.state, currentAttemptId: null } });
      } else if (missing !== "none") {
        const [entry] = bot.store.entries(missing + ":");
        assert(entry);
        bot.store.delete(entry.key);
      }
    }, missing === "none" && (async (restored, who) => {
      const view = await restored.study.resume(who);
      assert.equal(view.progress.resolved, 1);
      assert.deepEqual(await restored.study.resume(who), view);
      assert.equal(restored.speechCalls(), 0);
    }));
  });
}

for (const damage of ["none", "wrong community", "extra field"]) {
  test(`expired private history with ${damage === "none" ? "an intact record" : damage}`, async t => {
    let lesson: string;
    await roundTrip(t, async (bot, owner) => {
      bot.advance(-TELEGRAM_HISTORY_MS - 86_400_000);
      const who = { ...actor, communityId: bot.botOptions.scope.communityId };
      lesson = (await bot.study.start(who, "song-one", "old")).id;
      await bot.command("/resume");
      for (let i = 0; i < 4; i++) await bot.answer();
      assert.equal(bot.trial.history(who, lesson).lesson.status, "completed");
      await cleanup(bot);
      assert.throws(() => bot.trial.history(who, lesson), /telegram_history_expired/);
      const key = `trial:${owner}:${lesson}`, record = bot.store.get<object>(key);
      assert(record);
      if (damage === "wrong community") bot.store.set(key, { ...record, communityId: actor.communityId });
      if (damage === "extra field") bot.store.set(key, { ...record, state: {} });
    }, damage === "none" && (async (restored, who) => {
      assert.throws(() => restored.trial.history(who, lesson), /telegram_history_expired/);
      const next = await restored.study.start(who, "song-one", "new");
      assert.notEqual(next.id, lesson);
      assert.equal(next.status, "active");
    }));
  });
}

test("skipping after the first webhook declines keeps its allocation without requiring a journal", async t => {
  const site = await journalSite(t);
  let attempts = 0;
  const wizard = await createWeb2TelegramSetup({
    directory: join(site.state, "wizard/telegram-bot"), apiOrigin: "https://bot.invalid",
    async transport(input) {
      if (String(input).endsWith("/getMe"))
        return Response.json({ ok: true, result: { id: Number(actor.botId), is_bot: true, username: "lessons_bot" } });
      if (String(input).endsWith("/getWebhookInfo")) return Response.json({ ok: true, result: { url: "" } });
      assert(String(input).endsWith("/setWebhook"));
      attempts++;
      return Response.json({ ok: false, error_code: 401 }, { status: 401 });
    },
  });
  const result = await wizard.act("telegram-connect", {
    baseGeneration: 0, botToken: actor.botId + ":" + randomBytes(24).toString("base64url"),
    requestId: randomBytes(16).toString("hex"),
  }, { origin: site.origin });
  assert.equal(result.state, "declined");
  assert.equal(attempts, 1);
  assert.equal((await wizard.act("telegram-skip", {}, {})).state, "skipped");
  const copy = await site.copyAndPlace();
  assert.deepEqual(copy.problems, []);
  assert.equal(copy.receipt, "sha256");
  assert.equal(copy.advanced, true);
  const next = await site.connect(copy.placed, 0);
  assert(next.state === "connected" && next.generation === 2);
});

for (const scenario of ["retired", "recent sent", "recent pending"]) {
  test(`copy checks a missing update at the seven-day cutoff (${scenario})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await roundTrip(t, async bot => {
      const cutoff = Date.now() - 7 * 86_400_000;
      bot.advance(cutoff - bot.now() + (scenario === "retired" ? -10_000 : 1));
      assert.equal((await bot.webhook(bot.message("/help"))).status, 200);
      const [ready] = bot.store.entries<string>("update-ready:");
      await bot.bot.processUpdate(ready.value);
      if (scenario !== "recent pending") assert.equal(await bot.outbox.drain(bot.botOptions.scope), 1);
      await cleanup(bot);
      const [reply] = bot.store.entries<TelegramOutbound>("outbox:");
      assert.equal(reply.value.state, scenario === "recent pending" ? "pending" : "sent");
      assert(reply.value.nextAt > cutoff);
      assert.equal(bot.store.get(ready.value) === undefined, scenario === "retired");
      if (scenario !== "retired") bot.store.delete(ready.value);
    }, scenario === "retired");
  });
}

const delayedCopyTime = Date.now();
for (const mode of ["wal", "delete"]) {
  for (const offset of [0, 1]) {
    test(`${mode} cleanup commits between sample and first read (${offset ? "lost recent" : "retired at equality"})`, async t => {
      t.mock.timers.enable({ apis: ["Date"], now: delayedCopyTime });
      const { bot, site } = await connectedSite(t);
      try {
        assert.equal(bot.database.prepare("PRAGMA journal_mode=" + mode).get()?.journal_mode, mode);
        const cutoff = delayedCopyTime - 7 * 86_400_000;
        // Stage the alarm's writes at equality, keeping them invisible to the reader.
        const { ready } = await delayedReply(bot, cutoff, cutoff + offset, () => bot.database.exec("BEGIN"));
        assert.equal(bot.store.get(ready.value) === undefined, offset === 0);
        if (offset) bot.store.delete(ready.value);
        assert(rows(site.file).some(row => row.key === ready.value));

        // The first round only collects media. In the copy round, let the
        // writer commit after the clock sample but before the reader runs BEGIN.
        t.mock.timers.setTime(delayedCopyTime - 1);
        const hold = TelegramCopy.prototype.hold, exec = DatabaseSync.prototype.exec;
        let rounds = 0, committed = false;
        t.mock.method(TelegramCopy.prototype, "hold", function (this: TelegramCopy) {
          rounds++;
          hold.call(this);
        });
        t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
          if (rounds === 2 && !committed && this !== bot.database && this.location() === site.file && /^BEGIN/i.test(sql)) {
            t.mock.timers.tick(1);
            exec.call(bot.database, "COMMIT");
            committed = true;
            exec.call(this, sql);
            // WAL allows a second commit while the old view is pinned.
            // Only a fresh read can include this change in the confirmed copy.
            if (mode === "wal" && !offset) bot.store.set("cleanup-at", delayedCopyTime + 86_400_001);
            return;
          }
          exec.call(this, sql);
        });
        const copy = await site.copyAndPlace();
        assert(committed);
        assert.deepEqual(rows(copy.path), rows(site.file));
        assert.equal(copy.problems.some(row => row.object === "state/data/telegram"), offset === 1);
        assert.equal(copy.receipt, offset ? undefined : "sha256");
        assert.equal(copy.advanced, offset === 0);
      } finally { bot.dispose(); }
    });

    test(`${mode} copy crosses expiry after capture (${offset ? "lost recent" : "retired at equality"})`, async t => {
      t.mock.timers.enable({ apis: ["Date"], now: delayedCopyTime });
      await roundTrip(t, async bot => {
        assert.equal(bot.database.prepare("PRAGMA journal_mode=" + mode).get()?.journal_mode, mode);
        const cutoff = delayedCopyTime - 7 * 86_400_000;
        const { ready } = await delayedReply(bot, cutoff, cutoff + offset);
        assert.equal(bot.store.get(ready.value) === undefined, offset === 0);
        if (offset) bot.store.delete(ready.value);

        // Replay the prepared journal at delayedCopyTime. WAL pins it at
        // hold, while a rollback journal is first read at backup.
        if (mode === "delete") t.mock.timers.setTime(delayedCopyTime - 1);
        const snapshot = TelegramCopy.prototype.snapshot;
        t.mock.method(TelegramCopy.prototype, "snapshot", async function (this: TelegramCopy) {
          t.mock.timers.tick(1);
          await snapshot.call(this);
          t.mock.timers.tick(1);
        });
      }, offset === 0);
      assert.equal(Date.now(), delayedCopyTime + (mode === "wal" ? 2 : 1));
    });
  }
}

for (const scenario of ["expired", "lost recent", "legacy", "legacy with receipt", "mismatch", "invalid time"]) {
  test(`delayed replies sent at the same time use receipt creation (${scenario})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: delayedCopyTime });
    await roundTrip(t, async bot => {
      const cutoff = Date.now() - 7 * 86_400_000;
      const expired = ["expired", "legacy", "invalid time"].includes(scenario);
      const createdAt = cutoff + (expired ? -10_000 : 1);
      const { ready, reply } = await delayedReply(bot, cutoff, createdAt);
      assert.equal(bot.store.get(ready.value) === undefined, expired);
      if (scenario === "lost recent") bot.store.delete(ready.value);
      if (scenario.startsWith("legacy")) bot.store.set(reply.key, { ...reply.value, receiptCreatedAt: undefined });
      if (scenario === "mismatch") bot.store.set(reply.key, { ...reply.value, receiptCreatedAt: cutoff });
      if (scenario === "invalid time") bot.store.set(reply.key, { ...reply.value, receiptCreatedAt: 0 });
    }, scenario === "expired" || scenario === "legacy with receipt");
  });
}

async function delayedReply(bot: Bot, cutoff: number, createdAt: number, beforeCleanup?: () => void) {
  bot.advance(createdAt - bot.now());
  assert.equal((await bot.webhook(bot.message("/help"))).status, 200);
  const [ready] = bot.store.entries<string>("update-ready:");
  bot.advance(cutoff + 20_000 - bot.now());
  await bot.bot.processUpdate(ready.value);
  bot.advance(30_000);
  assert.equal(await bot.outbox.drain(bot.botOptions.scope), 1);
  beforeCleanup?.();
  await cleanup(bot);
  const [reply] = bot.store.entries<TelegramOutbound>("outbox:");
  assert.equal(reply.value.state, "sent");
  assert.equal(reply.value.receiptCreatedAt, createdAt);
  return { ready, reply };
}

test("an old pending schedule cannot date a legacy reply without its receipt", t => roundTrip(t, async bot => {
  bot.advance(-8 * 86_400_000);
  assert.equal((await bot.webhook(bot.message("/help"))).status, 200);
  const [ready] = bot.store.entries<string>("update-ready:");
  await bot.bot.processUpdate(ready.value);
  const [reply] = bot.store.entries<TelegramOutbound>("outbox:");
  bot.store.set(reply.key, { ...reply.value, receiptCreatedAt: undefined });
  await cleanup(bot);
  assert.equal(bot.store.get(ready.value), undefined);
  assert.equal(bot.store.get<TelegramOutbound>(reply.key)?.state, "pending");
}));

test("a retry across cleanup and token rotation passes the receipt time to a later unpin", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await roundTrip(t, async (bot, _owner, site) => {
    const cutoff = Date.now() - 7 * 86_400_000;
    bot.advance(cutoff - 60_000 - bot.now());
    await bot.command("/songs");
    bot.advance(60_000);
    assert.equal((await bot.webhook(bot.message("/songs"))).status, 200);
    const [ready] = bot.store.entries<string>("update-ready:");
    await bot.bot.processUpdate(ready.value);
    bot.advance(Date.now() - bot.now());
    const { delivery } = bot.outbox, send = delivery.send;
    delivery.send = async () => { throw new TelegramDeliveryError("retry", "known_failed"); };
    assert.equal(await bot.outbox.drain(bot.botOptions.scope), 0);
    delivery.send = send;
    await cleanup(bot);
    assert.equal(bot.store.get(ready.value), undefined);
    const next = { ...bot.botOptions.scope, generation: 2 };
    const result = await site.connect(site.state, actor.generation);
    assert(result.state === "connected" && result.generation === next.generation);
    bot.grants.configure({ ...next, enabled: true });
    keepTelegramChats(bot.store, next, bot.now());
    assert.equal(await bot.outbox.drain(next), 3);
    const replies = bot.store.entries<TelegramOutbound>("outbox:").map(row => row.value)
      .filter(row => row.effectId.startsWith(ready.value + ":"));
    assert.deepEqual(replies.map(row => row.payload.kind), ["text", "pin", "unpin"]);
    assert.equal(replies[0].tries, 2);
    for (const row of replies) assert.equal(row.receiptCreatedAt, cutoff);
  }, true);
});

const answerDamage = ["debit", "day", "prompt", "line"];
for (const [state, cases] of Object.entries({
  assessed: answerDamage,
  settling: [...answerDamage, "none"],
  refused: ["none"],
})) {
  for (const damage of cases) {
    const outcome = damage === "none" ? "permits copying" : `blocks copying after damage to the ${damage}`;
    test(`guest answer in state ${state} ${outcome}`, t => roundTrip(t, async bot => {
      const who = bot.botOptions.scope;
      const lesson = await bot.study.start(who, "song-one", "first");
      await bot.command("/resume");
      if (state === "settling") bot.speech.admission.resolve = async () => { throw Error("receipt_pending"); };
      if (state === "refused") bot.files.read = async () => { throw Object.assign(Error("unreadable"), { status: 400 }); };
      assert.equal((await bot.webhook(bot.voiceUpdate())).status, 200);
      for (const row of bot.store.entries<string>("update-ready:")) await bot.bot.processUpdate(row.value);
      const [ready] = bot.store.entries<string>("job-ready:");
      await bot.speech.work(ready.value);
      const key = "speech-job:" + ready.value, job = bot.store.get<TelegramStudyWork>(key)!;
      assert.equal(job.state, state);
      assert.equal(bot.trial.record(who, lesson.id).state.currentAttemptId, job.id);
      const debit = "trial-quota-debit:" + job.id;
      if (state === "refused") assert.equal(bot.store.get(debit), undefined);
      else {
        assert.equal(job.resolution?.state, "succeeded");
        assert.deepEqual(bot.store.get(debit), { actor: who, lessonId: lesson.id, day: job.reservedDay });
      }
      if (damage === "debit") bot.store.delete(debit);
      if (damage === "day") bot.store.set(debit, { actor: who, lessonId: lesson.id, day: job.reservedDay + 1 });
      if (damage === "prompt") bot.store.set(key, { ...job, promptKey: job.promptKey + "_other" });
      if (damage === "line") bot.store.set(key, { ...job, line: { ...job.line, text: "A different line" } });
    }, damage === "none"));
  }
}

for (const scenario of ["missing pointer", "missing index", "wrong index", "newer lesson", "intact"]) {
  test(`copy preserves access and expiry for completed guest history (${scenario})`, async t => {
    let id: string;
    await roundTrip(t, async (bot, owner) => {
      const who = bot.botOptions.scope;
      id = (await bot.study.start(who, "song-one", "first")).id;
      await bot.command("/resume");
      for (let i = 0; i < 4; i++) await bot.answer();
      assert.equal(bot.trial.history(who, id).lesson.status, "completed");
      assert.equal(bot.store.get("active-session:" + owner), id);
      const [first, other] = bot.store.entries<string>(`lesson-job:${owner}:${id}:`);
      assert.equal(bot.store.get<TelegramStudyWork>("speech-job:" + first.value)?.state, "applied");
      if (scenario === "missing pointer") bot.store.delete("active-session:" + owner);
      if (scenario === "missing index") bot.store.delete(first.key);
      if (scenario === "wrong index") bot.store.set(first.key, other.value);
      if (scenario === "newer lesson") assert.notEqual((await bot.study.start(who, "song-one", "second")).id, id);
    }, scenario === "newer lesson" || (scenario === "intact" && (async (restored, who) => {
      const history = await restored.views.history(who);
      assert(history.kind === "document" && history.lessonId === id);
      assert.equal((await restored.study.resume(who)).status, "completed");
    })));
  });
}
