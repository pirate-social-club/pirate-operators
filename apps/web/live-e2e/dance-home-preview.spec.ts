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

function makeSilentWav(seconds = 4): Buffer {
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
  signedIn?: boolean;
}) {
  const clipBytes = await readFile(CLIP_PATH);
  const audioBytes = makeSilentWav(4);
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
      if (options.signedIn) {
        json(res, 200, {
          authenticated: true,
          authorId: AUTHOR_ID,
          mossAddress: "0x1111111111111111111111111111111111111111",
          csrf: "preview-csrf",
          creator: null,
          pendingConnection: null,
          publicResults: "on",
          publisher: false,
        });
      } else {
        json(res, 401, { error: "not_authenticated" });
      }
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
    if (/^\/api\/public\/posts\/0x[0-9a-f]{64}\/audio$/.test(pathname)) {
      res.writeHead(200, {
        "content-type": "audio/wav",
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        "content-length": String(audioBytes.length),
      });
      res.end(audioBytes);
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

  test("explicit /#/dance-home gates clips on canonical bootstrap, then preserves cold-start song tap while community identity is pending", async ({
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
      // Canonical community bootstrap is still pending -> zero unvalidated clips may render.
      await page.waitForTimeout(400);
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);

      // Release canonical bootstrap while /.well-known/pirate-community.json is still held.
      bootstrapGate.resolve();
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);

      // Click the third visible chip while song-key identity is still held.
      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => location.hash)).toBe("#/dance-home");

      // Release community identity; preserved tap opens the exact song detail.
      identityGate.resolve();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe(`#song-${POST_ID}`);
      await expect(
        page.getByRole("heading", { name: "Harbor Signal" }),
      ).toBeVisible();
    } finally {
      bootstrapGate.resolve();
      identityGate.resolve();
      await server.close();
    }
  });

  test("navigating away before song-key identity settles cancels the pending song tap", async ({
    page,
  }) => {
    const identityGate = deferred();
    const server = await startDanceHomeServer({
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

      identityGate.resolve();
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => location.hash)).toBe("#/songs");
    } finally {
      identityGate.resolve();
      await server.close();
    }
  });

  test("mismatched community identity fails closed to /#/songs once song-key identity settles", async ({
    page,
  }) => {
    const identityGate = deferred();
    const server = await startDanceHomeServer({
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
      identityGate.resolve();

      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe("#/songs");
    } finally {
      identityGate.resolve();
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

      // Wallet tab reaches the designed Wallet anatomy in rewards-off state (unknown balance/rewards, gated actions).
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(chips).toHaveCount(3);
      await footer.getByRole("button", { name: "Wallet", exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => location.pathname))
        .toBe("/wallet");
      await expect(
        page.locator('[data-wallet-portfolio-state="rewards-off"]'),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Wallet", level: 1 }),
      ).toBeVisible();
      await expect(
        page.locator('[data-wallet-balance="unknown"]'),
      ).toHaveText("—");
      await expect(page.getByRole("button", { name: "Claim" })).toBeDisabled();
    } finally {
      await server.close();
    }
  });

  test("default Home (/#/) does not flash song list while capabilities are pending, then renders clips and real song linking", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({});
    const capsGate = deferred();
    try {
      await page.route("**/api/capabilities", async (route) => {
        await capsGate.promise;
        await route.continue();
      });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1300);
      // While capabilities are pending within the startup window, neither the song list nor unvalidated clips flash.
      await expect(page.locator("[data-community-post]")).toHaveCount(0);
      await expect(
        page.getByRole("heading", { name: "Harbor Sound" }),
      ).toHaveCount(0);
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);

      capsGate.resolve();
      const chips = page.locator("[data-media-song-link]");
      await expect(chips).toHaveCount(3);
      await chips.nth(2).scrollIntoViewIfNeeded();
      await chips.nth(2).click();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe(`#song-${POST_ID}`);
      await expect(
        page.getByRole("heading", { name: "Harbor Signal" }),
      ).toBeVisible();
    } finally {
      capsGate.resolve();
      await server.close();
    }
  });

  for (const routeHash of ["#/", "#/dance-home"] as const) {
    test(`invalid bootstrap identity fails closed with zero video clips on ${routeHash}`, async ({
      page,
    }) => {
      const server = await startDanceHomeServer({});
      const clientGate = deferred();
      try {
        await page.route("**/.well-known/pirate-client.json", async (route) => {
          await clientGate.promise;
          await route.fulfill({ json: { schema: "invalid" } });
        });
        await page.goto(`${server.origin}/${routeHash}`, {
          waitUntil: "domcontentloaded",
        });
        await page.waitForTimeout(600);
        // Neither #/ nor explicit #/dance-home may render unvalidated clips before canonical bootstrap passes.
        await expect(page.locator("[data-media-song-link]")).toHaveCount(0);
        clientGate.resolve();
        await expect(
          page.getByText(
            "This is not the live community. Open its canonical address.",
          ),
        ).toBeVisible();
        await expect(page.locator("[data-media-song-link]")).toHaveCount(0);
        await expect(page.locator("[data-media-post]")).toHaveCount(0);
      } finally {
        clientGate.resolve();
        await server.close();
      }
    });
  }

  test("song-only public listening remains usable on default Home when capabilities fail (503) or stall", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({});
    const stalledGate = deferred();
    try {
      // 1. Capabilities 503 failure -> song list renders immediately, zero clips.
      await page.route("**/api/capabilities", async (route) => {
        await route.fulfill({ status: 503, json: { error: "unavailable" } });
      });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "Harbor Sound", level: 1 }),
      ).toBeVisible();
      await expect(page.locator("[data-community-post]")).toHaveCount(1);
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);

      // 2. Capabilities held at 3.5s -> stays on vertical-feed skeleton with zero song-list interstitial, then renders clips cleanly.
      await page.unroute("**/api/capabilities");
      await page.route("**/api/capabilities", async (route) => {
        await stalledGate.promise;
        await route.continue();
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();
      await page.waitForTimeout(2500);
      await expect(page.locator("[data-community-post]")).toHaveCount(0);
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);
      stalledGate.resolve();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3, {
        timeout: 5000,
      });
    } finally {
      stalledGate.resolve();
      await server.close();
    }
  });

  test("refresh and scope invalidation clear stale vertical Home clips on community switch and post-load mismatch", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({ signedIn: true });
    let activeCommunityId: string = COMMUNITY_ID;
    let activeName = "Harbor Sound";
    let responseCommunityId: string | null = null;
    let publicVideoEnabled = false;
    let publicGate: Promise<void> | null = null;

    try {
      await page.route("**/.well-known/pirate-client.json", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.communityId = activeCommunityId;
        await route.fulfill({ response: res, json: body });
      });
      await page.route("**/api/public/community", async (route) => {
        if (publicGate) await publicGate;
        const res = await route.fetch();
        const body = await res.json();
        body.communityId = responseCommunityId ?? activeCommunityId;
        body.name = activeName;
        await route.fulfill({ response: res, json: body });
      });
      await page.route("**/api/capabilities", async (route) => {
        const res = await route.fetch();
        const body = await res.json();
        body.publicVideo = publicVideoEnabled;
        await route.fulfill({ response: res, json: body });
      });

      // 1. In-app refresh on /#/publish switches from song-only Community A to video-enabled Community B.
      await page.goto(`${server.origin}/#/publish`, {
        waitUntil: "domcontentloaded",
      });
      const tryAgain = page.getByRole("button", {
        name: "Try again",
        exact: true,
      });
      await expect(tryAgain).toBeVisible();

      let releasePublic!: () => void;
      publicGate = new Promise<void>((r) => (releasePublic = r));
      publicVideoEnabled = true;
      activeCommunityId = OTHER_COMMUNITY_ID;
      activeName = "Video Community B";
      await tryAgain.click();
      // Capabilities for Community B arrived while Community B bootstrap is held -> navigating to /#/ must NOT render unvalidated clips yet.
      await page.waitForTimeout(300);
      releasePublic();
      publicGate = null;
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        location.hash = "#/";
      });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);

      // 2. Reload onto Community A with publicVideo=false clears video feed cleanly back to song-only Home.
      publicVideoEnabled = false;
      activeCommunityId = COMMUNITY_ID;
      activeName = "Song Only Community";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", { name: "Song Only Community", level: 1 }),
      ).toBeVisible();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);

      // 3. Post-load identity mismatch during in-app refresh with publicVideo=true clears stale scope on both #/ and #/dance-home.
      await page.evaluate(() => {
        location.hash = "#/publish";
      });
      await expect(tryAgain).toBeVisible();
      publicVideoEnabled = true;
      responseCommunityId = "0x" + "5".repeat(64);
      await tryAgain.click();
      await expect(
        page.getByText(
          "This is not the live community. Open its canonical address.",
        ),
      ).toBeVisible();
      await page.evaluate(() => {
        location.hash = "#/";
      });
      await expect(
        page.getByText(
          "This is not the live community. Open its canonical address.",
        ),
      ).toBeVisible();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);
      await page.evaluate(() => {
        location.hash = "#/dance-home";
      });
      await expect(
        page.getByText(
          "This is not the live community. Open its canonical address.",
        ),
      ).toBeVisible();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(0);
    } finally {
      await server.close();
    }
  });

  test("delayed positive publicVideo:true at 3.5s keeps Paper vertical-feed skeleton with zero song-list interstitial, then transitions to vertical feed", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({});
    const capsGate = deferred();
    try {
      await page.route("**/api/capabilities", async (route) => {
        await capsGate.promise;
        await route.continue();
      });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();
      await page.waitForTimeout(3500);
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();
      await expect(page.locator("[data-community-post]")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText("Your songs");

      // Delayed positive confirmation at ~3.5s transitions directly to the vertical video feed.
      capsGate.resolve();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3, {
        timeout: 5000,
      });
    } finally {
      capsGate.resolve();
      await server.close();
    }
  });

  test("navigating to Your Songs during delayed capabilities keeps Your Songs usable, and returning to For You opens confirmed video feed", async ({
    page,
  }) => {
    const server = await startDanceHomeServer({});
    const capsGate = deferred();
    try {
      await page.route("**/api/capabilities", async (route) => {
        await capsGate.promise;
        await route.continue();
      });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();

      // Visitor can switch to Your Songs anytime via the footer nav while capabilities are still pending.
      const footer = page.getByRole("navigation", {
        name: "Primary navigation",
        exact: true,
      });
      await footer.getByRole("button", { name: "Your Songs", exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe("#/songs");
      await expect(
        page.getByRole("heading", { name: "Your songs", exact: true }),
      ).toBeVisible();

      // Positive capabilities arrive while on Your Songs -> visitor stays on Your Songs undisturbed.
      capsGate.resolve();
      await page.waitForTimeout(400);
      expect(await page.evaluate(() => location.hash)).toBe("#/songs");

      // Returning to For You opens the confirmed 3 video clips.
      await footer.getByRole("button", { name: "For You", exact: true }).click();
      await expect
        .poll(() => page.evaluate(() => location.hash))
        .toBe("#/");
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);
    } finally {
      capsGate.resolve();
      await server.close();
    }
  });
});
