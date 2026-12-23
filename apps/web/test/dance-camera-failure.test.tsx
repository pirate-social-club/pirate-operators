// Audit finding 12. The real recorder panel, driven through the Dance story
// fixture, with the camera opened by a stand-in that fails the way a browser
// does. Ways the panel misleads a dancer, written down before the fix:
// 1. a phone with no usable camera or microphone (NotFoundError,
//    OverconstrainedError) is told access is off and sent to browser settings
//    that cannot help;
// 2. a camera held by another app, or one that fails to start
//    (NotReadableError, AbortError, anything else), is told the same;
// 3. a real refusal (NotAllowedError, SecurityError) loses the instruction to
//    allow access;
// 4. the browser's own exception text reaches the screen;
// 5. the production capture path stops using the mapping (opening the camera
//    reports every getUserMedia failure as camera_denied again), which the
//    mapping table and the story fixture, both calling cameraFailure
//    themselves, would not notice.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  cameraFailure,
  VideoCaptureError,
} from "../src/dance/source/platform/capture-failure.ts";
import { openCameraPreview } from "../src/dance/source/platform/capture.ts";
import { DanceStory, type DanceStoryMode } from "./dance-story-fixtures.tsx";

const disposers: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        onchange: null,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  );
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test.each([
  ["NotAllowedError", "camera_denied"],
  ["SecurityError", "camera_denied"],
  ["NotFoundError", "camera_missing"],
  ["OverconstrainedError", "camera_missing"],
  ["NotReadableError", "camera_unavailable"],
  ["AbortError", "camera_unavailable"],
  ["TypeError", "camera_unavailable"],
])("a %s from the browser is a %s failure", (name, reason) => {
  const failure = cameraFailure(new DOMException("browser text", name));
  expect(failure.reason).toBe(reason);
  expect(failure.message).not.toContain("browser text");
  expect(cameraFailure("not even an error").reason).toBe("camera_unavailable");
});

// Failure 5, through the real capture module: opening the camera preview runs
// the recording capability check and then getUserMedia. Only the browser is
// stood in for: a secure context, WebCodecs encoders that accept the recording
// settings (jsdom has none), and a camera held by another app.
test("a camera held by another app fails opening the preview as camera_unavailable", async () => {
  class Encoder {
    static async isConfigSupported(config: unknown) {
      return { supported: true, config };
    }
  }
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("VideoEncoder", Encoder);
  vi.stubGlobal("AudioEncoder", Encoder);
  const getUserMedia = vi.fn(() =>
    Promise.reject(new DOMException("browser text", "NotReadableError")),
  );
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  disposers.push(() => {
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  });

  const failure = await openCameraPreview().then(
    () => null,
    (error: unknown) => error,
  );
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(failure).toBeInstanceOf(VideoCaptureError);
  expect((failure as VideoCaptureError).reason).toBe("camera_unavailable");
  expect((failure as VideoCaptureError).message).not.toContain("browser text");
});

async function pressed(host: HTMLElement, label: string) {
  const found = await vi.waitFor(
    () => {
      const value = [...host.querySelectorAll("button")].find(
        (node) =>
          node.getAttribute("aria-label") === label ||
          node.textContent?.trim() === label,
      );
      expect(value, label).toBeDefined();
      return value!;
    },
    { timeout: 5000 },
  );
  found.click();
}

test.each([
  ["permission", "Camera is off", "Allow camera and microphone in your browser."],
  ["no_camera", "No camera found", "You need a camera and microphone to dance."],
  ["camera_busy", "Couldn’t start the camera", "Close other apps using it."],
] as [DanceStoryMode, string, string][])(
  "a camera that fails in %s mode says so in words a dancer can act on",
  async (mode, title, line) => {
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(render(() => <DanceStory mode={mode} />, host));
    await pressed(host, "Open Dance 1 · 8.013 s");
    await pressed(host, "Do this dance");
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(title + line), {
      timeout: 5000,
    });
    expect(host.querySelector('[aria-label="Captured Dance terms"]')).toBeNull();
    expect(host.textContent).not.toContain("Before you record");
    expect(host.textContent).not.toContain("Accept and continue");
    expect(host.textContent).not.toContain("browser text");
    if (mode !== "permission")
      expect(host.textContent).not.toContain("Camera is off");
    // No camera to try again with: the one button leaves the recorder.
    if (mode === "no_camera") {
      await pressed(host, "Back to dance");
      await vi.waitFor(() => expect(host.querySelector("[data-dance-recorder]")).toBeNull());
      expect(host.querySelector('[data-dance-selection="ready"]')).not.toBeNull();
    }
  },
);
