import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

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
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "a".repeat(64);
const POST_ID = "0x" + "b".repeat(64);
const AUTHOR_ID = "0x" + "c".repeat(64);
const ACCOUNT_ID = "33333333-3333-4333-8333-333333333333";
const MOSS_ADDRESS = "0x" + "d".repeat(40);
const LONG_TITLE =
  "Down Home Blues - 1921 Black Swan Complete Acoustic Cover Recording";

function makeWav(seconds = 2) {
  const rate = 16000;
  const samples = rate * seconds;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    bytes.writeInt16LE(
      Math.round(Math.sin((i * 440 * Math.PI * 2) / rate) * 1200),
      44 + i * 2,
    );
  }
  return bytes;
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startFirstListenServer(options: {
  signedIn?: boolean;
  capabilitiesGate?: Promise<void>;
  failCapabilities?: boolean;
  communityIdOverride?: string;
  fixtureBootstrap?: boolean;
  publishedAt?: number;
} = {}) {
  let origin = "";
  const audioBytes = makeWav(3);
  const requests: string[] = [];
  let audioRequests = 0;

  const song = {
    manifest: {
      schema: "pirate.community-post/4",
      postId: POST_ID,
      authorId: AUTHOR_ID,
      title: LONG_TITLE,
      language: "en",
      rating: "general",
      declarationSource: "operator_declared",
      automatedContent: "deferred",
      ...(options.publishedAt ? { publishedAt: options.publishedAt } : {}),
    },
    audioUrl: `/api/public/posts/${POST_ID}/audio`,
    postUrl: `/#song-${POST_ID}`,
    transactionHash: "0x" + "e".repeat(64),
    lyricsText:
      "[Verse]\nWoke up this morning with the harbor bells ringing\nCarried the tune all the way down the pier.",
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    requests.push(p);

    if (p === "/.well-known/pirate-client.json") {
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        canonicalOrigin: origin,
        ...(options.fixtureBootstrap ? { fixture: true } : {}),
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
    }
    if (p === "/api/public/community") {
      return json(res, 200, {
        communityId: options.communityIdOverride ?? COMMUNITY_ID,
        name: "Harbor Sound",
        description: "Songs released by this community.",
        lang: "en",
        dir: "ltr",
        revision: 1,
        posts: [song],
      });
    }
    if (p === "/api/feed") {
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: [song],
      });
    }
    if (p === "/api/session") {
      if (!options.signedIn) return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: MOSS_ADDRESS,
        csrf: "fixture-csrf-1",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: "unavailable",
      });
    }
    if (p === "/api/capabilities") {
      if (options.capabilitiesGate) await options.capabilitiesGate;
      if (options.failCapabilities) {
        return json(res, 503, { error: "peer_unavailable" });
      }
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        membership: false,
        study: false,
        signIn: true,
        creatorConnection: false,
        upload: true,
        publication: true,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (p === "/api/profile/owner") {
      if (!options.signedIn) return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: ACCOUNT_ID,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: "Community Host",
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
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_ID,
            authorId: AUTHOR_ID,
            revision: 1,
            displayName: "Community Host",
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
    }
    if (p === `/api/public/posts/${POST_ID}/audio`) {
      audioRequests++;
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(range);
        const start = match ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), audioBytes.length - 1) : audioBytes.length - 1;
        const chunk = audioBytes.subarray(start, end + 1);
        res.writeHead(206, {
          "content-type": "audio/wav",
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${audioBytes.length}`,
          "content-length": String(chunk.length),
          "cache-control": "no-store",
        });
        res.end(chunk);
        return;
      }
      res.writeHead(200, {
        "content-type": "audio/wav",
        "accept-ranges": "bytes",
        "content-length": String(audioBytes.length),
        "cache-control": "no-store",
      });
      res.end(audioBytes);
      return;
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });

    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
      });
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
      if (addr && typeof addr === "object")
        origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });

  return {
    origin,
    requests,
    audioRequests: () => audioRequests,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}

test("390px first-listen journey: decoupled boot, single player across Home -> Detail -> Back, full title, capability gating, and cold/warm loads", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  let releaseCaps!: () => void;
  const capabilitiesGate = new Promise<void>((resolvePromise) => {
    releaseCaps = resolvePromise;
  });

  const srv = await startFirstListenServer({
    signedIn: false,
    capabilitiesGate,
  });

  try {
    // Cold load: Home feed must render BEFORE /api/capabilities resolves!
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: "Harbor Sound", level: 1 }),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    // No redundant /api/feed call and no anonymous /api/profile/owner 401
    expect(srv.requests.filter((p) => p === "/api/feed")).toHaveLength(0);
    expect(srv.requests.filter((p) => p === "/api/profile/owner")).toHaveLength(
      0,
    );

    // No root Back arrow on single-community Home; For You tab active in footer; About tab shown
    await expect(
      page.getByRole("button", { name: "Go back", exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .getByRole("navigation", { name: "Primary navigation" })
        .getByRole("button", { name: "For You", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await expect(
      page.getByRole("button", { name: "About", exact: true }),
    ).toBeVisible();

    // Release capabilities now
    releaseCaps();

    // Play the song on Home
    await page
      .getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })
      .click();
    const homeAudio = page.getByLabel(`Audio for ${LONG_TITLE}`, {
      exact: true,
    });
    await expect
      .poll(() =>
        homeAudio.evaluate((el: HTMLAudioElement) =>
          !el.paused && el.currentTime > 0 ? el.currentTime : 0,
        ),
      )
      .toBeGreaterThan(0);

    const timeBeforeDetail = await homeAudio.evaluate(
      (el: HTMLAudioElement) => el.currentTime,
    );
    const audioCountBeforeDetail = srv.audioRequests();

    // Open Song Detail by clicking the song card title
    await page
      .locator("[data-community-post]")
      .getByRole("link", { name: LONG_TITLE, exact: true })
      .click();
    const detail = page.locator("[data-public-post-state=content]");
    await expect(detail).toBeVisible();

    // Full unwrapped title is visible as h1 (not sr-only, not truncated)
    const detailHeading = detail.getByRole("heading", {
      name: LONG_TITLE,
      level: 1,
    });
    await expect(detailHeading).toBeVisible();
    const overflow = await detailHeading.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
    }));
    expect(overflow.pageOverflow).toBe(false);
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

    // Unavailable Study/Karaoke/Dance buttons must NOT appear on song-only Web2
    await expect(
      page.getByRole("navigation", { name: "Song activities" }),
    ).toHaveCount(0);

    // Compact song row shows the in-card scrubber while playing and never shows lyrics or "Unknown author"
    await expect(
      detail.getByText("Unknown author", { exact: true }),
    ).toHaveCount(0);
    await expect(
      detail
        .locator("[data-song-player]")
        .getByRole("slider", { name: `Track position for ${LONG_TITLE}` }),
    ).toBeVisible();

    // Same audio element keeps playing seamlessly with zero extra HTTP fetches
    const detailAudio = detail.getByLabel(`Audio for ${LONG_TITLE}`, {
      exact: true,
    });
    const detailPlayback = await detailAudio.evaluate(
      (el: HTMLAudioElement) => ({
        paused: el.paused,
        currentTime: el.currentTime,
      }),
    );
    expect(detailPlayback.paused).toBe(false);
    expect(detailPlayback.currentTime).toBeGreaterThanOrEqual(
      timeBeforeDetail - 0.05,
    );
    expect(srv.audioRequests()).toBe(audioCountBeforeDetail);

    // Click Back on Detail -> returns to Home while STILL playing!
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    const afterBackAudio = page.getByLabel(`Audio for ${LONG_TITLE}`, {
      exact: true,
    });
    const afterBackState = await afterBackAudio.evaluate(
      (el: HTMLAudioElement) => ({
        paused: el.paused,
        currentTime: el.currentTime,
      }),
    );
    expect(afterBackState.paused).toBe(false);
    expect(afterBackState.currentTime).toBeGreaterThanOrEqual(
      detailPlayback.currentTime - 0.05,
    );
    expect(srv.audioRequests()).toBe(audioCountBeforeDetail);

    // Keyboard activation of song link opens detail cleanly
    const songLink = page
      .locator("[data-community-post]")
      .getByRole("link", { name: LONG_TITLE, exact: true });
    await songLink.focus();
    await expect(songLink).toBeFocused();
    await songLink.press("Enter");
    await expect(detail).toBeVisible();

    // Warm reload in same browser: audio resets (no autoplay) and renders cleanly
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(detail).toBeVisible();
    const reloadedAudio = detail.getByLabel(`Audio for ${LONG_TITLE}`, {
      exact: true,
    });
    expect(
      await reloadedAudio.evaluate((el: HTMLAudioElement) => ({
        paused: el.paused,
        time: el.currentTime,
        src: el.currentSrc,
      })),
    ).toEqual({ paused: true, time: 0, src: "" });
    await expect(
      detail
        .locator("[data-song-player]")
        .getByRole("slider", { name: `Track position for ${LONG_TITLE}` }),
    ).toHaveCount(0);

    // Back from deep-linked/reloaded detail returns safely in-app to Home
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    expect(new URL(page.url()).origin).toBe(srv.origin);

    // Author link inside the card still routes to the author profile instead of the stretched card link
    await page
      .locator("[data-community-post]")
      .getByRole("link", { name: "Community Host", exact: true })
      .click();
    await expect.poll(() => new URL(page.url()).hash).toBe(`#profile-${AUTHOR_ID}`);

    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("delayed signed-in boot never spins Post; capabilities outage keeps public play working while protected publish route fails closed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let releaseCaps!: () => void;
  const capabilitiesGate = new Promise<void>((resolvePromise) => {
    releaseCaps = resolvePromise;
  });

  const srv = await startFirstListenServer({
    signedIn: true,
    capabilitiesGate,
  });

  try {
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    // While /api/capabilities is still pending, Post must NOT spin with "Opening…"
    await expect(page.getByText("Opening…", { exact: true })).toHaveCount(0);
    await expect(page.locator("[data-community-post-slot]")).toHaveCount(0);

    // Once /api/capabilities resolves, Post appears enabled and ready (not spinning)
    releaseCaps();
    const postButton = page.locator("[data-community-post-slot]");
    await expect(postButton).toBeVisible();
    await expect(postButton).toBeEnabled();
    await expect(postButton).toHaveText("Post");
  } finally {
    await srv.close();
  }

  // Separate server where /api/capabilities fails with 503 (peer outage)
  const outage = await startFirstListenServer({
    signedIn: true,
    failCapabilities: true,
  });
  try {
    await page.goto(outage.origin, { waitUntil: "domcontentloaded" });
    // Public feed & playback still work during peer outage
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page
      .getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })
      .click();
    const audio = page.getByLabel(`Audio for ${LONG_TITLE}`, { exact: true });
    await expect
      .poll(() =>
        audio.evaluate((el: HTMLAudioElement) =>
          !el.paused && el.currentTime > 0 ? el.currentTime : 0,
        ),
      )
      .toBeGreaterThan(0);

    // Protected publish route fails closed (no upload inputs mounted)
    await page.goto(`${outage.origin}/#/publish`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );
    await expect(page.locator("[data-community-post-slot]")).toHaveCount(0);
  } finally {
    await outage.close();
  }
});

test("mismatched communityId or fixture bootstrap fails closed without rendering feed", async ({
  page,
}) => {
  const srv = await startFirstListenServer({
    communityIdOverride: "0x" + "f".repeat(64),
  });
  try {
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
    await expect(
      page.getByText(
        "This is not the live community. Open its canonical address.",
      ),
    ).toBeVisible();
  } finally {
    await srv.close();
  }

  const fixtureSrv = await startFirstListenServer({
    fixtureBootstrap: true,
  });
  try {
    await page.goto(fixtureSrv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
    await expect(
      page.getByText(
        "This is not the live community. Open its canonical address.",
      ),
    ).toBeVisible();
  } finally {
    await fixtureSrv.close();
  }
});

test("real 200 capabilities with upload=false and publication=false hides Post on Home and blocks direct /#/publish", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: true });
  try {
    await page.route("**/api/capabilities", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.upload = false;
      body.publication = false;
      await route.fulfill({ response, json: body });
    });

    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect(page.locator("[data-community-post-slot]")).toHaveCount(0);

    // Direct /#/publish under the same 200 response must not mount upload controls
    await page.goto(`${srv.origin}/#/publish`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );
    await expect(
      page.getByText("Not available here", { exact: true }),
    ).toBeVisible();
    await expect(page.locator("[data-community-post-slot]")).toHaveCount(0);

    expect(srv.requests.filter(path => /\/(?:output|community-host)-.*\.js$/.test(path))).toEqual([]);

    // Partial permissions (upload=true/publication=false and upload=false/publication=true) also fail closed
    for (const [upload, publication] of [
      [true, false],
      [false, true],
    ] as const) {
      await page.unroute("**/api/capabilities");
      await page.route("**/api/capabilities", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        body.upload = upload;
        body.publication = publication;
        await route.fulfill({ response, json: body });
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(
        page.getByText("Not available here", { exact: true }),
      ).toBeVisible();
      await expect(page.locator('input[type="file"]')).toHaveCount(0);
    }
  } finally {
    await srv.close();
  }
});

test("fallback /api/feed closes on mismatched /api/public/community identity, unbound feed, or malformed feed", async ({
  page,
}) => {
  // 1. Mismatched communityId on /api/public/community + unbound /api/feed
  const srvA = await startFirstListenServer();
  try {
    await page.route("**/api/public/community", (route) =>
      route.fulfill({
        json: { communityId: "0x" + "4".repeat(64), name: "Wrong community" },
      }),
    );
    await page.route("**/api/feed", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      delete data.communityId;
      delete data.schema;
      await route.fulfill({ response, json: data });
    });
    await page.goto(srvA.origin, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText(
        "This is not the live community. Open its canonical address.",
      ),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
  } finally {
    await page.unrouteAll();
    await srvA.close();
  }

  // 2. Mismatched communityId on /api/public/community even with a correctly bound /api/feed
  const srvB = await startFirstListenServer();
  try {
    await page.route("**/api/public/community", (route) =>
      route.fulfill({
        json: { communityId: "0x" + "4".repeat(64), name: "Wrong community" },
      }),
    );
    await page.goto(srvB.origin, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText(
        "This is not the live community. Open its canonical address.",
      ),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
  } finally {
    await page.unrouteAll();
    await srvB.close();
  }

  // 3. Valid /api/public/community without posts + invalid fallback /api/feed schema/posts
  const srvC = await startFirstListenServer();
  try {
    await page.route("**/api/public/community", (route) =>
      route.fulfill({
        json: { communityId: COMMUNITY_ID, name: "Harbor Sound" },
      }),
    );
    await page.route("**/api/feed", (route) =>
      route.fulfill({
        json: {
          schema: "pirate.community-feed/999",
          communityId: COMMUNITY_ID,
          posts: "not-an-array",
        },
      }),
    );
    await page.goto(srvC.origin, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByText("The published feed does not match this community."),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
  } finally {
    await page.unrouteAll();
    await srvC.close();
  }
});

test("song detail Back after external direct entry, in-app traversal, and browser Back never exits origin", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer();
  try {
    await page.route("https://outside.invalid/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<h1>Previous site</h1>" }),
    );
    await page.goto("https://outside.invalid/");
    await page.goto(`${srv.origin}/#song-${POST_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("heading", { name: LONG_TITLE, exact: true }),
    ).toBeVisible();

    // Traverse in-app then use browser Back to return to the direct-entry song
    await page.evaluate(() => {
      location.hash = "#/songs";
    });
    await expect(
      page.getByRole("heading", { name: "Your songs", exact: true }),
    ).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: LONG_TITLE, exact: true }),
    ).toBeVisible();

    // Pressing the song Back button must fall back to Home on the same origin
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    expect(new URL(page.url()).origin).toBe(srv.origin);

    // Repeat with an intermediate FULL RELOAD on #/songs before browser Back to the direct song
    const reloadCtx = await page.context().browser()!.newContext({
      viewport: { width: 390, height: 844 },
    });
    const reloadPage = await reloadCtx.newPage();
    try {
      await reloadPage.route("https://outside.invalid/", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<h1>Previous site</h1>",
        }),
      );
      await reloadPage.goto("https://outside.invalid/");
      await reloadPage.goto(`${srv.origin}/#song-${POST_ID}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(
        reloadPage.getByRole("heading", { name: LONG_TITLE, exact: true }),
      ).toBeVisible();
      await reloadPage.evaluate(() => {
        location.hash = "#/songs";
      });
      await expect(
        reloadPage.getByRole("heading", { name: "Your songs", exact: true }),
      ).toBeVisible();
      await reloadPage.reload({ waitUntil: "domcontentloaded" });
      await expect(
        reloadPage.getByRole("heading", { name: "Your songs", exact: true }),
      ).toBeVisible();
      await reloadPage.goBack();
      await expect(
        reloadPage.getByRole("heading", { name: LONG_TITLE, exact: true }),
      ).toBeVisible();
      await reloadPage.getByRole("button", { name: "Back", exact: true }).click();
      await expect.poll(() => new URL(reloadPage.url()).hash).toBe("#/");
      await expect(reloadPage.locator("[data-community-post]")).toHaveCount(1);
      expect(new URL(reloadPage.url()).origin).toBe(srv.origin);
    } finally {
      await reloadCtx.close();
    }
  } finally {
    await srv.close();
  }
});

test("switching tracks A -> B -> A plays A again and playback survives detail without moveBefore", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  const secondId = "0x" + "e".repeat(64);
  try {
    // The page reads its songs from the first, then every second the other.
    await page.route(/\/api\/(?:public\/community|feed)$/, async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      const second = structuredClone(data.posts[0]);
      second.manifest.postId = secondId;
      second.manifest.title = "Second song";
      second.audioUrl = `/api/public/posts/${secondId}/audio`;
      second.postUrl = `/#song-${secondId}`;
      data.posts.push(second);
      await route.fulfill({ response, json: data });
    });
    await page.route(`**/api/public/posts/${secondId}/audio`, (route) =>
      route.fulfill({ body: makeWav(3), contentType: "audio/wav" }),
    );

    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    for (const title of [LONG_TITLE, "Second song", LONG_TITLE]) {
      await page.getByRole("button", { name: `Play ${title}`, exact: true }).click();
      const audio = page.getByLabel(`Audio for ${title}`, { exact: true });
      await expect
        .poll(() =>
          audio.evaluate((el: HTMLAudioElement) => !el.paused && el.currentTime > 0),
        )
        .toBe(true);
    }

    // Without Element.prototype.moveBefore, fallback appendChild still resumes across detail
    const fallbackCtx = await page.context().browser()!.newContext({
      viewport: { width: 390, height: 844 },
    });
    const fallbackPage = await fallbackCtx.newPage();
    try {
      await fallbackPage.addInitScript(() => {
        Object.defineProperty(Element.prototype, "moveBefore", {
          value: undefined,
          configurable: true,
        });
      });
      await fallbackPage.goto(srv.origin, { waitUntil: "domcontentloaded" });
      await fallbackPage
        .getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })
        .click();
      await expect
        .poll(() =>
          fallbackPage
            .getByLabel(`Audio for ${LONG_TITLE}`, { exact: true })
            .evaluate((el: HTMLAudioElement) => el.currentTime),
        )
        .toBeGreaterThan(0);
      await fallbackPage
        .locator("[data-community-post]")
        .getByRole("link", { name: LONG_TITLE, exact: true })
        .click();
      await expect(
        fallbackPage.locator("[data-public-post-state=content]"),
      ).toBeVisible();
      const detailAudio = fallbackPage.getByLabel(`Audio for ${LONG_TITLE}`, {
        exact: true,
      });
      const first = await detailAudio.evaluate(
        (el: HTMLAudioElement) => el.currentTime,
      );
      await expect
        .poll(() =>
          detailAudio.evaluate((el: HTMLAudioElement) => el.currentTime),
        )
        .toBeGreaterThan(first);
    } finally {
      await fallbackCtx.close();
    }
  } finally {
    // A feed refresh can still be awaiting route.fetch() at teardown.
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("an open page reads its songs again only once they are 15 seconds old", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  const reads = () => srv.requests.filter((p) => p === "/api/feed").length;
  try {
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.clock.runFor(10_000);
    expect(reads()).toBe(0);
    await page.clock.runFor(6_000);
    await expect.poll(reads).toBe(1);
  } finally {
    await srv.close();
  }
});

test("a broadcast shows without a song read, and no late answer of either takes back the other", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  const live = {
    schema: "pirate.community-live-post/1",
    postId: "0x" + "7".repeat(64),
    slug: "on-now",
    title: "On now",
    state: "live",
    postUrl: "/posts/on-now/",
    startedAtMs: 1,
    replayUntilMs: 2,
  };
  let on = false;
  let liveReads = 0;
  let liveOpen = 0;
  let mostOpen = 0;
  let songReads = 0;
  let holdLive: Promise<void> | undefined;
  let holdSongs: Promise<void> | undefined;
  try {
    await page.route("**/api/live/posts", async (route) => {
      liveReads++;
      mostOpen = Math.max(mostOpen, ++liveOpen);
      const livePosts = on ? [live] : [];
      await holdLive;
      liveOpen--;
      await route.fulfill({
        json: {
          schema: "pirate.community-live-posts/1",
          communityId: COMMUNITY_ID,
          livePosts,
        },
      });
    });
    await page.route("**/api/feed", async (route) => {
      songReads++;
      const response = await route.fetch();
      const json = { ...(await response.json()), livePosts: on ? [live] : [] };
      await holdSongs;
      await route.fulfill({ response, json });
    });
    const card = page.getByRole("link", { name: "Live On now", exact: true });
    // A second at a time: a read still on its way holds back the next one.
    const nextLive = async () => {
      const before = liveReads;
      await expect.poll(async () => {
        await page.clock.runFor(1_000);
        return liveReads;
      }).toBeGreaterThan(before);
    };
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect(card).toHaveCount(0);

    on = true;
    await nextLive();
    await expect(card).toBeVisible();
    expect(songReads).toBe(0);

    // A song read that began while it was on answers after it has ended.
    let answer!: () => void;
    holdSongs = new Promise((done) => (answer = done));
    await page.clock.runFor(15_000);
    await expect.poll(() => songReads).toBe(1);
    on = false;
    await nextLive();
    await expect(card).toHaveCount(0);
    const answered = page.waitForResponse("**/api/feed");
    answer();
    await answered;
    await page.waitForTimeout(300);
    await expect(card).toHaveCount(0);
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    // One that is slow to answer is waited for, not asked again.
    let release!: () => void;
    holdLive = new Promise((done) => (release = done));
    await nextLive();
    const waiting = liveReads;
    await page.clock.runFor(6_000);
    expect(liveReads).toBe(waiting);
    release();
    holdLive = undefined;
    await nextLive();
    expect(mostOpen).toBe(1);

    // Out of sight nothing is read; coming back reads at once.
    await page.evaluate(() => {
      location.hash = "#/settings";
    });
    await page.clock.runFor(2_000);
    await expect.poll(() => liveOpen).toBe(0);
    const away = liveReads;
    await page.clock.runFor(9_000);
    expect(liveReads).toBe(away);
    on = true;
    await page.evaluate(() => {
      location.hash = "#/";
    });
    await page.clock.runFor(1_100);
    await expect(card).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("a server without the broadcast read is asked once a minute, and its broadcasts come with the songs", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  let liveReads = 0;
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(error.message));
  try {
    await page.route("**/api/live/posts", async (route) => {
      liveReads++;
      await route.fulfill({ status: 405, json: { error: "method_not_allowed" } });
    });
    await page.route("**/api/feed", async (route) => {
      const response = await route.fetch();
      await route.fulfill({
        response,
        json: {
          ...(await response.json()),
          livePosts: [{
            schema: "pirate.community-live-post/1",
            postId: "0x" + "7".repeat(64),
            slug: "on-now",
            title: "On now",
            state: "live",
            postUrl: "/posts/on-now/",
            startedAtMs: 1,
            replayUntilMs: 2,
          }],
        },
      });
    });
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.clock.runFor(1_100);
    await expect.poll(() => liveReads).toBe(1);
    await page.waitForTimeout(300);

    await page.clock.runFor(16_000);
    await expect(
      page.getByRole("link", { name: "Live On now", exact: true }),
    ).toBeVisible();
    // Leaving and coming back does not ask such a server any sooner.
    await page.evaluate(() => {
      location.hash = "#/settings";
    });
    await page.clock.runFor(2_000);
    await page.evaluate(() => {
      location.hash = "#/";
    });
    await page.clock.runFor(10_000);
    expect(liveReads).toBe(1);
    await expect(page.locator("[data-community-post]")).not.toHaveCount(0);
    await expect(page.getByText(/unavailable|try again/i)).toHaveCount(0);
    expect(failures).toEqual([]);

    await page.clock.runFor(40_000);
    await expect.poll(() => liveReads).toBe(2);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("a failed broadcast read waits 15 seconds, and the next good one returns to the usual pace", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  let liveReads = 0;
  let down = true;
  try {
    await page.route("**/api/live/posts", async (route) => {
      liveReads++;
      if (down)
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      await route.fulfill({
        json: {
          schema: "pirate.community-live-posts/1",
          communityId: COMMUNITY_ID,
          livePosts: [{
            schema: "pirate.community-live-post/1",
            postId: "0x" + "7".repeat(64),
            slug: "on-now",
            title: "On now",
            state: "live",
            postUrl: "/posts/on-now/",
            startedAtMs: 1,
            replayUntilMs: 2,
          }],
        },
      });
    });
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.clock.runFor(1_100);
    await expect.poll(() => liveReads).toBe(1);
    await page.waitForTimeout(300);

    await page.clock.runFor(12_000);
    await page.waitForTimeout(300);
    expect(liveReads).toBe(1);
    down = false;
    await page.clock.runFor(5_000);
    await expect.poll(() => liveReads).toBe(2);
    await expect(
      page.getByRole("link", { name: "Live On now", exact: true }),
    ).toBeVisible();

    await page.clock.runFor(4_000);
    await expect.poll(() => liveReads).toBe(3);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("a broadcast read without an answer ends after 10 seconds and is asked again 15 seconds later", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  let liveReads = 0;
  let release!: () => void;
  const held = new Promise<void>((done) => (release = done));
  try {
    // The browser's own timeout does not follow the fake clock.
    await page.addInitScript(() => {
      AbortSignal.timeout = (ms) => {
        const controller = new AbortController();
        setTimeout(
          () => controller.abort(new DOMException("Timed out", "TimeoutError")),
          ms,
        );
        return controller.signal;
      };
    });
    await page.route("**/api/live/posts", async (route) => {
      liveReads++;
      await held;
      await route.abort().catch(() => undefined);
    });
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.clock.runFor(1_100);
    await expect.poll(() => liveReads).toBe(1);

    await page.clock.runFor(8_000);
    expect(liveReads).toBe(1);
    await page.clock.runFor(3_000);
    await page.waitForTimeout(300);
    await page.clock.runFor(10_000);
    await page.waitForTimeout(300);
    expect(liveReads).toBe(1);
    await expect(page.locator("[data-community-post]")).not.toHaveCount(0);

    await page.clock.runFor(6_000);
    await expect.poll(() => liveReads).toBe(2);
  } finally {
    release();
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("a song keeps playing under its own controls while the feed is read again", async ({
  page,
}) => {
  const srv = await startFirstListenServer();
  const secondId = "0x" + "e".repeat(64);
  let posted = false;
  let reads = 0;
  try {
    await page.route("**/api/feed", async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      // A server also lists its live posts here, and not on the first read.
      data.livePosts = [];
      if (posted) {
        const second = structuredClone(data.posts[0]);
        second.manifest.postId = secondId;
        second.manifest.title = "Second song";
        second.audioUrl = `/api/public/posts/${secondId}/audio`;
        second.postUrl = `/#song-${secondId}`;
        data.posts.unshift(second);
      }
      reads++;
      await route.fulfill({ response, json: data });
    });
    await page.route(`**/api/public/posts/${POST_ID}/audio`, (route) =>
      route.fulfill({ body: makeWav(30), contentType: "audio/wav" }),
    );

    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await page
      .getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })
      .click();
    const audio = page.getByLabel(`Audio for ${LONG_TITLE}`, { exact: true });
    const time = () =>
      audio.evaluateAll((all) =>
        all.length === 1 && !(all[0] as HTMLAudioElement).paused
          ? (all[0] as HTMLAudioElement).currentTime
          : -1,
      );
    await expect.poll(time).toBeGreaterThan(0);
    const pause = page.getByRole("button", {
      name: `Pause ${LONG_TITLE}`,
      exact: true,
    });
    for (let n = 0; n < 2; n++) {
      const start = reads;
      await page.clock.fastForward(15_000);
      await expect.poll(() => reads).toBeGreaterThan(start);
    }
    const before = await time();
    expect(before).toBeGreaterThan(0);
    await expect(pause).toBeVisible();

    posted = true;
    await page.clock.fastForward(15_000);
    await expect(
      page.getByRole("button", { name: "Play Second song", exact: true }),
    ).toBeVisible();
    expect(await time()).toBeGreaterThan(before);
    await pause.click();
    await expect
      .poll(() => audio.evaluate((el: HTMLAudioElement) => el.paused))
      .toBe(true);
  } finally {
    // A feed refresh can still be awaiting route.fetch() at teardown.
    await page.unrouteAll({ behavior: "wait" });
    await srv.close();
  }
});

test("songs read before the ones on show never replace them", async ({
  page,
}) => {
  const srv = await startFirstListenServer({ signedIn: true });
  const secondId = "0x" + "e".repeat(64);
  const releaseGates: Array<() => void> = [];
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    releaseGates.push(open);
    return { open, opened };
  };
  type Read = {
    started: ReturnType<typeof gate>;
    answer: ReturnType<typeof gate>;
    songs: 1 | 2;
    name?: string;
  };
  const read = (songs: 1 | 2, name?: string): Read => ({
    started: gate(),
    answer: gate(),
    songs,
    name,
  });
  // The next read of each. Without one the page is left as it is.
  let poll: Read | undefined;
  let reload: Read | undefined;
  let polls = 0;
  const finalPoll = read(1);
  let finalResponseSent = false;
  let communityId = COMMUNITY_ID;
  const go = (hash: string) =>
    page.evaluate((next) => {
      location.hash = next;
    }, hash);
  /** Away for long enough that coming back reads the songs again. */
  const leave = async () => {
    await go("#/publish");
    await page.clock.runFor(1_100);
  };
  const second = page.getByRole("button", {
    name: "Play Second song",
    exact: true,
  });
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  try {
    await page.route(/\/api\/(?:public\/community|feed)$/, async (route) => {
      const polling = route.request().url().endsWith("/api/feed");
      if (polling) polls++;
      const next = polling ? poll : reload;
      if (polling) poll = undefined;
      else reload = undefined;
      if (polling && !next) return route.fulfill({ status: 503, body: "" });
      const response = await route.fetch();
      const data = await response.json();
      if (next) {
        next.started.open();
        await next.answer.opened;
        if (next.name) data.name = next.name;
        if (!polling) data.communityId = communityId;
        if (next.songs === 2) {
          const song = structuredClone(data.posts[0]);
          song.manifest.postId = secondId;
          song.manifest.title = "Second song";
          song.audioUrl = `/api/public/posts/${secondId}/audio`;
          song.postUrl = `/#song-${secondId}`;
          data.posts.push(song);
        }
      }
      await route.fulfill({ response, json: data });
      if (next === finalPoll) finalResponseSent = true;
    });

    await page.route("**/.well-known/pirate-client.json", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, communityId } });
    });
    // With nothing to post with, the composer offers to load the page again.
    await page.route("**/api/capabilities", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({
        response,
        json: { ...body, upload: false, publication: false },
      });
    });

    // A poll that began first answers after the page was loaded again.
    const oldPoll = (poll = read(1));
    await page.clock.install();
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page.clock.fastForward(15_000);
    await oldPoll.started.opened;
    await leave();
    const newLoad = (reload = read(2));
    newLoad.answer.open();
    await retry.click();
    await newLoad.started.opened;
    await go("#/");
    await expect(second).toBeVisible();
    const seen = polls;
    oldPoll.answer.open();
    // The next poll begins only once that one is done with.
    await page.clock.fastForward(15_000);
    await expect.poll(() => polls).toBeGreaterThan(seen);
    await expect(second).toBeVisible();

    // The page was loaded again first, and answers after a poll.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await leave();
    const oldLoad = (reload = read(1, "Renamed"));
    await retry.click();
    await oldLoad.started.opened;
    const newPoll = (poll = read(2));
    newPoll.answer.open();
    await go("#/");
    await expect(second).toBeVisible();
    oldLoad.answer.open();
    await expect(
      page.getByRole("heading", { name: "Renamed", level: 1 }),
    ).toBeVisible();
    await expect(second).toBeVisible();

    // Another community always takes over, whatever was polled meanwhile.
    await leave();
    communityId = "0x" + "9".repeat(64);
    const move = (reload = read(1, "Elsewhere"));
    await retry.click();
    await move.started.opened;
    const lastPoll = (poll = read(2));
    lastPoll.answer.open();
    await go("#/");
    await lastPoll.started.opened;
    const last = polls;
    // Leave a real feed response pending across the community switch and teardown.
    poll = finalPoll;
    // Leaving and coming back reads again, though this load is still open.
    await leave();
    await go("#/");
    await expect.poll(() => polls).toBeGreaterThan(last);
    await finalPoll.started.opened;
    move.answer.open();
    await expect(
      page.getByRole("heading", { name: "Elsewhere", level: 1 }),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await expect(second).toHaveCount(0);
  } finally {
    // Release held responses even if a UI assertion interrupted either arrival order.
    for (const release of releaseGates) release();
    try {
      await page.unrouteAll({ behavior: "wait" });
    } finally {
      await srv.close();
    }
  }
  expect(finalResponseSent).toBe(true);
});

test("generation-staged refresh handles both arrival orders across same-origin community switch and clears stale scope on post-load mismatch", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const COMMUNITY_B = "0x" + "9".repeat(64);
  const srv = await startFirstListenServer({ signedIn: true });

  // Dynamic intercept state so we can control arrival order and community switches on one origin
  let activeCommunityId = COMMUNITY_ID;
  let activeCommunityName = "Community A";
  let responseCommunityId: string | null = null;
  let publishEnabled = false;
  let publicGate: Promise<void> | null = null;
  let capsGate: Promise<void> | null = null;
  let capsServed = 0;

  try {
    await page.route("**/.well-known/pirate-client.json", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.communityId = activeCommunityId;
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/public/community", async (route) => {
      if (publicGate) await publicGate;
      const response = await route.fetch();
      const body = await response.json();
      body.communityId = responseCommunityId ?? activeCommunityId;
      body.name = activeCommunityName;
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/profile/owner", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.communityId = activeCommunityId;
      body.profile.communityId = activeCommunityId;
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/public/authors", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.communityId = activeCommunityId;
      for (const p of body.profiles) p.communityId = activeCommunityId;
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/capabilities", async (route) => {
      if (capsGate) await capsGate;
      const response = await route.fetch();
      const body = await response.json();
      body.upload = publishEnabled;
      body.publication = publishEnabled;
      capsServed++;
      await route.fulfill({ response, json: body });
    });

    // Order 1: capabilities settles BEFORE loadPublicCommunity across same-origin switch A -> B
    await page.goto(`${srv.origin}/#/publish`, {
      waitUntil: "domcontentloaded",
    });
    const tryAgain = page.getByRole("button", {
      name: "Try again",
      exact: true,
    });
    await expect(tryAgain).toBeVisible();
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );

    let releasePublic!: () => void;
    publicGate = new Promise<void>((r) => (releasePublic = r));
    activeCommunityId = COMMUNITY_B;
    activeCommunityName = "Community B";
    publishEnabled = true;

    const capsBeforeOrder1 = capsServed;
    await tryAgain.click();
    // Wait for gen-2 capabilities to settle WHILE public community B is still gated
    await expect.poll(() => capsServed).toBe(capsBeforeOrder1 + 1);
    // Staged capabilities must not leak into Community A before Community B validates
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );

    // Now release public community B: already-settled capabilities must commit (not be wiped!)
    releasePublic();
    publicGate = null;
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      1,
    );
    await page.evaluate(() => {
      location.hash = "#/";
    });
    await expect(
      page.getByRole("heading", { name: "Community B", level: 1 }),
    ).toBeVisible();
    await expect(page.locator("[data-community-post-slot]")).toBeEnabled();
    // No extra capabilities fetch was required to restore readiness
    expect(capsServed).toBe(capsBeforeOrder1 + 1);

    // Order 2: loadPublicCommunity settles BEFORE capabilities across same-origin switch B -> A
    publishEnabled = false;
    await page.evaluate(() => {
      location.hash = "#/publish";
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(tryAgain).toBeVisible();

    let releaseCaps!: () => void;
    capsGate = new Promise<void>((r) => (releaseCaps = r));
    activeCommunityId = COMMUNITY_ID;
    activeCommunityName = "Community A Restored";
    publishEnabled = true;

    await tryAgain.click();
    // Community A commits while capabilities is still pending -> upload controls stay closed
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );
    releaseCaps();
    capsGate = null;
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      1,
    );

    // Order 3: Failed identity check AFTER a successful load clears previous boot, feed, and Post
    publishEnabled = false;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(tryAgain).toBeVisible();

    responseCommunityId = "0x" + "5".repeat(64);
    publishEnabled = true;
    await tryAgain.click();
    await expect(
      page.getByText(
        "This is not the live community. Open its canonical address.",
      ),
    ).toBeVisible();
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      0,
    );
    // Navigate to Home via hash (same document, no reload): stale feed and Post must be gone
    await page.evaluate(() => {
      location.hash = "#/";
    });
    await expect(page.locator("[data-community-post]")).toHaveCount(0);
    await expect(page.locator("[data-community-post-slot]")).toHaveCount(0);
    await expect(
      page.getByRole("heading", { name: "Community A Restored", level: 1 }),
    ).toHaveCount(0);
  } finally {
    await srv.close();
  }
});

test("anonymous first listen loads WOFF2 font and defers non-essential feature chunks", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: false });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    await page.getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true }).click();
    const audio = page.getByLabel(`Audio for ${LONG_TITLE}`, { exact: true });
    await expect
      .poll(() =>
        audio.evaluate((el: HTMLAudioElement) =>
          !el.paused && el.currentTime > 0 ? el.currentTime : 0,
        ),
      )
      .toBeGreaterThan(0);

    await page.evaluate(() => document.fonts.ready);

    // WOFF2 font was fetched (never legacy TTF)
    expect(
      srv.requests.some((p) => /^\/app\/assets\/InterVariable-core-.*\.woff2$/.test(p)),
    ).toBe(true);
    // The full file is for characters this page does not show
    expect(srv.requests.filter((p) => p.endsWith(".woff2") && !p.includes("/InterVariable-core-"))).toEqual([]);
    expect(srv.requests.some((p) => p.endsWith(".ttf"))).toBe(false);

    // Deferred feature chunks must not be fetched during anonymous first listen
    const deferredChunks = [
      "composer-feature",
      "output-",
      "dance-pages",
      "learning-pages",
      "rewards-",
      "reward-operator",
      "guest-trial-route",
      "choose-handle",
    ];
    for (const chunk of deferredChunks) {
      expect(
        srv.requests.filter((p) => p.includes(chunk)),
        `anonymous first listen must not fetch ${chunk}`,
      ).toEqual([]);
    }
    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("publisher can listen and check pending songs before downloading recording tools", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: true });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const pending = page.waitForResponse(response => response.url().includes("/composer-feature-"));
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await pending;
    const post = page.locator("[data-community-post-slot]");
    await expect(post).toBeEnabled();
    await page.getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true }).click();
    await expect(page.getByLabel(`Audio for ${LONG_TITLE}`, { exact: true })).toHaveJSProperty("paused", false);
    const recording = () => srv.requests.filter(path => /\/(?:output|community-host|live-broadcast-mount)-.*\.js$/.test(path));
    expect(recording()).toEqual([]);
    await post.click();
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
    expect(recording().some(path => path.includes("/output-"))).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("Post opens after its code was lost in the background", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: true });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  let asked = 0;
  try {
    await page.route("**/composer-feature-*.js", async route => {
      asked++;
      if (asked > 1) return route.continue();
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Temporary outage",
      });
    });
    const lost = page.waitForResponse(response =>
      response.url().includes("/composer-feature-") && response.status() === 503);
    await page.goto(srv.origin, { waitUntil: "domcontentloaded" });
    await lost;
    // Nothing asks again by itself, and the page shows no fault.
    await page.waitForTimeout(1_500);
    expect(asked).toBe(1);
    await expect(page.locator("[data-deferred-feature-error]")).toHaveCount(0);

    await page.locator("[data-community-post-slot]").click();
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
    await expect(page.locator("[data-deferred-feature-error]")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await srv.close();
  }
});

test("direct entry to deferred lazy routes loads and mounts each feature cleanly", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: true });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    // Enable Study, Karaoke, rewards, and Dance for direct-entry routes.
    await page.route("**/api/capabilities", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.study = true;
      body.learningServiceMode = "internal";
      body.rewards = true;
      body.dance = {
        communityId: COMMUNITY_ID,
        serviceOrigin: srv.origin,
      };
      await route.fulfill({ response, json: body });
    });

    // 1. Direct /#/publish loads composer-feature and mounts upload controls
    await page.goto(`${srv.origin}/#/publish`, { waitUntil: "domcontentloaded" });
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
    expect(srv.requests.some((p) => p.includes("composer-feature"))).toBe(true);
    expect(srv.requests.filter((p) => p.includes("/community-host-"))).toHaveLength(1);

    // 2. Direct /#/telegram is no page of a site: the made-up trial is not shipped
    await page.goto(`${srv.origin}/#/telegram`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "This isn’t here" })).toBeVisible();
    expect(srv.requests.some((p) => p.includes("guest-trial"))).toBe(false);

    // 3. Direct /?study=<postId> loads learning-pages and mounts Study overlay
    await page.goto(`${srv.origin}/?study=${POST_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await expect.poll(() =>
      srv.requests.some((p) => p.includes("learning-pages")),
    ).toBe(true);
    await expect(page.locator(".live-study-overlay")).toBeVisible();

    // 4. Direct /?sing=<postId> loads learning-pages and mounts the Karaoke overlay
    await page.goto(`${srv.origin}/?sing=${POST_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator(".live-karaoke-overlay")).toBeVisible();

    // 5. Direct /dance/<communityId>/posts/<postId> loads dance-pages and mounts
    await page.goto(`${srv.origin}/dance/${COMMUNITY_ID}/posts/${POST_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await expect.poll(() =>
      srv.requests.some((p) => p.includes("dance-pages")),
    ).toBe(true);
    await expect(page.locator("main, [role='main'], [role='status'], h1").first()).toBeVisible();

    // 6. Direct /wallet loads rewards chunk and mounts wallet page
    await page.goto(`${srv.origin}/wallet`, { waitUntil: "domcontentloaded" });
    await expect.poll(() =>
      srv.requests.some((p) => p.includes("/app/assets/rewards-")),
    ).toBe(true);
    await expect(page.locator("main")).toBeVisible();

    // 7. Direct /operator/rewards loads reward-operator chunk and mounts
    await page.goto(`${srv.origin}/operator/rewards`, {
      waitUntil: "domcontentloaded",
    });
    await expect.poll(() =>
      srv.requests.some((p) => p.includes("reward-operator")),
    ).toBe(true);
    await expect(page.locator("main")).toBeVisible();

    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

test("deferred routes recover from one-shot 503 on composer, lazy routes, shared dependency, and deferred stylesheet", async ({
  browser,
}) => {
  const srv = await startFirstListenServer({ signedIn: true });

  const runRecoveryCase = async (
    routePath: string,
    failPattern: string,
    errorHeading: string,
    verifyRecovered: (page: import("@playwright/test").Page) => Promise<void>,
  ) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    let hits = 0;
    try {
      await page.route("**/api/capabilities", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        body.study = true;
        body.rewards = true;
        body.dance = {
          communityId: COMMUNITY_ID,
          serviceOrigin: srv.origin,
        };
        await route.fulfill({ response, json: body });
      });
      await page.route(failPattern, async (route) => {
        hits++;
        if (hits === 1) {
          await route.fulfill({
            status: 503,
            contentType: "text/plain",
            headers: { "cache-control": "no-store" },
            body: "Temporary outage",
          });
        } else {
          await route.continue();
        }
      });

      await page.goto(`${srv.origin}${routePath}`, {
        waitUntil: "domcontentloaded",
      });
      await expect(
        page.getByRole("heading", { name: errorHeading }),
      ).toBeVisible();

      await page.getByRole("button", { name: "Reload page" }).click();
      await expect.poll(() => hits).toBeGreaterThanOrEqual(2);
      await expect(
        page.getByRole("heading", { name: errorHeading }),
      ).toHaveCount(0);
      await verifyRecovered(page);
      expect(errors).toEqual([]);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    }
  };

  try {
    // 1. Composer chunk one-shot 503 -> Reload page preserves /#/publish and mounts upload controls
    await runRecoveryCase(
      "/#/publish",
      "**/composer-feature-*.js",
      "Song composer could not be loaded",
      async (page) => {
        await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
        expect(new URL(page.url()).hash).toBe("#/publish");
      },
    );

    // 2. Shared dependency (output-*.js) one-shot 503 on /#/publish -> Reload page recovers
    await runRecoveryCase(
      "/#/publish",
      "**/output-*.js",
      "Song composer could not be loaded",
      async (page) => {
        await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
        expect(new URL(page.url()).hash).toBe("#/publish");
      },
    );

    // 3. Wallet lazy route one-shot 503 -> visible recovery alert -> Reload page preserves /wallet
    await runRecoveryCase(
      "/wallet",
      "**/rewards-*.js",
      "Wallet could not be loaded",
      async (page) => {
        await expect(page.locator("main")).toBeVisible();
        expect(new URL(page.url()).pathname).toBe("/wallet");
      },
    );

    // 4. Dance lazy route shared dependency (output-*.js) one-shot 503 -> Reload page preserves /dance/...
    await runRecoveryCase(
      `/dance/${COMMUNITY_ID}/posts/${POST_ID}`,
      "**/output-*.js",
      "Dance could not be loaded",
      async (page) => {
        await expect(
          page.locator("main, [role='main'], [role='status'], h1").first(),
        ).toBeVisible();
        expect(new URL(page.url()).pathname).toBe(
          `/dance/${COMMUNITY_ID}/posts/${POST_ID}`,
        );
      },
    );

    // 5. Deferred stylesheet (learning-pages-*.css) one-shot 503 on /?study= -> Reload page recovers
    await runRecoveryCase(
      `/?study=${POST_ID}`,
      "**/learning-pages-*.css",
      "Study could not be loaded",
      async (page) => {
        await expect(page.locator(".live-study-overlay")).toBeVisible();
        expect(new URL(page.url()).searchParams.get("study")).toBe(POST_ID);
      },
    );
  } finally {
    await srv.close();
  }
});

test("persistent deferred chunk outage avoids reload loops and keeps ordinary community navigation playable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const srv = await startFirstListenServer({ signedIn: true });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    await page.route("**/api/capabilities", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.study = true;
      await route.fulfill({ response, json: body });
    });

    let studyHits = 0;
    await page.route("**/learning-pages-*.js", async (route) => {
      studyHits++;
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Persistent outage",
      });
    });

    await page.goto(`${srv.origin}/?study=${POST_ID}`, { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", { name: "Study could not be loaded" }),
    ).toBeVisible();

    // Wait briefly to prove there is no automatic reload loop
    await page.waitForTimeout(400);
    expect(studyHits).toBe(1);

    // Explicit Reload page retries once and lands back on the actionable state without looping
    await page.getByRole("button", { name: "Reload page" }).click();
    await expect(
      page.getByRole("heading", { name: "Study could not be loaded" }),
    ).toBeVisible();
    await page.waitForTimeout(400);
    expect(studyHits).toBe(2);

    // Ordinary navigation back to community works and plays audio normally during the outage
    await page.getByRole("button", { name: "Back to community" }).click();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);
    await page
      .getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })
      .click();
    const audio = page.getByLabel(`Audio for ${LONG_TITLE}`, { exact: true });
    await expect
      .poll(() =>
        audio.evaluate((el: HTMLAudioElement) =>
          !el.paused && el.currentTime > 0 ? el.currentTime : 0,
        ),
      )
      .toBeGreaterThan(0);

    // Persistent deferred stylesheet outage on /?study= also exits cleanly back to community
    await page.unroute("**/learning-pages-*.js");
    await page.route("**/learning-pages-*.css", async (route) => {
      await route.fulfill({
        status: 503,
        contentType: "text/plain",
        headers: { "cache-control": "no-store" },
        body: "Persistent CSS outage",
      });
    });
    await page.goto(`${srv.origin}/?study=${POST_ID}`, {
      waitUntil: "domcontentloaded",
    });
    await expect(
      page.getByRole("heading", { name: "Study could not be loaded" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back to community" }).click();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    expect(errors).toEqual([]);
  } finally {
    await srv.close();
  }
});

for (const viewport of [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 900 },
]) {
  test(`initial feed failure retires unresolved header skeleton without duplicate banners, then retries to recovery (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const srv = await startFirstListenServer();
    let communityAttempts = 0;
    let releaseRetry!: () => void;
    let markRetrySeen!: () => void;
    const retrySeen = new Promise<void>((resolve) => {
      markRetrySeen = resolve;
    });
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });

    await page.route("**/api/public/community", async (route) => {
      communityAttempts++;
      if (communityAttempts === 1) {
        return route.fulfill({
          status: 503,
          contentType: "application/json",
          headers: { "cache-control": "no-store" },
          body: JSON.stringify({ error: "public_unavailable" }),
        });
      }
      if (communityAttempts === 2) {
        markRetrySeen();
        await retryGate;
        return route.continue();
      }
      return route.continue();
    });

    try {
      // 1. Settled initial failure: ONE actionable error card (h1), zero duplicate
      // refresh notices, and zero unresolved header skeleton / banner / tabs.
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(
        page.getByRole("heading", {
          level: 1,
          name: "Couldn’t load the feed",
        }),
      ).toBeVisible({ timeout: 5000 });
      await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
      await expect(page.locator("[data-community-avatar-loading]")).toHaveCount(
        0,
      );
      await expect(page.locator("[data-community-banner]")).toHaveCount(0);
      await expect(page.locator("[data-community-tabs]")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Try again", exact: true }),
      ).toHaveCount(1);

      // 2. Pending retry: clicking Try again clears the error card into a clean
      // loading state while the retry request is held in flight.
      await page
        .getByRole("button", { name: "Try again", exact: true })
        .click();
      await retrySeen;
      await expect(page.getByText("Loading community posts…")).toBeVisible({
        timeout: 5000,
      });
      await expect(
        page.getByRole("heading", { name: "Couldn’t load the feed" }),
      ).toHaveCount(0);
      await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);

      // 3. Recovered: releasing retry renders the full resolved community header,
      // tabs, and playable song card with zero error banners.
      releaseRetry();
      await expect(
        page.getByRole("heading", { level: 1, name: "Harbor Sound" }),
      ).toBeVisible({ timeout: 5000 });
      await expect(page.locator("[data-community-banner]")).toBeVisible();
      await expect(page.locator("[data-community-tabs]")).toBeVisible();
      await expect(page.locator("[data-community-post]")).toHaveCount(1);
      await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
    } finally {
      await srv.close();
    }
  });
}

test("a song shows its publish age on the feed and its page, and none without a publish time", async ({ page }) => {
  const publishedAt = Math.floor(Date.now() / 1000) - 2 * 3600 - 60;
  for (const time of [publishedAt, undefined]) {
    const srv = await startFirstListenServer({ signedIn: false, publishedAt: time });
    try {
      for (const path of ["/", `/#song-${POST_ID}`]) {
        await page.goto(srv.origin + path);
        const post = page.locator("[data-community-post]");
        await expect(post.getByRole("button", { name: `Play ${LONG_TITLE}`, exact: true })).toBeVisible();
        if (time) {
          await expect(post.locator("time")).toHaveText("2h");
          await expect(post.locator("time")).toHaveAttribute("datetime", new Date(time * 1000).toISOString());
        } else await expect(post.locator("time")).toHaveCount(0);
      }
    } finally {
      await srv.close();
    }
  }
});
