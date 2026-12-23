// The Video post stories drive the composer the app mounts. No browser runs in
// these checks, so this stands in the media APIs jsdom lacks and plays each one:
// a story that no longer reaches its screen fails here.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import meta, * as stories from "../src/media/video-post.stories.tsx";

const disposers: (() => void)[] = [];
const HEADINGS: Record<string, string> = {
  ChooseSong: "Song",
  ChooseStart: "Start",
  Camera: "New video",
  Recording: "New video",
  Review: "Review",
  ChooseFileComputer: "Video",
  Uploading: "Video",
  UploadStopped: "Video",
  UploadedPostingPaused: "Video",
};

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener() {},
    removeEventListener() {},
  }));
  URL.createObjectURL = () => "blob:story";
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect() {},
  } as unknown as CanvasRenderingContext2D);
  const track = { kind: "video", readyState: "ended", stop() {}, getSettings: () => ({}), addEventListener() {}, removeEventListener() {} };
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
    configurable: true,
    value: () => ({ getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] }),
  });
  // jsdom never loads audio, so give the song its length.
  const loaded = new WeakSet<HTMLAudioElement>();
  const timer = setInterval(() => {
    for (const audio of document.querySelectorAll("audio")) {
      if (loaded.has(audio)) continue;
      loaded.add(audio);
      Object.defineProperty(audio, "duration", { configurable: true, value: 214 });
      audio.dispatchEvent(new Event("loadedmetadata"));
    }
    flush();
  }, 20);
  disposers.push(() => clearInterval(timer));
});

afterEach(() => {
  for (const dispose of disposers.splice(0).reverse()) dispose();
  delete (HTMLCanvasElement.prototype as { captureStream?: unknown }).captureStream;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

test.each(Object.entries(stories).filter(([name]) => name !== "default"))("%s reaches its screen", async (name, value) => {
  const story = value as {
    beforeEach?: () => () => void;
    render: () => ReturnType<typeof document.createElement>;
    play: (context: { canvasElement: HTMLElement }) => Promise<void>;
  };
  expect(meta.title).toBe("Community/Flows/Video post");
  const restore = story.beforeEach?.();
  if (restore) disposers.push(restore);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => story.render(), host));
  await story.play({ canvasElement: host });
  // Every screen names itself once for a screen reader.
  const headings = [...host.querySelectorAll("h1")].filter((each) => !each.closest('[aria-hidden="true"]'));
  expect(headings.map((each) => each.textContent?.trim())).toEqual([HEADINGS[name]]);
}, 20_000);
