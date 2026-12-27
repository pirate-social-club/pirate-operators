// The host can miss an interrupted live after a failed initial read, get stuck
// on Resume when it expires during a write, or have an older read restore a
// stale revision and start a second poll. Leaving setup must stop retries.
import { render } from "@solidjs/web";
import { flush, onCleanup } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { hostChat } from "../src/live/live-chat-client.ts";
import { LiveUploadRejected } from "../src/media/live-client.ts";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "../src/media/live-broadcast.tsx";
import { Toaster, toast } from "../src/design-system.ts";
import { liveClient } from "../src/media/live-client.ts";
import { browserLivePorts } from "../src/media/live-host-ports.ts";
import type { LiveCaptureSession } from "../src/media/live-capture.ts";
import type { ActiveLiveHost, LiveBroadcastView, LiveSetupView } from "../../../packages/community/live.ts";

const interrupted = { id: "returning", title: "Studio", revision: 17, interrupted: true };
const unavailable = async (): Promise<never> => { throw new Error("unavailable"); };
let dispose: (() => void) | undefined;
function unmount() {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
}
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The camera opens only after this. */
async function giveTitle(host: HTMLElement) {
  const title = await vi.waitFor(() => {
    flush();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Live title"]');
    expect(input).toBeTruthy();
    return input!;
  });
  title.value = "Studio";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  [...host.querySelectorAll("button")].find(row => row.textContent?.trim() === "Continue")!.click();
  flush();
}

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

async function preview(
  active: NonNullable<LiveBroadcastPorts["active"]>,
  resume: NonNullable<LiveBroadcastPorts["resume"]> = unavailable,
  checkCapture?: LiveBroadcastPorts["checkCapture"],
  openPreview: LiveBroadcastPorts["openPreview"] = async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream,
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const host = document.body.appendChild(document.createElement("div"));
  const ports: LiveBroadcastPorts = {
    active, resume, checkCapture, openPreview,
    createSetup: unavailable, goLive: unavailable, readBroadcast: unavailable,
    endBroadcast: unavailable, uploadFile: unavailable, startCapture: unavailable,
  };
  dispose = render(() => <LiveBroadcastFlow ports={ports} onClose={() => {}} />, host);
  await advance();
  return {
    host,
    title: () => host.querySelector<HTMLInputElement>('input[aria-label="Live title"]'),
    button: (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === label),
  };
}

test("expiry during a rejected resume restores a usable Go live form", async () => {
  let expire!: (value: null) => void;
  const poll = new Promise<null>(resolve => { expire = resolve; });
  let rejectResume!: (reason: Error) => void;
  const pending = new Promise<LiveBroadcastView>((_, reject) => { rejectResume = reject; });
  const active = vi.fn<() => Promise<ActiveLiveHost | null>>()
    .mockResolvedValueOnce(interrupted).mockReturnValueOnce(poll).mockResolvedValue(null);
  const resume = vi.fn(() => pending);
  const ui = await preview(active, resume);
  await advance(2_000);
  ui.button("Resume live")!.click();
  expect(resume).toHaveBeenCalledWith(interrupted);
  expire(null);
  await advance();
  expect(ui.title()).toBeNull();
  rejectResume(new Error("live_capture_expired"));
  await advance();
  expect(ui.button("Resume live")).toBeUndefined();
  const title = ui.title()!;
  title.value = "Next session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  // The camera of the live that ended is off until this one has a title.
  expect(ui.host.querySelector("video")).toBeNull();
  ui.button("Continue")!.click();
  await advance();
  expect(ui.button("Go live")?.disabled).toBe(false);
  await advance(6_000);
  expect(active).toHaveBeenCalledTimes(3);
});

test("failed reads retry, preserving a known host until confirmed expiry", async () => {
  const active = vi.fn<() => Promise<ActiveLiveHost | null>>()
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(interrupted)
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
  const ui = await preview(active);
  await advance(2_000);
  expect(ui.button("Resume live")?.disabled).toBe(false);
  await advance(2_000);
  expect(ui.host.textContent).toContain(interrupted.title);
  await advance(2_000);
  expect(ui.title()).toBeTruthy();
  await advance(6_000);
  expect(active).toHaveBeenCalledTimes(4);
});

test("a late pre-resume read cannot replace a newer host or fork polling", async () => {
  let finish!: (value: ActiveLiveHost) => void;
  const stale = new Promise<ActiveLiveHost>(resolve => { finish = resolve; });
  const current = { ...interrupted, revision: 18, interrupted: false };
  const active = vi.fn<() => Promise<ActiveLiveHost | null>>()
    .mockResolvedValueOnce(interrupted).mockReturnValueOnce(stale).mockResolvedValue(current);
  const ui = await preview(active);
  await advance(2_000);
  ui.button("Resume live")!.click();
  await advance();
  finish(interrupted);
  await advance();
  expect(ui.host.textContent).toContain("Broadcasting on another page.");
  expect(ui.button("Resume live")?.disabled).toBe(true);
  await advance(2_000);
  expect(active).toHaveBeenCalledTimes(4);
  dispose!();
  dispose = undefined;
  await advance(6_000);
  expect(active).toHaveBeenCalledTimes(4);
});

test("a reloaded live is being checked until the server can tell, and only then is on another page", async () => {
  const on = { ...interrupted, interrupted: false };
  let current: ActiveLiveHost = on;
  const ui = await preview(async () => current);
  await advance(10_000);
  expect(ui.host.textContent).toContain("Checking your live.");
  expect(ui.host.textContent).not.toContain("another page");
  current = interrupted;
  await advance(2_000);
  expect(ui.button("Resume live")?.disabled).toBe(false);
  // A page that goes on sending is another page.
  current = on;
  await advance(2_000);
  expect(ui.host.textContent).toContain("Checking your live.");
  await advance(12_000);
  expect(ui.host.textContent).toContain("Broadcasting on another page.");
});

test("a failed resume names the other page only when the server does", async () => {
  for (const [failure, line] of [
    [new Error("live_capture_changed"), "Check your other page."],
    [new Error("live_capture_expired"), "The live has ended."],
    [new TypeError("Failed to fetch"), "Check your connection, then try again."],
    [new Error("live_service_unavailable"), "Check your connection, then try again."],
    [new Error("rate_limited"), "Try again in a moment."],
  ] as const) {
    const ui = await preview(async () => interrupted, async () => { throw failure; });
    ui.button("Resume live")!.click();
    await advance();
    expect(ui.host.textContent).toContain("Couldn’t resume");
    expect(ui.host.textContent).toContain(line);
    unmount();
  }
});

test("a resume that met a late pulse or unsettled files of the page before is tried again", async () => {
  for (const code of ["live_capture_changed", "live_resume_unavailable", "live_resume_pending"]) {
    let current = interrupted;
    const resume = vi.fn(async (host: ActiveLiveHost): Promise<never> => {
      if (host.revision !== interrupted.revision + 1) {
        current = { ...interrupted, revision: interrupted.revision + 1 };
        throw new Error(code);
      }
      return new Promise<never>(() => {});
    });
    const ui = await preview(async () => current, resume);
    ui.button("Resume live")!.click();
    await advance(1_000);
    expect(resume.mock.calls.map(([host]) => host.revision)).toEqual([interrupted.revision, interrupted.revision + 1]);
    expect(ui.host.textContent).not.toContain("Couldn’t resume");
    unmount();
  }
});

test("a late pulse of the page before delays resume, and another page that goes on refuses it", async () => {
  let current: ActiveLiveHost = interrupted;
  const resume = vi.fn(async (host: ActiveLiveHost): Promise<never> => {
    if (host.revision === 9_001) return new Promise<never>(() => {});
    current = { ...interrupted, revision: 9_001, interrupted: false };
    throw new Error("live_capture_changed");
  });
  const ui = await preview(async () => current, resume);
  ui.button("Resume live")!.click();
  await advance(5_000);
  expect(ui.host.textContent).not.toContain("Couldn’t resume");
  expect(resume).toHaveBeenCalledTimes(1);
  current = { ...current, interrupted: true };
  await advance(1_000);
  expect(resume).toHaveBeenCalledTimes(2);
  unmount();
  current = interrupted;
  const other = await preview(async () => current, resume);
  other.button("Resume live")!.click();
  await advance();
  current = { ...current, revision: 9_002 };
  await advance(1_000);
  expect(other.host.textContent).toContain("Check your other page.");
});

test("a resume that stays refused says so, and one whose live has ended says that", async () => {
  const refuse = async () => { throw new Error("live_resume_unavailable"); };
  const ui = await preview(async () => interrupted, refuse);
  ui.button("Resume live")!.click();
  await advance(35_000);
  expect(ui.host.textContent).toContain("Try again in a moment.");
  unmount();
  let over = false;
  const ended = await preview(async () => over ? null : interrupted, async () => { over = true; return refuse(); });
  ended.button("Resume live")!.click();
  await advance(1_000);
  expect(ended.host.textContent).toContain("The live has ended.");
});

test("a rejected resume replaces a scheduled poll with one fresh check", async () => {
  const active = vi.fn(async () => interrupted);
  const ui = await preview(active);
  await advance(1_000);
  ui.button("Resume live")!.click();
  await advance();
  expect(active).toHaveBeenCalledTimes(2);
  await advance(2_000);
  expect(active).toHaveBeenCalledTimes(3);
});

test("a failed new start discovers an existing host despite a late empty read", async () => {
  let finish!: (value: null) => void;
  const second = new Promise<null>(resolve => { finish = resolve; });
  const active = vi.fn<() => Promise<ActiveLiveHost | null>>()
    .mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(second).mockResolvedValue(interrupted);
  const ui = await preview(active);
  const title = ui.title()!;
  title.value = "Next session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  ui.button("Continue")!.click();
  await advance(2_000);
  ui.button("Go live")!.click();
  await advance();
  expect(ui.button("Resume live")?.disabled).toBe(false);
  finish(null);
  await advance();
  expect(ui.button("Resume live")?.disabled).toBe(false);
});

test("the title comes before the camera, and a live to go back to needs neither", async () => {
  let answer!: (value: ActiveLiveHost | null) => void;
  const openPreview = vi.fn<LiveBroadcastPorts["openPreview"]>(async () =>
    fakeStream([new FakeTrack("video", "front"), new FakeTrack("audio", "mic")]));
  const open = async () => preview(() => new Promise(resolve => { answer = resolve; }), unavailable, undefined, openPreview);
  const ui = await open();
  // Whether there is a live to go back to is not known yet.
  expect(ui.title()).toBeNull();
  answer(null);
  await advance();
  expect(ui.button("Continue")?.disabled).toBe(true);
  const title = ui.title()!;
  title.value = "Next session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  expect(openPreview).not.toHaveBeenCalled();
  ui.button("Continue")!.click();
  await advance();
  expect(openPreview).toHaveBeenCalledTimes(1);
  expect(ui.title()).toBeNull();
  expect(ui.host.textContent).toContain("Next session");
  unmount();

  const back = await open();
  answer(interrupted);
  await advance();
  expect(back.title()).toBeNull();
  expect(openPreview).toHaveBeenCalledTimes(2);
  expect(back.button("Resume live")?.disabled).toBe(false);
});

class FakeTrack extends EventTarget {
  readonly kind: "video" | "audio";
  readonly id: string;
  readyState: "live" | "ended" = "live";
  enabled = true;
  stopped = false;
  constructor(kind: "video" | "audio", id: string) {
    super();
    this.kind = kind;
    this.id = id;
  }
  stop() {
    this.stopped = true;
    this.readyState = "ended";
  }
  endExternally() {
    this.readyState = "ended";
    this.dispatchEvent(new Event("ended"));
  }
}

function fakeStream(tracks: FakeTrack[]): MediaStream {
  return {
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter(t => t.kind === "video"),
    getAudioTracks: () => tracks.filter(t => t.kind === "audio"),
  } as unknown as MediaStream;
}

const sampleSetup: LiveSetupView = {
  schema: "pirate.community-live/1",
  id: "setup-1",
  communityId: "community-1",
  accountId: "account-1",
  title: "Mobile live",
  replayHours: 72,
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
};

const sampleBroadcast: LiveBroadcastView = {
  schema: "pirate.community-live-broadcast/1",
  id: "broadcast-1",
  setupId: sampleSetup.id,
  communityId: sampleSetup.communityId,
  accountId: sampleSetup.accountId,
  postId: `0x${"1".repeat(64)}`,
  slug: "mobile-live-11111111",
  postPath: "/posts/mobile-live-11111111/",
  title: sampleSetup.title,
  state: "live",
  startedAtMs: 1_000,
  replayUntilMs: 2_000,
  playlistPath: "live.m3u8",
  createdAtMs: 1_000,
  updatedAtMs: 1_000,
};

function stubPhoneViewport() {
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    media: "",
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

const endButton = (within: ParentNode) =>
  [...within.querySelectorAll("button")].find(b => b.textContent?.trim() === "End live");
/** End live asks first, except to try again an end that was chosen before. */
async function pressEnd(host: HTMLElement) {
  endButton(host)!.click();
  await advance();
  const dialog = document.querySelector('[role="dialog"]');
  if (dialog) endButton(dialog)!.click();
}

async function mountMobileLive(overrides: Partial<LiveBroadcastPorts> = {}, initialSetup?: LiveSetupView,
  beforeStart?: (host: HTMLElement) => Promise<void>, start = "Go live", live?: ReturnType<typeof hostChat>) {
  stubPhoneViewport();
  // The page before this one may have said that its live is still open.
  toast.clear();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const frontVideo = new FakeTrack("video", "front");
  const mic = new FakeTrack("audio", "mic");
  const initialStream = fakeStream([frontVideo, mic]);

  const replaceVideoTrack = vi.fn(async (_track: MediaStreamTrack) => {});
  const stopCapture = vi.fn(async () => {});
  const cancelCapture = vi.fn(async () => {});
  let failUpload!: (error: Error) => void;
  const session: LiveCaptureSession = {
    error: new Promise<void>((_, reject) => { failUpload = reject; }),
    uploadedPaths: () => ["live.m3u8"],
    bytesUploaded: () => 0,
    encoderStoppedAtMs: () => undefined,
    stop: stopCapture,
    cancel: cancelCapture,
    replaceVideoTrack,
  };

  const openPreview = vi.fn<LiveBroadcastPorts["openPreview"]>(async () => initialStream);
  const startCapture = vi.fn<LiveBroadcastPorts["startCapture"]>(async () => session);
  const heartbeat = vi.fn<NonNullable<LiveBroadcastPorts["heartbeat"]>>(async () => {});
  const endBroadcast = vi.fn<LiveBroadcastPorts["endBroadcast"]>(async () => ({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 }));

  const ports: LiveBroadcastPorts = {
    openPreview,
    createSetup: async () => sampleSetup,
    goLive: async () => ({ setup: sampleSetup, broadcast: sampleBroadcast }),
    readBroadcast: async () => sampleBroadcast,
    endBroadcast,
    uploadFile: async () => {},
    startCapture,
    heartbeat,
    ...overrides,
  };

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    if (live) onCleanup(live.dispose);
    return <><LiveBroadcastFlow initialSetup={initialSetup} ports={ports} onClose={() => {}}
      chat={live?.chat} onGoLive={live?.onGoLive} /><Toaster /></>;
  }, host);
  await advance();

  if (!initialSetup) {
    const title = host.querySelector<HTMLInputElement>('input[aria-label="Live title"]')!;
    title.value = "Mobile live";
    title.dispatchEvent(new Event("input", { bubbles: true }));
    await advance();
    [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Continue")!.click();
    await advance();
  }
  await beforeStart?.(host);
  const goLiveButton = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === start)!;
  goLiveButton.click();
  await advance();

  return {
    host,
    failUpload,
    goLiveButton,
    frontVideo,
    mic,
    ports,
    openPreview,
    startCapture,
    heartbeat,
    endBroadcast,
    replaceVideoTrack,
    stopCapture,
    cancelCapture,
    video: () => host.querySelector<HTMLVideoElement>("video")!,
    flipButton: () => host.querySelector<HTMLButtonElement>('button[aria-label="Flip camera"]')!,
    micButton: () => host.querySelector<HTMLButtonElement>('button[aria-label*="microphone"]')!,
    endButton: () => endButton(host),
    end: () => pressEnd(host),
  };
}

const unsupported = async () => { throw new Error("live_capture_capability_unavailable"); };

test("an unsupported recorder never creates a setup or starts a broadcast", async () => {
  const createSetup = vi.fn(unavailable);
  const goLive = vi.fn(unavailable);
  const ui = await mountMobileLive({ checkCapture: unsupported, createSetup, goLive });
  expect(ui.host.textContent).toContain("Can’t stream from this browser");
  expect(ui.goLiveButton.isConnected).toBe(false);
  expect(ui.host.textContent).toContain("Close");
  expect(createSetup).not.toHaveBeenCalled();
  expect(goLive).not.toHaveBeenCalled();
  expect(ui.endBroadcast).not.toHaveBeenCalled();
});

test("unsupported capture cannot resume an interrupted broadcast", async () => {
  const resume = vi.fn(unavailable);
  const ui = await preview(async () => interrupted, resume, unsupported);
  ui.button("Resume live")!.click();
  await advance();
  expect(ui.button("Resume live")).toBeUndefined();
  expect(ui.button("Close")).toBeDefined();
  expect(resume).not.toHaveBeenCalled();
});

test("a recorder load failure is retryable and the check follows the selected camera", async () => {
  const checkCapture = vi.fn<NonNullable<LiveBroadcastPorts["checkCapture"]>>()
    .mockRejectedValueOnce(new TypeError("fetch")).mockResolvedValue(undefined);
  const goLive = vi.fn(async () => ({ setup: sampleSetup, broadcast: sampleBroadcast }));
  const rear = new FakeTrack("video", "rear");
  const openPreview = vi.fn<LiveBroadcastPorts["openPreview"]>()
    .mockResolvedValueOnce(fakeStream([new FakeTrack("video", "front"), new FakeTrack("audio", "mic")]))
    .mockResolvedValue(fakeStream([rear]));
  const ui = await mountMobileLive({ checkCapture, goLive, openPreview }, undefined, async (host) => {
    host.querySelector<HTMLButtonElement>('button[aria-label="Flip camera"]')!.click();
    await advance();
  });
  expect(goLive).not.toHaveBeenCalled();
  expect(ui.host.textContent).toContain("Couldn’t go live");
  [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again")!.click();
  await advance();
  expect(checkCapture.mock.calls[1]![0]!.getVideoTracks()[0]).toBe(rear);
  expect(goLive).toHaveBeenCalledTimes(1);
  expect(ui.startCapture).toHaveBeenCalledTimes(1);
});

test("a full server says until when the payment is kept, and the same setup starts once there is room", async () => {
  const startByMs = Date.now() + 3 * 86_400_000;
  const time = (locale: string | []) => new Date(startByMs).toLocaleString(locale, {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  // The server may name neither time nor amount, or the time may have passed. The amount is never too small.
  for (const [lang, named, missing, title, line, again] of [
    ["", startByMs, 160_000_001, "No room for a live",
      `Your payment is kept until about ${time([])}. Free at least 170 MB on the server, then try again.`, "Try again"],
    ["", undefined, undefined, "No room for a live", "Your payment is kept. Make room on the server, then try again.", "Try again"],
    ["", Date.now() - 1, 2_010_000_000, "No room for a live",
      "Your payment is kept. Free at least 2.1 GB on the server, then try again.", "Try again"],
    ["?lang=ar", startByMs, 160_000_001, "لا توجد مساحة للبث المباشر",
      `دفعتك محفوظة حتى ${time("ar")} تقريبًا. وفّر 170 ميغابايت على الأقل على الخادم`, "حاول مرة أخرى"],
  ] as const) {
    history.replaceState(null, "", "/" + lang);
    try {
      let full = true;
      const starts: string[] = [];
      const client = liveClient(() => "csrf", async (path) => {
        starts.push(String(path));
        return full ? Response.json({ error: "live_disk_full", startByMs: named, missingBytes: missing }, { status: 503 })
          : Response.json({ setup: sampleSetup, broadcast: sampleBroadcast }, { status: 201 });
      });
      const ui = await mountMobileLive({ goLive: client.goLive }, sampleSetup, undefined, lang ? "بدء البث" : "Go live");
      expect(ui.host.textContent).toContain(title);
      expect(ui.host.textContent).toContain(line);
      const words = [...ui.host.querySelectorAll("h2")].find(h => h.textContent === title)!;
      expect(words.closest("[dir]")?.getAttribute("dir")).toBe(lang ? "rtl" : "ltr");
      expect(ui.startCapture).not.toHaveBeenCalled();
      full = false;
      [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === again)!.click();
      await advance();
      expect(starts).toHaveLength(2);
      expect(new Set(starts).size).toBe(1);
      expect(ui.startCapture).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      history.replaceState(null, "", "/");
    }
  }
});

test("leaving during a recorder check cannot start a stream", async () => {
  let finish!: () => void;
  const goLive = vi.fn(unavailable);
  await mountMobileLive({ goLive, checkCapture: () => new Promise(resolve => { finish = resolve; }) });
  unmount();
  finish();
  await advance();
  expect(goLive).not.toHaveBeenCalled();
});

test("when End fails the host can retry capture with the same setup", async () => {
  const goLive = vi.fn(async (_id: string) => ({ setup: sampleSetup, broadcast: sampleBroadcast }));
  const ui = await mountMobileLive({ goLive, startCapture: unavailable, endBroadcast: unavailable }, sampleSetup);
  expect(ui.host.textContent).toContain("Couldn’t go live");
  Object.assign(ui.ports, { startCapture: ui.startCapture });
  [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again")!.click();
  await advance();
  expect(goLive.mock.calls).toEqual([[sampleSetup.id], [sampleSetup.id]]);
  expect(ui.startCapture).toHaveBeenCalledTimes(1);
  expect(ui.host.querySelector("[data-live-broadcasting]")).toBeTruthy();
});

test("a confirmed End after capture failed has no replay or retry", async () => {
  const ui = await mountMobileLive({ startCapture: unavailable }, sampleSetup);
  expect(ui.endBroadcast).toHaveBeenCalledTimes(1);
  expect(ui.goLiveButton.isConnected).toBe(false);
  expect(ui.host.textContent).toContain("Close");
  expect(ui.host.textContent).toContain("Don’t pay again");
  expect(ui.host.textContent).not.toMatch(/replay/i);
  expect(ui.host.querySelector("video")).toBeNull();
  expect(ui.frontVideo.stopped).toBe(true);
  expect(ui.mic.stopped).toBe(true);
});

test("a duplicate start returning an ended stream never opens the recorder", async () => {
  const ui = await mountMobileLive({ goLive: async () => ({
    setup: sampleSetup, broadcast: { ...sampleBroadcast, state: "ended", endedAtMs: 2000 },
  }) }, sampleSetup);
  expect(ui.startCapture).not.toHaveBeenCalled();
  expect(ui.host.textContent).toContain("This stream has ended");
  expect(ui.goLiveButton.isConnected).toBe(false);
  expect(ui.host.textContent).toContain("Close");
  expect(ui.endBroadcast).not.toHaveBeenCalled();
});

test("flipping camera while broadcasting swaps video track, keeps mic and recording, cleans up old and extra tracks", async () => {
  const ui = await mountMobileLive();
  expect(ui.startCapture).toHaveBeenCalledTimes(1);

  // Mute microphone before flipping to verify mic state is preserved across flip.
  ui.micButton().click();
  await advance();
  expect(ui.mic.enabled).toBe(false);

  const rearVideo = new FakeTrack("video", "rear");
  const extraAudio = new FakeTrack("audio", "unexpected-mic");
  ui.openPreview.mockResolvedValueOnce(fakeStream([rearVideo, extraAudio]));

  ui.flipButton().click();
  await advance();

  expect(ui.openPreview).toHaveBeenLastCalledWith({ facingMode: "environment", audio: false });
  expect(ui.replaceVideoTrack).toHaveBeenCalledTimes(1);
  expect(ui.replaceVideoTrack).toHaveBeenCalledWith(rearVideo);
  expect(ui.startCapture).toHaveBeenCalledTimes(1);
  expect(ui.endBroadcast).not.toHaveBeenCalled();

  // Old video track and unexpected extra audio track are stopped; original mic stays live and muted.
  expect(ui.frontVideo.stopped).toBe(true);
  expect(extraAudio.stopped).toBe(true);
  expect(ui.mic.stopped).toBe(false);
  expect(ui.mic.enabled).toBe(false);
  expect(rearVideo.stopped).toBe(false);

  // Preview video element shows the new camera with the original mic.
  const activeStream = ui.video().srcObject as unknown as MediaStream;
  expect(activeStream.getVideoTracks()).toEqual([rearVideo]);
  expect(activeStream.getAudioTracks()).toEqual([ui.mic]);

  // No failed heartbeat was sent during the flip, and ending the old track cannot trigger failure.
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);
  ui.frontVideo.endExternally();
  await advance();
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);

  // If the new camera later dies unexpectedly, monitor detects it and reports failure.
  rearVideo.endExternally();
  await advance();
  expect(ui.heartbeat).toHaveBeenCalledWith(sampleBroadcast.id, true);
  expect(ui.host.textContent).toContain("Your camera stopped.");
});

test("flip failure while broadcasting retains previous camera and cleans up abandoned tracks", async () => {
  const ui = await mountMobileLive();

  // Failure 1: openPreview rejects twice -> reopens the first camera and keeps the broadcast live.
  const reopenedFront = new FakeTrack("video", "reopened-front-1");
  ui.openPreview
    .mockRejectedValueOnce(new Error("OverconstrainedError"))
    .mockRejectedValueOnce(new Error("OverconstrainedError"))
    .mockResolvedValueOnce(fakeStream([reopenedFront]));
  ui.flipButton().click();
  await advance();

  expect(ui.frontVideo.stopped).toBe(true);
  expect(reopenedFront.stopped).toBe(false);
  expect(ui.mic.stopped).toBe(false);
  expect(ui.replaceVideoTrack).toHaveBeenCalledWith(reopenedFront);
  expect(ui.host.textContent).toContain("Couldn’t switch camera");

  // Failure 2: openPreview returns streams without usable video tracks -> stray audio is cleaned up and first camera reopens.
  const strayAudio1 = new FakeTrack("audio", "stray-audio-1");
  const strayAudio2 = new FakeTrack("audio", "stray-audio-2");
  const reopenedFront2 = new FakeTrack("video", "reopened-front-2");
  ui.openPreview
    .mockResolvedValueOnce(fakeStream([strayAudio1]))
    .mockResolvedValueOnce(fakeStream([strayAudio2]))
    .mockResolvedValueOnce(fakeStream([reopenedFront2]));
  ui.flipButton().click();
  await advance();
  expect(strayAudio1.stopped).toBe(true);
  expect(strayAudio2.stopped).toBe(true);
  expect(reopenedFront2.stopped).toBe(false);

  // Failure 3: replaceVideoTrack rejects -> newly opened rear video track is stopped, previous camera retained.
  const abandonedRear = new FakeTrack("video", "abandoned-rear");
  ui.openPreview.mockResolvedValueOnce(fakeStream([abandonedRear]));
  ui.replaceVideoTrack.mockRejectedValueOnce(new Error("encoder rejected track"));
  ui.flipButton().click();
  await advance();

  expect(abandonedRear.stopped).toBe(true);
  expect(reopenedFront2.stopped).toBe(false);
  expect(ui.mic.stopped).toBe(false);
  expect((ui.video().srcObject as unknown as MediaStream).getVideoTracks()).toEqual([reopenedFront2]);
  expect(ui.host.textContent).toContain("Couldn’t switch camera");

  // Facing mode stayed "user", so the next retry still asks for "environment".
  const workingRear = new FakeTrack("video", "working-rear");
  ui.openPreview.mockResolvedValueOnce(fakeStream([workingRear]));
  ui.flipButton().click();
  await advance();
  expect(ui.openPreview).toHaveBeenLastCalledWith({ facingMode: "environment", audio: false });
  expect(workingRear.stopped).toBe(false);
  expect(reopenedFront2.stopped).toBe(true);
});

test("in-flight camera flip cleans up opened tracks if broadcast ends or flow unmounts before openPreview resolves", async () => {
  // Case 1: End live while flip is awaiting openPreview.
  const ui1 = await mountMobileLive();
  let resolveFlip1!: (stream: MediaStream) => void;
  ui1.openPreview.mockReturnValueOnce(new Promise<MediaStream>(resolve => { resolveFlip1 = resolve; }));

  ui1.flipButton().click();
  await advance();
  await ui1.end();
  await advance();

  const lateRear1 = new FakeTrack("video", "late-rear-1");
  resolveFlip1(fakeStream([lateRear1]));
  await advance();

  expect(lateRear1.stopped).toBe(true);
  expect(ui1.replaceVideoTrack).not.toHaveBeenCalled();
  expect(ui1.host.querySelector("[data-live-ended]")).toBeTruthy();

  unmount();

  // Case 2: Unmount while flip is awaiting openPreview.
  const ui2 = await mountMobileLive();
  let resolveFlip2!: (stream: MediaStream) => void;
  ui2.openPreview.mockReturnValueOnce(new Promise<MediaStream>(resolve => { resolveFlip2 = resolve; }));

  ui2.flipButton().click();
  await advance();
  unmount();

  const lateRear2 = new FakeTrack("video", "late-rear-2");
  resolveFlip2(fakeStream([lateRear2]));
  await advance();

  expect(lateRear2.stopped).toBe(true);
  expect(ui2.replaceVideoTrack).not.toHaveBeenCalled();
});

test("the host's page tells the server that the microphone is off, and that it is on again", async () => {
  const ui = await mountMobileLive();
  const said = () => ui.heartbeat.mock.calls.at(-1);
  await advance(3_000);
  expect(said()).toEqual([sampleBroadcast.id, false, false]);
  ui.micButton().click();
  await advance(3_000);
  expect(ui.mic.enabled).toBe(false);
  expect(said()).toEqual([sampleBroadcast.id, false, true]);
  ui.micButton().click();
  await advance(3_000);
  expect(ui.mic.enabled).toBe(true);
  expect(said()).toEqual([sampleBroadcast.id, false, false]);
});

test("an upload reporting takeover shuts the camera even if the next heartbeat is offline", async () => {
  const ui = await mountMobileLive({ heartbeat: unavailable });
  ui.failUpload(new Error("live_capture_changed"));
  await advance();
  expect(ui.frontVideo.stopped).toBe(true);
  expect(ui.mic.stopped).toBe(true);
  expect(ui.host.textContent).toContain("Live on another screen");
  expect(ui.endBroadcast).not.toHaveBeenCalled();
});

for (const [answer, shown] of [
  [undefined, "You are live"],
  ["live_capture_changed", "Live on another screen"],
  ["live_capture_expired", "The connection didn’t come back."],
  ["live_broadcast_ended", "This camera stopped"],
] as const) test(`a failed heartbeat shows Reconnecting until the server answers (${answer ?? "success"})`, async () => {
  const ui = await mountMobileLive();
  expect(ui.host.textContent).not.toContain("Reconnecting");
  ui.heartbeat.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
  if (answer) ui.heartbeat.mockRejectedValue(new Error(answer));
  for (let failed = 0; failed < 2; failed++) {
    await advance(3_000);
    expect(ui.host.textContent).toContain("Reconnecting");
    expect(ui.host.textContent).not.toContain("You are live");
    expect(ui.frontVideo.stopped).toBe(false);
  }
  await advance(3_000);
  expect(ui.host.textContent).toContain(shown);
  expect(ui.host.textContent).not.toContain("Reconnecting");
  expect(ui.frontVideo.stopped).toBe(!!answer);
});

test("a late interrupted heartbeat cannot replace an acknowledged End", async () => {
  let rejectHeartbeat!: (failure: Error) => void;
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui = await mountMobileLive({
    endBroadcast: () => new Promise(resolve => { finishEnd = resolve; }),
  });
  ui.heartbeat.mockReturnValueOnce(new Promise((_, reject) => { rejectHeartbeat = reject; }));
  ui.frontVideo.endExternally();
  await advance();
  await ui.end();
  await advance();
  rejectHeartbeat(new Error("live_broadcast_ended"));
  await advance();
  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui.host.textContent).toContain("Live ended");
  expect(ui.host.textContent).not.toContain("This camera stopped");
});

test("a stopped camera removes the live indicator but retains the end action", async () => {
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui = await mountMobileLive();
  ui.endBroadcast.mockReturnValueOnce(new Promise(resolve => { finishEnd = resolve; }));
  ui.frontVideo.endExternally();
  await advance();
  expect(ui.host.textContent).toContain("Your camera stopped.");
  expect(ui.host.textContent).not.toContain("You are live");
  expect(ui.host.textContent).not.toContain("Copy post link");
  expect(ui.heartbeat).toHaveBeenCalledWith(sampleBroadcast.id, true);
  // Neither the camera nor the microphone stays on behind the message.
  expect(ui.host.querySelector("video")).toBeNull();
  expect([ui.frontVideo.stopped, ui.mic.stopped]).toEqual([true, true]);
  await ui.end();
  await advance();
  expect(ui.host.textContent).toContain("Ending live");
  expect(ui.endButton()).toBeUndefined();
  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui.endBroadcast).toHaveBeenCalledTimes(1);
  expect(ui.host.textContent).toContain("may be incomplete");
});

test("End live turns the camera and the microphone off at the press, also when End fails later", async () => {
  const ui = await mountMobileLive();
  const on = () => [!ui.frontVideo.stopped, !ui.mic.stopped];
  let fail!: (failure: Error) => void, recording: boolean[] = [];
  ui.stopCapture.mockImplementationOnce(() => {
    // The recording closes first, so it does not take this for a lost camera.
    recording = on();
    return new Promise((_, reject) => { fail = reject; });
  });
  await ui.end();
  expect(recording).toEqual([true, true]);
  expect(on()).toEqual([false, false]);
  await advance();
  expect(ui.host.textContent).toContain("Ending live");
  fail(new Error("live_upload_timeout"));
  await advance();
  expect(ui.host.textContent).toContain("Couldn’t end live");
  expect(on()).toEqual([false, false]);
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);
});

test("a lost End reply does not turn a completed upload into an incomplete recording", async () => {
  const ui = await mountMobileLive();
  ui.endBroadcast.mockRejectedValueOnce(new Error("timeout"));
  await ui.end();
  await advance();
  expect(ui.host.textContent).toContain("Couldn’t confirm the end");
  expect(ui.host.textContent).toContain("Try End live again");
  expect(ui.host.textContent).not.toContain("You are live");
  await ui.end();
  await advance();
  expect(ui.host.textContent).toContain("Live ended");
  expect(ui.host.textContent).not.toContain("incomplete");
});

test("heartbeat authority loss after a camera flip stops the new camera track", async () => {
  const ui = await mountMobileLive();
  const rearVideo = new FakeTrack("video", "rear-auth");
  ui.openPreview.mockResolvedValueOnce(fakeStream([rearVideo]));

  ui.flipButton().click();
  await advance();
  expect(rearVideo.stopped).toBe(false);

  ui.heartbeat.mockRejectedValueOnce(new Error("live_capture_changed"));
  await advance(3_000);

  expect(rearVideo.stopped).toBe(true);
  expect(ui.mic.stopped).toBe(true);
  expect(ui.cancelCapture).toHaveBeenCalledTimes(1);
});

test("browserLivePorts passes audio: false on camera flip and audio: true by default", async () => {
  const getUserMedia = vi.fn(async () => fakeStream([]));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });

  const ports = browserLivePorts(() => "csrf-token");
  await ports.openPreview({ facingMode: "user" });
  expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({
    audio: true,
    video: expect.objectContaining({ facingMode: "user" }),
  }));

  await ports.openPreview({ facingMode: "environment", audio: false });
  expect(getUserMedia).toHaveBeenLastCalledWith(expect.objectContaining({
    audio: false,
    video: expect.objectContaining({ facingMode: "environment" }),
  }));
});

test("in-flight flip completion or error during End live or after authority loss is suppressed and cleans up tracks", async () => {
  // Case 1: openPreview resolves while endLive is still awaiting endBroadcast (after capture.stop()).
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui1 = await mountMobileLive({
    endBroadcast: vi.fn(() => new Promise<LiveBroadcastView>(resolve => { finishEnd = resolve; })),
  });
  let resolveFlip1!: (stream: MediaStream) => void;
  ui1.openPreview.mockReturnValueOnce(new Promise<MediaStream>(resolve => { resolveFlip1 = resolve; }));
  ui1.replaceVideoTrack.mockRejectedValueOnce(new Error("live_capture_closed"));

  ui1.flipButton().click();
  await advance();
  await ui1.end();
  await advance();

  const lateRear1 = new FakeTrack("video", "late-end-rear");
  resolveFlip1(fakeStream([lateRear1]));
  await advance();

  expect(lateRear1.stopped).toBe(true);
  expect(ui1.replaceVideoTrack).not.toHaveBeenCalled();

  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui1.host.querySelector("[data-live-ended]")).toBeTruthy();
  expect(ui1.host.textContent).not.toContain("Couldn’t switch camera");

  unmount();

  // Case 2: openPreview rejects while endLive is awaiting endBroadcast.
  let finishEnd2!: (view: LiveBroadcastView) => void;
  const ui2 = await mountMobileLive({
    endBroadcast: vi.fn(() => new Promise<LiveBroadcastView>(resolve => { finishEnd2 = resolve; })),
  });
  let rejectFlip2!: (error: Error) => void;
  ui2.openPreview.mockReturnValueOnce(new Promise<MediaStream>((_, reject) => { rejectFlip2 = reject; }));

  ui2.flipButton().click();
  await advance();
  await ui2.end();
  await advance();

  rejectFlip2(new Error("NotReadableError"));
  await advance();
  finishEnd2({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui2.host.querySelector("[data-live-ended]")).toBeTruthy();
  expect(ui2.host.textContent).not.toContain("Couldn’t switch camera");

  unmount();

  // Case 3: Heartbeat authority loss occurs while flip is awaiting openPreview, then openPreview resolves.
  const ui3 = await mountMobileLive();
  let resolveFlip3!: (stream: MediaStream) => void;
  ui3.openPreview.mockReturnValueOnce(new Promise<MediaStream>(resolve => { resolveFlip3 = resolve; }));

  ui3.flipButton().click();
  await advance();

  ui3.heartbeat.mockRejectedValueOnce(new Error("live_capture_changed"));
  await advance(3_000);
  expect(ui3.host.textContent).toContain("Live on another screen");

  const lateRear3 = new FakeTrack("video", "late-auth-rear");
  resolveFlip3(fakeStream([lateRear3]));
  await advance();

  expect(lateRear3.stopped).toBe(true);
  expect(ui3.replaceVideoTrack).not.toHaveBeenCalled();
  expect(ui3.host.textContent).toContain("Live on another screen");
  expect(ui3.host.textContent).not.toContain("Couldn’t switch camera");

  unmount();

  // Case 4: Heartbeat authority loss occurs while replaceVideoTrack is pending and then rejects with live_capture_closed.
  const ui4 = await mountMobileLive();
  const rear4 = new FakeTrack("video", "late-replace-rear");
  ui4.openPreview.mockResolvedValueOnce(fakeStream([rear4]));
  let rejectReplace4!: (error: Error) => void;
  ui4.replaceVideoTrack.mockReturnValueOnce(new Promise<void>((_, reject) => { rejectReplace4 = reject; }));

  ui4.flipButton().click();
  await advance();

  ui4.heartbeat.mockRejectedValueOnce(new Error("live_capture_changed"));
  await advance(3_000);
  expect(ui4.host.textContent).toContain("Live on another screen");

  rejectReplace4(new Error("live_capture_closed"));
  await advance();

  expect(rear4.stopped).toBe(true);
  expect(ui4.host.textContent).toContain("Live on another screen");
  expect(ui4.host.textContent).not.toContain("Couldn’t switch camera");
});

test("flip camera is disabled until the initial preview resolves, preventing concurrent pre-preview pulls", async () => {
  stubPhoneViewport();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  let resolveInitial!: (stream: MediaStream) => void;
  const openPreview = vi.fn<LiveBroadcastPorts["openPreview"]>()
    .mockReturnValueOnce(new Promise<MediaStream>(resolve => { resolveInitial = resolve; }));

  const ports: LiveBroadcastPorts = {
    openPreview,
    createSetup: unavailable,
    goLive: unavailable,
    readBroadcast: unavailable,
    endBroadcast: unavailable,
    uploadFile: unavailable,
    startCapture: unavailable,
  };

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveBroadcastFlow ports={ports} onClose={() => {}} />, host);
  await advance();
  expect(openPreview).not.toHaveBeenCalled();
  await giveTitle(host);
  await advance();

  const flipButton = host.querySelector<HTMLButtonElement>('button[aria-label="Flip camera"]')!;
  expect(flipButton.disabled).toBe(true);
  flipButton.click();
  await advance();
  expect(openPreview).toHaveBeenCalledTimes(1);

  const frontVideo = new FakeTrack("video", "front-initial");
  const mic = new FakeTrack("audio", "mic-initial");
  resolveInitial(fakeStream([frontVideo, mic]));
  await advance();

  expect(flipButton.disabled).toBe(false);
  const rearVideo = new FakeTrack("video", "rear-after-initial");
  openPreview.mockResolvedValueOnce(fakeStream([rearVideo]));
  flipButton.click();
  await advance();

  expect(openPreview).toHaveBeenCalledTimes(2);
  expect(openPreview).toHaveBeenLastCalledWith({ facingMode: "environment", audio: false });
  expect(frontVideo.stopped).toBe(true);
  expect(rearVideo.stopped).toBe(false);
  expect(mic.stopped).toBe(false);
});

// The preview keeps the microphone across a camera switch. Once the stream is
// cleared nothing else holds it, so closing Live would leave it recording.
test("when neither camera can be opened in the preview, the kept microphone is stopped", async () => {
  stubPhoneViewport();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const frontVideo = new FakeTrack("video", "front-preview");
  const mic = new FakeTrack("audio", "mic-preview");
  const openPreview = vi.fn<LiveBroadcastPorts["openPreview"]>()
    .mockResolvedValueOnce(fakeStream([frontVideo, mic]))
    .mockRejectedValue(new Error("NotReadableError"));
  const ports: LiveBroadcastPorts = {
    openPreview,
    createSetup: unavailable,
    goLive: unavailable,
    readBroadcast: unavailable,
    endBroadcast: unavailable,
    uploadFile: unavailable,
    startCapture: unavailable,
  };

  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <LiveBroadcastFlow ports={ports} onClose={() => {}} />, host);
  await advance();
  await giveTitle(host);
  await advance();
  host.querySelector<HTMLButtonElement>('button[aria-label="Flip camera"]')!.click();
  await advance();

  expect(openPreview).toHaveBeenCalledTimes(4); // initial + held attempt + retry + first camera again
  expect(host.textContent).toContain("Camera is off");
  expect(frontVideo.stopped).toBe(true);
  expect(mic.stopped).toBe(true);
});

test("while broadcasting normally, a heartbeat returning live_broadcast_ended during End preserves Live ended", async () => {
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui = await mountMobileLive({
    endBroadcast: vi.fn(() => new Promise<LiveBroadcastView>(resolve => { finishEnd = resolve; })),
  });
  expect(ui.heartbeat).toHaveBeenCalledTimes(1);

  ui.heartbeat.mockRejectedValueOnce(new Error("live_broadcast_ended"));
  await ui.end();
  await advance(3_000);
  expect(ui.heartbeat).toHaveBeenCalledTimes(2);
  expect(ui.host.textContent).not.toContain("This camera stopped");

  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui.host.querySelector("[data-live-ended]")).toBeTruthy();
  expect(ui.host.textContent).toContain("Live ended");
  expect(ui.host.textContent).not.toContain("This camera stopped");
});

test("stop() failure with unacknowledged files skips endBroadcast, keeps heartbeats running, and succeeds on retry", async () => {
  let uploadFn!: (path: string, body: ArrayBuffer) => Promise<void>;
  let uploadShouldFail = true;
  let stopShouldFail = true;
  const uploaded: string[] = [];
  const stop = vi.fn(async () => {
    await uploadFn("segment-1.m4s", new ArrayBuffer(4)).catch(() => undefined);
    if (stopShouldFail) throw new Error("offline");
    uploaded.push("segment-1.m4s");
  });
  const ui = await mountMobileLive({
    uploadFile: vi.fn(async () => {
      if (uploadShouldFail) throw new Error("offline");
    }),
    startCapture: vi.fn(async ({ upload }) => {
      uploadFn = upload;
      return {
        error: new Promise<void>(() => {}),
        uploadedPaths: () => uploaded,
        bytesUploaded: () => 0,
        encoderStoppedAtMs: () => 1_500,
        stop,
        cancel: async () => {},
        replaceVideoTrack: async () => {},
      };
    }),
  });

  const pulsesBefore = ui.heartbeat.mock.calls.length;
  await ui.end();
  await advance();
  expect(ui.endBroadcast).not.toHaveBeenCalled();
  expect(ui.host.textContent).toContain("Couldn’t end live");
  // The recording is closed. Only its files are still needed.
  expect(ui.frontVideo.stopped).toBe(true);

  await advance(3_000);
  expect(ui.heartbeat.mock.calls.length).toBeGreaterThan(pulsesBefore);

  uploadShouldFail = false;
  stopShouldFail = false;
  await ui.end();
  await advance();
  expect(ui.endBroadcast).toHaveBeenCalledTimes(1);
  expect(ui.host.querySelector("[data-live-ended]")).toBeTruthy();
  expect(ui.host.textContent).not.toContain("incomplete");
});

test("only closing live.m3u8 unacknowledged ends with incomplete notice for ordinary host, but blocks End for initialSetup and resumeHost", async () => {
  const runCase = async (mode: "ordinary" | "initialSetup" | "resumeHost") => {
    stubPhoneViewport();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const frontVideo = new FakeTrack("video", "front-" + mode);
    const mic = new FakeTrack("audio", "mic-" + mode);
    const initialStream = fakeStream([frontVideo, mic]);
    const uploaded: string[] = [];
    let uploadFn!: (path: string, body: ArrayBuffer) => Promise<void>;
    let rejectPlaylist = false;
    const endBroadcast = vi.fn(async () => ({ ...sampleBroadcast, state: "ended" as const, endedAtMs: 2_000 }));
    const ports: LiveBroadcastPorts = {
      openPreview: async () => initialStream,
      createSetup: async () => sampleSetup,
      goLive: async () => ({ setup: sampleSetup, broadcast: sampleBroadcast }),
      resume: async () => sampleBroadcast,
      readBroadcast: async () => sampleBroadcast,
      endBroadcast,
      heartbeat: vi.fn(async () => {}),
      uploadFile: vi.fn(async (_id, path) => {
        if (rejectPlaylist && path === "live.m3u8") throw new Error("offline");
        uploaded.push(path);
      }),
      startCapture: vi.fn(async ({ upload }) => {
        uploadFn = upload;
        return {
          error: new Promise<void>(() => {}),
          uploadedPaths: () => uploaded,
          bytesUploaded: () => uploaded.length * 4,
          encoderStoppedAtMs: () => 1_500,
          stop: async () => {
            rejectPlaylist = true;
            await uploadFn("live.m3u8", new ArrayBuffer(4));
          },
          cancel: async () => {},
          replaceVideoTrack: async () => {},
        };
      }),
    };
    const host = document.body.appendChild(document.createElement("div"));
    dispose = render(() => (
      <LiveBroadcastFlow
        initialSetup={mode === "initialSetup" ? sampleSetup : undefined}
        resumeHost={mode === "resumeHost" ? { id: sampleBroadcast.id, title: sampleSetup.title, revision: 2, interrupted: true } : undefined}
        ports={ports}
        onClose={() => {}}
      />
    ), host);
    await advance();
    if (mode === "ordinary") {
      const title = host.querySelector<HTMLInputElement>('input[aria-label="Live title"]')!;
      title.value = sampleSetup.title;
      title.dispatchEvent(new Event("input", { bubbles: true }));
      await advance();
      [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Continue")!.click();
      await advance();
    }
    const startLabel = mode === "resumeHost" ? "Resume live" : "Go live";
    [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === startLabel)!.click();
    await advance();

    // Publish an earlier live.m3u8 cleanly, then fail only the closing live.m3u8 inside stop().
    await uploadFn("live.m3u8", new ArrayBuffer(4));
    await pressEnd(host);
    await advance();

    if (mode === "ordinary") {
      expect(endBroadcast).toHaveBeenCalledTimes(1);
      expect(host.querySelector("[data-live-ended]")).toBeTruthy();
      expect(host.textContent).toContain("The end of the recording may be incomplete.");
    } else {
      expect(endBroadcast).not.toHaveBeenCalled();
      expect(host.querySelector("[data-live-ended]")).toBeNull();
      expect(host.textContent).toContain("Couldn’t end live");
    }
    unmount();
  };

  await runCase("ordinary");
  await runCase("initialSetup");
  await runCase("resumeHost");
});

test("ordinary host deliberate End failure followed by clean second stop() and End clears the incomplete notice", async () => {
  const uploaded: string[] = [];
  let uploadFn!: (path: string, body: ArrayBuffer) => Promise<void>;
  let rejectClosing = true;
  const endBroadcast = vi.fn<LiveBroadcastPorts["endBroadcast"]>()
    .mockRejectedValueOnce(new Error("end_503"))
    .mockResolvedValueOnce({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  const ui = await mountMobileLive({
    endBroadcast,
    uploadFile: vi.fn(async (_id, path) => {
      if (rejectClosing && path === "live.m3u8" && uploaded.includes("live.m3u8")) {
        throw new Error("offline");
      }
      uploaded.push(path);
    }),
    startCapture: vi.fn(async ({ upload }) => {
      uploadFn = upload;
      return {
        error: new Promise<void>(() => {}),
        uploadedPaths: () => uploaded,
        bytesUploaded: () => uploaded.length * 4,
        encoderStoppedAtMs: () => 1_500,
        stop: async () => {
          await uploadFn("live.m3u8", new ArrayBuffer(4));
        },
        cancel: async () => {},
        replaceVideoTrack: async () => {},
      };
    }),
  });

  await uploadFn("live.m3u8", new ArrayBuffer(4));
  await ui.end();
  await advance();
  expect(endBroadcast).toHaveBeenCalledTimes(1);
  expect(ui.host.querySelector("[data-live-ended]")).toBeNull();
  expect(ui.host.textContent).toContain("Try End live again");

  rejectClosing = false;
  await ui.end();
  await advance();
  expect(endBroadcast).toHaveBeenCalledTimes(2);
  expect(ui.host.querySelector("[data-live-ended]")).toBeTruthy();
  expect(ui.host.textContent).not.toContain("incomplete");
});

// The server also answers "ended" when nothing was ever published. The post of
// such a stream does not exist, and its storage was not used.
const replayUntilMs = Date.UTC(2027, 0, 5, 12);
const swarmEnd = (publication?: object) => ({
  ...sampleBroadcast, mediaTransport: "swarm", state: "ended", endedAtMs: 2_000, replayUntilMs, ...(publication ? { publication } : {}),
}) as LiveBroadcastView;
const ending = (host: HTMLElement) => ({
  text: host.querySelector("[data-live-ended]")?.textContent ?? "",
  success: !!host.querySelector('[data-live-ended] [role="status"]'),
  post: host.querySelector("[data-live-ended] a")?.getAttribute("href") ?? null,
});

test("a confirmed replay is the only ending with a success mark, its time and the post", async () => {
  const ui = await mountMobileLive({ endBroadcast: async () => swarmEnd({ finalConfirmedAtMs: 3_000 }) });
  await ui.end();
  await advance();
  expect(ending(ui.host)).toMatchObject({ success: true, post: sampleBroadcast.postPath });
  expect(ending(ui.host).text).toContain("The replay stays for 3 days from the start.");
});

test("a stream that was never published ends without a replay or a post", async () => {
  const ui = await mountMobileLive({ endBroadcast: async () => swarmEnd({}) });
  await ui.end();
  await advance();
  expect(ending(ui.host)).toMatchObject({ success: false, post: null });
  expect(ending(ui.host).text).toContain("No replay was saved.");
  expect(ending(ui.host).text).not.toContain("storage");
});

test("a paid stream that was never published starts again with the same storage", async () => {
  const goLive = vi.fn(async () => ({ setup: sampleSetup, broadcast: sampleBroadcast }));
  // Ending stopped the first camera, so starting again opens a new one.
  const openPreview = vi.fn(async () => fakeStream([new FakeTrack("video", "front"), new FakeTrack("audio", "mic")]));
  const ui = await mountMobileLive({ goLive, openPreview, endBroadcast: async () => swarmEnd({}) }, sampleSetup);
  await ui.end();
  await advance();
  expect(ending(ui.host)).toMatchObject({ success: false, post: null });
  expect(ending(ui.host).text).toContain("No replay was saved.");
  expect(ending(ui.host).text).not.toContain("storage");
  const button = (label: string) => [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  button("Start again")!.click();
  await advance();
  expect(openPreview).toHaveBeenCalledTimes(2);
  button("Go live")!.click();
  await advance();
  expect(goLive.mock.calls).toEqual([[sampleSetup.id], [sampleSetup.id]]);
  expect(ui.host.textContent).toContain("You are live");
});

const nextPost = { ...sampleBroadcast, id: "broadcast-2", postId: "0x" + "2".repeat(64) };
const publicChat = (broadcast: LiveBroadcastView) =>
  Response.json({ broadcast, chat: { cursor: "start", reset: true, messages: [] } });

async function mountHostChat(overrides: Partial<LiveBroadcastPorts> = {}) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const live = hostChat({ csrf: () => "token", signIn: vi.fn() });
  const ui = await mountMobileLive({
    openPreview: async () => fakeStream([new FakeTrack("video", "front"), new FakeTrack("audio", "mic")]),
    goLive: vi.fn<LiveBroadcastPorts["goLive"]>()
      .mockResolvedValueOnce({ setup: sampleSetup, broadcast: sampleBroadcast })
      .mockResolvedValue({ setup: sampleSetup, broadcast: nextPost }),
    endBroadcast: async () => swarmEnd({}),
    ...overrides,
  }, sampleSetup, undefined, "Go live", live);
  const field = () => ui.host.querySelector<HTMLInputElement>('input[name="live-chat"]')!;
  const write = (text: string) => {
    field().value = text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
    flush();
  };
  const send = async () => {
    field().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await advance();
  };
  const press = async (label: string) => {
    [...ui.host.querySelectorAll("button")].find(button => button.textContent?.trim() === label)!.click();
    await advance();
  };
  const retry = async () => {
    await ui.end();
    await advance();
    await press("Start again");
    await press("Go live");
  };
  return { ...ui, field, write, send, press, retry };
}

test("host chat stops reading an unpublished post through End and the mounted retry preview", async () => {
  const http = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", http);
  const ui = await mountHostChat();
  expect(http.mock.calls.map(([url]) => url)).toEqual(["/api/public/live/" + sampleBroadcast.postId]);
  await ui.end();
  await advance(6_000);
  expect(ending(ui.host).text).toContain("No replay was saved.");
  const endedReads = http.mock.calls.length;
  await ui.press("Start again");
  await advance(6_000);
  expect(ui.video()).toBeTruthy();
  expect([endedReads, http.mock.calls.length]).toEqual([1, 1]);
  await ui.press("Go live");
  await advance(2_000);
  expect(http.mock.calls.slice(1).map(([url]) => url)).toEqual(Array(2).fill("/api/public/live/" + nextPost.postId));
});

test("host chat ignores a pending public read that arrives after private End", async () => {
  let finish!: (reply: Response) => void;
  const http = vi.fn<typeof fetch>(() => new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", http);
  const ui = await mountHostChat();
  await ui.end();
  await advance();
  await ui.press("Start again");
  finish(publicChat(sampleBroadcast));
  await advance(6_000);
  expect(http).toHaveBeenCalledTimes(1);
});

test("host chat leaves a failed draft on the unpublished post and sends only new text on retry", async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(publicChat(nextPost)).mockResolvedValueOnce(new Response(null, { status: 429 }));
  vi.stubGlobal("fetch", http);
  const ui = await mountHostChat();
  ui.write("Old draft");
  await ui.send();
  expect(ui.host.querySelector("#live-chat-problem")).toBeTruthy();
  await ui.retry();
  expect([ui.field().value, !!ui.host.querySelector("#live-chat-problem")]).toEqual(["", false]);
  expect(http).toHaveBeenCalledTimes(2);
  ui.write("New message");
  await ui.send();
  const writes = http.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(writes.map(([url, init]) => [url, JSON.parse(String(init?.body)).text]))
    .toEqual([["/api/live-chat/" + nextPost.postId, "New message"]]);
});

test("host chat keeps a late send from locking or changing the next post's draft", async () => {
  let finish!: (reply: Response) => void;
  const http = vi.fn<typeof fetch>().mockResolvedValueOnce(publicChat(sampleBroadcast))
    .mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(publicChat(nextPost));
  vi.stubGlobal("fetch", http);
  const ui = await mountHostChat();
  ui.write("First post");
  await ui.send();
  expect(ui.field().readOnly).toBe(true);
  await ui.retry();
  expect(ui.field().readOnly).toBe(false);
  ui.write("Keep this");
  finish(new Response(null, { status: 429 }));
  await advance();
  expect(ui.field().value).toBe("Keep this");
  expect(ui.host.querySelector("#live-chat-problem")).toBeNull();
  expect(http).toHaveBeenCalledTimes(3);
});

async function mountResumableChat() {
  const active = vi.fn<NonNullable<LiveBroadcastPorts["active"]>>(async () => null);
  const ui = await mountHostChat({ active, resume: async () => sampleBroadcast });
  const interrupt = async () => {
    const session = await ui.startCapture.mock.results[0]!.value;
    ui.startCapture.mockResolvedValueOnce({ ...session, error: new Promise<void>(() => {}) });
    active.mockResolvedValue({ ...interrupted, id: sampleBroadcast.id });
    ui.failUpload(new LiveUploadRejected(400));
    await advance();
  };
  const resume = async () => {
    await ui.press("Resume live");
    await ui.press("Resume live");
  };
  return { ...ui, interrupt, resume };
}

test("host chat retains the draft when a new capture resumes the same post", async () => {
  vi.stubGlobal("fetch", async () => publicChat(sampleBroadcast));
  const ui = await mountResumableChat();
  ui.write("Still here");
  await ui.interrupt();
  await ui.resume();
  expect(ui.field().value).toBe("Still here");
});

test.each(["before Resume", "after Resume", "lost"] as const)(
  "host chat keeps one accepted message for an interrupted Send with the reply %s", async timing => {
    const message = { id: "1", authorId: "host", name: "host.example", isHost: true, text: "Still live" };
    const accepted = { cursor: "a.1", reset: true, messages: [message] };
    let deliver!: (response: Response) => void, lose!: (error: Error) => void;
    const pending = new Promise<Response>((resolve, reject) => { deliver = resolve; lose = reject; });
    // The service has already appended the message when the segment fails.
    const http = vi.fn<typeof fetch>().mockResolvedValueOnce(publicChat(sampleBroadcast))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(Response.json({ broadcast: sampleBroadcast, chat: accepted }))
      .mockResolvedValueOnce(Response.json({ message, chat: { cursor: "a.1", reset: false, messages: [] } }));
    vi.stubGlobal("fetch", http);
    const ui = await mountResumableChat();
    ui.write(message.text);
    await ui.send();
    expect(ui.field().readOnly).toBe(true);
    await ui.interrupt();
    expect(ui.host.textContent).toContain("Live stopped");
    await advance(5_000);
    expect(http).toHaveBeenCalledTimes(2);

    const reply = () => deliver(Response.json({ message, chat: accepted }));
    if (timing === "before Resume") reply();
    if (timing === "lost") lose(new Error("reply lost"));
    await advance();
    await ui.resume();
    expect(http).toHaveBeenCalledTimes(3);
    if (timing === "after Resume") {
      expect(ui.field().readOnly).toBe(true);
      reply();
      await advance();
    }
    if (timing === "lost") {
      expect(ui.field().value).toBe(message.text);
      expect(ui.host.querySelector("#live-chat-problem")).toBeTruthy();
      await ui.send();
    }
    const writes = http.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(timing === "lost" ? 2 : 1);
    const ids = writes.map(([, init]) => JSON.parse(String(init?.body)).requestId);
    expect(ids[0]).toBeTruthy();
    expect(new Set(ids).size).toBe(1);
    expect(writes.every(([url]) => url === "/api/live-chat/" + sampleBroadcast.postId)).toBe(true);
    expect([...ui.host.querySelectorAll("[data-live-chat-message] bdi")].map(node => node.textContent)).toEqual([message.text]);
    expect([ui.field().value, ui.field().readOnly, !!ui.host.querySelector("#live-chat-problem")]).toEqual(["", false, false]);
  },
);

test("an End reply that does not say what was published is checked before anything is promised", async () => {
  const readBroadcast = vi.fn<LiveBroadcastPorts["readBroadcast"]>()
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValue(swarmEnd({ finalConfirmedAtMs: 3_000 }));
  const ui = await mountMobileLive({ endBroadcast: async () => swarmEnd(), readBroadcast });
  await ui.end();
  await advance();
  expect(ending(ui.host)).toMatchObject({ success: false, post: null });
  expect(ending(ui.host).text).toContain("Couldn’t check the replay.");
  [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Check again")!.click();
  await advance();
  expect(ending(ui.host)).toMatchObject({ success: true, post: sampleBroadcast.postPath });
});

test("endBroadcast returning endReason grace_expired closes the camera and says the connection was lost", async () => {
  const ui = await mountMobileLive({
    endBroadcast: vi.fn(async () => ({
      ...sampleBroadcast,
      state: "ended" as const,
      endReason: "grace_expired" as const,
      endedAtMs: 2_000,
    })),
  });

  await ui.end();
  await advance();
  expect(ui.frontVideo.stopped).toBe(true);
  expect(ui.mic.stopped).toBe(true);
  expect(ui.host.querySelector("video")).toBeNull();
  expect(ui.host.querySelector("[data-live-ended]")).toBeNull();
  expect(ui.host.textContent).toContain("The connection didn’t come back.");
});

test("broadcasting holds a screen wake lock and releases it when the stream ends", async () => {
  const release = vi.fn(async () => {});
  const request = vi.fn(async () => ({
    released: false,
    release,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: { request },
  });
  try {
    const ui = await mountMobileLive();
    expect(request).toHaveBeenCalledWith("screen");
    expect(release).not.toHaveBeenCalled();

    await ui.end();
    await advance();
    expect(release).toHaveBeenCalledTimes(1);
  } finally {
    delete (navigator as unknown as { wakeLock?: unknown }).wakeLock;
  }
});

test("old video track ending during a camera switch does not interrupt the broadcast", async () => {
  const ui = await mountMobileLive();
  const rearVideo = new FakeTrack("video", "rear-ios");
  ui.openPreview.mockImplementationOnce(async () => {
    // WebKit can end the active camera track as the second camera opens.
    ui.frontVideo.endExternally();
    return fakeStream([rearVideo]);
  });

  ui.flipButton().click();
  await advance();

  expect(ui.replaceVideoTrack).toHaveBeenCalledWith(rearVideo);
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);
  expect(ui.host.textContent).toContain("You are live");
  expect(ui.host.textContent).not.toContain("upload stopped");
});

test("flipping stops the first camera and retries once when the second camera fails while held", async () => {
  const ui = await mountMobileLive();
  const rearVideo = new FakeTrack("video", "rear-after-stop");
  let stoppedBeforeRetry = false;
  ui.openPreview
    .mockRejectedValueOnce(new Error("NotReadableError"))
    .mockImplementationOnce(async () => {
      stoppedBeforeRetry = ui.frontVideo.stopped;
      return fakeStream([rearVideo]);
    });

  ui.flipButton().click();
  await advance();

  expect(stoppedBeforeRetry).toBe(true);
  expect(ui.openPreview).toHaveBeenCalledTimes(3); // initial + held attempt + retry
  expect(ui.openPreview).toHaveBeenLastCalledWith({ facingMode: "environment", audio: false });
  expect(ui.replaceVideoTrack).toHaveBeenCalledWith(rearVideo);
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);
  expect(ui.host.textContent).toContain("You are live");
});

test("when both flip attempts fail, reopening the first camera keeps the broadcast live", async () => {
  const ui = await mountMobileLive();
  const reopenedFront = new FakeTrack("video", "reopened-front");
  ui.openPreview
    .mockRejectedValueOnce(new Error("NotReadableError"))
    .mockRejectedValueOnce(new Error("NotReadableError"))
    .mockResolvedValueOnce(fakeStream([reopenedFront]));

  ui.flipButton().click();
  await advance();

  expect(ui.frontVideo.stopped).toBe(true);
  expect(ui.openPreview).toHaveBeenLastCalledWith({ facingMode: "user", audio: false });
  expect(ui.replaceVideoTrack).toHaveBeenCalledWith(reopenedFront);
  expect(ui.heartbeat.mock.calls.some(([, failed]) => failed)).toBe(false);
  expect(ui.host.textContent).toContain("You are live");
  expect(ui.host.textContent).toContain("Couldn’t switch camera");
});

test("a failed switch stays over the live picture until it is closed or tried again", async () => {
  const ui = await mountMobileLive();
  const message = (device: string) => [...ui.host.querySelectorAll("[role=alert],[role=status],li,div")]
    .some(element => element.textContent?.trim() === `Couldn’t switch ${device}`);
  const front = () => fakeStream([new FakeTrack("video", "front-again")]);
  const refuse = () => ui.openPreview.mockRejectedValueOnce(new Error("busy")).mockRejectedValueOnce(new Error("busy"))
    .mockResolvedValueOnce(front());
  refuse();
  ui.flipButton().click();
  await advance();
  expect(message("camera")).toBe(true);
  await advance(60_000);
  expect(message("camera")).toBe(true);
  ui.host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
  await advance(1_000);
  expect(message("camera")).toBe(false);

  // The next try takes the message away, whatever comes of it.
  refuse();
  ui.flipButton().click();
  await advance();
  expect(message("camera")).toBe(true);
  ui.openPreview.mockResolvedValueOnce(fakeStream([new FakeTrack("video", "rear")]));
  ui.flipButton().click();
  await advance(1_000);
  expect(message("camera")).toBe(false);

  // A microphone that is gone cannot be switched, and its button says so.
  ui.mic.readyState = "ended";
  const label = ui.micButton().getAttribute("aria-label");
  ui.micButton().click();
  await advance();
  expect(message("microphone")).toBe(true);
  expect(ui.micButton().getAttribute("aria-label")).toBe(label);
  await ui.end();
  await advance(1_000);
  expect(message("microphone")).toBe(false);
});

test("only when neither the second camera nor reopening the first succeeds does a flip interrupt the broadcast", async () => {
  const ui = await mountMobileLive();
  ui.openPreview
    .mockRejectedValueOnce(new Error("NotReadableError"))
    .mockRejectedValueOnce(new Error("NotReadableError"))
    .mockRejectedValueOnce(new Error("NotReadableError"));

  ui.flipButton().click();
  await advance();

  expect(ui.frontVideo.stopped).toBe(true);
  expect(ui.heartbeat).toHaveBeenCalledWith(sampleBroadcast.id, true);
  expect(ui.host.textContent).toContain("Your camera stopped.");
});

test("a microphone that stops is named, and the host can leave without a question", async () => {
  const ui = await mountMobileLive();
  const link = document.body.appendChild(document.createElement("a"));
  link.href = "#/songs";
  const press = () => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(press()).toBe(false);
  await advance();
  expect(dialog()?.textContent).toContain("End live?");
  ui.mic.endExternally();
  await advance(1_000);
  expect(ui.host.textContent).toContain("Your microphone stopped.");
  expect(ui.host.textContent).not.toContain("upload stopped");
  // Nothing goes on here any more, so there is nothing to keep going.
  expect(dialog()).toBeNull();
  expect(press()).toBe(true);
});

test("a live whose upload was refused for good offers Resume at once, beside End live", async () => {
  const active = vi.fn<NonNullable<LiveBroadcastPorts["active"]>>(async () => null);
  const resume = vi.fn<NonNullable<LiveBroadcastPorts["resume"]>>(async () => sampleBroadcast);
  // What the stopped capture still had on the way answers only after the Resume.
  let refuseOld!: (error: Error) => void;
  const heartbeat = vi.fn<NonNullable<LiveBroadcastPorts["heartbeat"]>>(async (_id, failed) => {
    if (failed) await new Promise<void>((_, reject) => { refuseOld = reject; });
  });
  const ui = await mountMobileLive({ active, resume, heartbeat }, sampleSetup);
  let cancelFails!: (error: Error) => void;
  ui.cancelCapture.mockImplementationOnce(() => new Promise<void>((_, reject) => { cancelFails = reject; }));
  // Each start of the recorder is a new session with its own outcome.
  let failSecond!: (error: Error) => void;
  const { startCapture } = ui;
  const first = await startCapture.mock.results[0]!.value;
  startCapture.mockResolvedValueOnce({ ...first, error: new Promise<void>((_, reject) => { failSecond = reject; }) });
  // The page switched the first camera off, and a browser then opens a new one.
  const camera = new FakeTrack("video", "again"), mic = new FakeTrack("audio", "mic again");
  ui.openPreview.mockResolvedValueOnce(fakeStream([camera, mic]));
  const phase = () => ui.host.querySelector("[data-live-phase]")?.getAttribute("data-live-phase");
  const button = (label: string) => [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  active.mockResolvedValue({ id: sampleBroadcast.id, title: sampleBroadcast.title, revision: 9, interrupted: true });
  ui.failUpload(new LiveUploadRejected(400));
  await advance();
  expect(ui.host.textContent).toContain("Live stopped");
  expect(ui.endButton()).toBeTruthy();
  button("Resume live")!.click();
  await advance();
  // The camera is open again, and one more press goes on with the same live.
  expect(ui.openPreview).toHaveBeenCalledTimes(2);
  expect(button("Resume live")?.disabled).toBe(false);
  button("Resume live")!.click();
  await advance();
  expect(resume.mock.calls.map(([host]) => [host.id, host.revision])).toEqual([[sampleBroadcast.id, 9]]);
  expect(ui.startCapture).toHaveBeenCalledTimes(2);
  expect(phase()).toBe("broadcasting");
  refuseOld(new Error("live_capture_changed"));
  cancelFails(new Error("live_upload_timeout"));
  await advance(5_000);
  expect(phase()).toBe("broadcasting");
  expect([ui.frontVideo.stopped, camera.stopped, mic.stopped]).toEqual([true, false, false]);
  expect(ui.endBroadcast).not.toHaveBeenCalled();
  // A failure of the new capture still counts.
  failSecond(new LiveUploadRejected(400));
  await advance();
  expect(phase()).toBe("interrupted");
});

test("Resume waits until the server names the stopped live, even with its first playlist taken", async () => {
  const active = vi.fn<NonNullable<LiveBroadcastPorts["active"]>>(async () => null);
  // The capture's first live.m3u8 has its 201, but nothing of it is confirmed.
  const ui = await mountMobileLive({ active, resume: unavailable }, sampleSetup);
  ui.failUpload(new LiveUploadRejected(400));
  await advance(5_000);
  expect(ui.host.textContent).toContain("Live stopped");
  expect(ui.host.textContent).not.toContain("Resume");
  expect(ui.endButton()).toBeTruthy();
  active.mockResolvedValue({ id: "another", title: "Another", revision: 3, interrupted: true });
  await advance(2_000);
  expect(ui.host.textContent).not.toContain("Resume");
  active.mockResolvedValue({ id: sampleBroadcast.id, title: sampleBroadcast.title, revision: 3, interrupted: true });
  await advance(2_000);
  expect(ui.host.textContent).toContain("Resume live");
  expect(ui.endButton()).toBeTruthy();
});

test("a resume that comes too late never offers Go live with the same setup", async () => {
  const active = vi.fn<NonNullable<LiveBroadcastPorts["active"]>>(async () => null);
  const goLive = vi.fn(async () => ({ setup: sampleSetup, broadcast: sampleBroadcast }));
  const ui = await mountMobileLive({ active, resume: unavailable, goLive }, sampleSetup);
  const button = (label: string) => [...ui.host.querySelectorAll("button")].find(b => b.textContent?.trim() === label);
  active.mockResolvedValue({ id: sampleBroadcast.id, title: sampleBroadcast.title, revision: 3, interrupted: true });
  ui.failUpload(new LiveUploadRejected(400));
  await advance();
  active.mockResolvedValue(null);
  button("Resume live")!.click();
  await advance(5_000);
  expect(button("Go live")).toBeUndefined();
  expect(button("Resume live")?.disabled).toBe(true);
  expect(ui.host.textContent).toContain("This live can’t be resumed.");
  expect(goLive).toHaveBeenCalledTimes(1);
});

test("a server that fills up during a live says so and ends it, with nothing left to press", async () => {
  // It stops the upload, or End live finds it full.
  for (const found of ["upload", "end"]) {
    const ui = await mountMobileLive();
    ui.heartbeat.mockClear();
    if (found === "upload") ui.failUpload(new LiveUploadRejected(507));
    else {
      ui.stopCapture.mockRejectedValueOnce(new LiveUploadRejected(507));
      await ui.end();
    }
    await advance();
    expect(ui.endBroadcast).not.toHaveBeenCalled();
    expect(ui.host.textContent).toContain("Live ended");
    expect(ui.host.textContent).toContain("The server has no room for more. What was sent is kept.");
    expect(ui.endButton()).toBeUndefined();
    expect(ui.frontVideo.readyState).toBe("ended");
    expect(ui.cancelCapture).toHaveBeenCalledTimes(1);
    // This is what the server ends the live from.
    expect(ui.heartbeat.mock.calls.map(call => call[1])).toEqual([true]);
    // Nothing is lost by leaving.
    const link = document.body.appendChild(document.createElement("a"));
    link.href = "#/songs";
    expect(link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    unmount();
  }
});

test("unsent files and an end that was chosen are not dropped by leaving", async () => {
  const press = () => {
    const link = document.body.appendChild(document.createElement("a"));
    link.href = "#/songs";
    return link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  };
  const dialog = () => document.querySelector('[role="dialog"]');

  // The upload stopped, or a camera did while a file was still under way.
  for (const lost of ["upload", "camera"] as const) {
    const ui = await mountMobileLive({ uploadFile: async () => { throw new Error("offline"); } });
    const { upload } = ui.startCapture.mock.calls[0]![0];
    await upload("segment-9.m4s", new ArrayBuffer(1)).catch(() => undefined);
    if (lost === "upload") ui.failUpload(new Error("live_upload_timeout"));
    else ui.frontVideo.endExternally();
    await advance();
    expect(ui.host.textContent).toContain(lost === "upload" ? "The upload stopped." : "Your camera stopped.");
    expect(press()).toBe(false);
    await advance();
    expect(dialog()?.textContent).toContain("This sends the rest of the recording.");
    expect(dialog()?.textContent).not.toContain("Keep going");
    expect(ui.cancelCapture).not.toHaveBeenCalled();
    endButton(dialog()!)!.click();
    await advance();
    expect(ui.stopCapture).toHaveBeenCalledTimes(1);
    expect(ui.endBroadcast).toHaveBeenCalledTimes(1);
    unmount();
  }

  // The upload stopped with nothing left to send, and nobody pressed End live.
  const idle = await mountMobileLive();
  idle.failUpload(new Error("live_upload_timeout"));
  await advance();
  expect(press()).toBe(false);
  await advance();
  expect(dialog()?.textContent).toContain("It stops for everyone.");
  expect(dialog()?.textContent).not.toContain("confirmed yet");
  unmount();

  // End live was pressed and its answer got lost.
  const ui = await mountMobileLive();
  ui.endBroadcast.mockRejectedValueOnce(new Error("timeout"));
  await ui.end();
  await advance();
  expect(ui.host.textContent).toContain("Couldn’t confirm the end");
  expect(press()).toBe(false);
  await advance();
  expect(dialog()?.textContent).toContain("The end isn’t confirmed yet.");
  endButton(dialog()!)!.click();
  await advance(1_000);
  expect(ui.host.textContent).toContain("Live ended");
  expect(press()).toBe(true);
});

test("every way out of a live asks first, and is free again once it has ended", async () => {
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui = await mountMobileLive({ endBroadcast: () => new Promise(resolve => { finishEnd = resolve; }) });
  const link = document.body.appendChild(document.createElement("a"));
  link.href = "#/songs";
  const press = () => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(press()).toBe(false);
  await advance();
  expect(dialog()?.textContent).toContain("End live?");
  expect(ui.frontVideo.stopped).toBe(false);
  endButton(dialog()!)!.click();
  await advance(1_000);
  // While it ends the page stays, and there is nothing left to ask.
  expect(ui.host.textContent).toContain("Ending live");
  expect(press()).toBe(false);
  await advance();
  expect(dialog()).toBeNull();
  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui.host.textContent).toContain("Live ended");
  expect(press()).toBe(true);
});

test("End live asks from every state of a live, and Cancel leaves all as it was", async () => {
  const dialog = () => document.querySelector('[role="dialog"]');
  const cancel = () => [...dialog()!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel")!;
  for (const state of ["live", "reconnecting", "upload stopped", "camera stopped"] as const) {
    const ui = await mountMobileLive();
    // Nothing else on the page leaves a live.
    expect(ui.host.querySelector('button[aria-label="Close live setup"]')).toBeNull();
    if (state === "reconnecting") {
      ui.heartbeat.mockRejectedValue(new TypeError("Failed to fetch"));
      await advance(3_000);
      expect(ui.host.textContent).toContain("Reconnecting");
    }
    if (state === "upload stopped") ui.failUpload(new Error("live_upload_timeout"));
    if (state === "camera stopped") ui.frontVideo.endExternally();
    await advance();
    ui.endButton()!.click();
    await advance();
    expect(dialog()?.textContent).toContain("End live?");
    cancel().click();
    await advance(1_000);
    expect(dialog()).toBeNull();
    expect(ui.stopCapture).not.toHaveBeenCalled();
    expect(ui.endBroadcast).not.toHaveBeenCalled();
    await ui.end();
    await advance();
    expect(ui.endBroadcast).toHaveBeenCalledTimes(1);
    expect(ui.host.textContent).toContain("Live ended");
    unmount();
  }
});

/** A site whose answers carry the time that `date` gives, or none. */
function siteWith(startedAtMs: number, date: () => number | undefined) {
  const live = { ...sampleBroadcast, startedAtMs };
  return liveClient(() => "csrf", async (path) => {
    const at = date();
    return Response.json(String(path) === "/api/live/active" ? { active: interrupted } : { setup: sampleSetup, broadcast: live },
      at === undefined ? {} : { headers: { date: new Date(at).toUTCString() } });
  });
}
const runningTime = (host: HTMLElement) => host.querySelector('[role="timer"]')?.textContent?.trim();

test("the running time is the site's, also on a device with a wrong clock and after a resume", async () => {
  const site = Date.UTC(2026, 11, 24, 12);
  // This device is an hour behind the site.
  vi.spyOn(Date, "now").mockReturnValue(site - 3_600_000);
  const first = siteWith(site, () => site);
  const ui = await mountMobileLive({ now: first.now, goLive: first.goLive,
    heartbeat: vi.fn().mockImplementationOnce(first.heartbeat).mockRejectedValue(new TypeError("Failed to fetch")) });
  await advance(500);
  expect(runningTime(ui.host)).toBe("Live 0:00");
  // It goes on while the connection is lost.
  const ticks = vi.spyOn(performance, "now");
  ticks.mockReturnValue(performance.now() + 65_000);
  await advance(3_000);
  expect(ui.host.textContent).toContain("Reconnecting");
  expect(runningTime(ui.host)).toBe("Live 1:05");
  ticks.mockRestore();
  unmount();

  const second = siteWith(site, () => site + 756_000);
  const back = await mountMobileLive({
    now: second.now, heartbeat: vi.fn(second.heartbeat), active: second.active, resume: second.resume,
  }, sampleSetup, undefined, "Resume live");
  await advance(500);
  expect(runningTime(back.host)).toBe("Live 12:36");
  expect(back.host.textContent).not.toContain("Resume within");
});

test("the running time is left out while the site's time is missing or in doubt", async () => {
  const start = Date.UTC(2026, 11, 24, 12);
  let answered: number | undefined;
  const site = siteWith(start, () => answered);
  const ui = await mountMobileLive({ now: site.now, goLive: site.goLive, heartbeat: vi.fn(site.heartbeat) });
  await advance(500);
  // One answer each time: the page asks every 3 seconds, and the clock is read half a second later.
  const beat = async (at: number | undefined) => {
    answered = at;
    await advance(2_500);
    await advance(500);
    return runningTime(ui.host);
  };
  expect(await beat(undefined)).toBe("Live");
  // One answer alone proves nothing.
  expect(await beat(start + 60_000)).toBe("Live");
  expect(await beat(start + 60_000)).toBe("Live 1:00");
  // A single answer from the future is not believed, and the right one comes back.
  expect(await beat(start + 86_400_000)).toBe("Live");
  expect(await beat(start + 60_000)).toBe("Live 1:00");
  // The device slept: two answers agree on another time.
  expect(await beat(start + 600_000)).toBe("Live");
  expect(await beat(start + 600_000)).toBe("Live 10:00");
  expect(await beat(undefined)).toBe("Live 10:00");
});

test("the tab asks before it closes for as long as the live is open, and only then", async () => {
  const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  let finishEnd!: (view: LiveBroadcastView) => void;
  const ui = await mountMobileLive({ endBroadcast: () => new Promise(resolve => { finishEnd = resolve; }) }, undefined,
    async () => { expect(asks()).toBe(false); });
  expect(asks()).toBe(true);
  ui.frontVideo.endExternally();
  await advance();
  expect(ui.host.textContent).toContain("Your camera stopped.");
  expect(asks()).toBe(true);
  await ui.end();
  await advance();
  expect(ui.host.textContent).toContain("Ending live");
  expect(asks()).toBe(true);
  finishEnd({ ...sampleBroadcast, state: "ended", endedAtMs: 2_000 });
  await advance();
  expect(ui.host.textContent).toContain("Live ended");
  expect(asks()).toBe(false);
  unmount();

  const left = await mountMobileLive();
  expect(asks()).toBe(true);
  left.heartbeat.mockRejectedValue(new Error("live_capture_expired"));
  await advance(3_000);
  expect(asks()).toBe(false);
});

test("a stopped live and its question learn within seconds that the server ended it", async () => {
  const dialog = () => document.querySelector('[role="dialog"]');
  for (const [answer, title, line] of [
    ["live_capture_expired", "Live ended", "The upload stopped."],
    ["live_broadcast_ended", "Live ended", "Couldn’t check the replay."],
    ["live_capture_changed", "Live on another screen", "You opened it there."],
  ] as const) {
    const ui = await mountMobileLive();
    ui.failUpload(new Error("live_upload_timeout"));
    await advance();
    // A lost connection says nothing about the live.
    ui.heartbeat.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await advance(3_000);
    ui.endButton()!.click();
    await advance();
    expect(dialog()?.textContent).toContain("End live?");
    ui.heartbeat.mockRejectedValue(new Error(answer));
    await advance(3_000);
    await advance(1_000);
    expect(dialog()).toBeNull();
    expect(ui.host.textContent).toContain(title);
    expect(ui.host.textContent).toContain(line);
    expect(ui.endButton()).toBeUndefined();
    const calls = ui.heartbeat.mock.calls.length;
    await advance(10_000);
    expect(ui.heartbeat.mock.calls).toHaveLength(calls);
    unmount();
  }
});

test("after an end whose answer was lost, the page says only what the server knows", async () => {
  const publication = (finalConfirmedAtMs?: number): LiveBroadcastView["publication"] => ({
    mode: "swarm", playback: "direct-gateway", pendingFiles: 0, activeUploads: 0, pendingPlaylistUpdates: 0,
    confirmedFiles: 3, confirmedPlaylistUpdates: 2, confirmedBytes: 9, failedFiles: 0,
    ...(finalConfirmedAtMs ? { finalConfirmedAtMs } : {}),
  });
  const live: LiveBroadcastView = { ...sampleBroadcast, mediaTransport: "swarm" };
  const ended: LiveBroadcastView = { ...live, state: "ended", endedAtMs: 2_000 };
  const lost = async (answer: string, read: LiveBroadcastPorts["readBroadcast"], prepared?: LiveSetupView) => {
    const ui = await mountMobileLive({ readBroadcast: read }, prepared);
    ui.failUpload(new Error("live_upload_timeout"));
    await advance();
    ui.endBroadcast.mockRejectedValue(new TypeError("Failed to fetch"));
    await ui.end();
    await advance();
    expect(ui.host.textContent).toContain("Couldn’t confirm the end");
    ui.heartbeat.mockRejectedValue(new Error(answer));
    await advance(3_000);
    await advance();
    return ui;
  };
  const saved = await lost("live_broadcast_ended", async () => ({ ...ended, publication: publication(2_000) }));
  expect(saved.host.textContent).toContain("The replay stays for 3 days from the start.");
  expect(saved.host.querySelector("a")?.getAttribute("href")).toBe(sampleBroadcast.postPath);
  expect(saved.host.textContent).not.toContain("by itself");
  unmount();

  // The same without an earlier stop, with the heartbeat asking.
  for (const answer of ["lost at once", "still open when the heartbeat sees the end"]) {
    let lose!: () => void;
    const ui = await mountMobileLive({ readBroadcast: async () => ({ ...ended, publication: publication(2_000) }) });
    ui.endBroadcast.mockImplementationOnce(() => new Promise((_, reject) => { lose = () => reject(new TypeError("Failed to fetch")); }));
    await ui.end();
    await advance();
    ui.heartbeat.mockRejectedValue(new Error("live_broadcast_ended"));
    if (answer !== "lost at once") await advance(3_000);
    expect(ui.host.textContent).toContain("Ending live");
    lose();
    await advance();
    expect(ui.host.textContent).not.toContain("This camera stopped");
    await advance(3_000);
    await advance();
    expect(ui.host.textContent).toContain("The replay stays for 3 days from the start.");
    expect(ui.host.querySelector("a")?.getAttribute("href")).toBe(sampleBroadcast.postPath);
    const asked = ui.heartbeat.mock.calls.length;
    await advance(10_000);
    expect(ui.heartbeat.mock.calls).toHaveLength(asked);
    unmount();
  }

  // Nothing was published, so prepared storage can carry a new stream.
  const unused = await lost("live_broadcast_ended", async () => ({ ...ended, publication: publication() }), sampleSetup);
  expect(unused.host.textContent).toContain("No replay was saved.");
  expect(unused.host.textContent).toContain("Start again");
  unmount();

  const unread = await lost("live_broadcast_ended", unavailable);
  expect(unread.host.textContent).toContain("Couldn’t check the replay.");
  expect(unread.host.textContent).not.toContain("by itself");
  unmount();

  // The time is up, but the end that was asked for may still be under way.
  let current = live;
  const late = await lost("live_capture_expired", async () => current);
  expect(late.host.textContent).toContain("Couldn’t confirm the end");
  current = { ...ended, endReason: "grace_expired" };
  await advance(6_000);
  await advance();
  expect(late.host.textContent).toContain("It ended by itself.");
});

test("a stopped live asks more and more slowly while the server does not answer", async () => {
  const ui = await mountMobileLive();
  ui.heartbeat.mockRejectedValue(new TypeError("Failed to fetch"));
  ui.failUpload(new Error("live_upload_timeout"));
  await advance();
  const asked = async (ms: number) => {
    const before = ui.heartbeat.mock.calls.length;
    await advance(ms);
    return ui.heartbeat.mock.calls.length - before;
  };
  expect(await asked(9_000)).toBeGreaterThanOrEqual(2);
  await advance(60_000);
  const slow = await asked(60_000);
  expect(slow).toBeGreaterThanOrEqual(1);
  expect(slow).toBeLessThanOrEqual(2);
  expect(ui.host.textContent).toContain("Live stopped");
  // One answer, and it asks as often as before.
  ui.heartbeat.mockResolvedValue(undefined);
  await advance(30_000);
  expect(await asked(9_000)).toBe(3);
});

test("a stopped live asks at once when the tab or the connection comes back", async () => {
  const online = () => window.dispatchEvent(new Event("online"));
  const tab = () => document.dispatchEvent(new Event("visibilitychange"));
  for (const comeBack of [online, tab]) {
    const ui = await mountMobileLive();
    ui.heartbeat.mockRejectedValue(new TypeError("Failed to fetch"));
    ui.failUpload(new Error("live_upload_timeout"));
    await advance();
    await advance(100_000);
    const before = ui.heartbeat.mock.calls.length;
    // A tab that goes away asks nothing.
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    tab();
    await advance();
    expect(ui.heartbeat.mock.calls).toHaveLength(before);
    visibility.mockReturnValue("visible");
    comeBack();
    await advance();
    expect(ui.heartbeat.mock.calls).toHaveLength(before + 1);
    // The connection needs a moment. It is as patient as at the start.
    await advance(3_000);
    expect(ui.heartbeat.mock.calls).toHaveLength(before + 2);
    ui.heartbeat.mockRejectedValue(new Error("live_capture_expired"));
    comeBack();
    await advance();
    expect(ui.host.textContent).toContain("Live ended");
    const asked = ui.heartbeat.mock.calls.length;
    comeBack();
    await advance(30_000);
    expect(ui.heartbeat.mock.calls).toHaveLength(asked);
    unmount();
  }
});

test("leaving the page of a stopped camera says what is known of the live", async () => {
  const shown = () => document.body.textContent ?? "";
  const toasts = document.body.appendChild(document.createElement("div"));
  const stopToasts = render(() => <Toaster />, toasts);
  const resumable = async () => ({ ...interrupted, id: sampleBroadcast.id });
  try {
    for (const [readBroadcast, active, said] of [
      [async () => sampleBroadcast, resumable, "Your live is still open|Resume within 30 seconds."],
      // Before the first playlist is confirmed there is nothing to resume.
      [async () => sampleBroadcast, async () => null, "Your live is still open|It ends by itself in a minute or two."],
      [unavailable, unavailable, "Your live may still be open|It ends by itself in a minute or two."],
      [async () => ({ ...sampleBroadcast, state: "ended" as const }), async () => null, ""],
    ] as const) {
      let live = false;
      const ui = await mountMobileLive({ readBroadcast, active: async () => live ? active() : null });
      live = true;
      ui.frontVideo.endExternally();
      await advance();
      expect(shown()).not.toContain("still be open");
      expect(shown()).not.toContain("still open");
      dispose!();
      dispose = undefined;
      await advance();
      for (const words of said.split("|")) expect(shown()).toContain(words);
      if (!said) expect(shown()).not.toContain("by itself");
      if (!said.includes("Resume")) expect(shown()).not.toContain("Resume within");
      toast.clear();
      await advance(1_000);
    }

    // After an end there is nothing to say.
    const ended = await mountMobileLive();
    await ended.end();
    await advance();
    dispose!();
    dispose = undefined;
    await advance();
    expect(shown()).not.toContain("still open");
  } finally {
    stopToasts();
  }
});

test("the camera, the question and a failed end are in Arabic when that is asked for", async () => {
  history.replaceState(null, "", "/?lang=ar");
  try {
    const ui = await mountMobileLive({}, sampleSetup, undefined, "بدء البث");
    ui.endBroadcast.mockRejectedValueOnce(new Error("timeout"));
    const surface = ui.host.querySelector("[data-live-broadcast]")!;
    expect([surface.getAttribute("lang"), surface.getAttribute("dir")]).toEqual(["ar", "rtl"]);
    const button = (within: ParentNode, label: string) =>
      [...within.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label);
    button(ui.host, "إيقاف الميكروفون")!.click();
    await advance();
    expect(button(ui.host, "تشغيل الميكروفون")).toBeTruthy();
    button(ui.host, "إنهاء البث")!.click();
    await advance();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("هل تريد إنهاء البث؟");
    expect(button(dialog, "إلغاء")).toBeTruthy();
    button(dialog, "إنهاء البث")!.click();
    await advance();
    expect(ui.host.textContent).toContain("تعذّر تأكيد الإنهاء");
    expect(ui.host.querySelector("section")!.getAttribute("aria-label")).toBe("بث مباشر");
    expect(button(ui.host, "إغلاق إعداد البث")).toBeTruthy();
    expect(button(ui.host, "إنهاء البث")).toBeTruthy();
  } finally {
    unmount();
    history.replaceState(null, "", "/");
  }
});

test("a camera that is missing or in use is not taken for a refusal", async () => {
  for (const [name, heading] of [
    ["NotAllowedError", "Camera is off"],
    ["NotFoundError", "No camera found"],
    ["OverconstrainedError", "No camera found"],
    ["NotReadableError", "Couldn’t start the camera"],
  ] as const) {
    const host = document.body.appendChild(document.createElement("div"));
    const failing: LiveBroadcastPorts = {
      openPreview: async () => { throw new DOMException("no picture", name); },
      createSetup: unavailable, goLive: unavailable, readBroadcast: unavailable,
      endBroadcast: unavailable, uploadFile: unavailable, startCapture: unavailable,
    };
    dispose = render(() => <LiveBroadcastFlow ports={failing} onClose={() => {}} />, host);
    await giveTitle(host);
    await vi.waitFor(() => {
      flush();
      expect(host.textContent).toContain(heading);
    });
    unmount();
  }
});

test("a browser with no camera access says so instead of failing while setup is drawn", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const ports: LiveBroadcastPorts = {
    // With no mediaDevices the call throws at once rather than rejecting.
    openPreview: () => { throw new TypeError("mediaDevices is undefined"); },
    createSetup: unavailable, goLive: unavailable, readBroadcast: unavailable,
    endBroadcast: unavailable, uploadFile: unavailable, startCapture: unavailable,
  };
  dispose = render(() => <LiveBroadcastFlow ports={ports} onClose={() => {}} />, host);
  await giveTitle(host);
  await vi.waitFor(() => {
    flush();
    expect(host.textContent).toContain("Camera is off");
  });
});
