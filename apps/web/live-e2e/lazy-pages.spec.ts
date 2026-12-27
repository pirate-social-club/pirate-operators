// Lazy loading, sequential prefetching, playback continuity, stale-tab 404
// recovery, and direct-opening preloads for off-Home pages against dist/live.
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";
import { fixtureOwner, fixtureProfile } from "./account-fixture.ts";
import { openingAnswer } from "./capabilities-fixture.ts";

const here = (path: string) =>
  resolve(fileURLToPath(new URL(path, import.meta.url)));
const DIST = here("../dist/live");
const PENPAL_PATH = here("../node_modules/penpal/dist/penpal.mjs");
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
const POST_ID = `0x${"1".repeat(64)}` as const;
const AUTHOR_ID = `0x${"8".repeat(64)}` as const;
const WALLET = `0x${"7".repeat(40)}` as const;
const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";
const SONG_TITLE = "Harbor Signal";
const VIDEO_ID = "00000000-0000-4000-8000-000000000001";
const VIDEO_ID_2 = "00000000-0000-4000-8000-000000000002";
const OTHER_AUTHOR_ID = `0x${"9".repeat(64)}` as const;
const SONG_KEY = songKeyOf({
  chainId: 6343,
  posts: POSTS,
  communityId: COMMUNITY,
  postId: POST_ID,
});

/** Valid mono 8 kHz silent WAV long enough to stay playing across route switches. */
function silenceWav(seconds: number): Buffer {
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
}

function sendRange(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: Buffer,
  contentType: string,
) {
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range);
    if (match) {
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
      if (start <= end && start < body.length) {
        res.writeHead(206, {
          "content-type": contentType,
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${body.length}`,
          "content-length": String(end - start + 1),
          "cache-control": "no-store",
        });
        res.end(body.subarray(start, end + 1));
        return;
      }
    }
  }
  res.writeHead(200, {
    "content-type": contentType,
    "accept-ranges": "bytes",
    "content-length": String(body.length),
    "cache-control": "no-store",
  });
  res.end(body);
}

interface FixtureOptions {
  readonly signedIn?: boolean;
  readonly operator?: boolean;
  readonly publisher?: boolean;
  readonly omitSongPostId?: boolean;
  readonly reportUrl?: string;
  readonly extraVideos?: readonly {
    readonly id: string;
    readonly title: string;
    readonly authorId?: string;
  }[];
  readonly videoAuthorId?: string;
  readonly verifyFails?: () => boolean;
  readonly hold?: { readonly path: string; readonly until: Promise<void> };
  readonly intercept?: (
    path: string,
    res: http.ServerResponse,
  ) => Promise<boolean | void> | boolean | void;
  readonly silent?: ReadonlySet<string>;
}

async function startFixture(options: FixtureOptions = {}) {
  const clip = await readFile(CLIP);
  const audio = silenceWav(12);
  const requests: string[] = [];
  let audioRequests = 0;
  let origin = "";
  let signedIn = options.signedIn !== false;
  let challengeCount = 0;

  const capabilities = {
    schema: "pirate.community-capabilities/1",
    membership: false,
    signIn: true,
    creatorConnection: false,
    upload: options.publisher === true,
    publication: options.publisher === true,
    policyVersion: "fixture",
    publicVideo: true,
    publicVideoPublishing: false,
  };

  const videos = [
    {
      id: VIDEO_ID,
      title: SONG_TITLE,
      authorId: options.videoAuthorId ?? AUTHOR_ID,
    },
    ...(options.extraVideos ?? []),
  ];
  const videoIds = new Set(videos.map((v) => v.id));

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
    requests.push(path);
    if (options.intercept && (await options.intercept(path, res)) === true)
      return;
    if (options.silent?.has(path)) return;
    if (options.hold?.path === path) await options.hold.until;

    if (path === "/.well-known/pirate-client.json") {
      return json(res, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY,
        canonicalOrigin: origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
        publicVideo: true,
      });
    }
    if (path === "/.well-known/pirate-community.json") {
      return json(res, {
        schema: "pirate.community-config/4",
        communityId: COMMUNITY,
        chainId: 6343,
        postsContract: POSTS,
        app: { origin },
      });
    }
    if (path === "/api/capabilities/opening") {
      return json(res, openingAnswer(capabilities));
    }
    if (path === "/api/capabilities") {
      return json(res, capabilities);
    }
    if (path === "/api/session") {
      if (!signedIn) {
        return json(res, { error: "session_required" }, 401);
      }
      return json(res, {
        authenticated: true,
        communityId: COMMUNITY,
        authorId: AUTHOR_ID,
        mossAddress: WALLET,
        csrf: "fixture-csrf",
        creator: null,
        pendingConnection: null,
        publicResults: "unavailable",
        publisher: options.publisher === true,
        operator: options.operator === true,
      });
    }
    if (path === "/api/auth/challenge" && req.method === "POST") {
      for await (const _ of req) {
        // drain POST body
      }
      challengeCount++;
      return json(res, {
        id: `challenge-${challengeCount}`,
        message: `Sign in to Harbor Collective (#${challengeCount})`,
      });
    }
    if (path === "/api/auth/verify" && req.method === "POST") {
      for await (const _ of req) {
        // drain POST body
      }
      if (options.verifyFails?.()) {
        return json(res, { error: "verify_failed" }, 500);
      }
      signedIn = true;
      return json(res, { authenticated: true, csrf: "fixture-csrf" });
    }
    if (path === "/api/public/community") {
      return json(res, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY,
        name: "Harbor Collective",
        ...(options.reportUrl ? { reportUrl: options.reportUrl } : {}),
        posts: [
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_ID,
              authorId: AUTHOR_ID,
              title: SONG_TITLE,
              language: "en",
              rating: "general",
              publishedAt: 1_796_582_400,
              media: [],
            },
            audioUrl: `/api/public/posts/${POST_ID}/audio`,
            postUrl: `/#song-${POST_ID}`,
            transactionHash: `0x${"c".repeat(64)}`,
          },
        ],
      });
    }
    if (path === `/api/public/posts/${POST_ID}/audio`) {
      audioRequests++;
      return sendRange(req, res, audio, "audio/wav");
    }
    if (path === "/api/live/posts") {
      return json(res, {
        schema: "pirate.community-live-posts/1",
        communityId: COMMUNITY,
        livePosts: [],
      });
    }
    if (path === "/api/media/feed") {
      return json(res, {
        version: MEDIA_VERSION,
        cursor: null,
        items: videos.map((video, idx) => ({
          id: video.id,
          ...(options.omitSongPostId ? {} : { songPostId: POST_ID }),
          authorId: video.authorId ?? AUTHOR_ID,
          songKey: SONG_KEY,
          songRevision: 1,
          title: video.title,
          readyAt: 1_796_582_400_000 - idx * 1000,
          playbackUrl: `/api/media/${video.id}/playback`,
          durationMs: 4000,
        })),
      });
    }
    const playbackMatch = /^\/api\/media\/([^/]+)\/playback$/.exec(path);
    if (playbackMatch && videoIds.has(playbackMatch[1]!)) {
      return sendRange(req, res, clip, "video/mp4");
    }
    if (path === "/api/notifications") {
      if (!signedIn) return json(res, { error: "session_required" }, 401);
      return json(res, { schema: "pirate.community-notifications/1", communityId: COMMUNITY, viewerAuthorId: AUTHOR_ID, items: [] });
    }
    if (path === "/api/profile/owner") {
      if (!signedIn) {
        return json(res, { error: "session_required" }, 401);
      }
      return json(
        res,
        fixtureOwner(COMMUNITY, ACCOUNT_ID, AUTHOR_ID, "Harbor Member"),
      );
    }
    if (path === "/api/public/authors") {
      return json(res, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY,
        profiles: [
          fixtureProfile(COMMUNITY, AUTHOR_ID, "Harbor Member"),
          fixtureProfile(COMMUNITY, OTHER_AUTHOR_ID, "Dockside Take"),
        ],
      });
    }
    if (path === `/api/public/authors/${AUTHOR_ID}`) {
      return json(res, fixtureProfile(COMMUNITY, AUTHOR_ID, "Harbor Member"));
    }
    if (path === `/api/public/authors/${AUTHOR_ID}/activity`) {
      return json(res, {
        schema: "pirate.community-profile-activity/1",
        communityId: COMMUNITY,
        authorId: AUTHOR_ID,
        profile: fixtureProfile(COMMUNITY, AUTHOR_ID, "Harbor Member"),
        window: "current-public-catalogue",
        items: [],
        nextCursor: null,
      });
    }
    if (path === `/api/public/authors/${AUTHOR_ID}/videos`) {
      return json(res, {
        version: MEDIA_VERSION,
        cursor: null,
        items: [],
      });
    }
    if (path === "/api/pirate-names/mine") {
      return json(res, { error: "not_found" }, 404);
    }
    if (path.startsWith("/api/")) {
      return json(res, { error: "not_found" }, 404);
    }

    const isAsset = path.startsWith("/app/assets/");
    const rel = isAsset ? path.slice(1) : "index.html";
    const file = join(DIST, rel);
    try {
      const data = await readFile(file);
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": isAsset
          ? "public, max-age=31536000, immutable"
          : "no-store",
      });
      res.end(data);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not_found");
    }
  });

  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fixture_listen_failed");
  }
  origin = `http://127.0.0.1:${address.port}`;

  return {
    origin,
    requests,
    audioRequests: () => audioRequests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise((closed) => server.close(closed));
    },
  };
}

async function stubConnection(
  page: Page,
  connection: { readonly saveData: boolean; readonly effectiveType: string },
) {
  await page.addInitScript((value) => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      get: () => value,
    });
  }, connection);
}

const videoMoving = (page: Page) =>
  expect.poll(() =>
    page
      .locator(`[data-media-post="${VIDEO_ID}"] video`)
      .evaluate((video: HTMLVideoElement) => !video.paused && video.currentTime > 0),
  );

const OFF_HOME_CHUNKS = [
  "community-feed-page-",
  "songs-page-",
  "song-page-",
  "live-notifications-page-",
  "profile-pages-",
] as const;

const DEFERRED_HOME_CHUNKS = [
  "records-",
  "feed-song-",
  "design-system-",
  "sign-in-sheet-",
  "mobile-nav-drawer-",
  "media-more-menu-",
  "video-revoke-dialog-",
] as const;

test("built index.html isolates off-Home chunks from entry and data-code-home and records exact byte totals", async () => {
  const html = await readFile(join(DIST, "index.html"), "utf8");
  const entryJs = new Set<string>();
  const entryCss = new Set<string>();

  for (const match of html.matchAll(
    /<script\b[^>]*\bsrc="\/(app\/assets\/[^"]+)"[^>]*>/g,
  )) {
    entryJs.add(match[1]!);
  }
  for (const match of html.matchAll(
    /<link\b[^>]*\brel="modulepreload"[^>]*\bhref="\/(app\/assets\/[^"]+)"[^>]*>/g,
  )) {
    entryJs.add(match[1]!);
  }
  for (const match of html.matchAll(
    /<link\b[^>]*\brel="stylesheet"[^>]*\bhref="\/(app\/assets\/[^"]+)"[^>]*>/g,
  )) {
    entryCss.add(match[1]!);
  }

  const codeAttr = (name: string) => {
    const match = new RegExp(`data-code-${name}="([^"]+)"`).exec(html);
    expect(match, `data-code-${name} must exist in index.html`).not.toBeNull();
    return match![1]!.split(" ").filter(Boolean);
  };

  const homeFiles = codeAttr("home");
  for (const name of ["community", "songs", "song", "notifications", "profile"]) {
    expect(codeAttr(name).length, `data-code-${name} must list chunks`).toBeGreaterThan(0);
  }

  const wave1 = new Set([...entryJs, ...homeFiles]);
  for (const chunk of [...OFF_HOME_CHUNKS, ...DEFERRED_HOME_CHUNKS]) {
    expect(
      [...wave1].filter((file) => file.includes(chunk)),
      `entry + data-code-home must not include ${chunk}`,
    ).toEqual([]);
  }

  const measure = async (files: Iterable<string>) => {
    let raw = 0;
    let gzip = 0;
    const items: Array<{ file: string; raw: number; gzip: number }> = [];
    for (const file of files) {
      const buf = await readFile(join(DIST, file));
      const gz = gzipSync(buf, { level: 9 }).length;
      raw += buf.length;
      gzip += gz;
      items.push({ file, raw: buf.length, gzip: gz });
    }
    return { raw, gzip, items };
  };

  const entryStats = await measure(entryJs);
  const homeStats = await measure(homeFiles);
  const cssStats = await measure(entryCss);
  const summary = {
    entryJsRaw: entryStats.raw,
    entryJsGzip: entryStats.gzip,
    homeJsRaw: homeStats.raw,
    homeJsGzip: homeStats.gzip,
    entryPlusHomeJsRaw: entryStats.raw + homeStats.raw,
    entryPlusHomeJsGzip: entryStats.gzip + homeStats.gzip,
    entryCssRaw: cssStats.raw,
    entryCssGzip: cssStats.gzip,
    entryFiles: entryStats.items,
    homeFiles: homeStats.items,
  };
  console.log("lazy-pages-sizes " + JSON.stringify(summary));
  // Hold Home's first-visit JS budget (now ~146.2 kB gzip level 9 / 147.5 kB Vite gzip, 5 files).
  expect(summary.entryPlusHomeJsGzip).toBeGreaterThan(0);
  expect(summary.entryPlusHomeJsGzip).toBeLessThanOrEqual(155_000);
  expect(wave1.size).toBeLessThanOrEqual(6);
});

test("Home defers off-Home chunks until the first video moves, then prefetches Community, Songs, and Profile sequentially", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stubConnection(page, { saveData: false, effectiveType: "4g" });

  let releaseVideo!: () => void;
  let releaseCommunity!: () => void;
  let releaseSongs!: () => void;
  const communityGate = new Promise<void>((resolve) => (releaseCommunity = resolve));
  const songsGate = new Promise<void>((resolve) => (releaseSongs = resolve));
  const order: string[] = [];

  // Gate chunk responses on the fixture server (not page.route, which disables
  // Chromium's HTTP cache) so navigating to Community verifies the real HTTP
  // cache hit warmed by plain fetch().
  await using site = await startFixture({
    signedIn: false,
    hold: {
      path: `/api/media/${VIDEO_ID}/playback`,
      until: new Promise<void>((resolve) => (releaseVideo = resolve)),
    },
    intercept: async (path) => {
      if (path.includes("sign-in-sheet-")) {
        order.push("sign-in");
      } else if (path.includes("community-feed-page-")) {
        order.push("community");
        await communityGate;
      } else if (path.includes("songs-page-")) {
        order.push("songs");
        await songsGate;
      } else if (path.includes("profile-pages-")) {
        order.push("profile");
      }
    },
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(site.origin);
  await expect(page.locator(`[data-media-post="${VIDEO_ID}"]`)).toBeAttached();
  await page.waitForTimeout(1_200);
  expect(
    site.requests.filter((path) =>
      [...OFF_HOME_CHUNKS, ...DEFERRED_HOME_CHUNKS].some((chunk) =>
        path.includes(chunk),
      ),
    ),
  ).toEqual([]);

  // Release the first video so it starts moving.
  releaseVideo();
  await videoMoving(page).toBe(true);

  // Sign-in sheet prefetches first so Join/Sign in does not wait; then
  // Community, Songs, and Profile fetch strictly one after another.
  await expect.poll(() => order).toEqual(["sign-in", "community"]);
  await page.waitForTimeout(200);
  expect(order).toEqual(["sign-in", "community"]);

  releaseCommunity();
  await expect.poll(() => order).toEqual(["sign-in", "community", "songs"]);
  await page.waitForTimeout(200);
  expect(order).toEqual(["sign-in", "community", "songs"]);

  releaseSongs();
  await expect
    .poll(() => order)
    .toEqual(["sign-in", "community", "songs", "profile"]);

  // Song detail, Notifications, viem records, and unopened menus stay unloaded.
  expect(
    site.requests.filter((path) =>
      [
        "song-page-",
        "live-notifications-page-",
        "records-",
        "feed-song-",
        "mobile-nav-drawer-",
        "media-more-menu-",
        "video-revoke-dialog-",
      ].some((chunk) => path.includes(chunk)),
    ),
  ).toEqual([]);

  // Navigating to Community uses the already-fetched chunk without refetching it.
  const communityBeforeTap = site.requests.filter((path) =>
    path.includes("community-feed-page-"),
  ).length;
  await page.evaluate(() => {
    location.hash = "#/community";
  });
  await expect(page.locator(`[data-community-post="${POST_ID}"]`)).toBeVisible();
  expect(
    site.requests.filter((path) => path.includes("community-feed-page-")),
  ).toHaveLength(communityBeforeTap);
  expect(errors).toEqual([]);
});

test("Home prefetches Community, Songs, and Profile after 3 seconds of quiet when the first video never moves", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stubConnection(page, { saveData: false, effectiveType: "4g" });
  await using site = await startFixture({
    silent: new Set([`/api/media/${VIDEO_ID}/playback`]),
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.clock.install();
  await page.goto(site.origin);
  await expect(page.locator(`[data-media-post="${VIDEO_ID}"]`)).toBeAttached();

  await page.clock.fastForward(2_000);
  await page.waitForTimeout(200);
  expect(
    site.requests.filter((path) =>
      OFF_HOME_CHUNKS.some((chunk) => path.includes(chunk)),
    ),
  ).toEqual([]);

  await page.clock.fastForward(1_500);
  const fetched = () =>
    site.requests
      .map((path) =>
        path.includes("community-feed-page-")
          ? "community"
          : path.includes("songs-page-")
            ? "songs"
            : path.includes("profile-pages-")
              ? "profile"
              : null,
      )
      .filter(
        (name): name is "community" | "songs" | "profile" => name !== null,
      );
  await expect.poll(fetched).toEqual(["community", "songs", "profile"]);
  expect(errors).toEqual([]);
});

for (const network of [
  { label: "saveData", saveData: true, effectiveType: "4g" },
  { label: "2g", saveData: false, effectiveType: "2g" },
] as const) {
  test(`does not prefetch off-Home chunks on ${network.label}, and still loads on tap`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stubConnection(page, network);
    await using site = await startFixture();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    await page.goto(site.origin);
    await videoMoving(page).toBe(true);
    await page.waitForTimeout(3_400);
    expect(
      site.requests.filter((path) =>
        OFF_HOME_CHUNKS.some((chunk) => path.includes(chunk)),
      ),
    ).toEqual([]);

    await page.evaluate(() => {
      location.hash = "#/community";
    });
    await expect(page.locator(`[data-community-post="${POST_ID}"]`)).toBeVisible();
    expect(
      site.requests.some((path) => path.includes("community-feed-page-")),
    ).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("playing song continues uninterrupted without disappearing or restarting across lazy route changes", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // Disable prefetch so each route's chunk loads asynchronously while playing.
  await stubConnection(page, { saveData: true, effectiveType: "4g" });
  await using site = await startFixture({ signedIn: true });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // Delay song-page chunk slightly to prove audio keeps playing across Suspense fallback.
  await page.route("**/song-page-*.js", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await route.continue();
  });

  await page.goto(`${site.origin}/#/community`);
  // The video in this feed can have the same title as the song.
  const songPost = page.locator(`[data-community-post="${POST_ID}"]`);
  await expect(songPost).toBeVisible();

  const player = songPost.locator(`[data-song-player="${POST_ID}"]`);
  await player.getByRole("button", { name: `Play ${SONG_TITLE}`, exact: true }).click();
  const audio = page.getByLabel(`Audio for ${SONG_TITLE}`, { exact: true });
  await expect
    .poll(() =>
      audio.evaluate((el: HTMLAudioElement) => (!el.paused ? el.currentTime : 0)),
    )
    .toBeGreaterThan(0.1);

  const initialTime = await audio.evaluate((el: HTMLAudioElement) => {
    (window as unknown as { __playingAudio?: HTMLAudioElement }).__playingAudio = el;
    return el.currentTime;
  });
  const initialAudioRequests = site.audioRequests();

  // Navigate to lazy Song detail page.
  await songPost
    .getByRole("link", { name: SONG_TITLE, exact: true })
    .click();
  await expect(page.locator('[data-public-post-state="content"]')).toBeVisible();
  await expect(
    player.getByRole("button", { name: `Pause ${SONG_TITLE}`, exact: true }),
  ).toBeVisible();

  const onSong = await audio.evaluate((el: HTMLAudioElement) => ({
    same:
      el ===
      (window as unknown as { __playingAudio?: HTMLAudioElement }).__playingAudio,
    paused: el.paused,
    currentTime: el.currentTime,
  }));
  expect(onSong.same).toBe(true);
  expect(onSong.paused).toBe(false);
  expect(onSong.currentTime).toBeGreaterThanOrEqual(initialTime);

  // Navigate across Songs, Notifications, Profile, and Settings while playing.
  for (const [hash, ready] of [
    ["#/songs", () => expect(page.getByRole("heading", { name: "Your songs" })).toBeVisible()],
    ["#/notifications", () => expect(page.getByRole("heading", { name: "Notifications" })).toBeVisible()],
    ["#/account", () => expect(page.locator('[data-persona-profile-state="success"]')).toBeVisible()],
    ["#/settings", () => expect(page.getByRole("heading", { name: "Settings" })).toBeVisible()],
  ] as const) {
    await page.evaluate((next) => {
      location.hash = next;
    }, hash);
    await ready();
    const during = await page.evaluate(() => {
      const el = (window as unknown as { __playingAudio?: HTMLAudioElement })
        .__playingAudio;
      return {
        connected: el?.isConnected ?? false,
        paused: el?.paused ?? true,
        currentTime: el?.currentTime ?? 0,
      };
    });
    expect(during.connected, `audio must remain connected on ${hash}`).toBe(true);
    expect(during.paused, `audio must remain playing on ${hash}`).toBe(false);
    expect(during.currentTime, `audio must not restart on ${hash}`).toBeGreaterThanOrEqual(
      initialTime,
    );
  }

  // Return to Community and confirm the same live player reattaches without restarting.
  await page.evaluate(() => {
    location.hash = "#/community";
  });
  await expect(songPost).toBeVisible();
  await expect(
    player.getByRole("button", { name: `Pause ${SONG_TITLE}`, exact: true }),
  ).toBeVisible();
  const afterReturn = await audio.evaluate((el: HTMLAudioElement) => ({
    same:
      el ===
      (window as unknown as { __playingAudio?: HTMLAudioElement }).__playingAudio,
    paused: el.paused,
    currentTime: el.currentTime,
  }));
  expect(afterReturn.same).toBe(true);
  expect(afterReturn.paused).toBe(false);
  expect(afterReturn.currentTime).toBeGreaterThan(initialTime);
  expect(site.audioRequests()).toBe(initialAudioRequests);
  expect(errors).toEqual([]);
});

test("shared stale-tab recovery handles a gone chunk once for every new boundary without reload loops", async ({
  browser,
}) => {
  await using site = await startFixture({ signedIn: true });

  const boundaries = [
    {
      name: "Community",
      hash: "#/community",
      pattern: "**/community-feed-page-*.js",
      heading: "Community could not be loaded",
      escape: "Go home",
      verify: async (page: Page) => {
        await expect(page.locator(`[data-community-post="${POST_ID}"]`)).toBeVisible();
      },
    },
    {
      name: "Your songs",
      hash: "#/songs",
      pattern: "**/songs-page-*.js",
      heading: "Your songs could not be loaded",
      escape: "Go home",
      verify: async (page: Page) => {
        await expect(
          page.getByRole("heading", { name: "Your songs" }),
        ).toBeVisible();
      },
    },
    {
      name: "Song",
      hash: `#song-${POST_ID}`,
      pattern: "**/song-page-*.js",
      heading: "Song could not be loaded",
      escape: "Back to community",
      verify: async (page: Page) => {
        await expect(
          page.locator('[data-public-post-state="content"]'),
        ).toBeVisible();
      },
    },
    {
      name: "Notifications",
      hash: "#/notifications",
      pattern: "**/live-notifications-page-*.js",
      heading: "Notifications could not be loaded",
      escape: "Go home",
      verify: async (page: Page) => {
        await expect(
          page.getByRole("heading", { name: "Notifications" }),
        ).toBeVisible();
      },
    },
    {
      name: "Profile",
      hash: "#/account",
      pattern: "**/profile-pages-*.js",
      heading: "Profile could not be loaded",
      escape: "Go home",
      verify: async (page: Page) => {
        await expect(
          page.locator('[data-persona-profile-state="success"]'),
        ).toBeVisible();
      },
    },
    {
      name: "Settings",
      hash: "#/settings",
      pattern: "**/profile-pages-*.js",
      heading: "Settings could not be loaded",
      escape: "Go home",
      verify: async (page: Page) => {
        await expect(
          page.getByRole("heading", { name: "Settings" }),
        ).toBeVisible();
      },
    },
  ] as const;

  for (const boundary of boundaries) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // Keep Home open without prefetching the chunk before navigating.
    await stubConnection(page, { saveData: true, effectiveType: "4g" });

    let gone = true;
    let hits = 0;
    try {
      await page.route(boundary.pattern, async (route) => {
        hits++;
        if (gone) {
          await route.fulfill({
            status: 404,
            contentType: "text/plain",
            headers: { "cache-control": "no-store" },
            body: "Not found",
          });
        } else {
          await route.continue();
        }
      });

      // Tab was already open on Home before the update removed the old chunk.
      await page.goto(site.origin);
      await expect(
        page.locator(`[data-media-post="${VIDEO_ID}"]`),
      ).toBeAttached();
      expect(hits).toBe(0);

      await page.evaluate((next) => {
        location.hash = next;
      }, boundary.hash);

      await expect(
        page.getByRole("heading", { name: boundary.heading }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: boundary.escape }),
      ).toBeVisible();

      // Confirm no automatic reload loop fires.
      await page.waitForTimeout(400);
      expect(hits, `${boundary.name} must not reload-loop`).toBe(1);

      // Explicit Reload page recovers once the new build is served.
      gone = false;
      await page.getByRole("button", { name: "Reload page" }).click();
      await expect.poll(() => hits).toBeGreaterThanOrEqual(2);
      await expect(
        page.getByRole("heading", { name: boundary.heading }),
      ).toHaveCount(0);
      await boundary.verify(page);
      expect(new URL(page.url()).hash).toBe(boundary.hash);
      expect(errors, `${boundary.name} pageerror`).toEqual([]);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }

  // Also verify that a background prefetch 404 on an open Home tab raises no
  // pageerror, does not spoil a later user tap (attempts one fresh fetch), and
  // surfaces the boundary without a reload loop if the chunk is still gone.
  const prefetchContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const prefetchPage = await prefetchContext.newPage();
  const prefetchErrors: string[] = [];
  prefetchPage.on("pageerror", (error) => prefetchErrors.push(error.message));
  await stubConnection(prefetchPage, { saveData: false, effectiveType: "4g" });
  let prefetchHits = 0;
  try {
    await prefetchPage.route("**/community-feed-page-*.js", async (route) => {
      prefetchHits++;
      await route.fulfill({
        status: 404,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Not found",
      });
    });
    await prefetchPage.goto(site.origin);
    await videoMoving(prefetchPage).toBe(true);
    await expect.poll(() => prefetchHits).toBe(1);
    expect(prefetchErrors).toEqual([]);
    await prefetchPage.evaluate(() => {
      location.hash = "#/community";
    });
    await expect(
      prefetchPage.getByRole("heading", { name: "Community could not be loaded" }),
    ).toBeVisible();
    await prefetchPage.waitForTimeout(400);
    // 1 failed background prefetch + 1 fresh retry on user navigation, no loop.
    expect(prefetchHits).toBe(2);
    expect(prefetchErrors).toEqual([]);
  } finally {
    await prefetchPage.unrouteAll({ behavior: "ignoreErrors" });
    await prefetchContext.close();
  }

  // Verify stale-tab 404 recovery on lazy Home dialog boundaries too.
  const dialogBoundaries = [
    {
      name: "Navigation drawer",
      pattern: "**/mobile-nav-drawer-*.js",
      heading: "Navigation could not be loaded",
      open: (page: Page) =>
        page.getByRole("button", { name: "Open navigation", exact: true }).click(),
      verify: async (page: Page) => {
        await page
          .getByRole("button", { name: "Open navigation", exact: true })
          .click();
        await expect(
          page.getByRole("navigation", {
            name: "Community navigation",
            exact: true,
          }),
        ).toBeVisible();
      },
    },
    {
      name: "Video options",
      pattern: "**/media-more-menu-*.js",
      heading: "Video options could not be loaded",
      open: (page: Page) =>
        page
          .locator(`[data-media-post="${VIDEO_ID}"]`)
          .getByRole("button", { name: "More options", exact: true })
          .filter({ visible: true })
          .click(),
      verify: async (page: Page) => {
        await page
          .locator(`[data-media-post="${VIDEO_ID}"]`)
          .getByRole("button", { name: "More options", exact: true })
          .filter({ visible: true })
          .click();
        await expect(
          page.locator('[data-media-more-row="mute"]').filter({ visible: true }),
        ).toBeVisible();
      },
    },
  ] as const;

  for (const boundary of dialogBoundaries) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await stubConnection(page, { saveData: true, effectiveType: "4g" });

    let gone = true;
    let hits = 0;
    try {
      await page.route(boundary.pattern, async (route) => {
        hits++;
        if (gone) {
          await route.fulfill({
            status: 404,
            contentType: "text/plain",
            headers: { "cache-control": "no-store" },
            body: "Not found",
          });
        } else {
          await route.continue();
        }
      });

      await page.goto(site.origin);
      await expect(
        page.locator(`[data-media-post="${VIDEO_ID}"]`),
      ).toBeAttached();
      expect(hits).toBe(0);

      await boundary.open(page);
      await expect(
        page.getByRole("heading", { name: boundary.heading }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Close", exact: true }),
      ).toBeVisible();

      await page.waitForTimeout(400);
      expect(hits, `${boundary.name} must not reload-loop`).toBe(1);

      gone = false;
      await page.getByRole("button", { name: "Reload page" }).click();
      await expect(
        page.getByRole("heading", { name: boundary.heading }),
      ).toHaveCount(0);
      await boundary.verify(page);
      expect(errors, `${boundary.name} pageerror`).toEqual([]);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }
});

test("Home uses songPostId without loading viem, falls back for older servers, and preserves focus on lazy Home menus", async ({
  browser,
}) => {
  // New server: songPostId opens the song without loading feed-song/records or config.
  await using currentSite = await startFixture({ signedIn: false });
  for (const screen of ["phone", "desktop"] as const) {
    const context = await browser.newContext({
      viewport:
        screen === "phone"
          ? { width: 390, height: 844 }
          : { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await stubConnection(page, { saveData: true, effectiveType: "4g" });
    try {
      await page.goto(currentSite.origin);
      await expect(
        page.locator(`[data-media-post="${VIDEO_ID}"]`),
      ).toBeAttached();

      // Open lazy More menu, verify Mute row, press Escape and confirm focus returns.
      const more = page
        .locator(`[data-media-post="${VIDEO_ID}"]`)
        .getByRole("button", { name: "More options", exact: true })
        .filter({ visible: true });
      await more.click();
      await expect(
        page.locator('[data-media-more-row="mute"]').filter({ visible: true }),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();

      if (screen === "phone") {
        const nav = page.getByRole("button", {
          name: "Open navigation",
          exact: true,
        });
        await nav.click();
        await expect(
          page.getByRole("navigation", {
            name: "Community navigation",
            exact: true,
          }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(nav).toBeFocused();
      }

      // Open the song directly via songPostId without loading viem.
      await page
        .locator(`[data-media-post="${VIDEO_ID}"] [data-feed-song]`)
        .click();
      await expect(page).toHaveURL(`${currentSite.origin}/#song-${POST_ID}`);
      await expect(
        page.locator('[data-public-post-state="content"]'),
      ).toBeVisible();
      expect(
        currentSite.requests.filter(
          (path) =>
            path.includes("records-") ||
            path.includes("feed-song-") ||
            path === "/.well-known/pirate-community.json",
        ),
      ).toEqual([]);
      expect(errors, `${screen} pageerror`).toEqual([]);
    } finally {
      await context.close();
    }
  }

  // Older server without songPostId: falls back cleanly to feed-song + records.
  await using legacySite = await startFixture({
    signedIn: false,
    omitSongPostId: true,
  });
  const legacyContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const legacyPage = await legacyContext.newPage();
  const legacyErrors: string[] = [];
  legacyPage.on("pageerror", (error) => legacyErrors.push(error.message));
  await stubConnection(legacyPage, { saveData: true, effectiveType: "4g" });
  try {
    await legacyPage.goto(legacySite.origin);
    await expect(
      legacyPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    await legacyPage
      .locator(`[data-media-post="${VIDEO_ID}"] [data-feed-song]`)
      .click();
    await expect(legacyPage).toHaveURL(`${legacySite.origin}/#song-${POST_ID}`);
    await expect(
      legacyPage.locator('[data-public-post-state="content"]'),
    ).toBeVisible();
    expect(
      legacySite.requests.some((path) => path.includes("feed-song-")),
    ).toBe(true);
    expect(legacyErrors).toEqual([]);
  } finally {
    await legacyContext.close();
  }
});

test("direct opening of every lazy page fetches its chunk alongside entry before index.js finishes", async ({
  browser,
}) => {
  await using site = await startFixture({ signedIn: true });

  const directRoutes = [
    {
      name: "community",
      path: "/#/community",
      chunk: /\/community-feed-page-[\w-]{8}\.js$/,
      usable: (page: Page) => page.locator("[data-community-post]").first(),
    },
    {
      name: "songs",
      path: "/#/songs",
      chunk: /\/songs-page-[\w-]{8}\.js$/,
      usable: (page: Page) => page.getByRole("heading", { name: "Your songs" }),
    },
    {
      name: "song",
      path: `/#song-${POST_ID}`,
      chunk: /\/song-page-[\w-]{8}\.js$/,
      usable: (page: Page) =>
        page.locator('[data-public-post-state="content"]'),
    },
    {
      name: "notifications",
      path: "/#/notifications",
      chunk: /\/live-notifications-page-[\w-]{8}\.js$/,
      usable: (page: Page) =>
        page.getByRole("heading", { name: "Notifications" }),
    },
    {
      name: "account",
      path: "/#/account",
      chunk: /\/profile-pages-[\w-]{8}\.js$/,
      usable: (page: Page) =>
        page.locator('[data-persona-profile-state="success"]'),
    },
    {
      name: "settings",
      path: "/#/settings",
      chunk: /\/profile-pages-[\w-]{8}\.js$/,
      usable: (page: Page) => page.getByRole("heading", { name: "Settings" }),
    },
    {
      name: "public profile",
      path: `/#profile-${AUTHOR_ID}`,
      chunk: /\/profile-pages-[\w-]{8}\.js$/,
      usable: (page: Page) =>
        page.locator('[data-persona-profile-state="success"]'),
    },
  ] as const;

  for (const route of directRoutes) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    try {
      const asked = page.waitForRequest((req) =>
        route.chunk.test(new URL(req.url()).pathname),
      );
      await page.route(/\/app\/assets\/index-[^/]*\.js$/, async (intercept) => {
        await asked;
        await intercept.continue();
      });

      await page.goto(site.origin + route.path, { waitUntil: "commit" });
      await expect(route.usable(page), route.name).toBeVisible();
      expect(errors, `${route.name} pageerror`).toEqual([]);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }
});

async function routeAutoMoss(page: Page) {
  const penpalSrc = await readFile(PENPAL_PATH, "utf8");
  const html = `<!doctype html><html><body><script type="module">
    import { connect, WindowMessenger } from '/penpal.mjs';
    const origin = document.referrer ? new URL(document.referrer).origin : '*';
    let connected = false;
    const connection = connect({
      messenger: new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: [origin] }),
      methods: {
        status: () => connected
          ? { status: 'connected', address: '${WALLET}', network: 'testnet' }
          : { status: 'disconnected', network: 'testnet' },
        connect: async () => {
          connected = true;
          return { status: 'connected', address: '${WALLET}', network: 'testnet' };
        },
        signMessage: async () => ({ status: 'success', signature: '0x' + 'a'.repeat(130) }),
        disconnect: async () => {
          connected = false;
          return { status: 'disconnected', network: 'testnet' };
        },
      },
    });
    const app = await connection.promise;
    await app.ready();
  </script></body></html>`;
  await page.route("https://account.megaeth.com/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/penpal.mjs") {
      return route.fulfill({ contentType: "application/javascript", body: penpalSrc });
    }
    return route.fulfill({ contentType: "text/html", body: html });
  });
}

test("failed prefetch never spoils a later tap, and explicit tap errors always offer Close beside Reload page", async ({
  browser,
}) => {
  await using site = await startFixture({
    signedIn: false,
    verifyFails: () => true,
  });

  // 1. Background prefetch failure (plain fetch) never poisons a later user tap on Community or Sign in.
  const prefetchContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const page = await prefetchContext.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await stubConnection(page, { saveData: false, effectiveType: "4g" });
  await routeAutoMoss(page);
  let failSignIn = true;
  let signInHits = 0;
  let failCommunity = true;
  let communityHits = 0;
  try {
    await page.route("**/sign-in-sheet-*.js", async (route) => {
      signInHits++;
      if (failSignIn) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });
    await page.route("**/community-feed-page-*.js", async (route) => {
      communityHits++;
      if (failCommunity) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });

    await page.goto(site.origin);
    await videoMoving(page).toBe(true);
    // Background prefetch starts with Sign in, fails once, and stops cleanly.
    await expect.poll(() => signInHits).toBe(1);
    await page.waitForTimeout(200);
    expect(communityHits).toBe(0);

    // Network recovers: clicking Sign in opens SignInSheet cleanly without reloading!
    failSignIn = false;
    const signInBtn = page
      .getByRole("button", { name: "Sign in", exact: true })
      .filter({ visible: true })
      .first();
    await signInBtn.click();
    await expect(
      page.getByRole("heading", { name: "Couldn’t sign in" }),
    ).toBeVisible();
    // 1 failed background prefetch + 1 deduplicated hover/focus prefetch + 1 import()
    // (Playwright page.route disables Chromium's HTTP cache across the page).
    expect(signInHits).toBeGreaterThanOrEqual(2);
    expect(signInHits).toBeLessThanOrEqual(3);
    await page.keyboard.press("Escape");
    expect(pageErrors).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await prefetchContext.close();
  }

  // Background prefetch failure on Community (after Sign in succeeds) never spoils tapping Community.
  const commContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const commPage = await commContext.newPage();
  const commErrors: string[] = [];
  commPage.on("pageerror", (error) => commErrors.push(error.message));
  await stubConnection(commPage, { saveData: false, effectiveType: "4g" });
  let failCommOnce = true;
  let commHits = 0;
  try {
    await commPage.route("**/community-feed-page-*.js", async (route) => {
      commHits++;
      if (failCommOnce) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });
    await commPage.goto(site.origin);
    await videoMoving(commPage).toBe(true);
    await expect.poll(() => commHits).toBe(1);

    failCommOnce = false;
    await commPage.evaluate(() => {
      location.hash = "#/community";
    });
    await expect(
      commPage.locator(`[data-community-post="${POST_ID}"]`),
    ).toBeVisible();
    expect(commHits).toBe(2);
    expect(commErrors).toEqual([]);
  } finally {
    await commPage.unrouteAll({ behavior: "ignoreErrors" });
    await commContext.close();
  }

  // 2. Menus (Video options + Navigation): explicit tap 404 -> Close restores focus,
  //    second tap still shows Reload page beside Close, and Reload page recovers cleanly.
  const menuContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const menuPage = await menuContext.newPage();
  const menuErrors: string[] = [];
  menuPage.on("pageerror", (error) => menuErrors.push(error.message));
  await stubConnection(menuPage, { saveData: true, effectiveType: "4g" });

  let failMore = true;
  let failNav = true;
  try {
    await menuPage.route("**/media-more-menu-*.js", async (route) => {
      if (failMore) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });
    await menuPage.route("**/mobile-nav-drawer-*.js", async (route) => {
      if (failNav) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });

    await menuPage.goto(site.origin);
    await expect(
      menuPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();

    const moreBtn = menuPage
      .locator(`[data-media-post="${VIDEO_ID}"]`)
      .getByRole("button", { name: "More options", exact: true })
      .filter({ visible: true });
    await moreBtn.click();
    await expect(
      menuPage.getByRole("heading", { name: "Video options could not be loaded" }),
    ).toBeVisible();
    await expect(
      menuPage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await menuPage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(
      menuPage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);
    await expect(moreBtn).toBeFocused();

    // Even on a second failure (where the browser module map remembers the 404),
    // both Reload page and Close remain available and Reload page recovers cleanly.
    await moreBtn.click();
    await expect(
      menuPage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await expect(
      menuPage.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();
    failMore = false;
    await menuPage.getByRole("button", { name: "Reload page", exact: true }).click();
    await expect(
      menuPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    await menuPage
      .locator(`[data-media-post="${VIDEO_ID}"]`)
      .getByRole("button", { name: "More options", exact: true })
      .filter({ visible: true })
      .click();
    await expect(
      menuPage.locator('[data-media-more-row="mute"]').filter({ visible: true }),
    ).toBeVisible();
    await menuPage.keyboard.press("Escape");

    // Navigation drawer 404 -> Close restores focus -> second tap shows Reload + Close -> Reload recovers.
    const navBtn = menuPage.getByRole("button", {
      name: "Open navigation",
      exact: true,
    });
    await navBtn.click();
    await expect(
      menuPage.getByRole("heading", { name: "Navigation could not be loaded" }),
    ).toBeVisible();
    await menuPage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(
      menuPage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);
    await expect(navBtn).toBeFocused();

    await navBtn.click();
    await expect(
      menuPage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await expect(
      menuPage.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();
    failNav = false;
    await menuPage.getByRole("button", { name: "Reload page", exact: true }).click();
    await expect(
      menuPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    await menuPage
      .getByRole("button", { name: "Open navigation", exact: true })
      .click();
    await expect(
      menuPage.getByRole("navigation", {
        name: "Community navigation",
        exact: true,
      }),
    ).toBeVisible();
    expect(menuErrors).toEqual([]);
  } finally {
    await menuPage.unrouteAll({ behavior: "ignoreErrors" });
    await menuContext.close();
  }
});

test("stale-tab 404 never covers a running or finished sign-in and recovers cleanly on Remove video", async ({
  browser,
}) => {
  // Part A: stale-tab 404 on sign-in-sheet during a successful sign-in ("working" -> signed in).
  let releaseVerify!: () => void;
  const verifyGate = new Promise<void>((resolve) => {
    releaseVerify = resolve;
  });
  await using okSignInSite = await startFixture({
    signedIn: false,
    hold: { path: "/api/auth/verify", until: verifyGate },
  });
  const okContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const okPage = await okContext.newPage();
  const okErrors: string[] = [];
  okPage.on("pageerror", (error) => okErrors.push(error.message));
  await stubConnection(okPage, { saveData: true, effectiveType: "4g" });
  await routeAutoMoss(okPage);
  let workingSheetHits = 0;
  try {
    await okPage.route("**/sign-in-sheet-*.js", async (route) => {
      workingSheetHits++;
      await route.fulfill({
        status: 404,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Not found",
      });
    });
    await okPage.goto(okSignInSite.origin);
    await expect(
      okPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    const signInBtn = okPage
      .getByRole("button", { name: "Sign in", exact: true })
      .filter({ visible: true })
      .first();
    await signInBtn.click();

    // Wait until sign-in-sheet 404 has actually occurred while verify is in-flight ("working").
    await expect.poll(() => workingSheetHits).toBeGreaterThanOrEqual(1);
    await okPage.waitForTimeout(150);
    await expect(
      okPage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);

    // Finish /api/auth/verify: visitor signs in cleanly with zero stuck error wall.
    releaseVerify();
    await expect(
      okPage.locator('[data-shell-auth="authenticated"]'),
    ).toBeVisible();
    await expect(okPage.getByText("Signed in")).toBeVisible();
    await expect(
      okPage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);
    expect(okErrors).toEqual([]);
  } finally {
    releaseVerify();
    await okPage.unrouteAll({ behavior: "ignoreErrors" });
    await okContext.close();
  }

  // Part B: stale-tab 404 on sign-in-sheet when verify fails -> error wall has Close and restores focus.
  await using failSignInSite = await startFixture({
    signedIn: false,
    verifyFails: () => true,
  });
  const failContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const failPage = await failContext.newPage();
  const failErrors: string[] = [];
  failPage.on("pageerror", (error) => failErrors.push(error.message));
  await stubConnection(failPage, { saveData: true, effectiveType: "4g" });
  await routeAutoMoss(failPage);
  try {
    await failPage.route("**/sign-in-sheet-*.js", async (route) => {
      await route.fulfill({
        status: 404,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Not found",
      });
    });
    await failPage.goto(failSignInSite.origin);
    await expect(
      failPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    const signInBtn = failPage
      .getByRole("button", { name: "Sign in", exact: true })
      .filter({ visible: true })
      .first();
    await signInBtn.click();

    await expect(
      failPage.getByRole("heading", { name: "Sign in could not be loaded" }),
    ).toBeVisible();
    await expect(
      failPage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await failPage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(
      failPage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);
    await expect(signInBtn).toBeFocused();
    expect(failErrors).toEqual([]);
  } finally {
    await failPage.unrouteAll({ behavior: "ignoreErrors" });
    await failContext.close();
  }

  // Part C: stale-tab 404 during Remove video -> Close restores focus, retry opens dialog when back.
  await using revokeSite = await startFixture({
    signedIn: true,
    operator: true,
    videoAuthorId: OTHER_AUTHOR_ID,
  });
  const revokeContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const revokePage = await revokeContext.newPage();
  const revokeErrors: string[] = [];
  revokePage.on("pageerror", (error) => revokeErrors.push(error.message));
  await stubConnection(revokePage, { saveData: true, effectiveType: "4g" });
  let revokeGone = true;
  let revokeHits = 0;
  try {
    await revokePage.route("**/video-revoke-dialog-*.js", async (route) => {
      revokeHits++;
      if (revokeGone) {
        await route.fulfill({
          status: 404,
          contentType: "text/plain",
          headers: { "cache-control": "no-store" },
          body: "Not found",
        });
      } else {
        await route.continue();
      }
    });

    await revokePage.goto(revokeSite.origin);
    await expect(
      revokePage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();

    const moreBtn = revokePage
      .locator(`[data-media-post="${VIDEO_ID}"]`)
      .getByRole("button", { name: "More options", exact: true })
      .filter({ visible: true });
    await moreBtn.click();
    await revokePage
      .locator('[data-media-more-row="revoke"]')
      .filter({ visible: true })
      .click();

    await expect(
      revokePage.getByRole("heading", {
        name: "Remove video could not be loaded",
      }),
    ).toBeVisible();
    await expect(
      revokePage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await revokePage.waitForTimeout(300);
    expect(revokeHits).toBe(1);

    await revokePage.getByRole("button", { name: "Close", exact: true }).click();
    await expect(
      revokePage.locator("[data-deferred-feature-error]"),
    ).toHaveCount(0);
    await expect(moreBtn).toBeFocused();

    // Second tap still offers Reload page beside Close, and Reload page recovers cleanly
    // and shows the clip's author/timestamp in the Remove video confirmation dialog.
    await moreBtn.click();
    await revokePage
      .locator('[data-media-more-row="revoke"]')
      .filter({ visible: true })
      .click();
    await expect(
      revokePage.getByRole("button", { name: "Reload page", exact: true }),
    ).toBeVisible();
    await expect(
      revokePage.getByRole("button", { name: "Close", exact: true }),
    ).toBeVisible();

    revokeGone = false;
    await revokePage
      .getByRole("button", { name: "Reload page", exact: true })
      .click();
    await expect(
      revokePage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    await revokePage
      .locator(`[data-media-post="${VIDEO_ID}"]`)
      .getByRole("button", { name: "More options", exact: true })
      .filter({ visible: true })
      .click();
    await revokePage
      .locator('[data-media-more-row="revoke"]')
      .filter({ visible: true })
      .click();
    await expect(
      revokePage.getByRole("heading", { name: "Remove video", exact: true }),
    ).toBeVisible();
    await expect(
      revokePage.locator("[data-video-revoke-clip]"),
    ).toContainText("Dockside Take");
    expect(revokeHits).toBe(2);
    expect(revokeErrors).toEqual([]);
  } finally {
    await revokePage.unrouteAll({ behavior: "ignoreErrors" });
    await revokeContext.close();
  }
});

test("slow video options and navigation drawer show delayed loading and never open on a different video or page", async ({
  browser,
}) => {
  await using site = await startFixture({
    signedIn: true,
    publisher: true,
    reportUrl: "https://reports.example/flag",
    extraVideos: [
      {
        id: VIDEO_ID_2,
        title: SONG_TITLE,
        authorId: OTHER_AUTHOR_ID,
      },
    ],
  });

  // 1. Phone and desktop: Video 1 More tapped while chunk is slow -> 300ms spinner ->
  //    move to Video 2 before arrival -> nothing opens over Video 2; Video 2 opens its own menu.
  for (const screen of ["phone", "desktop"] as const) {
    const context = await browser.newContext({
      viewport:
        screen === "phone"
          ? { width: 390, height: 844 }
          : { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await stubConnection(page, { saveData: true, effectiveType: "4g" });

    let releaseMore!: () => void;
    const moreGate = new Promise<void>((resolve) => {
      releaseMore = resolve;
    });
    let moreRequested = false;
    try {
      await page.route("**/media-more-menu-*.js", async (route) => {
        moreRequested = true;
        await moreGate;
        await route.continue();
      });

      await page.goto(site.origin);
      await expect(
        page.locator(`[data-media-post="${VIDEO_ID}"]`),
      ).toBeInViewport({ ratio: 0.99 });

      const more1 = page
        .locator(`[data-media-post="${VIDEO_ID}"]`)
        .getByRole("button", { name: "More options", exact: true })
        .filter({ visible: true });
      await more1.click();
      await expect.poll(() => moreRequested).toBe(true);
      // After 300 ms, the button shows a loading sign; on desktop it keeps focus.
      await expect(more1).toHaveAttribute("aria-busy", "true", {
        timeout: 2_000,
      });
      if (screen === "desktop") {
        await expect(more1).toBeFocused();
      }

      // Move to Video 2 before the chunk arrives.
      await page.getByRole("region", { name: "Videos" }).press("ArrowDown");
      await expect(
        page.locator(`[data-media-post="${VIDEO_ID_2}"]`),
      ).toBeInViewport({ ratio: 0.99 });

      // Now let the chunk arrive: Video 1's menu/sheet must NOT open over Video 2.
      releaseMore();
      await page.waitForTimeout(350);
      await expect(
        page.locator('[data-media-more-row="mute"]').filter({ visible: true }),
      ).toHaveCount(0);

      // Tapping More on Video 2 opens Video 2's own menu (not Video 1's).
      const more2 = page
        .locator(`[data-media-post="${VIDEO_ID_2}"]`)
        .getByRole("button", { name: "More options", exact: true })
        .filter({ visible: true });
      await more2.click();
      await expect(
        page
          .locator(`[data-media-more-row="report-${VIDEO_ID_2}"]`)
          .filter({ visible: true }),
      ).toBeVisible();
      await expect(
        page
          .locator(`[data-media-more-row="report-${VIDEO_ID}"]`)
          .filter({ visible: true }),
      ).toHaveCount(0);
      expect(errors, `${screen} pageerror`).toEqual([]);
    } finally {
      releaseMore();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  }

  // 2. Phone navigation drawer: slow chunk -> 300ms spinner -> route change #/ -> #/publish
  //    (where active tab stays "home") before arrival -> drawer must not open over Publish.
  const navContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  const navPage = await navContext.newPage();
  const navErrors: string[] = [];
  navPage.on("pageerror", (error) => navErrors.push(error.message));
  await stubConnection(navPage, { saveData: true, effectiveType: "4g" });

  let releaseNav!: () => void;
  const navGate = new Promise<void>((resolve) => {
    releaseNav = resolve;
  });
  let navRequested = false;
  try {
    await navPage.route("**/mobile-nav-drawer-*.js", async (route) => {
      navRequested = true;
      await navGate;
      await route.continue();
    });

    await navPage.goto(site.origin);
    await expect(
      navPage.locator(`[data-media-post="${VIDEO_ID}"]`),
    ).toBeAttached();
    const navBtn = navPage.getByRole("button", {
      name: "Open navigation",
      exact: true,
    });
    await navBtn.click();
    await expect.poll(() => navRequested).toBe(true);
    await expect(navBtn).toHaveAttribute("aria-busy", "true", {
      timeout: 2_000,
    });

    await navPage.evaluate(() => {
      location.hash = "#/publish";
    });
    await expect(navPage).toHaveURL(`${site.origin}/#/publish`);

    releaseNav();
    await navPage.waitForTimeout(350);
    await expect(
      navPage.getByRole("navigation", {
        name: "Community navigation",
        exact: true,
      }),
    ).toHaveCount(0);
    expect(navErrors).toEqual([]);
  } finally {
    releaseNav();
    await navPage.unrouteAll({ behavior: "ignoreErrors" });
    await navContext.close();
  }
});
