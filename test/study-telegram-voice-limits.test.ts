import test, { before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { compile } from "../harness/compile.ts";
import { makeStudyTranscriber } from "../packages/study/speech-transcriber.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import {
  privateStudyV5Fixture,
  json,
  path,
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

test("transcriber requests word timestamps and reads observed duration from audio_duration_secs or words", async () => {
  const seenGranularity: (FormDataEntryValue | null)[] = [];
  let reply: Record<string, unknown> = {};
  const transcriber = makeStudyTranscriber(
    "local-fixture-key",
    async (_input, init) => {
      const form = init?.body as FormData;
      seenGranularity.push(form.get("timestamps_granularity"));
      return Response.json(reply);
    },
  );
  const sample = new Uint8Array([1, 2, 3]);

  reply = {
    text: "Hold me close",
    language_code: "en",
    language_probability: 0.99,
    words: [
      { text: "Hold", start: 0.1, end: 0.5, type: "word" },
      { text: "close", start: 57.9, end: 58.5, type: "word" },
    ],
  };
  const normal = (await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  )) as { text: string; observedDurationMs?: number };
  assert.equal(seenGranularity.at(-1), "word");
  assert.equal(normal.observedDurationMs, 58_500);

  reply = {
    text: "Hold me close",
    language_code: "en",
    words: [
      { text: "Hold", start: 0, end: 1.2, type: "word" },
      { text: " ", start: 1.2, end: null, type: "spacing" },
      { text: "close", start: 94.6, end: 95.2, type: "word" },
    ],
  };
  const overlong = (await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  )) as { text: string; observedDurationMs?: number };
  assert.equal(overlong.observedDurationMs, 95_200);

  reply = { text: "Hold me close", language_code: "en" };
  const withoutWords = (await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  )) as { text: string; observedDurationMs?: number };
  assert.equal(withoutWords.observedDurationMs, undefined);
  assert.equal("observedDurationMs" in withoutWords, false);

  reply = { text: "", language_code: "en", words: [] };
  const emptyWords = (await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  )) as { text: string; observedDurationMs?: number };
  assert.equal(emptyWords.observedDurationMs, undefined);

  // Word-timestamp payloads for long legitimate or overlong clips exceed 64 KiB.
  const manyWords = Array.from({ length: 1_000 }, (_, index) => ({
    text: "a",
    start: index * 0.05,
    end: index * 0.05 + 0.04,
    type: "word",
    logprob: -0.05,
  }));
  reply = {
    text: "a ".repeat(1_000).trim(),
    language_code: "en",
    words: manyWords,
  };
  assert.ok(JSON.stringify(reply).length > 65_536);
  const large = (await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  )) as { text: string; observedDurationMs?: number };
  assert.equal(large.observedDurationMs, 49_990);

  // Top-level audio_duration_secs handles silent and trailing-silence clips.
  reply = {
    text: "",
    language_code: "en",
    words: [],
    audio_duration_secs: 95.4,
  };
  const silentLong = await transcriber.transcribe(sample, "audio/webm", "en");
  assert.equal(silentLong.observedDurationMs, 95_400);

  reply = {
    text: "",
    language_code: "en",
    words: [],
    audio_duration_secs: 0,
  };
  const zeroDuration = await transcriber.transcribe(sample, "audio/webm", "en");
  assert.equal(zeroDuration.observedDurationMs, 0);

  reply = {
    text: "Hold",
    language_code: "en",
    words: [{ text: "Hold", start: 0, end: 2.0, type: "word" }],
    audio_duration_secs: 120.5,
  };
  const trailingSilence = await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  );
  assert.equal(trailingSilence.observedDurationMs, 120_500);

  reply = {
    text: "Hold",
    language_code: "en",
    words: [{ text: "Hold", start: 0, end: 95.2, type: "word" }],
    audio_duration_secs: 58.5,
  };
  const fieldPreferred = await transcriber.transcribe(
    sample,
    "audio/webm",
    "en",
  );
  assert.equal(fieldPreferred.observedDurationMs, 58_500);

  // Absent or unsound audio_duration_secs falls back to words[].end, or omits duration.
  for (const unsound of [null, -1, "95", {}, 1e308]) {
    reply = {
      text: "Hold me close",
      language_code: "en",
      audio_duration_secs: unsound,
      words: [{ text: "close", start: 94.6, end: 95.2, type: "word" }],
    };
    const fallback = await transcriber.transcribe(sample, "audio/webm", "en");
    assert.equal(fallback.observedDurationMs, 95_200);

    reply = {
      text: "Hold me close",
      language_code: "en",
      audio_duration_secs: unsound,
      words: [],
    };
    const missing = await transcriber.transcribe(sample, "audio/webm", "en");
    assert.equal(missing.observedDurationMs, undefined);
    assert.equal("observedDurationMs" in missing, false);
  }
});

test(
  "website Study exhausts the member's day only after a provider answer longer than 90 seconds",
  { timeout: 60_000 },
  async () => {
    const f = await privateStudyV5Fixture(await freePort(), {
      dailyUnits: 20,
      perAccountDailyUnits: 10,
    });
    try {
      let nextReply: Record<string, unknown> = { text: "", language_code: "en" };
      const transcriber = makeStudyTranscriber("local-fixture", async () =>
        Response.json(nextReply),
      );
      f.behavior(() =>
        transcriber.transcribe(new Uint8Array([1, 2, 3]), "audio/webm", "en"),
      );

      let suffix = 1;
      const answer = async (
        auth: Record<string, string>,
        lesson: StudyLesson,
        replyExtra: Record<string, unknown>,
      ) => {
        const active = lesson.current ? lesson : (await f.start(auth)).lesson;
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(active.lessonId) + "/attempts",
            {
              presentationNumber: active.current!.presentationNumber,
              takeNumber: active.current!.takeNumber,
            },
            auth,
          ),
        );
        nextReply = {
          text: opened.attempt.line.text,
          language_code: "en",
          language_probability: 0.99,
          ...replyExtra,
        };
        return json<StudyLessonSubmission>(
          await f.call(
            path(active.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth, suffix++),
          ),
        );
      };

      const learner = await f.login();
      let { lesson } = await f.start(learner);

      // Normal answer (<= 90 s): counts normally, member can continue.
      const normal = await answer(learner, lesson, {
        words: [{ text: "ok", start: 0, end: 58.5, type: "word" }],
      });
      assert.equal(normal.attempt.state, "assessed");
      assert.equal(normal.attempt.grade?.correct, true);
      lesson = normal.lesson;

      // Boundary answer (exactly 90.0 s): does not exhaust the day.
      const boundary = await answer(learner, lesson, {
        words: [{ text: "ok", start: 0, end: 90, type: "word" }],
      });
      assert.equal(boundary.attempt.state, "assessed");
      assert.equal(boundary.attempt.grade?.correct, true);
      lesson = boundary.lesson;

      // Answer with no length: changes nothing, member can continue.
      const noLength = await answer(learner, lesson, {});
      assert.equal(noLength.attempt.state, "assessed");
      assert.equal(noLength.attempt.grade?.correct, true);
      lesson = noLength.lesson;

      // Over-90-second answer: still counts normally, then uses up the day.
      const overlong = await answer(learner, lesson, {
        words: [
          { text: "start", start: 0, end: 1.0, type: "word" },
          { text: "end", start: 94.5, end: 95.2, type: "word" },
        ],
      });
      assert.equal(overlong.attempt.state, "assessed");
      assert.equal(overlong.attempt.grade?.correct, true);
      lesson = overlong.lesson;

      const callsAfterOverlong = f.calls();
      const blocked = await answer(learner, lesson, {
        words: [{ text: "ok", start: 0, end: 5.0, type: "word" }],
      });
      assert.equal(blocked.attempt.state, "unavailable");
      assert.equal(blocked.attempt.failure, "speech_member_daily_limit_reached");
      assert.equal(f.calls(), callsAfterOverlong);

      // Another member on the same UTC day is unaffected.
      const other = await f.login(6);
      const otherLesson = (await f.start(other)).lesson;
      const otherResult = await answer(other, otherLesson, {
        words: [{ text: "ok", start: 0, end: 12.0, type: "word" }],
      });
      assert.equal(otherResult.attempt.state, "assessed");

      // Next UTC day restores the first member's allowance.
      f.advanceDay();
      const nextDayLearner = await f.login();
      const resumed = await answer(nextDayLearner, blocked.lesson, {
        words: [{ text: "ok", start: 0, end: 10.0, type: "word" }],
      });
      assert.equal(resumed.attempt.state, "assessed");
    } finally {
      await f.dispose();
    }
  },
);

test(
  "Telegram trial exhausts the guest's day only after a provider answer longer than 90 seconds",
  { timeout: 30_000 },
  async () => {
    const f = await botFixture({ dailySpeech: 10 });
    try {
      let providerCalls = 0;
      let nextReply: Record<string, unknown> = { text: "", language_code: "en" };
      f.speech.transcriber.transcribe = makeStudyTranscriber(
        "local-fixture",
        async () => {
          providerCalls++;
          return Response.json(nextReply);
        },
      ).transcribe;

      await f.choose();
      const speak = async (replyExtra: Record<string, unknown>) => {
        const prompt = f.study.session(actor).view.prompt!;
        nextReply = {
          text: prompt.line.text,
          language_code: "en",
          language_probability: 0.99,
          ...replyExtra,
        };
        await f.answer(true);
      };

      // Normal answer (<= 90 s): counts normally, guest can continue.
      await speak({
        words: [{ text: "ok", start: 0, end: 55.0, type: "word" }],
      });
      assert.equal(providerCalls, 1);
      assert.equal(f.study.session(actor).view.progress.resolved, 1);

      // Answer without a length: changes nothing, guest can continue.
      await speak({});
      assert.equal(providerCalls, 2);
      assert.equal(f.study.session(actor).view.progress.resolved, 2);

      // Over-90-second answer: still counts normally, then uses up the day.
      await speak({
        words: [
          { text: "start", start: 0, end: 0.8, type: "word" },
          { text: "end", start: 94.1, end: 95.0, type: "word" },
        ],
      });
      assert.equal(providerCalls, 3);
      assert.equal(f.study.session(actor).view.progress.resolved, 3);

      // Next answer on the same UTC day is stopped before reaching the provider.
      await speak({
        words: [{ text: "ok", start: 0, end: 3.0, type: "word" }],
      });
      assert.equal(providerCalls, 3);
      assert.equal(f.study.session(actor).view.progress.resolved, 3);
      const refusal = f.sent.at(-1)!.message;
      assert.equal(refusal.kind, "text");
      assert.equal(
        refusal.text,
        "The daily speech practice limit is reached. Try again tomorrow.",
      );

      // Next UTC day allows the guest to finish the lesson.
      f.advance(86_400_000);
      await speak({
        words: [{ text: "ok", start: 0, end: 4.0, type: "word" }],
      });
      assert.equal(providerCalls, 4);
      assert.equal(f.study.session(actor).view.progress.resolved, 4);
      assert.equal(f.study.session(actor).view.status, "completed");
    } finally {
      f.dispose();
    }
  },
);

test(
  "website Study exhausts the member's day on over-90s audio_duration_secs even for silent recordings",
  { timeout: 60_000 },
  async () => {
    const f = await privateStudyV5Fixture(await freePort(), {
      dailyUnits: 20,
      perAccountDailyUnits: 10,
    });
    try {
      let nextReply: Record<string, unknown> = { text: "", language_code: "en" };
      const transcriber = makeStudyTranscriber("local-fixture", async () =>
        Response.json(nextReply),
      );
      f.behavior(() =>
        transcriber.transcribe(new Uint8Array([1, 2, 3]), "audio/webm", "en"),
      );

      let suffix = 1;
      const answer = async (
        auth: Record<string, string>,
        lesson: StudyLesson,
        replyOverride: Record<string, unknown>,
      ) => {
        const active = lesson.current ? lesson : (await f.start(auth)).lesson;
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(active.lessonId) + "/attempts",
            {
              presentationNumber: active.current!.presentationNumber,
              takeNumber: active.current!.takeNumber,
            },
            auth,
          ),
        );
        nextReply = {
          text: opened.attempt.line.text,
          language_code: "en",
          language_probability: 0.99,
          ...replyOverride,
        };
        return json<StudyLessonSubmission>(
          await f.call(
            path(active.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth, suffix++),
          ),
        );
      };

      const learner = await f.login();
      let { lesson } = await f.start(learner);

      // Exactly 90.0 s in audio_duration_secs does not exhaust the day.
      const boundary = await answer(learner, lesson, {
        words: [],
        audio_duration_secs: 90,
      });
      assert.equal(boundary.attempt.state, "assessed");
      lesson = boundary.lesson;

      // Silent over-90-second clip (no words, audio_duration_secs > 90): still assessed, then exhausts the day.
      const silentOverlong = await answer(learner, lesson, {
        text: "",
        words: [],
        audio_duration_secs: 95.4,
      });
      assert.equal(silentOverlong.attempt.state, "assessed");
      assert.equal(silentOverlong.attempt.grade?.correct, false);
      lesson = silentOverlong.lesson;

      const callsAfterSilent = f.calls();
      const blocked = await answer(learner, lesson, {
        words: [],
        audio_duration_secs: 5,
      });
      assert.equal(blocked.attempt.state, "unavailable");
      assert.equal(blocked.attempt.failure, "speech_member_daily_limit_reached");
      assert.equal(f.calls(), callsAfterSilent);

      // Next UTC day: unsound audio_duration_secs falls back to words[].end and still exhausts the day.
      f.advanceDay();
      const nextDayLearner = await f.login();
      const fallbackOverlong = await answer(nextDayLearner, blocked.lesson, {
        audio_duration_secs: -1,
        words: [{ text: "end", start: 94.5, end: 95.2, type: "word" }],
      });
      assert.equal(fallbackOverlong.attempt.state, "assessed");

      const callsAfterFallback = f.calls();
      const blockedAgain = await answer(
        nextDayLearner,
        fallbackOverlong.lesson,
        { words: [], audio_duration_secs: 5 },
      );
      assert.equal(blockedAgain.attempt.state, "unavailable");
      assert.equal(
        blockedAgain.attempt.failure,
        "speech_member_daily_limit_reached",
      );
      assert.equal(f.calls(), callsAfterFallback);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "Telegram trial exhausts the guest's day on over-90s audio_duration_secs even for silent recordings",
  { timeout: 30_000 },
  async () => {
    const f = await botFixture({ dailySpeech: 10 });
    try {
      let providerCalls = 0;
      let nextReply: Record<string, unknown> = { text: "", language_code: "en" };
      f.speech.transcriber.transcribe = makeStudyTranscriber(
        "local-fixture",
        async () => {
          providerCalls++;
          return Response.json(nextReply);
        },
      ).transcribe;

      await f.choose();
      const speak = async (replyOverride: Record<string, unknown>) => {
        const prompt = f.study.session(actor).view.prompt!;
        nextReply = {
          text: prompt.line.text,
          language_code: "en",
          language_probability: 0.99,
          ...replyOverride,
        };
        await f.answer(true);
      };

      // Exactly 90.0 s in audio_duration_secs does not exhaust the day.
      await speak({ words: [], audio_duration_secs: 90 });
      assert.equal(providerCalls, 1);
      assert.equal(f.study.session(actor).view.progress.resolved, 1);

      // Silent over-90-second clip: still graded and applied, then exhausts the guest's day.
      await speak({ text: "", words: [], audio_duration_secs: 95.4 });
      assert.equal(providerCalls, 2);
      assert.equal(f.study.session(actor).view.progress.resolved, 1);

      // Next answer on the same UTC day is stopped before reaching the provider.
      await speak({ words: [], audio_duration_secs: 5 });
      assert.equal(providerCalls, 2);
      const refusal = f.sent.at(-1)!.message;
      assert.equal(refusal.kind, "text");
      assert.equal(
        refusal.text,
        "The daily speech practice limit is reached. Try again tomorrow.",
      );
    } finally {
      f.dispose();
    }
  },
);
