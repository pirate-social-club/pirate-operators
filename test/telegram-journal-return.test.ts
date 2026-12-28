import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { settleTelegram } from "../deploy/linux/community-return-settle.ts";
import { TelegramBot, type UpdateReceipt } from "../services/telegram-bot.ts";
import type { TelegramOutbound } from "../services/telegram-outbox.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { journalSite } from "./fixtures/telegram-journal-return.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

// Failures to catch: treating every absent store as damage, forgetting prior
// use on disconnect, confirming lost history, or answering a handled update twice.
for (const enabled of [false, true])
  test(`a site with Telegram ${enabled ? "skipped at setup" : "never enabled"} needs no journal`, async t => {
    const site = await journalSite(t, enabled);
    if (enabled) {
      const wizard = await site.setup(site.state);
      assert.equal((await wizard.act("telegram-skip", {}, {})).state, "skipped");
      assert.equal((await wizard.read()).generation, 0);
    }
    const copy = await site.copyAndPlace();
    assert.deepEqual(copy.problems, []);
    assert.equal(copy.receipt, "sha256");
    assert.equal(copy.advanced, true);
    assert(!existsSync(copy.path));
  });

async function usedSite(t: TestContext, disconnected: boolean) {
  const site = await journalSite(t);
  const connected = await site.connect(site.state, 0);
  assert(connected.state === "connected" && connected.generation === actor.generation);
  const who = { ...actor, communityId: site.communityId };
  await mkdir(dirname(site.file), { recursive: true, mode: 0o700 });
  const source = await botFixture({ path: site.file, communityId: who.communityId, guestsOnly: true });
  try {
    const lesson = await source.study.start(who, "song-one", "first");
    await source.command("/resume");
    await source.answer();
    const view = source.study.session(who).view, history = source.trial.history(who, lesson.id);
    assert.equal(view.progress.resolved, 1);
    assert.equal(history.publication, "never");
    assert(history.lines.some(line => line.firstPassOutcome === "correct"));

    source.deliveryMode("unknown");
    const { update, response } = await source.command("/help");
    assert.equal(response.status, 200);
    const key = `update:${who.communityId}:${who.botId}:${update.update_id}`;
    const receipt = source.store.get<UpdateReceipt>(key);
    assert(receipt && receipt.state === "complete");
    const waiting = source.store.entries<TelegramOutbound>("outbox:").filter(row => row.value.state === "unknown");
    assert.equal(waiting.length, 1);
    const [delivery] = waiting;
    assert.equal(delivery.value.effectId, source.sent.at(-1)!.effectId);
    if (disconnected) {
      const wizard = await site.setup(site.state);
      const result = await wizard.act("telegram-disconnect", { baseGeneration: who.generation }, { origin: site.origin });
      assert.equal(result.state, "disconnected");
      source.grants.configure({ ...who, enabled: false });
    }
    return { site, who, history, view, key, receipt, update, delivery, now: source.now() };
  } finally { source.dispose(); }
}

type UsedSite = Awaited<ReturnType<typeof usedSite>>;

async function replay(t: TestContext, source: UsedSite, path: string, generation: number) {
  // The runtime creates its store on first use. Only mount after the Wizard
  // accepts the same bot, so a refused reconnect cannot manufacture a journal.
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const next = { ...source.who, generation };
  const f = await botFixture({ path, communityId: next.communityId, guestsOnly: true });
  t.after(f.dispose);
  f.grants.configure({ ...next, enabled: true });
  keepTelegramChats(f.store, next, f.now());
  const bot = new TelegramBot({ ...f.botOptions, scope: next });
  const response = await bot.webhook(new Request(source.site.origin + "/api/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": bot.webhookSecret },
    body: JSON.stringify(source.update),
  }));
  assert.equal(response.status, 200);
  await bot.tick();
  f.advance(60_000);
  await bot.tick();
  assert.equal(f.speechCalls(), 0);
  return { f, next };
}

for (const disconnected of [false, true]) {
  const state = disconnected ? "disconnected after use" : "connected";
  test(`intact journal preserves the private lesson and cancels uncertain delivery when ${state}`, async t => {
    const source = await usedSite(t, disconnected);
    const { site, who, view, history, key, receipt, delivery } = source;
    const copy = await site.copyAndPlace();
    assert.deepEqual(copy.problems, []);
    assert.equal(copy.advanced, true);
    assert(existsSync(copy.path));
    assert.deepEqual(settleTelegram(copy.path, source.now), { messages: 1, updates: 0, recordings: 0 });
    const wizard = await site.setup(copy.placed);
    assert.equal((await wizard.read()).state, "disconnected");
    const result = await site.connect(copy.placed, who.generation);
    assert(result.state === "connected" && result.generation > who.generation);
    const { f, next } = await replay(t, source, copy.path, result.generation);
    assert.equal(f.sendCalls(), 0);
    assert.deepEqual(f.study.session(next).view, view);
    assert.deepEqual(f.trial.history(next, view.id), history);
    assert.equal(f.store.get<UpdateReceipt>(key)?.fingerprint, receipt.fingerprint);
    assert.equal(f.store.get<UpdateReceipt>(key)?.state, "complete");
    const cancelled = f.store.get<TelegramOutbound>(delivery.key);
    assert.equal(cancelled?.effectId, delivery.value.effectId);
    assert.equal(cancelled?.state, "cancelled");
    assert.equal(cancelled?.failure, "community_return");
  });

  test(`missing journal cannot earn a receipt or repeat an update when ${state}`, async t => {
    const source = await usedSite(t, disconnected);
    const { site, who } = source;
    await rm(site.file);
    const copy = await site.copyAndPlace();
    assert(!existsSync(copy.path));
    const wizard = await site.setup(copy.placed);
    const saved = await wizard.read();
    assert.equal(saved.generation, who.generation);
    assert.equal(saved.state, "disconnected");
    const result = await site.connect(copy.placed, saved.generation);
    const sends = result.state === "connected" ? (await replay(t, source, copy.path, result.generation)).f.sendCalls() : 0;
    // Collect both observations even if the copy was incorrectly confirmed.
    assert.deepEqual({ ...copyStatus(copy), sends }, { ...incomplete, sends: 0 });
  });
}

type Copy = Awaited<ReturnType<UsedSite["site"]["copyAndPlace"]>>;
const incomplete = { journalReported: true, receipt: undefined, advanced: false };
function copyStatus(copy: Copy) {
  return { journalReported: copy.problems.some(row => /telegram/i.test(row.object + " " + row.reason)),
    receipt: copy.receipt, advanced: copy.advanced };
}

test("unreadable update in valid SQLite preserves recovery evidence without a complete receipt", async t => {
  const { site, key, delivery, now } = await usedSite(t, false);
  const db = new DatabaseSync(site.file);
  try {
    assert.equal(db.prepare("UPDATE telegram_journal SET value='{' WHERE key=?").run(key).changes, 1);
  } finally { db.close(); }
  const copy = await site.copyAndPlace();
  assert.throws(() => settleTelegram(copy.path, now), /malformed JSON/);
  const recovered = new DatabaseSync(copy.path, { readOnly: true });
  try {
    const row = recovered.prepare("SELECT value FROM telegram_journal WHERE key=?");
    assert.equal(row.get(key)?.value, "{");
    assert.deepEqual(JSON.parse(String(row.get(delivery.key)?.value)), delivery.value);
  } finally { recovered.close(); }
  assert.deepEqual(copyStatus(copy), incomplete);
});

test("unreadable Telegram database still leaves a partial copy for recovery", async t => {
  const { site } = await usedSite(t, false);
  await writeFile(site.file, "damaged SQLite header");
  const copy = await site.copyAndPlace();
  const saved = JSON.parse(await readFile(join(copy.placed, "wizard/telegram-bot/state.json"), "utf8"));
  assert.equal(saved.generation, actor.generation);
  assert.deepEqual(copyStatus(copy), incomplete);
});
