// Study on a second device while an answer is being judged:
// - while the current attempt is ready or assessing, the second device shows
//   "being checked" (EN/AR) with one button ("Check again") that refreshes the
//   saved lesson without abandoning it;
// - "New lesson" is shown only once nothing is being judged any more (such as
//   an uncertain provider outcome).
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { StudyAttempt } from "../../../packages/study/contracts.ts";
import type { StudyLesson, StudySong } from "../../../packages/study/lesson.ts";
import { createStudyClient } from "../src/study/client.ts";
import { createOperatorStudyingClient } from "../src/study/operator-studying-adapter.ts";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import type { StudyingRecorder } from "../src/study/studying-route-model.ts";

const COMMUNITY = `0x${"2".repeat(64)}`;
const POSTS = `0x${"1".repeat(40)}`;
const POST_ID = `0x${"3".repeat(64)}`;
const LESSON_ID = "33333333-3333-4333-8333-333333333333";
const SECOND_LESSON_ID = "44444444-4444-4444-8444-444444444444";
const ACCOUNT = `0x${"7".repeat(40)}`;
const CSRF = "fixture-csrf";

const disposers: Array<() => void> = [];

afterEach(() => {
  disposers.splice(0).reverse().forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

function studySong(): StudySong {
  return {
    chainId: 6343,
    postsContract: POSTS,
    communityId: COMMUNITY,
    postId: POST_ID,
    lyricRevision: 1,
  };
}

function line(idByte: string, text: string) {
  return {
    ...studySong(),
    lineId: `0x${idByte.repeat(64)}`,
    lineVersion: 1,
    text,
    language: "en",
    manifestDigest: `0x${"6".repeat(64)}`,
  };
}

function attempt(
  lessonId: string,
  state: StudyAttempt["state"],
  currentLine = line("5", "First line"),
): StudyAttempt {
  return {
    schema: "pirate.study.attempt/1",
    kind: "say-it-back",
    attemptId: "attempt-device-1",
    line: currentLine,
    policy: "script_aware_token_phonetic_v5",
    startedAt: 100,
    completedAt: state === "assessed" || state === "uncertain" ? 150 : null,
    state,
    grade:
      state === "assessed"
        ? {
            correct: true,
            matchKind: "exact",
            policyRevision: "script_aware_token_phonetic_v5",
          }
        : null,
    failure: state === "uncertain" ? "speech_unknown" : null,
    lesson: { lessonId, presentationNumber: 1, takeNumber: 1 },
    recordingDurationMs: 1_500,
    qualification: "not_evaluated",
  };
}

function lessonFixture(
  lessonId: string,
  currentLine: ReturnType<typeof line>,
  currentAttempt: StudyAttempt | null,
  resolved = 0,
): StudyLesson {
  return {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId,
    song: studySong(),
    startedAt: 100,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: null,
    status: "active",
    completionReason: null,
    current: {
      line: currentLine,
      presentationNumber: 1,
      takeNumber: 1,
      attempt: currentAttempt,
    },
    lastAttempt: null,
    progress: {
      total: 4,
      resolved,
      mastered: resolved,
      presentations: resolved,
      presentationCap: 12,
      firstPassGraded: resolved,
      firstPassCorrect: resolved,
    },
    qualification: "not_evaluated",
  };
}

const buttons = (host: HTMLElement) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].map((node) =>
    node.textContent?.trim() ?? "",
  );

const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === text,
  );

function mountStudy(
  getLesson: () => StudyLesson,
  onNewLesson?: () => StudyLesson,
  recorder?: StudyingRecorder,
) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), location.origin);
      const key = `${init?.method ?? "GET"} ${url.pathname}`;
      calls.push(key);
      if (key === "GET /api/session") {
        return Response.json({
          authenticated: true,
          mossAddress: ACCOUNT,
          csrf: CSRF,
          blocked: false,
        });
      }
      if (key === "POST /api/study/lessons") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { resume?: boolean };
        return Response.json(
          body.resume ? getLesson() : (onNewLesson?.() ?? getLesson()),
          { headers: { "x-study-lesson": "open" } },
        );
      }
      if (key === `GET /api/study/lessons/${LESSON_ID}`) {
        return Response.json(getLesson());
      }
      if (key === `POST /api/study/lessons/${LESSON_ID}/abandon`) {
        return Response.json({ ...getLesson(), status: "abandoned" });
      }
      if (key === `POST /api/study/lessons/${LESSON_ID}/attempts`) {
        const current = getLesson();
        return Response.json({
          attempt: current.current?.attempt ?? attempt(LESSON_ID, "assessing"),
          lesson: current,
        });
      }
      throw new Error("unexpected request " + key);
    }),
  );
  const client = createStudyClient(
    studySong(),
    () => CSRF,
    undefined,
    undefined,
    undefined,
    undefined,
    ACCOUNT,
    { kind: "private" },
  );
  let loads = 0;
  const adapter = createOperatorStudyingClient(client, () => {
    loads += 1;
  });
  const host = document.body.appendChild(document.createElement("div"));
  const dispose = render(
    () => <StudyingRouteView postId={POST_ID} client={adapter} recorder={recorder} />,
    host,
  );
  disposers.push(() => {
    adapter.dispose();
    dispose();
  });
  return { host, calls, loads: () => loads };
}

test.each([
  ["/", "Your answer is being checked", "Check again", false],
  ["/?lang=ar", "جارٍ التحقق من إجابتك", "التحقق مرة أخرى", true],
] as const)(
  "second device shows being-checked with Check again (%s) while assessing, refreshes without abandon, and advances once graded",
  async (url, expectedTitle, expectedButton, arabic) => {
    history.replaceState(null, "", url);
    const first = line("5", "Hold me close by the pier");
    const second = line("8", "Lights along the water");
    let current = lessonFixture(LESSON_ID, first, attempt(LESSON_ID, "assessing", first));

    const { host, calls, loads } = mountStudy(() => current);

    await vi.waitFor(() => {
      expect(loads()).toBe(1);
      expect(host.textContent).toContain(expectedTitle);
      expect(button(host, expectedButton)).toBeDefined();
    });
    if (arabic) {
      expect(host.querySelector('[lang="ar"][dir="rtl"]')?.textContent).toContain(
        expectedTitle,
      );
    }
    expect(button(host, expectedButton)).toBeDefined();
    expect(button(host, "New lesson")).toBeUndefined();
    expect(button(host, "درس جديد")).toBeUndefined();
    expect(host.textContent).not.toContain("This lesson ended");
    expect(calls.some((call) => call.includes("/abandon"))).toBe(false);

    // Still assessing when checked again: refreshes without abandoning.
    button(host, expectedButton)!.click();
    await vi.waitFor(() => {
      expect(loads()).toBe(2);
      expect(calls.filter((call) => call === `GET /api/study/lessons/${LESSON_ID}`).length).toBe(1);
      expect(host.textContent).toContain(expectedTitle);
      expect(button(host, expectedButton)).toBeDefined();
    });
    expect(button(host, "New lesson")).toBeUndefined();
    expect(calls.some((call) => call.includes("/abandon"))).toBe(false);

    // Grading finishes on Device 1 and advances the lesson to the next line.
    current = lessonFixture(LESSON_ID, second, null, 1);
    button(host, expectedButton)!.click();
    await vi.waitFor(() => {
      expect(host.textContent).toContain("Lights along the water");
    });
    expect(button(host, "Record")).toBeDefined();
    expect(calls.some((call) => call.includes("/abandon"))).toBe(false);
  },
);

test("New lesson appears only after grading ends as uncertain, never while ready or assessing", async () => {
  const first = line("5", "Hold me close by the pier");
  const fresh = line("9", "Fresh start line");
  let current = lessonFixture(LESSON_ID, first, attempt(LESSON_ID, "ready", first));

  const { host, calls } = mountStudy(
    () => current,
    () => lessonFixture(SECOND_LESSON_ID, fresh, null, 0),
  );

  // While attempt is ready on Device 1: being checked, no New lesson.
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Your answer is being checked");
  });
  expect(button(host, "Check again")).toBeDefined();
  expect(button(host, "New lesson")).toBeUndefined();

  // Grading ends with uncertain outcome: nothing is being judged any more -> New lesson appears.
  current = lessonFixture(LESSON_ID, first, attempt(LESSON_ID, "uncertain", first));
  button(host, "Check again")!.click();
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Couldn’t load your result");
    expect(button(host, "New lesson")).toBeDefined();
  });
  expect(buttons(host)).not.toContain("Check again");

  button(host, "New lesson")!.click();
  await vi.waitFor(() => {
    expect(host.textContent).toContain("Fresh start line");
  });
  expect(calls.includes(`POST /api/study/lessons/${LESSON_ID}/abandon`)).toBe(true);
});

test("second device racing a submit against an assessing attempt lands on being-checked without New lesson", async () => {
  const first = line("5", "Hold me close by the pier");
  let current = lessonFixture(LESSON_ID, first, null);
  const recorder: StudyingRecorder = {
    start: async () => {},
    stop: async () => ({
      audio: new Blob(["audio"], { type: "audio/webm" }),
      contentType: "audio/webm",
      durationMs: 1_500,
    }),
  };

  const { host, calls } = mountStudy(() => current, undefined, recorder);

  await vi.waitFor(() => {
    expect(button(host, "Record")).toBeDefined();
  });
  // Device 1 starts judging before Device 2 finishes recording.
  button(host, "Record")!.click();
  await vi.waitFor(() => {
    expect(button(host, "Stop")).toBeDefined();
  });
  current = lessonFixture(LESSON_ID, first, attempt(LESSON_ID, "assessing", first));
  button(host, "Stop")!.click();

  await vi.waitFor(() => {
    expect(host.textContent).toContain("Your answer is being checked");
    expect(button(host, "Check again")).toBeDefined();
  });
  expect(button(host, "New lesson")).toBeUndefined();
  expect(calls.some((call) => call.includes("/abandon"))).toBe(false);
});
