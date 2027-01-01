// A failed playlist refresh that hls.js is already retrying must not discard a
// working player, and a retry for one post must not replace another's player.
// A fatal refresh failure restarts the same player, up to a limit, while a fatal
// manifest failure rebuilds it. Expiry and replay must keep working.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { LiveWatchPage } from "../src/media/live-watch.tsx";

const { FakeHls, players } = vi.hoisted(() => {
  type Listener = (event: string, data: unknown) => void;
  const players: FakeHls[] = [];
  class FakeHls {
    static readonly Events = {
      ERROR: "hlsError",
      LEVEL_UPDATED: "hlsLevelUpdated",
      DESTROYING: "hlsDestroying",
      FRAG_BUFFERED: "hlsFragBuffered",
    };
    static isSupported() { return true; }
    readonly config = { maxBufferHole: 0.1 };
    readonly latestLevelDetails = null;
    readonly playingDate = null;
    readonly listeners = new Map<string, Listener[]>();
    source = "";
    starts = 0;
    destroyed = false;
    constructor() { players.push(this); }
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }
    emit(event: string, data?: unknown) {
      for (const listener of this.listeners.get(event) ?? []) listener(event, data);
    }
    loadSource(source: string) { this.source = source; }
    startLoad() { this.starts += 1; }
    attachMedia() {}
    destroy() {
      this.emit(FakeHls.Events.DESTROYING);
      this.listeners.clear();
      this.destroyed = true;
    }
  }
  return { FakeHls, players };
});
vi.mock("hls.js", () => ({ default: FakeHls }));

const firstPost = "0x" + "a".repeat(64);
const secondPost = "0x" + "b".repeat(64);
const playlist = (postId: string) => `/api/public/live/${postId}/live.m3u8`;
const manifestErrors = ["manifestLoadError", "manifestLoadTimeOut"];
const levelErrors = ["levelLoadError", "levelLoadTimeOut"];
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  players.length = 0;
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  document.body.replaceChildren();
  delete (window as unknown as { __pirateLiveMeasurements?: unknown }).__pirateLiveMeasurements;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

async function watch() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  let view: Record<string, unknown> = { state: "live", replayUntilMs: Number.MAX_SAFE_INTEGER };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => ({
    ok: true,
    json: async () => ({
      broadcast: { title: "Watch", playlistPath: "live.m3u8", postId: path.split("/").at(-1), ...view },
    }),
  })));
  const [postId, setPostId] = createSignal(firstPost);
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveWatchPage postId={postId()} />, host);
  await advance();
  expect(players.map(player => player.source)).toEqual([playlist(firstPost)]);
  return {
    host,
    play,
    video: () => host.querySelector("video"),
    attribute: (name: string) => host.querySelector("[data-live-watch]")!.getAttribute(name),
    serve: (next: Record<string, unknown>) => { view = next; },
    showPost: (next: string) => { setPostId(next); flush(); },
  };
}

function fail(player: InstanceType<typeof FakeHls>, details: string, fatal: boolean, type = "networkError") {
  player.emit(FakeHls.Events.ERROR, { type, details, fatal });
}

test.each([
  "live", "paused", "replay", "buffered", "short rewind", "far rewind", "seeking", "resumed", "changed post",
] as const)(
  "a fresh edge after a long wait only resyncs a starved live follower (%s)",
  async mode => {
    const ui = await watch();
    const video = ui.video()!;
    const player = players[0]!;
    const stop = 30.232392;
    const rewind = mode === "short rewind" ? 16 : mode === "far rewind" ? 24 : 0;
    let seeking = false;
    let readyState = 4;
    let bufferedEnd = mode === "buffered" ? stop + 8 : stop;
    let time = stop - 1;
    let edge = stop;
    let paused = false;
    const seek = vi.fn((target: number) => { time = target; });
    const range = (end: number) => ({ length: 1, start: () => 0, end: () => end });
    Object.defineProperties(video, {
      currentTime: { get: () => time, set: seek },
      paused: { get: () => paused },
      ended: { value: false },
      seeking: { get: () => seeking },
      readyState: { get: () => readyState },
      buffered: { get: () => rewind ? {
        length: 2,
        start: (i: number) => i ? stop - 2 : 0,
        end: (i: number) => i ? stop : stop - rewind,
      } : range(bufferedEnd) },
      seekable: { get: () => range(edge) },
    });
    const update = (endSN: number, recipient = player) => {
      const details = {
        live: true, edge, endSN, targetduration: 2,
        fragments: Array.from({ length: endSN }, (_, i) => ({
          sn: i + 1, start: i ? edge - 2 * (endSN - i) : 0,
          duration: i ? 2 : edge - 2 * (endSN - 1),
        })),
      };
      Object.assign(recipient, { latestLevelDetails: details, liveSyncPosition: edge - 12, maxLatency: 20 });
      recipient.emit(FakeHls.Events.LEVEL_UPDATED, { details });
    };
    update(16);
    video.dispatchEvent(new Event("playing"));
    if (rewind) {
      seeking = true;
      time -= rewind;
      video.dispatchEvent(new Event("seeking"));
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
      video.dispatchEvent(new Event("playing"));
    }
    await advance(1_000);
    time = stop - rewind;
    readyState = 2;
    video.dispatchEvent(new Event("timeupdate"));
    video.dispatchEvent(new Event("waiting"));
    ui.play.mockClear();
    await advance(30_000);
    update(16);
    expect(seek).not.toHaveBeenCalled();

    if (mode === "seeking") {
      // Scrub back to the stalled position. Position equality cannot cancel the old wait.
      seeking = true;
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("waiting"));
      seeking = false;
      video.dispatchEvent(new Event("seeked"));
    }
    if (mode === "resumed") {
      // A second stall before the next frame must get its own four seconds.
      readyState = 4;
      video.dispatchEvent(new Event("playing"));
      readyState = 2;
      video.dispatchEvent(new Event("waiting"));
    }
    if (mode === "paused") {
      paused = true;
      video.dispatchEvent(new Event("pause"));
    }
    if (mode === "replay") ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
    await advance(2_000);
    // Simulate a newer playlist without an automatic hls.js seek or a fatal error.
    edge = stop + 32;
    if (mode === "changed post") ui.showPost(secondPost);
    update(32); // The old player can still deliver an update before the next metadata poll.
    if (mode === "changed post") {
      await advance(1_000);
      expect(players.map(p => p.source)).toEqual([playlist(firstPost), playlist(secondPost)]);
      expect(player.destroyed).toBe(true);
      update(32, players[1]!);
      expect(seek).not.toHaveBeenCalled();
      return;
    }
    if (mode === "resumed") {
      expect(seek).not.toHaveBeenCalled();
      bufferedEnd = stop + 8;
      readyState = 4;
      video.dispatchEvent(new Event("playing"));
      time += 1;
      video.dispatchEvent(new Event("timeupdate"));
    }
    await advance(4_000);
    update(32);
    await advance(4_000);
    expect(seek.mock.calls).toEqual(mode === "live" ? [[edge - 12]] : []);
    expect(players).toHaveLength(1);
    expect(player.destroyed).toBe(false);
    expect(player.starts).toBe(0);
    expect(ui.video()).toBe(video);
    expect(ui.play).not.toHaveBeenCalled();
  },
);

test.each([...manifestErrors, ...levelErrors])("a nonfatal %s keeps the player through a user pause and into replay", async details => {
  const ui = await watch();
  const video = ui.video()!;
  video.dispatchEvent(new Event("playing"));
  video.dispatchEvent(new Event("pause"));
  ui.play.mockClear();

  fail(players[0]!, details, false);
  await advance(3_000);
  expect(players).toHaveLength(1);
  expect(players[0]!.destroyed).toBe(false);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");

  ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(2_000);
  expect(ui.attribute("data-live-broadcast-state")).toBe("ended");
  expect(players).toHaveLength(1);
  expect(players[0]!.destroyed).toBe(false);
  expect(ui.video()).toBe(video);
  expect(players[0]!.starts).toBe(0);
  expect(ui.play).not.toHaveBeenCalled();
});

test.each(levelErrors)("a fatal %s restarts the same player while paused and as the live ends", async details => {
  const ui = await watch();
  const video = ui.video()!;
  video.dispatchEvent(new Event("playing"));
  video.dispatchEvent(new Event("pause"));
  ui.play.mockClear();
  await advance(1_900);

  fail(players[0]!, details, true);
  ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(749);
  expect(ui.attribute("data-live-broadcast-state")).toBe("ended");
  expect(players[0]!.starts).toBe(0);
  await advance(1);
  expect(players[0]!.starts).toBe(1);
  await advance(5_000);
  expect(players[0]!.starts).toBe(1);
  expect(players).toHaveLength(1);
  expect(players[0]!.destroyed).toBe(false);
  expect(ui.video()).toBe(video);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(ui.play).not.toHaveBeenCalled();
});

test("restarts stop at the shared limit, then the next metadata read rebuilds the player", async () => {
  const ui = await watch();
  for (let restart = 1; restart <= 29; restart++) {
    fail(players[0]!, "levelLoadError", true);
    await advance(750);
    expect(players[0]!.starts).toBe(restart);
  }
  expect(players).toHaveLength(1);
  fail(players[0]!, "levelLoadError", true);
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(players[0]!.destroyed).toBe(true);
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players.map(player => player.destroyed)).toEqual([true, false]);
  expect(players[0]!.starts).toBe(29);
});

test("a playlist that came back starts the limit anew, however long the live", async () => {
  const ui = await watch();
  for (let blip = 1; blip <= 40; blip++) {
    fail(players[0]!, "levelLoadError", true);
    await advance(750);
    expect(players[0]!.starts).toBe(blip);
    players[0]!.emit(FakeHls.Events.LEVEL_UPDATED);
    await advance(5_000);
    expect(ui.attribute("data-live-watch-state")).toBe("ready");
  }
  expect(players).toHaveLength(1);
  expect(players[0]!.destroyed).toBe(false);
});

test("the page stops asking once a replay has run out, until it shows another post", async () => {
  const ui = await watch();
  ui.serve({ state: "ended", replayUntilMs: 1 });
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("expired");
  const asked = vi.mocked(fetch).mock.calls.length;
  await advance(60_000);
  expect(vi.mocked(fetch).mock.calls).toHaveLength(asked);
  ui.serve({ state: "live", replayUntilMs: Number.MAX_SAFE_INTEGER });
  ui.showPost(secondPost);
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players.at(-1)!.source).toBe(playlist(secondPost));
});

// A tab in the background can still be heard. Only one that stands still is idle.
test("a hidden page asks only while it plays or has lost its player", async () => {
  const viewer = await hiddenViewer("hls");
  const asked = async (ms: number) => {
    const before = vi.mocked(fetch).mock.calls.length;
    await advance(ms);
    return vi.mocked(fetch).mock.calls.length - before;
  };
  viewer.hide();
  expect(await asked(10_000)).toBe(5);
  fail(players[0]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(viewer.ui.attribute("data-live-watch-state")).toBe("unavailable");
  await advance(2_000);
  expect(viewer.ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(2);
  // The new picture stands still until somebody looks.
  expect(viewer.ui.video()!.paused).toBe(true);
  expect(await asked(60_000)).toBe(0);
  viewer.ui.serve({ state: "ended", replayUntilMs: 1 });
  await viewer.return();
  await advance(2_000);
  expect(viewer.ui.attribute("data-live-watch-state")).toBe("expired");
});

test.each(manifestErrors)("a fatal %s rebuilds the player after 750 ms", async details => {
  const ui = await watch();
  fail(players[0]!, details, true);
  await advance(749);
  expect(players).toHaveLength(1);
  await advance(1);
  expect(players.map(player => player.source)).toEqual([playlist(firstPost), playlist(firstPost)]);
  expect(players.map(player => player.destroyed)).toEqual([true, false]);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
});

test("another fatal error shows unavailable until the next metadata read reattaches", async () => {
  const ui = await watch();
  fail(players[0]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(players[0]!.destroyed).toBe(true);
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players.map(player => player.destroyed)).toEqual([true, false]);
});

test.each(["manifestLoadError", "levelLoadError"])("expiry cancels a pending %s retry", async details => {
  const ui = await watch();
  await advance(1_900);
  fail(players[0]!, details, true);
  ui.serve({ state: "ended", replayUntilMs: 1 });
  await advance(100);
  expect(ui.attribute("data-live-watch-state")).toBe("expired");
  expect(ui.host.textContent).toContain("This replay has ended");
  await advance(5_000);
  expect(players).toHaveLength(1);
  expect(players[0]!.destroyed).toBe(true);
  expect(players[0]!.starts).toBe(0);
});

test.each(["manifestLoadError", "levelLoadError"])("a %s retry for the previous post cannot affect the next post", async details => {
  const ui = await watch();
  await advance(1_900);
  fail(players[0]!, details, true);
  ui.showPost(secondPost);
  await advance(100);
  expect(players.map(player => player.source)).toEqual([playlist(firstPost), playlist(secondPost)]);
  await advance(5_000);
  expect(players).toHaveLength(2);
  expect(players[1]!.destroyed).toBe(false);
  expect(players.map(player => player.starts)).toEqual([0, 0]);
});

test("unavailable announces an alert and Try again recovers even across an in-flight failing poll", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  let calls = 0;
  let releaseSecond!: (value: Response) => void;
  const second = new Promise<Response>((resolve) => { releaseSecond = resolve; });
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    calls += 1;
    if (calls === 1) return Promise.resolve(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }));
    if (calls === 2) return second;
    return Promise.resolve({
      ok: true,
      json: async () => ({
        broadcast: {
          title: "Recovered Watch",
          playlistPath: "live.m3u8",
          postId: path.split("/").at(-1),
          state: "ended",
          replayPending: true,
          replayUntilMs: Number.MAX_SAFE_INTEGER,
        },
      }),
    });
  }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveWatchPage postId={firstPost} />, host);
  await advance();

  const alert = host.querySelector('[role="alert"]');
  expect(alert?.textContent).toContain("Live post unavailable");
  const retry = Array.from(host.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === "Try again",
  )!;
  expect(retry).toBeTruthy();

  // Trigger the 2s background poll and hold it in flight while the viewer clicks Try again.
  await advance(2_000);
  expect(calls).toBe(2);
  retry.click();
  flush();
  expect(host.querySelector("[data-live-watch]")?.getAttribute("data-live-watch-state")).toBe("loading");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Loading live post");

  // Even when the superseded in-flight poll fails, the queued explicit retry runs and recovers.
  releaseSecond(new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }));
  await advance();
  expect(calls).toBe(3);
  expect(host.querySelector("[data-live-watch]")?.getAttribute("data-live-watch-state")).toBe("preparing");
  expect(host.querySelector('[role="status"]')?.textContent).toContain("Preparing the replay");
});

test("the watch page says that the host's microphone is off, until it is on again", async () => {
  const ui = await watch();
  const live = { state: "live", replayUntilMs: Number.MAX_SAFE_INTEGER };
  expect(ui.host.textContent).not.toContain("Mic off");
  ui.serve({ ...live, micOff: true });
  await advance(2_000);
  expect(ui.host.textContent).toContain("Mic off");
  ui.serve(live);
  await advance(2_000);
  expect(ui.host.textContent).not.toContain("Mic off");
});

test("a viewer is never told when a replay ends, only that it has", async () => {
  const ui = await watch();
  const endedAtMs = Date.now() - 60_000, replayUntilMs = endedAtMs + 72 * 3_600_000;
  ui.serve({ state: "ended", startedAtMs: endedAtMs - 42 * 60_000, endedAtMs, replayUntilMs });
  await advance(2_000);
  expect(ui.host.querySelector('[aria-label="Watch replay"]')).not.toBeNull();
  expect(ui.host.textContent).not.toMatch(/until|42 minutes|has ended/);
  ui.serve({ state: "ended", startedAtMs: endedAtMs - 42 * 60_000, endedAtMs, replayUntilMs: Date.now() - 1 });
  await advance(2_000);
  expect(ui.host.textContent).toContain("This replay has ended");
});

// Ways to fail, before the code: somebody who saw the live end is left with a
// frozen last picture, or a replay watched to its end says that a live ended.
test("a viewer who saw the live end is offered the replay from its start", async () => {
  const ui = await watch();
  const video = ui.video()!;
  let currentTime = 60;
  Object.defineProperties(video, {
    currentTime: { configurable: true, get: () => currentTime, set: (at: number) => { currentTime = at; } },
    readyState: { configurable: true, get: () => 4 },
  });
  video.dispatchEvent(new Event("playing"));
  ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(2_000);
  expect(ui.host.textContent).not.toContain("Live ended");
  const end = () => { for (const name of ["pause", "ended"]) video.dispatchEvent(new Event(name)); flush(); };
  end();
  expect(ui.host.textContent).toContain("Live ended");
  ui.play.mockClear();
  [...ui.host.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Watch replay")!.click();
  flush();
  expect(currentTime).toBe(0);
  expect(ui.play).toHaveBeenCalledTimes(1);
  video.dispatchEvent(new Event("playing"));
  end();
  expect(ui.host.textContent).not.toContain("Live ended");
  expect(ui.host.querySelector('button[aria-label="Play"]')).not.toBeNull();
});

test("in Arabic a replay played to its end is not said to have run out of time", async () => {
  history.replaceState(null, "", "/posts/watch?lang=ar");
  try {
    const ui = await watch();
    ui.serve({ state: "ended", replayPending: true, replayUntilMs: Number.MAX_SAFE_INTEGER });
    await advance(2_000);
    ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
    await advance(2_000);
    const video = ui.video()!;
    for (const name of ["playing", "pause", "ended"]) video.dispatchEvent(new Event(name));
    flush();
    expect(ui.host.querySelector("h2")?.textContent).toBe("انتهت إعادة البث");
    expect([...ui.host.querySelectorAll("button")].map((node) => node.textContent?.trim())).toContain("مشاهدة إعادة البث");
    ui.serve({ state: "ended", replayUntilMs: 1 });
    await advance(2_000);
    expect(ui.host.querySelector("h2")?.textContent).toBe("انتهت مدة إعادة البث");
  } finally {
    history.replaceState(null, "", "/");
  }
});

// "Gone" is final to a reader, so only the host's own answer may say it, and a
// live that is still being set up answers the same until it starts.
test("a post the host does not have is gone, and one that starts later opens by itself", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  let answer = () => Response.json({ error: "live_broadcast_not_found" }, { status: 404 });
  vi.stubGlobal("fetch", vi.fn(async () => answer()));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveWatchPage postId={firstPost} />, host);
  await advance();
  expect(host.querySelector("h1")?.textContent).toBe("This post is gone");
  expect(host.textContent).not.toContain("Live");
  expect(host.textContent).not.toContain("Try again");
  answer = () => Response.json({ error: "live_service_unavailable" }, { status: 503 });
  await advance(2_000);
  expect(host.querySelector("h1")?.textContent).toBe("This post is gone");
  answer = () => Response.json({
    broadcast: { title: "Watch", state: "live", playlistPath: "live.m3u8", postId: firstPost, replayUntilMs: Number.MAX_SAFE_INTEGER },
  });
  await advance(2_000);
  expect(host.querySelector("h1")?.textContent).toBe("Watch");
  expect(players).toHaveLength(1);
});

// A viewer who lost the connection must not be told that it is live, nor read that
// the post cannot be loaded. One late read is no loss, a live the host dropped
// is not the viewer's, and a picture that cannot be decoded is not a connection.
test("a viewer who loses the connection reads Reconnecting until it is back", async () => {
  const ui = await watch();
  const marks = () => [...ui.host.querySelectorAll('[role="status"]')].map((node) => node.textContent?.trim());
  const live = () => marks().includes("Live");
  const online = globalThis.fetch;
  const offline = vi.fn(async () => { throw new TypeError("Failed to fetch"); });
  const video = ui.video()!;
  Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
  video.dispatchEvent(new Event("loadeddata"));
  flush();
  expect(live()).toBe(true);

  vi.stubGlobal("fetch", offline);
  await advance(2_000);
  expect(live()).toBe(true);
  await advance(2_000);
  expect(marks()).toContain("Reconnecting");
  expect(live()).toBe(false);
  expect(ui.video()).toBe(video);

  // Then the player gives up as well.
  fail(players[0]!, "fragLoadError", true);
  await advance();
  expect(ui.host.textContent).toContain("Reconnecting");
  expect(ui.host.textContent).toContain("Try again");
  expect(ui.host.textContent).not.toMatch(/unavailable|could not be loaded/);

  vi.stubGlobal("fetch", online);
  await advance(2_000);
  expect(players).toHaveLength(2);
  expect(live()).toBe(false);
  players[1]!.emit(FakeHls.Events.FRAG_BUFFERED, { frag: { type: "main", sn: 1 } });
  flush();
  expect(ui.host.textContent).not.toContain("Reconnecting");
  expect(live()).toBe(true);

  ui.serve({ state: "live", interrupted: true, replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(2_000);
  fail(players[1]!, "levelLoadError", true);
  await advance();
  expect(marks()).toContain("Live interrupted");
  expect(ui.host.textContent).not.toContain("Reconnecting");
});

test("repeated player failures back off automatic reattach while metadata succeeds, and Try again resets backoff", async () => {
  const ui = await watch();
  const retryButton = () =>
    Array.from(ui.host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Try again",
    );

  // First fatal failure still reattaches on the next 2 s metadata poll.
  fail(players[0]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(2);

  // Second fatal failure backs off for 10 s so polls do not flap Try again every 2 s.
  fail(players[1]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  const buttonDuringBackoff = retryButton();
  expect(buttonDuringBackoff).toBeTruthy();
  await advance(8_000);
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(players).toHaveLength(2);
  expect(retryButton()).toBe(buttonDuringBackoff);
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(3);

  // Third fatal failure backs off for 30 s.
  fail(players[2]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  await advance(28_000);
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(players).toHaveLength(3);
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(4);

  // Try again bypasses the 30 s backoff immediately and restores focus if playback fails again.
  fail(players[3]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  retryButton()!.click();
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(5);

  // Because Try again reset backoff, the next failure returns to the first 2 s reattach,
  // and focus lands back on Try again.
  fail(players[4]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(document.activeElement).toBe(retryButton());
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(6);

  // A received picture also resets backoff for any later failure.
  const video = ui.video()!;
  Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
  video.dispatchEvent(new Event("loadeddata"));
  fail(players[5]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  await advance(2_000);
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(players).toHaveLength(7);
});

test("Try again restores focus only when focus fell to body, never stealing focus from Back", async () => {
  const ui = await watch();
  const retryButton = () =>
    Array.from(ui.host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "Try again",
    );
  const backButton = () =>
    ui.host.querySelector<HTMLButtonElement>('button[aria-label="Back"]')!;

  // Case 1: focus dropped to body after clicking Try again -> focus restores to Try again.
  fail(players[0]!, "bufferAppendError", true, "mediaError");
  await advance();
  retryButton()!.focus();
  retryButton()!.click();
  await advance();
  expect(document.activeElement).toBe(document.body);
  fail(players[1]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(document.activeElement).toBe(retryButton());

  // Case 2: viewer moved focus to Back while retry was in flight -> failure must not steal focus.
  retryButton()!.click();
  await advance();
  backButton().focus();
  expect(document.activeElement).toBe(backButton());
  fail(players[2]!, "bufferAppendError", true, "mediaError");
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  expect(document.activeElement).toBe(backButton());
});

test("explicit ?lang=ar localizes Live watch status and error copy in RTL without changing document dir or saving preference", async () => {
  const originalUrl = `${location.pathname}${location.search}${location.hash}`;
  const setItem = vi.spyOn(Storage.prototype, "setItem");
  document.documentElement.dir = "ltr";
  document.documentElement.lang = "en";
  history.replaceState(null, "", "/posts/watch?lang=ar");
  try {
    const ui = await watch();
    ui.serve({ state: "live", interrupted: true, replayUntilMs: Number.MAX_SAFE_INTEGER });
    await advance(2_000);
    const interrupted = Array.from(ui.host.querySelectorAll('[role="status"]')).find(
      (node) => node.textContent?.includes("انقطع البث المباشر"),
    );
    expect(interrupted).toBeTruthy();
    expect(interrupted?.getAttribute("lang")).toBe("ar");
    expect(interrupted?.getAttribute("dir")).toBe("rtl");
    expect(ui.host.querySelector("h1")?.textContent).toBe("Watch");
    expect(document.documentElement.dir).toBe("ltr");

    fail(players[0]!, "bufferAppendError", true, "mediaError");
    await advance();
    const alert = ui.host.querySelector('[role="alert"]');
    expect(alert?.getAttribute("lang")).toBe("ar");
    expect(alert?.getAttribute("dir")).toBe("rtl");
    expect(alert?.textContent).toContain("منشور البث المباشر غير متاح");
    expect(alert?.textContent).toContain("تعذّر تحميل هذا المنشور هنا.");
    const retry = Array.from(ui.host.querySelectorAll("button")).find(
      (button) => button.textContent?.trim() === "حاول مرة أخرى",
    );
    expect(retry?.getAttribute("lang")).toBe("ar");
    expect(retry?.getAttribute("dir")).toBe("rtl");
    expect(setItem).not.toHaveBeenCalled();
  } finally {
    history.replaceState(null, "", originalUrl);
  }
});

test("without ?lang=ar, Live watch ignores navigator.languages and saved preference", async () => {
  const originalUrl = `${location.pathname}${location.search}${location.hash}`;
  localStorage.setItem("pirate.ui-language", "ar");
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["ar", "ar-EG"]);
  history.replaceState(null, "", "/posts/watch");
  try {
    const ui = await watch();
    fail(players[0]!, "bufferAppendError", true, "mediaError");
    await advance();
    const alert = ui.host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Live post unavailable");
    expect(alert?.getAttribute("lang")).toBe("en");
    expect(alert?.getAttribute("dir")).toBe("ltr");
  } finally {
    localStorage.removeItem("pirate.ui-language");
    history.replaceState(null, "", originalUrl);
  }
});

test("tapping for sound sets video.muted to false on the element before calling play()", async () => {
  const ui = await watch();
  const video = ui.video()!;
  expect(video.muted).toBe(true);
  // Sound is offered once there is a picture.
  Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 });
  video.dispatchEvent(new Event("loadeddata"));
  flush();
  const mutedAtPlay: boolean[] = [];
  ui.play.mockImplementation(function (this: HTMLMediaElement) {
    mutedAtPlay.push(this.muted);
    return Promise.resolve();
  });

  const unmute = [...ui.host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Tap for sound",
  )!;
  expect(unmute).toBeTruthy();
  unmute.click();
  expect(mutedAtPlay).toEqual([false]);
  expect(video.muted).toBe(false);
});

async function watchNativeHls() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.spyOn(FakeHls, "isSupported").mockReturnValue(false);
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type) =>
    type === "application/vnd.apple.mpegurl" ? "maybe" : "",
  );
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  let view: Record<string, unknown> = { state: "live", replayUntilMs: Number.MAX_SAFE_INTEGER };
  vi.stubGlobal("fetch", vi.fn(async (path: string) => ({
    ok: true,
    json: async () => ({
      broadcast: { title: "Native Watch", playlistPath: "live.m3u8", postId: path.split("/").at(-1), ...view },
    }),
  })));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveWatchPage postId={firstPost} />, host);
  await advance();
  expect(players).toHaveLength(0);
  return {
    host,
    play,
    load,
    video: () => host.querySelector("video"),
    attribute: (name: string) => host.querySelector("[data-live-watch]")!.getAttribute(name),
    serve: (next: Record<string, unknown>) => { view = next; },
  };
}

test("native HLS video error shows unavailable with Try again and recovers on retry", async () => {
  const ui = await watchNativeHls();
  const video = ui.video()!;
  expect(video.getAttribute("src")).toBe(playlist(firstPost));

  video.dispatchEvent(new Event("error"));
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("unavailable");
  const retry = [...ui.host.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Try again",
  );
  expect(retry).toBeTruthy();

  retry!.click();
  await advance();
  expect(ui.attribute("data-live-watch-state")).toBe("ready");
  expect(ui.video()?.getAttribute("src")).toBe(playlist(firstPost));
});

test("native HLS rejoins the live edge when returning to view, while respecting a viewer pause", async () => {
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  try {
    const ui = await watchNativeHls();
    const video = ui.video()!;
    let currentTime = 12;
    const seekableEdge = 48;
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => currentTime,
      set: (value: number) => { currentTime = value; },
    });
    Object.defineProperty(video, "seekable", {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => seekableEdge }),
    });
    video.dispatchEvent(new Event("playing"));
    ui.play.mockClear();

    // Backgrounding pauses the video while hidden; returning to visible rejoins live edge.
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    video.dispatchEvent(new Event("pause"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await advance();

    expect(currentTime).toBe(seekableEdge - 12);
    expect(ui.play).toHaveBeenCalledTimes(1);

    // Now the viewer explicitly pauses while visible; returning to visible must respect it.
    video.dispatchEvent(new Event("playing"));
    currentTime = 20;
    video.dispatchEvent(new Event("pause"));
    ui.play.mockClear();
    await advance(5_000);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await advance();

    expect(currentTime).toBe(20);
    expect(ui.play).not.toHaveBeenCalled();
  } finally {
    delete (document as unknown as { visibilityState?: unknown }).visibilityState;
  }
});

// Ways to fail, before the code: offered to somebody who is live, or in a
// replay; a press that goes backwards, stays paused or leaves the button.
test("a phone viewer who paused is offered the way back to live, and one press takes it", async () => {
  const ui = await watchNativeHls();
  const video = ui.video()!;
  let currentTime = 40, edge = 52, paused = false;
  Object.defineProperties(video, {
    currentTime: { configurable: true, get: () => currentTime, set: (at: number) => { currentTime = at; } },
    seekable: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => edge }) },
    readyState: { configurable: true, get: () => 4 },
    paused: { configurable: true, get: () => paused },
  });
  const button = () => [...ui.host.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Back to live");
  video.dispatchEvent(new Event("loadeddata"));
  video.dispatchEvent(new Event("playing"));
  await advance(2_000);
  expect(button()).toBeUndefined();

  // Paused, while the live goes on.
  paused = true;
  video.dispatchEvent(new Event("pause"));
  flush();
  expect(button()).toBeUndefined();
  edge = 90;
  await advance(2_000);
  expect(button()).toBeDefined();
  ui.play.mockClear();
  button()!.click();
  flush();
  expect(currentTime).toBe(78);
  expect(ui.play).toHaveBeenCalledTimes(1);
  expect(button()).toBeUndefined();

  // A replay has no live to go back to.
  currentTime = 5;
  ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(2_000);
  video.dispatchEvent(new Event("timeupdate"));
  flush();
  expect(button()).toBeUndefined();
});

test("a replay paused far from its end in the phone's own player offers Play, not a way to live", async () => {
  const ui = await watchNativeHls();
  ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
  await advance(2_000);
  const video = ui.video()!;
  let paused = false;
  Object.defineProperties(video, {
    currentTime: { configurable: true, get: () => 5, set: () => undefined },
    seekable: { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 60 }) },
    readyState: { configurable: true, get: () => 4 },
    paused: { configurable: true, get: () => paused },
  });
  const button = (name: string) => [...ui.host.querySelectorAll("button")]
    .find((node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name);
  video.dispatchEvent(new Event("loadeddata"));
  video.dispatchEvent(new Event("playing"));
  paused = true;
  video.dispatchEvent(new Event("pause"));
  await advance(2_000);
  expect(button("Back to live")).toBeUndefined();
  expect(button("Play")).toBeDefined();
  ui.play.mockClear();
  button("Play")!.click();
  expect(ui.play).toHaveBeenCalledTimes(1);
});

// A phone stops or stalls a live picture while the page is hidden. Returning must
// rejoin it, but must not move a viewer who is already close to live, restart one
// who paused it, or move a replay. Some phones send "pause" just before the page
// hides, and that pause is not the viewer's. Playing at the very end runs dry.
async function hiddenViewer(engine: "hls" | "native", windowStart = 0) {
  let visibility: DocumentVisibilityState = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  const ui = engine === "hls" ? await watch() : await watchNativeHls();
  const video = ui.video()!;
  const playback = { time: 92, paused: false };
  let edge = 100;
  const seek = vi.fn((target: number) => { playback.time = target; });
  Object.defineProperties(video, {
    currentTime: { get: () => playback.time, set: seek },
    paused: { get: () => playback.paused },
    seekable: { get: () => ({ length: 1, start: () => windowStart, end: () => edge }) },
  });
  // The broadcast goes on while the page is hidden.
  const moveEdge = (next: number, player = players.at(-1)) => {
    edge = next;
    if (engine === "hls") {
      Object.assign(player!, {
        latestLevelDetails: { live: true, edge: next }, liveSyncPosition: next - 12, maxLatency: 20,
      });
    }
  };
  moveEdge(100);
  const show = (next: DocumentVisibilityState) => {
    visibility = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  video.dispatchEvent(new Event("playing"));
  ui.play.mockClear();
  return {
    ui,
    video,
    seek,
    playback,
    moveEdge,
    pause: () => {
      playback.paused = true;
      video.dispatchEvent(new Event("pause"));
    },
    hide: () => show("hidden"),
    return: async () => {
      show("visible");
      await advance();
    },
  };
}

test.each([
  ["hls", "close to live"], ["native", "close to live"],
  ["hls", "far behind"], ["native", "far behind"],
  ["hls", "paused while hidden"], ["native", "paused while hidden"],
  ["hls", "paused while hidden near the edge"], ["native", "paused while hidden near the edge"],
  ["hls", "paused just before hiding"], ["native", "paused just before hiding"],
  ["hls", "paused by the viewer"], ["native", "paused by the viewer"],
  ["hls", "replay"], ["native", "replay"],
  ["hls", "ended while hidden"], ["native", "ended while hidden"],
] as const)("returning to view with %s playback %s", async (engine, mode) => {
  const viewer = await hiddenViewer(engine);
  if (mode === "far behind") viewer.playback.time = 60;
  if (mode === "replay") {
    viewer.ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
    await advance(2_000);
    expect(viewer.ui.attribute("data-live-broadcast-state")).toBe("ended");
  }
  if (mode === "paused just before hiding") {
    viewer.pause();
    await advance(500);
  }
  if (mode === "paused by the viewer") {
    viewer.pause();
    await advance(5_000);
  }
  viewer.hide();
  if (["paused while hidden", "paused while hidden near the edge", "replay", "ended while hidden"].includes(mode)) {
    viewer.pause();
  }
  await advance(30_000);
  if (mode === "paused while hidden" || mode === "paused just before hiding") viewer.moveEdge(130);
  if (mode === "ended while hidden") {
    // Frozen timers: the page has not read the ending yet, and the finished
    // recording is now far longer than the viewer's position.
    viewer.ui.serve({ state: "ended", replayUntilMs: Number.MAX_SAFE_INTEGER });
    viewer.moveEdge(600);
  }
  await viewer.return();

  // Forward only: a viewer already past the rejoin point resumes where they are.
  const moved = mode === "far behind" ? [[88]]
    : mode === "paused while hidden" || mode === "paused just before hiding" ? [[118]]
    : [];
  const resumed = !["close to live", "paused by the viewer", "replay"].includes(mode);
  expect(viewer.seek.mock.calls).toEqual(moved);
  expect(viewer.ui.play).toHaveBeenCalledTimes(resumed ? 1 : 0);
});

test.each(["hls", "native"] as const)("%s playback still rejoins when the read on return fails", async engine => {
  const viewer = await hiddenViewer(engine);
  viewer.playback.time = 60;
  viewer.hide();
  vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
  await viewer.return();
  expect(viewer.seek.mock.calls).toEqual([[88]]);
});

test.each(["hls", "native"] as const)("%s playback stays put when the viewer pauses during the read on return", async engine => {
  const viewer = await hiddenViewer(engine);
  viewer.playback.time = 60;
  viewer.hide();
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const read = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementationOnce(async (...args) => {
    await answered;
    return read(...args);
  });
  await viewer.return();
  viewer.pause();
  answer();
  await advance();
  expect(viewer.seek).not.toHaveBeenCalled();
});

test("an automatic player rebuild keeps the viewer's pause", async () => {
  const viewer = await hiddenViewer("hls");
  viewer.pause();
  await advance(5_000);
  fail(players[0]!, "manifestLoadError", true);
  await advance(750);
  expect(players).toHaveLength(2);
  viewer.moveEdge(130);
  viewer.hide();
  await viewer.return();
  expect(viewer.seek).not.toHaveBeenCalled();
  expect(viewer.ui.play).not.toHaveBeenCalled();
});

test("a viewer's pause does not carry over to the next post", async () => {
  const viewer = await hiddenViewer("hls");
  viewer.pause();
  await advance(5_000);
  if (!("showPost" in viewer.ui)) throw new Error("the hls viewer can change posts");
  viewer.ui.showPost(secondPost);
  await advance(2_000);
  expect(players).toHaveLength(2);
  viewer.moveEdge(130);
  viewer.hide();
  await viewer.return();
  expect(viewer.seek.mock.calls).toEqual([[118]]);
});

test("returning to view resumes hls.js playback that has no sync position without seeking", async () => {
  const viewer = await hiddenViewer("hls");
  Object.assign(players[0]!, { liveSyncPosition: null });
  viewer.hide();
  viewer.pause();
  await viewer.return();
  expect(viewer.seek).not.toHaveBeenCalled();
  expect(viewer.ui.play).toHaveBeenCalledTimes(1);
});

test("returning to view never seeks native playback before the start of the seekable range", async () => {
  const viewer = await hiddenViewer("native", 95);
  viewer.hide();
  viewer.pause();
  await viewer.return();
  expect(viewer.seek.mock.calls).toEqual([[95]]);
  expect(viewer.ui.play).toHaveBeenCalledTimes(1);
});

test.each(["hls", "native"] as const)("clearing the %s player removes its return-to-view listener", async engine => {
  const add = vi.spyOn(document, "addEventListener");
  const remove = vi.spyOn(document, "removeEventListener");
  const viewer = await hiddenViewer(engine);
  const listeners = (calls: ReadonlyArray<readonly unknown[]>) =>
    calls.filter(([type]) => type === "visibilitychange").map(([, listener]) => listener);
  expect(listeners(add.mock.calls)).not.toHaveLength(0);
  viewer.ui.serve({ state: "ended", replayUntilMs: 1 });
  await advance(2_000);
  expect(viewer.ui.attribute("data-live-watch-state")).toBe("expired");
  for (const listener of listeners(add.mock.calls)) expect(listeners(remove.mock.calls)).toContain(listener);
});

test("an unnamed live host keeps a link to their profile without showing a picture on a phone", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  const communityId = "0x" + "1".repeat(64);
  const authorId = "0x" + "8".repeat(64);
  const avatarRef = `/api/public/authors/${authorId}/media/avatar/${"a".repeat(64)}.png`;
  const navigated: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/public/authors?ids=")) {
      return Response.json({
        schema: "pirate.community-profile-list/1",
        communityId,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId,
            authorId,
            revision: 1,
            displayName: null,
            bio: null,
            avatarRef,
            coverRef: null,
          },
        ],
      });
    }
    return Response.json({
      broadcast: {
        schema: "pirate.community-live-broadcast/1",
        communityId,
        postId: firstPost,
        slug: "unnamed-host-live",
        title: "Watch unnamed host",
        authorId,
        state: "live",
        startedAtMs: Date.now() - 10_000,
        replayUntilMs: Number.MAX_SAFE_INTEGER,
        playlistPath: "live.m3u8",
      },
    });
  }));
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => <LiveWatchPage postId={firstPost} onNavigate={(href) => navigated.push(href)} />,
    host,
  );
  await advance();
  await advance();
  const link = host.querySelector<HTMLAnchorElement>("[data-live-host] a");
  expect(link).not.toBeNull();
  expect(link!.textContent).toMatch(/^User [0-9A-Z]{6}$/);
  expect(link!.getAttribute("href")).toBe(`/#profile-${authorId}`);
  expect(host.querySelector(`img[src="${avatarRef}"]`)).toBeNull();
  link!.click();
  expect(navigated).toEqual([`/#profile-${authorId}`]);
});
