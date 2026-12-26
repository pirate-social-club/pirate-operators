// Contract test for @megaeth-labs/wallet-sdk's iframe visibility shape and
// watchHiddenMossFrame. If a newer SDK adds show/hide events or changes its
// iframe URL/display toggling, this test turns red.
import { afterEach, expect, test, vi } from "vitest";
import { mega } from "@megaeth-labs/wallet-sdk";
import {
  findMossFrame,
  isMossFrameVisible,
  watchHiddenMossFrame,
} from "../src/live/moss-frame-watch.ts";

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

test("installed @megaeth-labs/wallet-sdk exposes no show/hide event and appends a hidden account.megaeth.com iframe", async () => {
  expect(Object.keys(mega.events)).toEqual(["onStatusChange"]);
  const originalAppendChild = document.body.appendChild;
  document.body.appendChild = function <T extends Node>(node: T): T {
    const appended = originalAppendChild.call(this, node) as T;
    if (appended instanceof HTMLIFrameElement && appended.contentWindow) {
      // jsdom's postMessage rejects Penpal v7's WindowPostMessageOptions object.
      appended.contentWindow.postMessage = () => {};
    }
    return appended;
  };
  try {
    const init = mega.initialise({
      network: "testnet",
      logging: "error",
      handshakeTimeoutMs: 250,
    });
    const frame = findMossFrame();
    expect(frame).not.toBeNull();
    expect(frame!.src).toMatch(/^https:\/\/account\.megaeth\.com\b/);
    expect(frame!.style.display).toBe("none");
    expect(isMossFrameVisible(frame!)).toBe(false);

    const onHiddenTooLong = vi.fn();
    const onVisible = vi.fn();
    const stop = watchHiddenMossFrame({
      delayMs: 8_000,
      onHiddenTooLong,
      onVisible,
    });
    frame!.style.display = "block";
    await vi.waitFor(() => expect(onVisible).toHaveBeenCalledTimes(1));
    expect(isMossFrameVisible(frame!)).toBe(true);
    stop();

    await expect(init).rejects.toThrow();
    expect(findMossFrame()).toBeNull();
  } finally {
    document.body.appendChild = originalAppendChild;
  }
});

test("watchHiddenMossFrame does nothing when no MOSS iframe is present or only another origin matches the prefix", async () => {
  const spoof = document.createElement("iframe");
  spoof.src = "https://account.megaeth.com.example/?network=testnet";
  spoof.style.display = "none";
  document.body.append(spoof);
  expect(findMossFrame()).toBeNull();

  vi.useFakeTimers();
  const onHiddenTooLong = vi.fn();
  const onVisible = vi.fn();
  const stop = watchHiddenMossFrame({
    delayMs: 8_000,
    onHiddenTooLong,
    onVisible,
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onHiddenTooLong).not.toHaveBeenCalled();
  expect(onVisible).not.toHaveBeenCalled();
  stop();
});

test("watchHiddenMossFrame arms while hidden, clears across a 10-minute visible session, and hides advice as soon as the frame appears", async () => {
  const frame = document.createElement("iframe");
  frame.src = "https://account.megaeth.com/?network=testnet";
  frame.style.display = "none";
  document.body.append(frame);

  vi.useFakeTimers();
  const onHiddenTooLong = vi.fn();
  const onVisible = vi.fn();
  const stop = watchHiddenMossFrame({
    delayMs: 8_000,
    onHiddenTooLong,
    onVisible,
  });

  // Visible at 3 s: timer cancels and never fires across 10 minutes inside the wallet.
  await vi.advanceTimersByTimeAsync(3_000);
  frame.style.display = "block";
  await Promise.resolve();
  expect(onVisible).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(onHiddenTooLong).not.toHaveBeenCalled();

  // Hidden again for 8 s in a row: advice appears.
  frame.style.display = "none";
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(7_999);
  expect(onHiddenTooLong).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(onHiddenTooLong).toHaveBeenCalledTimes(1);

  // Becoming visible after advice appeared notifies onVisible immediately.
  frame.style.display = "block";
  await Promise.resolve();
  expect(onVisible).toHaveBeenCalledTimes(2);
  stop();
});
