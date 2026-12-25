// Home as the community's videos, against the built App and a local HTTP
// protocol fixture. The clip is a real MP4, so the player really plays it.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { fixtureOwner } from "./account-fixture.ts";

const here = (path: string) =>
  resolve(fileURLToPath(new URL(path, import.meta.url)));
const DIST = here("../dist/live");
const CLIP = here(
  "../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4",
);
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
const COMMUNITY = `0x${"b".repeat(64)}` as const;
const POSTS = `0x${"4".repeat(40)}` as const;
const SONGS = [
  { postId: `0x${"1".repeat(64)}` as const, title: "Harbor Signal" },
  { postId: `0x${"2".repeat(64)}` as const, title: "Low Tide" },
];
const keyOf = (postId: `0x${string}`) =>
  songKeyOf({ chainId: 6343, posts: POSTS, communityId: COMMUNITY, postId });
/** Six videos over two pages; odd ones use the first song. */
const VIDEOS = [1, 2, 3, 4, 5, 6].map((n) => ({
  id: `00000000-0000-4000-8000-00000000000${n}`,
  songKey: keyOf(SONGS[(n + 1) % 2]!.postId) as string,
  songRevision: 1,
  title: SONGS[(n + 1) % 2]!.title,
  readyAt: 1796582400000 - n,
  playbackUrl: `/api/media/00000000-0000-4000-8000-00000000000${n}/playback`,
  durationMs: 4000,
}));

interface Home {
  publicVideo?: boolean;
  /** The feed, a page at a time. */
  pages?: ((typeof VIDEOS)[number] & { authorId?: string; artist?: string })[][];
  /** When each song was published, in seconds. */
  songTimes?: number[];
  /** Who the first song is by. */
  artist?: string;
  signedIn?: boolean;
  sessionWallet?: string;
  controller?: string;
  capabilities?: Record<string, unknown>;
  /** Answer this path only once its promise is kept. */
  hold?: { path: string; until: Promise<void> };
  /** Answer these paths with 503 while listed, with or without their query. */
  down?: Set<string>;
  /** Answer these paths with 403 while listed. */
  refused?: Set<string>;
  /** Never answer these paths. */
  silent?: Set<string>;
  /** Optional handler for POST /api/media/:id/revoke. */
  /** Where the community takes reports. */
  reportUrl?: string;
  /** The person may broadcast here. */
  liveHost?: boolean;
  /** Optional livePosts returned by /api/public/community. */
  livePosts?: unknown[];
  /** Override community name (e.g. blank for identity failure testing). */
  communityName?: string;
  /** Omit posts from /api/public/community so entry.tsx falls back to /api/feed. */
  legacyNoPosts?: boolean;
  revoke?: (
    id: string,
    req: http.IncomingMessage,
  ) => { status: number; body?: unknown } | undefined;
}

async function home(options: Home = {}) {
  const clip = await readFile(CLIP);
  const requests: string[] = [];
  /** Asked for and neither answered nor given up. */
  const open: string[] = [];
  const revokes: {
    id: string;
    csrf: string | undefined;
    origin: string | undefined;
  }[] = [];
  const pages = options.pages
    ? options.pages.map((page) => [...page])
    : [VIDEOS.slice(0, 3), VIDEOS.slice(3)];
  let origin = "";
  const json = (res: http.ServerResponse, body: unknown, status = 200) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, origin);
    const path = url.pathname;
    requests.push(path + url.search);
    open.push(path);
    res.on("close", () => open.splice(open.indexOf(path), 1));
    if (options.silent?.has(path)) return;
    if (options.hold?.path === path + url.search) await options.hold.until;
    if (options.down?.has(path) || options.down?.has(path + url.search))
      return json(res, { error: "down" }, 503);
    if (options.refused?.has(path)) return json(res, { error: "refused" }, 403);
    if (path === "/.well-known/pirate-client.json")
      return json(res, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY,
        canonicalOrigin: origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
        ...((options.publicVideo ?? true) ? { publicVideo: true } : {}),
      });
    if (path === "/.well-known/pirate-community.json")
      return json(res, {
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: COMMUNITY,
        postsContract: POSTS,
        app: { origin },
        ...(options.controller ? { controller: options.controller } : {}),
      });
    const songRows = SONGS.map((song, index) => ({
      manifest: {
        schema: "pirate.community-post/4",
        ...song,
        ...(options.songTimes ? { publishedAt: options.songTimes[index] } : {}),
        authorId: `0x${"c".repeat(64)}`,
        language: "en",
        rating: "general",
      },
      audioUrl: `/api/public/posts/${song.postId}/audio`,
      ...(options.artist && index === 0 ? { artist: options.artist } : {}),
      postUrl: `/#song-${song.postId}`,
      transactionHash: `0x${"e".repeat(64)}`,
    }));
    if (path === "/api/public/community")
      return json(res, {
        communityId: COMMUNITY,
        name: options.communityName ?? "Harbor Sound",
        description: "",
        ...(options.reportUrl ? { reportUrl: options.reportUrl } : {}),
        ...(options.livePosts ? { livePosts: options.livePosts } : {}),
        ...(options.legacyNoPosts ? {} : { posts: songRows }),
      });
    if (path === "/api/feed")
      return json(res, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY,
        ...(options.livePosts ? { livePosts: options.livePosts } : {}),
        posts: songRows,
      });
    if (path === "/api/capabilities")
      return json(res, {
        schema: "pirate.community-capabilities/1",
        membership: false,
        signIn: true,
        creatorConnection: false,
        upload: false,
        publication: false,
        policyVersion: "pirate.community/1",
        ...options.capabilities,
      });
    if (path === "/api/logout") {
      options.signedIn = false;
      // The real answer: POST /api/logout in services/community-application.ts.
      return json(res, { signedOut: true });
    }
    if (path === "/api/session")
      return options.signedIn
        ? json(res, {
            authenticated: true,
            authorId: `0x${"d".repeat(64)}`,
            mossAddress: options.sessionWallet ?? `0x${"1".repeat(40)}`,
            csrf: "fixture",
            creator: null,
            pendingConnection: null,
            publicResults: "unavailable",
            publisher: false,
            ...(options.liveHost ? { liveHost: true } : {}),
            ...(options.controller && options.controller === options.sessionWallet
              ? { operator: true }
              : {}),
          })
        : json(res, { error: "session_required" }, 401);
    if (path === "/api/media/feed") {
      const linked = url.searchParams.get("video");
      if (linked) {
        const video = pages.flat().find(({ id }) => id === linked);
        return video
          ? json(res, { version: MEDIA_VERSION, items: [video], cursor: null })
          : json(res, { error: "media_unavailable" }, 410);
      }
      const at = Number(url.searchParams.get("cursor"));
      return json(res, {
        version: MEDIA_VERSION,
        items: pages[at] ?? [],
        cursor: at + 1 < pages.length ? String(at + 1) : null,
      });
    }
    const revokeMatch = /^\/api\/media\/([0-9a-f-]{36})\/revoke$/.exec(path);
    if (revokeMatch && req.method === "POST") {
      const id = revokeMatch[1]!;
      revokes.push({
        id,
        csrf:
          typeof req.headers["x-csrf-token"] === "string"
            ? req.headers["x-csrf-token"]
            : undefined,
        origin:
          typeof req.headers.origin === "string"
            ? req.headers.origin
            : undefined,
      });
      const custom = options.revoke?.(id, req);
      if (custom) {
        if (custom.status === 204) {
          res.writeHead(204, { "cache-control": "no-store" });
          return res.end();
        }
        return json(res, custom.body ?? { error: "media_review_forbidden" }, custom.status);
      }
      for (let i = 0; i < pages.length; i++)
        pages[i] = pages[i]!.filter((video) => video.id !== id);
      res.writeHead(204, { "cache-control": "no-store" });
      return res.end();
    }
    if (/^\/api\/media\/[0-9a-f-]{36}\/playback$/.test(path)) {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "content-length": clip.length,
      });
      return res.end(clip);
    }
    if (path.startsWith("/api/")) return json(res, { error: "not_found" }, 404);
    const file = path === "/" ? "/index.html" : path;
    try {
      const bytes = await readFile(join(DIST, file));
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      });
      res.end(bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    origin,
    requests,
    open,
    revokes,
    /** What the feed answers from now on. */
    pages,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    },
  };
}

/** A WAV of so many silent seconds, 8 kHz mono. */
const silence = (seconds: number) => {
  const size = seconds * 16_000, wav = Buffer.alloc(44 + size);
  wav.write("RIFF", 0); wav.writeUInt32LE(36 + size, 4); wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24); wav.writeUInt32LE(16_000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(size, 40);
  return wav;
};

const post = (page: Page, n: number) =>
  page.locator(`[data-media-post="${VIDEOS[n - 1]!.id}"]`);
const playing = (video: Locator) =>
  video.evaluate(
    (element: HTMLVideoElement) => !element.paused && element.currentTime > 0,
  );
const plays = (page: Page, n: number) =>
  expect.poll(() => playing(post(page, n).locator("video")));
const videos = (page: Page) => page.getByRole("region", { name: "Videos" });
const go = (page: Page, hash: string) =>
  page.evaluate((next) => {
    location.hash = next;
  }, hash);
const songs = (page: Page) => page.locator("[data-community-post]");
const swipe = async (page: Page, to: number, key = "ArrowDown") => {
  await expect(post(page, to)).toBeAttached();
  await videos(page).press(key);
  await expect(post(page, to)).toBeInViewport({ ratio: 0.99 });
  await plays(page, to).toBe(true);
};
/** A tab on a phone, a sidebar link on a desktop. */
const forYou = (page: Page) =>
  page
    .getByRole("button", { name: "For You", exact: true })
    .or(page.getByRole("link", { name: "For You", exact: true }))
    .filter({ visible: true });
const songOf = (page: Page, n: number) =>
  post(page, n).getByRole("button", {
    name: VIDEOS[n - 1]!.title,
    exact: true,
  });

const screens = {
  phone: { width: 390, height: 844 },
  desktop: { width: 1280, height: 900 },
};

for (const [screen, viewport] of Object.entries(screens)) {
  test.describe(screen, () => {
    test.use({ viewport });

    test("Home fills the screen with the community's videos and plays them one at a time", async ({
      page,
    }) => {
      // Nothing here waits for the slow read of what the community can do.
      await using site = await home({ silent: new Set(["/api/capabilities"]) });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(site.origin);

      await plays(page, 1).toBe(true);
      const first = post(page, 1).locator("video");
      await expect(first).toBeInViewport();
      expect(await first.evaluate((v: HTMLVideoElement) => v.muted)).toBe(true);
      await expect(songs(page)).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(
        "For You",
      );
      const box = (await videos(page).boundingBox())!;
      expect(box.y).toBe(0);
      expect(box.height).toBe(viewport.height);
      expect(box.x + box.width).toBe(viewport.width);
      // The page itself never scrolls: the videos do.
      expect(
        await page.evaluate(
          () => document.documentElement.scrollHeight - innerHeight,
        ),
      ).toBe(0);
      await page.screenshot({
        path: test.info().outputPath(`home-${screen}.png`),
      });

      // Past the first page, and only the one on screen plays.
      for (const n of [2, 3, 4]) {
        await swipe(page, n);
        await plays(page, n - 1).toBe(false);
      }
      expect(
        site.requests.filter((path) => path.startsWith("/api/media/feed")),
      ).toEqual(["/api/media/feed", "/api/media/feed?cursor=1"]);
      expect(errors).toEqual([]);
    });

    test("the host's livestream bar leaves every action of the video on screen", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        liveHost: true,
      });
      await page.route("**/api/live/active", (route) =>
        route.fulfill({
          json: {
            active: { id: "own", title: "Tonight", revision: 1, interrupted: true },
          },
        }),
      );
      // Also on a low window, where the video is as high as it can be.
      for (const height of [viewport.height, 680]) {
        await page.setViewportSize({ width: viewport.width, height });
        await page.goto(site.origin);
        const bar = page.getByRole("region", { name: "Your livestream" });
        await expect(bar).toBeInViewport({ ratio: 0.99 });
        for (const n of [1, 2]) {
          if (n > 1) await swipe(page, n);
          const more = post(page, n)
            .getByRole("button", { name: "More options" })
            .filter({ visible: true });
          for (const action of [
            more,
            post(page, n).locator('[data-feed-action="song"]'),
          ]) {
            await expect(action).toBeInViewport({ ratio: 0.99 });
            await action.click({ trial: true });
          }
        }
        expect(
          await page.evaluate(
            () => document.documentElement.scrollHeight - innerHeight,
          ),
        ).toBe(0);
        await page.screenshot({
          path: test.info().outputPath(`home-live-${screen}-${height}.png`),
        });
      }
    });

    test("a late answer about the community reads no list again, and the video plays on", async ({
      page,
    }) => {
      let answer!: () => void;
      await using site = await home({
        capabilities: { publicVideo: true },
        hold: {
          path: "/api/capabilities",
          until: new Promise<void>((done) => (answer = done)),
        },
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      const video = (await post(page, 1).locator("video").elementHandle())!;
      await video.evaluate((element) => {
        for (const kind of ["pause", "emptied"])
          element.addEventListener(kind, () => {
            element.setAttribute("data-stopped", kind);
          });
      });
      const answered = page.waitForResponse("**/api/capabilities");
      answer();
      await answered;
      await page.waitForTimeout(1_000);
      expect(
        site.requests.filter((path) => path.startsWith("/api/media/feed")),
      ).toEqual(["/api/media/feed"]);
      expect(
        await video.evaluate((element) => [
          element.isConnected,
          element.getAttribute("data-stopped"),
        ]),
      ).toEqual([true, null]);
      await plays(page, 1).toBe(true);
    });
    test("the next two videos wait until the first one shows", async ({
      page,
    }) => {
      const path = (n: number) => `/api/media/${VIDEOS[n - 1]!.id}/playback`;
      let answer!: () => void;
      await using site = await home({
        pages: [VIDEOS],
        hold: {
          path: path(1),
          until: new Promise<void>((done) => (answer = done)),
        },
      });
      const asked = () =>
        [...new Set(site.requests.filter((to) => to.endsWith("/playback")))].sort();
      await page.goto(site.origin);
      await expect.poll(asked).toEqual([path(1)]);
      await page.waitForTimeout(1_000);
      expect(asked()).toEqual([path(1)]);
      answer();
      await plays(page, 1).toBe(true);
      await expect.poll(asked).toEqual([path(1), path(2), path(3)]);
      await page.waitForTimeout(1_000);
      expect(asked()).toEqual([path(1), path(2), path(3)]);
    });
    test("Home's list and code are asked for beside the settings, and only once", async ({
      page,
    }) => {
      let answer!: () => void;
      await using site = await home({
        hold: {
          path: "/.well-known/pirate-client.json",
          until: new Promise<void>((done) => (answer = done)),
        },
      });
      const lists = () =>
        site.requests.filter((path) => path === "/api/media/feed").length;
      await page.goto(site.origin);
      await expect.poll(lists).toBe(1);
      await expect
        .poll(() => site.requests.some((path) => path.includes("/home-feed-")))
        .toBe(true);
      await expect(page.locator("[data-media-post]")).toHaveCount(0);
      answer();
      await plays(page, 1).toBe(true);
      expect(lists()).toBe(1);
    });
    test("the first Home video starts loading before the main bundle finishes on 4g, requests once, unlocks next videos, and tap-to-retry recovers adopted error", async ({
      page,
    }) => {
      const path = (n: number) => `/api/media/${VIDEOS[n - 1]!.id}/playback`;
      for (const failFirst of [false, true]) {
        const down = failFirst ? new Set([path(1)]) : undefined;
        await using site = await home({
          pages: [VIDEOS],
          ...(down ? { down } : {}),
        });
        let releaseIndex!: () => void;
        const indexHeld = new Promise<void>((done) => {
          releaseIndex = done;
        });
        await page.route(/\/app\/assets\/index-[^/]*\.js$/, async (route) => {
          await indexHeld;
          return route.fallback();
        });
        const askedFirst = () =>
          site.requests.filter((p) => p === path(1)).length;
        const askedAll = () =>
          [...new Set(site.requests.filter((p) => p.endsWith("/playback")))].sort();
        await page.goto(site.origin, { waitUntil: "commit" });
        await expect.poll(askedFirst).toBe(1);
        // Wait until the early video finishes loading (readyState >= 2 or error) BEFORE index.js runs.
        await page.waitForFunction(
          (expectErr) => {
            const v = (globalThis as { pirateEarlyVideo?: { video?: HTMLVideoElement } })
              .pirateEarlyVideo?.video;
            return Boolean(v && (expectErr ? v.error : v.readyState >= 2));
          },
          failFirst,
          { timeout: 10_000 },
        );
        releaseIndex();
        if (failFirst) {
          await expect(post(page, 1).getByRole("alert")).toContainText("Tap to try again");
          await expect.poll(askedAll).toEqual([path(1), path(2), path(3)]);
          // Initial mount and ordinary non-persisted pageshow must not auto-retry an adopted error.
          await page.evaluate(() =>
            window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false })),
          );
          await page.waitForTimeout(100);
          expect(askedFirst()).toBe(1);
          // Tapping recovers playback cleanly in one explicit request.
          down!.delete(path(1));
          await post(page, 1).getByRole("button", { name: "Tap to try again" }).click();
          await plays(page, 1).toBe(true);
          expect(askedFirst()).toBe(2);
        } else {
          await plays(page, 1).toBe(true);
          await expect.poll(askedAll).toEqual([path(1), path(2), path(3)]);
          expect(askedFirst()).toBe(1);
        }
        expect(
          site.requests.filter((p) => p === "/api/media/feed"),
        ).toHaveLength(1);
        await page.unroute(/\/app\/assets\/index-[^/]*\.js$/);
      }
    });
    test("leaving Home via pushState before adoption disposes an unclaimed early video", async ({
      page,
    }) => {
      const path = `/api/media/${VIDEOS[0]!.id}/playback`;
      let releasePlayback!: () => void;
      await using site = await home({
        pages: [VIDEOS],
        hold: {
          path,
          until: new Promise<void>((done) => {
            releasePlayback = done;
          }),
        },
      });
      await page.route(/\/app\/assets\/home-feed-[^/]*\.js$/, (route) => route.abort());
      try {
        await page.goto(site.origin);
        await expect.poll(() => site.requests.includes(path)).toBe(true);
        await page.waitForFunction(
          () => Boolean((globalThis as { pirateEarlyVideo?: unknown }).pirateEarlyVideo),
          undefined,
          { timeout: 10_000 },
        );
        await page.getByRole("button", { name: "Browse songs" }).click();
        await expect(page).toHaveURL(`${site.origin}/#/community`);
        const disposed = await page.evaluate(() => {
          const g = globalThis as {
            pirateEarlyVideo?: unknown;
            pirateEarlyCancelled?: boolean;
          };
          return g.pirateEarlyVideo === undefined && g.pirateEarlyCancelled === true;
        });
        expect(disposed).toBe(true);
      } finally {
        releasePlayback();
        await page.unroute(/\/app\/assets\/home-feed-[^/]*\.js$/);
      }
    });
    test("early video prewarm stays off when navigator.connection is missing, saveData is true, or effectiveType is not 4g", async ({
      browser,
    }) => {
      for (const profile of ["missing", "saveData", "3g", "degraded"] as const) {
        const context = await browser.newContext({ viewport });
        const page = await context.newPage();
        try {
          await page.addInitScript((kind) => {
            const value =
              kind === "missing"
                ? undefined
                : kind === "saveData"
                  ? { saveData: true, effectiveType: "4g" }
                  : kind === "3g"
                    ? { saveData: false, effectiveType: "3g" }
                    : { saveData: false, effectiveType: "4g" };
            (window as unknown as { __testConn?: typeof value }).__testConn = value;
            Object.defineProperty(navigator, "connection", {
              configurable: true,
              get: () => (window as unknown as { __testConn?: typeof value }).__testConn,
            });
          }, profile);
          let releaseCommunity!: () => void;
          const communityHeld =
            profile === "degraded"
              ? new Promise<void>((done) => {
                  releaseCommunity = done;
                })
              : undefined;
          await using site = await home({
            pages: [VIDEOS],
            ...(communityHeld
              ? { hold: { path: "/api/public/community", until: communityHeld } }
              : {}),
          });
          let releaseIndex!: () => void;
          const indexHeld = new Promise<void>((done) => {
            releaseIndex = done;
          });
          await page.route(/\/app\/assets\/index-[^/]*\.js$/, async (route) => {
            await indexHeld;
            return route.fallback();
          });
          await page.goto(site.origin, { waitUntil: "commit" });
          await expect
            .poll(() => site.requests.includes("/api/public/community"))
            .toBe(true);
          if (profile === "degraded") {
            await page.evaluate(() => {
              const conn = (window as unknown as { __testConn?: { effectiveType: string } }).__testConn;
              if (conn) conn.effectiveType = "3g";
            });
            releaseCommunity();
          }
          await expect
            .poll(() =>
              site.requests.includes("/.well-known/pirate-client.json") &&
              site.requests.includes("/api/media/feed"),
            )
            .toBe(true);
          await page.waitForTimeout(250);
          expect(
            site.requests.filter((path) => path.endsWith("/playback")),
          ).toEqual([]);
          releaseIndex();
          await plays(page, 1).toBe(true);
          await page.unroute(/\/app\/assets\/index-[^/]*\.js$/);
        } finally {
          await context.close();
        }
      }
    });
    test("early video prewarm stays off when publicVideo is false, a live broadcast leads, community identity or posts are invalid, or on a shared video link", async ({
      page,
    }) => {
      for (const mode of ["disabled", "live", "blank", "legacy", "linked"] as const) {
        await using site = await home({
          publicVideo: mode !== "disabled",
          ...(mode === "blank" ? { communityName: "   " } : {}),
          ...(mode === "legacy" ? { legacyNoPosts: true } : {}),
          ...(mode === "live"
            ? {
                livePosts: [
                  {
                    postId: `0x${"9".repeat(64)}`,
                    state: "live",
                    title: "Live now",
                    authorId: `0x${"c".repeat(64)}`,
                    startedAt: 1_796_582_400_000,
                    hlsUrl: "/api/live/test/index.m3u8",
                  },
                ],
              }
            : {}),
        });
        let releaseIndex!: () => void;
        const indexHeld = new Promise<void>((done) => {
          releaseIndex = done;
        });
        await page.route(/\/app\/assets\/index-[^/]*\.js$/, async (route) => {
          await indexHeld;
          return route.fallback();
        });
        const target =
          mode === "linked"
            ? `${site.origin}/#video-${VIDEOS[1]!.id}`
            : site.origin;
        await page.goto(target, { waitUntil: "commit" });
        await expect
          .poll(() =>
            site.requests.includes("/.well-known/pirate-client.json") &&
            site.requests.includes("/api/public/community") &&
            site.requests.includes("/api/media/feed"),
          )
          .toBe(true);
        await page.waitForTimeout(250);
        expect(
          site.requests.filter((path) => path.endsWith("/playback")),
        ).toEqual([]);
        releaseIndex();
        if (mode === "linked") {
          await plays(page, 2).toBe(true);
        } else if (mode === "disabled") {
          await expect(
            page.getByRole("heading", { name: "Harbor Sound" }).first(),
          ).toBeVisible();
          expect(
            site.requests.filter((path) => path.endsWith("/playback")),
          ).toEqual([]);
        } else if (mode === "blank") {
          await expect(page.getByRole("alert").first()).toBeVisible();
          expect(
            site.requests.filter((path) => path.endsWith("/playback")),
          ).toEqual([]);
        } else if (mode === "legacy") {
          await plays(page, 1).toBe(true);
        }
        await page.unroute(/\/app\/assets\/index-[^/]*\.js$/);
      }
    });
    for (const who of ["a visitor", "a member"]) {
      test(`${who} gets the posting code ${who === "a member" ? "once the first video shows" : "only by opening it"}`, async ({
        page,
      }) => {
        let answer!: () => void;
        await using site = await home({
          signedIn: who === "a member",
          capabilities: { publicVideo: true, publicVideoPublishing: true },
          hold: {
            path: `/api/media/${VIDEOS[0]!.id}/playback`,
            until: new Promise<void>((done) => (answer = done)),
          },
        });
        const posting = () =>
          site.requests.some((path) => path.includes("/composer-feature-"));
        await page.goto(site.origin);
        await expect(post(page, 1)).toBeAttached();
        await page.waitForTimeout(1_500);
        expect(posting()).toBe(false);
        answer();
        await plays(page, 1).toBe(true);
        if (who === "a visitor") {
          await page.waitForTimeout(1_500);
          expect(posting()).toBe(false);
          await go(page, "#/publish");
        }
        await expect.poll(posting).toBe(true);
      });
    }
    test("a member who opens posting before the first video shows gets it at once", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        capabilities: { publicVideo: true, publicVideoPublishing: true },
        silent: new Set([`/api/media/${VIDEOS[0]!.id}/playback`]),
      });
      await page.goto(site.origin);
      await expect(post(page, 1)).toBeAttached();
      await go(page, "#/publish");
      await expect
        .poll(() =>
          site.requests.some((path) => path.includes("/composer-feature-")),
        )
        .toBe(true);
    });
    test("a member gets the posting code after 15 seconds if the first video never shows", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        capabilities: { publicVideo: true, publicVideoPublishing: true },
        silent: new Set([`/api/media/${VIDEOS[0]!.id}/playback`]),
      });
      const posting = () =>
        site.requests.some((path) => path.includes("/composer-feature-"));
      await page.clock.install();
      await page.goto(site.origin);
      await expect(post(page, 1)).toBeAttached();
      await page.clock.fastForward(10_000);
      await page.waitForTimeout(1_000);
      expect(posting()).toBe(false);
      await page.clock.fastForward(15_000);
      await expect.poll(posting).toBe(true);
    });
    test("a first video that never shows or fails does not hold up the next one", async ({
      page,
    }) => {
      const path = (n: number) => `/api/media/${VIDEOS[n - 1]!.id}/playback`;
      await using site = await home({
        pages: [VIDEOS],
        silent: new Set([path(1)]),
      });
      const asked = () =>
        [...new Set(site.requests.filter((to) => to.endsWith("/playback")))].sort();
      await page.goto(site.origin);
      await expect.poll(asked).toEqual([path(1)]);
      await page.waitForTimeout(1_000);
      expect(asked()).toEqual([path(1)]);
      await swipe(page, 2);
      await expect
        .poll(asked)
        .toEqual([path(1), path(2), path(3), path(4)]);
    });
    test("a list of twenty never has more than four videos asked for or held", async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const count = 20;
      const list = Array.from({ length: count }, (_, i) => {
        const id = `00000000-0000-4000-8000-0000000001${String(i + 1).padStart(2, "0")}`;
        return { ...VIDEOS[0]!, id, playbackUrl: `/api/media/${id}/playback` };
      });
      await using site = await home({ pages: [list] });
      // Counted on every change, so nothing in between two swipes is missed.
      await page.addInitScript(() => {
        const seen = window as unknown as { mostVideos: number };
        seen.mostVideos = 0;
        new MutationObserver(() => {
          const now = document.querySelectorAll("video").length;
          seen.mostVideos = Math.max(seen.mostVideos, now);
        }).observe(document, { childList: true, subtree: true });
      });
      const held = () =>
        page.evaluate(() =>
          [...document.querySelectorAll("video[src]")].map((video) =>
            Number(
              video
                .closest("[data-media-post]")!
                .getAttribute("data-media-post")!
                .slice(-2),
            ),
          ),
        );
      const furthest = () =>
        Math.max(
          ...site.requests
            .filter((path) => path.endsWith("/playback"))
            .map((path) => Number(path.split("/")[3]!.slice(-2))),
        );
      const from = (first: number, last: number) =>
        Array.from({ length: count }, (_, i) => i + 1).filter(
          (n) => n >= first && n <= last,
        );
      const at = (n: number) =>
        expect(
          page.locator(`[data-media-post="${list[n - 1]!.id}"]`),
        ).toBeInViewport({ ratio: 0.99 });
      await page.goto(site.origin);
      for (let n = 1; n <= count; n++) {
        if (n > 1) await videos(page).press("ArrowDown");
        await at(n);
        await expect.poll(held).toEqual(from(n - 1, n + 2));
        expect(furthest()).toBeLessThanOrEqual(n + 2);
      }
      for (let n = count - 1; n >= 1; n--) {
        await videos(page).press("ArrowUp");
        await at(n);
        await expect.poll(held).toEqual(from(n, n + 2));
      }
      expect(
        await page.evaluate(
          () => (window as unknown as { mostVideos: number }).mostVideos,
        ),
      ).toBeLessThanOrEqual(4);
    });
    test("a first list that fails is asked for once more by itself", async ({
      page,
    }) => {
      const down = new Set(["/api/media/feed"]);
      await using site = await home({ down });
      const feeds = () =>
        site.requests.filter((path) => path === "/api/media/feed").length;
      const failed = page.getByText("Couldn’t load the feed");
      await page.goto(site.origin);
      await expect.poll(feeds).toBe(1);
      await expect(failed).toHaveCount(0);
      down.clear();
      await plays(page, 1).toBe(true);
      expect(feeds()).toBe(2);
      await expect(failed).toHaveCount(0);
    });
    test("a video paused by its viewer plays again when they come back to it", async ({
      page,
    }) => {
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      const box = (await post(page, 1).locator("video").boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await plays(page, 1).toBe(false);
      await swipe(page, 2);
      await swipe(page, 1, "ArrowUp");
    });

    test("sound, once on, stays on for the next video", async ({ page }) => {
      await using site = await home();
      await page.goto(site.origin);
      const more = post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true });
      await more.click();
      await page
        .getByRole(screen === "phone" ? "button" : "menuitem", {
          name: "Unmute",
        })
        .click();
      const muted = (n: number) =>
        post(page, n)
          .locator("video")
          .evaluate((video: HTMLVideoElement) => video.muted);
      await expect.poll(() => muted(1)).toBe(false);
      // Closing the phone sheet restores focus after paint. An earlier
      // ArrowDown can have its scroll cancelled by that focus change.
      if (screen === "phone") await expect(more).toBeFocused();
      await swipe(page, 2);
      expect(await muted(2)).toBe(false);
    });

    test("a video's song opens, and coming back finds the same video", async ({
      page,
    }) => {
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await swipe(page, 2);
      await songOf(page, 2).click();
      await expect(page).toHaveURL(`${site.origin}/#song-${SONGS[1]!.postId}`);
      await expect(
        page.getByRole("heading", { name: "Low Tide", level: 1 }),
      ).toBeVisible();
      await expect(videos(page)).toHaveCount(0);
      await page.goBack();
      await plays(page, 2).toBe(true);
      await expect(post(page, 2)).toBeInViewport({ ratio: 0.99 });
    });

    test("a song that could not be found the first time is looked for again", async ({
      page,
    }) => {
      const down = new Set(["/.well-known/pirate-community.json"]);
      await using site = await home({ down, capabilities: { study: true } });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await expect
        .poll(() =>
          site.requests.includes("/.well-known/pirate-community.json"),
        )
        .toBe(true);
      // Nothing leads to a song nobody has found.
      await expect(page.getByRole("button", { name: "Study" })).toHaveCount(0);
      down.clear();
      await songOf(page, 1).click();
      await expect(page).toHaveURL(`${site.origin}/#song-${SONGS[0]!.postId}`);
    });

    test("a song this community does not have opens the community", async ({
      page,
    }) => {
      const other = { ...VIDEOS[0]!, songKey: `0x${"9".repeat(64)}` };
      await using site = await home({ pages: [[other]] });
      await page.goto(site.origin);
      await songOf(page, 1).click();
      await expect(page).toHaveURL(`${site.origin}/#/community`);
      await expect(songs(page)).toHaveCount(2);
    });

    test("Study and Karaoke open for the video's own song", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        capabilities: {
          study: true,
          studyRuntime: "private-v5",
          learningServiceMode: "internal",
        },
      });
      for (const [name, query] of [
        ["Study", "study"],
        ["Karaoke", "sing"],
      ] as const) {
        await page.goto(site.origin);
        await plays(page, 1).toBe(true);
        await swipe(page, 2);
        await post(page, 2).getByRole("button", { name, exact: true }).click();
        await expect(page).toHaveURL(
          (url) => url.searchParams.get(query) === SONGS[1]!.postId,
        );
        await expect(videos(page)).toHaveCount(0);
      }
    });

    test("with no videos Home says so and leads to the songs", async ({
      page,
    }) => {
      await using site = await home({ pages: [[]] });
      await page.goto(site.origin);
      await expect(page.getByText("Nothing here yet")).toBeVisible();
      await page.getByRole("button", { name: "Browse songs" }).click();
      await expect(page).toHaveURL(`${site.origin}/#/community`);
      await expect(songs(page)).toHaveCount(2);
    });

    test("a feed that fails says so and can be tried again", async ({
      page,
    }) => {
      const down = new Set(["/api/media/feed"]);
      await using site = await home({ down });
      await page.goto(site.origin);
      const feeds = () =>
        site.requests.filter((path) => path === "/api/media/feed").length;
      await expect(page.getByText("Couldn’t load the feed")).toBeVisible();
      expect(feeds()).toBe(2);
      await page.waitForTimeout(2_500);
      expect(feeds()).toBe(2);
      down.clear();
      await page.getByRole("button", { name: "Try again" }).click();
      await plays(page, 1).toBe(true);
    });

    test("failing to load more videos keeps the ones already here", async ({
      page,
    }) => {
      const down = new Set<string>();
      await using site = await home({ down });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      down.add("/api/media/feed");
      await videos(page).press("ArrowDown");
      await expect
        .poll(() => site.requests.includes("/api/media/feed?cursor=1"))
        .toBe(true);
      await plays(page, 2).toBe(true);
      down.clear();
      await videos(page).press("ArrowDown");
      await expect(post(page, 4)).toHaveCount(1);
    });

    test("the only video so far offers to try again when the next cannot be read", async ({
      page,
    }) => {
      const down = new Set(["/api/media/feed?cursor=1"]);
      await using site = await home({
        down,
        pages: [VIDEOS.slice(0, 1), VIDEOS.slice(1, 2)],
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      const again = page.getByRole("button", { name: "Try again" });
      const tries = () =>
        site.requests.filter((path) => path === "/api/media/feed?cursor=1")
          .length;
      await again.click();
      await expect.poll(tries).toBe(2);
      await expect(again).toBeVisible();
      expect(await playing(post(page, 1).locator("video"))).toBe(true);
      down.clear();
      await again.click();
      await expect(again).toHaveCount(0);
      await swipe(page, 2);
      await expect(again).toHaveCount(0);
      expect(tries()).toBe(3);
    });

    test("a swipe does what Try again would, so it is offered only on the last video", async ({
      page,
    }) => {
      const down = new Set(["/api/media/feed?cursor=1"]);
      await using site = await home({ down });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      const again = page.getByRole("button", { name: "Try again" });
      await swipe(page, 2);
      await expect
        .poll(() => site.requests.includes("/api/media/feed?cursor=1"))
        .toBe(true);
      await expect(again).toHaveCount(0);
      await swipe(page, 3);
      await expect(again).toBeVisible();
      await swipe(page, 2, "ArrowUp");
      await expect(again).toHaveCount(0);
    });

    test("trying again reads the page that failed, not the empty ones before it", async ({
      page,
    }) => {
      const down = new Set(["/api/media/feed?cursor=1"]);
      await using site = await home({
        down,
        pages: [[], VIDEOS.slice(0, 1), [], VIDEOS.slice(1, 2)],
      });
      const reads = (cursor = "") =>
        site.requests.filter((path) => path === `/api/media/feed${cursor}`)
          .length;
      const again = page.getByRole("button", { name: "Try again" });
      await page.goto(site.origin);
      await expect(page.getByText("Couldn’t load the feed")).toBeVisible();
      down.clear();
      down.add("/api/media/feed?cursor=3");
      await again.click();
      await plays(page, 1).toBe(true);
      // Asked for, once more by itself, and once more by its viewer.
      expect([reads(), reads("?cursor=1")]).toEqual([1, 3]);

      await expect(page.getByText("Couldn’t load more.")).toBeVisible();
      expect([reads("?cursor=2"), reads("?cursor=3")]).toEqual([1, 1]);
      await again.click();
      await expect.poll(() => reads("?cursor=3")).toBe(2);
      await expect(again).toBeVisible();
      down.clear();
      await again.click();
      await swipe(page, 2);
      expect([reads("?cursor=2"), reads("?cursor=3")]).toEqual([1, 3]);
    });

    test("a long run of pages with nothing to show waits to be asked, then reads on", async ({
      page,
    }) => {
      const gap = Array.from({ length: 7 }, () => []);
      await using site = await home({
        pages: [...gap, VIDEOS.slice(0, 1), ...gap, VIDEOS.slice(1, 2)],
      });
      const reads = () =>
        site.requests.filter((path) => path.startsWith("/api/media/feed"))
          .length;
      const more = page.getByRole("button", { name: "Load more" });
      await page.goto(site.origin);
      await expect(page.getByText("Nothing here yet")).toBeVisible();
      await expect(more).toBeVisible();
      expect(reads()).toBe(5);
      await more.click();
      await plays(page, 1).toBe(true);
      await expect(more).toBeVisible();
      expect(reads()).toBe(13);
      await more.click();
      await swipe(page, 2);
      await expect(more).toHaveCount(0);
      expect(reads()).toBe(16);
    });

    test("leaving Home stops looking for its next video", async ({ page }) => {
      let answer!: () => void;
      const until = new Promise<void>((resolve) => {
        answer = resolve;
      });
      const path = "/api/media/feed?cursor=1";
      await using site = await home({
        hold: { path, until },
        pages: [VIDEOS.slice(0, 1), [], VIDEOS.slice(1, 2)],
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await expect.poll(() => site.requests.includes(path)).toBe(true);
      await page.evaluate(() => location.assign("/#/community"));
      await expect(videos(page)).toHaveCount(0);
      const answered = page.waitForResponse((res) => res.url().endsWith(path));
      answer();
      await (await answered).finished();
      await page.waitForTimeout(500);
      expect(site.requests).not.toContain("/api/media/feed?cursor=2");
    });

    test("a shared link opens that video first, and the others follow", async ({ page }) => {
      await page.addInitScript(() => {
        navigator.share = async (data) => {
          Object.assign(window, { shared: data });
        };
      });
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await post(page, 1).getByRole("button", { name: "Share video" }).click();
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { shared: unknown }).shared))
        .toEqual({ title: "Harbor Signal", url: `${site.origin}/#video-${VIDEOS[0]!.id}` });

      // One from the second page, opened by somebody who was not here before.
      await page.goto("about:blank");
      await page.goto(`${site.origin}/#video-${VIDEOS[4]!.id}`);
      await expect(post(page, 5)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 5).toBe(true);
      await swipe(page, 1);
      for (const next of [2, 3, 4, 6]) await swipe(page, next);
      await expect(post(page, 5)).toHaveCount(1);

      // Another link in the same tab, then Home itself.
      await go(page, `#video-${VIDEOS[5]!.id}`);
      await expect(post(page, 6)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 6).toBe(true);
      await go(page, "#/");
      await expect(post(page, 6)).toHaveCount(0);
      await expect(videos(page)).toBeVisible();
    });

    test("Back to a shared link shows the video that was left, a new link its own", async ({ page }) => {
      await using site = await home();
      await page.goto(`${site.origin}/#video-${VIDEOS[4]!.id}`);
      await plays(page, 5).toBe(true);
      await swipe(page, 1);
      await swipe(page, 2);
      await go(page, "#/community");
      await expect(videos(page)).toHaveCount(0);
      await page.goBack();
      await expect(post(page, 2)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 2).toBe(true);
      await go(page, `#video-${VIDEOS[5]!.id}`);
      await expect(post(page, 6)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 6).toBe(true);
    });

    test("removing another video keeps the linked one, and removing that one is not called missing", async ({ page }) => {
      const wallet = `0x${"a".repeat(40)}`;
      await using site = await home({
        signedIn: true, sessionWallet: wallet, controller: wallet, capabilities: { publicVideo: true },
      });
      const remove = async (n: number) => {
        await post(page, n).getByRole("button", { name: "More options" }).filter({ visible: true }).click();
        await page.locator('[data-media-more-row="revoke"]').filter({ visible: true }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Confirm removal", exact: true }).click();
        await expect(page.getByRole("dialog")).toBeHidden();
        await expect(post(page, n)).toHaveCount(0);
      };
      await page.goto(`${site.origin}/#video-${VIDEOS[4]!.id}`);
      await plays(page, 5).toBe(true);
      await swipe(page, 1);
      await remove(1);
      await expect(post(page, 5)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 5).toBe(true);
      await remove(5);
      await plays(page, 2).toBe(true);
      await expect(page.getByText("This video isn’t here.")).toHaveCount(0);
    });

    test("a link to a video that is gone says so, and a lost answer is not called gone", async ({ page }) => {
      const down = new Set<string>(),
        gone = `/#video-${VIDEOS[4]!.id}`;
      await using site = await home({ down, pages: [VIDEOS.slice(0, 3)] });
      await page.goto(site.origin + gone);
      await expect(page.getByText("This video isn’t here.")).toBeVisible();
      await plays(page, 1).toBe(true);

      site.pages.push([VIDEOS[4]!]);
      const lost = `/api/media/feed?video=${VIDEOS[4]!.id}`;
      down.add(lost);
      await page.goto("about:blank");
      await page.goto(site.origin + gone);
      await expect(page.getByText("Couldn’t load the feed")).toBeVisible();
      await expect(page.getByText("This video isn’t here.")).toHaveCount(0);
      down.delete(lost);
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(post(page, 5)).toBeInViewport({ ratio: 0.99 });
      await plays(page, 5).toBe(true);
    });

    test("a video names its author and leads to their profile", async ({ page }) => {
      const named = `0x${"7".repeat(64)}`,
        unnamed = `0x${"8".repeat(64)}`;
      await page.route("**/api/public/authors?**", (route) => {
        const ids = new URL(route.request().url()).searchParams.get("ids")!.split(",");
        return route.fulfill({
          json: {
            schema: "pirate.community-profile-list/1", communityId: COMMUNITY,
            profiles: ids.map((id) => ({
              schema: "pirate.community-profile/1", communityId: COMMUNITY, authorId: id, revision: 1,
              displayName: id === named ? "Harbor singer" : null, bio: null, avatarRef: null, coverRef: null,
              createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
            })),
          },
        });
      });
      await using site = await home({
        pages: [[{ ...VIDEOS[0]!, authorId: named }, { ...VIDEOS[1]!, authorId: unnamed }, VIDEOS[2]!]],
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await expect(post(page, 1).locator("[data-feed-author]")).toHaveText("Harbor singer");
      // One without a name has the generated one, and no profile to open.
      await expect(post(page, 2).locator("[data-feed-author]")).not.toBeEmpty();
      await expect(post(page, 2).locator('[data-feed-action="author"]')).toHaveCount(0);
      // From before authors were recorded: nobody is named.
      await expect(post(page, 3).locator("[data-feed-author]")).toHaveCount(0);
      await post(page, 1).getByRole("button", { name: "Open Harbor singer" }).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(`#profile-${named}`);
    });

    test("a notice on Home covers the video and moves nothing", async ({
      page,
    }) => {
      // Signing in reads the community again, and by then it cannot be read.
      const down = new Set<string>();
      const options: Home = { down };
      await using site = await home(options);
      const manifest = JSON.parse(
        await readFile(join(DIST, ".vite/manifest.json"), "utf8"),
      ) as Record<string, { file: string }>;
      const wallet = "/" + Object.entries(manifest).find(([name]) =>
        name.includes("@megaeth-labs/wallet-sdk"))![1].file;
      await page.route((url) => url.pathname === wallet, (route) =>
        route.fulfill({
          contentType: "application/javascript",
          body: `export const mega = { async initialise(){}, async status(){return {status:"disconnected"}},
            async connect(){return {address:"0x${"1".repeat(40)}"}},
            async signMessage(){return {status:"success",signature:"fixture-sign-in"}} };`,
        }));
      await page.route("**/api/auth/challenge", (route) =>
        route.fulfill({ json: { id: "fixture-challenge", message: "Fixture sign-in" } }));
      await page.route("**/api/auth/verify", (route) => {
        options.signedIn = true;
        down.add("/api/public/community");
        return route.fulfill({ json: { authenticated: true, csrf: "fixture" } });
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      const before = (await videos(page).boundingBox())!;
      await page
        .getByRole("button", { name: "Sign in", exact: true })
        .filter({ visible: true })
        .first()
        .click();
      const refresh = page.locator("[data-refresh-notice]");
      await expect(refresh).toContainText("Couldn’t refresh");
      const notice = (await refresh.boundingBox())!;
      const feed = (await videos(page).boundingBox())!;
      expect(feed).toEqual(before);
      expect(feed.y).toBe(0);
      expect(notice.x).toBeGreaterThan(feed.x);
      expect(notice.x + notice.width).toBeLessThan(feed.x + feed.width);
      expect(notice.y).toBeGreaterThanOrEqual(64);
    });

    test("a broken activity link says so, and Browse songs leads on", async ({
      page,
    }) => {
      await using site = await home();
      await page.goto(`${site.origin}/?study=a&study=b`);
      const missing = page.getByRole("heading", { level: 1, name: "This isn’t here" });
      await expect(missing).toBeVisible();
      await page.getByRole("button", { name: "Browse songs" }).click();
      await expect(page).toHaveURL(/#\/songs$/);
      await expect(missing).toHaveCount(0);
      await expect(page.getByRole("region", { name: "Your songs" })).toBeVisible();
    });

    test("the community has its own page, with its songs", async ({ page }) => {
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      if (screen === "phone")
        await page.getByRole("button", { name: "Open navigation" }).click();
      await page
        .getByRole("link", { name: "Harbor Sound" })
        .filter({ visible: true })
        .click();
      await expect(page).toHaveURL(`${site.origin}/#/community`);
      await expect(songs(page)).toHaveCount(2);
      await expect(
        page.getByRole("heading", { name: "Harbor Sound", level: 1 }),
      ).toBeVisible();
      await expect(videos(page)).toHaveCount(0);
      await forYou(page).click();
      await plays(page, 1).toBe(true);
    });

    for (const who of ["a visitor", "a member"]) {
      test(`${who} who comes back finds the videos there while they are read again`, async ({
        page,
      }) => {
        const options: Home = { signedIn: who === "a member" };
        await using site = await home(options);
        await page.goto(site.origin);
        await plays(page, 1).toBe(true);
        await swipe(page, 2);
        await go(page, "#/community");
        await expect(videos(page)).toHaveCount(0);

        let answer!: () => void;
        options.hold = {
          path: "/api/media/feed",
          until: new Promise((done) => (answer = done)),
        };
        let play!: () => void;
        const mayPlay = new Promise<void>((done) => (play = done));
        await page.route(/\/playback$/, async (route) => {
          await mayPlay;
          await route.continue();
        });
        await go(page, "#/");
        await expect(post(page, 2)).toBeInViewport({ ratio: 0.99 });
        // A picture of it, and nothing that plays before the server agrees.
        await expect(
          post(page, 2).locator("[data-video-picture] canvas"),
        ).toBeVisible();
        expect(await playing(post(page, 2).locator("video"))).toBe(false);
        play();
        await plays(page, 2).toBe(true);

        // One is new and one is gone. The one on screen stays and plays on.
        const element = await post(page, 2).locator("video").elementHandle();
        // Neither asked for again nor started over: it only ever plays on.
        await element!.evaluate((video) => {
          for (const kind of ["emptied", "loadstart"])
            video.addEventListener(kind, () => {
              (video as HTMLElement).dataset.startedOver = kind;
            });
        });
        const asked = () =>
          site.requests.filter(
            (path) => path === `/api/media/${VIDEOS[1]!.id}/playback`,
          ).length;
        const before = asked();
        site.pages[0] = [VIDEOS[3]!, VIDEOS[0]!, VIDEOS[1]!];
        answer();
        await expect(post(page, 4)).toBeAttached();
        await expect(post(page, 3)).toHaveCount(0);
        await expect(post(page, 2)).toBeInViewport({ ratio: 0.99 });
        expect(await element!.evaluate((video) => video.isConnected)).toBe(true);
        await plays(page, 2).toBe(true);
        expect(
          await element!.evaluate(
            (video) => (video as HTMLElement).dataset.startedOver ?? "",
          ),
        ).toBe("");
        expect(asked()).toBe(before);
      });
    }

    test("a video that failed is loaded again when the list is renewed", async ({
      page,
    }) => {
      const path = `/api/media/${VIDEOS[0]!.id}/playback`;
      const options: Home = { down: new Set() };
      await using site = await home(options);
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await go(page, "#/settings");
      await expect(videos(page)).toHaveCount(0);
      let answer!: () => void;
      options.hold = {
        path: "/api/media/feed",
        until: new Promise((done) => (answer = done)),
      };
      options.down!.add(path);
      await go(page, "#/");
      await expect(post(page, 1).getByText("Tap to try again")).toBeVisible();
      options.down!.clear();
      answer();
      await plays(page, 1).toBe(true);
      await expect(post(page, 1).getByText("Tap to try again")).toHaveCount(0);
    });

    test("a failed feed video can be tapped to try again in English and Arabic and retries once on reconnect", async ({
      page,
    }) => {
      const path = `/api/media/${VIDEOS[0]!.id}/playback`;
      const options: Home = { down: new Set([path]) };
      await using site = await home(options);
      // Arabic wording with rtl attributes (before clearing down so the clip is not cached).
      await page.goto(`${site.origin}/?lang=ar`);
      const retryAr = post(page, 1).getByRole("button", { name: "اضغط للمحاولة مرة أخرى" });
      await expect(retryAr).toBeVisible();
      await expect(retryAr.locator('[lang="ar"][dir="rtl"]')).toHaveCount(1);

      await page.goto(site.origin);
      const retry = post(page, 1).getByRole("button", { name: "Tap to try again" });
      await expect(retry).toBeVisible();
      const count = () => site.requests.filter((seen) => seen === path).length;
      const beforeAuto = count();
      // Reconnect tries once automatically while still failing, and does not loop on another event.
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(count).toBe(beforeAuto + 1);
      await expect(retry).toBeVisible();
      await page.evaluate(() => {
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("pageshow"));
      });
      await page.waitForTimeout(150);
      expect(count()).toBe(beforeAuto + 1);
      // Tapping retries again and plays once the video is back.
      options.down!.clear();
      await retry.click();
      await plays(page, 1).toBe(true);
      await expect(retry).toHaveCount(0);
    });

    test("leaving the community's own page ends what its videos were asking for", async ({
      page,
    }) => {
      const paths = VIDEOS.slice(0, 3).map(({ id }) => `/api/media/${id}/playback`);
      const silent = new Set(paths);
      await using site = await home({
        capabilities: { publicVideo: true },
        silent,
      });
      const waiting = (wanted: string[]) =>
        site.open.filter((path) => wanted.includes(path)).length;
      await page.goto(`${site.origin}/#/community`);
      await expect.poll(() => waiting(paths)).toBe(3);
      await go(page, "#/settings");
      // Soon: left alone, a browser may drop them by itself much later.
      await expect.poll(() => waiting(paths), { timeout: 1_500 }).toBe(0);

      // Nor does its list go on.
      silent.add("/api/media/feed");
      await go(page, "#/community");
      await expect.poll(() => waiting(["/api/media/feed"])).toBe(1);
      await go(page, "#/settings");
      await expect.poll(() => waiting(["/api/media/feed"])).toBe(0);
    });

    test("a video gone since is taken away as soon as the feed says so", async ({
      page,
    }) => {
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await go(page, "#/community");
      await expect(videos(page)).toHaveCount(0);
      site.pages[0] = [VIDEOS[1]!, VIDEOS[2]!];
      await go(page, "#/");
      await expect(post(page, 1)).toHaveCount(0);
      await expect(page.locator("[data-video-picture]")).toHaveCount(0);
      await plays(page, 2).toBe(true);
    });

    test("kept videos outlast a feed that is down, and not one that refuses", async ({
      page,
    }) => {
      const options: Home = { down: new Set(), refused: new Set() };
      await using site = await home(options);
      const feeds = () =>
        site.requests.filter((path) => path === "/api/media/feed").length;
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);

      await go(page, "#/community");
      await expect(videos(page)).toHaveCount(0);
      options.down!.add("/api/media/feed");
      let before = feeds();
      await go(page, "#/");
      await expect.poll(feeds).toBeGreaterThan(before);
      await plays(page, 1).toBe(true);
      const stale = page.locator("[data-refresh-notice]");
      await expect(stale).toContainText("Couldn’t refresh");
      options.down!.clear();
      await stale.getByRole("button", { name: "Try again" }).click();
      await expect(stale).toHaveCount(0);
      await plays(page, 1).toBe(true);

      await go(page, "#/community");
      await expect(videos(page)).toHaveCount(0);
      options.refused!.add("/api/media/feed");
      before = feeds();
      await go(page, "#/");
      await expect.poll(feeds).toBeGreaterThan(before);
      await expect(page.getByText("Couldn’t load the feed")).toBeVisible();
      await expect(page.locator("[data-media-post]")).toHaveCount(0);
      // Nor is there anything left of them the next time.
      await go(page, "#/community");
      options.silent = new Set(["/api/media/feed"]);
      await go(page, "#/");
      await expect(page.locator('[data-video-feed="loading"]')).toBeVisible();
      await expect(page.locator("[data-media-post]")).toHaveCount(0);
    });

    test("no still picture of the last video is shown to whoever comes back after signing out", async ({
      page,
    }) => {
      await using site = await home({ signedIn: true });
      // Counted as they appear, so one that is there for a moment is not missed.
      await page.addInitScript(() => {
        const seen = window as unknown as { pictures: number };
        seen.pictures = 0;
        new MutationObserver((changes) => {
          for (const { addedNodes } of changes)
            for (const node of addedNodes)
              if (
                node instanceof Element &&
                (node.matches("[data-video-picture]") ||
                  node.querySelector("[data-video-picture]"))
              )
                seen.pictures++;
        }).observe(document, { childList: true, subtree: true });
      });
      const pictures = () =>
        page.evaluate(() => (window as unknown as { pictures: number }).pictures);
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      // The picture is there for the member while they are signed in.
      await go(page, "#/settings");
      await expect(videos(page)).toHaveCount(0);
      await go(page, "#/");
      await plays(page, 1).toBe(true);
      const before = await pictures();
      expect(before).toBeGreaterThan(0);

      await go(page, "#/settings");
      await page
        .getByRole("button", { name: "Sign out", exact: true })
        .filter({ visible: true })
        .click();
      await expect(page.getByText("Signed out.")).toBeVisible();
      await go(page, "#/");
      await plays(page, 1).toBe(true);
      expect(await pictures()).toBe(before);
    });

    test("nothing kept for a member is left after signing out, or after ten minutes", async ({
      page,
    }) => {
      const options: Home = { signedIn: true };
      await using site = await home(options);
      await page.clock.install();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await go(page, "#/settings");
      await page
        .getByRole("button", { name: "Sign out", exact: true })
        .filter({ visible: true })
        .click();
      await expect(page.getByText("Signed out.")).toBeVisible();
      options.silent = new Set(["/api/media/feed"]);
      await go(page, "#/");
      await expect(page.locator('[data-video-feed="loading"]')).toBeVisible();
      await expect(page.locator("[data-media-post]")).toHaveCount(0);

      // The visitor's own, once read, are kept for ten minutes and no longer.
      options.silent.clear();
      await page.reload();
      await plays(page, 1).toBe(true);
      await go(page, "#/community");
      await expect(videos(page)).toHaveCount(0);
      await page.clock.fastForward(10 * 60_000 + 1_000);
      options.silent.add("/api/media/feed");
      await go(page, "#/");
      await expect(page.locator('[data-video-feed="loading"]')).toBeVisible();
      await expect(page.locator("[data-media-post]")).toHaveCount(0);
    });

    test("a community without videos keeps its own page as Home", async ({
      page,
    }) => {
      await using site = await home({
        publicVideo: false,
        silent: new Set(["/api/capabilities"]),
      });
      for (const path of ["/", "/#/community"]) {
        await page.goto(site.origin + path);
        await expect(
          page.getByRole("heading", { name: "Harbor Sound", level: 1 }),
        ).toBeVisible();
        await expect(songs(page)).toHaveCount(2);
        await expect(forYou(page)).toHaveAttribute("aria-current", "page");
      }
      // Asked for beside the settings, before they say there are none. The
      // community's own page does not ask at all.
      expect(
        site.requests.filter((path) => path.startsWith("/api/media/")),
      ).toEqual(["/api/media/feed"]);
      await expect(videos(page)).toHaveCount(0);
    });

    // What the server answers after a configuration revision without its Dance policy.
    test("videos that can be watched but not posted play, and no posting is offered", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        capabilities: { publicVideo: true, publicVideoPublishing: false },
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);

      await page.goto(`${site.origin}/#/publish`);
      await expect(
        page.getByRole("heading", { name: "Not available here" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Post a video", exact: true }),
      ).toHaveCount(0);
    });

    test("Use this song opens the video composer past its song step, for who may post a video", async ({
      page,
    }) => {
      const song = SONGS[0]!;
      await page.route(`**/api/public/posts/${song.postId}/*`, (route) =>
        route.request().url().endsWith("/proof")
          ? route.fulfill({
              json: {
                schema: "pirate.community-publication-proof/1",
                transactionHash: `0x${"e".repeat(64)}`,
                post: {
                  communityId: COMMUNITY, postId: song.postId, authorId: `0x${"c".repeat(64)}`, revision: 1,
                  media: [{ role: "audio", sha256: `0x${"5".repeat(64)}`, byteLength: 320_044 }],
                },
              },
            })
          : route.fulfill({ contentType: "audio/wav", body: silence(20) }),
      );
      // The person's own profile, and what the server knows of this song.
      const samples = 20 * 48_000;
      await page.route("**/api/profile/owner", (route) =>
        route.fulfill({ json: fixtureOwner(COMMUNITY, "11111111-1111-4111-8111-111111111111", `0x${"d".repeat(64)}`) }));
      await page.route("**/api/media/capability*", (route) =>
        route.fulfill({ json: { publicPosting: { allowed: true, reason: "" }, privateReview: { allowed: true, reason: "" } } }));
      await page.route(`**/api/media/songs/${song.postId}`, (route) =>
        route.fulfill({ json: {
          version: "pirate.community-video-song-facts/1", communityId: COMMUNITY, postId: song.postId, postRevision: 1,
          songKey: keyOf(song.postId), songRevision: 1, audioRevision: 1, audioSha256: "5".repeat(64),
          durationSamples: samples, title: song.title, audioUrl: `/api/public/posts/${song.postId}/audio`,
        } }));
      await page.route(`**/api/media/songs/${song.postId}/preflight`, (route) =>
        route.fulfill({ json: {
          state: "ready", song_post_id: song.postId, audio_revision: 1, canonical_duration_samples: samples,
          interval_policy: { min_clip_duration_samples: 3 * 48_000, max_clip_duration_samples: 15 * 48_000, policy_revision: 1, sample_rate_hz: 48_000 },
          interval: route.request().postDataJSON().interval ? { accepted: true } : null,
        } }));
      const menu = page.getByRole("button", { name: "Post options" });
      const use = page.getByRole("menuitem", { name: "Use this song" });
      {
        await using site = await home({ capabilities: { publicVideo: true, publicVideoPublishing: true } });
        await page.goto(`${site.origin}/#song-${song.postId}`);
        await menu.click();
        await expect(page.getByRole("menuitem", { name: "Publication receipt" })).toBeVisible();
        await expect(use).toHaveCount(0);
      }
      await using site = await home({
        signedIn: true,
        capabilities: { publicVideo: true, publicVideoPublishing: true },
      });
      await page.goto(`${site.origin}/#song-${song.postId}`);
      await menu.click();
      await expect(use).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`use-song-menu-${screen}.png`) });
      await use.click();
      await expect.poll(() => new URL(page.url()).hash).toBe("#/publish");
      // On a phone the step covers the screen; on a computer it is part of the page.
      const start = page.getByRole(screen === "desktop" ? "group" : "dialog", { name: "Start", exact: true });
      await expect(start.getByText(song.title, { exact: true })).toBeVisible();
      await expect(start.getByRole("button", { name: "Next", exact: true })).toBeEnabled();
      await page.screenshot({ path: test.info().outputPath(`use-song-start-${screen}.png`) });
    });

    test("a song in an open draw says so on its video, its card and its row, for a member", async ({ page }) => {
      let answer!: () => void;
      const read = new Promise<void>((done) => { answer = done; });
      const offer = {
        offerId: "draw", postId: SONGS[0]!.postId, drawingId: "1", ticketCount: 0, mode: "quicknet-6343",
        chance: { numerator: "1", denominator: "2" }, opensAt: Date.now() - 60_000, cutoffAt: Date.now() + 86_400_000,
      };
      await page.route("**/api/rewards/offers", async (route) => {
        await read;
        await route.fulfill({ json: { practiceOnly: true, offers: [
          offer,
          { ...offer, offerId: "over", postId: SONGS[1]!.postId, cutoffAt: Date.now() - 1_000 },
        ] } });
      });
      const capabilities = { publicVideo: true, rewards: true, learningServiceMode: "internal" };
      await using site = await home({ signedIn: true, capabilities });
      await page.goto(site.origin);
      // The video plays without this answer.
      await plays(page, 1).toBe(true);
      const pill = (n: number) => post(page, n).locator("[data-feed-rewards]");
      await expect(pill(1)).toHaveCount(0);
      answer();
      await expect(pill(1)).toHaveText("Lottery");
      await expect(pill(2)).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath(`feed-rewards-${screen}.png`) });
      await pill(1).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(`#song-${SONGS[0]!.postId}`);
      await expect(page.getByRole("button", { name: "Rewards, 1 activity" })).toBeVisible();

      await go(page, "#/community");
      const gift = page.getByRole("link", { name: "Rewards, 1 activity" });
      await expect(gift).toHaveCount(1);
      await expect(gift).toHaveAttribute("href", `/#song-${SONGS[0]!.postId}`);
      await gift.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`community-rewards-${screen}.png`) });

      await go(page, "#/songs");
      await page.getByRole("button", { name: new RegExp(SONGS[0]!.title) }).click();
      await expect(page.getByRole("dialog").getByText("Lottery", { exact: true })).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: test.info().outputPath(`your-songs-rewards-${screen}.png`), animations: "disabled" });
    });

    test("the artist stands on the video, the song card and Your songs, where one is named", async ({ page }) => {
      const artist = "The Tidewater";
      await using site = await home({
        artist, signedIn: true, capabilities: { publicVideo: true },
        pages: [[{ ...VIDEOS[0]!, artist }, VIDEOS[1]!]],
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await expect(post(page, 1).locator("[data-feed-song]")).toHaveText(`Harbor Signal - ${artist}`);
      await expect(post(page, 2).locator("[data-feed-song]")).toHaveText("Low Tide");
      await page.screenshot({ path: test.info().outputPath(`feed-artist-${screen}.png`) });
      await go(page, "#/community");
      const card = page.locator(`[data-community-post="${SONGS[0]!.postId}"]`);
      await expect(card.getByText(artist, { exact: true })).toBeVisible();
      await expect(page.locator(`[data-community-video="${VIDEOS[0]!.id}"]`).getByText(`Harbor Signal - ${artist}`)).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      await page.screenshot({ path: test.info().outputPath(`community-artist-${screen}.png`) });
      await go(page, "#/songs");
      await expect(page.getByText(artist, { exact: true }).first()).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`your-songs-artist-${screen}.png`) });
    });

    test("the community page names the site, and a phone has a way back to Home", async ({ page }) => {
      await using site = await home({ capabilities: { publicVideo: true } });
      await page.goto(`${site.origin}/#/community`);
      const overview = page.getByRole("region", { name: "Community overview" });
      await expect(overview.getByText(new URL(site.origin).host, { exact: true })).toBeVisible();
      const back = page.getByRole("button", { name: "Go back", exact: true });
      if (screen === "phone") {
        await back.click();
        await expect(page).toHaveURL(`${site.origin}/#/`);
        await expect(back).toHaveCount(0);
      } else await expect(back).toBeHidden();
    });

    test("the controller's own community says Owner", async ({ page }) => {
      const wallet = `0x${"9".repeat(40)}`;
      await using site = await home({
        signedIn: true, sessionWallet: wallet, controller: wallet, capabilities: { publicVideo: true },
      });
      await page.goto(`${site.origin}/#/community`);
      await expect(page.getByRole("region", { name: "Community overview" }).getByText("Owner", { exact: true })).toBeVisible();
      await page.screenshot({ path: test.info().outputPath(`community-owner-${screen}.png`) });
    });

    test("a wallet that may not post songs is told which one can", async ({ page }) => {
      await using site = await home({
        signedIn: true,
        capabilities: { upload: true, publication: true },
      });
      await page.goto(`${site.origin}/#/publish`);
      await expect(page.getByRole("heading", { name: "Not available here" })).toBeVisible();
      await expect(page.getByText("Sign in with the owner’s wallet to post songs.", { exact: true })).toBeVisible();
    });

    test("until the community answers Home waits, and shows nothing it may take back", async ({
      page,
    }) => {
      await using site = await home({
        silent: new Set(["/.well-known/pirate-client.json"]),
      });
      await page.goto(site.origin);
      await expect(page.getByRole("status", { name: "Loading" })).toBeVisible();
      await expect(page.locator("[data-community-avatar-loading]")).toHaveCount(
        0,
      );
    });

    test("a community that cannot be read says so, then shows its videos", async ({
      page,
    }) => {
      const down = new Set(["/.well-known/pirate-client.json"]);
      await using site = await home({ down });
      await page.goto(site.origin);
      await expect(
        page.getByRole("heading", { name: "Couldn’t load the feed" }),
      ).toBeVisible();
      down.clear();
      await page.getByRole("button", { name: "Try again" }).click();
      await plays(page, 1).toBe(true);
    });

    test("non-controller member never sees a video revoke action on Home or Community", async ({
      page,
    }) => {
      await using site = await home({
        signedIn: true,
        sessionWallet: `0x${"1".repeat(40)}`,
        controller: `0x${"9".repeat(40)}`,
        capabilities: { publicVideo: true },
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true })
        .click();
      await expect(page.locator('[data-media-more-row="mute"]').filter({ visible: true })).toBeVisible();
      await expect(page.locator('[data-media-more-row="revoke"]')).toHaveCount(0);
      await page.keyboard.press("Escape");

      await page.goto(`${site.origin}/#/community`);
      await expect(page.locator("[data-community-video]").first()).toBeVisible();
      await expect(page.getByText("Owner", { exact: true })).toHaveCount(0);
      await expect(
        page.locator("[data-community-video]").getByRole("button", { name: "Post options" }),
      ).toHaveCount(0);
      expect(site.revokes).toEqual([]);
    });

    test("the community lists songs and videos together, newest first, each with its author and age", async ({
      page,
    }) => {
      const hour = 3_600_000, now = Date.now();
      const authorId = `0x${"c".repeat(64)}`;
      await using site = await home({
        capabilities: { publicVideo: true },
        songTimes: [now - 2 * hour, now - 4 * hour].map((at) => Math.floor(at / 1000)),
        pages: [[
          { ...VIDEOS[0]!, readyAt: now - hour, authorId },
          { ...VIDEOS[1]!, readyAt: now - 3 * hour, authorId },
        ]],
      });
      await page.goto(`${site.origin}/#/community`);
      const posts = page.getByRole("main", { name: "Community feed" }).getByRole("article");
      await expect(posts).toHaveCount(4);
      await expect(posts.locator("time")).toHaveText(["1h", "2h", "3h", "4h"]);
      expect(
        await posts.evaluateAll((all) => all.map((post) => post.getAttribute("data-community-post"))),
      ).toEqual([VIDEOS[0]!.id, SONGS[0]!.postId, VIDEOS[1]!.id, SONGS[1]!.postId]);
      // The same author reads the same on a video as on a song.
      const name = await posts.nth(1).getByText(/^User [A-Z0-9]{6}$/).innerText();
      await expect(posts.nth(0).getByText(name, { exact: true })).toBeVisible();
      await expect(page.getByText("Reference dances")).toHaveCount(0);

      await posts.nth(0).getByRole("button", { name: `Play ${VIDEOS[0]!.title}`, exact: true }).click();
      await expect
        .poll(() => posts.nth(0).locator("video").evaluate((video: HTMLVideoElement) => video.currentTime))
        .toBeGreaterThan(0.2);
      await page.getByRole("button", { name: "Songs", exact: true }).click();
      await expect(posts).toHaveCount(2);
    });

    test("the community goes on past the first page of videos, each at its time", async ({ page }, info) => {
      const hour = 3_600_000, now = Date.now(), authorId = `0x${"c".repeat(64)}`;
      await using site = await home({
        capabilities: { publicVideo: true },
        songTimes: [2, 4].map((ago) => Math.floor((now - ago * hour) / 1000)),
        // One video on a page, so that none of the later ones is there at first.
        pages: [1, 3, 5, 6, 7, 8].map((ago, index) => [{ ...VIDEOS[index]!, readyAt: now - ago * hour, authorId }]),
      });
      await page.goto(`${site.origin}/#/community`);
      const posts = page.getByRole("main", { name: "Community feed" }).getByRole("article");
      await expect(posts.first()).toBeVisible();
      await page.screenshot({ path: info.outputPath("community-top.png"), animations: "disabled" });
      await expect(async () => {
        await posts.last().scrollIntoViewIfNeeded();
        await expect(posts).toHaveCount(8, { timeout: 500 });
      }).toPass();
      await expect(posts.locator("time")).toHaveText(["1h", "2h", "3h", "4h", "5h", "6h", "7h", "8h"]);
    });

    test("a profile lists a person's songs and videos together, and only then says there are none", async ({
      page,
    }) => {
      const hour = 3_600_000, now = Date.now();
      const authorId = `0x${"c".repeat(64)}`, quiet = `0x${"9".repeat(64)}`;
      await using site = await home();
      const profile = (id: string) => ({
        schema: "pirate.community-profile/1", communityId: COMMUNITY, authorId: id, revision: 1,
        displayName: id === authorId ? "Harbor singer" : null, bio: null, avatarRef: null, coverRef: null,
      });
      const song = (index: number, at: number) => ({
        manifest: {
          schema: "pirate.community-post/4", ...SONGS[index]!, authorId, language: "en", rating: "general",
          publishedAt: Math.floor(at / 1000),
        },
        audioUrl: `/api/public/posts/${SONGS[index]!.postId}/audio`,
        postUrl: `/#song-${SONGS[index]!.postId}`,
        transactionHash: `0x${"e".repeat(64)}`,
      });
      await page.route(/\/api\/public\/authors\//, (route) => {
        const [, id, activity] = /authors\/(0x[0-9a-f]{64})(\/activity)?$/.exec(new URL(route.request().url()).pathname)!;
        return route.fulfill({ json: activity
          ? {
              schema: "pirate.community-profile-activity/1", communityId: COMMUNITY, authorId: id,
              profile: profile(id!), nextCursor: null, window: "current-public-catalogue",
              items: id === authorId ? [song(0, now - 2 * hour), song(1, now - 5 * hour)] : [],
            }
          : profile(id!) });
      });
      let down = true, slow: Promise<void> | undefined;
      const asked: string[] = [];
      await page.route(/\/api\/media\/feed\?author=/, async (route) => {
        const query = new URL(route.request().url()).searchParams, id = query.get("author"), cursor = query.get("cursor");
        asked.push(`${id === authorId ? "singer" : "quiet"}:${cursor ?? "first"}`);
        await slow;
        if (down) return route.fulfill({ status: 503, json: { error: "down" } });
        const video = (index: number, at: number) => ({ ...VIDEOS[index]!, readyAt: at, authorId });
        // Every video of the middle page was held back: it is empty, not the end.
        const pages = {
          first: { items: [video(0, now - hour)], cursor: "two" },
          two: { items: [], cursor: "three" },
          three: { items: [video(1, now - 3 * hour)], cursor: null },
        };
        return route.fulfill({ json: {
          version: "pirate.community-media/1",
          ...(id === authorId ? pages[(cursor ?? "first") as keyof typeof pages] : { items: [], cursor: null }),
        } });
      });

      await page.goto(`${site.origin}/#profile-${authorId}`);
      const posts = page.locator("[data-profile-activity]").getByRole("article");
      // The community stands under the person's name.
      await expect(page.getByRole("region", { name: "Profile", exact: true }).getByText("Harbor Sound", { exact: true })).toBeVisible();
      // Videos that cannot be read leave the songs, and can be asked for again.
      await expect(posts.locator("time")).toHaveText(["2h", "5h"]);
      // The end of the list has asked again by itself by then, and says nothing.
      await expect.poll(() => asked.length).toBeGreaterThan(1);
      await expect(page.getByRole("button", { name: "Load more", exact: true })).toBeEnabled();
      await expect(page.getByRole("heading", { name: "Couldn’t load posts" })).toHaveCount(0);
      await expect(posts.locator("time")).toHaveText(["2h", "5h"]);
      down = false;
      await page.getByRole("button", { name: "Load more", exact: true }).click();
      await expect(posts.locator("time")).toHaveText(["1h", "2h", "3h", "5h"]);
      expect(
        await posts.evaluateAll((all) => all.map((post) => post.getAttribute("data-community-post"))),
      ).toEqual([VIDEOS[0]!.id, SONGS[0]!.postId, VIDEOS[1]!.id, SONGS[1]!.postId]);
      await expect(posts.nth(0).getByRole("link", { name: "Harbor singer" })).toBeVisible();
      await expect(posts.nth(0).getByRole("button", { name: `Play ${VIDEOS[0]!.title}` })).toBeVisible();
      await expect(page.getByRole("button", { name: "Load more" })).toHaveCount(0);
      expect(asked.slice(-3)).toEqual(["singer:first", "singer:two", "singer:three"]);
      await page.screenshot({ path: test.info().outputPath(`profile-${screen}.png`) });

      // Slow ones do not hold the songs back, and join them when they come.
      let answer!: () => void;
      slow = new Promise<void>((done) => { answer = done; });
      await page.reload();
      await expect(posts.locator("time")).toHaveText(["2h", "5h"]);
      answer();
      await expect(posts.locator("time")).toHaveText(["1h", "2h", "3h", "5h"]);

      // Someone without songs: nothing is said before the videos have answered.
      down = true;
      await page.goto(`${site.origin}/#profile-${quiet}`);
      await expect(page.getByRole("heading", { name: "Couldn’t load posts" })).toBeVisible();
      await expect(page.getByText("No posts yet", { exact: true })).toHaveCount(0);
      down = false;
      await page.getByRole("button", { name: "Try again", exact: true }).click();
      await expect(page.getByText("No posts yet", { exact: true })).toBeVisible();
    });

    // Report can fail by showing where nobody takes reports, by naming the
    // wrong video or song, by opening the page without the address, or by
    // opening it only after a wait, which Safari blocks.
    test("Report copies what is reported and opens the community's own page", async ({
      page,
    }) => {
      const reports = "https://reports.example/form";
      await using site = await home({ reportUrl: reports, capabilities: { publicVideo: true } });
      const context = page.context();
      await context.route("https://reports.example/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Reports</title>" }),
      );
      await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: site.origin,
      });
      const pressed = async (press: () => Promise<void>) => {
        const opened = context.waitForEvent("page");
        await press();
        const tab = await opened;
        await tab.waitForURL(reports);
        await tab.close();
        await page.bringToFront();
        return page.evaluate(() => navigator.clipboard.readText());
      };

      // Each opening, and whether the tap was still being handled.
      await page.addInitScript(() => {
        const open = window.open.bind(window);
        window.open = (...args) => {
          const root = document.documentElement.dataset;
          root.openedIn = (root.openedIn ?? "") + (window.event?.type ?? "later");
          return open(...args);
        };
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true })
        .click();
      expect(
        await pressed(() =>
          page.locator('[data-media-more-row^="report"]').filter({ visible: true }).click(),
        ),
      ).toBe(site.origin + VIDEOS[0]!.playbackUrl);
      // The menu has closed by now, and has not opened a second page.
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.waitForTimeout(500);
      await expect(page.locator("html")).toHaveAttribute(
        "data-opened-in", screen === "phone" ? "click" : "pointerup",
      );

      await page.goto(`${site.origin}/#/community`);
      await page
        .locator(`[data-community-post="${VIDEOS[1]!.id}"]`)
        .getByRole("button", { name: "Post options" })
        .click();
      expect(
        await pressed(() => page.getByRole("menuitem", { name: "Report" }).click()),
      ).toBe(site.origin + VIDEOS[1]!.playbackUrl);

      await page.locator(`[data-community-post="${SONGS[0]!.postId}"]`)
        .getByRole("button", { name: "Post options" })
        .click();
      expect(
        await pressed(() => page.getByRole("menuitem", { name: "Report" }).click()),
      ).toBe(`${site.origin}/#song-${SONGS[0]!.postId}`);

      await page.goto(`${site.origin}/#song-${SONGS[0]!.postId}`);
      await page.getByRole("button", { name: "Post options" }).filter({ visible: true }).click();
      expect(
        await pressed(() => page.getByRole("menuitem", { name: "Report" }).click()),
      ).toBe(`${site.origin}/#song-${SONGS[0]!.postId}`);

      // In Arabic the word that the address was copied is Arabic too.
      await page.goto(`${site.origin}/?lang=ar#/community`);
      await page.locator(`[data-community-post="${SONGS[0]!.postId}"]`)
        .getByRole("button", { name: "Post options" })
        .click();
      expect(
        await pressed(() => page.getByRole("menuitem", { name: "إبلاغ" }).click()),
      ).toBe(`${site.origin}/#song-${SONGS[0]!.postId}`);
      await expect(page.getByText("تم نسخ الرابط")).toBeVisible();
    });

    test("without a page for reports no menu offers Report", async ({ page }) => {
      await using site = await home();
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);
      await post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true })
        .click();
      await expect(
        page.locator('[data-media-more-row="mute"]').filter({ visible: true }),
      ).toBeVisible();
      await expect(page.locator('[data-media-more-row^="report"]')).toHaveCount(0);
      await page.keyboard.press("Escape");
      // The menu of a song card is there all the same, with Share.
      await page.goto(`${site.origin}/#/community`);
      await page.locator(`[data-community-post="${SONGS[0]!.postId}"]`)
        .getByRole("button", { name: "Post options" })
        .click();
      await expect(page.getByRole("menuitem")).toHaveText(["Share"]);
      await page.keyboard.press("Escape");
      await page.goto(`${site.origin}/#song-${SONGS[0]!.postId}`);
      await page.getByRole("button", { name: "Post options" }).filter({ visible: true }).click();
      await expect(page.getByRole("menuitem", { name: "Publication receipt" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Report" })).toHaveCount(0);
    });

    test("controller confirms video revoke in Home feed and sees refreshed feed", async ({
      page,
    }) => {
      const controllerWallet = `0x${"a".repeat(40)}`;
      await using site = await home({
        signedIn: true,
        sessionWallet: controllerWallet,
        controller: controllerWallet,
        pages: [[VIDEOS[0]!, VIDEOS[1]!]],
        capabilities: { publicVideo: true },
      });
      await page.goto(site.origin);
      await plays(page, 1).toBe(true);

      // Open More options -> Remove video -> Cancel (no POST).
      await post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true })
        .click();
      const removeRow = page
        .locator('[data-media-more-row="revoke"]')
        .filter({ visible: true });
      await expect(removeRow).toBeVisible();
      await removeRow.click();

      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(VIDEOS[0]!.title);
      await expect(dialog).toContainText(/disappear|no longer/i);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toBeHidden();
      expect(site.revokes).toEqual([]);

      // Reopen -> Confirm removal -> POST /api/media/:id/revoke -> refreshed feed without video 1.
      await post(page, 1)
        .getByRole("button", { name: "More options" })
        .filter({ visible: true })
        .click();
      await page
        .locator('[data-media-more-row="revoke"]')
        .filter({ visible: true })
        .click();
      await expect(dialog).toBeVisible();
      await dialog
        .getByRole("button", { name: "Confirm removal", exact: true })
        .click();
      await expect(dialog).toBeHidden();
      await expect(post(page, 1)).toHaveCount(0);
      await expect(post(page, 2)).toBeVisible();
      expect(site.revokes).toEqual([
        { id: VIDEOS[0]!.id, csrf: "fixture", origin: site.origin },
      ]);
    });

    test("controller sees safe error on 403 ownership refusal and succeeds on revoking another member's video in Community", async ({
      page,
    }) => {
      const controllerWallet = `0x${"a".repeat(40)}`;
      await using site = await home({
        signedIn: true,
        sessionWallet: controllerWallet,
        controller: controllerWallet,
        pages: [[VIDEOS[0]!, VIDEOS[1]!]],
        capabilities: { publicVideo: true },
        revoke: (id) =>
          id === VIDEOS[0]!.id
            ? { status: 403, body: { error: "media_review_forbidden" } }
            : undefined,
      });
      await page.goto(`${site.origin}/#/community`);
      const card = (index: number) =>
        page.locator(`[data-community-post="${VIDEOS[index]!.id}"]`);
      const remove = async (index: number) => {
        await card(index).getByRole("button", { name: "Post options" }).click();
        await page.getByRole("menuitem", { name: "Remove video", exact: true }).click();
      };

      // Own-video refusal (403) shows safe error without raw code and keeps video visible.
      await remove(0);
      const dialog = page.getByRole("dialog");
      await expect(dialog).toBeVisible();
      await dialog
        .getByRole("button", { name: "Confirm removal", exact: true })
        .click();
      const alert = dialog.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(alert).toContainText(/another member/i);
      await expect(alert).not.toContainText("media_review_forbidden");
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(card(0)).toBeVisible();

      // Another member's video succeeds with 204 and disappears after refresh.
      await remove(1);
      await expect(dialog).toBeVisible();
      await dialog
        .getByRole("button", { name: "Confirm removal", exact: true })
        .click();
      await expect(dialog).toBeHidden();
      await expect(card(1)).toHaveCount(0);
      await expect(card(0)).toBeVisible();
    });
  });
}

test("on a phone nothing over the video overlaps anything else", async ({
  page,
}) => {
  await page.setViewportSize(screens.phone);
  await using site = await home({ capabilities: { study: true } });
  await page.goto(site.origin);
  const box = async (locator: Locator) => {
    await expect(locator).toBeVisible();
    return (await locator.boundingBox())!;
  };
  const menu = await box(page.getByRole("button", { name: "Open navigation" }));
  const signIn = await box(page.getByRole("button", { name: "Sign in" }));
  const more = await box(
    post(page, 1)
      .getByRole("button", { name: "More options" })
      .filter({ visible: true }),
  );
  const title = await box(songOf(page, 1));
  await box(post(page, 1).getByRole("button", { name: "Study" }));
  const rail = await box(post(page, 1).locator("[data-feed-rail]"));
  const tabs = await box(
    page.getByRole("navigation", { name: "Primary navigation" }),
  );
  const right = (b: typeof menu) => b.x + b.width;
  const bottom = (b: typeof menu) => b.y + b.height;
  expect(right(menu)).toBeLessThanOrEqual(signIn.x);
  expect(bottom(signIn)).toBeLessThanOrEqual(more.y);
  expect(bottom(more)).toBeLessThanOrEqual(rail.y);
  expect(right(title)).toBeLessThanOrEqual(rail.x);
  expect(bottom(title)).toBeLessThanOrEqual(tabs.y);
  expect(bottom(rail)).toBeLessThanOrEqual(tabs.y);
});

test.describe("with a finger", () => {
  test.use({ viewport: screens.phone, hasTouch: true, isMobile: true });
  test("a swipe moves on by exactly one video, and back", async ({ page }) => {
    await using site = await home();
    await page.goto(site.origin);
    await plays(page, 1).toBe(true);
    const cdp = await page.context().newCDPSession(page);
    const swipeBy = async (from: number, by: number) => {
      const send = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
        cdp.send("Input.dispatchTouchEvent", {
          type,
          touchPoints: y === undefined ? [] : [{ x: 195, y, id: 1 }],
        });
      await send("touchStart", from);
      for (let step = 1; step <= 14; step++)
        await send("touchMove", from + (by * step) / 14);
      await send("touchEnd");
    };
    for (const [n, from, by] of [
      [2, 700, -550],
      [3, 700, -550],
      [2, 150, 550],
    ] as const) {
      await swipeBy(from, by);
      await expect(post(page, n)).toBeInViewport({ ratio: 0.99 });
      await plays(page, n).toBe(true);
      await expect
        .poll(() =>
          videos(page).evaluate((list) => list.scrollTop / list.clientHeight),
        )
        .toBe(n - 1);
    }
  });
});
