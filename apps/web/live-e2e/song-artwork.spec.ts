import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);

/** Deterministic 2-second silent 8 kHz mono 8-bit PCM WAV (decodes cleanly with duration === 2). */
function makeSilentWav(seconds = 2): Buffer {
  const sampleRate = 8000;
  const dataSize = sampleRate * seconds;
  const buf = Buffer.alloc(44 + dataSize, 128);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".jpg": "image/jpeg",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

// Real 64x64 solid-blue JPEG (decodes with naturalWidth === 64 in Chromium).
const VALID_COVER_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCABAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnKKKK/az89CiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/Z",
  "base64",
);

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481";
const AUTHOR_ID = "0x" + "c".repeat(64);
const POST_WITH_COVER = "0x" + "1".repeat(64);
const POST_WITHOUT_COVER = "0x" + "2".repeat(64);
const POST_BROKEN_COVER = "0x" + "3".repeat(64);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startSongArtworkServer() {
  const audioBytes = makeSilentWav(2);
  let audioRequests = 0;
  let artworkRequests = 0;
  let origin = "";

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", origin || "http://127.0.0.1")
      .pathname;
    if (pathname === "/.well-known/pirate-client.json") {
      json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        canonicalOrigin: origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
      return;
    }
    if (pathname === "/api/capabilities") {
      json(res, 200, {
        schema: "pirate.community-capabilities/1",
        signIn: false,
        creatorConnection: false,
        upload: false,
        publication: false,
        publicVideo: false,
        policyVersion: "pirate.community/1",
      });
      return;
    }
    if (pathname === "/api/session") {
      json(res, 401, { error: "not_authenticated" });
      return;
    }
    if (pathname === "/api/public/authors") {
      json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_ID,
            authorId: AUTHOR_ID,
            revision: 0,
            displayName: null,
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
      return;
    }
    if (pathname === "/api/public/community") {
      json(res, 200, {
        communityId: COMMUNITY_ID,
        name: "Harbor Sound",
        description: "Community songs",
        posts: [
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_WITH_COVER,
              authorId: AUTHOR_ID,
              title: "Harbor Lights",
              language: "en",
              rating: "general",
            },
            audioUrl: `/api/public/posts/${POST_WITH_COVER}/audio`,
            artworkUrl: `/api/public/posts/${POST_WITH_COVER}/artwork`,
            postUrl: `/#song-${POST_WITH_COVER}`,
            transactionHash: "0x" + "1".repeat(64),
          },
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_WITHOUT_COVER,
              authorId: AUTHOR_ID,
              title: "Low Tide",
              language: "en",
              rating: "general",
            },
            audioUrl: `/api/public/posts/${POST_WITHOUT_COVER}/audio`,
            postUrl: `/#song-${POST_WITHOUT_COVER}`,
            transactionHash: "0x" + "2".repeat(64),
          },
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_BROKEN_COVER,
              authorId: AUTHOR_ID,
              title: "Broken Cover Demo",
              language: "en",
              rating: "general",
            },
            audioUrl: `/api/public/posts/${POST_BROKEN_COVER}/audio`,
            artworkUrl: `/api/public/posts/${POST_BROKEN_COVER}/artwork`,
            postUrl: `/#song-${POST_BROKEN_COVER}`,
            transactionHash: "0x" + "3".repeat(64),
          },
        ],
      });
      return;
    }
    if (pathname === `/api/public/posts/${POST_WITH_COVER}/artwork`) {
      artworkRequests++;
      res.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "content-length": String(VALID_COVER_JPEG.length),
      });
      res.end(VALID_COVER_JPEG);
      return;
    }
    if (pathname === `/api/public/posts/${POST_BROKEN_COVER}/artwork`) {
      artworkRequests++;
      json(res, 503, { error: "public_ipfs_unavailable" });
      return;
    }
    if (/^\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/.test(pathname)) {
      audioRequests++;
      res.writeHead(200, {
        "content-type": "audio/wav",
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        "content-length": String(audioBytes.length),
      });
      res.end(audioBytes);
      return;
    }

    const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    try {
      const bytes = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
      });
      res.end(bytes);
    } catch {
      const html = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    }
  });

  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("listen failed");
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    audioRequests: () => audioRequests,
    artworkRequests: () => artworkRequests,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

for (const viewport of [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
] as const) {
  test(`song cover art, missing/unavailable fallbacks, and click-to-load audio (${viewport.name} ${viewport.width}x${viewport.height})`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const server = await startSongArtworkServer();
    try {
      // 1. Your Songs list renders cover art for admitted cover, music-note fallback when absent or 503.
      await page.goto(`${server.origin}/#/songs`, {
        waitUntil: "domcontentloaded",
      });
      const withCoverBtn = page.getByRole("button", { name: "Harbor Lights" });
      const withoutCoverBtn = page.getByRole("button", { name: "Low Tide" });
      const brokenCoverBtn = page.getByRole("button", {
        name: "Broken Cover Demo",
      });
      await expect(withCoverBtn).toBeVisible();
      await expect(withoutCoverBtn).toBeVisible();
      await expect(brokenCoverBtn).toBeVisible();

      const coverImg = withCoverBtn.locator("img");
      await expect(coverImg).toHaveAttribute(
        "src",
        `/api/public/posts/${POST_WITH_COVER}/artwork`,
      );
      await expect
        .poll(() =>
          coverImg.evaluate(
            (el: HTMLImageElement) => el.complete && el.naturalWidth > 0,
          ),
        )
        .toBe(true);

      await expect(withoutCoverBtn.locator("img")).toHaveCount(0);
      await expect(withoutCoverBtn.locator("svg")).toHaveCount(1);

      // Broken 503 artwork switches to the designed music-note icon fallback rather than a broken <img>.
      await expect(brokenCoverBtn.locator("img")).toHaveCount(0);
      await expect(brokenCoverBtn.locator("svg")).toHaveCount(1);
      expect(server.audioRequests()).toBe(0);

      // 2. Feed cards preserve cover art and fallbacks without prefetching audio.
      await page.goto(`${server.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      const feedWithCover = page.locator(
        `[data-community-post="${POST_WITH_COVER}"]`,
      );
      const feedWithoutCover = page.locator(
        `[data-community-post="${POST_WITHOUT_COVER}"]`,
      );
      const feedBrokenCover = page.locator(
        `[data-community-post="${POST_BROKEN_COVER}"]`,
      );
      await expect(feedWithCover.locator("img")).toHaveAttribute(
        "src",
        `/api/public/posts/${POST_WITH_COVER}/artwork`,
      );
      await expect
        .poll(() =>
          feedWithCover
            .locator("img")
            .evaluate(
              (el: HTMLImageElement) => el.complete && el.naturalWidth > 0,
            ),
        )
        .toBe(true);
      await expect(feedWithoutCover.locator("img")).toHaveCount(0);
      await expect(feedBrokenCover.locator("img")).toHaveCount(0);
      expect(server.audioRequests()).toBe(0);

      // 3. Song detail with admitted cover art: shows thumbnail before Play, zero audio requests, loads duration on Play.
      await page.goto(`${server.origin}/#song-${POST_WITH_COVER}`, {
        waitUntil: "domcontentloaded",
      });
      const detailImg = page.locator("[data-song-player] img");
      await expect(detailImg).toHaveAttribute(
        "src",
        `/api/public/posts/${POST_WITH_COVER}/artwork`,
      );
      await expect
        .poll(() =>
          detailImg.evaluate(
            (el: HTMLImageElement) => el.complete && el.naturalWidth > 0,
          ),
        )
        .toBe(true);
      await expect(page.locator("[data-song-player] audio")).not.toHaveAttribute(
        "src",
        /.+/,
      );
      await expect(page.locator("[data-song-time]")).toHaveCount(0);
      expect(server.audioRequests()).toBe(0);

      // Click Play -> fetches audio once and shows loaded audio duration in the inline scrubber.
      await page
        .getByRole("button", { name: "Play Harbor Lights", exact: true })
        .click();
      await expect.poll(() => server.audioRequests()).toBe(1);
      await expect(page.locator("[data-song-time]")).toBeVisible();
      await expect
        .poll(() =>
          page.locator("[data-song-player] audio").evaluate((el: HTMLAudioElement) =>
            Number.isFinite(el.duration) && el.duration > 0,
          ),
        )
        .toBe(true);

      // 4. Song detail without cover art and with 503 broken cover art both show the designed fallback.
      await page.goto(`${server.origin}/#song-${POST_WITHOUT_COVER}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.getByRole("heading", { name: "Low Tide", exact: true }),
      ).toBeVisible();
      await expect(page.locator("[data-song-player] img")).toHaveCount(0);

      await page.goto(`${server.origin}/#song-${POST_BROKEN_COVER}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.getByRole("heading", { name: "Broken Cover Demo", exact: true }),
      ).toBeVisible();
      await expect(page.locator("[data-song-player] img")).toHaveCount(0);
    } finally {
      await server.close();
    }
  });
}
