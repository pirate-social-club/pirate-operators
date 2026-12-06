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
        name: "Jaz Leeuw",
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
      page.getByRole("heading", { name: "Jaz Leeuw", level: 1 }),
    ).toBeVisible();
    await expect(page.locator("[data-community-post]")).toHaveCount(1);

    // No redundant /api/feed call and no anonymous /api/profile/owner 401
    expect(srv.requests.filter((p) => p === "/api/feed")).toHaveLength(0);
    expect(srv.requests.filter((p) => p === "/api/profile/owner")).toHaveLength(
      0,
    );

    // No root Back arrow on single-community Home; Home tab active in footer; About tab shown
    await expect(
      page.getByRole("button", { name: "Go back", exact: true }),
    ).toHaveCount(0);
    await expect(
      page
        .getByRole("navigation", { name: "Primary navigation" })
        .getByRole("button", { name: "Home", exact: true }),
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
    await page.keyboard.press("Enter");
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
