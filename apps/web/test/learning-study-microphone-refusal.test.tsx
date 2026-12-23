// Actual Study route view over the actual browser recorder; only the
// browser's getUserMedia and MediaRecorder are stand-ins. No device is used.
//
// When the browser refuses the microphone, or has none, the card must print
// the app's own wording ("Microphone is off. Allow it, then try again.", "No microphone
// found", "Couldn’t use the microphone. Try again.") instead of raw browser exception
// text.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createStudyingBrowserRecorder } from "../src/study/studying-browser-recorder.ts";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import type {
  StudyingClient,
  StudyingLessonPayload,
} from "../src/study/studying-route-model.ts";

const disposers: (() => void)[] = [];
let refusal: DOMException;
beforeEach(() => {
  vi.stubGlobal("MediaRecorder", class {});
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        throw refusal;
      },
    },
  });
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
  document.body.replaceChildren();
});

const payload: StudyingLessonPayload = {
  post_id: "song",
  session_id: "session",
  served_count: 4,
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
async function recordWith(error: DOMException) {
  refusal = error;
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
  const record = () =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent?.trim() === "Record",
    );
  await vi.waitFor(() => expect(record()).toBeDefined());
  record()!.click();
  return { host, record, submitAttempt };
}

test.each([
  ["NotAllowedError", "Permission denied", "Microphone is off. Allow it, then try again."],
  ["SecurityError", "The operation is insecure.", "Microphone is off. Allow it, then try again."],
  ["NotFoundError", "Requested device not found", "No microphone found"],
  ["OverconstrainedError", "Constraints cannot be satisfied", "No microphone found"],
  ["NotReadableError", "Could not start audio source", "Couldn’t use the microphone. Try again."],
])(
  "a %s from the browser is shown in the app's own words",
  async (name, browserText, shown) => {
    const { host, record, submitAttempt } = await recordWith(
      new DOMException(browserText, name),
    );
    await vi.waitFor(() => expect(host.textContent).toContain(shown));
    expect(host.textContent).not.toContain(browserText);
    expect(record()?.disabled).toBe(false);
    expect(submitAttempt).not.toHaveBeenCalled();
  },
);
