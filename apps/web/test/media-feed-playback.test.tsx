// Behavioral integration coverage for MediaFeed and FeedVideoPlayer playback:
// muted-before-play ordering, bounded AbortError retry/exhaustion, stale
// rejection fencing, visibly recoverable blocked autoplay, source changes,
// single play() per activation, and preserving user pause and teardown.
import { render } from "@solidjs/web";
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION, type MediaFeedPage } from "../../../packages/community-media/contracts.ts";
import { MediaHttpError, type MediaClient, type MediaFeedItem } from "../src/media/client.ts";
import { FeedVideoPlayer } from "../src/media/feed-video-player.tsx";
import { createKeptFeed, type KeptFeed } from "../src/media/kept-feed.ts";
import { toast } from "../src/design-system.ts";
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
  // jsdom has no scrollTo. A shared link scrolls to its opening video.
  HTMLElement.prototype.scrollTo = function (this: HTMLElement, options?: ScrollToOptions | number) {
    this.scrollTop = typeof options === "object" ? options.top ?? 0 : 0;
  } as typeof HTMLElement.prototype.scrollTo;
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
  vi.useRealTimers();
  delete (HTMLElement.prototype as Partial<HTMLElement>).scrollTo;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function mountFeed(
  client: Pick<MediaClient, "feed"> & Partial<Pick<MediaClient, "linked">>,
  extra?: { linked?: string; startAt?: string; kept?: KeptFeed },
): { host: HTMLDivElement; dispose: () => void } {
  const host = document.createElement("div");
  document.body.append(host);
  const dispose = render(
    () => (
      <MediaFeed
        client={client}
        kept={extra?.kept}
        linked={extra?.linked}
        startAt={extra?.startAt}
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
  return { host, video, play, setMuted, setPlaying };
}

test("an inactive row stays silent when its play button is clicked", async () => {
  const { host, video, play } = await controlledPlayer(false);
  video.dispatchEvent(new Event("loadedmetadata"));
  surfaceButton(host).click();
  await settle();
  expect(play).not.toHaveBeenCalled();
});

test("a failed row saves its automatic retry until active, visible and online", async () => {
  const { host, video, setPlaying } = await controlledPlayer(false);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  const restore = () => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  video.dispatchEvent(new Event("error"));
  await settle();
  restore();
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeTruthy();

  visible.mockReturnValue("hidden");
  setPlaying(true);
  await settle();
  restore();
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeTruthy();

  online.mockReturnValue(false);
  visible.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  restore();
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeTruthy();

  setPlaying(false);
  await settle();
  online.mockReturnValue(true);
  setPlaying(true);
  await settle();
  expect(host.querySelector('[role="alert"]')).toBeNull();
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
  const unmuteBtn = await vi.waitFor(() => {
    flush();
    const found = [
      ...document.querySelectorAll<HTMLElement>('[data-media-more-row="mute"]'),
    ].find((el) => el.textContent?.trim() === "Unmute");
    expect(found).toBeDefined();
    return found!;
  });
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
  const unmute3 = await vi.waitFor(() => {
    flush();
    const found = [
      ...document.querySelectorAll<HTMLElement>('[data-media-more-row="mute"]'),
    ].find((el) => el.textContent?.trim() === "Unmute");
    expect(found).toBeDefined();
    return found!;
  });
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
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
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

  // After recovering, a later failure gets one auto-retry on visible return.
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

for (const first of ["link", "feed"]) {
  for (const result of ["listed", "only row", "link only", "missing"]) {
    test(`Home keeps the ordinary page when the ${first} finishes first (${result})`, async () => {
      vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
      const kept = createRoot((dispose) => {
        disposers.push(dispose);
        return createKeptFeed(() => "visitor");
      });
      const one = makeItem(1), two = makeItem(2), three = makeItem(3);
      const items = result === "listed" ? [one, two, three]
        : result === "only row" ? [two] : [one, three];
      const page = deferred<MediaFeedPage>();
      const link = deferred<MediaFeedPage>();
      const { host } = mountFeed({
        feed: (cursor) => cursor
          ? Promise.resolve({ version: MEDIA_VERSION, items: [makeItem(4)], cursor: null })
          : page.promise,
        linked: () => link.promise,
      }, { linked: two.id, kept });
      const answerLink = () => link.resolve({
        version: MEDIA_VERSION,
        items: result === "missing" ? [] : [{ ...two, title: "Shared" }],
        cursor: null,
      });
      const answerFeed = () => page.resolve({ version: MEDIA_VERSION, items, cursor: "next" });
      await settle();
      const replies = first === "link" ? [answerLink, answerFeed] : [answerFeed, answerLink];
      for (const reply of replies) {
        reply();
        await settle();
      }

      expect(kept.take()).toMatchObject({ items, cursor: "next" });
      expect(host.querySelectorAll(`[data-media-post="${two.id}"]`))
        .toHaveLength(result === "missing" ? 0 : 1);
    });
  }
}

function keepHome() {
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  return createRoot((dispose) => {
    disposers.push(dispose);
    return createKeptFeed(() => "visitor");
  });
}

function videoIds(host: HTMLElement) {
  return [...host.querySelectorAll<HTMLElement>("[data-media-post]")].map((row) => row.dataset.mediaPost);
}

for (const first of ["link", "feed"]) {
  test(`a refused list prevents retry of a changed dance configuration (${first} first)`, async () => {
    const page = deferred<MediaFeedPage>(), link = deferred<MediaFeedPage>();
    const feed = vi.fn(() => page.promise), linked = vi.fn(() => link.promise);
    const { host } = mountFeed({ feed, linked }, { linked: makeItem(1).id });
    await settle();
    const conflict = () => link.reject(new MediaHttpError(409, "dance_private_configuration_changed"));
    const refusal = () => page.reject(new MediaHttpError(403, "media_authentication_required"));
    for (const reply of first === "link" ? [conflict, refusal] : [refusal, conflict]) {
      reply();
      await settle();
    }
    await vi.advanceTimersByTimeAsync(2_500);
    await settle();
    expect(feed).toHaveBeenCalledTimes(1);
    expect(linked).toHaveBeenCalledTimes(1);
    expect(videoIds(host)).toEqual([]);
  });

  test(`a dance configuration conflict waits for a fresh shared video check (${first} first)`, async () => {
    const kept = keepHome();
    const shared = makeItem(1), other = makeItem(2);
    const list: MediaFeedPage = { version: MEDIA_VERSION, items: [other, shared], cursor: null };
    kept.keep(kept.reading(), list);
    const notice = vi.spyOn(toast, "info");
    const page = deferred<MediaFeedPage>(), link = deferred<MediaFeedPage>(), fresh = deferred<MediaFeedPage>();
    let lookups = 0;
    const { host } = mountFeed({
      feed: () => page.promise,
      linked: () => ++lookups === 1 ? link.promise : fresh.promise,
    }, { linked: shared.id, kept });
    await settle();
    const conflict = () => link.reject(new MediaHttpError(409, "dance_private_configuration_changed"));
    const rows = () => page.resolve(list);
    for (const reply of first === "link" ? [conflict, rows] : [rows, conflict]) {
      reply();
      await settle();
      expect(videoIds(host)).toEqual([]);
      expect(kept.take()?.items).toEqual(list.items);
    }
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(lookups).toBe(2);
    expect(videoIds(host)).toEqual([]);
    fresh.resolve({ version: MEDIA_VERSION, items: [shared], cursor: null });
    await settle();
    expect(videoIds(host)).toEqual([shared.id, other.id]);
    expect(kept.take()?.items).toEqual(list.items);
    expect(notice).not.toHaveBeenCalled();
  });

  for (const answer of ["empty", 404, 409, 410] as const) {
    test(`Home omits a missing shared video from stale pages and Back (${answer}, ${first} first)`, async () => {
      const kept = keepHome();
      const shared = makeItem(1), other = makeItem(2), later = makeItem(3);
      const page = deferred<MediaFeedPage>(), link = deferred<MediaFeedPage>();
      const reads: (string | undefined)[] = [];
      const opened = mountFeed({
        feed: async (cursor) => {
          reads.push(cursor);
          return cursor
            ? { version: MEDIA_VERSION, items: [shared, later], cursor: null }
            : page.promise;
        },
        linked: () => link.promise,
      }, { linked: shared.id, startAt: shared.id, kept });
      await settle();
      const list = () => page.resolve({ version: MEDIA_VERSION, items: [shared, other], cursor: "next" });
      const lookup = () => answer === "empty"
        ? link.resolve({ version: MEDIA_VERSION, items: [], cursor: null })
        : link.reject(new MediaHttpError(answer, "media_not_found"));
      for (const reply of first === "link" ? [lookup, list] : [list, lookup]) {
        reply();
        await settle();
      }

      expect(videoIds(opened.host)).toEqual([other.id, later.id]);
      expect(reads).toEqual([undefined, "next"]);
      expect(kept.take()).toMatchObject({ items: [other], cursor: "next" });
      opened.dispose();

      const refresh = deferred<MediaFeedPage>();
      const back = mountFeed({ feed: () => refresh.promise }, { kept, startAt: other.id });
      await settle();
      expect(videoIds(back.host)).toEqual([other.id]);
    });
  }
}

test("Home reads past a missing only row and lets a fresh link show it again", async () => {
  const kept = keepHome();
  const shared = makeItem(1), other = makeItem(2);
  const [linked, setLinked] = createSignal<string | undefined>(shared.id);
  let lookups = 0;
  const reads: (string | undefined)[] = [];
  const { host } = mountFeed({
    linked: async () => ({ version: MEDIA_VERSION, items: ++lookups === 1 ? [] : [shared], cursor: null }),
    feed: async (cursor) => {
      reads.push(cursor);
      return cursor
        ? { version: MEDIA_VERSION, items: [shared, other], cursor: null }
        : { version: MEDIA_VERSION, items: [shared], cursor: "next" };
    },
  }, { kept, get linked() { return linked(); } });
  await settle();
  expect(reads).toEqual([undefined, "next"]);
  expect(videoIds(host)).toEqual([other.id]);
  expect(kept.take()).toMatchObject({ items: [other], cursor: null });

  setLinked(undefined);
  await settle();
  setLinked(shared.id);
  await settle();
  expect(lookups).toBe(2);
  expect(videoIds(host)).toEqual([shared.id, other.id]);
  expect(kept.take()).toMatchObject({ items: [shared], cursor: "next" });
});

for (const cursor of [null, "old"]) {
  test(`empty Home retries page one after a missing only row and a failed refresh (cursor ${cursor})`, async () => {
    const kept = keepHome();
    const shared = makeItem(1), fresh = makeItem(2);
    // With a continuation, leave before the new list replaces the saved page.
    if (cursor) kept.keep(kept.reading(), { items: [shared], cursor });
    const pending = deferred<MediaFeedPage>();
    const opened = mountFeed({
      linked: async () => ({ version: MEDIA_VERSION, items: [], cursor: null }),
      feed: async () => cursor ? pending.promise : { version: MEDIA_VERSION, items: [shared], cursor: null },
    }, { linked: shared.id, kept });
    await settle();
    expect(videoIds(opened.host)).toEqual([]);
    expect(kept.take()).toMatchObject({ items: [], cursor });
    opened.dispose();

    const reads: (string | undefined)[] = [];
    const { host } = mountFeed({
      feed: async (after) => {
        reads.push(after);
        if (reads.length === 1) throw new MediaHttpError(503, "unavailable");
        return { version: MEDIA_VERSION, items: [fresh], cursor: null };
      },
    }, { kept });
    await settle();
    expect(reads).toEqual([undefined]);
    expect(videoIds(host)).toEqual([]);
    const again = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again");
    expect(again).toBeDefined();
    again!.click();
    await settle();
    expect(reads).toEqual([undefined, undefined]);
    expect(videoIds(host)).toEqual([fresh.id]);
    expect(kept.take()).toMatchObject({ items: [fresh], cursor: null });
  });
}

test("a temporary shared lookup failure retries without dropping the saved video", async () => {
  const kept = keepHome();
  const shared = makeItem(1), other = makeItem(2);
  const page: MediaFeedPage = { version: MEDIA_VERSION, items: [other, shared], cursor: null };
  kept.keep(kept.reading(), page);
  let lookups = 0;
  const { host } = mountFeed({
    linked: async () => {
      if (++lookups === 1) throw new MediaHttpError(503, "unavailable");
      return { version: MEDIA_VERSION, items: [shared], cursor: null };
    },
    feed: async () => page,
  }, { linked: shared.id, kept });
  await settle();
  expect(kept.take()?.items).toEqual(page.items);
  expect(videoIds(host)).toEqual([]);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(lookups).toBe(2);
  expect(videoIds(host)).toEqual([shared.id, other.id]);
  expect(kept.take()?.items).toEqual(page.items);
});

test("a missing link clears the old saved row even while the list needs a retry", async () => {
  const kept = keepHome();
  const shared = makeItem(1), other = makeItem(2);
  kept.keep(kept.reading(), { items: [shared], cursor: "old" });
  let reads = 0;
  const { host } = mountFeed({
    linked: async () => ({ version: MEDIA_VERSION, items: [], cursor: null }),
    feed: async () => {
      if (++reads === 1) throw new Error("offline");
      return { version: MEDIA_VERSION, items: [shared, other], cursor: null };
    },
  }, { linked: shared.id, kept });
  await settle();
  expect(kept.take()).toMatchObject({ items: [], cursor: "old" });
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(videoIds(host)).toEqual([other.id]);
  expect(kept.take()).toMatchObject({ items: [other], cursor: null });
});

for (const continuation of ["held", "failed"]) {
  test(`Home keeps the only listed shared video with the next page ${continuation}`, async () => {
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const kept = createRoot((dispose) => {
      disposers.push(dispose);
      return createKeptFeed(() => "visitor");
    });
    const one = makeItem(1), two = makeItem(2);
    const first = deferred<MediaFeedPage>(), next = deferred<MediaFeedPage>();
    const reads: (string | undefined)[] = [];
    const later: MediaFeedPage = { version: MEDIA_VERSION, items: [two], cursor: null };
    const { host } = mountFeed({
      linked: async () => ({ version: MEDIA_VERSION, items: [{ ...one, title: "Shared" }], cursor: null }),
      feed: async (cursor) => {
        reads.push(cursor);
        if (!cursor) return first.promise;
        return reads.length === 2 ? next.promise : later;
      },
    }, { linked: one.id, kept });
    await settle();
    const row = `[data-media-post="${one.id}"]`;
    expect(host.querySelectorAll(row)).toHaveLength(1);
    expect(kept.take()).toBeUndefined();

    first.resolve({ version: MEDIA_VERSION, items: [one], cursor: "next" });
    await settle();
    expect(reads).toEqual([undefined, "next"]);
    if (continuation === "failed") {
      next.reject(new Error("Unavailable"));
      await settle();
    }
    expect(kept.take()).toMatchObject({ items: [one], cursor: "next" });

    if (continuation === "held") {
      kept.keep(kept.reading(), { items: [makeItem(3)], cursor: "newer" });
      next.resolve(later);
    } else {
      kept.drop(one.id);
      const again = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Try again");
      expect(again).toBeDefined();
      again!.click();
    }
    await settle();
    expect(host.querySelectorAll(row)).toHaveLength(1);
    expect(host.querySelectorAll(`[data-media-post="${two.id}"]`)).toHaveLength(1);
    if (continuation === "held") {
      expect(kept.take()).toMatchObject({ items: [makeItem(3)], cursor: "newer" });
    } else {
      expect(reads).toEqual([undefined, "next", "next"]);
      expect(kept.take()).toMatchObject({ items: [], cursor: "next" });
    }
  });
}

test("a shared video renders and plays before the feed list arrives, without jumping, duplicating, or double-playing", async () => {
  const item5 = makeItem(5);
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  const feedPage = deferred<{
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

  const { host } = mountFeed(
    {
      feed: () => feedPage.promise,
      linked: async () => ({ version: MEDIA_VERSION, items: [item5], cursor: null }),
    },
    { linked: item5.id },
  );
  await settle();

  // Linked video renders and plays while the feed list request is still pending.
  const video5 = host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item5.id}"] video`,
  )!;
  expect(video5).not.toBeNull();
  installPausedGetter(video5, stateOf(video5));
  expect(loadLog).toEqual([{ src: item5.playbackUrl, muted: true }]);

  video5.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(playLog).toEqual([{ src: item5.playbackUrl, muted: true }]);
  expect(video5.paused).toBe(false);

  // Feed list arrives (including item5): item5 stays in place, appears once, and is never reloaded or replayed.
  feedPage.resolve({
    version: MEDIA_VERSION,
    items: [item1, item5, item2],
    cursor: null,
  });
  await settle();

  const ids = [...host.querySelectorAll<HTMLElement>("[data-media-post]")].map(
    (node) => node.dataset.mediaPost,
  );
  expect(ids).toEqual([item5.id, item1.id, item2.id]);
  expect(host.querySelector(`[data-media-post="${item5.id}"] video`)).toBe(video5);
  expect(loadLog.filter((entry) => entry.src === item5.playbackUrl)).toHaveLength(1);
  expect(playLog.filter((entry) => entry.src === item5.playbackUrl)).toHaveLength(1);
});

test("a shared video stays playing when the feed list fails, Try again appends the rest, and Back to another video waits for the list", async () => {
  const item5 = makeItem(5);
  const item1 = makeItem(1);
  const item2 = makeItem(2);
  let loads = 0;
  let plays = 0;
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this.getAttribute("src") === item5.playbackUrl) loads += 1;
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    if (this.getAttribute("src") === item5.playbackUrl) plays += 1;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

  const kept = createRoot((dispose) => {
    disposers.push(dispose);
    return createKeptFeed(() => "visitor");
  });
  let feedCalls = 0;
  const first = mountFeed(
    {
      feed: async () => {
        feedCalls += 1;
        if (feedCalls === 1) throw new Error("feed_down");
        return { version: MEDIA_VERSION, items: [item1, item5, item2], cursor: "next" };
      },
      linked: async () => ({ version: MEDIA_VERSION, items: [item5], cursor: null }),
    },
    { linked: item5.id, kept },
  );
  await settle();

  const video5 = first.host.querySelector<HTMLVideoElement>(
    `[data-media-post="${item5.id}"] video`,
  )!;
  expect(video5).not.toBeNull();
  video5.dispatchEvent(new Event("loadedmetadata"));
  await settle();
  expect(loads).toBe(1);
  expect(plays).toBe(1);
  expect(first.host.textContent).toContain("Couldn’t load more.");
  expect(kept.take()).toBeUndefined();

  const retry = [...first.host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Try again",
  );
  expect(retry).toBeTruthy();
  retry!.click();
  await settle();

  const ids = [...first.host.querySelectorAll<HTMLElement>("[data-media-post]")].map(
    (node) => node.dataset.mediaPost,
  );
  expect(ids).toEqual([item5.id, item1.id, item2.id]);
  expect(loads).toBe(1);
  expect(plays).toBe(1);
  expect(kept.take()).toMatchObject({ items: [item1, item5, item2], cursor: "next" });
  first.dispose();

  // Returning via Back to a different video (startAt !== linked) waits for the list.
  const backFeed = deferred<{
    version: typeof MEDIA_VERSION;
    items: MediaFeedItem[];
    cursor: string | null;
  }>();
  const second = mountFeed(
    {
      feed: () => backFeed.promise,
      linked: async () => ({ version: MEDIA_VERSION, items: [item5], cursor: null }),
    },
    { linked: item5.id, startAt: item2.id },
  );
  await settle();
  expect(second.host.querySelector(`[data-media-post="${item5.id}"]`)).toBeNull();

  backFeed.resolve({ version: MEDIA_VERSION, items: [item1, item2], cursor: null });
  await settle();
  const backIds = [...second.host.querySelectorAll<HTMLElement>("[data-media-post]")].map(
    (node) => node.dataset.mediaPost,
  );
  expect(backIds).toEqual([item5.id, item1.id, item2.id]);
});

test("a shared video stops after five empty pages until the viewer asks for more", async () => {
  const video = makeItem(5);
  let reads = 0;
  const { host } = mountFeed({
    linked: async () => ({ version: MEDIA_VERSION, items: [video], cursor: null }),
    feed: async () => {
      await Promise.resolve();
      return { version: MEDIA_VERSION, items: [], cursor: String(++reads) };
    },
  }, { linked: video.id });
  await settle();
  expect(reads).toBe(5);
  expect(host.querySelectorAll("[data-media-post]")).toHaveLength(1);
  expect(host.textContent).toContain("Load more");
});

// A phone that wakes can show Try again before the overdue timer has run.
test("Try again on a page kept too long asks for the list once and lets that request finish", async () => {
  const kept = keepHome();
  kept.keep(kept.reading(), { items: [makeItem(1)], cursor: null });
  const fresh = makeItem(2);
  const signals: AbortSignal[] = [];
  const answer = deferred<MediaFeedPage>();
  const { host } = mountFeed({
    feed: async (_after, signal) => {
      signals.push(signal!);
      if (signals.length === 1) throw new MediaHttpError(503, "unavailable");
      return answer.promise;
    },
  }, { kept });
  await settle();
  const again = host.querySelector<HTMLButtonElement>("[data-refresh-notice] button");
  expect(again).not.toBeNull();
  const now = performance.now();
  vi.spyOn(performance, "now").mockImplementation(() => now + 11 * 60_000);
  again!.click();
  await vi.advanceTimersByTimeAsync(0);
  await settle();
  expect(signals).toHaveLength(2);
  expect(signals[1]!.aborted).toBe(false);
  expect(videoIds(host)).toEqual([]);
  answer.resolve({ version: MEDIA_VERSION, items: [fresh], cursor: null });
  await settle();
  expect(videoIds(host)).toEqual([fresh.id]);
});

test("a list that starts over gets its own automatic second try", async () => {
  const first = makeItem(1), second = makeItem(2);
  const [linked, setLinked] = createSignal<string | undefined>(undefined);
  let reads = 0;
  const { host } = mountFeed({
    linked: async () => ({ version: MEDIA_VERSION, items: [], cursor: null }),
    feed: async () => {
      reads++;
      // The first answer of each list fails.
      if (reads % 2) throw new MediaHttpError(503, "unavailable");
      return { version: MEDIA_VERSION, items: [reads === 2 ? first : second], cursor: null };
    },
  }, { get linked() { return linked(); } });
  await settle();
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(videoIds(host)).toEqual([first.id]);
  setLinked("missing-video");
  await settle();
  expect(reads).toBe(3);
  await vi.advanceTimersByTimeAsync(2_000);
  await settle();
  expect(reads).toBe(4);
  expect(videoIds(host)).toEqual([second.id]);
});
