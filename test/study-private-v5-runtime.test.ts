// Failure cases prepared before private V5 runtime implementation. Actual HTTP,
// session, D1 lessons/attempts, issuer signatures, admission SQL and local grader.
import test, { before } from "node:test";
import { compile } from "../harness/compile.ts";
import assert from "node:assert/strict";
import {
  privateStudyV5Fixture,
  json,
  path,
  recording,
} from "./study-private-v5-runtime-fixture.ts";
import { provenMembers } from "./fixtures/proven-members.ts";
import {
  STUDY_OPEN_LESSON_MAX_MS,
  type StudyLesson,
  type StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import { StudySpeechError } from "../packages/study/speech-transcriber.ts";
import { SPEECH_UNSENT_HEADER } from "../packages/alignment/speech-proxy.ts";

// Compile once for the local chain before timing the HTTP journeys.
// chain() still rechecks every source and the compiler version on reuse.
before(
  () => {
    compile();
  },
  { timeout: 60_000 },
);

test(
  "plain-login private V5 uses actual lesson/speech/history without public permission or financial intent",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19971);
    try {
      const auth = await f.login(),
        other = await f.login(6);
      const { song, lesson, requestId } = await f.start(auth);
      assert.equal(lesson.progress.total, 10);
      const row = await f.lessonRow(lesson.lessonId);
      assert.equal(row.state.privateV5.publication.kind, "private");
      assert.equal(row.state.privateV5.version, 5);
      assert.equal(row.state.telegram, undefined);
      assert.equal(
        (await f.start(auth, requestId, song)).lesson.lessonId,
        lesson.lessonId,
      );
      assert.equal((await f.get(path(lesson.lessonId), other)).status, 404);
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId, song },
            { cookie: auth.cookie },
          )
        ).status,
        403,
      );
      const opened = await json<{ attempt: StudyAttempt; lesson: StudyLesson }>(
        await f.post(
          path(lesson.lessonId) + "/attempts",
          { presentationNumber: 1, takeNumber: 1 },
          auth,
        ),
      );
      f.heard(opened.attempt.line.text);
      const upload =
        path(lesson.lessonId) +
        "/attempts/" +
        opened.attempt.attemptId +
        "/audio";
      const graded = await json<StudyLessonSubmission>(
        await f.call(upload, recording(auth)),
      );
      assert.equal(graded.attempt.state, "assessed");
      assert.equal(
        graded.lesson.progress.firstPassCorrect,
        1,
        "actual local grader consumes fixture transcript",
      );
      const replay = await json<StudyLessonSubmission>(
        await f.call(upload, recording(auth)),
      );
      assert.deepEqual(replay.attempt, graded.attempt);
      assert.equal(f.calls(), 1);
      assert.equal((await f.call(upload, recording(auth, 2))).status, 409);
      let progress = graded.lesson;
      while (progress.current) {
        const next = await json<{ attempt: StudyAttempt; lesson: StudyLesson }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: progress.current.presentationNumber,
              takeNumber: progress.current.takeNumber,
            },
            auth,
          ),
        );
        f.heard(next.attempt.line.text);
        progress = (
          await json<StudyLessonSubmission>(
            await f.call(
              path(lesson.lessonId) +
                "/attempts/" +
                next.attempt.attemptId +
                "/audio",
              recording(auth),
            ),
          )
        ).lesson;
      }
      assert.equal(progress.status, "completed");
      assert.equal(progress.progress.firstPassCorrect, 10);
      assert.equal(f.calls(), 10);
      const history = await json<{
        lesson: { state: { startedAt: number; privateV5: unknown } };
        attempts: StudyAttempt[];
      }>(await f.post(path(lesson.lessonId) + "/history", {}, auth));
      assert.equal(history.lesson.state.startedAt, lesson.startedAt);
      assert.deepEqual(history.lesson.state.privateV5, row.state.privateV5);
      assert.equal(history.attempts[0].state, "assessed");
      assert.equal(
        (
          await json<{ state: string }>(
            await f.post(path(lesson.lessonId) + "/publication", {}, auth),
          )
        ).state,
        "private",
      );
      assert.equal(f.store.entries("studyBinding:").length, 0);
      assert.equal(f.store.entries("studyV5PrivateBinding:").length, 1);
      assert.equal(f.store.entries("studyPublication:").length, 0);
      assert.equal(f.store.entries("intent:").length, 0);
      assert.equal(f.store.entries("sponsor:").length, 0);
      // The reviewed shared budget is now genuinely exhausted, across accounts.
      const capped = await f.start(other);
      const cappedAttempt = await json<{ attempt: StudyAttempt }>(
        await f.post(
          path(capped.lesson.lessonId) + "/attempts",
          { presentationNumber: 1, takeNumber: 1 },
          other,
        ),
      );
      const refused = await json<StudyLessonSubmission>(
        await f.call(
          path(capped.lesson.lessonId) +
            "/attempts/" +
            cappedAttempt.attempt.attemptId +
            "/audio",
          recording(other),
        ),
      );
      assert.equal(refused.attempt.state, "unavailable");
      assert.equal(refused.lesson.progress.firstPassGraded, 0);
      assert.equal(
        f.calls(),
        10,
        "actual admission cap prevents another provider call",
      );
      assert.ok(
        !f.queries.some((sql) =>
          /learning_authorizations|learning_signins|publication_grants|nonce|sponsor/i.test(
            sql,
          ),
        ),
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "private Study grades new lessons with v5 unless the host scheduled it, and keeps what a lesson began with",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19978);
    try {
      const auth = await f.login();
      /** The grader of a new lesson, its offer, and its first saved attempt. */
      const begin = async () => {
        const { lesson } = await f.start(auth);
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            { presentationNumber: 1, takeNumber: 1 },
            auth,
          ),
        );
        const bound = f.store.get<{ offer: { graderRevision: string } }>(
          "studyV5PrivateBinding:" + lesson.lessonId,
        );
        const saved = await f.db
          .prepare("SELECT policy FROM study_attempts WHERE attempt_id=?")
          .bind(opened.attempt.attemptId)
          .first<string>("policy");
        return {
          lesson,
          opened,
          graders: new Set([
            (await f.lessonRow(lesson.lessonId)).state.graderRevision,
            bound!.offer.graderRevision,
            saved,
          ]),
        };
      };
      const schedule = (effectivePeriod: number) => {
        const epochStartS = 1793552400;
        f.env.STUDY_GRADER_ACTIVATION = JSON.stringify({
          schema: "pirate.study-grader-activation/1",
          revision: "script_aware_token_phonetic_v5",
          epochStartS,
          periodSeconds: 86400,
          effectivePeriod,
          effectiveAtMs: (epochStartS + effectivePeriod * 86400) * 1000,
        });
      };
      const only = (revision: string) => new Set([revision]);

      const first = await begin();
      assert.deepEqual(first.graders, only("script_aware_token_phonetic_v5"));

      // A change the host put off has not happened yet, and one whose time
      // has come has.
      const today = Math.floor((f.clock() / 1000 - 1793552400) / 86400);
      schedule(Math.max(0, today) + 30);
      const scheduled = await begin();
      assert.deepEqual(
        scheduled.graders,
        only("script_aware_token_phonetic_v4"),
      );
      f.env.STUDY_GRADER_ACTIVATION = undefined;

      // The v4 lesson is finished as v4: its attempt is graded, not refused.
      f.heard(scheduled.opened.attempt.line.text);
      const graded = await json<StudyLessonSubmission>(
        await f.call(
          `${path(scheduled.lesson.lessonId)}/attempts/${scheduled.opened.attempt.attemptId}/audio`,
          recording(auth),
        ),
      );
      assert.equal(graded.attempt.state, "assessed");
      assert.equal(graded.attempt.policy, "script_aware_token_phonetic_v4");
      assert.equal(
        (await f.lessonRow(scheduled.lesson.lessonId)).state.graderRevision,
        "script_aware_token_phonetic_v4",
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "fresh private V5 refuses public choice, absent/zero/changed admission and unsigned operator calls before dispatch",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19972);
    try {
      const auth = await f.login(),
        song = await f.song(auth);
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            {
              requestId: crypto.randomUUID(),
              song,
              publication: { kind: "public" },
            },
            auth,
          )
        ).status,
        409,
      );
      const original = f.env.STUDY_PRIVATE_V5_PROFILE;
      f.env.STUDY_PRIVATE_V5_PROFILE = undefined;
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId: crypto.randomUUID(), song },
            auth,
          )
        ).status,
        503,
      );
      f.env.STUDY_PRIVATE_V5_PROFILE = original;
      const policy = f.env.SPEECH_ADMISSION_CONFIG;
      for (const invalid of [
        undefined,
        JSON.stringify({ ...f.policy, dailyUnits: 0 }),
        JSON.stringify({ ...f.policy, keyGeneration: "unreviewed" }),
      ]) {
        f.env.SPEECH_ADMISSION_CONFIG = invalid;
        assert.equal(
          (
            await f.post(
              "/api/study/lessons",
              { requestId: crypto.randomUUID(), song },
              auth,
            )
          ).status,
          503,
        );
      }
      f.env.SPEECH_ADMISSION_CONFIG = policy;
      assert.equal(
        (
          await f.operatorCall(
            new Request("http://operator/study/v5/private/bind", {
              method: "POST",
              body: "{}",
            }),
          )
        ).status,
        400,
      );
      assert.equal(f.calls(), 0);
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM study_lessons")
          .first<number>("n"),
        0,
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "a lesson starts without the speech service, and its first Record binds the original private choice/source/start once",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19973);
    try {
      const auth = await f.login(),
        requestId = crypto.randomUUID(),
        song = await f.song(auth);
      f.lose("/study/v5/private/bind");
      const begun = await f.start(auth, requestId, song);
      assert.equal(f.store.entries("studyV5PrivateBinding:").length, 0);
      const record = () =>
        f.post(
          path(begun.lesson.lessonId) + "/attempts",
          { presentationNumber: 1, takeNumber: 1 },
          auth,
        );
      // Its answer is lost on the way: nothing is reserved, and no take is spent.
      const lost = await record();
      assert.deepEqual(
        [lost.status, await lost.json()],
        [503, { error: "study_recording_unavailable" }],
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM study_attempts")
          .first<number>("n"),
        0,
      );
      const first = await f.db
        .prepare(
          "SELECT lesson_id,state_json FROM study_lessons WHERE request_id=?",
        )
        .bind(requestId)
        .first<{ lesson_id: string; state_json: string }>();
      assert.ok(first);
      const resumed = await f.start(auth, requestId, song);
      assert.equal(resumed.lesson.lessonId, first.lesson_id);
      const recorded = await json<{ attempt: StudyAttempt }>(await record());
      assert.equal(recorded.attempt.lesson?.takeNumber, 1);
      assert.equal(
        resumed.lesson.startedAt,
        JSON.parse(first.state_json).startedAt,
      );
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            {
              requestId,
              song: { ...song, lyricRevision: song.lyricRevision + 1 },
            },
            auth,
          )
        ).status,
        409,
      );
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId, song, publication: { kind: "public" } },
            auth,
          )
        ).status,
        409,
      );
      assert.equal(f.store.entries("studyV5PrivateBinding:").length, 1);
      assert.equal(f.store.entries("intent:").length, 0);
    } finally {
      await f.dispose();
    }
  },
);

// Ways this can fail: two presses or a reload start two lessons; a lesson that
// is over comes back, or stands in the way of a new one; another member's
// lesson is given; a plain start, after leaving a lesson, gives the old one.
test(
  "Study goes on with the member's open lesson or starts exactly one",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19957);
    try {
      let auth = await f.login();
      const other = await f.login(6),
        song = await f.song(auth);
      const enter = (as: Record<string, string>) =>
        f.post(
          "/api/study/lessons",
          { requestId: crypto.randomUUID(), song, resume: true },
          as,
        );
      const count = () =>
        f.db.prepare("SELECT count(*) n FROM study_lessons").first<number>("n");
      const pressed = await Promise.all(
        [1, 2, 3].map(async () => json<StudyLesson>(await enter(auth))),
      );
      const id = pressed[0]!.lessonId;
      assert.deepEqual(new Set(pressed.map((x) => x.lessonId)), new Set([id]));
      assert.equal((await json<StudyLesson>(await enter(auth))).lessonId, id);
      assert.equal(await count(), 1);
      const theirs = await json<StudyLesson>(await enter(other));
      assert.notEqual(theirs.lessonId, id);
      assert.equal(await count(), 2);

      await json(await f.post(path(id) + "/abandon", {}, auth));
      // The page repeats exactly this request when the answer does not come.
      const original = { requestId: crypto.randomUUID(), song, resume: true },
        repeat = async () =>
          json<StudyLesson>(await f.post("/api/study/lessons", original, auth));
      const [next, beside] = await Promise.all([repeat(), repeat()]);
      assert.deepEqual(
        [beside!.lessonId, (await repeat()).lessonId],
        [next!.lessonId, next!.lessonId],
      );
      assert.notEqual(next.lessonId, id);
      assert.equal(next.status, "active");
      assert.equal(await count(), 3);

      // Still marked open when its time is over: read, closed, and replaced.
      f.advance(STUDY_OPEN_LESSON_MAX_MS + 1000);
      auth = await f.login();
      const later = await json<StudyLesson>(await enter(auth));
      assert.notEqual(later.lessonId, next.lessonId);
      assert.equal(later.status, "active");
      assert.equal(await count(), 4);
      assert.equal(
        (await f.lessonRow(next.lessonId)).state.status === "active",
        false,
      );

      // Begun under settings this server no longer has: refused with its reason,
      // and nothing takes its place until the member asks for a new lesson.
      await f.db
        .prepare(
          "UPDATE study_lessons SET state_json=json_set(state_json,'$.privateV5.profileHash',?) WHERE lesson_id=?",
        )
        .bind("0".repeat(64), later.lessonId)
        .run();
      const refused = await enter(auth);
      assert.equal(refused.status, 409);
      assert.equal(
        ((await refused.json()) as { error: string }).error,
        "study_private_v5_entry_changed",
      );
      assert.equal(await count(), 4);
      const asked = await json<StudyLesson>(
        await f.post(
          "/api/study/lessons",
          { requestId: crypto.randomUUID(), song },
          auth,
        ),
      );
      assert.equal((await json<StudyLesson>(await enter(auth))).lessonId, asked.lessonId);
      assert.equal(await count(), 5);
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId: crypto.randomUUID(), song, resume: "yes" },
            auth,
          )
        ).status,
        400,
      );
    } finally {
      await f.dispose();
    }
  },
);

test(
  "unknown private speech keeps original job/charge; reload queries instead of resending",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19974);
    try {
      const auth = await f.login(),
        { lesson } = await f.start(auth);
      const opened = await json<{ attempt: StudyAttempt }>(
        await f.post(
          path(lesson.lessonId) + "/attempts",
          { presentationNumber: 1, takeNumber: 1 },
          auth,
        ),
      );
      f.behavior(async () => {
        throw new StudySpeechError("fixture_unknown_ack", "unknown");
      });
      const upload =
        path(lesson.lessonId) +
        "/attempts/" +
        opened.attempt.attemptId +
        "/audio";
      const result = await json<StudyLessonSubmission>(
        await f.call(upload, recording(auth)),
      );
      assert.equal(result.attempt.state, "uncertain");
      await json(await f.get(path(lesson.lessonId), auth));
      await json(await f.call(upload, recording(auth)));
      assert.equal(f.calls(), 1);
      assert.ok(f.resolutions.some((r) => r.state === "unknown"));
      assert.ok(!f.resolutions.some((r) => r.state === "refused"));
      assert.equal(f.store.entries("intent:").length, 0);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "the signed-in learner's daily limit stops them before the provider, and nobody else",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19993, { perAccountDailyUnits: 1 });
    try {
      const answer = async (auth: Awaited<ReturnType<typeof f.login>>) => {
        const { lesson } = await f.start(auth);
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            { presentationNumber: 1, takeNumber: 1 },
            auth,
          ),
        );
        f.heard(opened.attempt.line.text);
        const graded = await json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
        return graded.attempt.failure ?? graded.attempt.state;
      };
      const learner = await f.login();
      assert.equal(await answer(learner), "assessed");
      assert.equal(await answer(learner), "speech_member_daily_limit_reached");
      // Signing in again is still the same member.
      assert.equal(await answer(await f.login()), "speech_member_daily_limit_reached");
      assert.equal(f.calls(), 1);
      assert.equal(await answer(await f.login(6)), "assessed");
      assert.equal(f.calls(), 2);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "when the community's day is spent, a learner hears that and not a failure",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19967, { dailyUnits: 6 });
    try {
      const auth = await f.login();
      const { lesson } = await f.start(auth);
      let at = lesson;
      const failures = [];
      for (let i = 0; i < 8; i++) {
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: at.current!.presentationNumber,
              takeNumber: at.current!.takeNumber,
            },
            auth,
          ),
        );
        f.heard(opened.attempt.line.text);
        const result = await json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
        at = result.lesson;
        if (result.attempt.failure) {
          failures.push(result.attempt.failure);
          assert.equal(at.speechRetryAfter, undefined);
        }
        if (!at.current) break;
      }
      assert(failures.length > 0);
      assert.deepEqual([...new Set(failures)], ["speech_budget_exhausted"]);
      assert.equal(f.calls(), 6);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "a learner at the daily limit hears so every time, and the same lesson works the next UTC day",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19994, { perAccountDailyUnits: 1 });
    try {
      let auth = await f.login();
      const { lesson } = await f.start(auth);
      const ids = new Set<string>();
      const answer = async (at: StudyLesson) => {
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            {
              presentationNumber: at.current!.presentationNumber,
              takeNumber: at.current!.takeNumber,
            },
            auth,
          ),
        );
        ids.add(opened.attempt.attemptId);
        f.heard(opened.attempt.line.text);
        return json<StudyLessonSubmission>(
          await f.call(
            path(lesson.lessonId) +
              "/attempts/" +
              opened.attempt.attemptId +
              "/audio",
            recording(auth),
          ),
        );
      };
      let result = await answer(lesson);
      assert.equal(result.attempt.state, "assessed");
      const before = result.lesson.current;
      // The clock does not move, so all of these are within one minute.
      for (let i = 0; i < 7; i++) {
        result = await answer(result.lesson);
        assert.equal(result.attempt.failure, "speech_member_daily_limit_reached");
        assert.equal(result.lesson.speechRetryAfter, undefined);
        assert.deepEqual(result.lesson.current, before);
      }
      assert.equal(ids.size, 8);
      assert.equal(f.calls(), 1);

      f.advanceDay();
      auth = await f.login();
      result = await answer(result.lesson);
      assert.equal(result.attempt.state, "assessed");
      assert.equal(f.calls(), 2);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "logout during actual D1 read refuses the accepting write",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19975);
    try {
      const auth = await f.login(),
        song = await f.song(auth);
      f.afterRead(async (sql) => {
        if (sql.includes("FROM study_lessons") && sql.includes("request_id"))
          await f.db.prepare("DELETE FROM community_sessions").run();
      });
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId: crypto.randomUUID(), song },
            auth,
          )
        ).status,
        409,
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM study_lessons")
          .first<number>("n"),
        0,
      );
      assert.equal(f.calls(), 0);
    } finally {
      await f.dispose();
    }
  },
);

// Regression through the same real HTTP facade after selecting the successor.
// Existing V4 wire/authorization rows and their original binding remain byte-exact.
test(
  "fresh selection retains an already-bound V4 lesson instead of reinterpreting it as V5",
  { timeout: 60000 },
  async () => {
    const { studyCommunityFixture } = await import(
      "./study-community-fixture.ts"
    );
    const { firstSongFixture } = await import("../harness/karaoke-live.ts");
    const { studyV5PrivateHttp } = await import("../services/study-v5-http.ts");
    const { speechRepairFixture } = await import(
      "./karaoke-admission-repair1-fixture.ts"
    );
    const { digest } = await import("../packages/protocol/index.ts");
    const { firstSong } = await import("../services/first-song-profile.ts");
    const f = await studyCommunityFixture(19976, { v4: true });
    const budget = speechRepairFixture({ communityId: f.config.communityId });
    try {
      const auth = await f.login();
      await f.recordSignIns();
      const song = await json<import("../packages/study/lesson.ts").StudySong>(
        await f.call("/api/study/song?postId=" + firstSongFixture.postId, {
          headers: auth,
        }),
      );
      const original = await json<StudyLesson>(
        await f.post(
          "/api/study/lessons",
          { requestId: crypto.randomUUID(), song },
          auth,
        ),
      );
      const before = await f.db
        .prepare(
          "SELECT binding_json FROM study_publications WHERE lesson_id=?",
        )
        .bind(original.lessonId)
        .first<{ binding_json: string }>();
      assert.ok(before);
      assert.equal(JSON.parse(before.binding_json).target.version, 4);
      const profile = {
        schema: "pirate.study-private-runtime/5",
        version: 5,
        chainId: 31337,
        communityId: f.config.communityId,
        sourceChainId: f.config.chainId,
        contract: f.v4.toLowerCase(),
        releaseHash: digest({ fixture: "private-selection-after-v4" }),
        speechPolicyHash: digest(budget.policy),
      };
      const env = {
        ...f.env,
        ...budget.env,
        STUDY_RUNTIME: "private-v5" as const,
        STUDY_PRIVATE_V5_PROFILE: JSON.stringify(profile),
      };
      const response = await studyV5PrivateHttp(
        new Request(firstSong.origin + path(original.lessonId), {
          headers: auth,
        }),
        {
          env,
          db: f.db as unknown as D1Database,
          reads: f.ports.publicReads!,
          config: f.config,
          now: f.clock,
        },
        { communityId: f.config.communityId, origin: firstSong.origin },
        new Headers(),
      );
      const retained = await json<StudyLesson>(response!);
      assert.equal(retained.lessonId, original.lessonId);
      assert.equal(retained.startedAt, original.startedAt);
      assert.deepEqual(retained.current, original.current);
      assert.deepEqual(
        await f.db
          .prepare(
            "SELECT binding_json FROM study_publications WHERE lesson_id=?",
          )
          .bind(original.lessonId)
          .first(),
        before,
      );
      assert.equal(f.store.entries("studyV5PrivateBinding:").length, 0);
    } finally {
      budget.close();
      await f.dispose();
    }
  },
);

test(
  "known unavailable speech consumes no learner take and a new authorized retry still grades locally",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19977);
    try {
      const auth = await f.login(),
        { lesson } = await f.start(auth);
      const open = () =>
        f.post(
          path(lesson.lessonId) + "/attempts",
          { presentationNumber: 1, takeNumber: 1 },
          auth,
        );
      const first = await json<{ attempt: StudyAttempt }>(await open());
      f.behavior(async () => {
        throw new StudySpeechError("fixture_known_refusal", "known_failed");
      });
      const failed = await json<StudyLessonSubmission>(
        await f.call(
          path(lesson.lessonId) +
            "/attempts/" +
            first.attempt.attemptId +
            "/audio",
          recording(auth),
        ),
      );
      assert.equal(failed.attempt.state, "unavailable");
      assert.equal(failed.lesson.progress.firstPassGraded, 0);
      const retry = await json<{ attempt: StudyAttempt }>(await open());
      assert.notEqual(retry.attempt.attemptId, first.attempt.attemptId);
      assert.equal(retry.attempt.lesson?.takeNumber, 1);
      f.behavior(async () => ({
        text: retry.attempt.line.text,
        language: "en",
      }));
      const passed = await json<StudyLessonSubmission>(
        await f.call(
          path(lesson.lessonId) +
            "/attempts/" +
            retry.attempt.attemptId +
            "/audio",
          recording(auth),
        ),
      );
      assert.equal(passed.lesson.progress.firstPassCorrect, 1);
      assert.ok(f.resolutions.some((r) => r.state === "refused"));
      assert.ok(f.resolutions.some((r) => r.state === "succeeded"));
    } finally {
      await f.dispose();
    }
  },
);

test(
  "actual accepting D1 transaction rolls back a start after the final session check loses authority",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19978);
    try {
      const auth = await f.login(),
        song = await f.song(auth);
      f.beforeBatch(async (statements) => {
        if (statements.some((sql) => sql.includes("INSERT INTO study_lessons")))
          await f.db.prepare("DELETE FROM community_sessions").run();
      });
      assert.equal(
        (
          await f.post(
            "/api/study/lessons",
            { requestId: crypto.randomUUID(), song },
            auth,
          )
        ).status,
        409,
      );
      assert.equal(
        await f.db
          .prepare("SELECT count(*) n FROM study_lessons")
          .first<number>("n"),
        0,
      );
      assert.equal(f.store.entries("studyV5PrivateBinding:").length, 0);
      assert.equal(f.calls(), 0);
    } finally {
      await f.dispose();
    }
  },
);

test(
  "an answer that the host's speech service never sent costs no unit and does not block the lesson",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19996, { productionSpeech: true });
    try {
      const auth = await f.login(),
        { lesson } = await f.start(auth);
      let answer = () =>
        Response.json({ error: "speech_credential_unavailable" }, {
          status: 503,
          headers: { [SPEECH_UNSENT_HEADER]: "true" },
        });
      Object.assign(f.operatorEnv, {
        COMMUNITY_SPEECH_SERVICE: { fetch: async () => answer() },
      });
      const take = async () => {
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            { presentationNumber: 1, takeNumber: 1 },
            auth,
          ),
        );
        return {
          opened,
          result: await json<StudyLessonSubmission>(
            await f.call(
              path(lesson.lessonId) + "/attempts/" + opened.attempt.attemptId + "/audio",
              recording(auth),
            ),
          ),
        };
      };
      const unsent = await take();
      assert.equal(unsent.result.attempt.state, "unavailable");
      assert.deepEqual(f.resolutions.map((r) => r.state), ["refused"]);
      answer = () => Response.json({ text: unsent.opened.attempt.line.text, language_code: "en" });
      const sent = await take();
      assert.equal(sent.result.lesson.progress.firstPassCorrect, 1);
      assert.deepEqual(f.resolutions.map((r) => r.state), ["refused", "succeeded"]);
    } finally {
      await f.dispose();
    }
  },
);

// Reproductions for review findings: use the actual default HTTP connector and
// safe-retry composition; only the remote response is replaced, never its guards.
for (const change of ["expiry", "release"] as const) {
  test(
    `physical rate-limit retry rechecks original ${change} before another upload`,
    { timeout: 60000 },
    async (t) => {
      const f = await privateStudyV5Fixture(
        change === "expiry" ? 19979 : 19980,
        { productionSpeech: true },
      );
      try {
        const auth = await f.login(),
          { lesson } = await f.start(auth);
        const opened = await json<{ attempt: StudyAttempt }>(
          await f.post(
            path(lesson.lessonId) + "/attempts",
            { presentationNumber: 1, takeNumber: 1 },
            auth,
          ),
        );
        const actualFetch = globalThis.fetch;
        let uploads = 0;
        t.mock.method(
          globalThis,
          "fetch",
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = input instanceof Request ? input.url : String(input);
            if (new URL(url).hostname !== "api.elevenlabs.io")
              return actualFetch(input, init);
            uploads++;
            assert.equal(init?.method, "POST");
            assert.ok(init?.body instanceof FormData);
            if (uploads === 1) {
              if (change === "expiry") f.advance(61000);
              else
                f.operatorEnv.STUDY_PRIVATE_V5_PROFILE = JSON.stringify({
                  ...JSON.parse(f.operatorEnv.STUDY_PRIVATE_V5_PROFILE),
                  releaseHash: "0x" + "f1".repeat(32),
                });
            }
            return new Response("rate limited before processing", {
              status: 429,
            });
          },
        );
        const response = await f.call(
          path(lesson.lessonId) +
            "/attempts/" +
            opened.attempt.attemptId +
            "/audio",
          recording(auth),
        );
        const result = await json<StudyLessonSubmission>(response);
        assert.equal(
          uploads,
          1,
          "retired original authority must stop the second physical HTTP upload",
        );
        assert.equal(result.attempt.state, "unavailable");
        assert.equal(result.lesson.progress.firstPassGraded, 0);
        assert.ok(f.resolutions.some((r) => r.state === "refused"));
        assert.equal(
          f.resolutions.some(
            (r) => r.state === "succeeded" || r.state === "unknown",
          ),
          false,
        );
        assert.equal(f.store.entries("intent:").length, 0);
      } finally {
        await f.dispose();
      }
    },
  );
}

for (const website of [true, false]) {
  test(
    `website latest excludes retained Telegram lessons with ${website ? "an older website lesson" : "Telegram-only history"}`,
    { timeout: 60000 },
    async () => {
      const f = await privateStudyV5Fixture(website ? 19981 : 19982);
      try {
        const auth = await f.login(),
          { lesson, song } = await f.start(auth);
        const row = await f.db
          .prepare("SELECT account_id FROM study_lessons WHERE lesson_id=?")
          .bind(lesson.lessonId)
          .first<{ account_id: string }>();
        assert.ok(row);
        const state = structuredClone(
          (await f.lessonRow(lesson.lessonId)).state,
        );
        delete state.privateV5;
        state.telegram = {
          fenceHash: "0x" + "c1".repeat(32),
          authorizationId: "0x" + "c2".repeat(32),
        };
        state.startedAt += 1000;
        const { StudyLessonStore } = await import(
          "../packages/study/lesson-store.ts"
        );
        await new StudyLessonStore(f.db).create(
          { accountId: row.account_id, communityId: f.config.communityId },
          crypto.randomUUID(),
          state,
        );
        if (!website)
          await f.db
            .prepare(
              "UPDATE study_lessons SET history_deleted_at=? WHERE lesson_id=?",
            )
            .bind(f.clock(), lesson.lessonId)
            .run();
        const providerCalls = f.calls(),
          bindings = f.store.entries("studyV5PrivateBinding:").length;
        const latest = await json<StudyLesson | null>(
          await f.get(
            "/api/study/lessons?song=" +
              encodeURIComponent(JSON.stringify(song)),
            auth,
          ),
        );
        assert.equal(
          latest?.lessonId ?? null,
          website ? lesson.lessonId : null,
        );
        assert.equal(f.calls(), providerCalls);
        assert.equal(
          f.store.entries("studyV5PrivateBinding:").length,
          bindings,
        );
        assert.equal(f.store.entries("intent:").length, 0);
      } finally {
        await f.dispose();
      }
    },
  );
}

// Ways the proof can get lost between the page and the ledger: the learner says it
// and not the site's own records; a take that was refused before Join is refused
// after it, or one that was heard is heard and charged again; an account that only
// signed in uses the last quarter; a site without the tables loses it.
test(
  "in Study the day's last quarter opens with the member's own proof",
  { timeout: 60000 },
  async () => {
    const f = await privateStudyV5Fixture(19969, { dailyUnits: 6 });
    try {
      const auth = await f.login(), { lesson } = await f.start(auth);
      const accountId = (await f.db.prepare("SELECT account_id FROM study_lessons WHERE lesson_id=?")
        .bind(lesson.lessonId).first<string>("account_id"))!;
      const proofs = await provenMembers(f.db, f.config.communityId);
      // Somebody else is proven. From this member's first take on the quarter is kept.
      const first = await f.login(6), begun = await f.start(first);
      await proofs.join((await f.db.prepare("SELECT account_id FROM study_lessons WHERE lesson_id=?")
        .bind(begun.lesson.lessonId).first<string>("account_id"))!);
      let sent = "";
      const learner = (headers: typeof auth, started: StudyLesson) => {
        let at = started;
        return async () => {
          const opened = await json<{ attempt: StudyAttempt }>(await f.post(path(started.lessonId) + "/attempts",
            { presentationNumber: at.current!.presentationNumber, takeNumber: at.current!.takeNumber }, headers));
          f.heard(opened.attempt.line.text);
          sent = path(started.lessonId) + "/attempts/" + opened.attempt.attemptId + "/audio";
          const init = recording(headers);
          const result = await json<StudyLessonSubmission>(await f.call(sent,
            { ...init, headers: { ...(init.headers as Record<string, string>), "x-proven": "true" } }));
          at = result.lesson;
          return result.attempt.failure ?? result.attempt.state;
        };
      };
      assert.equal(await learner(first, begun.lesson)(), "assessed");
      const take = learner(auth, lesson);
      for (let i = 0; i < 4; i++) assert.equal(await take(), "assessed");
      const heard = sent;
      assert.equal(await take(), "speech_budget_exhausted");
      assert.equal(f.calls(), 5);
      await proofs.join(accountId);
      // The answer to an earlier take got lost and it is sent once more.
      assert.equal((await json<StudyLessonSubmission>(await f.call(heard, recording(auth)))).attempt.state, "assessed");
      assert.equal(f.calls(), 5);
      assert.equal(await take(), "assessed");
      assert.equal(await take(), "speech_budget_exhausted");
      assert.equal(f.calls(), 6);
    } finally {
      await f.dispose();
    }
  },
);
