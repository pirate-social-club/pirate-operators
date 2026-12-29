// Audit finding 12, the take itself. The real recorder panel, driven through
// the Dance story fixture, with a take that fails the way production fails:
// the capture layer's own VideoCaptureError, or the browser's
// QuotaExceededError from the IndexedDB write of the original. Ways the panel
// misleads a dancer, written down before the fix:
// 1. every failed take reads "Your recording was interrupted. Resume to
//    continue with the saved recording, if one exists.", although nothing was
//    saved and the cause is known;
// 2. a full disk is not named, so recording again fails the same way;
// 3. the capture layer's file-picker wording ("Choose an MP4 or MOV") reaches
//    a dancer who recorded with the camera;
// 4. the browser's own exception text reaches the screen;
// 5. a dancer who has no place left is told only of dances or only of videos,
//    although both fill the same places and each clears in its own way.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceStory, type TakeFailureMode } from "./dance-story-fixtures.tsx";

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
  // The story's camera paints a canvas and captures it; jsdom has neither a
  // 2D context nor captureStream, so the camera would fail before Record.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillStyle: "",
    fillRect() {},
  } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
    configurable: true,
    value: () => ({ getTracks: () => [] }) as unknown as MediaStream,
  });
  // A finished story take is the fixture MP4, fetched from a module URL that
  // jsdom cannot load; the bytes are never decoded here.
  vi.stubGlobal(
    "fetch",
    async () => new Response(new Blob(["take"], { type: "video/mp4" })),
  );
});
afterEach(() => {
  delete (HTMLCanvasElement.prototype as { captureStream?: unknown })
    .captureStream;
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

async function pressed(host: HTMLElement, label: string) {
  const found = await vi.waitFor(
    () => {
      const buttons = [...host.querySelectorAll("button")];
      const value = buttons.find(
        (node) =>
          node.getAttribute("aria-label") === label ||
          node.textContent?.trim() === label,
      );
      const shown = buttons.map(
        (node) => node.getAttribute("aria-label") ?? node.textContent?.trim(),
      );
      expect(value, `${label} among ${JSON.stringify(shown)}`).toBeDefined();
      return value!;
    },
    { timeout: 5000 },
  );
  found.click();
}

test.each([
  ["take_stopped", "Recording stopped", "Record again.", "Record again"],
  ["take_turned", "Phone turned", "Hold it upright and record again.", "Record again"],
  ["take_left", "Recording stopped", "You left the page. Record again.", "Record again"],
  ["take_unusable", "Couldn’t use the recording", "Record again.", "Record again"],
  ["take_refused", "Couldn’t save your dance", "Too many unfinished videos or dances. Withdraw a video in Settings, Your videos. Unfinished dances clear after 2 days.", "Try again"],
  ["take_daily_limit", "Couldn’t save your dance", "You’ve sent the most dances for one day. Try tomorrow.", "Try again"],
  ["storage_full", "Phone is out of space", "Free some space, then save again.", "Save again"],
] as [TakeFailureMode, string, string, string][])(
  "a take that fails in %s mode says what happened and what to do",
  async (mode, title, line, action) => {
    const host = document.createElement("div");
    document.body.append(host);
    disposers.push(render(() => <DanceStory mode={mode} />, host));
    await pressed(host, "Open Dance 1 · 8.013 s");
    await pressed(host, "Do this dance");
    await pressed(host, "Record");
    await vi.waitFor(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(title + line), {
      timeout: 5000,
    });
    expect([...host.querySelectorAll("button")].some((node) => node.textContent?.trim() === action)).toBe(true);
    expect(host.textContent).not.toContain("Before you record");
    expect(host.textContent).not.toContain("Accept and continue");
    expect(host.textContent).not.toContain("Your recording was interrupted");
    expect(host.textContent).not.toContain("browser text");
    expect(host.textContent).not.toContain("format isn’t supported");
    expect(host.textContent).not.toContain("Camera is off");
    // Like the real recorder, the story keeps a take that could not be saved,
    // and resuming saves it rather than recording again.
    if (mode === "storage_full") {
      await pressed(host, "Save again");
      await vi.waitFor(
        () =>
          expect(
            [...host.querySelectorAll("button")].some(
              (node) => node.textContent?.trim() === "Submit for review",
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
    }
  },
  20000,
);

test.each([
  ["en", "Couldn’t use the recording", "Record again.", "Record again"],
  ["ar", "تعذّر استخدام التسجيل", "سجّل مرة أخرى.", "سجّل مرة أخرى"],
])(
  "a take whose microphone started too late offers a new one, not a saved one (%s)",
  async (lang, title, line, action) => {
    const address = location.href;
    history.replaceState(null, "", "?lang=" + lang);
    try {
      const host = document.createElement("div");
      document.body.append(host);
      disposers.push(render(() => <DanceStory mode="take_late" />, host));
      await pressed(host, "Open Dance 1 · 8.013 s");
      await pressed(host, "Do this dance");
      await pressed(host, "Record");
      await vi.waitFor(
        () => expect(host.querySelector('[role="alert"]')?.textContent).toBe(title + line),
        { timeout: 5000 },
      );
      const words = [...host.querySelectorAll("button")].map((node) => node.textContent?.trim());
      expect(words).toContain(action);
      expect(words).not.toContain("Resume recording");
      expect(host.textContent).not.toContain("saved recording");
    } finally {
      history.replaceState(null, "", address);
    }
  },
  20000,
);
