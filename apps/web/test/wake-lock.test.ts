import assert from "node:assert/strict";
import test from "node:test";
import { acquireScreenWakeLock, type WakeLockSentinelLike } from "../src/wake-lock.ts";

class FakeVisibilityDocument {
  visibilityState: DocumentVisibilityState = "visible";
  private readonly listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void) {
    if (type === "visibilitychange") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void) {
    if (type === "visibilitychange") this.listeners.delete(listener);
  }

  setVisibility(state: DocumentVisibilityState) {
    this.visibilityState = state;
    for (const listener of [...this.listeners]) listener();
  }

  listenerCount() {
    return this.listeners.size;
  }
}

class FakeSentinel implements WakeLockSentinelLike {
  released = false;
  releaseCalls = 0;
  private readonly listeners = new Set<() => void>();

  async release() {
    this.releaseCalls += 1;
    if (this.released) return;
    this.released = true;
    for (const listener of [...this.listeners]) listener();
  }

  addEventListener(type: "release", listener: () => void) {
    if (type === "release") this.listeners.add(listener);
  }

  removeEventListener(type: "release", listener: () => void) {
    if (type === "release") this.listeners.delete(listener);
  }

  dropBySystem() {
    if (this.released) return;
    this.released = true;
    for (const listener of [...this.listeners]) listener();
  }
}

test("acquireScreenWakeLock acquires on start, reacquires when visible again, and releases on end", async () => {
  const doc = new FakeVisibilityDocument();
  const sentinels: FakeSentinel[] = [];
  const requested: string[] = [];
  const nav = {
    wakeLock: {
      request: async (type: "screen") => {
        requested.push(type);
        const sentinel = new FakeSentinel();
        sentinels.push(sentinel);
        return sentinel;
      },
    },
  };

  const lock = acquireScreenWakeLock({ navigator: nav, document: doc as unknown as Document });
  await Promise.resolve();
  assert.deepEqual(requested, ["screen"]);
  assert.equal(sentinels.length, 1);
  assert.equal(sentinels[0]!.released, false);

  // Page hides: OS drops the sentinel. Returning to visible reacquires it.
  doc.setVisibility("hidden");
  sentinels[0]!.dropBySystem();
  doc.setVisibility("visible");
  await Promise.resolve();
  assert.equal(requested.length, 2);
  assert.equal(sentinels.length, 2);
  assert.equal(sentinels[1]!.released, false);

  lock.release();
  await Promise.resolve();
  assert.equal(sentinels[1]!.releaseCalls, 1);
  assert.equal(doc.listenerCount(), 0);

  // Visibility changes after release do not reacquire.
  doc.setVisibility("hidden");
  doc.setVisibility("visible");
  await Promise.resolve();
  assert.equal(requested.length, 2);
});

test("acquireScreenWakeLock releases a sentinel that resolves after release()", async () => {
  const doc = new FakeVisibilityDocument();
  let resolveRequest!: (sentinel: WakeLockSentinelLike) => void;
  const nav = {
    wakeLock: {
      request: () => new Promise<WakeLockSentinelLike>((resolve) => {
        resolveRequest = resolve;
      }),
    },
  };

  const lock = acquireScreenWakeLock({ navigator: nav, document: doc as unknown as Document });
  lock.release();

  const sentinel = new FakeSentinel();
  resolveRequest(sentinel);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(sentinel.releaseCalls, 1);
  assert.equal(doc.listenerCount(), 0);
});

test("acquireScreenWakeLock does nothing when wakeLock is missing or refused", async () => {
  const doc = new FakeVisibilityDocument();
  const missing = acquireScreenWakeLock({ navigator: {}, document: doc as unknown as Document });
  assert.equal(doc.listenerCount(), 0);
  missing.release();

  let attempts = 0;
  const refused = acquireScreenWakeLock({
    navigator: {
      wakeLock: {
        request: async () => {
          attempts += 1;
          throw new Error("NotAllowedError");
        },
      },
    },
    document: doc as unknown as Document,
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 1);
  // Returning to view can safely try again without throwing, then stop on release.
  doc.setVisibility("visible");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempts, 2);
  refused.release();
  assert.equal(doc.listenerCount(), 0);
});
