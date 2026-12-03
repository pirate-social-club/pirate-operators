// Audit finding 12, leaving the page during a take, from a review of #124.
// The actual recorder panel, journey machine and recorder over the named
// simulated source ports, as in dance-out-of-space.test.tsx. The camera, guide,
// capture and capture lease are stand-ins. The stand-in capture does what
// platform/capture.ts does once a take is running: it adds its own
// visibilitychange listener, after the panel's, and fails the take with
// VideoCaptureError "interrupted" when the page is hidden.
//
// Ways the panel can mislead the dancer, written down before the fix:
// 1. the panel's listener moves the journey to the background first, so the
//    take's own reason is dropped, and the dancer returns to "Your recording
//    was interrupted. Resume to continue with the saved recording, if one
//    exists.", which suggests a recording that does not exist;
// 2. a fix that names leaving for every return from the background tells a
//    dancer whose finished take was still being saved to record again, which
//    would throw that take away.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceRecorderPanel } from "../src/dance/source/dance-recorder-panel.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import { VideoCaptureError } from "../src/dance/source/platform/capture-failure.ts";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  simulatedRecordingStorage,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const LEFT_THE_PAGE =
  "The recording stopped when you left the page. Record again.";
const GENERIC =
  "Your recording was interrupted. Resume to continue with the saved recording, if one exists.";

const disposers: (() => void)[] = [];
let visibility: DocumentVisibilityState = "visible";
beforeEach(() => {
  // A phone-sized window: recording is only offered below 768 px.
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  // jsdom has no media playback; the panel only needs the calls to exist.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  delete (document as { visibilityState?: unknown }).visibilityState;
  visibility = "visible";
});

/** Leave the page with Home and come back. */
async function leaveAndReturn() {
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise((resolve) => setTimeout(resolve, 50));
  visibility = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
}

type StandInCapture = NonNullable<
  Parameters<typeof createDanceRecorder>[0]["capture"]
>;

function mount(
  capture: StandInCapture,
  recordings = simulatedRecordingStorage(),
) {
  const fixture = simulatedSource();
  Object.assign(fixture.c, captureFixture(Date.now()));
  fixture.setReview(reviewFixture(fixture.c));
  const reserve = fixture.ports.media.reserve;
  fixture.ports.media.reserve = async (value, intent, signal) => {
    fixture.setStatus(mediaFixture(fixture.c, intent.recordingSha256));
    return reserve(value, intent, signal);
  };
  const recorder: typeof createDanceRecorder = (options) =>
    createDanceRecorder({
      ...options,
      storage: recordings.storage,
      claimCapture: async () => ({
        assertCurrent: () => {},
        release: async () => {},
      }),
      // SAFETY: a trackless stand-in; nothing reads frames in this test.
      openCamera: async () => ({ getTracks: () => [] }) as unknown as MediaStream,
      prepareGuide: async ({ context }) => ({
        sessionId: context.session.session_id,
        termsHash: context.session.terms_hash,
        activate: async () => {},
        start: () => {},
        dispose: () => {},
      }),
      capture,
    });
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(
    render(
      () => (
        <DanceRecorderPanel
          source={{ ...fixture.ports, nowMs: Date.now }}
          songLabel="Fixture song"
          recorder={recorder}
          onBack={() => {}}
          onAccessLost={() => {}}
        />
      ),
      host,
    ),
  );
  const press = async (name: string) => {
    const found = await vi.waitFor(() => {
      const value = [...host.querySelectorAll("button")].find(
        (candidate) =>
          candidate.textContent?.trim() === name ||
          candidate.getAttribute("aria-label") === name,
      );
      expect(value, name).toBeDefined();
      return value!;
    });
    found.click();
  };
  return { host, press, recordings };
}

test("leaving the page during a take says so on return", async () => {
  let takes = 0;
  const { host, press, recordings } = mount(() => {
    takes++;
    let fail!: (error: unknown) => void;
    const result = new Promise<never>((_, reject) => (fail = reject));
    // As platform/capture.ts does for a running take.
    const pageHidden = () => {
      if (document.visibilityState !== "hidden") return;
      document.removeEventListener("visibilitychange", pageHidden);
      fail(
        new VideoCaptureError(
          "interrupted",
          "The recording stopped because you left the page. Record again.",
        ),
      );
    };
    document.addEventListener("visibilitychange", pageHidden);
    disposers.push(() =>
      document.removeEventListener("visibilitychange", pageHidden),
    );
    return { result, cancel() {} };
  });

  await press("Accept and continue");
  await press("Record");
  // The recorder reports the recording stage before it starts the capture.
  await vi.waitFor(() => expect(takes).toBe(1));
  await leaveAndReturn();

  await vi.waitFor(() => expect(host.textContent).toContain(LEFT_THE_PAGE));
  expect(host.textContent).not.toContain(GENERIC);
  expect(recordings.records.size).toBe(0);
}, 20000);

test("leaving while a finished take is being saved does not say record again", async () => {
  // The take finishes; saving it waits until the dancer has left and returned.
  let resume!: () => void;
  const saving = new Promise<void>((resolve) => (resume = resolve));
  const recordings = simulatedRecordingStorage();
  const add = recordings.storage.add;
  let saves = 0;
  recordings.storage.add = async (record, guard) => {
    saves++;
    await saving;
    return add(record, guard);
  };
  disposers.push(() => resume());
  const { host, press } = mount(({ ready }) => {
    const capture = ready.session.capture;
    return {
      result: Promise.resolve({
        sessionId: capture.captureId,
        termsHash: capture.termsHash,
        durationMs: capture.durationSamples / 48,
        file: new File(["finished take"], "dance.mp4", { type: "video/mp4" }),
      }),
      cancel() {},
    };
  }, recordings);
  await press("Accept and continue");
  await press("Record");
  await vi.waitFor(() => expect(saves).toBe(1));
  await vi.waitFor(() =>
    expect(host.textContent).toContain("Saving your recording…"),
  );
  await leaveAndReturn();

  await vi.waitFor(() => expect(host.textContent).toContain(GENERIC));
  expect(host.textContent).not.toContain("Record again");
}, 20000);
