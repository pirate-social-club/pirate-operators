// A page that has to wait until the chain confirms, over the built application.
// Ways it can fail: the page says only that something went wrong; it stays there
// until somebody presses; it asks the server without a pause; it says it in
// English to somebody who reads Arabic; posting is refused as not available here
// although it comes back, or stays away after it has.
import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { fixtureOwner } from "./account-fixture.ts";
import { openingAnswer } from "./capabilities-fixture.ts";

const origin = "https://waiting-community.example";
const hex = (digit: string, length = 64) => "0x" + digit.repeat(length);
const communityId = hex("2"), postId = hex("3"), authorId = hex("8"), address = hex("7", 40);
const song = { chainId: 6343, postsContract: hex("1", 40), communityId, postId, lyricRevision: 1 };
const full = {
  schema: "pirate.community-capabilities/1",
  membership: false, signIn: true, creatorConnection: false, upload: true, publication: true,
  policyVersion: "fixture", study: true, studyRuntime: "private-v5", learningServiceMode: "internal",
};
const lesson = () => ({
  schema: "pirate.study.lesson/1", kind: "say-it-back", lessonId: "22222222-2222-4222-8222-222222222222", song,
  startedAt: Date.now(), expiresAt: Date.now() + 3_600_000, completedAt: null, status: "active", completionReason: null, lastAttempt: null,
  current: {
    line: { ...song, lineId: hex("4"), lineVersion: 1, text: "Hold me close", language: "en", manifestDigest: hex("5") },
    presentationNumber: 1, takeNumber: 1, attempt: null,
  },
  progress: { total: 4, resolved: 0, mastered: 0, presentations: 0, presentationCap: 12, firstPassGraded: 0, firstPassCorrect: 0 },
  qualification: "not_evaluated",
});

async function serve(page: Page, state: { slow: boolean; closed: boolean }) {
  const asked: string[] = [];
  const bodies: Record<string, () => object> = {
    "/.well-known/pirate-client.json": () => ({
      schema: "pirate.community-client-config/1", communityId, canonicalOrigin: origin, apiBase: "/api",
      protocolVersions: [1], defaultLanguage: "en", supportedLanguages: ["en"], mirrors: [],
    }),
    "/api/public/community": () => ({ communityId, name: "Waiting fixture", posts: [{
      manifest: { schema: "pirate.community-post/2", ...song, authorId, title: "Fixture song", rating: "general", language: "en" },
      audioUrl: "/fixture.mp3", postUrl: "/posts/fixture", lyricsText: "Hold me close",
    }] }),
    // The server leaves posting out of both answers while the chain is slow.
    "/api/session": () => ({
      authenticated: true, authorId, mossAddress: address, csrf: "fixture-csrf", creator: null,
      pendingConnection: null, publicResults: "unavailable", publisher: !state.slow,
    }),
    "/api/capabilities": () => (state.slow ? { ...openingAnswer(full), waiting: true } : full),
    "/api/capabilities/opening": () => openingAnswer(full),
    "/api/study/song": () => song,
    "/api/study/lessons": lesson,
    "/api/profile/owner": () => fixtureOwner(communityId, "11111111-1111-4111-8111-111111111111", authorId),
    "/api/notifications": () => ({ items: [] }),
  };
  await page.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith("/api/") || path.startsWith("/.well-known/")) {
      asked.push(path);
      if (state.closed && path === "/api/study/song")
        return route.fulfill({ status: 503, json: { error: "community_configuration_changed" } });
      const body = bodies[path];
      return route.fulfill(body ? { json: body() } : { status: 404, json: { error: "not_found" } });
    }
    const file = resolve("dist/live", path.startsWith("/app/assets/") ? path.slice(1) : "index.html");
    return route.fulfill({
      contentType: ({ ".js": "application/javascript", ".css": "text/css" } as Record<string, string>)[extname(file)] ?? "text/html",
      body: await readFile(file),
    });
  });
  return asked;
}

for (const [language, title, line] of [
  ["en", "Waiting for the network", "This page goes on by itself."],
  ["ar", "في انتظار الشبكة", "ستتابع هذه الصفحة من تلقاء نفسها."],
] as const)
  test(`Study says what it waits for and opens by itself, ${language}`, async ({ page }) => {
    test.setTimeout(60_000);
    const state = { slow: false, closed: true }, asked = await serve(page, state);
    await page.goto(`${origin}/?study=${postId}&lang=${language}`);
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await expect(page.getByText(line)).toBeVisible();
    if (language === "ar") await expect(page.getByText(line)).toHaveAttribute("dir", "rtl");
    await page.waitForTimeout(3_000);
    expect(asked.filter((path) => path === "/api/study/song"), "it leaves the server alone meanwhile").toHaveLength(1);
    state.closed = false;
    await expect(page.getByText("Hold me close").first()).toBeVisible({ timeout: 20_000 });
  });

test("posting says what it waits for and comes back by itself", async ({ page }) => {
  test.setTimeout(60_000);
  const state = { slow: true, closed: false };
  await serve(page, state);
  await page.goto(`${origin}/#/publish`);
  await expect(page.getByText("Waiting for the network", { exact: true })).toBeVisible();
  await expect(page.getByText("Posting comes back by itself.")).toBeVisible();
  await expect(page.getByText("Not available here")).toHaveCount(0);
  state.slow = false;
  await expect(page.getByText("Posting comes back by itself.")).toHaveCount(0, { timeout: 20_000 });
  await expect(page.getByText("Not available here")).toHaveCount(0);
  await expect(page.locator('input[type="file"][aria-label="Upload audio"]')).toBeAttached();
});
