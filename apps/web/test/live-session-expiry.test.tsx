// Go live session expiry guard: prompts fresh sign-in before paying or starting
// when remaining session time is below LIVE_MIN_SESSION_MS, while leaving an
// already-running Live untouched.
import { render, type JSX } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import { LIVE_MIN_SESSION_MS } from "../../../packages/community/live.ts";
import { LiveBroadcastMount } from "../src/live/live-broadcast-mount.tsx";
import { LiveBroadcastFlow, type LiveBroadcastPorts } from "../src/media/live-broadcast.tsx";

const payer = "0x" + "2".repeat(40);
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(view: () => JSX.Element) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(view, host);
  const button = (label: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  return {
    host,
    button,
    async see(check: () => unknown) {
      await vi.waitFor(() => {
        flush();
        expect(check()).toBeTruthy();
      });
    },
  };
}

test("paid host with expiring session is asked to sign in again before anything is paid", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    calls.push(path);
    if (path === "/api/live/active") return Response.json({ active: null });
    if (path === "/api/live/reserved-setup") return Response.json({ setupId: null });
    throw new Error("unexpected request " + path);
  }));
  const signIn = vi.fn();
  const page = mount(() => (
    <LiveBroadcastMount
      csrf={() => "fixture-csrf"}
      host={{ mossAddress: payer, livePaid: true, expiresAt: Date.now() + LIVE_MIN_SESSION_MS - 60_000 }}
      signIn={signIn}
      onClose={() => {}}
    />
  ));
  await page.see(() => page.button("Sign in"));
  expect(page.host.textContent).toContain("Sign in again");
  expect(page.host.querySelector("input[maxlength]")).toBeNull();
  expect(calls.includes("/api/live/setup")).toBe(false);
  page.button("Sign in")!.click();
  expect(signIn).toHaveBeenCalledTimes(1);
});

test("paid host receiving 401 live_session_expiring from setup is asked to sign in instead of storage error", async () => {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === "/api/live/active") return Response.json({ active: null });
    if (path === "/api/live/reserved-setup") return Response.json({ setupId: null });
    if (path === "/api/live/setup") return Response.json({ error: "live_session_expiring" }, { status: 401 });
    throw new Error("unexpected request " + path);
  }));
  const signIn = vi.fn();
  const page = mount(() => (
    <LiveBroadcastMount
      csrf={() => "fixture-csrf"}
      host={{ mossAddress: payer, livePaid: true }}
      signIn={signIn}
      onClose={() => {}}
    />
  ));
  const title = () => page.host.querySelector<HTMLInputElement>("input[maxlength]");
  await page.see(title);
  title()!.value = "Evening stream";
  title()!.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await page.see(() => page.button("Continue to payment") && !page.button("Continue to payment")!.disabled);
  page.button("Continue to payment")!.click();
  await page.see(() => page.button("Sign in"));
  expect(page.host.textContent).toContain("Sign in again");
  expect(page.host.textContent).not.toContain("Couldn’t check live storage");
  page.button("Sign in")!.click();
  expect(signIn).toHaveBeenCalledTimes(1);
});

test("a running paid Live is not touched even when the session ends soon", async () => {
  const active = { id: "live-running", title: "Already live", revision: 4, interrupted: true };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.origin).pathname;
    if (path === "/api/live/active") return Response.json({ active });
    throw new Error("unexpected request " + path);
  }));
  const stream = { getTracks: () => [], getAudioTracks: () => [] } as unknown as MediaStream;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => stream) },
  });
  const signIn = vi.fn();
  const page = mount(() => (
    <LiveBroadcastMount
      csrf={() => "fixture-csrf"}
      host={{ mossAddress: payer, livePaid: true, expiresAt: Date.now() + 60_000 }}
      signIn={signIn}
      onClose={() => {}}
    />
  ));
  await page.see(() => page.button("Resume live"));
  expect(page.host.textContent).toContain("Already live");
  expect(page.button("Sign in")).toBeUndefined();
  expect(page.host.textContent).not.toContain("Your sign-in ends soon");
  expect(signIn).not.toHaveBeenCalled();
});

test("unpaid Live flow prompts sign-in before starting when expiring, but leaves an active Live untouched", async () => {
  const unavailable = async (): Promise<never> => { throw new Error("unexpected"); };
  const openPreview = vi.fn(async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream);
  const signIn = vi.fn();
  const basePorts = (active: LiveBroadcastPorts["active"]): LiveBroadcastPorts => ({
    active,
    resume: unavailable,
    openPreview,
    createSetup: unavailable,
    goLive: unavailable,
    readBroadcast: unavailable,
    endBroadcast: unavailable,
    uploadFile: unavailable,
    startCapture: unavailable,
  });

  // No running Live: asks to sign in again and never opens the camera.
  const fresh = mount(() => (
    <LiveBroadcastFlow
      ports={basePorts(async () => null)}
      sessionExpiresAt={Date.now() + LIVE_MIN_SESSION_MS - 60_000}
      onSignIn={signIn}
      onClose={() => {}}
    />
  ));
  await fresh.see(() => fresh.button("Sign in"));
  expect(openPreview).not.toHaveBeenCalled();
  fresh.button("Sign in")!.click();
  expect(signIn).toHaveBeenCalledTimes(1);
  dispose!();

  // Active running Live: opens camera/resume flow untouched.
  const running = mount(() => (
    <LiveBroadcastFlow
      ports={basePorts(async () => ({ id: "running-1", title: "Live now", revision: 2, interrupted: true }))}
      sessionExpiresAt={Date.now() + 60_000}
      onSignIn={signIn}
      onClose={() => {}}
    />
  ));
  await running.see(() => openPreview.mock.calls.length === 1);
  expect(running.button("Sign in")).toBeUndefined();
});
