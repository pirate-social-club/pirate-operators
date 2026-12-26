// Integrated Kubo subdomain gateway + distinct HTTPS communityFetch qualification.
import { chromium, expect, test } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  startListenerQualificationHarness,
  type ObservedRequest,
} from "./harness.ts";

let harness: Awaited<ReturnType<typeof startListenerQualificationHarness>>;

function appLink(hash: string) {
  const query = new URLSearchParams({
    listenerCommunity: harness.communityId,
    listenerOrigin: harness.canonicalOrigin,
  });
  return `${harness.canonicalOrigin}/?${query}${hash}`;
}

const receipt: Record<string, unknown> = {
  schema: "pirate.ens-listener-local-qualification/1",
  qualifiedAt: null,
  checks: {},
};

test.beforeAll(async () => {
  harness = await startListenerQualificationHarness();
  receipt.canonicalOrigin = harness.canonicalOrigin;
  receipt.mirrorOrigin = harness.mirrorOrigin;
  receipt.rootCid = harness.rootCid;
  receipt.carSha256 = harness.carSha256;
  receipt.initialJsGzipBytes = harness.initialJsGzipBytes;
  receipt.communityId = harness.communityId;
  receipt.authorId = harness.authorId;
  receipt.postId = harness.postId;
});

test.afterAll(async () => {
  receipt.qualifiedAt = new Date().toISOString();
  const receiptPath = process.env.LISTENER_E2E_RECEIPT_PATH;
  if (receiptPath) {
    await mkdir(dirname(receiptPath), { recursive: true });
    await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
  }
  await harness?.dispose();
});

function watchBrowser(page: import("@playwright/test").Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const cspViolations: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  return {
    async attachCspListener() {
      await page.addInitScript(() => {
        const list: string[] = [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations =
          list;
        document.addEventListener("securitypolicyviolation", (event) => {
          list.push(
            `${event.violatedDirective}:${event.blockedURI || event.effectiveDirective}`,
          );
        });
      });
    },
    async readViolations() {
      const fromDom = await page
        .evaluate(
          () =>
            (window as unknown as { __cspViolations?: string[] })
              .__cspViolations ?? [],
        )
        .catch(() => []);
      cspViolations.push(...fromDom);
      return { pageErrors, consoleErrors, cspViolations };
    },
  };
}

function summarizeRequests(items: readonly ObservedRequest[]) {
  return items.map((r) => ({
    method: r.method,
    pathname: r.pathname,
    search: r.search,
    hasCookie: r.hasCookie,
    range: r.range,
    status: r.status,
    acao: r.acao,
    contentRange: r.contentRange,
  }));
}

test("empty feed, outage distinction, publication reload, audio 206 play+seek, and gateway bounds on immutable CID", async ({
  browser,
}) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const watcher = watchBrowser(page);
  await watcher.attachCspListener();

  // 1. Open empty feed on Kubo subdomain gateway.
  harness.clearRequests();
  const emptyNav = await page.goto(`${harness.mirrorOrigin}/`);
  expect(emptyNav?.status()).toBe(200);
  await expect(page.getByText("No posts in this community yet.")).toBeVisible();
  await expect(page.locator("header[data-mode='mirror']")).toBeVisible();
  await expect(page.locator("a[data-action='sign-in']")).toHaveAttribute(
    "href",
    appLink("#/"),
  );

  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    "href", `${harness.canonicalOrigin}/`,
  );

  // Verify meta CSP excludes frame-ancestors and scopes connect/media to canonicalOrigin.
  const metaCsp = await page
    .locator('meta[http-equiv="Content-Security-Policy"]')
    .getAttribute("content");
  expect(metaCsp).toBeTruthy();
  expect(metaCsp!).not.toContain("frame-ancestors");
  expect(metaCsp!).toContain(`connect-src 'self' ${harness.canonicalOrigin}`);
  expect(metaCsp!).toContain(`media-src 'self' ${harness.canonicalOrigin}`);

  // Verify bootstrap exposes the immutable CID in mirrors and listener skips session/capabilities/authors.
  const emptyRequests = [...harness.requests];
  expect(
    emptyRequests.map((r) => r.pathname).sort(),
  ).toEqual([
    "/.well-known/pirate-client.json",
    "/api/feed",
    "/api/public/community",
  ]);
  expect(emptyRequests.every((r) => r.acao === "*" && !r.hasCookie && r.acac === null)).toBe(true);
  const bootstrapBody = await page.evaluate(async (origin) => {
    const res = await fetch(`${origin}/.well-known/pirate-client.json`, {
      credentials: "omit",
    });
    return res.json() as Promise<{ mirrors: string[] }>;
  }, harness.canonicalOrigin);
  expect(bootstrapBody.mirrors).toEqual([harness.rootCid]);

  // 2. Outage is distinguishable from an empty feed and keeps public CORS on 503.
  harness.clearRequests();
  harness.setFeedOutage(true);
  await page.reload();
  await expect(
    page.getByRole("alert").filter({
      hasText: "Couldn’t load posts.",
    }),
  ).toBeVisible();
  await expect(page.getByText("No posts in this community yet.")).toHaveCount(0);
  await expect(page.locator("a[data-action='sign-in']")).toHaveCount(0);
  // The page says so at the first of its reads that fails, which may be another.
  const feedRead = () => harness.requests.find((r) => r.pathname === "/api/feed");
  await expect.poll(() => feedRead()?.status).toBe(503);
  const outageFeed = feedRead();
  expect(outageFeed?.acao).toBe("*");
  expect(outageFeed?.acac).toBeNull();
  harness.setFeedOutage(false);

  // 3. Publish a fixture song and reload the EXACT SAME immutable CID.
  const published = await harness.publishFixtureSong();
  harness.clearRequests();
  await page.reload();
  const postCard = page.locator(`[data-community-post="${published.postId}"]`);
  await expect(postCard).toBeVisible();
  await expect(postCard).toContainText(published.songTitle);
  await expect(postCard).toContainText(harness.authorDisplayName);

  await expect(postCard.getByRole("link", { name: harness.authorDisplayName })).toHaveAttribute(
    "href", appLink(`#profile-${harness.authorId}`),
  );

  const publishedLoadRequests = [...harness.requests];
  expect(
    publishedLoadRequests.some(
      (r) =>
        r.pathname === "/api/session" || r.pathname === "/api/capabilities",
    ),
  ).toBe(false);
  expect(
    publishedLoadRequests.some(
      (r) => r.pathname === "/api/public/authors" && r.status === 200 && r.acao === "*",
    ),
  ).toBe(true);

  // 4. Play and seek the matching audio with a cross-site-eligible SameSite=None; Secure cookie
  // present in the browser jar, verifying crossorigin="anonymous" is set before src and keeps all
  // 206 media requests cookie-free.
  await context.addCookies([
    {
      name: "pirate_media_cookie_probe",
      value: "eligible-cross-site-cookie",
      url: harness.canonicalOrigin,
      httpOnly: true,
      secure: true,
      sameSite: "None",
    },
  ]);

  // The player is a later file, so wait for it before looking at its element.
  const playButton = postCard.getByRole("button", {
    name: `Play ${published.songTitle}`,
  });
  await expect(playButton).toBeVisible();

  const audioBeforePlay = await page.evaluate(() => {
    const audio = document.querySelector("audio");
    if (!audio) return null;
    return {
      crossoriginAttr: audio.getAttribute("crossorigin"),
      crossOriginProp: audio.crossOrigin,
      srcAttr: audio.getAttribute("src"),
    };
  });
  expect(audioBeforePlay).toEqual({
    crossoriginAttr: "anonymous",
    crossOriginProp: "anonymous",
    srcAttr: null,
  });

  await playButton.click();

  await expect
    .poll(async () =>
      page.evaluate(() => {
        const audio = document.querySelector("audio");
        if (!audio) return null;
        return {
          src: audio.currentSrc,
          crossOrigin: audio.crossOrigin,
          readyState: audio.readyState,
          duration: audio.duration,
          paused: audio.paused,
          currentTime: audio.currentTime,
          error: audio.error?.code ?? null,
        };
      }),
    )
    .toMatchObject({
      src: `${harness.canonicalOrigin}/api/public/posts/${published.postId}/audio`,
      crossOrigin: "anonymous",
      paused: false,
      error: null,
    });

  await expect
    .poll(async () =>
      page.evaluate(() => document.querySelector("audio")?.currentTime ?? 0),
    )
    .toBeGreaterThan(0.15);

  const beforeSeek = await page.evaluate(() => {
    const audio = document.querySelector("audio")!;
    return {
      duration: audio.duration,
      currentTime: audio.currentTime,
      readyState: audio.readyState,
    };
  });
  expect(beforeSeek.duration).toBeGreaterThan(8);

  // Seek via the real Scrubber slider UI control.
  const slider = postCard.getByRole("slider", {
    name: `Track position for ${published.songTitle}`,
  });
  await expect(slider).toBeEnabled();
  const sliderBox = await slider.boundingBox();
  expect(sliderBox).toBeTruthy();
  await page.mouse.click(
    sliderBox!.x + sliderBox!.width * 0.6,
    sliderBox!.y + sliderBox!.height / 2,
  );

  await expect
    .poll(async () =>
      page.evaluate(() => document.querySelector("audio")?.currentTime ?? 0),
    )
    .toBeGreaterThan(4);

  const afterSeek = await page.evaluate(() => {
    const audio = document.querySelector("audio")!;
    return {
      currentTime: audio.currentTime,
      paused: audio.paused,
      error: audio.error?.code ?? null,
    };
  });
  expect(afterSeek.error).toBeNull();

  await postCard
    .getByRole("button", { name: `Pause ${published.songTitle}` })
    .click();

  const audioRequests = harness.requests.filter(
    (r) => r.pathname === `/api/public/posts/${published.postId}/audio`,
  );
  const audio206Requests = audioRequests.filter((r) => r.status === 206);
  expect(audio206Requests.length).toBeGreaterThan(0);
  expect(
    audioRequests.every(
      (r) => r.acao === "*" && r.acac === null && !r.hasCookie,
    ),
  ).toBe(true);
  expect(
    audio206Requests.every((r) => r.contentRange?.startsWith("bytes ")),
  ).toBe(true);

  // Confirm the SameSite=None; Secure cookie really was eligible for canonicalOrigin requests
  // in this browser context by loading canonicalOrigin in a sibling tab.
  const probePage = await context.newPage();
  harness.clearRequests();
  await probePage.goto(`${harness.canonicalOrigin}/`);
  expect(harness.requests.some((r) => r.hasCookie)).toBe(true);
  await probePage.close();

  // 5. Direct #song-<postId> reload on the immutable CID and 404 / slash-escape checks.
  await page.goto(`${harness.mirrorOrigin}/#song-${published.postId}`);
  await page.reload();
  await expect(
    page.locator(`[data-community-post="${published.postId}"]`),
  ).toBeVisible();
  await expect(
    page.locator("a[data-action='sign-in']"),
  ).toHaveAttribute("href", appLink(`#song-${published.postId}`));

  const notFound = await page.goto(`${harness.mirrorOrigin}/missing-page`);
  expect(notFound?.status()).toBe(404);
  await expect(page.locator("[data-content='not-found']")).toBeVisible();

  await expect(page.locator("a[rel='external']")).toHaveCount(0);
  await page.goto(`${harness.mirrorOrigin}//outside.invalid/path`);
  await expect(page.locator("[data-content='not-found']")).toBeVisible();
  await expect(page.locator("a[rel='external']")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Back to community feed" })).toHaveAttribute("href", "/#/");

  const violations = await watcher.readViolations();
  expect(violations.pageErrors).toEqual([]);
  expect(violations.cspViolations).toEqual([]);

  (receipt.checks as Record<string, unknown>).emptyOutagePublishPlaySeek = {
    metaCsp,
    mirrorsInBootstrap: bootstrapBody.mirrors,
    emptyRequests: summarizeRequests(emptyRequests),
    audioCrossOriginBeforeSrc: audioBeforePlay?.crossoriginAttr ?? null,
    sameSiteNoneCookieEligibleOnCanonical: true,
    beforeSeek,
    afterSeek,
    audioRequestCount: audioRequests.length,
    audio206Count: audio206Requests.length,
    sampleAudio206: summarizeRequests(audio206Requests.slice(0, 3)),
    violations,
  };

  await context.close();
});

for (const profile of [
  { label: "desktop", viewport: { width: 1440, height: 900 } },
  { label: "mobile", viewport: { width: 390, height: 844 } },
] as const) {
  test(`outgoing canonical song link (${profile.label}) preserves existing canonical session, song and author identity`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: profile.viewport,
    });
    await context.addCookies([
      {
        name: harness.sessionCookie.name,
        value: harness.sessionCookie.value,
        url: harness.canonicalOrigin,
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();
    const watcher = watchBrowser(page);
    await watcher.attachCspListener();

    await harness.publishFixtureSong();
    harness.clearRequests();
    await page.goto(`${harness.mirrorOrigin}/`);
    const postCard = page.locator(`[data-community-post="${harness.postId}"]`);
    await expect(postCard).toBeVisible();
    await expect(postCard).toContainText(harness.authorDisplayName);

    // Even with a valid canonical cookie in the browser jar, mirror reads omit cookies.
    const mirrorRequests = [...harness.requests];
    expect(mirrorRequests.length).toBeGreaterThan(0);
    expect(mirrorRequests.every((r) => !r.hasCookie)).toBe(true);
    expect(
      mirrorRequests.some(
        (r) =>
          r.pathname === "/api/session" || r.pathname === "/api/capabilities",
      ),
    ).toBe(false);

    // Click outgoing canonical song link (title link) and land on built canonical dist/live.
    const songTitleLink = postCard.locator(
      `a[href="${appLink(`#song-${harness.postId}`)}"]`,
    ).first();
    await expect(songTitleLink).toBeVisible();

    harness.clearRequests();
    await Promise.all([
      page.waitForURL((url) => url.href === appLink(`#song-${harness.postId}`)),
      songTitleLink.click(),
    ]);

    await expect(
      page.locator("[data-shell-auth='authenticated']"),
    ).toBeVisible();
    const canonicalPost = page.locator(
      `[data-community-post="${harness.postId}"]`,
    );
    await expect(canonicalPost).toBeVisible();
    await expect(canonicalPost).toContainText(harness.songTitle);
    await expect(canonicalPost).toContainText(harness.authorDisplayName);

    const sessionCall = harness.requests.find(
      (r) => r.pathname === "/api/session" && r.status === 200,
    );
    expect(sessionCall?.hasCookie).toBe(true);

    const violations = await watcher.readViolations();
    expect(violations.pageErrors).toEqual([]);
    expect(violations.cspViolations).toEqual([]);

    (receipt.checks as Record<string, unknown>)[
      `canonicalSessionHandoff_${profile.label}`
    ] = {
      viewport: profile.viewport,
      mirrorRequestsSentCookie: mirrorRequests.some((r) => r.hasCookie),
      landedUrl: page.url(),
      authenticatedSessionStatus: sessionCall?.status ?? null,
      authorDisplayed: harness.authorDisplayName,
      violations,
    };

    await context.close();
  });
}

test("a listener link refuses a changed site and a manual retry opens the original song", async ({ browser }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await harness.publishFixtureSong();
  await page.goto(`${harness.mirrorOrigin}/?extra=discard#song-${harness.postId}`);
  const link = page.locator("a[data-action='sign-in']");
  await expect(link).toHaveAttribute("href", appLink(`#song-${harness.postId}`));

  // The site starts reporting another community after the listener has loaded.
  const identity = /\/(?:\.well-known\/pirate-client\.json|api\/public\/community)$/;
  await page.route(identity, async (route) => {
    const response = await route.fetch();
    const json = { ...await response.json(), communityId: "0x" + "e".repeat(64) };
    await route.fulfill({ response, json });
  });
  harness.clearRequests();
  await link.click();
  await expect(page.getByText(/Check the link/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
  await page.unroute(identity);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.locator(`[data-community-post="${harness.postId}"]`)).toContainText(harness.songTitle);
  await expect(page.getByText(/reports the community/)).toContainText(harness.communityId);
  expect(page.url()).toBe(appLink(`#song-${harness.postId}`));
  expect(harness.requests.filter((request) => request.pathname.startsWith("/api/auth/"))).toEqual([]);
  await context.close();
});

test("signed-out phone (390x844) omits disabled Karaoke shortcut and opens the matching canonical song screen", async ({
  browser,
}) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  const watcher = watchBrowser(page);
  await watcher.attachCspListener();

  await harness.publishFixtureSong();
  await page.goto(`${harness.mirrorOrigin}/`);
  const postCard = page.locator(`[data-community-post="${harness.postId}"]`);
  await expect(postCard).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  // Mirror advertises only the working canonical song action and omits the disabled Karaoke shortcut.
  await expect(
    postCard.locator("a[data-action='sing-canonical-song']"),
  ).toHaveCount(0);
  const openCanonical = postCard.locator("a[data-action='open-canonical-song']");
  await expect(openCanonical).toBeVisible();

  await Promise.all([
    page.waitForURL((url) => url.href === appLink(`#song-${harness.postId}`)),
    openCanonical.click(),
  ]);

  await expect(page.locator("[data-shell-auth='anonymous']")).toBeVisible();
  const canonicalPost = page.locator(
    `[data-community-post="${harness.postId}"]`,
  );
  await expect(canonicalPost).toBeVisible();
  await expect(canonicalPost).toContainText(harness.songTitle);
  await expect(canonicalPost).toContainText(harness.authorDisplayName);

  const violations = await watcher.readViolations();
  expect(violations.pageErrors).toEqual([]);
  expect(violations.cspViolations).toEqual([]);

  (receipt.checks as Record<string, unknown>).signedOutPhoneCanonicalNavigation = {
    viewport: { width: 390, height: 844 },
    mirrorHorizontalOverflowPx: overflow,
    karaokeShortcutOmitted: true,
    landedUrl: page.url(),
    landedPostId: harness.postId,
    signedOutConfirmed: true,
    authorDisplayed: harness.authorDisplayName,
    violations,
  };

  await context.close();
});

for (const profile of [
  { label: "desktop", viewport: { width: 1440, height: 900 } },
  { label: "mobile", viewport: { width: 390, height: 844 } },
] as const) {
  test(`shows the cover, the community picture and the song artwork without cookies (${profile.label})`, async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: profile.viewport });
    // A cookie that an ordinary cross-site image request would carry.
    await context.addCookies([
      { name: "pirate_picture_cookie_probe", value: "eligible", url: harness.canonicalOrigin, secure: true, sameSite: "None" },
    ]);
    const page = await context.newPage();
    const watcher = watchBrowser(page);
    await watcher.attachCspListener();
    await harness.publishFixtureSong();
    harness.setPictures(true);
    try {
      harness.clearRequests();
      await page.goto(`${harness.mirrorOrigin}/`);
      const row = page.locator(`[data-community-post="${harness.postId}"]`);
      const drawn = (image: import("@playwright/test").Locator) =>
        expect.poll(() => image.evaluate((node: HTMLImageElement) => node.complete && node.naturalWidth)).toBe(2);
      await expect(row).toContainText(harness.authorDisplayName);
      await drawn(page.locator("[data-community-banner] img"));
      await drawn(page.getByRole("img", { name: harness.communityName }).first());
      await drawn(row.locator("img[aria-hidden='true']"));
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
      await page.screenshot({ path: testInfo.outputPath(`pictures-${profile.label}.png`) });

      const pictures = harness.requests.filter((r) => /\/(avatar\.jpg|cover\.jpg|artwork)$/.test(r.pathname));
      expect([...new Set(pictures.map((r) => r.pathname))].sort()).toEqual([
        "/api/public/community/avatar.jpg",
        "/api/public/community/cover.jpg",
        `/api/public/posts/${harness.postId}/artwork`,
      ]);
      expect(pictures.every((r) => r.status === 200 && r.acao === "*" && r.acac === null && !r.hasCookie)).toBe(true);

      // The song's own page has the artwork and the community picture too.
      await page.goto(`${harness.mirrorOrigin}/#song-${harness.postId}`);
      await drawn(row.locator("img[aria-hidden='true']"));
      await drawn(page.getByRole("img", { name: harness.communityName }).filter({ visible: true }).first());

      // Pictures that do not load leave the page readable.
      await page.route(/\/(avatar\.jpg|cover\.jpg|artwork)$/, (route) => route.abort());
      await page.goto(`${harness.mirrorOrigin}/`);
      await page.reload();
      await expect(row).toContainText(harness.songTitle);
      await expect(page.locator("[data-community-banner] img")).toHaveCount(0);
      await expect(row.locator("img")).toHaveCount(0);

      const violations = await watcher.readViolations();
      expect(violations.pageErrors).toEqual([]);
      expect(violations.cspViolations).toEqual([]);
      (receipt.checks as Record<string, unknown>)[`pictures_${profile.label}`] = summarizeRequests(pictures);
    } finally {
      harness.setPictures(false);
      await context.close();
    }
  });
}

// The player is a file of its own. While it is late or missing, the row must
// stay readable and a tap where the player belongs must not leave the page.
const playerFiles = /\/app\/assets\/song-player-[^/]+\.js$/;

for (const view of ["feed", "song"] as const) {
  test(`a late or missing player file leaves the ${view} view usable`, async ({
    browser,
  }) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    const watcher = watchBrowser(page);
    await watcher.attachCspListener();
    await harness.publishFixtureSong();
    const address = `${harness.mirrorOrigin}/${view === "song" ? `#song-${harness.postId}` : ""}`;
    const row = page.locator(`[data-community-post="${harness.postId}"]`);
    const slot = row.locator("[data-player-slot]");
    const play = row.getByRole("button", { name: `Play ${harness.songTitle}` });
    const pause = row.getByRole("button", { name: `Pause ${harness.songTitle}` });
    const readable = async () => {
      await expect(row).toContainText(harness.songTitle);
      await expect(row.locator("a[data-action='open-canonical-song']")).toBeVisible();
    };
    const playsOnFirstTap = async () => {
      await play.click();
      await expect(pause).toBeVisible();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              [...document.querySelectorAll("audio")].filter(
                (audio) => !audio.paused && audio.currentTime > 0.15,
              ).length,
          ),
        )
        .toBe(1);
    };

    // Held back: the row is there, a tap does nothing, then Play works at once.
    let release = () => {};
    let held = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route(playerFiles, async (route) => {
      held++;
      await gate;
      await route.continue();
    });
    await page.goto(address);
    await readable();
    await expect.poll(() => held).toBeGreaterThan(0);
    await expect(slot.getByRole("button")).toHaveCount(0);
    const before = (await slot.boundingBox())!;
    await page.mouse.click(
      before.x + before.width / 2,
      before.y + before.height / 2,
    );
    await page.mouse.click(before.x + 22, before.y + 22);
    // A navigation would need a moment to show.
    await page.waitForTimeout(500);
    expect(page.url()).toBe(address);
    expect(await page.locator("audio").count()).toBe(0);
    release();
    await expect(play).toBeVisible();
    expect((await slot.boundingBox())!.height).toBe(before.height);
    await playsOnFirstTap();
    expect(page.url()).toBe(address);

    // Blocked for good: the row stays and says so. Try again loads the page anew.
    await page.unroute(playerFiles);
    await page.route(playerFiles, (route) => route.abort());
    await page.reload();
    await readable();
    await expect(slot).toContainText("Couldn’t load the player.");
    await expect(play).toHaveCount(0);
    await page.unroute(playerFiles);
    await slot.getByRole("button", { name: "Try again" }).click();
    await playsOnFirstTap();
    expect(page.url()).toBe(address);

    const violations = await watcher.readViolations();
    expect(violations.pageErrors).toEqual([]);
    expect(violations.cspViolations).toEqual([]);
    await context.close();
  });
}

// The real handler answers for the song and for songs that are not there. The
// long list is a stand-in: this chain holds one song. older-song-pages.test.ts
// checks the real pages.
test("a link opens a song older than the list, the list goes on at its end, and a withdrawn song says so", async ({
  browser,
}) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const watcher = watchBrowser(page);
  await watcher.attachCspListener();
  await harness.publishFixtureSong();
  const read = async (path: string) => (await context.request.get(harness.canonicalOrigin + path)).json();
  const real = await read(`/api/public/posts/${harness.postId}`);
  const idOf = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  const listed = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => {
    const postId = idOf(from + index + 1);
    return { ...real, manifest: { ...real.manifest, postId, title: `Later song ${from + index + 1}.` },
      audioUrl: `/api/public/posts/${postId}/audio`, postUrl: `/#song-${postId}` };
  });
  const open = { "access-control-allow-origin": "*" };
  const feed = await read("/api/feed");
  await page.route("**/api/feed", (route) =>
    route.fulfill({ headers: open, json: { ...feed, posts: listed(0, 100), older: idOf(100) } }));
  const pages: string[] = [];
  await page.route("**/api/public/songs?after=*", (route) => {
    const after = new URL(route.request().url()).searchParams.get("after")!, from = Number(BigInt(after));
    pages.push(after);
    return route.fulfill({ headers: open, json: { schema: "pirate.community-songs/1", communityId: harness.communityId,
      posts: from === 140 ? [real] : listed(from, from + 20), next: from === 140 ? null : idOf(from + 20) } });
  });

  // The link, and what it asked for.
  harness.clearRequests();
  await page.goto(`${harness.mirrorOrigin}/#song-${harness.postId}`);
  const song = page.locator(`[data-community-post="${harness.postId}"]`);
  await expect(song).toContainText(harness.songTitle);
  await expect(song).toContainText(harness.authorDisplayName);
  await expect(song).toContainText("Midnight brass across the floor");
  await expect(song.getByRole("button", { name: `Play ${harness.songTitle}` })).toBeVisible();
  const asked = harness.requests.filter((r) => r.pathname === `/api/public/posts/${harness.postId}`);
  expect(asked.map((r) => [r.status, r.acao, r.acac, r.hasCookie])).toEqual([[200, "*", null, false]]);
  expect(pages).toEqual([]);

  // The list goes on by itself, each song once, and ends.
  await page.evaluate(() => location.assign("#/"));
  const rows = page.locator("[data-community-post]");
  await expect(rows).toHaveCount(100);
  await expect(async () => {
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await expect(rows).toHaveCount(141, { timeout: 500 });
  }).toPass();
  expect(pages).toEqual([idOf(100), idOf(120), idOf(140)]);
  expect(new Set(await rows.evaluateAll((all) => all.map((row) => row.getAttribute("data-community-post")))).size).toBe(141);
  await expect(rows.last()).toContainText(harness.authorDisplayName);
  await expect(page.locator("[data-list-end]")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^More songs on/ })).toHaveCount(0);

  // Still in this list, and no longer at the community.
  const state = page.locator("[data-public-post-state]");
  await page.evaluate((id) => location.assign(`#song-${id}`), idOf(3));
  await expect(state).toHaveAttribute("data-public-post-state", "unavailable");
  await expect(page.getByRole("heading", { name: "This isn’t here" })).toBeVisible();

  // An older song that cannot be read just now is not called missing.
  await page.goto("about:blank");
  await page.goto(`${harness.mirrorOrigin}/`);
  await expect(rows).toHaveCount(100);
  harness.setFeedOutage(true);
  try {
    await page.evaluate((id) => location.assign(`#song-${id}`), harness.postId);
    await expect(state).toHaveAttribute("data-public-post-state", "error");
    await expect(page.getByRole("alert")).toContainText("Couldn’t load posts.");
  } finally {
    harness.setFeedOutage(false);
  }
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(song).toContainText(harness.songTitle);
  await expect(song.locator("a[data-action='open-canonical-song']")).toHaveAttribute(
    "href", appLink(`#song-${harness.postId}`),
  );

  const violations = await watcher.readViolations();
  expect(violations.pageErrors).toEqual([]);
  expect(violations.cspViolations).toEqual([]);
  await context.close();
});

// A published page stays as it is while the community goes on. This format is a
// stand-in for one that comes later; everything else is the real answer.
test("a link to a song in a later format leads to the community's own site", async ({ browser }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const watcher = watchBrowser(page);
  await watcher.attachCspListener();
  await harness.publishFixtureSong();
  const later = (song: { manifest: object }) => ({ ...song, manifest: { ...song.manifest, schema: "pirate.community-post/5" } });
  const read = async (path: string) => (await context.request.get(harness.canonicalOrigin + path)).json();
  const feed = await read("/api/feed"), song = await read(`/api/public/posts/${harness.postId}`);
  const headers = { "access-control-allow-origin": "*" };
  const onMirror = (route: import("@playwright/test").Route, json: object) =>
    route.request().headers().origin === harness.mirrorOrigin ? route.fulfill({ headers, json }) : route.continue();
  await page.route("**/api/feed", (route) => onMirror(route, { ...feed, posts: feed.posts.map(later) }));
  await page.route(`**/api/public/posts/${harness.postId}`, (route) => onMirror(route, later(song)));

  await page.goto(`${harness.mirrorOrigin}/#song-${harness.postId}`);
  await expect(page.locator("[data-public-post-state]")).toHaveAttribute("data-public-post-state", "elsewhere");
  await expect(page.getByRole("heading", { name: "Not available here" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await page.locator("main a[data-action='open-canonical-song']").click();
  await page.waitForURL((url) => url.href === appLink(`#song-${harness.postId}`));
  await expect(page.locator(`[data-community-post="${harness.postId}"]`)).toContainText(harness.songTitle);

  const violations = await watcher.readViolations();
  expect(violations.pageErrors).toEqual([]);
  expect(violations.cspViolations).toEqual([]);
  await context.close();
});

// Ways this can fail: nothing is said, it is said for every song left out, it
// stands in the wrong place, or a later page has no part in it. The lists are
// stand-ins made from the real song.
test("the list says once, where the newest one is missing, that songs were left out", async ({ browser }) => {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const watcher = watchBrowser(page);
  await watcher.attachCspListener();
  await harness.publishFixtureSong();
  const read = async (path: string) => (await context.request.get(harness.canonicalOrigin + path)).json();
  const feed = await read("/api/feed"), real = await read(`/api/public/posts/${harness.postId}`);
  const idOf = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  let later: number[] = [];
  const listed = (...numbers: number[]) => numbers.map((n) => ({
    ...real, audioUrl: `/api/public/posts/${idOf(n)}/audio`,
    manifest: { ...real.manifest, postId: idOf(n), schema: later.includes(n) ? "pirate.community-post/5" : real.manifest.schema },
  }));
  const headers = { "access-control-allow-origin": "*" };
  await page.route("**/api/feed", (route) =>
    route.fulfill({ headers, json: { ...feed, posts: listed(1, 2, 3, 4), older: idOf(4) } }));
  await page.route("**/api/public/songs?after=*", (route) => route.fulfill({ headers, json: {
    schema: "pirate.community-songs/1", communityId: harness.communityId, posts: listed(5, 6, 7), next: null } }));
  const more = page.getByRole("link", { name: `More songs on ${new URL(harness.canonicalOrigin).host}`, exact: true });
  const shown = async () => (await page.locator("main [data-community-post], main a[data-action='open-canonical-home']")
    .evaluateAll((all) => all.map((one) => one.getAttribute("data-community-post") ?? "more")))
    .map((id) => id === "more" ? id : Number(BigInt(id)));
  for (const [left, expected] of [
    [[3, 4, 6], [1, 2, "more", 5, 7]],
    [[1], ["more", 2, 3, 4, 5, 6, 7]],
    [[5, 7], [1, 2, 3, 4, "more", 6]],
    [[1, 2, 3, 4, 5, 6, 7], ["more"]],
    [[], [1, 2, 3, 4, 5, 6, 7]],
  ] as [number[], (number | "more")[]][]) {
    later = left;
    await page.goto("about:blank");
    await page.goto(`${harness.mirrorOrigin}/`);
    await expect(page.getByText("Loading community…")).toHaveCount(0);
    await expect(page.locator("main [data-community-post], main a[data-action='open-canonical-home']").first()).toBeVisible();
    await expect(async () => {
      await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await expect(page.locator("[data-list-end]")).toHaveCount(0, { timeout: 500 });
    }).toPass();
    expect(await shown(), `left out: ${left}`).toEqual(expected);
    if (left.length) await expect(more).toHaveAttribute("href", appLink("#/"));
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);

  const violations = await watcher.readViolations();
  expect(violations.pageErrors).toEqual([]);
  expect(violations.cspViolations).toEqual([]);
  await context.close();
});

test("a phone can install the community from its own site, and the ENS page offers no install", async () => {
  // Only the full browser checks installability. The headless shell reports no errors for any page.
  const browser = await chromium.launch({ channel: "chromium" });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(`${harness.canonicalOrigin}/`);
  // Chromium's own reading of the page: the CSP, the content type and the JSON.
  const devtools = await context.newCDPSession(page);
  const app = await devtools.send("Page.getAppManifest");
  expect(app.url).toBe(`${harness.canonicalOrigin}/api/public/community/app.webmanifest`);
  expect(app.errors).toEqual([]);
  const manifest = JSON.parse(app.data!);
  const community = await page.evaluate(async () => (await fetch("/api/public/community")).json());
  expect(manifest).toMatchObject({ name: community.name, start_url: "/", scope: "/", display: "standalone" });
  // Every test context is a private window, the one thing left to refuse.
  expect((await devtools.send("Page.getInstallabilityErrors")).installabilityErrors.map((error) => error.errorId))
    .toEqual(["in-incognito"]);

  const apple = await page.locator('link[rel="apple-touch-icon"]').getAttribute("href");
  const icons = [...manifest.icons, { src: apple, sizes: "180x180", type: "image/png" }];
  expect(icons.map((icon) => `${icon.sizes} ${icon.purpose}`)).toEqual([
    "192x192 any", "512x512 any", "512x512 maskable", "180x180 undefined",
  ]);
  for (const icon of icons) {
    const shown = await page.evaluate(async (src) => {
      const response = await fetch(src);
      const image = await createImageBitmap(await response.blob());
      return { status: response.status, type: response.headers.get("content-type"), sizes: `${image.width}x${image.height}` };
    }, icon.src);
    expect(shown).toEqual({ status: 200, type: icon.type, sizes: icon.sizes });
  }

  await page.goto(`${harness.mirrorOrigin}/`);
  await expect(page.locator('link[rel="manifest"], link[rel="apple-touch-icon"]')).toHaveCount(0);
  await browser.close();
});
