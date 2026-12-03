// Audit finding 12, the full disk, from a review of #124. The actual recorder
// panel, journey machine, recorder, preparation, recording and upload
// controllers over the named simulated source ports. The camera, guide, capture
// and capture lease are stand-ins: no getUserMedia, no encoder, no device.
//
// When saving a finished take runs out of space, the recorder keeps the take in
// memory, and "Resume recording" saves that same take again. Ways the panel can
// mislead the dancer, written down before the fix:
// 1. it tells them to record again, which would throw away a finished take;
// 2. resuming records a new take instead of saving the kept one.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceRecorderPanel } from "../src/dance/source/dance-recorder-panel.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import {
  captureFixture,
  mediaFixture,
  reviewFixture,
  simulatedRecordingStorage,
  simulatedSource,
} from "./dance-source-fixtures.ts";

const disposers: (() => void)[] = [];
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
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test("a take that runs out of space is kept, and resuming saves that take", async () => {
  const fixture = simulatedSource();
  Object.assign(fixture.c, captureFixture(Date.now()));
  fixture.setReview(reviewFixture(fixture.c));
  // The service reports the digest of the file it was actually given.
  const reserve = fixture.ports.media.reserve;
  fixture.ports.media.reserve = async (capture, intent, signal) => {
    fixture.setStatus(mediaFixture(fixture.c, intent.recordingSha256));
    return reserve(capture, intent, signal);
  };
  // The first write of the original fails the way a full browser store fails.
  const recordings = simulatedRecordingStorage();
  const add = recordings.storage.add;
  let full = true;
  recordings.storage.add = async (record, guard) => {
    if (full) {
      full = false;
      throw new DOMException("browser text", "QuotaExceededError");
    }
    return add(record, guard);
  };
  let takes = 0;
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
      capture: ({ ready }) => {
        takes++;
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
      },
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

  await press("Accept and continue");
  await press("Record");
  await vi.waitFor(() =>
    expect(host.textContent).toContain(
      "Your phone is out of space. Free up some space, then resume saving.",
    ),
  );
  expect(host.textContent).not.toContain("record again");
  expect(host.textContent).not.toContain("browser text");
  expect(recordings.records.size).toBe(0);

  await press("Resume recording");
  await vi.waitFor(() =>
    expect(
      [...host.querySelectorAll("button")].some(
        (candidate) => candidate.textContent?.trim() === "Submit for review",
      ),
    ).toBe(true),
  );
  expect(takes).toBe(1);
  expect(recordings.records.size).toBe(1);
}, 20000);
