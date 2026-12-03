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
// 4. the browser's own exception text reaches the screen.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cameraFailure } from "../src/dance/source/platform/capture-failure.ts";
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
  [
    "permission",
    "Camera or microphone access is off. Allow access in your browser, then retry.",
  ],
  ["no_camera", "No camera or microphone found."],
  ["camera_busy", "Couldn’t start the camera. Close other apps using it, then retry."],
] as [DanceStoryMode, string][])(
  "a camera that fails in %s mode says so in words a dancer can act on",
  async (mode, shown) => {
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(render(() => <DanceStory mode={mode} />, host));
    await pressed(host, "Open Dance 1 · 8.013 s");
    await pressed(host, "Do this dance");
    await pressed(host, "Accept and continue");
    await vi.waitFor(() => expect(host.textContent).toContain(shown), {
      timeout: 5000,
    });
    expect(host.textContent).not.toContain("browser text");
    if (mode !== "permission")
      expect(host.textContent).not.toContain("access is off");
  },
);
