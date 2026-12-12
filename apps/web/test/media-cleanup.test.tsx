import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { VideoPlayer } from "../src/dance/source/platform/video-player.tsx";
import { StudyingSurface } from "../src/study/presentation/studying-surface.tsx";
import {
  createKeyboardBottomOffset,
  createVideoPosterFrameUrl,
  createVideoPosterUrl,
  createVideoSourceAspectRatio,
} from "../src/media/reference/src/features/posts/post-composer/media-hooks.ts";
import { extractVideoPosterFrameDataUrl } from "../src/media/reference/src/features/posts/post-composer/video-poster.ts";

vi.mock("../src/media/reference/src/features/posts/post-composer/video-poster.ts", () => ({
  extractVideoPosterFrameDataUrl: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test.each([true, false])("Dance releases visibility tracking on remount (observer %s)", (supported) => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const observed = new Set<Element>();
  class Observer {
    observe(target: Element) { observed.add(target); }
    disconnect() { observed.clear(); }
  }
  vi.stubGlobal("IntersectionObserver", supported ? Observer : undefined);
  const change = () => {
    visibility.mockClear();
    document.dispatchEvent(new Event("visibilitychange"));
    return visibility.mock.calls.length;
  };
  for (let cycle = 0; cycle < 2; cycle++) {
    const dispose = render(
      () => <VideoPlayer postId="post" state={{ playback: "pending", thumbnail: "pending" }}
        mint={async () => { throw new Error("Pending video cannot play"); }} />,
      document.createElement("div"),
    );
    try {
      flush();
      expect(observed.size).toBe(supported ? 1 : 0);
      expect(change()).toBe(1);
    } finally {
      dispose();
    }
    expect(observed.size).toBe(0);
    expect(change()).toBe(0);
  }
});

test("leaving Study cancels the streak animation before another lesson mounts", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const host = document.createElement("div");
  const baseline = vi.getTimerCount();
  for (let cycle = 0; cycle < 2; cycle++) {
    const dispose = render(() => (
      <StudyingSurface state={{
        kind: "complete", correctCount: 1, totalCount: 1, scorePercent: 100,
        previousStreak: 2, streak: { currentStreak: 3, qualifiedToday: true },
      }} />
    ), host);
    try {
      flush();
      expect(host.querySelector('[aria-label="3 day streak"]')).toBeTruthy();
      expect(vi.getTimerCount()).toBeGreaterThan(baseline);
    } finally {
      dispose();
    }
    expect(vi.getTimerCount()).toBe(baseline);
  }
});

test("composer releases metadata and viewport listeners and ignores superseded posters", async () => {
  let available = window.innerHeight;
  const height = vi.fn(() => available);
  const viewport = Object.defineProperty(new EventTarget(), "height", { get: height });
  Object.assign(viewport, { offsetTop: 0 });
  vi.stubGlobal("visualViewport", viewport);
  const videos: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (this: HTMLMediaElement) {
    if (this.hasAttribute("src")) videos.push(this);
  });
  const frames: Array<() => void> = [];
  vi.mocked(extractVideoPosterFrameDataUrl).mockImplementation((file, seconds) =>
    new Promise((resolve) => frames.push(() => resolve({
      dataUrl: file.name + seconds, frameMs: 0, width: 10, height: 10,
    }))),
  );
  const host = document.createElement("div");
  const [file, setFile] = createSignal(new File([], "first"));
  function Preview() {
    const offset = createKeyboardBottomOffset();
    const ratio = createVideoSourceAspectRatio(() => file().name);
    const poster = createVideoPosterUrl(file);
    const selected = createVideoPosterFrameUrl(file, () => "2");
    return <output>{offset()}:{ratio()}:{poster()}:{selected()}</output>;
  }
  const dispose = render(() => <Preview />, host);
  try {
    flush();
    available -= 120;
    viewport.dispatchEvent(new Event("resize"));
    setFile(new File([], "next"));
    flush();
    expect(videos[0].hasAttribute("src")).toBe(false);
    expect(frames).toHaveLength(4);
    for (const resolve of frames.reverse()) resolve();
    await Promise.resolve();
    flush();
    expect(host.textContent).toBe("120::next0:next2");
  } finally {
    dispose();
  }
  expect(videos[1].hasAttribute("src")).toBe(false);
  height.mockClear();
  viewport.dispatchEvent(new Event("resize"));
  viewport.dispatchEvent(new Event("scroll"));
  expect(height).not.toHaveBeenCalled();
});
