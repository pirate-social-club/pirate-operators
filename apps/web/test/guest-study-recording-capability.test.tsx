// Actual StudyScreen/presentation with browser capability seams only. No
// microphone, network, provider or external media is used.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { StudyScreen } from "../src/study/screen.tsx";
import { studyingBrowserRecordingSupported } from "../src/study/studying-browser-recorder.ts";
import type { StudyClient } from "../src/study/client.ts";
import type { StudyLesson } from "../../../packages/study/lesson.ts";
import type { StudyingRecorder } from "../src/study/studying-route-model.ts";

const GUIDANCE = "Use Android Chrome for now to record";
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});
function lesson(): StudyLesson {
  const song = {
    chainId: 6343,
    postsContract: `0x${"1".repeat(40)}`,
    communityId: `0x${"2".repeat(64)}`,
    postId: `0x${"3".repeat(64)}`,
    lyricRevision: 1,
  };
  return {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId: "guest-capability-lesson",
    song,
    startedAt: 1,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: null,
    status: "active",
    completionReason: null,
    current: {
      line: {
        ...song,
        lineId: `0x${"4".repeat(64)}`,
        lineVersion: 1,
        text: "I'm feeling lonely for those jazz blues only",
        language: "en",
        manifestDigest: "fixture-digest",
      },
      presentationNumber: 1,
      takeNumber: 1,
      attempt: null,
    },
    lastAttempt: null,
    progress: {
      total: 2,
      resolved: 0,
      mastered: 0,
      presentations: 0,
      presentationCap: 6,
      firstPassGraded: 0,
      firstPassCorrect: 0,
    },
    qualification: "not_evaluated",
  };
}
function client(submit?: StudyClient["submit"]): StudyClient {
  const value = lesson();
  const attempt = {
    schema: "pirate.study.attempt/1" as const,
    kind: "say-it-back" as const,
    attemptId: "guest-capability-attempt",
    line: value.current!.line,
    policy: "script_aware_token_phonetic_v5" as const,
    startedAt: 1,
    completedAt: null,
    state: "ready" as const,
    grade: null,
    failure: null,
    lesson: { lessonId: value.lessonId, presentationNumber: 1, takeNumber: 1 },
    recordingDurationMs: null,
    qualification: "not_evaluated" as const,
  };
  return {
    load: async () => value,
    refresh: async () => value,
    restart: async () => value,
    open: async () => ({ attempt, lesson: value }),
    submit: submit ?? vi.fn(async () => ({ lesson: value, attempt })),
  };
}
function mount(input: {
  client: StudyClient;
  recorder?: StudyingRecorder | null;
  guidance?: string;
}) {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <StudyScreen
        client={input.client}
        postId="guest-capability-post"
        recorder={input.recorder}
        recordingGuidance={input.guidance}
      />
    ),
    host,
  );
  cleanups.push(dispose);
  return host;
}
async function button(host: HTMLElement, label: string) {
  return await vi.waitFor(() => {
    const found = [...host.querySelectorAll("button")].find(
      (node) => node.textContent?.trim() === label,
    );
    expect(found).toBeDefined();
    return found!;
  });
}

test("capability detection requires microphone access and an accepted recorder MIME without user-agent inspection", () => {
  vi.stubGlobal("MediaRecorder", undefined);
  expect(studyingBrowserRecordingSupported()).toBe(false);
  class UnsupportedRecorder {
    static isTypeSupported() {
      return false;
    }
  }
  vi.stubGlobal("MediaRecorder", UnsupportedRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => new MediaStream() },
  });
  expect(studyingBrowserRecordingSupported()).toBe(false);
  class SupportedRecorder {
    static isTypeSupported(type: string) {
      return type === "audio/webm";
    }
  }
  vi.stubGlobal("MediaRecorder", SupportedRecorder);
  expect(studyingBrowserRecordingSupported()).toBe(true);
  expect(document.documentElement.innerHTML).not.toContain("userAgent");
});

test("unsupported guest recorder keeps the spoken lesson visible and shows plain guidance before any microphone request", async () => {
  const getUserMedia = vi.fn(async () => new MediaStream());
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  const host = mount({
    client: client(),
    recorder: null,
    guidance: GUIDANCE,
  });
  await vi.waitFor(() => {
    expect(host.textContent).toContain(
      "I'm feeling lonely for those jazz blues only",
    );
    expect(host.textContent).toContain(GUIDANCE);
  });
  expect(
    Array.from(host.querySelectorAll("button")).some(
      (item) => item.textContent?.trim() === "Record",
    ),
  ).toBe(false);
  expect(host.textContent).toContain(
    "I'm feeling lonely for those jazz blues only",
  );
  expect(host.textContent).not.toContain("Starting microphone");
  expect(getUserMedia).not.toHaveBeenCalled();
});

test("a supported recorder seam continues through the normal Record and Stop interface", async () => {
  const recorder: StudyingRecorder = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => ({
      audio: new Blob(["audio"], { type: "audio/webm" }),
      contentType: "audio/webm" as const,
      durationMs: 1_000,
    })),
    cancel: vi.fn(async () => {}),
  };
  const studyClient = client();
  const host = mount({ client: studyClient, recorder });
  (await button(host, "Record")).click();
  await vi.waitFor(() => expect(recorder.start).toHaveBeenCalledOnce());
  (await button(host, "Stop")).click();
  await vi.waitFor(() => expect(recorder.stop).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(studyClient.submit).toHaveBeenCalledOnce());
  expect(host.textContent).not.toContain(GUIDANCE);
});
