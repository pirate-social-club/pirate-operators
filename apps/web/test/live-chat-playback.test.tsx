// What is said now would give away what comes next to somebody whose picture
// stands still or runs late. Typing does not change that, and nothing that was
// typed may be lost or sent by itself.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { LiveChat, LiveChatMessage } from "../src/media/live-chat.tsx";
import { LiveWatchPage } from "../src/media/live-watch.tsx";

const { FakeHls, players } = vi.hoisted(() => {
  type Listener = (event: string, data: unknown) => void;
  const players: FakeHls[] = [];
  class FakeHls {
    static readonly Events = {
      ERROR: "hlsError", LEVEL_UPDATED: "hlsLevelUpdated", DESTROYING: "hlsDestroying", FRAG_BUFFERED: "hlsFragBuffered",
    };
    static isSupported() { return true; }
    readonly config = { maxBufferHole: 0.1 };
    readonly playingDate = null;
    readonly maxLatency = 20;
    readonly listeners = new Map<string, Listener[]>();
    latestLevelDetails: { live: boolean; edge: number; fragments: never[] } | null = null;
    liveSyncPosition: number | null = null;
    constructor() { players.push(this); }
    on(event: string, listener: Listener) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]); }
    emit(event: string, data?: unknown) { for (const listener of this.listeners.get(event) ?? []) listener(event, data); }
    loadSource() {}
    startLoad() {}
    attachMedia() {}
    destroy() { this.emit(FakeHls.Events.DESTROYING); this.listeners.clear(); }
  }
  return { FakeHls, players };
});
vi.mock("hls.js", () => ({ default: FakeHls }));

const postId = "0x" + "a".repeat(64);
let dispose: (() => void) | undefined;
beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  players.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (document as unknown as { visibilityState?: unknown }).visibilityState;
});

/** A viewer 12 seconds behind the edge, as both players hold them, with a chat. */
async function watch(kind: "hls" | "native", resumeEvent: "play" | "playing" = "playing") {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  if (kind === "native") {
    vi.spyOn(FakeHls, "isSupported").mockReturnValue(false);
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  }
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    json: async () => ({ broadcast: { title: "Watch", playlistPath: "live.m3u8", postId, state: "live", replayUntilMs: Number.MAX_SAFE_INTEGER } }),
  })));
  const at = { time: 88, edge: 100 as number | undefined, paused: false, seeking: false };
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    if (!at.paused) return;
    at.paused = false;
    this.dispatchEvent(new Event(resumeEvent));
  });
  const [messages, setMessages] = createSignal<readonly LiveChatMessage[]>([{ id: "1", authorId: "kite", name: "kite.pirate", text: "Hello" }]);
  let answer: ((result: "sent" | "failed") => void) | undefined;
  const send = vi.fn(() => new Promise<"sent" | "failed">((resolve) => { answer = resolve; }));
  const chat: LiveChat = { messages, access: () => "ready", send, signIn: () => {} };
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveWatchPage chat={chat} postId={postId} />, host);
  const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); flush(); };
  await settle();
  const video = host.querySelector("video")!;
  Object.defineProperties(video, {
    // A jump shows its picture only when the player says "seeked".
    currentTime: { configurable: true, get: () => at.time, set: (next: number) => { at.time = next; at.seeking = true; } },
    seeking: { configurable: true, get: () => at.seeking },
    seekable: { configurable: true, get: () => ({ length: at.edge === undefined ? 0 : 1, start: () => 0, end: () => at.edge }) },
    buffered: { configurable: true, get: () => ({ length: 0 }) },
    readyState: { configurable: true, get: () => 4 },
    paused: { configurable: true, get: () => at.paused },
  });
  /** Without a number the player has none: an empty range, or no playlist. */
  const edge = (next?: number) => {
    at.edge = next;
    if (kind !== "hls") return;
    const player = players.at(-1)!;
    player.latestLevelDetails = next === undefined ? null : { live: true, edge: next, fragments: [] };
    player.liveSyncPosition = next === undefined ? null : next - 12;
    if (next !== undefined) player.emit(FakeHls.Events.LEVEL_UPDATED);
  };
  const tell = (...events: string[]) => {
    for (const event of events) {
      if (event === "seeked") at.seeking = false;
      video.dispatchEvent(new Event(event));
    }
    flush();
  };
  edge(100);
  tell("loadeddata", "playing", "timeupdate");
  const field = () => host.querySelector<HTMLInputElement>("input[name=live-chat]");
  const button = (name: string) => [...host.querySelectorAll("button")].find((node) => (node.getAttribute("aria-label") ?? node.textContent?.trim()) === name);
  return {
    at, send, settle, edge, tell, field, button,
    answer: async (result: "sent" | "failed") => { answer!(result); await settle(); },
    log: () => host.querySelector("[role=log]")?.textContent ?? null,
    /** The picture plays on, second by second. */
    play: async (seconds: number) => {
      for (let second = 0; second < seconds; second++) {
        await settle(1_000);
        at.time += 1;
        tell("timeupdate");
      }
    },
    hidden: () => {
      expect(host.querySelector("[role=log]")).toBeNull();
      expect(field()).toBeNull();
      expect(button("Send")).toBeUndefined();
      expect(send).not.toHaveBeenCalled();
    },
    /** The chat is back with what was typed, and nothing went out by itself. */
    back: () => {
      expect(host.querySelector("[role=log]")).not.toBeNull();
      expect(field()!.value).toBe("Is the album out too?");
      expect(button("Send")).toBeDefined();
      expect(send).not.toHaveBeenCalled();
    },
    see: (visibility: DocumentVisibilityState) => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
      document.dispatchEvent(new Event("visibilitychange"));
      flush();
    },
    say: (text: string) => { setMessages((before) => [...before, { id: text, authorId: "tide", name: "tide.pirate", text }]); flush(); },
    write: (text: string) => {
      field()!.focus();
      field()!.value = text;
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
      flush();
      expect(document.activeElement).toBe(field());
    },
  };
}

test.each(["hls", "native"] as const)("a pause hides the chat from somebody who is typing, and Play brings the text back (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  ui.at.paused = true;
  ui.tell("pause");
  ui.say("They play Harbor Lights now");
  expect(ui.log()).toBeNull();
  expect(ui.field()).toBeNull();
  expect(ui.button("Send")).toBeUndefined();
  ui.button("Play")!.click();
  await ui.settle();
  expect(ui.log()).toContain("They play Harbor Lights now");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test("a follower that stands still while the live goes on loses the chat until it has caught up", async () => {
  const ui = await watch("hls");
  ui.write("Is the album out too?");
  // Without data the player reports nothing more: only the page's own reads go on.
  ui.edge(130);
  await ui.settle(2_000);
  ui.say("They play Harbor Lights now");
  expect(ui.log()).toBeNull();
  // hls.js finds its own way back, so the page offers none.
  expect(ui.button("Back to live")).toBeUndefined();
  ui.at.time = 118;
  ui.tell("seeked");
  expect(ui.log()).toContain("They play Harbor Lights now");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test.each(["hls", "native"] as const)("a picture that stands still hides the chat, even while the playlist does not grow either (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  // A short wait is no reason to close somebody's keyboard.
  await ui.settle(6_000);
  expect(document.activeElement).toBe(ui.field());
  await ui.settle(4_000);
  ui.say("They play Harbor Lights now");
  expect(ui.log()).toBeNull();
  expect(ui.button("Back to live")).toBeUndefined();
  ui.edge(105);
  ui.at.time += 1;
  ui.tell("timeupdate");
  expect(ui.log()).toContain("They play Harbor Lights now");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test.each(["hls", "native"] as const)("a read of the page that hangs hides no standstill (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(6_000);
  const read = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", read);
  await ui.settle(4_000);
  ui.say("They play Harbor Lights now");
  expect(ui.log()).toBeNull();
  expect(ui.field()).toBeNull();
  expect(ui.button("Send")).toBeUndefined();
  // The picture goes on, but the playlist is still the old one: it is later than it looks.
  await ui.settle(5_000);
  ui.at.time += 1;
  ui.tell("playing", "timeupdate");
  await ui.settle(2_000);
  expect(ui.log()).toBeNull();
  // One request is on its way, and watching the picture adds none.
  expect(read).toHaveBeenCalledTimes(1);
  ui.edge(118);
  if (kind === "native") {
    ui.tell("timeupdate");
    expect(ui.log()).toBeNull();
    ui.button("Back to live")!.click();
    flush();
    // Asked for, and not on the screen yet.
    expect(ui.log()).toBeNull();
  } else ui.at.time = 106;
  ui.tell("seeked", "timeupdate");
  expect(ui.log()).toContain("They play Harbor Lights now");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test.each(["hls", "native"] as const)("a playlist that moved once and then stopped does not vouch for a picture that goes on (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  const hidden = () => {
    expect(ui.log()).toBeNull();
    expect(ui.field()).toBeNull();
    expect(ui.button("Send")).toBeUndefined();
  };
  await ui.settle(2_000);
  ui.edge(106);
  await ui.settle(13_000);
  ui.say("They play Harbor Lights now");
  hidden();
  // What was loaded before plays on. It looks 17 seconds late and is 30.
  ui.at.time = 89;
  ui.tell("playing", "timeupdate");
  hidden();
  for (let second = 0; second < 6; second++) {
    // hls.js corrects the edge by a hair as it reads pieces. That is no news.
    ui.edge(106 + second / 100);
    await ui.settle(1_000);
    ui.at.time += 1;
    ui.tell("timeupdate");
    hidden();
  }
  // A new playlist alone is not enough either: the picture has to catch up.
  ui.edge(121);
  ui.tell("timeupdate");
  hidden();
  ui.at.time = 109;
  ui.tell("seeked", "timeupdate");
  expect(ui.log()).toContain("They play Harbor Lights now");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test.each(["hls", "native"] as const)("a new playlist does not bring the chat back over a picture that stands (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(7_000);
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  await ui.settle(2_900);
  ui.hidden();
  ui.edge(106);
  ui.say("They play Harbor Lights now");
  for (let sample = 0; sample < 3; sample++) {
    await ui.settle(100);
    ui.tell("timeupdate");
    ui.hidden();
  }
  // hls.js nudges a stuck picture by up to 0.6 seconds. That is not playing on.
  for (const nudge of [0.1, 0.2, 0.3]) {
    ui.at.time += nudge;
    ui.tell("seeking", "seeked", "timeupdate");
    ui.hidden();
  }
  // The playlist stops again before the picture plays on, so it looks 17 seconds late and is 28.
  await ui.settle(10_000);
  await ui.play(1);
  ui.hidden();
  ui.edge(112);
  ui.at.time = 100;
  ui.tell("seeking", "seeked", "timeupdate");
  ui.back();
  expect(ui.log()).toContain("They play Harbor Lights now");
});

test.each([
  ["hls", "playlist"], ["hls", "picture"], ["native", "playlist"], ["native", "picture"],
] as const)("the chat comes back when both have moved, in either order (%s, %s first)", async (kind, first) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.hidden();
  const steps = { playlist: () => ui.edge(103), picture: () => { ui.at.time += 1; } };
  steps[first]();
  ui.tell("timeupdate");
  ui.hidden();
  steps[first === "playlist" ? "picture" : "playlist"]();
  ui.tell("timeupdate");
  await ui.play(1);
  ui.back();
});

test.each(["hls", "native"] as const)("a playlist that moves a little does not hide that the picture stands (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(6_000);
  ui.edge(103);
  await ui.settle(3_000);
  ui.hidden();
});

test.each(["hls", "native"] as const)("an older playlist and then the same one again are no news (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.edge(94);
  ui.tell("timeupdate");
  ui.edge(100);
  await ui.play(4);
  ui.hidden();
  ui.edge(112);
  ui.at.time = 100;
  ui.tell("seeking", "seeked", "timeupdate");
  ui.back();
});

test.each(["hls", "native"] as const)("a player that starts to count anew gets the chat back with its next playlist (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.edge(40);
  ui.at.time = 28;
  ui.tell("seeking", "seeked", "timeupdate");
  await ui.play(2);
  ui.hidden();
  ui.edge(46);
  await ui.play(1);
  ui.back();
});

test.each(["hls", "native"] as const)("a jump back is no recovery (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.edge(103);
  ui.at.time = 86;
  ui.tell("seeking", "seeked", "timeupdate");
  ui.hidden();
  await ui.play(1);
  ui.back();
});

test.each(["hls", "native"] as const)("a nudge cannot use the fraction played before a stall (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(700);
  ui.at.time = 88.70;
  ui.tell("timeupdate");
  await ui.settle(9_300);
  ui.hidden();
  await ui.settle(1_000);
  ui.edge(106);
  ui.tell("timeupdate");
  ui.hidden();
  // Only these tiny jumps happened after the stall.
  for (const position of [88.80, 89, 89.30]) {
    await ui.settle(100);
    ui.at.time = position;
    ui.tell("seeked", "timeupdate");
    ui.hidden();
  }
  await ui.play(1);
  ui.back();
});

test.each([
  ["hls", 88], ["native", 88], ["hls", 89.5], ["native", 89.5],
] as const)("rewinding during recovery needs fresh forward play (%s to %s)", async (kind, target) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.hidden();
  ui.at.time = 89;
  ui.tell("timeupdate");
  await ui.settle(1_000);
  ui.edge(106);
  ui.tell("timeupdate");
  ui.hidden();
  if (target > 89) {
    // A short reversal between two samples of normal playback.
    ui.at.time = 89.65;
    ui.tell("timeupdate");
    ui.hidden();
  }
  await ui.settle(100);
  ui.at.time = target;
  ui.tell("seeked", "timeupdate");
  ui.hidden();
  ui.at.time += 0.3;
  ui.tell("seeked", "timeupdate");
  ui.hidden();
  await ui.play(1);
  ui.back();
});

test.each(["hls", "native"] as const)("a nudge after a second stall cannot finish an earlier advance (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  const read = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", read);
  await ui.settle(8_000);
  ui.hidden();
  await ui.settle(700);
  ui.at.time = 88.70;
  ui.tell("timeupdate");
  await ui.settle(4_300);
  ui.edge(106);
  ui.tell("timeupdate");
  ui.hidden();
  await ui.settle(100);
  ui.at.time = 88.80;
  ui.tell("seeked", "timeupdate");
  ui.hidden();
  // Ordinary short time updates still add up, even across a timer tick.
  for (let step = 1; step <= 6; step++) {
    await ui.settle(200);
    ui.at.time += 0.2;
    ui.tell("timeupdate", "timeupdate");
  }
  ui.back();
  expect(read).toHaveBeenCalledTimes(1);
});

test.each([
  ["hls", "play"], ["hls", "playing"], ["native", "play"], ["native", "playing"],
] as const)("Play after a suspended viewer pause waits for catch-up (%s, %s)", async (kind, event) => {
  const ui = await watch(kind, event);
  ui.write("Is the album out too?");
  const read = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal("fetch", read);
  ui.at.paused = true;
  ui.tell("pause");
  await ui.settle(2_100);
  expect(read).toHaveBeenCalledTimes(1);
  ui.see("hidden");
  // No timer, media update or metadata reply while the tab sleeps.
  vi.setSystemTime(Date.now() + 30_000);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_000);
  ui.see("visible");
  expect(ui.at.paused).toBe(true);
  ui.hidden();
  ui.button("Play")!.click();
  await ui.settle();
  expect(ui.at.paused).toBe(false);
  ui.hidden();
  ui.edge(136);
  ui.tell("timeupdate");
  ui.hidden();
  ui.at.time = 124;
  ui.tell("seeked", "timeupdate");
  ui.back();
  expect(read).toHaveBeenCalledTimes(1);
});

test.each(["hls", "native"] as const)("a player that loses its playlist does not lose the delay (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.hidden();
  ui.see("hidden");
  ui.edge(undefined);
  ui.see("visible");
  ui.hidden();
  await ui.settle(4_000);
  ui.tell("playing", "timeupdate");
  ui.hidden();
  // The same playlist again is no news, also with a picture that goes on.
  ui.edge(100);
  await ui.play(4);
  ui.hidden();
  ui.edge(118);
  ui.tell("timeupdate");
  ui.hidden();
  ui.at.time = 106;
  ui.tell("seeking", "seeked", "timeupdate");
  ui.back();
});

test.each(["hls", "native"] as const)("somebody who comes back to a picture that stood meanwhile waits for the live (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  ui.see("hidden");
  // Timers rest while a page is hidden, and the player lets go of its playlist.
  vi.setSystemTime(Date.now() + 30_000);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + 30_000);
  ui.edge(undefined);
  ui.see("visible");
  ui.hidden();
});

test.each(["hls", "native"] as const)("a playlist that is missing for a moment takes nothing from somebody who types (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  const field = ui.field();
  await ui.play(3);
  ui.edge(undefined);
  await ui.play(9);
  ui.edge(112);
  await ui.play(6);
  ui.edge(118);
  await ui.play(6);
  expect(ui.field()).toBe(field);
  expect(document.activeElement).toBe(field);
});

test("a new player for the same live has to show that it is current", async () => {
  const ui = await watch("hls");
  ui.write("Is the album out too?");
  await ui.settle(10_000);
  ui.hidden();
  players[0]!.emit(FakeHls.Events.ERROR, { type: "networkError", details: "manifestLoadError", fatal: true });
  await ui.settle(1_000);
  expect(players).toHaveLength(2);
  // It counts from another start, and its first playlist may be the old one.
  ui.edge(40);
  ui.at.time = 28;
  ui.tell("seeking", "seeked", "playing", "timeupdate");
  await ui.play(2);
  ui.hidden();
  ui.edge(46);
  await ui.play(1);
  ui.back();
});

test.each(["hls", "native"] as const)("a playlist that moves in jumps leaves somebody who types alone (%s)", async (kind) => {
  const ui = await watch(kind);
  ui.write("Is the album out too?");
  const field = ui.field();
  // Up to 11 seconds between two playlists, while the picture plays what it has.
  for (const wait of [6, 11, 3, 9, 6]) {
    for (let second = 0; second < wait; second++) {
      await ui.settle(1_000);
      ui.at.time += 1;
      ui.tell("timeupdate");
    }
    ui.edge(ui.at.edge! + wait);
  }
  expect(ui.field()).toBe(field);
  expect(document.activeElement).toBe(field);
});

test("the picture is still watched while the page's own reads fail", async () => {
  const ui = await watch("hls");
  ui.write("Is the album out too?");
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
  await ui.settle(10_000);
  expect(ui.log()).toBeNull();
  expect(ui.send).not.toHaveBeenCalled();
});

test("a jump that hls.js makes with the new edge leaves the field alone", async () => {
  const ui = await watch("hls");
  ui.write("Is the album out too?");
  const field = ui.field();
  ui.edge(112);
  ui.at.time = 100;
  ui.tell("seeking", "timeupdate", "seeked");
  await ui.settle(2_000);
  expect(ui.field()).toBe(field);
  expect(document.activeElement).toBe(field);
});

test("on the phone's own player the chat goes when it falls behind, and comes back with Back to live", async () => {
  const ui = await watch("native");
  ui.write("Is the album out too?");
  ui.edge(130);
  ui.tell("timeupdate");
  expect(ui.log()).toBeNull();
  ui.button("Back to live")!.click();
  await ui.settle();
  expect(ui.at.time).toBe(118);
  expect(ui.log()).toBeNull();
  ui.tell("seeked");
  expect(ui.field()!.value).toBe("Is the album out too?");
  expect(ui.send).not.toHaveBeenCalled();
});

test.each([["failed", "Is the album out too?"], ["sent", ""]] as const)("an answer that comes while the chat is hidden counts (%s)", async (result, left) => {
  const ui = await watch("native");
  ui.write("Is the album out too?");
  ui.button("Send")!.click();
  await ui.settle();
  expect(ui.send).toHaveBeenCalledTimes(1);
  ui.at.paused = true;
  ui.tell("pause");
  expect(ui.field()).toBeNull();
  await ui.answer(result);
  ui.button("Play")!.click();
  await ui.settle();
  expect(ui.field()!.value).toBe(left);
  expect(ui.button("Send") !== undefined).toBe(left !== "");
  expect(ui.send).toHaveBeenCalledTimes(1);
});
