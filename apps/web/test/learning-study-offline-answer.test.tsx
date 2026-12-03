// Actual Study route view over the actual operator adapter; the lesson
// service and the microphone are scripted in memory. No provider or network.
//
// The way this strands a learner, written down before the fix: the phone is
// offline when they stop recording. The request that reserves the attempt
// never leaves the browser and no audio is sent, yet the screen says
// "Couldn't get your result. This lesson can't continue. Start a new one."
// and offers only "New lesson", which abandons the lesson.
// A second way, from a review of #118: the reservation reaches the service,
// its answer is lost on the way back, and the read-back succeeds and shows the
// attempt reserved. No audio was sent, yet the card is held.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { StudyAttempt } from "../../../packages/study/contracts.ts";
import type { StudyLesson } from "../../../packages/study/lesson.ts";
import type { StudyClient } from "../src/study/client.ts";
import { createOperatorStudyingClient } from "../src/study/operator-studying-adapter.ts";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import type { StudyingRecorder } from "../src/study/studying-route-model.ts";

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  document.body.replaceChildren();
});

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
function reserved(value: StudyLesson): StudyAttempt {
  return {
    schema: "pirate.study.attempt/1",
    kind: "say-it-back",
    attemptId: id("7"),
    line: value.current!.line,
    policy: "script_aware_token_phonetic_v5",
    startedAt: 100,
    completedAt: null,
    state: "ready",
    grade: null,
    failure: null,
    lesson: { lessonId: value.lessonId, presentationNumber: 1, takeNumber: 1 },
    recordingDurationMs: null,
    qualification: "not_evaluated",
  };
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === text,
  );
async function press(host: HTMLElement, text: string) {
  const control = await vi.waitFor(() => {
    const found = button(host, text);
    expect(found).toBeDefined();
    return found!;
  });
  control.click();
}

test("an answer that could not be sent while offline leaves the card to try again", async () => {
  const initial = lesson(),
    attempt = reserved(initial),
    graded: StudyAttempt = {
      ...attempt,
      state: "assessed",
      grade: {
        correct: true,
        matchKind: "exact",
        policyRevision: "script_aware_token_phonetic_v5",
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
  const service: StudyClient = {
    load: async () => initial,
    refresh: async () => {
      if (!online) throw new TypeError("Failed to fetch");
      return initial;
    },
    restart: async () => initial,
    open: async () => {
      opens++;
      if (!online) throw new TypeError("Failed to fetch");
      return { attempt, lesson: initial };
    },
    submit: async () => {
      uploads++;
      return { lesson: completed, attempt: graded };
    },
  };
  const microphone: StudyingRecorder = {
    start: async () => {},
    stop: async () => ({
      audio: new Blob(["audio"], { type: "audio/webm" }),
      contentType: "audio/webm",
      durationMs: 1_000,
    }),
    cancel: async () => {},
  };
  const studyAgain = vi.fn();
  // One adapter for the whole mount: a prop expression is re-evaluated on
  // every read, and a second adapter would not know the loaded lesson.
  const port = createOperatorStudyingClient(service);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <StudyingRouteView
          postId="song"
          client={port}
          recorder={microphone}
          onStudyAgain={studyAgain}
        />
      ),
      host,
    ),
  );

  await press(host, "Record");
  await press(host, "Stop");
  await vi.waitFor(() => expect(opens).toBe(1));
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Your answer could not be saved. Try again.",
    ),
  );
  expect(host.textContent).not.toContain("Couldn't get your result");
  expect(host.textContent).not.toContain("This lesson can't continue");
  expect(button(host, "New lesson")).toBeUndefined();
  expect(uploads).toBe(0);

  online = true;
  await press(host, "Record");
  await press(host, "Stop");
  await vi.waitFor(() => expect(uploads).toBe(1));
  expect(opens).toBe(2);
  expect(host.textContent).not.toContain("Couldn't get your result");
  expect(studyAgain).not.toHaveBeenCalled();
});

test("an answer whose reservation reply was lost, with nothing sent, can be tried again", async () => {
  const initial = lesson(),
    attempt = reserved(initial),
    held: StudyLesson = {
      ...initial,
      current: { ...initial.current!, attempt },
    },
    graded: StudyAttempt = {
      ...attempt,
      state: "assessed",
      grade: {
        correct: true,
        matchKind: "exact",
        policyRevision: "script_aware_token_phonetic_v5",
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
  const service: StudyClient = {
    load: async () => initial,
    // The read-back works and shows the attempt the lost request reserved.
    refresh: async () => held,
    restart: async () => initial,
    open: async () => {
      if (opens++ === 0) throw new TypeError("Failed to fetch");
      return { attempt, lesson: held };
    },
    submit: async () => {
      uploads++;
      return { lesson: completed, attempt: graded };
    },
  };
  const microphone: StudyingRecorder = {
    start: async () => {},
    stop: async () => ({
      audio: new Blob(["audio"], { type: "audio/webm" }),
      contentType: "audio/webm",
      durationMs: 1_000,
    }),
    cancel: async () => {},
  };
  const studyAgain = vi.fn();
  const port = createOperatorStudyingClient(service);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <StudyingRouteView
          postId="song"
          client={port}
          recorder={microphone}
          onStudyAgain={studyAgain}
        />
      ),
      host,
    ),
  );

  await press(host, "Record");
  await press(host, "Stop");
  await vi.waitFor(() => expect(opens).toBe(1));
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Your answer could not be saved. Try again.",
    ),
  );
  expect(host.textContent).not.toContain("Couldn't get your result");
  expect(button(host, "New lesson")).toBeUndefined();
  expect(uploads).toBe(0);

  await press(host, "Record");
  await press(host, "Stop");
  await vi.waitFor(() => expect(uploads).toBe(1));
  expect(opens).toBe(2);
  expect(host.textContent).not.toContain("Couldn't get your result");
  expect(studyAgain).not.toHaveBeenCalled();
});
