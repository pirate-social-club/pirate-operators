import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { TelegramCopy } from "../deploy/linux/community-copy-telegram.ts";
import { TelegramError } from "../packages/telegram/contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import type { TelegramAlarmStorage } from "../services/telegram-alarm.ts";
import { TelegramBot, type UpdateReceipt } from "../services/telegram-bot.ts";
import { telegramCleanup } from "../services/telegram-cleanup.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { journalSite } from "./fixtures/telegram-journal-return.ts";
import { botFixture } from "./telegram-bot-fixture.ts";

const week = 7 * 86_400_000;

// A late write can miss a crash, a retry can invent legacy evidence, and
// acceptance time can hide the difference between loss and normal expiry.
async function lesson(t: TestContext, site?: Awaited<ReturnType<typeof journalSite>>) {
  const f = await botFixture({ guestsOnly: true, ...(site && { path: site.file, communityId: site.communityId }) });
  t.after(f.dispose);
  const actor = f.botOptions.scope;
  if (site) f.advance(Date.now() - week - 1000 - f.now());
  await f.study.start(actor, "song-one", "first");
  await f.command("/resume");
  const update = f.voiceUpdate();
  const key = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;
  const jobs = () => f.store.entries<TelegramStudyWork>("speech-job:");
  f.files.read = async () => {
    throw Object.assign(new Error("recording unavailable"), { status: 404 });
  };
  return { f, update, key, jobs };
}

for (const legacy of [false, true]) {
  test(`interrupted voice acceptance keeps the original ${legacy ? "legacy job" : "receipt"} on retry`, async t => {
    const { f, update, key, jobs } = await lesson(t);
    const createdAt = f.now();
    assert.equal((await f.webhook(update)).status, 200);
    f.advance(20_000);

    // Interrupt immediately after the first commit that exposes the job.
    const commit = f.store.transaction.bind(f.store);
    f.store.transaction = <T>(operation: () => T) => {
      const result = commit(operation);
      if (jobs().length) {
        f.store.transaction = commit;
        throw new TelegramError("telegram_unavailable", 503);
      }
      return result;
    };
    await assert.rejects(f.bot.processUpdate(key), /telegram_unavailable/);
    const [row] = jobs();
    assert.equal(row.value.state, "queued");
    assert.deepEqual(row.value.updateReceipt, { updateId: update.update_id, createdAt });
    assert.equal(f.store.get<UpdateReceipt>(key)?.state, "processing");
    if (legacy) {
      const { updateReceipt: _receipt, ...old } = row.value;
      f.store.set(row.key, old);
    }
    f.advance(30_000);
    await f.bot.tick();
    assert.equal(f.store.get<UpdateReceipt>(key)?.state, "complete");
    assert.equal(jobs().length, 1);
    const [retried] = jobs();
    assert.equal(retried.key, row.key);
    assert.equal(retried.value.state, "applied");
    assert.deepEqual(retried.value.updateReceipt, legacy ? undefined : row.value.updateReceipt);
    assert.equal(f.speechCalls(), 0);
  });
}

function rows(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT key,value FROM telegram_journal ORDER BY key").all(); }
  finally { db.close(); }
}

// Commit cleanup between the sample and the first read in the backup round.
// The prompt predates the cutoff. Only the voice job crosses it.
function commitDuringCapture(t: TestContext, writer: DatabaseSync, path: string, at: number, afterRead?: () => void) {
  const hold = TelegramCopy.prototype.hold, exec = DatabaseSync.prototype.exec;
  let rounds = 0, reads = 0;
  t.mock.timers.setTime(at - 1);
  t.mock.method(TelegramCopy.prototype, "hold", function (this: TelegramCopy) {
    rounds++;
    hold.call(this);
  });
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (rounds === 2 && this !== writer && this.location() === path && /^BEGIN/i.test(sql)) {
      if (++reads === 1) {
        t.mock.timers.tick(1);
        exec.call(writer, "COMMIT");
        exec.call(this, sql);
        // A redated WAL view would miss this second commit.
        afterRead?.();
        return;
      }
    }
    exec.call(this, sql);
  });
  return () => reads;
}

const captureTime = Date.now();
const histories = ["expired", "lost recent", "intact recent", "legacy expired", "legacy lost"];
for (const mode of ["wal", "delete"]) {
  const cases = mode === "wal" ? [...histories, "wrong actor", "wrong time", "invalid ID", "legacy intact"] : histories;
  for (const history of cases) test(`${mode} copy of a delayed voice refusal after same-bot rotation (${history})`, async t => {
    t.mock.timers.enable({ apis: ["Date"], now: captureTime });
    const site = await journalSite(t);
    assert.equal((await site.connect(site.state, 0)).state, "connected");
    await mkdir(dirname(site.file), { recursive: true, mode: 0o700 });
    const { f, update, key, jobs } = await lesson(t, site);
    const actor = f.botOptions.scope;
    assert.equal(f.database.prepare("PRAGMA journal_mode=" + mode).get()?.journal_mode, mode);
    const cutoff = f.now() + 1000;
    const expired = history.endsWith("expired");
    const createdAt = expired ? cutoff : cutoff + 1;
    f.advance(createdAt - f.now());
    assert.equal((await f.webhook(update)).status, 200);
    f.advance(cutoff + 20_000 - f.now());
    await f.bot.tick();
    const [original] = jobs();
    assert.equal(original.value.acceptedAt, cutoff + 20_000);
    assert.equal(original.value.failure, "telegram_recording_unreadable");
    assert.equal(original.value.state, "applied");
    assert.equal(original.value.voice, null);
    const refusals = () => f.sent.filter(row => row.effectId === `outcome:${original.value.id}:0`);
    assert.equal(refusals().length, 1);
    assert.equal(f.store.get<UpdateReceipt>(key)?.state, "complete");

    const next = { ...actor, generation: actor.generation + 1 };
    const rotated = await site.connect(site.state, actor.generation);
    assert(rotated.state === "connected" && rotated.generation === next.generation);
    f.grants.configure({ ...next, enabled: true });
    keepTelegramChats(f.store, next, f.now());
    f.advance(captureTime - f.now());
    const crossing = history === "expired" || history === "lost recent";
    if (crossing) f.database.exec("BEGIN");
    const alarms = {
      getAlarm: async () => null,
      setAlarm: async () => {},
      transaction: async (operation: (own: unknown) => Promise<unknown>) => operation(alarms),
    } as unknown as TelegramAlarmStorage;
    await telegramCleanup(Object.assign(alarms, f.storage), async () => {});
    assert.equal(f.store.get<UpdateReceipt>(key)?.createdAt, expired ? undefined : createdAt);
    if (history === "lost recent" || history === "legacy lost") f.store.delete(key);
    if (history === "intact recent") {
      const bot = new TelegramBot({ ...f.botOptions, scope: next });
      const sends = f.sendCalls();
      const response = await bot.webhook(new Request("https://community.example/api/telegram/webhook", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": bot.webhookSecret },
        body: JSON.stringify(update),
      }));
      assert.equal(response.status, 200);
      await bot.tick();
      assert.equal(f.sendCalls(), sends);
    } else if (expired || history === "lost recent" || history === "legacy lost") {
      assert.equal(f.store.get(key), undefined);
    }
    assert.equal(jobs().length, 1);
    const [remaining] = jobs();
    assert.equal(remaining.key, original.key);
    assert.deepEqual(remaining.value.actor, next);
    assert.deepEqual(remaining.value.updateReceipt, { updateId: update.update_id, createdAt });
    assert.equal(refusals().length, 1);
    assert.equal(f.speechCalls(), 0);

    if (history.startsWith("legacy")) {
      const { updateReceipt: _receipt, ...old } = remaining.value;
      f.store.set(remaining.key, old);
    }
    if (history === "wrong actor") {
      const receipt = f.store.get<UpdateReceipt>(key)!;
      receipt.update.actor = { ...next, userId: "70002", chatId: "70002" };
      f.store.set(key, receipt);
    }
    if (history === "wrong time" || history === "invalid ID") {
      const updateReceipt = history === "wrong time"
        ? { updateId: update.update_id, createdAt: cutoff }
        : { updateId: -1, createdAt: cutoff };
      f.store.set(remaining.key, { ...remaining.value, updateReceipt });
    }

    if (crossing) assert(rows(site.file).some(row => row.key === key));
    const reads = crossing && commitDuringCapture(t, f.database, site.file, captureTime,
      mode === "wal" && expired ? () => f.store.set("cleanup-at", captureTime + 86_400_001) : undefined);
    const copy = await site.copyAndPlace();
    if (reads) assert.equal(reads(), expired ? 2 : 1);
    const accepted = history === "expired" || history === "intact recent";
    if (accepted) assert.deepEqual(copy.problems, []);
    else assert(copy.problems.some(row => row.object === "state/data/telegram"));
    assert.equal(copy.receipt, accepted ? "sha256" : undefined);
    assert.equal(copy.advanced, accepted);
    assert.deepEqual(rows(copy.path), rows(site.file));
    if (!accepted) assert.equal((await site.connect(copy.placed, next.generation)).state, "unavailable");
  });
}
