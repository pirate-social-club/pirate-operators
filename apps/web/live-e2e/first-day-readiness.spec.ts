// Built-app Playwright tests for first-day readiness around newly posted songs,
// short-lyric songs, the video song picker, and "Make a video".
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { fixtureOwner } from "./account-fixture.ts";
import { openingAnswer } from "./capabilities-fixture.ts";

const origin = "https://first-day.example";
const hex = (digit: string, length = 64) => `0x${digit.repeat(length)}` as const;
const communityId = hex("2");
const postsContract = hex("1", 40);
const freshPostId = hex("3");
const shortPostId = hex("4");
const authorId = hex("8");
const address = hex("7", 40);
const txHash = hex("e");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const silence = (seconds: number) => {
  const size = seconds * 16_000;
  const wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + size, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(size, 40);
  return wav;
};

const audioWav = silence(20);
const audioSha256 = `0x${createHash("sha256").update(audioWav).digest("hex")}` as const;

const fullCaps = {
  schema: "pirate.community-capabilities/1",
  membership: false,
  signIn: true,
  creatorConnection: false,
  upload: false,
  publication: false,
  policyVersion: "fixture",
  study: true,
  studyRuntime: "private-v5",
  learningServiceMode: "internal",
  publicVideo: true,
  publicVideoPublishing: true,
};

const freshSongKey = songKeyOf({
  chainId: 6343,
  posts: postsContract,
  communityId,
  postId: freshPostId,
});
const shortSongKey = songKeyOf({
  chainId: 6343,
  posts: postsContract,
  communityId,
  postId: shortPostId,
});

const studySong = {
  chainId: 6343,
  postsContract,
  communityId,
  postId: freshPostId,
  lyricRevision: 1,
};

const lesson = () => ({
  schema: "pirate.study.lesson/1",
  kind: "say-it-back",
  lessonId: "22222222-2222-4222-8222-222222222222",
  song: studySong,
  startedAt: Date.now(),
  expiresAt: Date.now() + 3_600_000,
  completedAt: null,
  status: "active",
  completionReason: null,
  lastAttempt: null,
  current: {
    line: {
      ...studySong,
      lineId: hex("5"),
      lineVersion: 1,
      text: "First harbor line",
      language: "en",
      manifestDigest: hex("6"),
    },
    presentationNumber: 1,
    takeNumber: 1,
    attempt: null,
  },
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
});

type KaraokePhase =
  | "catalog_pending"
  | "karaoke_preparing"
  | "karaoke_coming_tomorrow"
  | "karaoke_timing_unavailable"
  | "ready";

interface FixtureState {
  posts: readonly Record<string, unknown>[];
  videos?: readonly Record<string, unknown>[];
  karaokePhase: KaraokePhase;
  studyPending: boolean;
  mediaPending: boolean;
}

const freshFeedPost = {
  manifest: {
    schema: "pirate.community-post/4",
    postId: freshPostId,
    authorId,
    title: "Harbor Lights",
    rating: "general",
    language: "en",
  },
  audioUrl: `/api/public/posts/${freshPostId}/audio`,
  postUrl: `/#song-${freshPostId}`,
  transactionHash: txHash,
  lyricsText: "First harbor line\nSecond harbor line\nThird harbor line\nFourth harbor line",
  practice: { chainId: 6343, postsContract },
};

const shortFeedPost = {
  manifest: {
    schema: "pirate.community-post/4",
    postId: shortPostId,
    authorId,
    title: "Short Refrain",
    rating: "general",
    language: "en",
  },
  audioUrl: `/api/public/posts/${shortPostId}/audio`,
  postUrl: `/#song-${shortPostId}`,
  transactionHash: txHash,
  lyricsText: "One short line",
  practice: { chainId: 6343, postsContract, study: false },
};

const FIVE_MIN_STEPS = [
  5_000, 10_000, 20_000,
  30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000, 30_000,
  25_000,
];

async function installPausedClock(page: Page) {
  // Pause on the empty page. A timestamp read from a running page can
  // already be in the past by the time Playwright sends it back.
  const now = Date.now();
  await page.clock.install({ time: now - 60_000 });
  await page.clock.pauseAt(now);
}

async function drainPageTasks(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const turn = (next: () => void) => {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => next();
          ch.port2.postMessage(0);
        };
        turn(() => turn(resolve));
      }),
  );
}

async function advanceForResponse(page: Page, pathSuffix: string, ms: number) {
  const response = page.waitForResponse((res) =>
    new URL(res.url()).pathname.endsWith(pathSuffix),
  );
  await page.clock.runFor(ms);
  await (await response).finished();
  await drainPageTasks(page);
}

async function serve(page: Page, state: FixtureState) {
  const samples = 20 * 48_000;
  const counts = {
    karaoke: 0,
    attempt: 0,
    studySong: 0,
    proof: 0,
    mediaSong: 0,
  };
  await page.route(`${origin}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/.well-known/pirate-client.json") {
      return route.fulfill({
        json: {
          schema: "pirate.community-client-config/1",
          communityId,
          canonicalOrigin: origin,
          apiBase: "/api",
          protocolVersions: [1],
          defaultLanguage: "en",
          supportedLanguages: ["en"],
          mirrors: [],
          publicVideo: true,
        },
      });
    }
    if (path === "/.well-known/pirate-community.json") {
      return route.fulfill({
        json: {
          schema: "pirate.community-config/1",
          communityId,
          chainId: 6343,
          postsContract,
        },
      });
    }
    if (path === "/api/public/community") {
      return route.fulfill({
        json: {
          communityId,
          name: "Harbor Collective",
          posts: state.posts,
        },
      });
    }
    if (path === "/api/feed") {
      return route.fulfill({
        json: {
          schema: "pirate.community-feed/1",
          communityId,
          posts: state.posts,
        },
      });
    }
    if (path === "/api/public/authors") {
      return route.fulfill({
        json: {
          schema: "pirate.community-profile-list/1",
          communityId,
          profiles: [],
        },
      });
    }
    if (path === "/api/session") {
      return route.fulfill({
        json: {
          authenticated: true,
          authorId,
          mossAddress: address,
          csrf: "fixture-csrf",
          creator: null,
          pendingConnection: null,
          publicResults: "unavailable",
          publisher: false,
        },
      });
    }
    if (path === "/api/capabilities") return route.fulfill({ json: fullCaps });
    if (path === "/api/capabilities/opening")
      return route.fulfill({ json: openingAnswer(fullCaps) });
    if (path === "/api/profile/owner") {
      return route.fulfill({
        json: fixtureOwner(
          communityId,
          "11111111-1111-4111-8111-111111111111",
          authorId,
        ),
      });
    }
    if (path === "/api/notifications") return route.fulfill({ json: { items: [] } });
    if (path === "/api/media/feed") {
      return route.fulfill({
        json: { version: MEDIA_VERSION, cursor: null, items: state.videos ?? [] },
      });
    }
    if (path.endsWith("/playback")) return;
    if (path === `/api/public/posts/${freshPostId}/karaoke`) {
      counts.karaoke++;
      if (state.karaokePhase === "catalog_pending")
        return route.fulfill({ status: 503, json: { error: "catalog_pending" } });
      if (state.karaokePhase !== "ready")
        return route.fulfill({ status: 404, json: { error: state.karaokePhase } });
      return route.fulfill({
        json: {
          lines: [
            {
              lineId: hex("5"),
              ordinal: 0,
              text: "First harbor line",
              startMs: 0,
              endMs: 2_000,
              words: [{ text: "First", startMs: 0, endMs: 800 }],
            },
          ],
          segments: [],
        },
      });
    }
    if (path === `/api/karaoke/posts/${freshPostId}/instrumental` || path === `/api/public/posts/${freshPostId}/audio`) {
      return route.fulfill({ contentType: "audio/wav", body: audioWav });
    }
    if (path === "/api/karaoke/attempt") {
      counts.attempt++;
      return route.fulfill({ json: { state: "none" } });
    }
    if (path === "/api/study/song") {
      counts.studySong++;
      if (state.studyPending)
        return route.fulfill({ status: 503, json: { error: "catalog_pending" } });
      return route.fulfill({ json: studySong });
    }
    if (path === "/api/study/lessons") {
      return route.fulfill({ json: lesson() });
    }
    if (path === `/api/public/posts/${freshPostId}/proof`) {
      counts.proof++;
      return route.fulfill({
        json: {
          schema: "pirate.community-publication-proof/1",
          transactionHash: txHash,
          post: {
            communityId,
            postId: freshPostId,
            authorId,
            revision: 1,
            media: [{ role: "audio", sha256: audioSha256, byteLength: audioWav.length }],
          },
        },
      });
    }
    if (path === `/api/media/songs/${freshPostId}`) {
      counts.mediaSong++;
      if (state.mediaPending)
        return route.fulfill({ status: 503, json: { error: "catalog_pending" } });
      return route.fulfill({
        json: {
          version: "pirate.community-video-song-facts/1",
          communityId,
          postId: freshPostId,
          postRevision: 1,
          songKey: freshSongKey,
          songRevision: 1,
          audioRevision: 1,
          audioSha256: audioSha256.slice(2),
          durationSamples: samples,
          title: "Harbor Lights",
          audioUrl: `/api/public/posts/${freshPostId}/audio`,
        },
      });
    }
    if (path === "/api/media/capability") {
      return route.fulfill({
        json: {
          publicPosting: { allowed: true, reason: "" },
          privateReview: { allowed: true, reason: "" },
        },
      });
    }
    if (path === `/api/media/songs/${freshPostId}/preflight`) {
      const interval = request.postDataJSON()?.interval;
      return route.fulfill({
        json: {
          state: "ready",
          song_post_id: freshPostId,
          audio_revision: 1,
          canonical_duration_samples: samples,
          interval_policy: {
            min_clip_duration_samples: 3 * 48_000,
            max_clip_duration_samples: 15 * 48_000,
            policy_revision: 1,
            sample_rate_hz: 48_000,
          },
          interval: interval ? { accepted: true } : null,
        },
      });
    }
    if (path.startsWith("/api/")) {
      return route.fulfill({ status: 404, json: { error: "not_found" } });
    }
    const file = resolve("dist/live", path.startsWith("/app/assets/") ? path.slice(1) : "index.html");
    return route.fulfill({
      contentType: TYPES[extname(file)] ?? "text/html; charset=utf-8",
      body: await readFile(file),
    }).catch(() => undefined);
  });
  return counts;
}

test("Karaoke backs off on a set clock, skips /attempt on retries, announces and focuses main when ready", async ({ page }) => {
  await installPausedClock(page);
  const state: FixtureState = {
    posts: [freshFeedPost],
    karaokePhase: "catalog_pending",
    studyPending: false,
    mediaPending: false,
  };
  const counts = await serve(page, state);
  await page.goto(`${origin}/#song-${freshPostId}`);
  const karaokeLink = page.getByRole("link", { name: "Karaoke", exact: true });
  await expect(karaokeLink).toBeVisible();
  await karaokeLink.click();

  await expect(page.getByRole("heading", { name: "Getting Karaoke ready", level: 1 })).toBeVisible();
  await drainPageTasks(page);
  await expect(page.getByText("It opens by itself.", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  expect(counts.karaoke).toBe(1);
  expect(counts.attempt).toBe(0);

  // 5 s backoff: no poll at 4.9 s, poll #2 at 5 s without calling /attempt.
  state.karaokePhase = "karaoke_preparing";
  await page.clock.runFor(4_900);
  expect(counts.karaoke).toBe(1);
  await advanceForResponse(page, "/karaoke", 200);
  expect(counts.karaoke).toBe(2);
  expect(counts.attempt).toBe(0);

  // 10 s backoff opens Karaoke, asks /attempt once, announces once, and focuses main.
  state.karaokePhase = "ready";
  await page.clock.runFor(9_900);
  expect(counts.karaoke).toBe(2);
  await advanceForResponse(page, "/karaoke", 200);
  await expect(page.getByText("First harbor line").first()).toBeVisible();
  expect(counts.attempt).toBe(1);
  await expect(
    page.getByRole("status").filter({ hasText: "Karaoke is ready" }),
  ).toHaveCount(1);
  await expect(page.locator(".live-karaoke main")).toBeFocused();
});

test("Karaoke shows calm non-polling pages for coming later and unavailable, and stops at 5 minutes with Try again", async ({ page }) => {
  await installPausedClock(page);
  const state: FixtureState = {
    posts: [freshFeedPost],
    karaokePhase: "karaoke_coming_tomorrow",
    studyPending: false,
    mediaPending: false,
  };
  const counts = await serve(page, state);

  await page.goto(`${origin}/?sing=${freshPostId}`);
  await expect(page.getByRole("heading", { name: "Karaoke comes later", level: 1 })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  const laterCalls = counts.karaoke;
  expect(counts.attempt).toBe(0);
  await page.clock.runFor(60_000);
  expect(counts.karaoke).toBe(laterCalls);

  state.karaokePhase = "karaoke_timing_unavailable";
  await page.goto(`${origin}/?sing=${freshPostId}`);
  await expect(page.getByRole("heading", { name: "Karaoke isn’t available for this song", level: 1 })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  const unavailCalls = counts.karaoke;
  expect(counts.attempt).toBe(0);
  await page.clock.runFor(60_000);
  expect(counts.karaoke).toBe(unavailCalls);

  // Preparing caps at 5 minutes and switches to "This takes longer than usual" + "Try again".
  state.karaokePhase = "karaoke_preparing";
  await page.goto(`${origin}/#song-${freshPostId}`);
  const link = page.getByRole("link", { name: "Karaoke", exact: true });
  await expect(link).toBeVisible();
  const startCalls = counts.karaoke;
  await link.click();
  await expect(page.getByRole("heading", { name: "Getting Karaoke ready", level: 1 })).toBeVisible();
  await drainPageTasks(page);
  expect(counts.karaoke).toBe(startCalls + 1);
  for (const step of FIVE_MIN_STEPS) {
    const before = counts.karaoke;
    await advanceForResponse(page, "/karaoke", step);
    expect(counts.karaoke).toBe(before + 1);
  }
  await expect(page.getByRole("heading", { name: "This takes longer than usual", level: 1 })).toBeVisible();
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  const atTimeout = counts.karaoke;
  await page.clock.runFor(60_000);
  expect(counts.karaoke).toBe(atTimeout);

  state.karaokePhase = "ready";
  await retry.click();
  await expect(page.getByText("First harbor line").first()).toBeVisible();
});

test("Study hides on short-lyric songs everywhere and waits calmly on a set clock", async ({ page }) => {
  await installPausedClock(page);
  const state: FixtureState = {
    posts: [shortFeedPost, freshFeedPost],
    videos: [
      {
        id: "00000000-0000-4000-8000-000000000001",
        songKey: shortSongKey,
        songRevision: 1,
        title: "Short Refrain",
        readyAt: Date.now(),
        playbackUrl: "/api/media/00000000-0000-4000-8000-000000000001/playback",
        durationMs: 4000,
      },
    ],
    karaokePhase: "ready",
    studyPending: true,
    mediaPending: false,
  };
  const counts = await serve(page, state);

  // Video home rail omits Study on the short-lyric song.
  await page.goto(`${origin}/#/`);
  await expect(page.getByRole("button", { name: "Karaoke", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Study", exact: true })).toHaveCount(0);

  // Song detail omits Study on the short-lyric song.
  await page.goto(`${origin}/#song-${shortPostId}`);
  await expect(page.getByRole("link", { name: "Karaoke", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Study", exact: true })).toHaveCount(0);

  // Your songs omits Study on the short-lyric song.
  await page.goto(`${origin}/#/songs`);
  await page.getByRole("button", { name: /Short Refrain/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("button", { name: "Karaoke" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Study" })).toHaveCount(0);

  // Direct URL to Study on the short-lyric song refuses calmly.
  await page.goto(`${origin}/?study=${shortPostId}`);
  await expect(page.getByRole("heading", { name: "Not available here" })).toBeVisible();

  // Tapping Study on a newly posted 4-line song waits calmly and opens on the 5 s check.
  await page.goto(`${origin}/#song-${freshPostId}`);
  const studyLink = page.getByRole("link", { name: "Study", exact: true });
  await expect(studyLink).toBeVisible();
  await studyLink.click();
  await expect(page.getByRole("heading", { name: "Getting Study ready", level: 1 })).toBeVisible();
  await drainPageTasks(page);
  await expect(page.getByText("It opens by itself.", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Go Home" })).toHaveCount(0);
  expect(counts.studySong).toBe(1);

  state.studyPending = false;
  await advanceForResponse(page, "/api/study/song", 5_100);
  await expect(page.getByText("First harbor line").first()).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Study is ready" }),
  ).toHaveCount(1);
  await expect(page.locator(".live-study-overlay main")).toBeFocused();
});

test("song picker with no songs says so in one short sentence without speaking of links, English and Arabic", async ({ page }) => {
  const state: FixtureState = {
    posts: [],
    karaokePhase: "ready",
    studyPending: false,
    mediaPending: false,
  };
  await serve(page, state);

  await page.goto(`${origin}/#/publish`);
  await page.locator('[data-post-kind="video"]').click();
  const searchEn = page.getByRole("searchbox", { name: "Search songs" });
  await expect(searchEn).toBeVisible();
  await expect(page.getByText("No songs yet.", { exact: true })).toBeVisible();
  await searchEn.fill("https://example.com/posts/harbor-lights");
  await expect(page.getByRole("button", { name: /link/i })).toHaveCount(0);
  await expect(page.getByText(/paste a.*link/i)).toHaveCount(0);

  await page.goto(`${origin}/?lang=ar#/publish`);
  await page.locator('[data-post-kind="video"]').click();
  const searchAr = page.getByRole("searchbox", { name: "ابحث عن أغنية" });
  await expect(searchAr).toBeVisible();
  await expect(searchAr).toHaveAttribute("lang", "ar");
  await expect(searchAr).toHaveAttribute("dir", "rtl");
  const emptyAr = page.getByText("لا توجد أغانٍ بعد.", { exact: true });
  await expect(emptyAr).toBeVisible();
  await expect(emptyAr).toHaveAttribute("lang", "ar");
  await expect(emptyAr).toHaveAttribute("dir", "rtl");
});

test("Use this song runs one loop without polling /proof, stops turning Next on timeout, and reaches ready", async ({ page }) => {
  await installPausedClock(page);
  const state: FixtureState = {
    posts: [freshFeedPost],
    karaokePhase: "ready",
    studyPending: false,
    mediaPending: true,
  };
  const counts = await serve(page, state);
  await page.goto(`${origin}/#song-${freshPostId}`);
  const optionsButton = page.getByRole("button", { name: "Post options" });
  await expect(optionsButton).toBeVisible();
  await optionsButton.click();
  await page.getByRole("menuitem", { name: "Make a video", exact: true }).click();
  await expect.poll(() => new URL(page.url()).hash).toBe("#/publish");

  const start = page.getByRole("group", { name: "Start", exact: true });
  await expect(start.getByText("Harbor Lights", { exact: true })).toBeVisible();
  await expect(start.getByText("Getting this song ready", { exact: true })).toBeVisible();
  await drainPageTasks(page);
  await expect(start.locator('[data-song-plan="measuring"]')).toHaveCount(1);
  await expect(start.getByRole("alert")).toHaveCount(0);
  await expect(start.getByRole("button", { name: "Try again" })).toHaveCount(0);
  const initialProofs = counts.proof;
  const initialMedia = counts.mediaSong;

  // Click Next once audio duration is known while measuring; it waits, then
  // stops turning once the 5-minute cap hits.
  const next = start.getByRole("button", { name: "Next", exact: true });
  await expect(next).toBeEnabled();
  await next.click();
  await expect(next).toHaveAttribute("aria-busy", "true");

  // Single 5 s backoff loop with zero extra /proof calls while catalog_pending.
  for (const step of FIVE_MIN_STEPS) {
    const before = counts.mediaSong;
    await advanceForResponse(page, `/api/media/songs/${freshPostId}`, step);
    expect(counts.mediaSong).toBe(before + 1);
    expect(counts.proof).toBe(initialProofs);
  }
  expect(counts.mediaSong).toBe(initialMedia + FIVE_MIN_STEPS.length);
  await expect(start.getByText("This takes longer than usual", { exact: true })).toBeVisible();
  const retry = start.getByRole("button", { name: "Try again", exact: true });
  await expect(retry).toBeVisible();
  await expect(next).not.toHaveAttribute("aria-busy", "true");

  // Once catalog_confirm finishes, Try again brings the plan cleanly to ready.
  state.mediaPending = false;
  await retry.click();
  await expect(start.locator('[data-song-plan="ready"]')).toHaveCount(1);
  await expect(start.getByText("Getting this song ready", { exact: true })).toHaveCount(0);
  await expect(
    start.getByRole("status").filter({ hasText: "Song is ready" }),
  ).toHaveCount(1);
  expect(counts.proof).toBe(initialProofs + 1);
});

test("a video still being made ready when its form closes appears on the open community page", async ({ page }) => {
  await page.clock.install();
  const id = "00000000-0000-4000-8000-000000000002";
  const clip = (n: number, readyAt: number) => ({
    id: `00000000-0000-4000-8000-00000000000${n}`, songKey: freshSongKey, songRevision: 1,
    title: `Harbor clip ${n}`, readyAt, durationMs: 4000,
    playbackUrl: `/api/media/00000000-0000-4000-8000-00000000000${n}/playback`,
  });
  const before = clip(1, Date.now() - 60_000);
  const state: FixtureState = {
    posts: [freshFeedPost], videos: [before], karaokePhase: "ready", studyPending: false, mediaPending: false,
  };
  await serve(page, state);
  let phase = "uploading", statuses = 0, lists = 0;
  const status = () => ({
    id, state: phase, purpose: "public-feed", canRetry: false, expiresAt: Date.now() + 86_400_000,
    ...(phase === "uploading" ? {} : { observedAt: Date.now(), steps: [
      { key: "converting", state: "current", startedAt: Date.now() },
      { key: "publishing", state: "todo", startedAt: null },
    ] }),
  });
  await page.route((url) => url.pathname === "/api/media" || url.pathname.startsWith(`/api/media/${id}`), (route) => {
    const method = route.request().method();
    if (method === "PUT") phase = "processing";
    if (method === "GET") statuses++;
    return route.fulfill({ json: status() });
  });
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/media/feed") lists++;
  });

  // Post a video through the form.
  await page.goto(`${origin}/#song-${freshPostId}`);
  await page.getByRole("button", { name: "Post options" }).click();
  await page.getByRole("menuitem", { name: "Make a video", exact: true }).click();
  const start = page.getByRole("group", { name: "Start", exact: true });
  await expect(start.locator('[data-song-plan="ready"]')).toHaveCount(1);
  await start.getByRole("button", { name: "Next", exact: true }).click();
  await page.locator('input[type="file"]').first().setInputFiles("test/dance-fixtures/paper-neutral-avc-aac.mp4");
  // The file is shorter than the part first offered: choose one that fits it.
  await page.getByRole("button", { name: "Change song", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect.poll(() => phase).toBe("processing");
  await page.getByRole("button", { name: "Close", exact: true }).first().click();

  // The community page opens without it.
  await expect.poll(() => new URL(page.url()).hash).toBe("#/community");
  const card = (video: string) => page.locator(`[data-community-post="${video}"]`);
  await expect(card(before.id)).toHaveCount(1);
  await expect(card(id)).toHaveCount(0);
  await card(before.id).locator("video").evaluate((video) => video.setAttribute("data-same", "yes"));

  // Until it is ready only its own status is asked for, not the list.
  const opened = lists;
  let asked = statuses;
  await page.clock.fastForward(16_000);
  await expect.poll(() => statuses).toBe(asked + 1);
  expect(lists).toBe(opened);
  await expect(card(id)).toHaveCount(0);

  phase = "ready";
  state.videos = [clip(2, Date.now()), before];
  await drainPageTasks(page);
  await page.clock.fastForward(16_000);
  await expect(card(id)).toHaveCount(1);
  expect(lists).toBe(opened + 1);
  // The card that was already there is the same one, so a playing video goes on.
  await expect(card(before.id).locator('video[data-same="yes"]')).toHaveCount(1);

  // Nothing is under way any more, so nothing more is asked.
  asked = statuses;
  for (let n = 0; n < 3; n++) {
    await page.clock.fastForward(16_000);
    await drainPageTasks(page);
  }
  expect(statuses).toBe(asked);
  expect(lists).toBe(opened + 1);
});
