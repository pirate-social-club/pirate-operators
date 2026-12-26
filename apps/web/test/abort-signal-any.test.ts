import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  installAbortSignalAny,
  installAbortSignalTimeout,
} from "../src/abort-signal-any.ts";
import { get } from "../src/live/api.ts";
import { practiceReadSignal } from "../src/live/practice-read.ts";
import { mediaClient } from "../src/media/client.ts";

function trackListeners(signal: AbortSignal) {
  let added = 0;
  let removed = 0;
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
    added++;
    return origAdd(...args);
  }) as AbortSignal["addEventListener"];
  signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
    removed++;
    return origRemove(...args);
  }) as AbortSignal["removeEventListener"];
  return {
    get added() { return added; },
    get removed() { return removed; },
  };
}

test("AbortSignal.any stand-in installs only when missing and preserves abort semantics", async () => {
  const original = AbortSignal.any;
  const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");

  // Never replaces an existing native implementation.
  installAbortSignalAny();
  assert.equal(AbortSignal.any, original);

  delete (AbortSignal as { any?: unknown }).any;
  try {
    assert.equal(AbortSignal.any, undefined);
    installAbortSignalAny();
    assert.equal(typeof AbortSignal.any, "function");
    assert.notEqual(AbortSignal.any, original);

    // Empty iterable returns an unaborted signal.
    const empty = AbortSignal.any([]);
    assert.equal(empty.aborted, false);

    // Invalid element throws TypeError.
    assert.throws(() => AbortSignal.any([{} as AbortSignal]), TypeError);

    // Already-aborted signals: first wins, exact reason kept, zero listeners attached.
    const firstReason = new Error("first-reason");
    const pre1 = new AbortController();
    pre1.abort(firstReason);
    const pre2 = new AbortController();
    pre2.abort("second-reason");
    const live = new AbortController();
    const pre1Track = trackListeners(pre1.signal);
    const liveTrack = trackListeners(live.signal);
    const already = AbortSignal.any([live.signal, pre1.signal, pre2.signal]);
    assert.equal(already.aborted, true);
    assert.equal(already.reason, firstReason);
    assert.equal(pre1Track.added, 0);
    assert.equal(liveTrack.added, 0);

    // Falsy custom reason (0) is preserved.
    const zero = new AbortController();
    zero.abort(0);
    const zeroCombined = AbortSignal.any([zero.signal]);
    assert.equal(zeroCombined.aborted, true);
    assert.equal(zeroCombined.reason, 0);

    // Later abort: fires once, keeps reason, removes listeners from all other signals, ignores later aborts.
    const a = new AbortController();
    const b = new AbortController();
    const c = new AbortController();
    const aTrack = trackListeners(a.signal);
    const bTrack = trackListeners(b.signal);
    const cTrack = trackListeners(c.signal);
    const combined = AbortSignal.any(new Set([a.signal, b.signal, c.signal]) as unknown as AbortSignal[]);
    assert.equal(combined.aborted, false);
    assert.equal(aTrack.added, 1);
    assert.equal(bTrack.added, 1);
    assert.equal(cTrack.added, 1);

    let fired = 0;
    combined.addEventListener("abort", () => {
      fired++;
      // Re-entrant abort of another input signal must not re-fire or overwrite reason.
      c.abort("late-reentrant");
    });
    const timeoutReason = new DOMException("media_request_timeout", "TimeoutError");
    b.abort(timeoutReason);
    assert.equal(combined.aborted, true);
    assert.equal(combined.reason, timeoutReason);
    assert.equal(fired, 1);
    assert.equal(aTrack.removed, 1);
    assert.equal(bTrack.removed, 1);
    assert.equal(cTrack.removed, 1);
    a.abort("too-late");
    assert.equal(combined.reason, timeoutReason);
    assert.equal(fired, 1);

    // Duplicate input signal only registers and removes one listener.
    const dup = new AbortController();
    const dupTrack = trackListeners(dup.signal);
    const dupCombined = AbortSignal.any([dup.signal, dup.signal]);
    assert.equal(dupTrack.added, 1);
    dup.abort("dup-reason");
    assert.equal(dupCombined.aborted, true);
    assert.equal(dupCombined.reason, "dup-reason");
    assert.equal(dupTrack.removed, 1);

    // Real caller (mediaClient) works with the stand-in when outer signal aborts.
    const outer = new AbortController();
    const client = mediaClient(
      () => "csrf-fixture",
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        }),
      { signal: outer.signal, timeoutMs: 60_000 },
    );
    const pending = client.status("media-fixture", "account-fixture");
    const outerReason = new Error("page-left");
    outer.abort(outerReason);
    await assert.rejects(pending, (error) => error === outerReason);
  } finally {
    if (descriptor) Object.defineProperty(AbortSignal, "any", descriptor);
    else delete (AbortSignal as { any?: unknown }).any;
  }
});

test("AbortSignal.timeout stand-in installs only when missing, aborts with TimeoutError, and leaves no ref'd timer", async () => {
  const originalAny = AbortSignal.any;
  const originalTimeout = AbortSignal.timeout;
  const anyDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
  const timeoutDescriptor = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");

  // Never replaces an existing native implementation.
  installAbortSignalTimeout();
  assert.equal(AbortSignal.timeout, originalTimeout);
  installAbortSignalTimeout(undefined);

  delete (AbortSignal as { timeout?: unknown }).timeout;
  try {
    assert.equal(AbortSignal.timeout, undefined);
    installAbortSignalTimeout();
    assert.equal(typeof AbortSignal.timeout, "function");
    assert.notEqual(AbortSignal.timeout, originalTimeout);
    assert.equal(AbortSignal.any, originalAny);

    for (const invalid of [
      Number.NaN,
      -1,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      undefined as unknown as number,
    ]) {
      assert.throws(() => AbortSignal.timeout(invalid), TypeError);
    }

    // Long timeouts must not hold the Node event loop open.
    const timeoutsBefore = process
      .getActiveResourcesInfo()
      .filter((name) => name === "Timeout").length;
    const long = AbortSignal.timeout(60_000);
    assert.equal(long.aborted, false);
    assert.equal(
      process.getActiveResourcesInfo().filter((name) => name === "Timeout").length,
      timeoutsBefore,
    );

    // Positive delay aborts asynchronously with a TimeoutError DOMException.
    const short = AbortSignal.timeout(15);
    assert.equal(short.aborted, false);
    await assert.rejects(
      delay(5_000, undefined, { signal: short }),
      (error) =>
        error instanceof Error &&
        error.name === "AbortError" &&
        error.cause === short.reason,
    );
    assert.equal(short.aborted, true);
    assert.ok(short.reason instanceof DOMException);
    assert.equal(short.reason.name, "TimeoutError");

    // Zero delay still aborts asynchronously with TimeoutError.
    const zero = AbortSignal.timeout(0);
    assert.equal(zero.aborted, false);
    await assert.rejects(delay(5_000, undefined, { signal: zero }));
    assert.equal(zero.aborted, true);
    assert.ok(zero.reason instanceof DOMException);
    assert.equal(zero.reason.name, "TimeoutError");

    // Both stand-ins compose cleanly when both native methods are absent.
    delete (AbortSignal as { any?: unknown }).any;
    installAbortSignalAny();
    assert.notEqual(AbortSignal.any, originalAny);

    const outer = new AbortController();
    const combinedBefore = process
      .getActiveResourcesInfo()
      .filter((name) => name === "Timeout").length;
    const practice = practiceReadSignal(outer.signal);
    assert.equal(practice.aborted, false);
    assert.equal(
      process.getActiveResourcesInfo().filter((name) => name === "Timeout").length,
      combinedBefore,
    );
    const leftReason = new Error("left-practice");
    outer.abort(leftReason);
    assert.equal(practice.aborted, true);
    assert.equal(practice.reason, leftReason);

    const liveOuter = new AbortController();
    const raced = AbortSignal.any([liveOuter.signal, AbortSignal.timeout(15)]);
    await assert.rejects(delay(5_000, undefined, { signal: raced }));
    assert.equal(liveOuter.signal.aborted, false);
    assert.equal(raced.aborted, true);
    assert.ok(raced.reason instanceof DOMException);
    assert.equal(raced.reason.name, "TimeoutError");

    // Real live API caller aborts with TimeoutError when both native methods are absent.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("missing_signal"));
          return;
        }
        const failSafe = setTimeout(
          () => reject(new Error("timeout_standin_did_not_fire")),
          5_000,
        );
        const onAbort = () => {
          clearTimeout(failSafe);
          reject(signal.reason);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      })) as typeof fetch;
    try {
      const requestOuter = new AbortController();
      await assert.rejects(
        get("/api/feed", { timeoutMs: 15, signal: requestOuter.signal }),
        (error) => error instanceof DOMException && error.name === "TimeoutError",
      );
      assert.equal(requestOuter.signal.aborted, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    if (anyDescriptor) Object.defineProperty(AbortSignal, "any", anyDescriptor);
    else delete (AbortSignal as { any?: unknown }).any;
    if (timeoutDescriptor)
      Object.defineProperty(AbortSignal, "timeout", timeoutDescriptor);
    else delete (AbortSignal as { timeout?: unknown }).timeout;
  }
});
