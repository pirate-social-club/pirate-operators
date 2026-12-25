import assert from "node:assert/strict";
import test from "node:test";
import { installAbortSignalAny } from "../src/abort-signal-any.ts";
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
