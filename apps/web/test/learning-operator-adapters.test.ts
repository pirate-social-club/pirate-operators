// Queued only: pure memory tests, no providers, microphone, sockets or chain.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { StudyAttempt } from "../../../packages/study/contracts.ts";
import type { StudyLesson } from "../../../packages/study/lesson.ts";
import type { StudyClient } from "../src/study/client.ts";
import {
  createOperatorStudyingClient,
  operatorStudyPayload,
  operatorStudyResult,
} from "../src/study/operator-studying-adapter.ts";
import type { StudyingAttemptInput } from "../src/study/studying-route-model.ts";
import {
  createOperatorKaraokePort,
  type KaraokeAttemptView,
} from "../src/karaoke/operator-karaoke-adapter.ts";
import { LearningServiceError } from "../src/karaoke/operator-learning-http.ts";

const id = (digit: string) => `0x${digit.repeat(64)}`;
function lesson(): StudyLesson {
  const song = {
    chainId: 6343,
    postsContract: `0x${"1".repeat(40)}`,
    communityId: id("2"),
    postId: id("3"),
    lyricRevision: 1,
  };
  return {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId: id("4"),
    song,
    startedAt: 100,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: null,
    status: "active",
    completionReason: null,
    current: {
      line: {
        ...song,
        lineId: id("5"),
        lineVersion: 1,
        text: "I am going home",
        language: "en",
        manifestDigest: id("6"),
      },
      presentationNumber: 1,
      takeNumber: 1,
      attempt: null,
    },
    lastAttempt: null,
    progress: {
      total: 4,
      resolved: 0,
      mastered: 0,
      presentations: 0,
      presentationCap: 12,
      firstPassGraded: 0,
      firstPassCorrect: 0,
    },
    qualification: "not_evaluated",
  };
}
function attempt(
  value = lesson(),
  state: StudyAttempt["state"] = "ready",
): StudyAttempt {
  return {
    schema: "pirate.study.attempt/1",
    kind: "say-it-back",
    attemptId: id("7"),
    line: value.current!.line,
    policy: "script_aware_token_phonetic_v5",
    startedAt: 100,
    completedAt: null,
    state,
    grade: null,
    failure: null,
    lesson: { lessonId: value.lessonId, presentationNumber: 1, takeNumber: 1 },
    recordingDurationMs: null,
    qualification: "not_evaluated",
  };
}
function input(value = lesson()): StudyingAttemptInput {
  return {
    type: "say_it_back",
    session_id: value.lessonId,
    exercise_id: value.current!.line.lineId,
    attempt_number: 1,
    idempotency_key: "same-audio-key",
    audio: new Blob(["audio"], { type: "audio/webm" }),
    audio_duration_ms: 1000,
    content_type: "audio/webm",
  };
}
function client(value = lesson()): StudyClient {
  return {
    load: async () => value,
    refresh: async () => value,
    restart: async () => value,
    open: async () => ({ attempt: attempt(value), lesson: value }),
    submit: async () => {
      throw new Error("No scripted submission");
    },
  };
}

test("lost final upload acknowledgement reconciles exact attempt and preserves actual result", async () => {
  const initial = lesson(),
    finalAttempt = {
      ...attempt(initial, "assessed"),
      grade: {
        correct: true,
        matchKind: "exact" as const,
        policyRevision: "script_aware_token_phonetic_v5" as const,
      },
    };
  const completed: StudyLesson = {
    ...initial,
    status: "completed",
    current: null,
    completedAt: 200,
    lastAttempt: finalAttempt,
    progress: { ...initial.progress, resolved: 4, firstPassCorrect: 3 },
  };
  let opens = 0,
    uploads = 0,
    refreshes = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      return { attempt: attempt(initial), lesson: initial };
    },
    submit: async (lessonId, attemptId) => {
      uploads++;
      assert.equal(lessonId, initial.lessonId);
      assert.equal(attemptId, finalAttempt.attemptId);
      throw new Error("ack lost");
    },
    refresh: async () => {
      refreshes++;
      return completed;
    },
  });
  await port.loadLesson("song");
  const result = await port.submitAttempt(input(initial));
  assert.equal(result.outcome, "correct");
  assert.equal(result.session?.first_pass_correct_count, 3);
  assert.deepEqual(result.next_lesson?.exercises, []);
  assert.equal(result.study_progress, undefined);
  assert.deepEqual([opens, uploads, refreshes], [1, 1, 1]);
});

test("unconfirmed upload holds card and cannot open another reservation", async () => {
  const initial = lesson();
  let opens = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      return { attempt: attempt(initial), lesson: initial };
    },
    refresh: async () => {
      throw new Error("offline");
    },
  });
  await port.loadLesson("song");
  await assert.rejects(port.submitAttempt(input(initial)), {
    details: {
      reason_code: "study_provider_outcome_unknown",
      next_action: "operator_review",
    },
  });
  await assert.rejects(port.submitAttempt(input(initial)));
  assert.equal(opens, 1);
});

test("provider uncertainty after reload blocks before any microphone upload or open", async () => {
  const initial = lesson();
  initial.current!.attempt = attempt(initial, "uncertain");
  let opened = false;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opened = true;
      throw new Error("must not open");
    },
  });
  const payload = await port.loadLesson("song");
  assert.equal(
    payload.spoken_submission?.session_item_id,
    initial.current!.line.lineId,
  );
  await assert.rejects(port.submitAttempt(input(initial)));
  assert.equal(opened, false);
});

test("refused speech and re-record have no fabricated miss, streak or reward", () => {
  const initial = lesson(),
    unavailable = attempt(initial, "unavailable");
  assert.throws(
    () => operatorStudyResult({ attempt: unavailable, lesson: initial }),
    {
      details: {
        reason_code: "study_provider_refused",
        next_action: "record_again",
      },
    },
  );
  for (const failure of ["speech_member_daily_limit_reached", "speech_budget_exhausted"])
    assert.throws(
      () =>
        operatorStudyResult({
          attempt: { ...unavailable, failure },
          lesson: initial,
        }),
      {
        message: "Practice is used up today. Try again tomorrow.",
      },
    );
  const ungraded = {
    ...attempt(initial, "assessed"),
    grade: {
      correct: false,
      matchKind: "none" as const,
      policyRevision: "script_aware_token_phonetic_v5" as const,
      rerecordReason: "low_voice_overlap" as const,
    },
  };
  const result = operatorStudyResult({ attempt: ungraded, lesson: initial });
  assert.equal(result.outcome, "ungraded_rerecord");
  assert.equal(result.study_progress, undefined);
  assert.equal(operatorStudyPayload(initial).reward_label, undefined);
});

test("auth/account switch is held without attempting recovery under another identity", async () => {
  const initial = lesson();
  let refreshes = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    submit: async () => {
      throw Object.assign(new Error("account changed"), {
        status: 401,
        code: "study_account_changed",
      });
    },
    refresh: async () => {
      refreshes++;
      return initial;
    },
  });
  await port.loadLesson("song");
  await assert.rejects(port.submitAttempt(input(initial)), {
    code: "study_account_changed",
  });
  assert.equal(refreshes, 0);
});

const open: KaraokeAttemptView = {
  state: "open",
  ticket: { body: { ticketId: "same-ticket" } },
  socketUrl: "wss://community.invalid/attempt",
  proof: "fixture-proof",
  elapsedMs: 1400,
};
test("lost ticket response recovers same ticket; subsequent retries do not create another", async () => {
  let reads = 0,
    writes = 0;
  const port = createOperatorKaraokePort({
    account: "fixture-account",
    postId: "fixture-post",
    csrf: () => "fixture-csrf",
    request: async <T>(_path: string, body?: unknown): Promise<T> => {
      if (body !== undefined) {
        writes++;
        throw new Error("ack lost");
      }
      reads++;
      return (reads === 1 ? { state: "none" } : open) as T;
    },
  });
  assert.equal((await port.ticket()).ticketId, "same-ticket");
  assert.equal((await port.ticket()).ticketId, "same-ticket");
  assert.equal(writes, 1);
  port.dispose();
});

test("an unresolved start blocks automatic retry but allows a deliberate later ticket request", async () => {
  let writes = 0;
  const port = createOperatorKaraokePort({
    account: "fixture-account",
    postId: "fixture-post",
    csrf: () => "fixture-csrf",
    request: async <T>(_path: string, body?: unknown): Promise<T> => {
      if (body !== undefined) {
        writes++;
        if (writes === 1) throw new Error("unknown dispatch");
        return open as T;
      }
      return { state: "none" } as T;
    },
  });
  await assert.rejects(port.ticket(), /karaoke_start_outcome_unknown/);
  const originalNow = Date.now;
  Date.now = () => originalNow() + 10_001;
  try {
    assert.equal((await port.ticket()).ticketId, "same-ticket");
  } finally {
    Date.now = originalNow;
  }
  assert.equal(writes, 2);
  port.dispose();
});

test("explicit pre-dispatch budget refusal preserves evidence and allows deliberate same-step retry", async () => {
  let writes = 0;
  const port = createOperatorKaraokePort({
    account: "fixture-account",
    postId: "fixture-post",
    csrf: () => "fixture-csrf",
    request: async <T>(_path: string, body?: unknown): Promise<T> => {
      if (body !== undefined) {
        writes++;
        throw new LearningServiceError(
          429,
          "speech_budget_exhausted",
          "Community limit",
          {
            // This injected transport denies BEFORE dispatch. These counters
            // count transport calls, not committed endpoint work. A real HTTP
            // 429 response is separately asserted uncertain in the HTTP suite.
            stage: "before_dispatch",
            path: "/api/karaoke/tickets",
            method: "POST",
          },
        );
      }
      return { state: "none" } as T;
    },
  });
  await assert.rejects(port.ticket(), { code: "speech_budget_exhausted" });
  await assert.rejects(port.ticket(), { status: 429 });
  assert.equal(writes, 2);
  port.dispose();
});

test("disposing an in-flight ticket ignores its late identity and cannot start a new request", async () => {
  let resolve!: (value: unknown) => void;
  const port = createOperatorKaraokePort({
    account: "fixture-account",
    postId: "fixture-post",
    csrf: () => "fixture-csrf",
    request: <T>() =>
      new Promise<T>((done) => {
        resolve = done as (value: unknown) => void;
      }),
  });
  const pending = port.ticket();
  port.dispose();
  resolve(open);
  await assert.rejects(pending, /closed/);
  await assert.rejects(port.ticket(), /closed/);
});

test("ready readback retains the original live Study upload across reload and replacement audio", async () => {
  const initial = lesson(),
    originalAttempt = attempt(initial);
  let saved: StudyLesson = {
      ...initial,
      current: { ...initial.current!, attempt: originalAttempt },
    },
    finishOriginal!: () => void,
    opens = 0,
    uploads = 0;
  const original = input(initial);
  const server = new Promise<void>((resolve) => {
    finishOriginal = resolve;
  }).then(() => {
    saved = {
      ...initial,
      status: "completed",
      current: null,
      completedAt: 200,
      lastAttempt: {
        ...originalAttempt,
        state: "assessed",
        grade: {
          correct: true,
          matchKind: "exact",
          policyRevision: "script_aware_token_phonetic_v5",
        },
      },
      progress: { ...initial.progress, resolved: 4, firstPassCorrect: 3 },
    };
  });
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      return { attempt: originalAttempt, lesson: initial };
    },
    submit: async (lessonId, attemptId, audio) => {
      uploads++;
      assert.equal(lessonId, initial.lessonId);
      assert.equal(attemptId, originalAttempt.attemptId);
      assert.equal(
        audio,
        original.type === "say_it_back" ? original.audio : null,
      );
      throw new Error("delivery unknown while original body still streams");
    },
    refresh: async () => saved,
  });
  await port.loadLesson("song");
  await assert.rejects(port.submitAttempt(original), {
    details: {
      reason_code: "study_answer_checking",
      next_action: "check_again",
    },
  });
  const held = await port.loadLesson("song");
  assert.equal(held.spoken_submission?.state, "checking");
  assert.equal(
    held.spoken_submission?.session_item_id,
    originalAttempt.line.lineId,
  );
  await assert.rejects(port.submitAttempt(input(initial)));
  assert.deepEqual([opens, uploads], [1, 1]);
  finishOriginal();
  await server;
  const resolved = await port.loadLesson("song");
  assert.deepEqual(resolved.exercises, []);
  assert.equal(resolved.correct_count, 3);
  assert.equal(resolved.spoken_submission, null);
  assert.deepEqual([opens, uploads], [1, 1]);
});

test("ready result is checking and malformed assessed result is uncertainty, never provider refusal", () => {
  const value = lesson();
  assert.throws(
    () =>
      operatorStudyResult({ lesson: value, attempt: attempt(value, "ready") }),
    {
      details: {
        reason_code: "study_answer_checking",
        next_action: "check_again",
      },
    },
  );
  assert.throws(
    () =>
      operatorStudyResult({
        lesson: value,
        attempt: attempt(value, "assessed"),
      }),
    {
      details: {
        reason_code: "study_provider_outcome_unknown",
        next_action: "operator_review",
      },
    },
  );
});

test("a fresh adapter holds an existing ready attempt as checking and refuses restart until grading ends", async () => {
  const value = lesson();
  value.current!.attempt = attempt(value, "ready");
  let opens = 0,
    restarts = 0;
  const port = createOperatorStudyingClient({
    ...client(value),
    open: async () => {
      opens++;
      throw new Error("must not replace existing ready upload");
    },
    restart: async () => {
      restarts++;
      throw new Error("must not abandon while answer is being checked");
    },
  });
  const payload = await port.loadLesson("song");
  assert.equal(payload.spoken_submission?.state, "checking");
  await assert.rejects(port.submitAttempt(input(value)), {
    details: {
      reason_code: "study_answer_checking",
      next_action: "check_again",
    },
  });
  await assert.rejects(port.restartLesson!(), {
    details: {
      reason_code: "study_answer_checking",
      next_action: "check_again",
    },
  });
  assert.deepEqual([opens, restarts], [0, 0]);
});

// A reservation request that never left the browser sent no audio, so nothing
// is in doubt at the speech service.
const offline = () => new TypeError("Failed to fetch");
test("an offline reservation that sent no audio stays retryable and completes later", async () => {
  const initial = lesson(),
    graded = {
      ...attempt(initial, "assessed"),
      grade: {
        correct: true,
        matchKind: "exact" as const,
        policyRevision: "script_aware_token_phonetic_v5" as const,
      },
    };
  const completed: StudyLesson = {
    ...initial,
    status: "completed",
    current: null,
    completedAt: 200,
    lastAttempt: graded,
    progress: { ...initial.progress, resolved: 4, firstPassCorrect: 3 },
  };
  let online = false,
    opens = 0,
    uploads = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      if (!online) throw offline();
      return { attempt: attempt(initial), lesson: initial };
    },
    submit: async () => {
      uploads++;
      return { lesson: completed, attempt: graded };
    },
    refresh: async () => {
      if (!online) throw offline();
      return initial;
    },
  });
  await port.loadLesson("song");
  const refused = await port.submitAttempt(input(initial)).then(
    () => null,
    (error: { details?: unknown; status?: number; message?: string }) => error,
  );
  assert.equal(refused?.details, undefined);
  assert.equal(refused?.status, undefined);
  assert.equal(refused?.message, "Couldn’t save. Try again.");
  assert.deepEqual([opens, uploads], [1, 0]);
  online = true;
  const result = await port.submitAttempt(input(initial));
  assert.equal(result.outcome, "correct");
  assert.deepEqual([opens, uploads], [2, 1]);
});
test("an offline upload after a confirmed reservation is still held, never re-sent", async () => {
  const initial = lesson();
  let opens = 0,
    uploads = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      return { attempt: attempt(initial), lesson: initial };
    },
    submit: async () => {
      uploads++;
      throw offline();
    },
    refresh: async () => {
      throw offline();
    },
  });
  await port.loadLesson("song");
  await assert.rejects(port.submitAttempt(input(initial)), {
    details: {
      reason_code: "study_provider_outcome_unknown",
      next_action: "operator_review",
    },
  });
  await assert.rejects(port.submitAttempt(input(initial)));
  assert.deepEqual([opens, uploads], [1, 1]);
});
test("a reservation the service refused is not treated as a lost connection", async () => {
  const initial = lesson();
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      throw new Error("This lesson is unavailable.");
    },
    refresh: async () => {
      throw new Error("This lesson is unavailable.");
    },
  });
  await port.loadLesson("song");
  await assert.rejects(port.submitAttempt(input(initial)), {
    details: {
      reason_code: "study_provider_outcome_unknown",
      next_action: "operator_review",
    },
  });
});

// The reservation reaches the service and reserves the attempt, but its answer
// is lost on the way back, while the read-back succeeds. No audio left this
// adapter.
test("a reservation whose answer was lost, read back as ready with no audio sent, stays retryable", async () => {
  const initial = lesson(),
    reserved: StudyLesson = {
      ...initial,
      current: { ...initial.current!, attempt: attempt(initial) },
    },
    graded = {
      ...attempt(initial, "assessed"),
      grade: {
        correct: true,
        matchKind: "exact" as const,
        policyRevision: "script_aware_token_phonetic_v5" as const,
      },
    };
  const completed: StudyLesson = {
    ...initial,
    status: "completed",
    current: null,
    completedAt: 200,
    lastAttempt: graded,
    progress: { ...initial.progress, resolved: 4, firstPassCorrect: 3 },
  };
  let opens = 0,
    uploads = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      // The service reserves on the first call too; only its answer is lost.
      if (opens++ === 0) throw offline();
      return { attempt: attempt(initial), lesson: reserved };
    },
    submit: async () => {
      uploads++;
      return { lesson: completed, attempt: graded };
    },
    refresh: async () => reserved,
  });
  await port.loadLesson("song");
  const refused = await port.submitAttempt(input(initial)).then(
    () => null,
    (error: { details?: unknown; status?: number; message?: string }) => error,
  );
  assert.equal(refused?.details, undefined);
  assert.equal(refused?.status, undefined);
  assert.equal(refused?.message, "Couldn’t save. Try again.");
  assert.deepEqual([opens, uploads], [1, 0]);
  // A re-read of the lesson by the same adapter does not turn it into a hold.
  const reread = await port.loadLesson("song");
  assert.equal(reread.spoken_submission, null);
  const result = await port.submitAttempt(input(initial));
  assert.equal(result.outcome, "correct");
  assert.deepEqual([opens, uploads], [2, 1]);
});
test("a reservation whose answer was lost is still held when the read-back shows audio at the service", async () => {
  const initial = lesson(),
    assessing: StudyLesson = {
      ...initial,
      current: { ...initial.current!, attempt: attempt(initial, "assessing") },
    };
  let opens = 0,
    uploads = 0;
  const port = createOperatorStudyingClient({
    ...client(initial),
    open: async () => {
      opens++;
      throw offline();
    },
    submit: async () => {
      uploads++;
      throw new Error("must not send audio to an attempt already assessing");
    },
    refresh: async () => assessing,
  });
  await port.loadLesson("song");
  const first = await port.submitAttempt(input(initial)).then(
    () => null,
    (error: { message?: string }) => error,
  );
  assert.notEqual(first?.message, "Couldn’t save. Try again.");
  const reread = await port.loadLesson("song");
  assert.equal(reread.spoken_submission?.state, "checking");
  await assert.rejects(port.submitAttempt(input(initial)), {
    details: {
      reason_code: "study_answer_checking",
      next_action: "check_again",
    },
  });
  assert.deepEqual([opens, uploads], [1, 0]);
});
