// The screen of "Discard this dance", over the real panel, machine, recorder and
// controllers. Ways it can fail a dancer: one press loses a dance; Cancel
// discards it; a failure is silent, or claims that it is gone; a dance that was
// already sent is called discarded; and afterwards the camera does not open.
import { render } from "@solidjs/web";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { DanceRecorderPanel } from "../src/dance/source/dance-recorder-panel.tsx";
import { createDanceRecorder } from "../src/dance/source/dance-recorder.ts";
import { reviewFixture, scope, simulatedRecordingStorage } from "./dance-source-fixtures.ts";
import { simulatedTerminalJourney } from "./dance-terminal-recovery-fixtures.ts";

const disposers: (() => void)[] = [];
beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false, media, addEventListener() {}, removeEventListener() {},
  }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockReturnValue();
  vi.spyOn(HTMLMediaElement.prototype, "load").mockReturnValue();
});
afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

async function blockedSong(from: "other" | "same" = "other", error?: string) {
  const x = simulatedTerminalJourney();
  await x.prepareTake();
  x.cB.expiresAtMs = x.cA.expiresAtMs + 60_000;
  const at = from === "other" ? x.scopeB : scope;
  const ports = x.select(at);
  let answers = true, withdrawn = false;
  const recorder: typeof createDanceRecorder = (options) =>
    createDanceRecorder({
      ...options,
      storage: simulatedRecordingStorage().storage,
      claimCapture: async () => ({ assertCurrent: () => {}, release: async () => {} }),
      // SAFETY: a trackless stand-in; nothing reads frames here.
      openCamera: async () => ({ getTracks: () => [] }) as unknown as MediaStream,
      prepareGuide: async ({ context }) => ({
        sessionId: context.session.session_id,
        termsHash: context.session.terms_hash,
        activate: async () => {},
        start: () => {},
        dispose: () => {},
      }),
    });
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => (
    <DanceRecorderPanel
      source={{
        ...ports,
        media: {
          ...ports.media,
          // The video never finished arriving.
          status: async () => ({
            id: "media",
            purpose: "private-review",
            state: "failed",
            canRetry: false,
            ...(error ? { error } : {}),
            expiresAt: x.cA.expiresAtMs,
          }),
          withdraw: async (...input) => {
            if (!answers) throw new TypeError("Failed to fetch");
            withdrawn = true;
            return ports.media.withdraw(...input);
          },
        },
      }}
      songLabel="Next song"
      recorder={recorder}
      onBack={() => {}}
      onAccessLost={() => {}}
    />
  ), host));
  const button = (name: string) =>
    [...document.body.querySelectorAll("button")].find((b) =>
      b.textContent?.trim() === name || b.getAttribute("aria-label") === name);
  const press = async (name: string) => {
    await vi.waitFor(() => expect(button(name), name).toBeDefined());
    button(name)!.click();
  };
  const says = (text: string) => vi.waitFor(() => expect(document.body.textContent).toContain(text));
  return { x, button, press, says, withdrawn: () => withdrawn, answer: (value: boolean) => { answers = value; } };
}

test("a dance of another song is discarded only after a yes, and then the camera opens", async () => {
  const page = await blockedSong();
  await page.says("Another dance isn’t finished");
  await page.press("Discard this dance");
  await page.says("Discard this dance?");
  await page.press("Cancel");
  await vi.waitFor(() => expect(page.button("Discard")).toBeUndefined());
  expect(page.withdrawn()).toBe(false);

  page.answer(false);
  await page.press("Discard this dance");
  await page.press("Discard");
  await page.says("Couldn’t discard this dance");
  await page.says("Reconnect, then try again.");
  expect(page.button("Discard this dance")).toBeUndefined();
  page.answer(true);
  await page.press("Try again");
  await vi.waitFor(() => expect(page.button("Record")).toBeDefined());
  expect(page.withdrawn()).toBe(true);
});

test("a dance that the server already has is called sent, and the camera opens after that", async () => {
  const page = await blockedSong();
  await page.says("Another dance isn’t finished");
  // It arrived meanwhile.
  page.x.reviews.set(page.x.cA.captureId, reviewFixture(page.x.cA));
  await page.press("Discard this dance");
  await page.press("Discard");
  await page.says("That dance was already sent");
  expect(document.body.textContent).not.toMatch(/discarded|is gone/i);
  expect(page.withdrawn()).toBe(false);
  await page.press("Continue");
  await vi.waitFor(() => expect(page.button("Record")).toBeDefined());
});

test("this song's own dance can be discarded when its video failed", async () => {
  const page = await blockedSong("same");
  await page.press("Resume upload");
  await vi.waitFor(() => expect(page.button("Resume upload")).toBeUndefined());
  await page.press("Discard this dance");
  await page.press("Discard");
  await vi.waitFor(() => expect(page.button("Record")).toBeDefined());
  expect(page.withdrawn()).toBe(true);
});

test.each([
  ["/", "Too short. Record again.", "Record again", null],
  ["/?lang=ar", "قصير جدًا. سجّل مرة أخرى.", "سجّل مرة أخرى", "rtl"],
] as const)(
  "a dance recording that is too short says so and offers Record again (%s)",
  async (query, title, action, dir) => {
    history.replaceState(null, "", query);
    const page = await blockedSong("same", "media_video_too_short");
    await page.press("Resume upload");
    await page.says(title);
    expect(document.body.textContent).not.toContain("This isn’t here.");
    expect(page.button("Discard this dance")).toBeUndefined();
    const retry = page.button(action);
    expect(retry).toBeDefined();
    if (dir === "rtl") {
      const alert = document.body.querySelector<HTMLElement>('[role="alert"]');
      expect([alert?.lang, alert?.dir]).toEqual(["ar", "rtl"]);
      expect([retry?.lang, retry?.dir]).toEqual(["ar", "rtl"]);
    }
    await page.press(action);
    await vi.waitFor(() => expect(page.button("Record")).toBeDefined());
    expect(page.withdrawn()).toBe(true);
  },
);
