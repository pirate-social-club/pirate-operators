// The host can miss an interrupted live after a failed initial read, get stuck
// on Resume when it expires during a write, or have an older read restore a
// stale revision and start a second poll. Leaving setup must stop retries.
import { render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "../src/media/live-broadcast.tsx";
import type { ActiveLiveHost, LiveBroadcastView } from "../../../packages/community/live.ts";

const interrupted = { id: "returning", title: "Studio", revision: 17, interrupted: true };
const unavailable = async (): Promise<never> => { throw new Error("unavailable"); };
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function advance(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  flush();
}

async function preview(
  active: NonNullable<LiveBroadcastPorts["active"]>,
  resume: NonNullable<LiveBroadcastPorts["resume"]> = unavailable,
) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const host = document.body.appendChild(document.createElement("div"));
  const ports: LiveBroadcastPorts = {
    active, resume,
    openPreview: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream,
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

test("a failed new start discovers an existing host despite a late empty first read", async () => {
  let finish!: (value: null) => void;
  const initial = new Promise<null>(resolve => { finish = resolve; });
  const active = vi.fn<() => Promise<ActiveLiveHost | null>>()
    .mockReturnValueOnce(initial).mockResolvedValue(interrupted);
  const ui = await preview(active);
  const title = ui.title()!;
  title.value = "Next session";
  title.dispatchEvent(new Event("input", { bubbles: true }));
  await advance();
  ui.button("Go live")!.click();
  await advance();
  expect(ui.button("Resume live")?.disabled).toBe(false);
  finish(null);
  await advance();
  expect(ui.button("Resume live")?.disabled).toBe(false);
});
