// Behavioral integration coverage for MediaFeed and FeedVideoPlayer playback:
// muted-before-play ordering, bounded AbortError retry/exhaustion, stale
// rejection fencing, visibly recoverable blocked autoplay, source changes,
// single play() per activation, and preserving user pause and teardown.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import type { MediaClient, MediaFeedItem } from "../src/media/client.ts";
import { claimEarlyVideo, disposeEarlyVideo, type EarlyVideo } from "../src/live/early-read.ts";
import { FeedVideoPlayer } from "../src/media/feed-video-player.tsx";
import { MediaFeed } from "../src/media/MediaFeed.tsx";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeItem(index: number, url?: string): MediaFeedItem {
  return {
    id: `00000000-0000-4000-8000-00000000000${index}`,
    songKey: `0x${String(index).repeat(64)}`,
    songRevision: 1,
    title: `Track ${index}`,
    readyAt: 1_796_582_400_000 - index,
    playbackUrl: url ?? `/api/media/00000000-0000-4000-8000-00000000000${index}/playback`,
    durationMs: 4_000,
  };
}

async function settle(cycles = 6) {
  for (let i = 0; i < cycles; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    flush();
  }
}

interface MediaState {
  paused: boolean;
}

function installPausedGetter(video: HTMLVideoElement, state: MediaState) {
  Object.defineProperty(video, "paused", {
    configurable: true,
    get: () => state.paused,
  });
}

function surfaceButton(host: HTMLElement): HTMLButtonElement {
  const button = host.querySelector<HTMLButtonElement>(
    'button[aria-label="Play video"], button[aria-label="Pause video"]',
  );
  expect(button, "Play/pause surface button").not.toBeNull();
  return button!;
}

const disposers: (() => void)[] = [];

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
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
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  disposeEarlyVideo();
  const globals = globalThis as {
    pirateEarlyReads?: unknown;
    pirateEarlyVideo?: unknown;
    pirateEarlyCancelled?: unknown;
    pirateEarlyVideoClaimed?: unknown;
  };
  delete globals.pirateEarlyReads;
  delete globals.pirateEarlyVideo;
  delete globals.pirateEarlyCancelled;
  delete globals.pirateEarlyVideoClaimed;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function mountFeed(
  client: Pick<MediaClient, "feed">,
): { host: HTMLDivElement; dispose: () => void } {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <MediaFeed
        client={client}
        onShare={() => {}}
        onSong={() => {}}
        onBrowse={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  return { host, dispose };
}

test("first load and first play on narrow viewport are muted, and loading page 2 does not double-play", async () => {
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  const page2 = deferred<{
    version: typeof MEDIA_VERSION;
    items: MediaFeedItem[];
    cursor: string | null;
  }>();
  const stateByEl = new WeakMap<HTMLMediaElement, MediaState>();
  const stateOf = (el: HTMLMediaElement) => {
    let state = stateByEl.get(el);
    if (!state) {
      state = { paused: true };
      stateByEl.set(el, state);
    }
    return state;
  };

  const loadLog: Array<{ src: string | null; muted: boolean }> = [];
  const playLog: Array<{ src: string | null; muted: boolean }> = [];
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
    loadLog.push({ src: this.getAttribute("src"), muted: this.muted });
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playLog.push({ src: this.getAttribute("src"), muted: this.muted });
    stateOf(this).paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
  });

  const { host } = mountFeed({
    feed: async (cursor) => {
      if (!cursor) {
        return { version: MEDIA_VERSION, items: [item1], cursor: "p2" };
      }
      return page2.promise;
    },
  });
  await settle();

  const video1 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item1.id}"] video`,
  )!;
  expect(video1).not.toBeNull();
  installPausedGetter(video1, stateOf(video1));
  expect(loadLog).toEqual([{ src: item1.playbackUrl, muted: true }]);

  video1.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  expect(playLog).toEqual([{ src: item1.playbackUrl, muted: true }]);
  expect(video1.muted).toBe(true);
  expect(video1.paused).toBe(false);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");

  // Appending page 2 must not reload or double-play video 1.
  page2.resolve({ version: MEDIA_VERSION, items: [item2], cursor: null });
  await settle();

  expect(loadLog.filter((entry) => entry.src === item1.playbackUrl)).toHaveLength(1);
  expect(playLog.filter((entry) => entry.src === item1.playbackUrl)).toHaveLength(1);
});

test("co-transitioning isPlaying and isMuted to true in one flush calls play() muted", async () => {
  const playMuted: boolean[] = [];
  const state: MediaState = { paused: true };
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playMuted.push(this.muted);
    state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const [isPlaying, setIsPlaying] = createSignal(false);
  const [isMuted, setIsMuted] = createSignal(false);
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <FeedVideoPlayer
        videoUrl="/clip-1.mp4"
        isPlaying={isPlaying()}
        isMuted={isMuted()}
        priorityLoad
        onTogglePlay={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(playMuted).toEqual([]);

  setIsPlaying(true);
  setIsMuted(true);
  flush();
  await settle();

  expect(playMuted).toEqual([true]);
  expect(video.muted).toBe(true);
});

test("transient AbortError during autoplay retries boundedly and recovers playback", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  let attempts = 0;

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    attempts += 1;
    expect(this.muted).toBe(true);
    if (attempts === 1) {
      return Promise.reject(
        new DOMException("The play() request was interrupted", "AbortError"),
      );
    }
    state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const { host } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  const timersBefore = vi.getTimerCount();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  expect(attempts).toBe(1);
  expect(state.paused).toBe(true);
  expect(vi.getTimerCount()).toBe(timersBefore + 1);

  await vi.advanceTimersByTimeAsync(100);
  await settle();

  expect(attempts).toBe(2);
  expect(state.paused).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");
});

test("persistent AbortError stops after bounded retries, shows Play overlay, and recovers on user click without double-playing", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  let attempts = 0;
  let manualPlayDeferred: ReturnType<typeof deferred<void>> | undefined;

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
    attempts += 1;
    if (attempts <= 3) {
      return Promise.reject(
        new DOMException("Interrupted by media load", "AbortError"),
      );
    }
    manualPlayDeferred = deferred<void>();
    return manualPlayDeferred.promise;
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const { host } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(attempts).toBe(1);

  // Retry 1 (100ms) -> AbortError, schedules retry 2 (250ms).
  await vi.advanceTimersByTimeAsync(100);
  await settle();
  expect(attempts).toBe(2);

  // Retry 2 (250ms) -> AbortError, exhausts retry budget.
  await vi.advanceTimersByTimeAsync(250);
  await settle();
  expect(attempts).toBe(3);
  expect(vi.getTimerCount()).toBe(0);

  // Further time passing must never retry again.
  await vi.advanceTimersByTimeAsync(5_000);
  await settle();
  expect(attempts).toBe(3);

  // Play overlay is visibly shown for recovery.
  const playBtn = surfaceButton(host);
  expect(playBtn.getAttribute("aria-label")).toBe("Play video");
  expect(playBtn.querySelector("svg")).not.toBeNull();

  // Clicking Play starts exactly one play() in the click handler (no double-play).
  playBtn.click();
  flush();
  await settle();
  expect(attempts).toBe(4);
  expect(manualPlayDeferred).toBeDefined();

  state.paused = false;
  manualPlayDeferred!.resolve();
  await settle();

  expect(attempts).toBe(4);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");
  expect(surfaceButton(host).querySelector("svg")).toBeNull();
});

test("genuine NotAllowedError shows visible Play recovery immediately and clicking Play calls play() once", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  const playMuted: boolean[] = [];
  let manualDeferred: ReturnType<typeof deferred<void>> | undefined;

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playMuted.push(this.muted);
    if (playMuted.length === 1) {
      return Promise.reject(
        new DOMException("Autoplay blocked by policy", "NotAllowedError"),
      );
    }
    manualDeferred = deferred<void>();
    return manualDeferred.promise;
  });
  const pauseSpy = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {
      state.paused = true;
    });

  const { host } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  const timersBefore = vi.getTimerCount();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  // First attempt was muted, rejected with NotAllowedError, no retry timer added.
  expect(playMuted).toEqual([true]);
  expect(vi.getTimerCount()).toBe(timersBefore);

  const playBtn = surfaceButton(host);
  expect(playBtn.getAttribute("aria-label")).toBe("Play video");
  expect(playBtn.querySelector("svg")).not.toBeNull();

  // User clicks Play: single play() invoked synchronously in click handler,
  // no second play() when isPlaying flushes while play() is still pending.
  playBtn.click();
  flush();
  await settle();

  expect(playMuted).toEqual([true, true]);
  expect(pauseSpy).not.toHaveBeenCalled();

  state.paused = false;
  manualDeferred!.resolve();
  await settle();

  expect(playMuted).toEqual([true, true]);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");
});

test("stale rejection from an earlier play attempt cannot pause or retry newer active playback", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  const attempts: ReturnType<typeof deferred<void>>[] = [];

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
    const next = deferred<void>();
    attempts.push(next);
    return next.promise;
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const { host } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  const timersBefore = vi.getTimerCount();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(attempts).toHaveLength(1);

  // User pauses attempt 1, then clicks Play to start attempt 2.
  surfaceButton(host).click();
  flush();
  await settle();
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Play video");

  surfaceButton(host).click();
  flush();
  await settle();
  expect(attempts).toHaveLength(2);

  state.paused = false;
  attempts[1]!.resolve();
  await settle();
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");

  // Stale rejection from attempt 1 must not pause attempt 2 or schedule retries.
  attempts[0]!.reject(new DOMException("Stale block", "NotAllowedError"));
  await settle();

  expect(state.paused).toBe(false);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Pause video");
  expect(vi.getTimerCount()).toBe(timersBefore);
  expect(attempts).toHaveLength(2);
});

test("user pause during in-flight play or AbortError retry backoff is never overridden", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  const attempts: ReturnType<typeof deferred<void>>[] = [];

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
    const next = deferred<void>();
    attempts.push(next);
    return next.promise;
  });
  const pauseSpy = vi
    .spyOn(HTMLMediaElement.prototype, "pause")
    .mockImplementation(() => {
      state.paused = true;
    });

  const { host } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  const timersBefore = vi.getTimerCount();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(attempts).toHaveLength(1);

  // Attempt 1 rejects with AbortError, scheduling a 100ms retry.
  attempts[0]!.reject(new DOMException("Interrupted", "AbortError"));
  await settle();
  expect(vi.getTimerCount()).toBe(timersBefore + 1);

  // Before the retry fires, the user pauses the video.
  surfaceButton(host).click();
  flush();
  await settle();

  expect(pauseSpy).toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(timersBefore);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Play video");

  // Advancing well past all retry windows must never restart playback.
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(attempts).toHaveLength(1);
  expect(state.paused).toBe(true);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Play video");

  // Now user resumes, and immediately pauses while play #2 is still pending.
  surfaceButton(host).click();
  flush();
  await settle();
  expect(attempts).toHaveLength(2);

  surfaceButton(host).click();
  flush();
  await settle();
  // Browser rejects pending play #2 with AbortError because pause() ran.
  attempts[1]!.reject(new DOMException("Paused by user", "AbortError"));
  await settle();

  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(attempts).toHaveLength(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(state.paused).toBe(true);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Play video");
});

test("source change restarts playback when playing, ignores stale AbortError, and respects user pause", async () => {
  const state: MediaState = { paused: true };
  const events: string[] = [];
  const pendingBySrc = new Map<string, ReturnType<typeof deferred<void>>>();
  let syncMetadata = false;

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const src = this.getAttribute("src") ?? "";
    state.paused = true;
    events.push(`load:${src}:muted=${this.muted}`);
    if (syncMetadata) {
      this.dispatchEvent(new Event("loadedmetadata"));
    }
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const src = this.getAttribute("src") ?? "";
    events.push(`play:${src}:muted=${this.muted}`);
    const d = deferred<void>();
    pendingBySrc.set(src, d);
    return d.promise;
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const [url, setUrl] = createSignal("/clip-1.mp4");
  const [isPlaying, setIsPlaying] = createSignal(true);
  const onPlayFailed = vi.fn(() => setIsPlaying(false));

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <FeedVideoPlayer
        videoUrl={url()}
        isPlaying={isPlaying()}
        isMuted={true}
        priorityLoad
        onTogglePlay={() => setIsPlaying((p) => !p)}
        onPlayFailed={onPlayFailed}
      />
    ),
    host,
  );
  disposers.push(dispose);
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(events).toEqual([
    "load:/clip-1.mp4:muted=true",
    "play:/clip-1.mp4:muted=true",
  ]);

  // Switch source while clip-1's play() is still pending.
  setUrl("/clip-2.mp4");
  flush();
  await settle();

  // Browser aborts clip-1's pending play() because load() ran for clip-2.
  pendingBySrc
    .get("/clip-1.mp4")!
    .reject(new DOMException("Interrupted by new load", "AbortError"));
  await settle();
  expect(vi.getTimerCount()).toBe(0);
  expect(onPlayFailed).not.toHaveBeenCalled();

  // clip-2 metadata arrives -> starts playback automatically.
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(events).toEqual([
    "load:/clip-1.mp4:muted=true",
    "play:/clip-1.mp4:muted=true",
    "load:/clip-2.mp4:muted=true",
    "play:/clip-2.mp4:muted=true",
  ]);
  state.paused = false;
  pendingBySrc.get("/clip-2.mp4")!.resolve();
  await settle();

  // Switch to clip-3 where loadedmetadata fires synchronously inside load().
  syncMetadata = true;
  setUrl("/clip-3.mp4");
  flush();
  await settle();
  expect(events).toContain("load:/clip-3.mp4:muted=true");
  expect(events).toContain("play:/clip-3.mp4:muted=true");
  state.paused = false;
  pendingBySrc.get("/clip-3.mp4")!.resolve();
  await settle();

  // User pauses, then source changes to clip-4 -> must NOT auto-play.
  setIsPlaying(false);
  flush();
  await settle();
  setUrl("/clip-4.mp4");
  flush();
  await settle();

  expect(events).toContain("load:/clip-4.mp4:muted=true");
  expect(events).not.toContain("play:/clip-4.mp4:muted=true");
  expect(state.paused).toBe(true);
});

test("unmounting during pending play or AbortError retry clears timers and suppresses late rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  disposers.push(() => {
    process.off("unhandledRejection", onUnhandled);
  });

  const item = makeItem(1);
  const state: MediaState = { paused: true };
  const pendingPlay = deferred<void>();

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(
    () => pendingPlay.promise,
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const { host, dispose } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  dispose();
  await settle();
  expect(vi.getTimerCount()).toBe(0);

  pendingPlay.reject(new DOMException("Late unmount abort", "AbortError"));
  await settle();

  expect(vi.getTimerCount()).toBe(0);
  expect(unhandled).toHaveLength(0);
});

test("unmounting during an AbortError retry backoff cancels the pending retry timer", async () => {
  const item = makeItem(1);
  const state: MediaState = { paused: true };
  let playCalls = 0;

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
    playCalls += 1;
    return Promise.reject(new DOMException("Interrupted", "AbortError"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const { host, dispose } = mountFeed({
    feed: async () => ({ version: MEDIA_VERSION, items: [item], cursor: null }),
  });
  await settle();

  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  const timersBefore = vi.getTimerCount();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  expect(playCalls).toBe(1);
  expect(vi.getTimerCount()).toBe(timersBefore + 1);

  dispose();
  await settle();
  expect(vi.getTimerCount()).toBe(0);

  await vi.advanceTimersByTimeAsync(1_000);
  await settle();
  expect(playCalls).toBe(1);
});

test("swiping away cancels pending retry on the previous video and plays the next video muted", async () => {
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  const stateByEl = new WeakMap<HTMLMediaElement, MediaState>();
  const stateOf = (el: HTMLMediaElement) => {
    let state = stateByEl.get(el);
    if (!state) {
      state = { paused: true };
      stateByEl.set(el, state);
    }
    return state;
  };
  const playUrls: string[] = [];

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const src = this.getAttribute("src") ?? "";
    expect(this.muted).toBe(true);
    playUrls.push(src);
    if (src === item1.playbackUrl && playUrls.filter((u) => u === src).length === 1) {
      return Promise.reject(new DOMException("Interrupted", "AbortError"));
    }
    stateOf(this).paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
  });

  const { host } = mountFeed({
    feed: async () => ({
      version: MEDIA_VERSION,
      items: [item1, item2],
      cursor: null,
    }),
  });
  await settle();

  const video1 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item1.id}"] video`,
  )!;
  const second = () =>
    host.querySelector<HTMLVideoElement>(
      `[data-media-post="${item2.id}"] video`,
    );
  installPausedGetter(video1, stateOf(video1));

  video1.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  // The next one is asked for once this one has a frame to show.
  expect(second()).toBeNull();
  video1.dispatchEvent(new Event("loadeddata"));
  await settle();
  const video2 = second()!;
  installPausedGetter(video2, stateOf(video2));
  video2.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(playUrls).toEqual([item1.playbackUrl]);

  // Swipe to item 2 before item 1's AbortError retry fires.
  const region = host.querySelector<HTMLElement>('[role="region"][aria-label="Videos"]')!;
  Object.defineProperty(region, "scrollTo", {
    configurable: true,
    value: () => {},
  });
  region.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  flush();
  await settle();

  expect(playUrls).toEqual([item1.playbackUrl, item2.playbackUrl]);
  expect(stateOf(video1).paused).toBe(true);
  expect(stateOf(video2).paused).toBe(false);

  // Advancing past item 1's former retry window must not play inactive item 1.
  await vi.advanceTimersByTimeAsync(1_000);
  await settle();
  expect(playUrls).toEqual([item1.playbackUrl, item2.playbackUrl]);
  expect(stateOf(video1).paused).toBe(true);
  expect(stateOf(video2).paused).toBe(false);

  // Swiping back plays item 1 cleanly and pauses item 2.
  region.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  flush();
  await settle();
  expect(playUrls).toEqual([item1.playbackUrl, item2.playbackUrl, item1.playbackUrl]);
  expect(stateOf(video1).paused).toBe(false);
  expect(stateOf(video2).paused).toBe(true);
});

async function controlledPlayer(active: boolean) {
  const [playing, setPlaying] = createSignal(active);
  const [muted, setMuted] = createSignal(true);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  disposers.push(render(() => (
    <FeedVideoPlayer
      videoUrl="/test.mp4" priorityLoad isPlaying={playing()} isMuted={muted()}
      onTogglePlay={() => { if (active) setPlaying(value => !value); }}
    />
  ), host));
  await settle();
  const video = host.querySelector("video")!;
  return { host, video, play, setMuted };
}

test("an inactive row stays silent when its play button is clicked", async () => {
  const { host, video, play } = await controlledPlayer(false);
  video.dispatchEvent(new Event("loadedmetadata"));
  surfaceButton(host).click();
  await settle();
  expect(play).not.toHaveBeenCalled();
});

test("pause and resume before metadata preserves play intent without spending retries", async () => {
  const { host, video, play, setMuted } = await controlledPlayer(true);
  surfaceButton(host).click();
  await settle();
  surfaceButton(host).click();
  await settle();
  expect(play).not.toHaveBeenCalled();
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(play).toHaveBeenCalledTimes(1);
  setMuted(false);
  await settle();
  expect(video.muted).toBe(false);
  expect(play).toHaveBeenCalledTimes(1);
});

test("an error leaves no focusable playback toggle behind the notice", async () => {
  const { host, video } = await controlledPlayer(true);
  video.dispatchEvent(new Event("error"));
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(surfaceButton(host).disabled).toBe(true);
  expect([...host.querySelectorAll('button:not(:disabled)')].map((b) => b.textContent?.trim())).toEqual([
    "Tap to try again",
  ]);
});

test("tapping Play on a paused For You video invokes video.play() synchronously inside the click", async () => {
  const { host, video, play } = await controlledPlayer(true);
  const state: MediaState = { paused: true };
  installPausedGetter(video, state);
  play.mockImplementation(() => {
    state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(play).toHaveBeenCalledTimes(1);

  // Pause the video.
  surfaceButton(host).click();
  await settle();
  expect(state.paused).toBe(true);
  expect(surfaceButton(host).getAttribute("aria-label")).toBe("Play video");

  // Click Play: play() must fire synchronously before flush() or microtasks.
  play.mockClear();
  surfaceButton(host).click();
  expect(play).toHaveBeenCalledTimes(1);
});

test("a refused unmuted autoplay mutes that one video, and the next is asked to play with sound again", async () => {
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  const item3 = makeItem(3);
  const stateByEl = new WeakMap<HTMLMediaElement, MediaState>();
  const stateOf = (el: HTMLMediaElement) => {
    let state = stateByEl.get(el);
    if (!state) {
      state = { paused: true };
      stateByEl.set(el, state);
    }
    return state;
  };
  const playCalls: Array<{ src: string; muted: boolean }> = [];

  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    const src = this.getAttribute("src") ?? "";
    playCalls.push({ src, muted: this.muted });
    if ((src === item2.playbackUrl || src === item3.playbackUrl) && !this.muted) {
      return Promise.reject(
        new DOMException("Unmuted autoplay blocked", "NotAllowedError"),
      );
    }
    stateOf(this).paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    stateOf(this).paused = true;
  });

  const { host } = mountFeed({
    feed: async () => ({
      version: MEDIA_VERSION,
      items: [item1, item2, item3],
      cursor: null,
    }),
  });
  await settle();

  const video1 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item1.id}"] video`,
  )!;
  installPausedGetter(video1, stateOf(video1));
  video1.dispatchEvent(new Event("loadedmetadata"));
  // The next one is asked for once this one has a frame to show.
  video1.dispatchEvent(new Event("loadeddata"));
  await settle();
  const video2 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item2.id}"] video`,
  )!;
  installPausedGetter(video2, stateOf(video2));
  video2.dispatchEvent(new Event("loadedmetadata"));
  const video3 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item3.id}"] video`,
  )!;
  installPausedGetter(video3, stateOf(video3));
  video3.dispatchEvent(new Event("loadedmetadata"));
  await settle();

  // Unmute video 1 via the phone More sheet.
  const more = host.querySelector<HTMLButtonElement>(
    `[data-media-post="${item1.id}"] [data-media-more="phone"] button`,
  )!;
  expect(more).not.toBeNull();
  more.click();
  await settle();
  const unmuteBtn = [
    ...document.querySelectorAll<HTMLElement>('[data-media-more-row="mute"]'),
  ].find((el) => el.textContent?.trim() === "Unmute")!;
  expect(unmuteBtn).toBeDefined();
  unmuteBtn.click();
  await settle();
  expect(video1.muted).toBe(false);

  // Swipe to item 2: unmuted play is refused, so it falls back to muted and keeps playing.
  const region = host.querySelector<HTMLElement>(
    '[role="region"][aria-label="Videos"]',
  )!;
  Object.defineProperty(region, "scrollTo", {
    configurable: true,
    value: () => {},
  });
  playCalls.length = 0;
  region.dispatchEvent(
    new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
  );
  flush();
  await settle();

  expect(playCalls).toEqual([
    { src: item2.playbackUrl, muted: false },
    { src: item2.playbackUrl, muted: true },
  ]);
  expect(video2.muted).toBe(true);
  expect(stateOf(video2).paused).toBe(false);
  const btn2 = host.querySelector<HTMLButtonElement>(
    `[data-media-post="${item2.id}"] button[aria-label="Pause video"]`,
  );
  expect(btn2).not.toBeNull();

  const swipe = async (key: "ArrowDown" | "ArrowUp") => {
    playCalls.length = 0;
    region.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    flush();
    await settle();
  };

  // The person still has sound on, so the next video is asked for with it.
  await swipe("ArrowDown");
  expect(playCalls).toEqual([
    { src: item3.playbackUrl, muted: false },
    { src: item3.playbackUrl, muted: true },
  ]);

  // Its sound button shows muted. A tap turns this video's sound on.
  const more3 = host.querySelector<HTMLButtonElement>(
    `[data-media-post="${item3.id}"] [data-media-more="phone"] button`,
  )!;
  more3.click();
  await settle();
  const unmute3 = [
    ...document.querySelectorAll<HTMLElement>('[data-media-more-row="mute"]'),
  ].find((el) => el.textContent?.trim() === "Unmute")!;
  expect(unmute3).toBeDefined();
  unmute3.click();
  await settle();
  expect(video3.muted).toBe(false);
  expect(stateOf(video3).paused).toBe(false);

  // And the choice is still on for the video after.
  await swipe("ArrowUp");
  expect(playCalls[0]).toEqual({ src: item2.playbackUrl, muted: false });
});

test("failed feed video can be tapped to try again in English and Arabic and auto-retries once without looping", async () => {
  const state: MediaState = { paused: true };
  let loads = 0, plays = 0;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    loads++;
    state.paused = true;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => {
    plays++;
    state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    state.paused = true;
  });

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <FeedVideoPlayer
        videoUrl="/clip-fail.mp4"
        isPlaying
        isMuted
        priorityLoad
        onTogglePlay={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  await settle();
  const video = host.querySelector<HTMLVideoElement>("video")!;
  installPausedGetter(video, state);
  expect(loads).toBe(1);

  // Initial load fails -> shows "Tap to try again" button.
  video.dispatchEvent(new Event("error"));
  await settle();
  const retryButton = () =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Tap to try again",
    );
  expect(retryButton()).toBeDefined();
  expect(host.querySelector('[role="alert"]')?.textContent?.trim()).toBe("Tap to try again");

  // Reconnect triggers exactly one automatic retry.
  window.dispatchEvent(new Event("online"));
  await settle();
  expect(loads).toBe(2);

  // If that auto-retry fails too, further online/visibility/pageshow events do NOT loop.
  video.dispatchEvent(new Event("error"));
  await settle();
  expect(retryButton()).toBeDefined();
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("pageshow"));
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(loads).toBe(2);

  // Tapping manually retries again and plays once metadata loads.
  retryButton()!.click();
  await settle();
  expect(loads).toBe(3);
  video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(plays).toBe(1);
  expect(retryButton()).toBeUndefined();

  // After recovering, a later failure gets one auto-retry on page show again.
  video.dispatchEvent(new Event("error"));
  await settle();
  expect(retryButton()).toBeDefined();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(loads).toBe(4);
  dispose();

  // Arabic copy renders with lang="ar" and dir="rtl".
  const original = location.href;
  history.replaceState(null, "", "/?lang=ar");
  try {
    const arHost = document.createElement("div");
    document.body.append(arHost);
    const arDispose = render(
      () => (
        <FeedVideoPlayer
          videoUrl="/clip-ar.mp4"
          isPlaying
          isMuted
          priorityLoad
          onTogglePlay={() => {}}
        />
      ),
      arHost,
    );
    disposers.push(arDispose);
    await settle();
    const arVideo = arHost.querySelector<HTMLVideoElement>("video")!;
    arVideo.dispatchEvent(new Event("error"));
    await settle();
    const alert = arHost.querySelector<HTMLElement>('[role="alert"]');
    expect(alert?.textContent?.trim()).toBe("اضغط للمحاولة مرة أخرى");
    const rtl = arHost.querySelector<HTMLElement>('[lang="ar"][dir="rtl"]');
    expect(rtl?.textContent?.trim()).toBe("اضغط للمحاولة مرة أخرى");
  } finally {
    history.replaceState(null, "", original);
  }
});

function installEarlyVideo(options: {
  url: string;
  at?: number;
  readyState?: number;
  networkState?: number;
  error?: MediaError | null;
}) {
  const video = document.createElement("video");
  video.src = options.url;
  Object.defineProperty(video, "readyState", {
    configurable: true,
    get: () => options.readyState ?? 0,
  });
  Object.defineProperty(video, "networkState", {
    configurable: true,
    get: () => options.networkState ?? HTMLMediaElement.NETWORK_LOADING,
  });
  Object.defineProperty(video, "error", {
    configurable: true,
    get: () => options.error ?? null,
  });
  let cancelled = 0;
  let disarmed = 0;
  const entry: EarlyVideo = {
    url: options.url,
    video,
    at: options.at ?? performance.now(),
    cancel: () => {
      cancelled++;
    },
    disarm: () => {
      disarmed++;
    },
  };
  (globalThis as { pirateEarlyVideo?: EarlyVideo }).pirateEarlyVideo = entry;
  return {
    video,
    cancelled: () => cancelled,
    disarmed: () => disarmed,
  };
}

test("adopted early video with buffered frame plays once without reloading and unlocks onShown and next videos", async () => {
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  const item3 = makeItem(3);
  const early = installEarlyVideo({
    url: item1.playbackUrl,
    readyState: 2,
    networkState: HTMLMediaElement.NETWORK_IDLE,
  });
  const state: MediaState = { paused: true };
  installPausedGetter(early.video, state);

  const loadedSrcs: Array<string | null> = [];
  const playedVideos: HTMLMediaElement[] = [];
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    loadedSrcs.push(this.getAttribute("src"));
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playedVideos.push(this);
    if (this === early.video) state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  let shown = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <MediaFeed
        client={{
          feed: async () => ({
            version: MEDIA_VERSION,
            items: [item1, item2, item3],
            cursor: null,
          }),
        }}
        onShown={() => shown++}
        onShare={() => {}}
        onSong={() => {}}
        onBrowse={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  await settle();

  expect(early.disarmed()).toBe(1);
  expect(early.cancelled()).toBe(0);
  expect(host.querySelector(`[data-media-post="${item1.id}"] video`)).toBe(early.video);
  // Adopted first video was not reloaded, while videos 2 and 3 unlocked and preloaded.
  expect(loadedSrcs).not.toContain(item1.playbackUrl);
  expect(loadedSrcs).toContain(item2.playbackUrl);
  expect(loadedSrcs).toContain(item3.playbackUrl);
  expect(playedVideos).toEqual([early.video]);
  expect(shown).toBe(1);
});

test("adopted early video that already errored shows tap-to-retry without auto-retrying on mount and unlocks next videos", async () => {
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  let currentError: MediaError | null = { code: 4, message: "decode failed" } as MediaError;
  const early = installEarlyVideo({
    url: item1.playbackUrl,
    readyState: 0,
  let netState: number = HTMLMediaElement.NETWORK_NO_SOURCE;
  const early = installEarlyVideo({
    url: item1.playbackUrl,
    readyState: 0,
    error: currentError,
    networkState: netState,
  });
  Object.defineProperty(early.video, "error", {
    configurable: true,
    get: () => currentError,
  });
  Object.defineProperty(early.video, "networkState", {
    configurable: true,
    get: () => netState,
  });
  const state: MediaState = { paused: true };
  installPausedGetter(early.video, state);

  const loadedSrcs: Array<string | null> = [];
  let plays = 0;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    loadedSrcs.push(this.getAttribute("src"));
    if (this === early.video) currentError = null;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    plays++;
    if (this === early.video) state.paused = false;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  let shown = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <MediaFeed
        client={{
          feed: async () => ({
            version: MEDIA_VERSION,
            items: [item1, item2],
            cursor: null,
          }),
        }}
        onShown={() => shown++}
        onShare={() => {}}
        onSong={() => {}}
        onBrowse={() => {}}
      />
    ),
    host,
  );
  disposers.push(dispose);
  await settle();

  expect(early.disarmed()).toBe(1);
  // Zero duplicate playback request on initial mount; next video still unlocked.
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toEqual([]);
  expect(loadedSrcs).toContain(item2.playbackUrl);
  expect(shown).toBe(1);
  const retryButton = () =>
    [
      ...host.querySelectorAll<HTMLButtonElement>(`[data-media-post="${item1.id}"] button`),
    ].find((b) => b.textContent?.trim() === "Tap to try again");
  expect(retryButton()).toBeDefined();

  // Ordinary non-persisted pageshow must not consume reconnect retry.
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await settle();
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toEqual([]);
  expect(retryButton()).toBeDefined();

  // Online reconnect retries once, and a post-retry idle suspend before metadata must not double-load.
  window.dispatchEvent(new Event("online"));
  await settle();
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toHaveLength(1);
  netState = HTMLMediaElement.NETWORK_IDLE;
  early.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toHaveLength(1);

  // If that reconnect fails, manual tap reloads once and a subsequent idle suspend before metadata does not double-load.
  currentError = { code: 2 } as MediaError;
  netState = HTMLMediaElement.NETWORK_NO_SOURCE;
  early.video.dispatchEvent(new Event("error"));
  await settle();
  expect(retryButton()).toBeDefined();
  retryButton()!.click();
  await settle();
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toHaveLength(2);
  netState = HTMLMediaElement.NETWORK_IDLE;
  early.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loadedSrcs.filter((src) => src === item1.playbackUrl)).toHaveLength(2);
  early.video.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(plays).toBe(1);
});

test("persisted pageshow retries an adopted error once while non-persisted pageshow is ignored", async () => {
  const url = "/api/media/00000000-0000-4000-8000-000000000098/playback";
  let currentError: MediaError | null = { code: 2 } as MediaError;
  let netState: number = HTMLMediaElement.NETWORK_NO_SOURCE;
  const early = installEarlyVideo({ url, readyState: 0, error: currentError, networkState: netState });
  Object.defineProperty(early.video, "error", { configurable: true, get: () => currentError });
  Object.defineProperty(early.video, "networkState", { configurable: true, get: () => netState });
  let loads = 0;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    loads++;
    currentError = null;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => <FeedVideoPlayer videoUrl={url} isPlaying isMuted priorityLoad onTogglePlay={() => {}} />,
    host,
  );
  disposers.push(dispose);
  await settle();
  expect(loads).toBe(0);

  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }));
  await settle();
  expect(loads).toBe(0);

  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await settle();
  expect(loads).toBe(1);
  netState = HTMLMediaElement.NETWORK_IDLE;
  early.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loads).toBe(1);
});

test("adopted idle recovery handles hidden return, swipe-back, Play tap without double-load, and metadata-ready control", async () => {
  const url = "/api/media/00000000-0000-4000-8000-000000000099/playback";
  let loads = 0;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {
    loads++;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  // 1. Already idle at attach reloads once and does not loop on later suspend.
  const idleEarly = installEarlyVideo({
    url,
    readyState: 0,
    networkState: HTMLMediaElement.NETWORK_IDLE,
  });
  const host1 = document.createElement("div");
  document.body.append(host1);
  const dispose1 = render(
    () => <FeedVideoPlayer videoUrl={url} isPlaying isMuted priorityLoad onTogglePlay={() => {}} />,
    host1,
  );
  disposers.push(dispose1);
  await settle();
  expect(loads).toBe(1);
  idleEarly.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loads).toBe(1);
  dispose1();
  await settle();

  // 2. Suspend while tab is hidden, then visibilitychange alone (no second suspend) recovers once.
  loads = 0;
  let netState: number = HTMLMediaElement.NETWORK_LOADING;
  const hiddenEarly = installEarlyVideo({ url, readyState: 0 });
  Object.defineProperty(hiddenEarly.video, "networkState", { configurable: true, get: () => netState });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  const host2 = document.createElement("div");
  document.body.append(host2);
  const dispose2 = render(
    () => <FeedVideoPlayer videoUrl={url} isPlaying isMuted priorityLoad onTogglePlay={() => {}} />,
    host2,
  );
  disposers.push(dispose2);
  await settle();
  expect(loads).toBe(0);

  netState = HTMLMediaElement.NETWORK_IDLE;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  hiddenEarly.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loads).toBe(0);

  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(loads).toBe(1);
  document.dispatchEvent(new Event("visibilitychange"));
  hiddenEarly.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loads).toBe(1);
  dispose2();
  await settle();

  // 3. Suspend while row is inactive, then swipe-back alone (no second suspend) recovers once.
  loads = 0;
  netState = HTMLMediaElement.NETWORK_LOADING;
  const inactiveEarly = installEarlyVideo({ url, readyState: 0 });
  Object.defineProperty(inactiveEarly.video, "networkState", { configurable: true, get: () => netState });
  const [active, setActive] = createSignal(true);
  const host3 = document.createElement("div");
  document.body.append(host3);
  const dispose3 = render(
    () => (
      <FeedVideoPlayer
        videoUrl={url}
        isPlaying={active()}
        isMuted
        priorityLoad
        onTogglePlay={() => setActive((v) => !v)}
      />
    ),
    host3,
  );
  disposers.push(dispose3);
  await settle();
  expect(loads).toBe(0);

  setActive(false);
  await settle();
  netState = HTMLMediaElement.NETWORK_IDLE;
  inactiveEarly.video.dispatchEvent(new Event("suspend"));
  await settle();
  expect(loads).toBe(0);

  setActive(true);
  await settle();
  expect(loads).toBe(1);
  // Repeated swipe-away and swipe-back does not auto-load again.
  setActive(false);
  await settle();
  setActive(true);
  await settle();
  expect(loads).toBe(1);
  // Explicit pause + Play tap still tries again once.
  surfaceButton(host3).click();
  await settle();
  expect(active()).toBe(false);
  surfaceButton(host3).click();
  await settle();
  expect(active()).toBe(true);
  expect(loads).toBe(2);
  dispose3();
  await settle();

  // 4. Explicit Play tap on paused adopted-pending idle clip triggers exactly one load (not two).
  loads = 0;
  netState = HTMLMediaElement.NETWORK_LOADING;
  const tapEarly = installEarlyVideo({ url, readyState: 0 });
  Object.defineProperty(tapEarly.video, "networkState", { configurable: true, get: () => netState });
  const [tapPlaying, setTapPlaying] = createSignal(true);
  const host4 = document.createElement("div");
  document.body.append(host4);
  const dispose4 = render(
    () => (
      <FeedVideoPlayer
        videoUrl={url}
        isPlaying={tapPlaying()}
        isMuted
        priorityLoad
        onTogglePlay={() => setTapPlaying((v) => !v)}
      />
    ),
    host4,
  );
  disposers.push(dispose4);
  await settle();
  surfaceButton(host4).click();
  await settle();
  netState = HTMLMediaElement.NETWORK_IDLE;
  surfaceButton(host4).click();
  await settle();
  expect(loads).toBe(1);
  dispose4();
  await settle();

  // 5. Metadata-ready adopted control never reloads on visibility or swipe-back.
  loads = 0;
  installEarlyVideo({ url, readyState: 1, networkState: HTMLMediaElement.NETWORK_IDLE });
  const [readyPlaying, setReadyPlaying] = createSignal(true);
  const host5 = document.createElement("div");
  document.body.append(host5);
  const dispose5 = render(
    () => (
      <FeedVideoPlayer
        videoUrl={url}
        isPlaying={readyPlaying()}
        isMuted
        priorityLoad
        onTogglePlay={() => setReadyPlaying((v) => !v)}
      />
    ),
    host5,
  );
  disposers.push(dispose5);
  await settle();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  document.dispatchEvent(new Event("visibilitychange"));
  setReadyPlaying(false);
  await settle();
  setReadyPlaying(true);
  await settle();
  expect(loads).toBe(0);
});

test("claimEarlyVideo rejects stale (>=30 s) or mismatched URLs and cancels them", () => {
  const now = performance.now();
  const stale = installEarlyVideo({ url: "/a.mp4", at: now - 30_000 });
  expect(claimEarlyVideo("/a.mp4")).toBeUndefined();
  expect(stale.cancelled()).toBe(1);
  expect(stale.disarmed()).toBe(0);

  const wrong = installEarlyVideo({ url: "/a.mp4", at: now });
  expect(claimEarlyVideo("/b.mp4")).toBeUndefined();
  expect(wrong.cancelled()).toBe(1);
});
