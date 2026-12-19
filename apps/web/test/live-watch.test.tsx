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
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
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
  expect(ui.host.textContent).toContain("Replay unavailable");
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
