import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const CLIP_PATH = resolve(
  fileURLToPath(
    new URL(
      "../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4",
      import.meta.url,
    ),
  ),
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".json": "application/json",
};

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481" as const;
const OTHER_COMMUNITY_ID =
  "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const POSTS_CONTRACT =
  "0x45dba0800412fb78ea5cedf7147e924f14d3c890" as const;
const POST_ID =
  "0x99d539e1562f5911da2f4f7fe6a9366d4dd49263b58168c0a9b26a18c023b17d" as const;
const AUTHOR_ID = "0x" + "c".repeat(64);

const DERIVED_SONG_KEY = songKeyOf({
  chainId: 6343,
  posts: POSTS_CONTRACT,
  communityId: COMMUNITY_ID,
  postId: POST_ID,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startDanceHomeServer(options: {
  bootstrapGate?: Promise<void>;
  communityIdentityGate?: Promise<void>;
  identityCommunityId?: string;
}) {
  const clipBytes = await readFile(CLIP_PATH);
  let origin = "";
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", origin || "http://127.0.0.1")
      .pathname;
    if (pathname === "/.well-known/pirate-client.json") {
      await options.bootstrapGate;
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
    if (pathname === "/.well-known/pirate-community.json") {
      await options.communityIdentityGate;
      json(res, 200, {
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: options.identityCommunityId ?? COMMUNITY_ID,
        postsContract: POSTS_CONTRACT,
      });
      return;
    }
    if (pathname === "/api/public/community") {
      await options.bootstrapGate;
      json(res, 200, {
        communityId: COMMUNITY_ID,
        name: "Harbor Sound",
        description: "Community songs",
        posts: [
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_ID,
              authorId: AUTHOR_ID,
              title: "Harbor Signal",
              language: "en",
              rating: "general",
            },
            audioUrl: `/api/public/posts/${POST_ID}/audio`,
            postUrl: `/#song-${POST_ID}`,
            transactionHash: "0x" + "1".repeat(64),
          },
        ],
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
        publicVideo: true,
        policyVersion: "pirate.community/1",
      });
      return;
    }
    if (pathname === "/api/session") {
      json(res, 401, { error: "not_authenticated" });
      return;
    }
    if (pathname === "/api/media/feed") {
      json(res, 200, {
        version: MEDIA_VERSION,
        items: [1, 2, 3].map((n) => ({
          id: `00000000-0000-4000-8000-00000000030${n}`,
          songKey: DERIVED_SONG_KEY,
          songRevision: 1,
          title: `Harbor Signal · Clip ${n}`,
          readyAt: 1796582400000 - n * 1000,
          playbackUrl: `/api/media/00000000-0000-4000-8000-00000000030${n}/playback`,
          durationMs: 4000,
        })),
        cursor: null,
      });
      return;
    }
    if (/^\/api\/media\/[a-f0-9-]{36}\/playback$/.test(pathname)) {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-length": String(clipBytes.length),
      });
      res.end(clipBytes);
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
  if (!addr || typeof addr === "string") throw new Error("server listen failed");
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose());
      }),
  };
}

test.describe("Dance Home preview cold-start song resolution", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("clicking the third visible song chip before community/feed identity is ready preserves the tap and opens #song-<postId>", async ({
    page,
  }) => {
    const bootstrapGate = deferred();
    const identityGate = deferred();
    const server = await startDanceHomeServer({
      bootstrapGate: bootstrapGate.promise,
      communityIdentityGate: identityGate.promise,
    });
    try {
      await page.goto(`${server.origin}/#/dance-home`, {
        waitUntil: "domcontentloaded",
      });
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);

      // Click the third visible chip while both bootstrap/feed and identity are held.
      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => location.hash)).toBe("#/dance-home");

      // Release bootstrap + feed first; identity is still held.
      bootstrapGate.resolve();
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => location.hash)).toBe("#/dance-home");

      // Release community identity; preserved tap opens the exact song detail.
      identityGate.resolve();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe(`#song-${POST_ID}`);
      await expect(page.getByRole("heading", { name: "Harbor Signal" })).toBeVisible();
    } finally {
      await server.close();
    }
  });

  test("navigating away before startup settles cancels the pending song tap", async ({
    page,
  }) => {
    const bootstrapGate = deferred();
    const identityGate = deferred();
    const server = await startDanceHomeServer({
      bootstrapGate: bootstrapGate.promise,
      communityIdentityGate: identityGate.promise,
    });
    try {
      await page.goto(`${server.origin}/#/dance-home`, {
        waitUntil: "domcontentloaded",
      });
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);

      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      await page.getByRole("button", { name: "Your Songs", exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe("#/songs");

      bootstrapGate.resolve();
      identityGate.resolve();
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => location.hash)).toBe("#/songs");
    } finally {
      await server.close();
    }
  });

  test("mismatched community identity fails closed to /#/songs once startup settles", async ({
    page,
  }) => {
    const bootstrapGate = deferred();
    const identityGate = deferred();
    const server = await startDanceHomeServer({
      bootstrapGate: bootstrapGate.promise,
      communityIdentityGate: identityGate.promise,
      identityCommunityId: OTHER_COMMUNITY_ID,
    });
    try {
      await page.goto(`${server.origin}/#/dance-home`, {
        waitUntil: "domcontentloaded",
      });
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);

      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      bootstrapGate.resolve();
      identityGate.resolve();

      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe("#/songs");
    } finally {
      await server.close();
    }
  });

  test("candidate default Home (/#/) renders the vertical feed cleanly with mobile Wallet access states and real song linking", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({});
    try {
      await page.goto(`${server.origin}/#/`, {
        waitUntil: "domcontentloaded",
      });
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);
      await expect(page.getByText(/Public video preview/i)).toHaveCount(0);
      await expect(page.getByText(/Not wired/i)).toHaveCount(0);
      await expect(page.getByText(/Reference dances/i)).toHaveCount(0);

      // Mobile bottom nav includes all five Paper destinations including Wallet.
      const footer = page.getByRole("navigation", {
        name: "Primary navigation",
        exact: true,
      });
      for (const label of [
        "For You",
        "Your Songs",
        "Wallet",
        "Notifications",
        "Profile",
      ]) {
        await expect(
          footer.getByRole("button", { name: label, exact: true }),
        ).toBeVisible();
      }

      // Opening the third visible song chip from default Home opens the exact song detail.
      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe(`#song-${POST_ID}`);
      await expect(
        page.getByRole("heading", { name: "Harbor Signal" }),
      ).toBeVisible();
      await expect(page.getByText("Unknown author")).toHaveCount(0);

      // Wallet tab reaches the honest disabled/access state on a rewards-off host.
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(chips).toHaveCount(3);
      await footer.getByRole("button", { name: "Wallet", exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => location.pathname))
        .toBe("/wallet");
      await expect(
        page.getByRole("heading", {
          name: "Wallet is not enabled on this community",
        }),
      ).toBeVisible();
    } finally {
      await server.close();
    }
  });
});
