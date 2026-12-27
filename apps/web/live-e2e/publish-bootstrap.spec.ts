import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "1".repeat(64);
const AUTHOR_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const MOSS_ADDRESS = "0x" + "3".repeat(40);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startFixture(state: {
  failFeed: boolean;
  feedGate: Promise<void> | null;
  profileStatus: 200 | 401 | 503;
  delayProfileMs: number;
}) {
  let origin = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/.well-known/pirate-client.json") {
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        name: "Harbor Lights",
        canonicalOrigin: origin,
        defaultLanguage: "en",
        postsContract: "0x" + "9".repeat(40),
        chainId: 6343,
      });
    }
    if (p === "/api/public/community")
      return json(res, 200, { communityId: COMMUNITY_ID, name: "Harbor Lights" });
    if (p === "/api/session") {
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: MOSS_ADDRESS,
        csrf: "fixture-csrf",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: "off",
      });
    }
    if (p === "/api/capabilities") {
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        signIn: true,
        creatorConnection: false,
        upload: true,
        publication: true,
        membership: false,
        study: false,
        rewards: false,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (p === "/api/live/posts")
      return json(res, 200, { schema: "pirate.community-live-posts/1", communityId: COMMUNITY_ID, livePosts: [] });
    if (p === "/api/feed") {
      if (state.feedGate) await state.feedGate;
      if (state.failFeed) return json(res, 503, { error: "feed_unavailable" });
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: [],
      });
    }
    if (p === "/api/profile/owner") {
      if (state.delayProfileMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayProfileMs));
      }
      if (state.profileStatus === 401) {
        return json(res, 401, { error: "unauthorized" });
      }
      if (state.profileStatus === 503) {
        return json(res, 503, { error: "profile_unavailable" });
      }
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: ACCOUNT_ID,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: "Harbor Artist",
          bio: null,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, publicMedia: false, handles: false },
      });
    }
    if (p === "/api/public/authors") {
      return json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [],
      });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });
    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream" });
      res.end(buf);
    } catch {
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(idx);
    }
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });
  return {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        // The page can still poll during teardown. Stop accepting connections
        // before closing requests that are still active.
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

test("publish route surfaces single actionable retry on failed first load, clears stale banner while retry is pending, and distinguishes unavailable profile from 401 authority loss", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = {
    failFeed: true,
    feedGate: null as Promise<void> | null,
    profileStatus: 200 as 200 | 401 | 503,
    delayProfileMs: 0,
  };
  const srv = await startFixture(state);
  try {
    // 1. Failed first load (GET /api/feed -> 503) with valid publisher session
    await page.goto(`${srv.origin}/#/publish`, { waitUntil: "domcontentloaded" });
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("alert")).toContainText("Couldn’t load this page");
    await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
    await expect(page.getByText("Loading composer")).toHaveCount(0);
    await expect(
      page.getByText("You were signed out"),
    ).toHaveCount(0);

    // 2. Retry held pending on /api/feed -> ONLY Loading composer… (no stale error banner!)
    let releaseFeed!: () => void;
    state.failFeed = false;
    state.feedGate = new Promise<void>((r) => {
      releaseFeed = r;
    });
    state.delayProfileMs = 400;
    await retry.click();
    await expect(page.getByText("Loading composer")).toBeVisible({ timeout: 3000 });
    await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
    await expect(page.getByText("Couldn’t load this page")).toHaveCount(0);
    await expect(
      page.getByText("You were signed out"),
    ).toHaveCount(0);

    // Release /api/feed -> profile still delayed -> Loading composer… then composer mounts
    releaseFeed();
    state.feedGate = null;
    await expect(
      page.locator('input[type="file"][aria-label="Upload audio"]'),
    ).toBeAttached({ timeout: 5000 });
    await expect(page.getByText("Loading composer")).toHaveCount(0);

    // 3. Unavailable profile (HTTP 503 on /api/profile/owner after bootstrap succeeds)
    // renders a retryable ErrorState whose Try again recovers once the endpoint returns 200.
    state.delayProfileMs = 0;
    state.profileStatus = 503;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("alert")).toContainText(
      "Couldn’t load your profile",
      { timeout: 5000 },
    );
    await expect(page.getByText("Loading composer")).toHaveCount(0);
    const retryProfile = page.getByRole("button", {
      name: "Try again",
      exact: true,
    });
    await expect(retryProfile).toBeVisible();
    state.profileStatus = 200;
    await retryProfile.click();
    await expect(
      page.locator('input[type="file"][aria-label="Upload audio"]'),
    ).toBeAttached({ timeout: 5000 });

    // 4. Authority loss (HTTP 401 on /api/profile/owner) says so calmly, with a
    // Sign in action and no Try again button.
    state.profileStatus = 401;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "You were signed out" })).toBeVisible({
      timeout: 5000,
    });
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Loading composer")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Try again", exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }).first(),
    ).toBeVisible();
  } finally {
    await srv.close();
  }
});

for (const replacement of ["damaged", "readable"]) {
  test(`Delete video needs fresh confirmation after a ${replacement} replacement`, async ({ page }) => {
    const srv = await startFixture({ failFeed: false, feedGate: null, profileStatus: 200, delayProfileMs: 0 });
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.route("**/api/capabilities", async (route) => {
        const response = await route.fetch();
        await route.fulfill({ json: { ...await response.json(), publicVideo: true } });
      });
      await page.goto(srv.origin + "/#/publish");
      const video = page.getByRole("button", { name: "Post a video", exact: true });
      await expect(video).toBeVisible();

      // Write through a separate IndexedDB connection between the two presses.
      const cell = (revision?: number) => page.evaluate(async ({ communityId, accountId, revision, replacement }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open("pirate-community-composer-v1", 1);
          request.onupgradeneeded = () => request.result.createObjectStore("records");
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        try {
          const key = JSON.stringify([communityId, accountId, "media"]);
          const digest = async (data: ArrayBuffer) =>
            Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
              (byte) => byte.toString(16).padStart(2, "0")).join("");
          if (revision) {
            const bytes = new TextEncoder().encode("take " + revision).buffer;
            const song = { communityId, songKey: "fixture", songRevision: 1, durationSamples: 480000, title: "Fixture" };
            const intent = {
              requestId: "take-" + revision, songKey: song.songKey, songRevision: 1,
              startSample: 0, durationSamples: 240000, purpose: "public-feed", publicConsent: true,
              bytes: bytes.byteLength, recordingSha256: await digest(bytes),
            };
            const value = {
              accountId, communityId, song, intent, rating: "general", pending: null,
              version: revision === 1 ? "unknown" : "pirate.media-attempt/1",
              file: { encoding: "bytes/1", bytes, type: "video/mp4", name: "take.mp4", lastModified: 1 },
              intentDigest: replacement === "damaged" ? "damaged" : await digest(new TextEncoder().encode(JSON.stringify(intent)).buffer),
              status: { id: "fixture", purpose: "public-feed", state: "ready", canRetry: false, expiresAt: 2000000000000 },
            };
            await new Promise<void>((resolve, reject) => {
              const tx = db.transaction("records", "readwrite");
              tx.objectStore("records").put({ revision, value }, key);
              tx.oncomplete = () => resolve();
              tx.onabort = () => reject(tx.error);
            });
          }
          return await new Promise((resolve, reject) => {
            const read = db.transaction("records").objectStore("records").get(key);
            read.onsuccess = () => resolve(read.result.value
              ? [read.result.revision, new TextDecoder().decode(read.result.value.file.bytes)]
              : null);
            read.onerror = () => reject(read.error);
          });
        } finally {
          db.close();
        }
      }, { communityId: COMMUNITY_ID, accountId: ACCOUNT_ID, revision, replacement });

      await cell(1);
      await video.click();
      const warning = page.getByText("Your last video can’t be opened here.");
      const start = page.getByRole("button", { name: "Start over", exact: true });
      const confirm = page.getByRole("button", { name: "Delete video", exact: true });
      await expect(warning).toBeVisible();
      await start.click();
      await expect(confirm).toBeVisible();
      await cell(2);
      await confirm.click();
      await expect(confirm).toBeHidden();
      if (replacement === "readable") {
        await expect(page.getByText("Video uploaded", { exact: true })).toBeVisible();
        await expect(warning).toBeHidden();
        expect(await cell()).toEqual([2, "take 2"]);
      } else {
        await expect(start).toBeEnabled();
        await expect(warning).toBeVisible();
        expect(await cell()).toEqual([2, "take 2"]);
        await start.click();
        await confirm.click();
        await expect(page.locator("[data-song-choice-screen]")).toBeVisible();
        expect(await cell()).toBeNull();
      }
    } finally {
      await srv.close();
    }
  });
}
