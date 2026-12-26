// First-day song readiness behaviors:
// 1. Karaoke waits ONLY on preparing/catalog_pending with 5/10/20/30 s backoff
//    up to 5 minutes, pausing while hidden and checking immediately when seen
//    again; shows calm pages with no polling for karaoke_coming_tomorrow and
//    karaoke_timing_unavailable; defers /attempt on waiting retries; announces
//    once to screen readers and moves focus to <main> when opened.
// 2. Study uses the same backoff, visibility pause, 5-minute timeout, and ready
//    announcement/focus, and hides on songs with fewer than four lyric lines.
// 3. The song picker speaks of no links; with no songs yet it says so in one
//    short sentence (English and Arabic).
// 4. "Use this song" runs one waiting loop (5/10/20/30 s up to 5 minutes),
//    skips /proof while catalog_pending, announces when ready, and on timeout
//    ends with "This takes longer than usual" + "Try again" while clearing
//    confirmRequested so "Next" never stays turning.
import { render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, expect, test, vi } from "vitest";
import type {
  CommunityFeed,
  CommunitySessionView,
  PublicSongView,
} from "../src/api-contract.ts";
import type { StudyLesson, StudySong } from "../../../packages/study/lesson.ts";
import type { KaraokeCaptureState } from "../../../packages/karaoke/capture-controller.ts";
import { KaraokePage } from "../src/karaoke/page.tsx";
import type { OperatorKaraokePort } from "../src/karaoke/operator-karaoke-adapter.ts";
import { LearningServiceError } from "../src/karaoke/operator-learning-http.ts";
import type { KaraokePlaybackGraph } from "../src/karaoke/playback-graph.ts";
import type {
  UseKaraokeCaptureOptions,
  UseKaraokeCaptureResult,
} from "../src/karaoke/use-karaoke-capture.ts";
import { StudyPage } from "../src/study/page.tsx";
import {
  SONG_PREPARE_DELAYS_MS,
  SONG_PREPARE_MAX_MS,
} from "../src/live/song-prepare-wait.ts";
import { CommunityPages } from "../src/shell/community-pages.tsx";
import { songLibrary } from "../src/shell/decentralized-adapter.ts";
import { SongPicker } from "../src/media/reference/src/features/posts/post-composer/song-picker.tsx";
import { SongExcerptComposer } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-composer.tsx";
import { createMemoryExcerptDraftStore } from "../src/media/reference/src/features/posts/post-composer/song-excerpt-draft.ts";
import type { SongPlanState } from "../src/media/reference/src/features/posts/video-submission/song-reference.ts";
import { createCommunityVideoPorts } from "../src/media/community-video-ports.ts";
import {
  captureCommunityOwner,
  type CommunityHostContext,
} from "../src/media/community-contracts.ts";
import { communityHttp } from "../src/media/community-http.ts";
import { mediaClient } from "../src/media/client.ts";

const COMMUNITY = `0x${"2".repeat(64)}`;
const POSTS = `0x${"1".repeat(40)}`;
const POST_ID = `0x${"3".repeat(64)}`;
const SHORT_POST_ID = `0x${"4".repeat(64)}`;
const AUTHOR = `0x${"8".repeat(64)}`;
const ACCOUNT = `0x${"7".repeat(40)}`;
const TX_HASH = `0x${"9".repeat(64)}`;
const AUDIO_SHA = `0x${"a".repeat(64)}`;
const CSRF = "fixture-csrf";

const disposers: Array<() => void> = [];
let visibilityOverride: "visible" | "hidden" | null = null;
let onlineOverride: boolean | null = null;

function setDocumentVisibility(state: "visible" | "hidden") {
  visibilityOverride = state;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityOverride ?? "visible",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

function setNavigatorOnline(online: boolean) {
  onlineOverride = online;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => onlineOverride ?? true,
  });
  window.dispatchEvent(new Event(online ? "online" : "offline"));
}

afterEach(() => {
  disposers.splice(0).reverse().forEach((stop) => stop());
  visibilityOverride = null;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => "visible",
  });
  onlineOverride = null;
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    get: () => true,
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

const flushMicrotasks = async () => {
  for (let i = 0; i < 8; i++) {
    flush();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  flush();
};

/** Wait for microtasks and real I/O without advancing Vitest fake timers. */
const waitUntil = async (assertion: () => void) => {
  for (let i = 0; i < 40; i++) {
    flush();
    try {
      assertion();
      return;
    } catch {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  flush();
  assertion();
};

function idleCapture(
  options: UseKaraokeCaptureOptions,
): UseKaraokeCaptureResult {
  const [state] = createSignal<KaraokeCaptureState>({
    status: "idle",
    phase: "idle",
    micError: null,
    error: null,
  });
  return {
    playbackGraph: {} as KaraokePlaybackGraph,
    playbackInterrupted: () => false,
    state,
    readyFor: (id) => options.enabled && id === options.ticketId,
    controls: {
      start: async () => {},
      abort: () => {},
      stop: () => {},
      reconnect: () => true,
      send: () => false,
      attachPlaybackElement() {},
      resumePlayback: async () => false,
      noteTime() {},
      notePlay() {},
      notePause() {},
      noteSeek() {},
      noteFinish() {},
    },
  };
}

function studySongFixture(): StudySong {
  return {
    chainId: 6343,
    postsContract: POSTS,
    communityId: COMMUNITY,
    postId: POST_ID,
    lyricRevision: 1,
  };
}

function activeLessonFixture(): StudyLesson {
  const song = studySongFixture();
  return {
    schema: "pirate.study.lesson/1",
    kind: "say-it-back",
    lessonId: "22222222-2222-4222-8222-222222222222",
    song,
    startedAt: 100,
    expiresAt: Number.MAX_SAFE_INTEGER,
    completedAt: null,
    status: "active",
    completionReason: null,
    current: {
      line: {
        ...song,
        lineId: `0x${"5".repeat(64)}`,
        lineVersion: 1,
        text: "Hold me close by the pier",
        language: "en",
        manifestDigest: `0x${"6".repeat(64)}`,
      },
      presentationNumber: 1,
      takeNumber: 1,
      attempt: null,
    },
    lastAttempt: null,
    progress: {
      total: 4,
      resolved: 0,
      mastered: 0,
      presentations: 0,
      presentationCap: 12,
      firstPassGraded: 0,
      firstPassCorrect: 0,
    },
    qualification: "not_evaluated",
  };
}

function readyKaraokeSong() {
  return {
    lines: [
      {
        lineId: "line-1",
        ordinal: 0,
        text: "Meet me by the old harbor",
        startMs: 1000,
        endMs: 4000,
        words: [],
      },
    ],
    segments: [],
  };
}

test("Karaoke backs off 5/10/20/30 s, skips /attempt on retries, announces once and focuses main when ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let reads = 0;
  const song = vi.fn(async () => {
    reads++;
    if (reads === 1)
      throw new LearningServiceError(503, "catalog_pending", "pending");
    if (reads <= 4)
      throw new LearningServiceError(404, "karaoke_preparing", "preparing");
    return readyKaraokeSong();
  });
  const attempt = vi.fn(async () => ({ state: "none" as const }));
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song,
    attempt,
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={port}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(host.textContent).toContain("It opens by itself.");
  expect(host.querySelector('[data-status-glyph="waiting"]')).not.toBeNull();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");
  expect(song).toHaveBeenCalledTimes(1);
  expect(attempt).toHaveBeenCalledTimes(0);

  for (const [index, delay] of SONG_PREPARE_DELAYS_MS.entries()) {
    await vi.advanceTimersByTimeAsync(delay - 1);
    await flushMicrotasks();
    expect(song).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(song).toHaveBeenCalledTimes(index + 2);
    if (index < SONG_PREPARE_DELAYS_MS.length - 1) {
      // Waiting checks never call /api/karaoke/attempt until the song is ready.
      expect(attempt).toHaveBeenCalledTimes(0);
    }
  }

  await waitUntil(() => {
    expect(host.textContent).toContain("Meet me by the old harbor");
  });
  await flushMicrotasks();
  expect(attempt).toHaveBeenCalledTimes(1);
  expect(host.textContent).not.toContain("Getting Karaoke ready");
  const live = [...host.querySelectorAll<HTMLElement>('[role="status"]')].find(
    (node) => node.textContent?.trim() === "Karaoke is ready",
  );
  expect(live).toBeDefined();
  expect(document.activeElement).toBe(host.querySelector("main"));

  // A late refusal of /api/karaoke/attempt never hides a ready song.
  const hostLate = document.body.appendChild(document.createElement("div"));
  let lateReady = false;
  const latePort: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song: vi.fn(async () => {
      if (!lateReady)
        throw new LearningServiceError(404, "karaoke_preparing", "preparing");
      return readyKaraokeSong();
    }),
    attempt: vi.fn(async () => {
      throw new LearningServiceError(
        404,
        "karaoke_timing_unavailable",
        "stale refusal",
      );
    }),
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };
  disposers.push(
    render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={latePort}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      hostLate,
    ),
  );
  await waitUntil(() => {
    expect(hostLate.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(latePort.attempt).toHaveBeenCalledTimes(0);
  lateReady = true;
  window.dispatchEvent(new Event("online"));
  await waitUntil(() => {
    expect(hostLate.textContent).toContain("Meet me by the old harbor");
  });
  await flushMicrotasks();
  expect(latePort.attempt).toHaveBeenCalledTimes(1);
  expect(hostLate.textContent).not.toContain("Karaoke isn’t available");
  expect(
    [...hostLate.querySelectorAll<HTMLElement>('[role="status"]')].some(
      (node) => node.textContent?.trim() === "Karaoke is ready",
    ),
  ).toBe(true);
  expect(document.activeElement).toBe(hostLate.querySelector("main"));
});

test("Karaoke pauses while hidden, checks at once when visible, stops at 5 minutes with Try again, and renders Arabic RTL", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  let ready = false;
  const song = vi.fn(async () => {
    if (ready) return readyKaraokeSong();
    throw new LearningServiceError(404, "karaoke_preparing", "preparing");
  });
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song,
    attempt: vi.fn(async () => ({ state: "none" as const })),
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };

  const host = document.body.appendChild(document.createElement("div"));
  const stop = render(
    () => (
      <KaraokePage
        postId={POST_ID}
        title="Harbor Lights"
        account={ACCOUNT}
        csrf={CSRF}
        serviceMode="internal"
        signInPermission
        port={port}
        createCapture={idleCapture}
        onExit={() => {}}
      />
    ),
    host,
  );
  disposers.push(stop);

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("جارٍ تجهيز الكاريوكي");
  });
  const status = host.querySelector<HTMLElement>('[role="status"]');
  expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
  expect(host.textContent).toContain("تُفتح من تلقاء نفسها.");
  expect(song).toHaveBeenCalledTimes(1);

  // Hiding the page stops polling (and ignores online events) until visible again.
  setDocumentVisibility("hidden");
  window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(120_000);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(1);

  // Seeing the page again checks at once.
  setDocumentVisibility("visible");
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(2);

  // Coming back online while visible and waiting checks once immediately.
  window.dispatchEvent(new Event("online"));
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(3);

  // Reaching 5 minutes stops polling and shows "This takes longer than usual" + "Try again".
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("يستغرق هذا وقتًا أطول من المعتاد");
  });
  const tryAgain = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "حاول مرة أخرى",
  );
  expect(tryAgain).toBeDefined();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  const callsAtTimeout = song.mock.calls.length;
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(callsAtTimeout);

  // Pressing Try again starts fresh and opens Karaoke with Arabic announcement.
  ready = true;
  tryAgain!.click();
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.textContent).toContain("Meet me by the old harbor");
  });
  await flushMicrotasks();
  const live = [...host.querySelectorAll<HTMLElement>('[role="status"]')].find(
    (node) => node.textContent?.trim() === "الكاريوكي جاهز",
  );
  expect([live?.lang, live?.dir]).toEqual(["ar", "rtl"]);
  expect(document.activeElement).toBe(host.querySelector("main"));

  stop();
  disposers.pop();
});

test("Karaoke shows calm non-polling pages for coming tomorrow and unavailable, English and Arabic", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  for (const [query, code, expectedTitle, dir] of [
    ["/", "karaoke_coming_tomorrow", "Karaoke comes later", null],
    ["/?lang=ar", "karaoke_coming_tomorrow", "يتوفر الكاريوكي لاحقًا", "rtl"],
    ["/", "karaoke_timing_unavailable", "Karaoke isn’t available for this song", null],
    ["/?lang=ar", "karaoke_timing_unavailable", "الكاريوكي غير متاح لهذه الأغنية", "rtl"],
  ] as const) {
    history.replaceState(null, "", query);
    const song = vi.fn(async () => {
      throw new LearningServiceError(404, code, "unavailable");
    });
    const port: OperatorKaraokePort = {
      playbackUrl: () => undefined,
      song,
      attempt: vi.fn(async () => ({ state: "none" as const })),
      ticket: vi.fn(async () => {
        throw new Error("unused");
      }),
      request: async () => {
        throw new Error("unused");
      },
      dispose: vi.fn(),
    };
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={port}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      host,
    );
    disposers.push(stop);

    await waitUntil(() => {
      expect(host.querySelector("h1")?.textContent?.trim()).toBe(expectedTitle);
    });
    expect(host.querySelector('[data-status-glyph="calm"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");
    if (dir === "rtl") {
      const live = host.querySelector<HTMLElement>('[role="status"]');
      expect([live?.lang, live?.dir]).toEqual(["ar", "rtl"]);
    }
    await vi.advanceTimersByTimeAsync(120_000);
    await flushMicrotasks();
    expect(song).toHaveBeenCalledTimes(1);

    stop();
    disposers.pop();
    host.remove();
  }
});

test("Study backs off 5/10 s, pauses while hidden, checks on online, times out at 5 minutes, and announces/focuses only once the lesson loads", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let songCalls = 0;
  let lessonRequested = false;
  let releaseLesson!: () => void;
  const lessonGate = new Promise<void>((resolve) => {
    releaseLesson = resolve;
  });
  let pending = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/session")
      return Response.json({
        authenticated: true,
        mossAddress: ACCOUNT,
        authorId: AUTHOR,
        csrf: CSRF,
      });
    if (path === "/api/study/song") {
      songCalls++;
      if (pending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json(studySongFixture());
    }
    if (path === "/api/study/lessons") {
      lessonRequested = true;
      await lessonGate;
      return Response.json(activeLessonFixture());
    }
    throw new Error(`unexpected fetch ${path}`);
  });

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <StudyPage
          account={ACCOUNT}
          postId={POST_ID}
          title="Harbor Lights"
          csrf={CSRF}
          studyRuntime="private-v5"
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  });
  expect(host.textContent).toContain("It opens by itself.");
  expect(host.querySelector('[data-status-glyph="waiting"]')).not.toBeNull();
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(songCalls).toBe(1);

  await vi.advanceTimersByTimeAsync(4_999);
  await flushMicrotasks();
  expect(songCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(songCalls).toBe(2);

  // Hidden tab pauses Study polling; visible and online each check immediately.
  setDocumentVisibility("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(songCalls).toBe(2);
  setDocumentVisibility("visible");
  await flushMicrotasks();
  expect(songCalls).toBe(3);
  window.dispatchEvent(new Event("online"));
  await flushMicrotasks();
  expect(songCalls).toBe(4);

  // 5-minute timeout shows "This takes longer than usual" + "Try again".
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("This takes longer than usual");
  });
  const tryAgain = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Try again",
  );
  expect(tryAgain).toBeDefined();
  const atTimeout = songCalls;
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(songCalls).toBe(atTimeout);

  pending = false;
  tryAgain!.click();
  await waitUntil(() => {
    expect(lessonRequested).toBe(true);
  });
  await flushMicrotasks();
  // While /api/study/lessons is still loading, Study is not announced as ready yet.
  expect(
    [...host.querySelectorAll<HTMLElement>('[role="status"]')].some(
      (node) => node.textContent?.trim() === "Study is ready",
    ),
  ).toBe(false);
  expect(document.activeElement).not.toBe(host.querySelector("main"));

  releaseLesson();
  await waitUntil(() => {
    expect(host.textContent).toContain("Hold me close by the pier");
  });
  await flushMicrotasks();
  const live = [...host.querySelectorAll<HTMLElement>('[role="status"]')].find(
    (node) => node.textContent?.trim() === "Study is ready",
  );
  expect(live).toBeDefined();
  expect(document.activeElement).toBe(host.querySelector("main"));
});

test("Study preparing state renders short Arabic RTL, and insufficient_study_lines does not wait", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  let code = "catalog_pending";
  let status = 503;
  let calls = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/study/song") {
      calls++;
      return Response.json({ error: code }, { status });
    }
    throw new Error(`unexpected fetch ${path}`);
  });

  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <StudyPage
          account={ACCOUNT}
          postId={POST_ID}
          title="Harbor Lights"
          csrf={CSRF}
          studyRuntime="private-v5"
          onExit={() => {}}
        />
      ),
      host,
    ),
  );

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("جارٍ تجهيز Study");
  });
  const live = host.querySelector<HTMLElement>('[role="status"]');
  expect([live?.lang, live?.dir]).toEqual(["ar", "rtl"]);
  expect(host.textContent).toContain("تُفتح من تلقاء نفسها.");

  code = "insufficient_study_lines";
  status = 409;
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[0]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.textContent).toContain("Couldn’t load this lesson");
  });
  expect(calls).toBe(2);
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(calls).toBe(2);
});

test("a song with fewer than four lyric lines does not offer Study on its page or in Your songs", async () => {
  const shortSong: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: SHORT_POST_ID,
      authorId: AUTHOR,
      title: "Instrumental Drift",
      language: "en",
      rating: "general",
      publishedAt: 1_700_000_000,
    },
    audioUrl: `/api/public/posts/${SHORT_POST_ID}/audio`,
    postUrl: `/#song-${SHORT_POST_ID}`,
    transactionHash: TX_HASH,
    practice: { chainId: 6343, postsContract: POSTS, study: false },
  };
  const waitingFourLineSong: PublicSongView = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: POST_ID,
      authorId: AUTHOR,
      title: "Harbor Lights",
      language: "en",
      rating: "general",
      publishedAt: 1_700_000_001,
    },
    audioUrl: `/api/public/posts/${POST_ID}/audio`,
    postUrl: `/#song-${POST_ID}`,
    transactionHash: TX_HASH,
    practice: { chainId: 6343, postsContract: POSTS },
  };
  const feed: CommunityFeed = {
    schema: "pirate.community-feed/1",
    communityId: COMMUNITY,
    posts: [shortSong, waitingFourLineSong],
  };

  const library = songLibrary({
    feed,
    communityId: COMMUNITY,
    currentUrl: new URL("https://community.example/#/songs"),
    study: true,
    karaoke: () => true,
  });
  const shortRow = library.remaining.find((item) => item.id === SHORT_POST_ID)!;
  const freshRow = library.remaining.find((item) => item.id === POST_ID)!;
  expect(shortRow.studyPath).toBeUndefined();
  expect(shortRow.activities).toEqual(["karaoke"]);
  expect(freshRow.studyPath).toContain(`?study=${POST_ID}`);
  expect(freshRow.activities).toEqual(["study", "karaoke"]);

  for (const [id, expectsStudy] of [
    [SHORT_POST_ID, false],
    [POST_ID, true],
  ] as const) {
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <CommunityPages
          view="song"
          hash={`#song-${id}`}
          name="Harbor Collective"
          communityId={COMMUNITY}
          feed={feed}
          settling={false}
          busy={false}
          error={false}
          study
          karaoke
          publisher={false}
          canSignIn
          rewards={false}
          offers={null}
          session={{ authorId: AUTHOR } as CommunitySessionView}
          context={() => {
            throw new Error("unused");
          }}
          onSignIn={vi.fn()}
          onSignOut={vi.fn()}
          onRefresh={vi.fn()}
          onNavigate={vi.fn()}
          onLearningLink={vi.fn()}
        />
      ),
      host,
    );
    disposers.push(stop);
    await vi.waitFor(() =>
      expect(host.querySelector('[data-public-post-state="content"]')).not.toBeNull(),
    );
    const links = [...host.querySelectorAll("a")].map((a) => a.textContent?.trim());
    expect(links.includes("Study")).toBe(expectsStudy);
    expect(links).toContain("Karaoke");
  }
});

test("song picker never speaks of links and states empty songs in one short sentence, English and Arabic", async () => {
  for (const [query, placeholder, emptySentence, dir] of [
    ["/", "Search songs", "No songs yet.", null],
    ["/?lang=ar", "ابحث عن أغنية", "لا توجد أغانٍ بعد.", "rtl"],
  ] as const) {
    history.replaceState(null, "", query);
    const onLink = vi.fn();
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <SongPicker
          communityId={COMMUNITY}
          personaId="member"
          source={async () => ({ songs: [], nextCursor: null })}
          onPick={() => {}}
          onLink={onLink}
        />
      ),
      host,
    );
    disposers.push(stop);

    await vi.waitFor(() => {
      const status = host.querySelector<HTMLElement>('[role="status"]');
      expect(status?.textContent?.trim()).toBe(emptySentence);
    });
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input.getAttribute("aria-label")).toBe(placeholder);
    expect(input.placeholder).toBe(placeholder);
    expect(host.textContent?.toLowerCase()).not.toContain("link");
    if (dir === "rtl") {
      const status = host.querySelector<HTMLElement>('[role="status"]')!;
      expect([status.lang, status.dir]).toEqual(["ar", "rtl"]);
      expect([input.lang, input.dir]).toEqual(["ar", "rtl"]);
    }

    input.value = "https://example.com/posts/harbor-lights";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    flush();
    expect(host.textContent).not.toContain("Use the song at this link");
    expect(host.textContent?.toLowerCase()).not.toContain("link");
    expect(onLink).not.toHaveBeenCalled();

    stop();
    disposers.pop();
    host.remove();
  }

  // Paginated empty match also speaks of no links.
  history.replaceState(null, "", "/");
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongPicker
          communityId={COMMUNITY}
          personaId="member"
          source={async () => ({
            songs: [{ postId: POST_ID, title: "Harbor Lights", artist: "tide", artworkSrc: null }],
            nextCursor: "2",
          })}
          onPick={() => {}}
        />
      ),
      host,
    ),
  );
  await vi.waitFor(() => expect(host.textContent).toContain("Harbor Lights"));
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  input.value = "no-such-title";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  flush();
  await vi.waitFor(() => expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe("No songs match yet."));
  expect(host.textContent?.toLowerCase()).not.toContain("link");
});

test("Use this song runs one loop, skips /proof while catalog_pending, times out to Try again, and announces when ready", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let pending = true;
  let preflightMode: "ready" | "pending" | "server500" = "ready";
  let proofCalls = 0;
  let mediaSongCalls = 0;
  const samples = 20 * 48_000;
  const feed: CommunityFeed = {
    schema: "pirate.community-feed/1",
    communityId: COMMUNITY,
    posts: [
      {
        manifest: {
          schema: "pirate.community-post/4",
          postId: POST_ID,
          authorId: AUTHOR,
          title: "Harbor Lights",
          language: "en",
          rating: "general",
        },
        audioUrl: `/api/public/posts/${POST_ID}/audio`,
        postUrl: `/#song-${POST_ID}`,
        transactionHash: TX_HASH,
      },
    ],
  };
  const context = (): CommunityHostContext => ({
    community: { id: COMMUNITY, name: "Harbor Collective", origin: location.origin },
    language: "en",
    session: {
      authenticated: true,
      authorId: AUTHOR,
      mossAddress: ACCOUNT,
      csrf: CSRF,
    } as CommunityHostContext["session"],
    owner: {
      accountId: "11111111-1111-4111-8111-111111111111",
      authorId: AUTHOR,
      communityId: COMMUNITY,
      generation: "g",
    },
    capabilities: {} as CommunityHostContext["capabilities"],
    feed,
  });
  const owner = captureCommunityOwner(context);
  disposers.push(() => owner.dispose());

  const transport: typeof fetch = async (input) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === `/api/public/posts/${POST_ID}/proof`) {
      proofCalls++;
      return Response.json({
        schema: "pirate.community-publication-proof/1",
        transactionHash: TX_HASH,
        post: {
          communityId: COMMUNITY,
          postId: POST_ID,
          authorId: AUTHOR,
          revision: 1,
          media: [{ role: "audio", sha256: AUDIO_SHA, byteLength: 320_044 }],
        },
      });
    }
    if (path === `/api/media/songs/${POST_ID}`) {
      mediaSongCalls++;
      if (pending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json({
        version: "pirate.community-video-song-facts/1",
        communityId: COMMUNITY,
        postId: POST_ID,
        postRevision: 1,
        songKey: "song-key",
        songRevision: 1,
        audioRevision: 1,
        audioSha256: AUDIO_SHA.slice(2),
        durationSamples: samples,
        title: "Harbor Lights",
        audioUrl: `/api/public/posts/${POST_ID}/audio`,
      });
    }
    if (path === "/api/media/capability") {
      return Response.json({
        publicPosting: { allowed: true, reason: "" },
        privateReview: { allowed: true, reason: "" },
      });
    }
    if (path === `/api/media/songs/${POST_ID}/preflight`) {
      if (preflightMode === "pending")
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      if (preflightMode === "server500")
        return Response.json({ error: "internal_error" }, { status: 500 });
      return Response.json({
        state: "ready",
        song_post_id: POST_ID,
        audio_revision: 1,
        canonical_duration_samples: samples,
        interval_policy: {
          min_clip_duration_samples: 3 * 48_000,
          max_clip_duration_samples: 15 * 48_000,
          policy_revision: 1,
          sample_rate_hz: 48_000,
        },
        interval: { accepted: true },
      });
    }
    throw new Error(`unexpected request ${path}`);
  };

  const { ports } = createCommunityVideoPorts({
    owner,
    http: communityHttp(owner, transport),
    media: mediaClient(() => CSRF, transport),
    storage: {
      exclusive: (work) => work(),
      load: async () => null,
      save: async () => {},
      remove: async () => {},
    },
    transport,
  });

  const plans: SongPlanState[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={ports.songReader}
          songs={ports.songPicker}
          preflight={ports.songPreflight}
          store={createMemoryExcerptDraftStore()}
          onPlan={(plan) => plans.push(plan)}
        />
      ),
      host,
    ),
  );

  await waitUntil(() => {
    expect(host.querySelector("audio")).not.toBeNull();
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  const audio = host.querySelector("audio")!;
  Object.defineProperty(audio, "duration", { configurable: true, value: 20 });
  audio.dispatchEvent(new Event("loadedmetadata"));

  await vi.advanceTimersByTimeAsync(400);
  await flushMicrotasks();

  expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  // Exactly one request so far (single loop), and only the initial songReader proof.
  expect(mediaSongCalls).toBe(1);
  expect(proofCalls).toBe(1);
  expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe("Getting this song ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");

  // Single 5 s backoff retry; zero extra /proof calls while catalog_pending.
  await vi.advanceTimersByTimeAsync(4_599);
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(2);
  expect(proofCalls).toBe(1);

  // Hidden tab pauses; visible and online each check immediately.
  setDocumentVisibility("hidden");
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(2);
  setDocumentVisibility("visible");
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(3);
  expect(proofCalls).toBe(1);
  window.dispatchEvent(new Event("online"));
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(4);
  expect(proofCalls).toBe(1);

  // Reaching 5 minutes ends with failed (clearing Next spinner) + "This takes longer than usual" + "Try again".
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("failed");
  });
  expect(plans.at(-1)).toEqual({ kind: "failed", retryable: true, timedOut: true });
  expect(host.textContent).toContain("This takes longer than usual");
  const tryAgain = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Try again",
  );
  expect(tryAgain).toBeDefined();
  const callsAtTimeout = mediaSongCalls;
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(mediaSongCalls).toBe(callsAtTimeout);

  // Clicking Try again after catalog finishes transitions to ready, checks proof once, and announces once.
  pending = false;
  tryAgain!.click();
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("ready");
  });
  expect(proofCalls).toBe(2);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).not.toContain("Getting this song ready");

  // Direct measuring -> ready transition announces "Song is ready" once.
  const host2 = document.body.appendChild(document.createElement("div"));
  let measuring = true;
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={async () => ({
            postId: POST_ID,
            title: "Harbor Lights",
            audioUrl: "blob:song",
          })}
          songs={async () => ({ songs: [], nextCursor: null })}
          preflight={async () =>
            measuring
              ? { state: "measuring", song_post_id: POST_ID, retry_after_ms: 5_000 }
              : {
                  state: "ready",
                  song_post_id: POST_ID,
                  audio_revision: 1,
                  canonical_duration_samples: samples,
                  interval_policy: {
                    min_clip_duration_samples: 3 * 48_000,
                    max_clip_duration_samples: 15 * 48_000,
                    policy_revision: 1,
                    sample_rate_hz: 48_000,
                  },
                  interval: { accepted: true },
                }
          }
          store={createMemoryExcerptDraftStore()}
        />
      ),
      host2,
    ),
  );
  await waitUntil(() => {
    expect(host2.querySelector("audio")).not.toBeNull();
    expect(host2.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  const audio2 = host2.querySelector("audio")!;
  Object.defineProperty(audio2, "duration", { configurable: true, value: 20 });
  audio2.dispatchEvent(new Event("loadedmetadata"));
  await vi.advanceTimersByTimeAsync(400);
  await flushMicrotasks();
  expect(host2.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  measuring = false;
  await vi.advanceTimersByTimeAsync(4_600);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host2.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("ready");
  });
  const readyLive = [...host2.querySelectorAll<HTMLElement>('[role="status"]')].find(
    (node) => node.textContent?.trim() === "Song is ready",
  );
  expect(readyLive).toBeDefined();

  // Also verify catalog_pending on /preflight yields measuring and 5xx yields a retryable error rather than capability_unavailable.
  preflightMode = "pending";
  const answer = await ports.songPreflight({
    path: { communityId: COMMUNITY },
    body: { song_post_id: POST_ID },
  });
  expect(answer).toEqual({
    state: "measuring",
    song_post_id: POST_ID,
    retry_after_ms: 5_000,
  });
  preflightMode = "server500";
  await expect(
    ports.songPreflight({
      path: { communityId: COMMUNITY },
      body: { song_post_id: POST_ID },
    }),
  ).rejects.toMatchObject({ status: 500, retryable: true });
});

test("Use this song preparing and timeout messages render Arabic RTL under ?lang=ar", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  history.replaceState(null, "", "/?lang=ar");
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={async () => ({
            postId: POST_ID,
            title: "Harbor Lights",
            audioUrl: "blob:song",
          })}
          songs={async () => ({ songs: [], nextCursor: null })}
          preflight={async () => ({
            state: "measuring",
            song_post_id: POST_ID,
            retry_after_ms: 5_000,
          })}
          store={createMemoryExcerptDraftStore()}
        />
      ),
      host,
    ),
  );

  await waitUntil(() => {
    expect(host.querySelector("audio")).not.toBeNull();
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  const audio = host.querySelector("audio")!;
  Object.defineProperty(audio, "duration", { configurable: true, value: 20 });
  audio.dispatchEvent(new Event("loadedmetadata"));

  await vi.advanceTimersByTimeAsync(400);
  await flushMicrotasks();

  await waitUntil(() => {
    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent?.trim()).toBe("جارٍ تجهيز هذه الأغنية");
    expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
  });

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    const status = host.querySelector<HTMLElement>('[role="status"]');
    expect(status?.textContent?.trim()).toBe("يستغرق هذا وقتًا أطول من المعتاد");
    expect([status?.lang, status?.dir]).toEqual(["ar", "rtl"]);
  });
  const retry = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "حاول مرة أخرى",
  );
  expect([retry?.lang, retry?.dir]).toEqual(["ar", "rtl"]);
});

test("Use this song ends in Try again on a connection drop or server error before audio loads, never stuck waiting", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let mode: "measuring" | "offline" | "server500" = "measuring";
  let preflightCalls = 0;
  const plans: SongPlanState[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={async () => ({
            postId: POST_ID,
            title: "Harbor Lights",
            audioUrl: "blob:song",
          })}
          songs={async () => ({ songs: [], nextCursor: null })}
          preflight={async () => {
            preflightCalls++;
            if (mode === "offline") throw new TypeError("Failed to fetch");
            if (mode === "server500") throw new Error("server_error");
            return {
              state: "measuring",
              song_post_id: POST_ID,
              retry_after_ms: 5_000,
            };
          }}
          store={createMemoryExcerptDraftStore()}
          onPlan={(plan) => plans.push(plan)}
        />
      ),
      host,
    ),
  );

  // Audio metadata has NOT loaded (bounds().endMs === 0).
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  expect(preflightCalls).toBe(1);

  // Connection drop on retry leaves measuring and offers Try again.
  mode = "offline";
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[0]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("failed");
  });
  expect(plans.at(-1)).toEqual({ kind: "failed", retryable: true });
  const tryAgain1 = [...host.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === "Try again",
  );
  expect(tryAgain1).toBeDefined();
  const afterDrop = preflightCalls;
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(preflightCalls).toBe(afterDrop);

  // Clicking Try again restarts cleanly; a server 5xx on the next retry also ends in Try again.
  mode = "measuring";
  tryAgain1!.click();
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  mode = "server500";
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[0]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("failed");
  });
  expect(plans.at(-1)).toEqual({ kind: "failed", retryable: true });
  expect(
    [...host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Try again",
    ),
  ).toBe(true);
});

test("going really offline across a timer tick pauses waiting and recovers on online across Karaoke, Study, and Use this song", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  // 1. Karaoke: offline across the 5 s tick -> zero calls -> online asks once and continues backoff -> opens.
  let karaokeReady = false;
  const karaokeSong = vi.fn(async () => {
    if (karaokeReady) return readyKaraokeSong();
    throw new LearningServiceError(404, "karaoke_preparing", "preparing");
  });
  const karaokeHost = document.body.appendChild(document.createElement("div"));
  const stopKaraoke = render(
    () => (
      <KaraokePage
        postId={POST_ID}
        title="Harbor Lights"
        account={ACCOUNT}
        csrf={CSRF}
        serviceMode="internal"
        signInPermission
        port={{
          playbackUrl: () => undefined,
          song: karaokeSong,
          attempt: vi.fn(async () => ({ state: "none" as const })),
          ticket: vi.fn(async () => {
            throw new Error("unused");
          }),
          request: async () => {
            throw new Error("unused");
          },
          dispose: vi.fn(),
        }}
        createCapture={idleCapture}
        onExit={() => {}}
      />
    ),
    karaokeHost,
  );
  disposers.push(stopKaraoke);
  await waitUntil(() => {
    expect(karaokeHost.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(karaokeSong).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(2_000);
  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(15_000);
  await flushMicrotasks();
  expect(karaokeSong).toHaveBeenCalledTimes(1);
  expect(karaokeHost.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  expect(karaokeHost.querySelector('[role="alert"]')).toBeNull();

  // Reconnecting asks once; still preparing continues normal backoff, then opens on next tick.
  setNavigatorOnline(true);
  await flushMicrotasks();
  expect(karaokeSong).toHaveBeenCalledTimes(2);
  expect(karaokeHost.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  karaokeReady = true;
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[1]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(karaokeHost.textContent).toContain("Meet me by the old harbor");
  });
  stopKaraoke();
  disposers.pop();
  karaokeHost.remove();

  // 2. Study: offline across the 5 s tick -> zero calls -> online asks once and opens.
  let studyPending = true;
  let studyCalls = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/session")
      return Response.json({
        authenticated: true,
        mossAddress: ACCOUNT,
        authorId: AUTHOR,
        csrf: CSRF,
      });
    if (path === "/api/study/song") {
      studyCalls++;
      if (studyPending)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      return Response.json(studySongFixture());
    }
    if (path === "/api/study/lessons")
      return Response.json(activeLessonFixture());
    throw new Error(`unexpected fetch ${path}`);
  });
  const studyHost = document.body.appendChild(document.createElement("div"));
  const stopStudy = render(
    () => (
      <StudyPage
        account={ACCOUNT}
        postId={POST_ID}
        title="Harbor Lights"
        csrf={CSRF}
        studyRuntime="private-v5"
        onExit={() => {}}
      />
    ),
    studyHost,
  );
  disposers.push(stopStudy);
  await waitUntil(() => {
    expect(studyHost.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  });
  expect(studyCalls).toBe(1);

  await vi.advanceTimersByTimeAsync(2_000);
  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(15_000);
  await flushMicrotasks();
  expect(studyCalls).toBe(1);
  expect(studyHost.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");

  studyPending = false;
  setNavigatorOnline(true);
  await waitUntil(() => {
    expect(studyHost.textContent).toContain("Hold me close by the pier");
  });
  expect(studyCalls).toBe(2);
  stopStudy();
  disposers.pop();
  studyHost.remove();

  // 3. Use this song: offline across the 5 s tick -> zero calls -> online asks once and reaches ready.
  const samples = 20 * 48_000;
  let mediaMeasuring = true;
  let preflightCalls = 0;
  const videoHost = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <SongExcerptComposer
          communityId={COMMUNITY}
          personaId="member"
          initialSong={{ postId: POST_ID, communityId: COMMUNITY }}
          read={async () => ({
            postId: POST_ID,
            title: "Harbor Lights",
            audioUrl: "blob:song",
          })}
          songs={async () => ({ songs: [], nextCursor: null })}
          preflight={async () => {
            preflightCalls++;
            return mediaMeasuring
              ? { state: "measuring", song_post_id: POST_ID, retry_after_ms: 5_000 }
              : {
                  state: "ready",
                  song_post_id: POST_ID,
                  audio_revision: 1,
                  canonical_duration_samples: samples,
                  interval_policy: {
                    min_clip_duration_samples: 3 * 48_000,
                    max_clip_duration_samples: 15 * 48_000,
                    policy_revision: 1,
                    sample_rate_hz: 48_000,
                  },
                  interval: { accepted: true },
                };
          }}
          store={createMemoryExcerptDraftStore()}
        />
      ),
      videoHost,
    ),
  );
  await waitUntil(() => {
    expect(videoHost.querySelector("audio")).not.toBeNull();
    expect(videoHost.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");
  });
  const audio = videoHost.querySelector("audio")!;
  Object.defineProperty(audio, "duration", { configurable: true, value: 20 });
  audio.dispatchEvent(new Event("loadedmetadata"));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(preflightCalls).toBe(1);

  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(15_000);
  await flushMicrotasks();
  expect(preflightCalls).toBe(1);
  expect(videoHost.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("measuring");

  mediaMeasuring = false;
  setNavigatorOnline(true);
  await waitUntil(() => {
    expect(videoHost.querySelector("[data-song-plan]")?.getAttribute("data-song-plan")).toBe("ready");
  });
  expect(preflightCalls).toBe(2);
});

test("a phone that wakes after six minutes without a connection stays waiting until online, then asks once before checking the five-minute cap", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

  const mountKaraoke = (isReady: () => boolean) => {
    const song = vi.fn(async () => {
      if (isReady()) return readyKaraokeSong();
      throw new LearningServiceError(404, "karaoke_preparing", "preparing");
    });
    const host = document.body.appendChild(document.createElement("div"));
    const stop = render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={{
            playbackUrl: () => undefined,
            song,
            attempt: vi.fn(async () => ({ state: "none" as const })),
            ticket: vi.fn(async () => {
              throw new Error("unused");
            }),
            request: async () => {
              throw new Error("unused");
            },
            dispose: vi.fn(),
          }}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      host,
    );
    disposers.push(stop);
    return {
      host,
      song,
      unmount: () => {
        stop();
        disposers.pop();
        host.remove();
      },
    };
  };

  // Case 1: wakes after 6 minutes still offline, keeps waiting with exit available, then opens when online arrives.
  let ready = false;
  const first = mountKaraoke(() => ready);
  await waitUntil(() => {
    expect(first.host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(first.song).toHaveBeenCalledTimes(1);

  setDocumentVisibility("hidden");
  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  await flushMicrotasks();
  expect(first.song).toHaveBeenCalledTimes(1);

  // Waking still offline sends nothing and does not end the wait.
  setDocumentVisibility("visible");
  await vi.advanceTimersByTimeAsync(30_000);
  await flushMicrotasks();
  expect(first.song).toHaveBeenCalledTimes(1);
  expect(first.host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  expect(first.host.textContent).toContain("It opens by itself.");
  expect(first.host.querySelector('button[aria-label="Back"]')).not.toBeNull();
  expect([...first.host.querySelectorAll("button")].map((b) => b.textContent?.trim())).not.toContain("Try again");

  // Reconnecting asks once immediately and opens the finished song.
  ready = true;
  setNavigatorOnline(true);
  await waitUntil(() => {
    expect(first.host.textContent).toContain("Meet me by the old harbor");
  });
  expect(first.song).toHaveBeenCalledTimes(2);
  first.unmount();

  // Case 2: wakes after 6 minutes still offline, reconnects while still preparing -> asks once, then ends in Try again.
  const second = mountKaraoke(() => false);
  await waitUntil(() => {
    expect(second.host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  expect(second.song).toHaveBeenCalledTimes(1);

  setDocumentVisibility("hidden");
  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  setDocumentVisibility("visible");
  await vi.advanceTimersByTimeAsync(30_000);
  await flushMicrotasks();
  expect(second.song).toHaveBeenCalledTimes(1);
  expect(second.host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");

  setNavigatorOnline(true);
  await flushMicrotasks();
  expect(second.song).toHaveBeenCalledTimes(2);
  await waitUntil(() => {
    expect(second.host.querySelector("h1")?.textContent?.trim()).toBe("This takes longer than usual");
  });
  expect(
    [...second.host.querySelectorAll("button")].some(
      (b) => b.textContent?.trim() === "Try again",
    ),
  ).toBe(true);
  await vi.advanceTimersByTimeAsync(60_000);
  await flushMicrotasks();
  expect(second.song).toHaveBeenCalledTimes(2);
  second.unmount();

  // Case 3: online returns first while still hidden after 6 minutes; showing the page comes last and asks once.
  let thirdReady = false;
  const third = mountKaraoke(() => thirdReady);
  await waitUntil(() => {
    expect(third.host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  setDocumentVisibility("hidden");
  setNavigatorOnline(false);
  await vi.advanceTimersByTimeAsync(6 * 60_000);
  setNavigatorOnline(true);
  await vi.advanceTimersByTimeAsync(30_000);
  await flushMicrotasks();
  expect(third.song).toHaveBeenCalledTimes(1);

  thirdReady = true;
  setDocumentVisibility("visible");
  await waitUntil(() => {
    expect(third.host.textContent).toContain("Meet me by the old harbor");
  });
  expect(third.song).toHaveBeenCalledTimes(2);
  third.unmount();
});

test("Karaoke keeps waiting through a dropped connection or 5xx until SONG_PREPARE_MAX_MS", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let step = 0;
  const song = vi.fn(async () => {
    step++;
    if (step === 1) throw new LearningServiceError(404, "karaoke_preparing", "preparing");
    if (step === 2) throw new TypeError("Failed to fetch");
    if (step === 3) throw new LearningServiceError(503, "learning_unavailable", "down");
    return readyKaraokeSong();
  });
  const port: OperatorKaraokePort = {
    playbackUrl: () => undefined,
    song,
    attempt: vi.fn(async () => ({ state: "none" as const })),
    ticket: vi.fn(async () => {
      throw new Error("unused");
    }),
    request: async () => {
      throw new Error("unused");
    },
    dispose: vi.fn(),
  };
  const host = document.body.appendChild(document.createElement("div"));
  const stop = render(
    () => (
      <KaraokePage
        postId={POST_ID}
        title="Harbor Lights"
        account={ACCOUNT}
        csrf={CSRF}
        serviceMode="internal"
        signInPermission
        port={port}
        createCapture={idleCapture}
        onExit={() => {}}
      />
    ),
    host,
  );
  disposers.push(stop);

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[0]);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(2);
  expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[1]);
  await flushMicrotasks();
  expect(song).toHaveBeenCalledTimes(3);
  expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[2]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.textContent).toContain("Meet me by the old harbor");
  });
  stop();
  disposers.pop();
  host.remove();

  // Persistent 5xx still stops cleanly at SONG_PREPARE_MAX_MS.
  let persistCalls = 0;
  const failingSong = vi.fn(async () => {
    persistCalls++;
    if (persistCalls === 1) throw new LearningServiceError(404, "karaoke_preparing", "preparing");
    throw new LearningServiceError(502, "learning_unavailable", "down");
  });
  const host2 = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <KaraokePage
          postId={POST_ID}
          title="Harbor Lights"
          account={ACCOUNT}
          csrf={CSRF}
          serviceMode="internal"
          signInPermission
          port={{ ...port, song: failingSong }}
          createCapture={idleCapture}
          onExit={() => {}}
        />
      ),
      host2,
    ),
  );
  await waitUntil(() => {
    expect(host2.querySelector("h1")?.textContent?.trim()).toBe("Getting Karaoke ready");
  });
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host2.querySelector("h1")?.textContent?.trim()).toBe("This takes longer than usual");
  });
});

test("Study keeps waiting through a dropped connection or 5xx until SONG_PREPARE_MAX_MS", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let songCalls = 0;
  let persistError = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input), location.href).pathname;
    if (path === "/api/session")
      return Response.json({
        authenticated: true,
        mossAddress: ACCOUNT,
        authorId: AUTHOR,
        csrf: CSRF,
      });
    if (path === "/api/study/song") {
      songCalls++;
      if (songCalls === 1)
        return Response.json({ error: "catalog_pending" }, { status: 503 });
      if (persistError)
        return Response.json({ error: "learning_unavailable" }, { status: 503 });
      if (songCalls === 2) throw new TypeError("Failed to fetch");
      if (songCalls === 3)
        return Response.json({ error: "learning_unavailable" }, { status: 502 });
      return Response.json(studySongFixture());
    }
    if (path === "/api/study/lessons")
      return Response.json(activeLessonFixture());
    throw new Error(`unexpected fetch ${path}`);
  });

  const host = document.body.appendChild(document.createElement("div"));
  const stop = render(
    () => (
      <StudyPage
        account={ACCOUNT}
        postId={POST_ID}
        title="Harbor Lights"
        csrf={CSRF}
        studyRuntime="private-v5"
        onExit={() => {}}
      />
    ),
    host,
  );
  disposers.push(stop);

  await waitUntil(() => {
    expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  });
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[0]);
  await flushMicrotasks();
  expect(songCalls).toBe(2);
  expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[1]);
  await flushMicrotasks();
  expect(songCalls).toBe(3);
  expect(host.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  expect(host.querySelector('[role="alert"]')).toBeNull();

  await vi.advanceTimersByTimeAsync(SONG_PREPARE_DELAYS_MS[2]);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host.textContent).toContain("Hold me close by the pier");
  });
  stop();
  disposers.pop();
  host.remove();

  // Persistent 5xx stops cleanly at SONG_PREPARE_MAX_MS.
  songCalls = 0;
  persistError = true;
  const host2 = document.body.appendChild(document.createElement("div"));
  disposers.push(
    render(
      () => (
        <StudyPage
          account={ACCOUNT}
          postId={POST_ID}
          title="Harbor Lights"
          csrf={CSRF}
          studyRuntime="private-v5"
          onExit={() => {}}
        />
      ),
      host2,
    ),
  );
  await waitUntil(() => {
    expect(host2.querySelector("h1")?.textContent?.trim()).toBe("Getting Study ready");
  });
  await vi.advanceTimersByTimeAsync(SONG_PREPARE_MAX_MS);
  await flushMicrotasks();
  await waitUntil(() => {
    expect(host2.querySelector("h1")?.textContent?.trim()).toBe("This takes longer than usual");
  });
});
