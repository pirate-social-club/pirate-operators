// Study recording interruption (system track end or leaving the page) and
// feedback AudioContext recovery from WebKit's "interrupted" state.
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import { createStudyFeedbackAudio } from "../src/study/feedback-audio.ts";
import { createStudyingBrowserRecorder } from "../src/study/studying-browser-recorder.ts";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import type {
  StudyingClient,
  StudyingLessonPayload,
} from "../src/study/studying-route-model.ts";

class FakeAudioTrack extends EventTarget {
  readonly kind = "audio";
  readyState: MediaStreamTrackState = "live";
  stopped = false;
  stop() {
    this.stopped = true;
    this.readyState = "ended";
  }
  endBySystem() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

class FakeMediaRecorder extends EventTarget {
  static isTypeSupported = (type: string) => type === "audio/webm";
  readonly mimeType = "audio/webm";
  state: RecordingState = "inactive";
  stopCalls = 0;
  start() {
    this.state = "recording";
  }
  stop() {
    this.stopCalls += 1;
    if (this.state === "inactive") return;
    this.state = "inactive";
    this.dispatchEvent(new Event("stop"));
  }
}

const payload: StudyingLessonPayload = {
  post_id: "song",
  session_id: "session",
  served_count: 1,
  resolved_count: 0,
  spoken_submission: null,
  exercises: [
    {
      id: "item",
      type: "say_it_back",
      line_index: 0,
      max_attempts: 3,
      prompt_text: "Say this line",
      presentation_count: 0,
    },
  ],
};

const disposers: (() => void)[] = [];
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "mediaDevices");
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  document.body.replaceChildren();
});

function mountStudyRecording() {
  const tracks: FakeAudioTrack[] = [];
  const recorders: FakeMediaRecorder[] = [];
  class TrackedRecorder extends FakeMediaRecorder {
    constructor() {
      super();
      recorders.push(this);
    }
  }
  vi.stubGlobal("MediaRecorder", TrackedRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: vi.fn(async () => {
        const track = new FakeAudioTrack();
        tracks.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
    },
  });
  const submitAttempt = vi.fn<StudyingClient["submitAttempt"]>(
    () => new Promise(() => {}),
  );
  const recorder = createStudyingBrowserRecorder();
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <StudyingRouteView
          postId="song"
          client={{ loadLesson: async () => payload, submitAttempt }}
          recorder={recorder}
        />
      ),
      host,
    ),
  );
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent?.trim() === label,
    );
  return { host, tracks, recorders, button, submitAttempt };
}

test("Study recording stopped by leaving the page says so and can be retried", async () => {
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  const ui = mountStudyRecording();
  await vi.waitFor(() => expect(ui.button("Record")).toBeDefined());
  ui.button("Record")!.click();
  await vi.waitFor(() => expect(ui.button("Stop")).toBeDefined());
  expect(ui.tracks).toHaveLength(1);

  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));

  await vi.waitFor(() =>
    expect(ui.host.textContent).toContain("left the page"),
  );
  expect(ui.tracks[0]!.stopped).toBe(true);
  expect(ui.button("Record")).toBeDefined();

  // Retrying after returning to view starts a fresh take cleanly.
  visibility = "visible";
  ui.button("Record")!.click();
  await vi.waitFor(() => expect(ui.button("Stop")).toBeDefined());
  expect(ui.tracks).toHaveLength(2);
  expect(ui.tracks[1]!.stopped).toBe(false);
});

test("Study recording ended by the system says so and can be retried", async () => {
  const ui = mountStudyRecording();
  await vi.waitFor(() => expect(ui.button("Record")).toBeDefined());
  ui.button("Record")!.click();
  await vi.waitFor(() => expect(ui.button("Stop")).toBeDefined());
  expect(ui.tracks).toHaveLength(1);

  ui.tracks[0]!.endBySystem();

  await vi.waitFor(() =>
    expect(ui.host.textContent).toContain("microphone was interrupted"),
  );
  expect(ui.button("Record")).toBeDefined();

  // Retrying starts a new take cleanly.
  ui.button("Record")!.click();
  await vi.waitFor(() => expect(ui.button("Stop")).toBeDefined());
  expect(ui.tracks).toHaveLength(2);
});

test("Study feedback audio resumes from WebKit's interrupted AudioContext state", async () => {
  let state: string = "interrupted";
  const started: number[] = [];
  const resume = vi.fn(async () => {
    state = "running";
  });
  class FakeAudioContext {
    get state() {
      return state;
    }
    destination = {};
    resume = resume;
    close = vi.fn(async () => {
      state = "closed";
    });
    decodeAudioData = vi.fn(async () => ({ duration: 0.2 }) as AudioBuffer);
    createBufferSource() {
      return {
        buffer: null as AudioBuffer | null,
        connect() {
          return this;
        },
        start: () => {
          started.push(Date.now());
        },
      };
    }
    createGain() {
      return {
        gain: { value: 1 },
        connect() {
          return this;
        },
      };
    }
  }
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })),
  );

  const feedback = createStudyFeedbackAudio();
  feedback.unlock();
  expect(resume).toHaveBeenCalledTimes(1);

  // Simulate Safari moving AudioContext back to "interrupted" after mic capture.
  state = "interrupted";
  resume.mockClear();
  feedback.play("correct");
  await vi.waitFor(() => expect(started).toHaveLength(1));
  expect(resume).toHaveBeenCalledTimes(1);
  expect(state).toBe("running");
  feedback.dispose();
});
