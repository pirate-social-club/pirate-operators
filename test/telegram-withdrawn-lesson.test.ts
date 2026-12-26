// Behavioral checks for withdrawing a song while a Telegram guest lesson or
// a web Study lesson is already open. Withdrawal checks read local D1 only,
// never ask the chain, end open Telegram lessons at once with no further
// lines, lyrics or paid speech, and send one plain sentence plus the song list.
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import test, { before, type TestContext } from "node:test";
import { Miniflare } from "miniflare";
import type { Address, PublicClient } from "viem";
import { compile } from "../harness/compile.ts";
import type { CommunityConfig } from "../packages/community/config-manifest.ts";
import { digest } from "../packages/protocol/index.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import { studySong } from "../packages/study/lesson.ts";
import { TelegramError } from "../packages/telegram/contracts.ts";
import type { TelegramNativeMessage } from "../packages/telegram/messages.ts";
import type { TelegramSong } from "../packages/telegram/study-contracts.ts";
import type { TelegramStudyWork } from "../packages/telegram/work.ts";
import { telegramPublishedCatalog } from "../services/telegram-catalog.ts";
import { trialQuotaKey } from "../services/telegram-trial-quota.ts";
import {
  json,
  path,
  privateStudyV5Fixture,
  recording,
} from "./study-private-v5-runtime-fixture.ts";
import { botFixture } from "./telegram-bot-fixture.ts";
import { actor } from "./telegram-fixture.ts";

before(
  () => {
    compile();
  },
  { timeout: 60_000 },
);

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });

const visibleReplies = (
  entries: ReadonlyArray<{ message: TelegramNativeMessage }>,
) =>
  entries
    .map((entry) => entry.message)
    .filter((message) => message.kind !== "pin" && message.kind !== "unpin");

async function telegramWithdrawnHarness(t: TestContext) {
  const mf = new Miniflare({
    modules: true,
    script: "export default { fetch() { return new Response('unused'); } }",
    compatibilityDate: "2026-08-06",
    d1Databases: ["DB"],
  });
  t.after(() => mf.dispose());
  const db = await mf.getD1Database("DB");
  await db
    .prepare("CREATE TABLE karaoke_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    .run();
  await db
    .prepare("CREATE TABLE public_post_revisions (community_id TEXT NOT NULL, post_id TEXT NOT NULL)")
    .run();
  let chainCalls = 0;
  const offlineChain = new Proxy(
    {},
    {
      get() {
        chainCalls += 1;
        throw new Error("chain_must_not_be_called");
      },
    },
  ) as unknown as PublicClient;
  const published = telegramPublishedCatalog({
    db,
    config: {
      communityId: actor.communityId,
      chainId: 6343,
      postsContract: ("0x" + "2".repeat(40)) as Address,
      configurationRevision: 1,
    } as unknown as CommunityConfig,
    reads: { client: offlineChain, profile: {} as never },
    origin: "https://community.example",
    publicOffers: async () => ({ state: "unavailable" }),
    nextDrawAt: async () => null,
    songProgress: async () => ({ streak: null, resumable: null }),
    referenceAudio: async () => null,
  });

  const f = await botFixture({ guestsOnly: true });
  t.after(f.dispose);
  const firstSong = await f.catalog.song(actor, "song-one", null);
  await db
    .prepare("INSERT INTO public_post_revisions(community_id, post_id) VALUES(?, ?)")
    .bind(actor.communityId, firstSong.song.postId)
    .run();
  const publishedKey = digest(studySong(firstSong.song));
  const secondSong: TelegramSong = {
    ...firstSong,
    key: "song-two",
    title: "Harbor Dawn",
    song: { ...firstSong.song, postId: "0x" + "c".repeat(64) },
  };
  await db
    .prepare("INSERT INTO public_post_revisions(community_id, post_id) VALUES(?, ?)")
    .bind(actor.communityId, secondSong.song.postId)
    .run();
  const secondPublishedKey = digest(studySong(secondSong.song));
  let fileReads = 0;
  const originalRead = f.files.read.bind(f.files);
  f.files.read = async () => {
    fileReads += 1;
    return originalRead();
  };
  f.catalog.withdrawn = published.withdrawn;
  f.catalog.list = async () => {
    const songs: TelegramSong[] = [];
    for (const entry of [firstSong, secondSong]) {
      if (!(await published.withdrawn!(entry.song.postId))) songs.push(entry);
    }
    return { songs, drawAt: null };
  };

  let nextUpdateId = 100;
  const sendCommand = async (text: string) => {
    const update = f.message(text, nextUpdateId++);
    const response = await f.webhook(update);
    assert.equal(response.status, 200);
    await f.bot.tick();
    return update;
  };
  await sendCommand("/start");
  const home = f.sent.findLast(
    (entry) => entry.message.kind === "text" && entry.message.home,
  );
  assert.ok(home && home.message.kind === "text");
  const songButton = home.message.buttons
    ?.flat()
    .find((button) => button.text === "Midnight Waves");
  assert.ok(songButton?.data);
  const pickId = nextUpdateId++;
  const pickRes = await f.webhook({
    update_id: pickId,
    callback_query: {
      id: `pick-${pickId}`,
      from: { id: Number(actor.userId) },
      data: songButton.data,
      message: {
        message_id: home.messageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  });
  assert.equal(pickRes.status, 200);
  await f.bot.tick();
  assert.equal(f.study.session(actor).view.status, "active");

  const withdrawFirst = async () => {
    await db
      .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(
        `publicSong:${actor.communityId}:${firstSong.song.postId}`,
        JSON.stringify({ withdrawnAt: 1_700_000_000_000 }),
      )
      .run();
  };
  const renameSecond = async (title: string) => {
    await db
      .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(
        `publicSong:${actor.communityId}:${secondSong.song.postId}`,
        JSON.stringify({ title, titledAt: 1_700_000_000_000 }),
      )
      .run();
  };
  const assertWithdrawnMessages = (replies: TelegramNativeMessage[]) => {
    assert.equal(replies.length, 2, JSON.stringify(replies));
    assert.deepEqual(replies[0], {
      kind: "text",
      text: "This song is no longer available.",
    });
    const list = replies[1];
    assert.ok(list && list.kind === "text");
    assert.equal(list.home, true);
    const buttonTexts = (list.buttons ?? []).flat().map((b) => b.text);
    assert.deepEqual(buttonTexts, ["Harbor Dawn"]);
    for (const reply of replies) {
      assert.equal("promptKey" in reply && Boolean(reply.promptKey), false);
      const body = reply.kind === "text" ? reply.text : "";
      assert.equal(body.includes("waves calling me home"), false);
      assert.equal(body.includes("light is low"), false);
    }
  };
  return {
    f,
    firstSong,
    secondSong,
    published,
    publishedKey,
    secondPublishedKey,
    homeMessageId: home.messageId,
    songButtonData: songButton.data,
    sendCommand,
    nextId: () => nextUpdateId++,
    withdrawFirst,
    renameSecond,
    assertWithdrawnMessages,
    chainCalls: () => chainCalls,
    fileReads: () => fileReads,
  };
}

test("Telegram /resume on an open lesson of a withdrawn song ends it locally without asking the chain and sends the song list", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  assert.equal(await h.published.withdrawn!(h.firstSong.song.postId), false);
  await h.withdrawFirst();
  assert.equal(await h.published.withdrawn!(h.firstSong.song.postId), true);
  assert.equal(h.chainCalls(), 0);

  const before = h.f.sent.length;
  await h.sendCommand("/resume");
  assert.equal(h.f.study.session(actor).view.status, "abandoned");
  assert.equal(h.f.study.session(actor).view.prompt, null);
  assert.equal(h.f.speechCalls(), 0);
  assert.equal(h.fileReads(), 0);
  assert.equal(h.chainCalls(), 0);
  h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(before)));
});

test("Telegram voice reply after withdrawal ends the open lesson without quota debit, download or paid speech", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  await h.withdrawFirst();
  const quotaKey = trialQuotaKey(actor, Math.floor(h.f.now() / 86_400_000));
  const before = h.f.sent.length;
  const update = h.f.voiceUpdate(h.nextId());
  assert.equal((await h.f.webhook(update)).status, 200);
  await h.f.bot.tick();

  assert.equal(h.f.study.session(actor).view.status, "abandoned");
  assert.equal(h.f.store.get<number>(quotaKey) ?? 0, 0);
  assert.equal(h.f.store.entries("speech-job:").length, 0);
  assert.equal(h.f.speechCalls(), 0);
  assert.equal(h.fileReads(), 0);
  assert.equal(h.chainCalls(), 0);
  h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(before)));
});

test("Telegram queued voice reply stops before download or paid speech if the song is withdrawn in between", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  const update = h.f.voiceUpdate(h.nextId());
  assert.equal((await h.f.webhook(update)).status, 200);
  const receiptKey = `update:${actor.communityId}:${actor.botId}:${update.update_id}`;
  await h.f.bot.processUpdate(receiptKey);
  const [queued] = h.f.store.entries<TelegramStudyWork>("speech-job:");
  assert.ok(queued && queued.value.state === "queued");

  await h.withdrawFirst();
  const before = h.f.sent.length;
  await h.f.bot.tick();

  const finalJob = h.f.store.get<TelegramStudyWork>(queued.key);
  assert.equal(finalJob?.state, "cancelled");
  assert.equal(finalJob?.failure, "telegram_song_withdrawn");
  assert.equal(h.f.study.session(actor).view.status, "abandoned");
  assert.equal(h.f.speechCalls(), 0);
  assert.equal(h.fileReads(), 0);
  assert.equal(h.chainCalls(), 0);
  h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(before)));
});

test("Telegram in-flight voice grading stops before applying or sending the next line when the song is withdrawn mid-call", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  const originalTranscribe = h.f.speech.transcriber.transcribe.bind(
    h.f.speech.transcriber,
  );
  h.f.speech.transcriber.transcribe = async (...args) => {
    await h.withdrawFirst();
    return originalTranscribe(...args);
  };

  const before = h.f.sent.length;
  const update = h.f.voiceUpdate(h.nextId());
  assert.equal((await h.f.webhook(update)).status, 200);
  await h.f.bot.tick();

  const [jobRow] = h.f.store.entries<TelegramStudyWork>("speech-job:");
  assert.ok(jobRow);
  assert.equal(jobRow.value.state, "cancelled");
  assert.equal(jobRow.value.failure, "telegram_song_withdrawn");
  assert.equal(h.f.study.session(actor).view.status, "abandoned");
  assert.equal(h.chainCalls(), 0);
  h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(before)));
});

test("Telegram plain text on a withdrawn open lesson still ends the lesson even if reading the song list fails", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  await h.withdrawFirst();
  h.f.catalog.list = async () => {
    throw new Error("chain_offline");
  };

  const before = h.f.sent.length;
  await h.sendCommand("hello");
  assert.equal(h.f.study.session(actor).view.status, "abandoned");
  assert.deepEqual(visibleReplies(h.f.sent.slice(before)), [
    { kind: "text", text: "This song is no longer available." },
  ]);
});

test("Telegram /download, /website and old song buttons on a withdrawn song give the withdrawn answer without calling the chain", async (t) => {
  const h = await telegramWithdrawnHarness(t);
  await h.withdrawFirst();

  // Direct catalog check: withdrawn song raises telegram_song_withdrawn (410)
  // without touching the chain; an unknown key keeps telegram_song_revision_changed (409).
  await assert.rejects(
    () => h.published.song(actor, h.publishedKey, null),
    (error: unknown) =>
      error instanceof TelegramError &&
      error.code === "telegram_song_withdrawn" &&
      error.status === 410,
  );
  await assert.rejects(
    () => h.published.song(actor, "0x" + "9".repeat(64), null),
    (error: unknown) =>
      error instanceof TelegramError &&
      error.code === "telegram_song_revision_changed" &&
      error.status === 409,
  );
  assert.equal(h.chainCalls(), 0);

  // Route bot lookups through the real telegramPublishedCatalog.song.
  h.f.catalog.song = (who, key, grant) =>
    h.published.song(who, key === "song-one" ? h.publishedKey : key, grant);

  for (const command of ["/download", "/website"]) {
    const before = h.f.sent.length;
    await h.sendCommand(command);
    h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(before)));
  }

  // Tapping the old song button from the earlier /start list gives the same withdrawn answer.
  const beforeButton = h.f.sent.length;
  const tapId = h.nextId();
  const tapRes = await h.f.webhook({
    update_id: tapId,
    callback_query: {
      id: `old-song-${tapId}`,
      from: { id: Number(actor.userId) },
      data: h.songButtonData,
      message: {
        message_id: h.homeMessageId,
        from: { id: Number(actor.botId), is_bot: true },
        chat: { id: Number(actor.userId), type: "private" },
      },
    },
  });
  assert.equal(tapRes.status, 200);
  await h.f.bot.tick();
  h.assertWithdrawnMessages(visibleReplies(h.f.sent.slice(beforeButton)));
  assert.equal(h.chainCalls(), 0);

  // A renamed non-withdrawn song in karaoke_state is not treated as withdrawn
  // and proceeds past local checks to publicSongs.
  await h.renameSecond("Harbor Dawn Revised");
  assert.equal(await h.published.withdrawn!(h.secondSong.song.postId), false);
  await assert.rejects(
    () => h.published.song(actor, h.secondPublishedKey, null),
    /chain_must_not_be_called/,
  );
  assert.equal(h.chainCalls(), 1);
});

test("an already-open web Study lesson stops at once on get, latest, open and submit after local withdrawal with zero paid speech", { timeout: 60_000 }, async () => {
  const f = await privateStudyV5Fixture(await freePort());
  try {
    const learner = await f.login();
    const { song, lesson, requestId } = await f.start(learner);
    const opened = await json<{ attempt: StudyAttempt }>(
      await f.post(
        path(lesson.lessonId) + "/attempts",
        {
          presentationNumber: lesson.current!.presentationNumber,
          takeNumber: lesson.current!.takeNumber,
        },
        learner,
      ),
    );
    assert.equal(
      (await f.get(path(lesson.lessonId), learner)).status,
      200,
    );

    // Withdraw the song locally in D1 without reloading /api/study/song.
    await f.db
      .prepare("INSERT INTO karaoke_state(key, value) VALUES(?, ?)")
      .bind(
        `publicSong:${f.config.communityId}:${song.postId}`,
        JSON.stringify({ withdrawnAt: 1_700_000_000_000 }),
      )
      .run();

    const expectGone = async (response: Response, label: string) => {
      assert.equal(response.status, 404, label);
      assert.deepEqual(await response.json(), { error: "public_song_not_found" }, label);
    };

    await expectGone(await f.get(path(lesson.lessonId), learner), "get");
    await expectGone(
      await f.get(
        "/api/study/lessons?song=" + encodeURIComponent(JSON.stringify(song)),
        learner,
      ),
      "latest",
    );
    await expectGone(
      await f.post("/api/study/lessons", { requestId, song }, learner),
      "start replay",
    );
    await expectGone(
      await f.post(
        "/api/study/lessons",
        { requestId: crypto.randomUUID(), song, resume: true },
        learner,
      ),
      "start resume",
    );
    await expectGone(
      await f.post(
        path(lesson.lessonId) + "/attempts",
        {
          presentationNumber: lesson.current!.presentationNumber,
          takeNumber: lesson.current!.takeNumber,
        },
        learner,
      ),
      "open",
    );
    await expectGone(
      await f.call(
        path(lesson.lessonId) +
          "/attempts/" +
          opened.attempt.attemptId +
          "/audio",
        recording(learner, 1),
      ),
      "submit",
    );
    await expectGone(
      await f.post(path(lesson.lessonId) + "/abandon", {}, learner),
      "abandon",
    );
    assert.equal(f.calls(), 0);
  } finally {
    await f.dispose();
  }
});
