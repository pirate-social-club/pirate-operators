// Tests early-reads.ts network gating (4g + !saveData, before cloneJson and
// again before video.src) and the single 30 s deadline from initial ask.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import type { EarlyVideo } from "../src/live/early-read.ts";

const COMMUNITY_ID = "0x" + "1".repeat(64);
const VIDEO_ID = "00000000-0000-4000-8000-000000000001";
const PLAYBACK_URL = `/api/media/${VIDEO_ID}/playback`;

type EarlyGlobals = {
  pirateEarlyReads?: Map<string, unknown>;
  pirateEarlyVideo?: EarlyVideo;
  pirateEarlyCancelled?: boolean;
  pirateEarlyVideoClaimed?: boolean;
};

function resetEarlyGlobals() {
  const globals = globalThis as EarlyGlobals;
  globals.pirateEarlyVideo?.cancel();
  delete globals.pirateEarlyReads;
  delete globals.pirateEarlyVideo;
  delete globals.pirateEarlyCancelled;
  delete globals.pirateEarlyVideoClaimed;
}

function setConnection(
  value: { saveData?: boolean; effectiveType?: string } | undefined,
) {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value,
  });
}

async function flushMicrotasks(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeStubFetch(options: {
  communityGate?: Promise<void>;
  onClone?: (path: string) => void;
} = {}): typeof fetch {
  return async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const wrap = (body: unknown) => {
      const response = Response.json(body);
      const originalClone = response.clone.bind(response);
      response.clone = () => {
        options.onClone?.(url.pathname);
        return originalClone();
      };
      return response;
    };
    if (url.pathname === "/api/session") {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (url.pathname === "/.well-known/pirate-client.json") {
      return wrap({
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        canonicalOrigin: location.origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
        publicVideo: true,
      });
    }
    if (url.pathname === "/api/public/community") {
      if (options.communityGate) await options.communityGate;
      return wrap({
        communityId: COMMUNITY_ID,
        name: "Harbor Sound",
        posts: [],
      });
    }
    if (url.pathname === "/api/capabilities/opening") {
      return wrap({ schema: "pirate.community-capabilities/1" });
    }
    if (url.pathname === "/api/media/feed") {
      return wrap({
        version: MEDIA_VERSION,
        items: [{ id: VIDEO_ID, playbackUrl: PLAYBACK_URL }],
        cursor: null,
      });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  };
}

beforeEach(() => {
  resetEarlyGlobals();
  history.replaceState(null, "", "/");
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  resetEarlyGlobals();
  Reflect.deleteProperty(navigator, "connection");
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("skips early video and does not clone JSON responses when navigator.connection is missing, saveData is true, or effectiveType is not 4g", async () => {
  for (const profile of [
    undefined,
    { saveData: true, effectiveType: "4g" },
    { saveData: false, effectiveType: "3g" },
    { saveData: false, effectiveType: "2g" },
    { saveData: false, effectiveType: "slow-2g" },
  ]) {
    resetEarlyGlobals();
    setConnection(profile);
    const cloned: string[] = [];
    vi.stubGlobal("fetch", makeStubFetch({ onClone: (path) => cloned.push(path) }));
    vi.resetModules();
    await import("../src/live/early-reads.ts");
    await flushMicrotasks();

    expect(cloned).toEqual([]);
    expect((globalThis as EarlyGlobals).pirateEarlyVideo).toBeUndefined();
  }
});

test("re-checks connection before video.src assignment when line degrades while JSON is in flight", async () => {
  let releaseCommunity!: () => void;
  const communityGate = new Promise<void>((resolve) => {
    releaseCommunity = resolve;
  });
  const conn = { saveData: false, effectiveType: "4g" };
  setConnection(conn);
  vi.stubGlobal("fetch", makeStubFetch({ communityGate }));
  vi.resetModules();
  await import("../src/live/early-reads.ts");
  await flushMicrotasks();

  // Line drops to 3g before /api/public/community returns.
  conn.effectiveType = "3g";
  releaseCommunity();
  await flushMicrotasks();

  expect((globalThis as EarlyGlobals).pirateEarlyVideo).toBeUndefined();
});

test("enforces one shared 30 s deadline from first ask through warmFirstVideo and auto-cleanup", async () => {
  // Case 1: JSON finishes after 30 s from first ask -> never starts video.
  let now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let releaseCommunity!: () => void;
  const communityGate = new Promise<void>((resolve) => {
    releaseCommunity = resolve;
  });
  setConnection({ saveData: false, effectiveType: "4g" });
  vi.stubGlobal("fetch", makeStubFetch({ communityGate }));
  vi.resetModules();
  await import("../src/live/early-reads.ts");
  await flushMicrotasks();

  now = 31_000;
  releaseCommunity();
  await flushMicrotasks();
  expect((globalThis as EarlyGlobals).pirateEarlyVideo).toBeUndefined();

  // Case 2: JSON finishes at +12 s -> cleanup timer fires at +30 s (18 s later), and early.at === startedAt.
  resetEarlyGlobals();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  now = 5_000;
  let releaseSecond!: () => void;
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  vi.stubGlobal("fetch", makeStubFetch({ communityGate: secondGate }));
  vi.resetModules();
  await import("../src/live/early-reads.ts");
  await flushMicrotasks();

  now = 17_000; // 12 s after initial ask (18 s remaining).
  releaseSecond();
  await flushMicrotasks();

  const warmed = (globalThis as EarlyGlobals).pirateEarlyVideo;
  expect(warmed).toBeDefined();
  expect(warmed!.url).toBe(PLAYBACK_URL);
  expect(warmed!.at).toBe(5_000);

  vi.advanceTimersByTime(17_999);
  expect((globalThis as EarlyGlobals).pirateEarlyVideo).toBe(warmed);
  vi.advanceTimersByTime(1);
  expect((globalThis as EarlyGlobals).pirateEarlyVideo).toBeUndefined();
});
