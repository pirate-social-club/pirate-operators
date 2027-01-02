// A page of unchanged tokens can hide rotated chats. Alarms must survive
// restart, drain later pages once and leave unrelated chats asleep.
import assert from "node:assert/strict";
import { test } from "node:test";
import { actorKey } from "../packages/telegram/contracts.ts";
import { TelegramBot } from "../services/telegram-bot.ts";
import { LOST_REPLY } from "../services/telegram-outbox.ts";
import { telegramRuntime } from "../services/telegram-runtime.ts";
import { keepTelegramChats } from "../services/telegram-token-change.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

const scope = { ...actor, generation: 2 };
const members = Array.from({ length: 2001 }, (_, i) => {
  const userId = String(10000 + i);
  const member = { ...actor, userId, chatId: userId };
  return { key: LOST_REPLY + actorKey(member), member };
}).sort((a, b) => (a.key < b.key ? -1 : 1));

for (const count of [1, 1001]) {
  test(`alarms recover ${count} missed replies behind 1000 current tokens`, async (t) => {
    const f = await botFixture();
    t.after(f.dispose);
    const old = members.slice(1000, 1000 + count);
    for (const { key, member } of old) {
      f.grants.start(member);
      f.store.set(key, member);
    }
    f.grants.configure({ ...scope, enabled: true });
    keepTelegramChats(f.store, scope, f.now());
    for (const { key, member } of members.slice(0, 1000))
      f.store.set(key, { ...member, generation: scope.generation });

    let alarm = Infinity;
    const restart = () =>
      telegramRuntime(
        new TelegramBot({ ...f.botOptions, scope }),
        async (at) => {
          alarm = Math.min(alarm, at);
        },
        f.now,
      );
    await restart().wake();
    assert.equal(alarm, f.now());
    for (let i = 0; i < 4; i++) {
      assert.ok(Number.isFinite(alarm));
      f.advance(alarm - f.now());
      alarm = Infinity;
      await restart().tick();
      if (i === 0) assert.equal(f.sent.length, Math.min(count, 1000));
    }
    assert.equal(f.sent.length, count);
    for (const { message } of f.sent)
      assert.ok(
        message.kind === "text" && message.text === "Send /resume to go on.",
      );
    for (const { key } of old) assert.equal(f.store.get(key), undefined);
    assert.equal(f.store.entries(LOST_REPLY, 2001).length, 1000);
    assert.equal(alarm - f.now(), 300_000);
  });
}

test("a full page from another bot cannot suppress a later wake or receive a reminder", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  f.grants.configure({ ...scope, enabled: true });
  const foreign = Array.from({ length: 4000 }, (_, i) => {
    const userId = String(20000 + i);
    const member = { ...actor, userId, chatId: userId };
    const other = { ...member, botId: "90002" };
    return { key: LOST_REPLY + actorKey(other), other };
  }).sort((a, b) => (a.key < b.key ? -1 : 1));
  const last = members.at(-1)!;
  assert.ok(foreign[2001]!.key < last.key);
  for (const { key, other } of foreign.slice(0, 1001)) f.store.set(key, other);
  f.grants.start({ ...last.member, generation: scope.generation });
  f.store.set(last.key, last.member);
  const alarms: number[] = [];
  const worker = telegramRuntime(
    new TelegramBot({ ...f.botOptions, scope }),
    async (at) => {
      alarms.push(at - f.now());
    },
    f.now,
  );
  await worker.wake();
  assert.deepEqual(alarms, [0]);
  await worker.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.store.get(last.key), undefined);
  assert.equal(f.store.entries(LOST_REPLY, 2000).length, 1001);
  alarms.length = 0;
  await worker.wake();
  assert.equal(alarms.length, 0);

  // Put a second missed reply beyond the scan budget and restart after
  // the first alarm. Only the journal survives the restart.
  const next = members.at(-2)!;
  assert.ok(foreign[2001]!.key < next.key);
  for (const { key, other } of foreign.slice(1001, 2002))
    f.store.set(key, other);
  f.grants.start({ ...next.member, generation: scope.generation });
  f.store.set(next.key, next.member);
  await worker.wake();
  assert.deepEqual(alarms, [300_000]);
  f.advance(300_000);
  await worker.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(alarms.at(-1), 300_000);

  const fresh = await botFixture();
  t.after(fresh.dispose);
  for (const { key, value } of f.store.entries("", 10_000))
    fresh.store.set(key, value);
  fresh.advance(600_000);
  const restarted = telegramRuntime(
    new TelegramBot({ ...fresh.botOptions, scope }),
    async (at) => {
      alarms.push(at - fresh.now());
    },
    fresh.now,
  );
  await restarted.tick();
  assert.equal(fresh.sent.length, 1);
  await restarted.tick();
  assert.equal(fresh.sent.length, 1);
  assert.equal(fresh.store.get(next.key), undefined);
  assert.equal(fresh.store.entries(LOST_REPLY, 3000).length, 2002);
  assert.equal(alarms.at(-1), 300_000);
});
