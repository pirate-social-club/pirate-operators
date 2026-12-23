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

test("the song is read and decoded once, however often its start changes", async () => {
  let decodes = 0;
  vi.stubGlobal("OfflineAudioContext", class {
    async decodeAudioData() {
      decodes += 1;
      return { duration: 214, numberOfChannels: 1, getChannelData: () => new Float32Array(2_140).fill(0.5) };
    }
  });
  const bytes = vi.fn(async () => new ArrayBuffer(8));
  const original = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer");
  Object.defineProperty(Blob.prototype, "arrayBuffer", { configurable: true, value: bytes });
  disposers.push(() => {
    if (original) Object.defineProperty(Blob.prototype, "arrayBuffer", original);
    else delete (Blob.prototype as { arrayBuffer?: unknown }).arrayBuffer;
  });
  const story = stories.ChooseStart as unknown as {
    beforeEach: () => () => void;
    render: () => ReturnType<typeof document.createElement>;
    play: (context: { canvasElement: HTMLElement }) => Promise<void>;
  };
  const restore = story.beforeEach();
  disposers.push(restore);
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => story.render(), host));
  await story.play({ canvasElement: host });

  const track = host.querySelector<HTMLElement>("[data-song-track]")!;
  const next = () => [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === "Next")!;
  for (let move = 1; move <= 4; move += 1) {
    track.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    // The new part is checked, and its answer brings the song's timing again.
    await vi.waitFor(() => expect(next().disabled).toBe(true));
    await vi.waitFor(() => expect(next().disabled).toBe(false), { timeout: 3_000 });
    expect(track.getAttribute("aria-valuenow")).toBe(String(31 + move));
    expect(track.dataset.songTrack).toBe("drawn");
  }
  expect(decodes).toBe(1);
  expect(bytes).toHaveBeenCalledTimes(1);
}, 20_000);
