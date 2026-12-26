// Withdrawn-song handling in web Study and Karaoke HTTP transport:
// 1. An already-open Study lesson stops at once on 404 public_song_not_found
//    without calling refresh/reconcile or uploading audio, removes the lyric
//    card, and shows "This song is no longer here." (EN/AR) with Go Home / Exit.
// 2. Opening Study from a feed card still on screen (owner.song skipping
//    /api/study/song) or directly without a card song shows the same terminal
//    screen with no Try again or New lesson loop, and Karaoke's learningRequest
//    maps public_song_not_found to the same message (EN/AR).
import { render } from "@solidjs/web";
import { afterEach, expect, test, vi } from "vitest";
import type { StudyLesson, StudySong } from "../../../packages/study/lesson.ts";
import { createStudyClient } from "../src/study/client.ts";
import { createOperatorStudyingClient } from "../src/study/operator-studying-adapter.ts";
import { StudyingRouteView } from "../src/study/studying-route-view.tsx";
import type { StudyingRecorder } from "../src/study/studying-route-model.ts";
import { StudyPage } from "../src/study/page.tsx";
import {
  LearningServiceError,
  learningRequest,
} from "../src/karaoke/operator-learning-http.ts";

const COMMUNITY = `0x${"2".repeat(64)}`;
const POSTS = `0x${"1".repeat(40)}`;
const POST_ID = `0x${"3".repeat(64)}`;
const LESSON_ID = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = `0x${"7".repeat(40)}`;
const CSRF = "fixture-csrf";
const LYRIC = "Hold me close by the pier";

const disposers: Array<() => void> = [];

afterEach(() => {
  disposers.splice(0).reverse().forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, "", "/");
});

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
    lessonId: LESSON_ID,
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
        text: LYRIC,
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

const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (node) => node.textContent?.trim() === text,
  );

async function press(host: HTMLElement, text: string) {
  const control = await vi.waitFor(() => {
    const found = button(host, text);
    expect(found).toBeDefined();
    return found!;
  });
  control.click();
}

const sessionReply = () =>
  Response.json({
    authenticated: true,
    mossAddress: ACCOUNT,
    csrf: CSRF,
    blocked: false,
  });

const goneReply = () =>
  Response.json({ error: "public_song_not_found" }, { status: 404 });

test.each([
  ["/", "This song is no longer here.", "Go Home", false],
  ["/?lang=ar", "لم تعد هذه الأغنية هنا.", "العودة إلى الرئيسية", true],
] as const)(
  "an open web Study lesson ends at once when the song is withdrawn (%s)",
  async (url, expectedTitle, expectedHome, expectRtl) => {
    history.replaceState(null, "", url);
    const lesson = activeLessonFixture();
    let withdrawn = false;
    const calls: Array<{ method: string; path: string }> = [];

    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(
          input instanceof Request ? input.url : String(input),
          location.href,
        );
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        calls.push({ method, path: parsed.pathname });
        if (parsed.pathname === "/api/session") return sessionReply();
        if (method === "POST" && parsed.pathname === "/api/study/lessons") {
          return Response.json(lesson, {
            headers: { "x-study-lesson": "open" },
          });
        }
        if (withdrawn && parsed.pathname.startsWith("/api/study/lessons/")) {
          return goneReply();
        }
        throw new Error(`Unexpected request: ${method} ${parsed.pathname}`);
      },
    );

    const recorder: StudyingRecorder = {
      start: async () => {},
      stop: async () => ({
        audio: new Blob(["audio"], { type: "audio/webm" }),
        contentType: "audio/webm",
        durationMs: 1_500,
      }),
      cancel: async () => {},
    };
    const onExit = vi.fn();
    const client = createStudyClient(
      studySongFixture(),
      () => CSRF,
      undefined,
      undefined,
      undefined,
      undefined,
      ACCOUNT,
      { kind: "private" },
    );
    const port = createOperatorStudyingClient(client);
    const host = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <StudyingRouteView
            postId={POST_ID}
            client={port}
            recorder={recorder}
            onExit={onExit}
          />
        ),
        host,
      ),
    );

    await vi.waitFor(() => expect(host.textContent).toContain(LYRIC));
    withdrawn = true;

    await press(host, "Record");
    await press(host, "Stop");

    await vi.waitFor(() => expect(host.textContent).toContain(expectedTitle));
    expect(host.textContent).not.toContain(LYRIC);
    expect(host.textContent).not.toContain("Couldn’t load your result");
    expect(host.textContent).not.toContain("This lesson ended");
    expect(button(host, "Try again")).toBeUndefined();
    expect(button(host, "New lesson")).toBeUndefined();
    if (expectRtl) {
      expect(host.querySelector('[lang="ar"][dir="rtl"]')).not.toBeNull();
    }

    expect(
      calls.filter(
        (call) =>
          call.method === "POST" &&
          call.path === `/api/study/lessons/${LESSON_ID}/attempts`,
      ),
    ).toHaveLength(1);
    expect(
      calls.filter(
        (call) =>
          call.method === "GET" &&
          call.path === `/api/study/lessons/${LESSON_ID}`,
      ),
    ).toHaveLength(0);
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(0);
    expect(
      calls.filter((call) => call.path.endsWith("/abandon")),
    ).toHaveLength(0);

    await press(host, expectedHome);
    expect(onExit).toHaveBeenCalledTimes(1);
  },
);

test.each([
  ["/", "This song is no longer here.", "Go Home", false],
  ["/?lang=ar", "لم تعد هذه الأغنية هنا.", "العودة إلى الرئيسية", true],
] as const)(
  "opening Study from a still-visible card or direct link shows the terminal gone screen and Karaoke maps public_song_not_found (%s)",
  async (url, expectedTitle, expectedHome, expectRtl) => {
    history.replaceState(null, "", url);
    const calls: Array<{ method: string; path: string }> = [];

    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const parsed = new URL(
          input instanceof Request ? input.url : String(input),
          location.href,
        );
        const method = init?.method ?? (input instanceof Request ? input.method : "GET");
        calls.push({ method, path: parsed.pathname });
        if (parsed.pathname === "/api/session") return sessionReply();
        if (
          parsed.pathname === "/api/study/lessons" ||
          parsed.pathname === "/api/study/song" ||
          parsed.pathname === "/api/karaoke/song"
        ) {
          return goneReply();
        }
        throw new Error(`Unexpected request: ${method} ${parsed.pathname}`);
      },
    );

    const onCardExit = vi.fn();
    const cardHost = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <StudyPage
            postId={POST_ID}
            title="Harbor Lights"
            account={ACCOUNT}
            csrf={CSRF}
            studyRuntime="private-v5"
            song={studySongFixture()}
            onExit={onCardExit}
          />
        ),
        cardHost,
      ),
    );

    await vi.waitFor(() =>
      expect(cardHost.textContent).toContain(expectedTitle),
    );
    expect(cardHost.textContent).not.toContain("Couldn’t load this lesson");
    expect(cardHost.textContent).not.toContain("Couldn’t save");
    expect(button(cardHost, "Try again")).toBeUndefined();
    expect(button(cardHost, "New lesson")).toBeUndefined();
    if (expectRtl) {
      expect(cardHost.querySelector('[lang="ar"][dir="rtl"]')).not.toBeNull();
    }
    expect(calls.filter((c) => c.path === "/api/study/song")).toHaveLength(0);
    expect(
      calls.filter(
        (c) => c.method === "POST" && c.path === "/api/study/lessons",
      ),
    ).toHaveLength(1);

    await press(cardHost, expectedHome);
    expect(onCardExit).toHaveBeenCalledTimes(1);

    // Direct entry without a card song hits /api/study/song via learningRequest.
    const onDirectExit = vi.fn();
    const directHost = document.body.appendChild(document.createElement("div"));
    disposers.push(
      render(
        () => (
          <StudyPage
            postId={POST_ID}
            title="Harbor Lights"
            account={ACCOUNT}
            csrf={CSRF}
            studyRuntime="private-v5"
            onExit={onDirectExit}
          />
        ),
        directHost,
      ),
    );

    await vi.waitFor(() =>
      expect(directHost.textContent).toContain(expectedTitle),
    );
    expect(button(directHost, "Try again")).toBeUndefined();
    expect(button(directHost, "New lesson")).toBeUndefined();
    await press(directHost, expectedHome);
    expect(onDirectExit).toHaveBeenCalledTimes(1);

    // Karaoke HTTP transport maps public_song_not_found to the same localized words.
    const karaokeError = await learningRequest(
      `/api/karaoke/song?postId=${POST_ID}`,
      { account: ACCOUNT, csrf: CSRF, opening: true },
    ).catch((err) => err);
    expect(karaokeError).toBeInstanceOf(LearningServiceError);
    expect(karaokeError).toMatchObject({
      status: 404,
      code: "public_song_not_found",
      message: expectedTitle,
    });
  },
);
