import assert from "node:assert/strict";
import test from "node:test";
import type { StudyAttempt } from "../packages/study/contracts.ts";
import type {
  StudyLesson,
  StudyLessonSubmission,
} from "../packages/study/lesson.ts";
import { readPublicStudyResults } from "../services/learning-public-readback.ts";
import {
  json,
  path,
  privateStudyV5Fixture,
  recording,
} from "./study-private-v5-runtime-fixture.ts";

test(
  "public Study progress counts assigned lines, preserves first misses and includes resolved misses",
  { timeout: 120_000 },
  async () => {
    const f = await privateStudyV5Fixture(19844, { dailyUnits: 20 });
    try {
      const auth = await f.login();
      const { lesson } = await f.start(auth);
      const { state } = await f.lessonRow(lesson.lessonId);
      const route = path(lesson.lessonId);
      const taken: { text: string }[] = [];
      const checkProgress = async (current: StudyLesson) => {
        const page = await readPublicStudyResults({
          db: f.db,
          communityId: f.config.communityId,
          profileHash: state.privateV5.profileHash,
        });
        if (current.status !== "completed") {
          assert.deepEqual(page.items, [], "an unfinished lesson is not public");
          return;
        }
        assert.equal(page.items.length, 1);
        // Neither the account, what was heard nor the lyrics are in it.
        assert.doesNotMatch(
          JSON.stringify(page),
          /accountId|heardTranscript|purple lanterns/,
        );
        for (const { text } of taken)
          assert.equal(JSON.stringify(page).includes(text), false);
        const result = page.items[0]!;
        assert.equal(result.lessonId, lesson.lessonId);
        assert.equal(result.status, current.status);
        assert.deepEqual(result.progress, {
          totalLines: 10,
          firstPassCorrect: current.progress.firstPassCorrect,
          completedLines: current.progress.resolved,
        });
      };

      // Miss one line on the first presentation and a second on every
      // presentation. Both eventually resolve, only the first is mastered.
      const first = lesson.current!.line.lineId;
      let second: string | undefined;
      let current = lesson;
      let takes = 0;
      while (current.current) {
        assert.ok(++takes <= 20);
        const { presentationNumber, takeNumber, line } = current.current;
        if (line.lineId !== first) second ??= line.lineId;
        taken.push(line);
        const miss = presentationNumber === 1 || line.lineId === second;
        const { attempt } = await json<{ attempt: StudyAttempt }>(
          await f.post(
            route + "/attempts",
            { presentationNumber, takeNumber },
            auth,
          ),
        );
        f.heard(miss ? "purple lanterns under frozen clouds" : line.text);
        const graded = await json<StudyLessonSubmission>(
          await f.call(
            route + "/attempts/" + attempt.attemptId + "/audio",
            recording(auth),
          ),
        );
        assert.equal(graded.attempt.state, "assessed");
        current = graded.lesson;
        if (takes === 1 || (line.lineId === first && !miss))
          await checkProgress(current);
      }
      assert.equal(current.status, "completed");
      assert.equal(current.progress.firstPassCorrect, 8);
      assert.equal(current.progress.mastered, 9);
      assert.equal(current.progress.resolved, 10);
      await checkProgress(current);
    } finally {
      await f.dispose();
    }
  },
);
