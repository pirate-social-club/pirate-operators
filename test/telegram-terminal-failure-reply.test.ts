import { test } from "node:test";
import assert from "node:assert/strict";
import { StudyError } from "../packages/study/contracts.ts";
import { actorKey, TelegramError } from "../packages/telegram/contracts.ts";
import {
  MAX_UPDATE_TRIES,
  type UpdateReceipt,
} from "../services/telegram-bot.ts";
import { actor } from "./telegram-fixture.ts";
import { botFixture } from "./telegram-bot-fixture.ts";

test("terminal failed update after MAX_UPDATE_TRIES sends one short privacy-preserving reply idempotently", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  let homeCalls = 0;
  f.views.home = async () => {
    homeCalls++;
    throw new Error("db_conn_failed: internal-stack-detail-do-not-leak");
  };

  const update = f.message("/start", 6001);
  assert.equal((await f.webhook(update)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;

  // Attempts 1..4 must not emit a premature terminal failure reply.
  for (let attempt = 1; attempt < MAX_UPDATE_TRIES; attempt++) {
    await f.bot.tick();
    assert.equal(homeCalls, attempt);
    assert.equal(f.sent.length, 0);
    const pending = f.store.get<UpdateReceipt>(receiptKey)!;
    assert.equal(pending.state, "processing");
    assert.equal(pending.tries, attempt);
    f.advance(31_000);
  }

  // Attempt 5 (final try) transitions to failed and delivers exactly one short generic reply.
  await f.bot.tick();
  assert.equal(homeCalls, MAX_UPDATE_TRIES);

  const failed = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.tries, MAX_UPDATE_TRIES);
  assert.equal(failed.failure, "telegram_unavailable");
  assert.equal(typeof failed.failedAt, "number");
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);

  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.message.kind, "text");
  const replyText =
    f.sent[0]!.message.kind === "text" ? f.sent[0]!.message.text : "";
  assert.equal(
    replyText,
    "Could not finish that request right now. Please try again later.",
  );
  assert.equal(replyText.includes("db_conn_failed"), false);
  assert.equal(replyText.includes("internal-stack-detail"), false);

  // Idempotency: further ticks, direct processUpdate, and exact webhook replay emit zero duplicates.
  for (let i = 0; i < 3; i++) {
    f.advance(31_000);
    await f.bot.tick();
  }
  await f.bot.processUpdate(receiptKey);
  assert.equal((await f.webhook(update)).status, 200);
  await f.bot.tick();

  assert.equal(homeCalls, MAX_UPDATE_TRIES);
  assert.equal(f.sent.length, 1);

  // Conflicting payload on same update_id still returns 409.
  assert.equal(
    (
      await f.webhook({
        ...update,
        message: { ...update.message, text: "/songs" },
      })
    ).status,
    409,
  );
});

test("terminal failed voice update scrubs voice handles and sends one short reply without leaking handles", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);
  await f.choose();
  const sentBefore = f.sent.length;

  f.views.study.accept = async () => {
    throw new TelegramError("telegram_unavailable", 503);
  };

  const voice = f.voiceUpdate(6010);
  const fileId = voice.message.voice.file_id;
  const uniqueId = voice.message.voice.file_unique_id;
  assert.equal((await f.webhook(voice)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${voice.update_id}`;

  for (let i = 0; i < MAX_UPDATE_TRIES + 2; i++) {
    await f.bot.tick();
    f.advance(31_000);
  }

  const receipt = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(receipt.state, "failed");
  assert.equal(receipt.tries, MAX_UPDATE_TRIES);
  assert.notEqual(receipt.update.kind, "voice");
  assert.equal(JSON.stringify(receipt).includes(fileId), false);
  assert.equal(JSON.stringify(receipt).includes(uniqueId), false);

  const added = f.sent.slice(sentBefore);
  assert.equal(added.length, 1);
  assert.equal(added[0]!.message.kind, "text");
  const text = added[0]!.message.kind === "text" ? added[0]!.message.text : "";
  assert.equal(
    text,
    "Could not finish that request right now. Please try again later.",
  );
  assert.equal(text.includes(fileId), false);
  assert.equal(text.includes(uniqueId), false);
});

test("superseded control update does not emit a stale terminal failure reply", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  let failFirst = true;
  const originalHome = f.views.home.bind(f.views);
  f.views.home = async (...args) => {
    if (failFirst) throw new TelegramError("telegram_unavailable", 503);
    return originalHome(...args);
  };

  const older = f.message("/start", 6020);
  assert.equal((await f.webhook(older)).status, 200);
  const olderKey = `update:${actor.communityId}:${actor.botId}:${older.update_id}`;

  // Exhaust 4 tries on the older control update.
  for (let i = 0; i < MAX_UPDATE_TRIES - 1; i++) {
    await f.bot.tick();
    f.advance(31_000);
  }
  assert.equal(f.sent.length, 0);

  // Newer control update succeeds and supersedes control pointer.
  failFirst = false;
  const newer = f.message("/songs", 6021);
  assert.equal((await f.webhook(newer)).status, 200);
  await f.bot.tick();
  assert.equal(f.store.get<number>(`control:${actorKey(actor)}`), 6021);
  const sentAfterNewer = f.sent.length;
  assert(sentAfterNewer >= 1);

  // Older update's next tick sees control pointer > 6020 and closes silently without a stale reply.
  f.advance(31_000);
  await f.bot.tick();
  assert.equal(f.sent.length, sentAfterNewer);
  assert.equal(f.store.get(`update-ready:${olderKey}`), undefined);
});

test("StudyError for unusable song gets own refusal code and message immediately without five retries", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  await f.command("/start");
  const home = f.sent.findLast(
    (item) => item.message.kind === "text" && item.message.home,
  )!;
  const songButtonData =
    home.message.kind === "text" ? home.message.buttons![1]![0]!.data! : "";
  assert(songButtonData);
  const sentBeforePick = f.sent.length;

  // Return only 2 lines so real TelegramTrialLessons.start -> newLesson throws StudyError("insufficient_study_lines", 409).
  const fullLines = await f.catalog.lines({
    chainId: 6343,
    postsContract: "0x" + "2".repeat(40),
    communityId: actor.communityId,
    postId: "0x" + "b".repeat(64),
    lyricRevision: 1,
  });
  let linesCalls = 0;
  f.catalog.lines = async () => {
    linesCalls++;
    return fullLines.slice(0, 2);
  };

  const pickUpdate = {
    update_id: 6030,
    callback_query: {
      id: "cb-unusable-6030",
      from: { id: Number(actor.userId) },
      data: songButtonData,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  };
  assert.equal((await f.webhook(pickUpdate)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${pickUpdate.update_id}`;

  // Single tick must refuse immediately with zero retries.
  await f.bot.tick();
  assert.equal(linesCalls, 1);

  const receipt = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(receipt.state, "complete");
  assert.equal(receipt.tries, 1);
  assert.equal(receipt.failure, "telegram_song_unusable");
  assert.equal(receipt.failureCause, "insufficient_study_lines");
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);

  const added = f.sent.slice(sentBeforePick);
  assert.equal(added.length, 1);
  assert.equal(added[0]!.message.kind, "text");
  const refusalText =
    added[0]!.message.kind === "text" ? added[0]!.message.text : "";
  assert.equal(
    refusalText,
    "This song is not ready for practice right now. Use /songs to pick another.",
  );
  assert.equal(refusalText.includes("insufficient_study_lines"), false);

  // Additional ticks and exact replay produce zero extra catalog calls or messages.
  f.advance(31_000);
  await f.bot.tick();
  assert.equal((await f.webhook(pickUpdate)).status, 200);
  await f.bot.tick();
  assert.equal(linesCalls, 1);
  assert.equal(f.sent.length, sentBeforePick + 1);

  // Integrity fault (study_manifest_mismatch) is distinguished by failureCause beside telegram_song_unusable.
  const sentBeforeIntegrity = f.sent.length;
  let integrityCalls = 0;
  f.catalog.lines = async () => {
    integrityCalls++;
    return fullLines.map((line, index) =>
      index === 0 ? { ...line, manifestDigest: "0x" + "e".repeat(64) } : line,
    );
  };
  const integrityUpdate = {
    update_id: 6031,
    callback_query: {
      id: "cb-integrity-6031",
      from: { id: Number(actor.userId) },
      data: songButtonData,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  };
  assert.equal((await f.webhook(integrityUpdate)).status, 200);
  const integrityKey = `update:${actor.communityId}:${actor.botId}:${integrityUpdate.update_id}`;
  await f.bot.tick();
  assert.equal(integrityCalls, 1);

  const integrityReceipt = f.store.get<UpdateReceipt>(integrityKey)!;
  assert.equal(integrityReceipt.state, "complete");
  assert.equal(integrityReceipt.tries, 1);
  assert.equal(integrityReceipt.failure, "telegram_song_unusable");
  assert.equal(integrityReceipt.failureCause, "study_manifest_mismatch");
  assert.equal(f.store.get(`update-ready:${integrityKey}`), undefined);

  const integrityAdded = f.sent.slice(sentBeforeIntegrity);
  assert.equal(integrityAdded.length, 1);
  const integrityText =
    integrityAdded[0]!.message.kind === "text"
      ? integrityAdded[0]!.message.text
      : "";
  assert.equal(
    integrityText,
    "This song is not ready for practice right now. Use /songs to pick another.",
  );
  assert.equal(integrityText.includes("study_manifest_mismatch"), false);
});

test("claim branch exhaustion (nextTries > MAX_UPDATE_TRIES when try dies outside catch) sends one short reply idempotently", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  const update = f.message("/start", 6050);
  assert.equal((await f.webhook(update)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;

  // Simulate attempt 5 dying outside catch (e.g. Worker crash after claim, leaving tries=MAX_UPDATE_TRIES).
  const initial = f.store.get<UpdateReceipt>(receiptKey)!;
  f.store.set(receiptKey, { ...initial, state: "processing", tries: MAX_UPDATE_TRIES });
  f.advance(31_000);

  await f.bot.tick();

  const failed = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(failed.state, "failed");
  assert.equal(failed.failure, "telegram_update_retries_exhausted");
  assert.equal(typeof failed.failedAt, "number");
  assert.equal(f.store.get(`update-ready:${receiptKey}`), undefined);

  assert.equal(f.sent.length, 1);
  assert.equal(
    f.sent[0]!.message.kind === "text" ? f.sent[0]!.message.text : "",
    "Could not finish that request right now. Please try again later.",
  );

  // Idempotency: further ticks, direct processUpdate, and exact webhook replay emit zero duplicates.
  f.advance(31_000);
  await f.bot.tick();
  await f.bot.processUpdate(receiptKey);
  assert.equal((await f.webhook(update)).status, 200);
  await f.bot.tick();
  assert.equal(f.sent.length, 1);
});

test("transient StudyError (503) still retries up to MAX_UPDATE_TRIES before emitting one generic terminal reply", async (t) => {
  const f = await botFixture();
  t.after(f.dispose);

  await f.command("/start");
  const home = f.sent.findLast(
    (item) => item.message.kind === "text" && item.message.home,
  )!;
  const songButtonData =
    home.message.kind === "text" ? home.message.buttons![1]![0]!.data! : "";
  const sentBeforePick = f.sent.length;

  let linesCalls = 0;
  f.catalog.lines = async () => {
    linesCalls++;
    throw new StudyError("study_attempt_unavailable", 503);
  };

  const pickUpdate = {
    update_id: 6040,
    callback_query: {
      id: "cb-transient-6040",
      from: { id: Number(actor.userId) },
      data: songButtonData,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  };
  assert.equal((await f.webhook(pickUpdate)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${pickUpdate.update_id}`;

  for (let attempt = 1; attempt < MAX_UPDATE_TRIES; attempt++) {
    await f.bot.tick();
    assert.equal(linesCalls, attempt);
    assert.equal(f.sent.length, sentBeforePick);
    f.advance(31_000);
  }

  await f.bot.tick();
  assert.equal(linesCalls, MAX_UPDATE_TRIES);
  const receipt = f.store.get<UpdateReceipt>(receiptKey)!;
  assert.equal(receipt.state, "failed");
  assert.equal(receipt.tries, MAX_UPDATE_TRIES);
  assert.equal(receipt.failure, "study_attempt_unavailable");

  const added = f.sent.slice(sentBeforePick);
  assert.equal(added.length, 1);
  assert.equal(
    added[0]!.message.kind === "text" ? added[0]!.message.text : "",
    "Could not finish that request right now. Please try again later.",
  );
});
