// Explicit HTTP/browser fixtures against the actual built default App.
// Actual SDK/Penpal cases below retain the real pinned transport unchanged.
// No cryptography/D1/provider/device/publication/release acceptance is claimed.
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { serveStudy } from "./study-fixture.ts";
import {
  origin,
  communityId,
  ownerAuthorId,
  catalogAudioPath,
  catalogPostId,
  policy,
  serveCommunity as serve,
  createLiveFixtureStore,
} from "./community-fixture.ts";
import {
  chooseRelease,
  retainedRelease,
  readyStudy,
  noHorizontalOverflow,
} from "./community-controls.ts";

test("Web2 owner can open the composer with membership disabled and no join or name requests", async ({page}) => {
  const state = await serve(page, true, false, true, "strict-origin", {membership: false, joined: false, liveHost: false});
  await page.goto(origin + "/#/join");
  await expect(page.getByRole("heading", {name: "Browser Fixture Community"})).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const post = page.getByRole("button", {name: "Post", exact: true});
  await expect(post).toBeEnabled();
  await post.click();
  const composer = page.getByRole("main", {name: "Create a post", exact: true});
  await expect(composer).toBeVisible();
  await expect(composer.locator('input[aria-label="Upload audio"]')).toHaveCount(1);
  expect(state.events.filter(event => event.path === "/api/community/join" || event.path.startsWith("/api/member-name"))).toEqual([]);
  await page.screenshot({path: test.info().outputPath("web2-owner-composer.png"), fullPage: true});
  await test.info().attach("membership-disabled-requests", {body: JSON.stringify(state.events, null, 2), contentType: "application/json"});
});

test("a community that posts songs and videos but no text offers those without calling posting unavailable", async ({ page }) => {
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.setViewportSize(viewport);
    await serve(page, true, false, true, "strict-origin", { membership: false, joined: false });
    await page.route(`${origin}/api/capabilities`, (route) => route.fulfill({
      json: {
        schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false, upload: true,
        publication: true, policyVersion: policy, rewards: false, study: false, membership: false, publicVideo: true,
      },
    }));
    await page.route(`${origin}/api/media/**`, (route) =>
      route.fulfill({ status: 503, json: { error: "media_unavailable" } }));
    await page.goto(origin + "/#/");
    await page.getByRole("button", { name: "Post", exact: true }).click();
    const composer = page.getByRole("main", { name: "Create a post", exact: true });
    await expect(composer.getByRole("button", { name: "Post a song", exact: true })).toBeVisible();
    await expect(composer.getByRole("button", { name: "Post a video", exact: true })).toBeVisible();
    await expect(page.getByText("Not available here.")).toHaveCount(0);
    // A computer is on the song form already, with the kinds above it.
    const phone = viewport.width < 768;
    await composer.getByLabel(phone ? "Choose a song file" : "Upload audio").setInputFiles({
      name: "harbor.mp3", mimeType: "audio/mpeg", buffer: Buffer.from([0xff, 0xfb, 0x90, 0x64]),
    });
    await expect(composer.locator("#song-track-title")).toHaveValue("harbor");
    await expect(composer.getByRole("button", { name: "Post a song", exact: true })).toHaveCount(phone ? 0 : 1);
    if (!phone) {
      const kinds = composer.getByRole("group", { name: "Kind of post", exact: true });
      await expect(kinds.getByRole("button", { name: "Post a song", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(composer.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      await noHorizontalOverflow(page);
    }
    await page.screenshot({ path: test.info().outputPath(`new-post-${viewport.width}.png`), fullPage: true });
    await page.goto("about:blank");
  }
});

test("phone Live uses the full composer viewport", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      canvas.getContext("2d")?.fillRect(0, 0, 16, 16);
      return canvas.captureStream(1);
    };
  });
  await serve(page, true, false, true, "strict-origin", {
    membership: false,
    joined: false,
  });
  await page.goto(origin + "/#/join");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  const composer = page.getByRole("main", { name: "Create a post", exact: true });
  await expect(composer).toBeVisible();
  expect(await composer.boundingBox()).toMatchObject({ x: 16, width: 358 });
  await page.getByRole("button", { name: "Live", exact: true }).click();
  const full = { x: 0, y: 0, width: 390, height: 844 };
  const naming = page.locator("[data-live-title]");
  await expect(naming).toBeVisible();
  expect(await naming.boundingBox()).toMatchObject(full);
  await page.getByLabel("Live title").fill("Phone live");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const live = page.locator("[data-live-broadcast]");
  await expect(live).toBeVisible();
  expect(await live.boundingBox()).toMatchObject(full);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(844);
  await page.screenshot({
    path: test.info().outputPath("live-mobile-full-viewport.png"),
    fullPage: true,
  });
});

test("a publisher who is not the designated host sees no Live", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, true, false, true, "strict-origin", { membership: false, liveHost: false });
  await page.goto(origin + "/#/");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect(page.getByRole("main", { name: "Create a post", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Live", exact: true })).toHaveCount(0);
});

test("a designated host who is not the publisher gets a Live-only post form with no payment step", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 16;
      canvas.height = 16;
      canvas.getContext("2d")?.fillRect(0, 0, 16, 16);
      return canvas.captureStream(1);
    };
  });
  await serve(page, true, false, false, "strict-origin", { membership: false, liveHost: true });
  await page.goto(origin + "/#/");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
  await page.getByLabel("Live title").fill("Host only live");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page.locator("[data-live-broadcast]")).toContainText("Host only live");
  await expect(page.getByRole("button", { name: "Go live", exact: true })).toBeEnabled();
  await expect(page.getByText(/payment|xBZZ/i)).toHaveCount(0);
});

test("owner broadcasts, signed-out viewer watches live, and the same post becomes the replay", async ({ page, browser }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1280, height: 900 });
  const timings = new Map<string, string | undefined>();
  page.on("request", (request) => {
    const segment = /\/file\/(segment-\d+\.m4s)$/.exec(new URL(request.url()).pathname);
    if (segment) timings.set(segment[1]!, request.headers()["x-live-segment-timing"]);
  });
  const liveStore = createLiveFixtureStore();
  await serve(page, true, false, true, "strict-origin", {
    membership: false,
    joined: false,
    liveStore,
  });
  await page.goto(origin + "/#/join");
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await page.getByRole("button", { name: "Live", exact: true }).click();
  await page.getByLabel("Live title").fill("Browser integration live");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  const host = page.locator("[data-live-broadcast]");
  await expect(host).toBeVisible();
  await page.getByRole("button", { name: "Go live", exact: true }).click();
  await expect(page.locator("[data-live-broadcasting]")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => {
    const broadcast = [...liveStore.broadcasts.values()][0];
    return broadcast ? [...broadcast.files.keys()] : [];
  }, { timeout: 15_000 }).toEqual(expect.arrayContaining([
    "master.m3u8",
    "live.m3u8",
    "init.m4s",
    "segment-1.m4s",
  ]));
  const broadcast = [...liveStore.broadcasts.values()][0]!;
  const postUrl = `${origin}/posts/fixture-live-${broadcast.postId.slice(2, 10)}/`;

  const viewerContext = await browser.newContext();
  const viewer = await viewerContext.newPage();
  const liveMediaResponses: Array<{ path: string; status: number; atMs: number }> = [];
  viewer.on("response", response => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/public/live/"))
      liveMediaResponses.push({ path: url.pathname, status: response.status(), atMs: Date.now() });
  });
  await serve(viewer, false, false, false, "strict-origin", {
    membership: false,
    liveStore,
  });
  // People also type or shorten the address: without its last slash it is the same page.
  await viewer.goto(postUrl.slice(0, -1));
  await expect(viewer.locator("[data-live-watch]")).toBeVisible();
  await viewer.goto(postUrl);
  await expect(viewer.locator("[data-live-watch]")).toBeVisible();
  const playbackDiagnostics = async () => ({
    measurements: await viewer.evaluate(() =>
      (window as unknown as { __pirateLiveMeasurements?: unknown }).__pirateLiveMeasurements
    ).catch((error: unknown) => ({ evaluationError: error instanceof Error ? error.message : String(error) })),
    video: await viewer.locator("video").evaluate((node: HTMLVideoElement) => ({
      readyState: node.readyState,
      networkState: node.networkState,
      paused: node.paused,
      ended: node.ended,
      currentTime: node.currentTime,
      duration: node.duration,
      autoplay: node.autoplay,
      muted: node.muted,
      videoWidth: node.videoWidth,
      videoHeight: node.videoHeight,
      decodedFrames: node.getVideoPlaybackQuality().totalVideoFrames,
      droppedFrames: node.getVideoPlaybackQuality().droppedVideoFrames,
      error: node.error ? { code: node.error.code, message: node.error.message } : null,
      buffered: Array.from({ length: node.buffered.length }, (_, index) => ({
        start: node.buffered.start(index), end: node.buffered.end(index),
      })),
    })).catch((error: unknown) => ({ evaluationError: error instanceof Error ? error.message : String(error) })),
    liveMediaResponses,
    fixtureFiles: [...broadcast.files.entries()].map(([path, body]) => ({
      path,
      byteLength: body.byteLength,
      sha256: createHash("sha256").update(body).digest("hex"),
      ...(path.endsWith(".m3u8") ? { text: body.toString("utf8") } : { firstBytesHex: body.subarray(0, 32).toString("hex") }),
    })),
  });
  try {
    await expect.poll(async () => viewer.evaluate(() =>
      (window as unknown as { __pirateLiveMeasurements?: { firstPictureMs?: number } })
        .__pirateLiveMeasurements?.firstPictureMs
    ), { timeout: 20_000 }).toBeGreaterThan(0);
  } catch (error) {
    const diagnostics = await playbackDiagnostics();
    await writeFile(test.info().outputPath("live-first-picture-diagnostics.json"), JSON.stringify(diagnostics, null, 2));
    await test.info().attach("live-first-picture-diagnostics", {
      body: JSON.stringify(diagnostics, null, 2),
      contentType: "application/json",
    });
    throw error;
  }
  await expect.poll(async () => viewer.evaluate(() =>
    (window as unknown as { __pirateLiveMeasurements?: { cameraDelayMs?: number } })
      .__pirateLiveMeasurements?.cameraDelayMs
  ), { timeout: 10_000 }).toBeGreaterThan(0);
  const liveMeasurement = await viewer.evaluate(() =>
    (window as unknown as { __pirateLiveMeasurements?: unknown }).__pirateLiveMeasurements
  );
  await expect(viewer.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "End live", exact: true }).click();
  await page.getByRole("dialog", { name: "End live?" }).getByRole("button", { name: "End live", exact: true }).click();
  await expect(page.locator("[data-live-ended]")).toBeVisible({ timeout: 15_000 });
  expect(broadcast.state).toBe("ended");
  const finalPlaylist = broadcast.files.get("live.m3u8")?.toString("utf8") ?? "";
  const entries = [...finalPlaylist.matchAll(/#EXTINF:([0-9.]+),\n#EXT-X-PROGRAM-DATE-TIME:([^\n]+)\n(segment-\d+\.m4s)/g)];
  expect(entries.length).toBeGreaterThan(0);
  expect(timings.size).toBe(entries.length);
  for (const entry of entries) expect(timings.get(entry[3]!)).toBe(entry[1] + "," + entry[2]);
  expect(finalPlaylist).toContain("#EXT-X-ENDLIST");

  await expect(viewer.locator("[data-live-watch]")).toHaveAttribute("data-live-broadcast-state", "ended", { timeout: 5_000 });
  await viewer.reload();
  await expect(viewer.locator("[data-live-watch]")).toHaveAttribute("data-live-broadcast-state", "ended");
  await expect.poll(async () => viewer.evaluate(() =>
    (window as unknown as { __pirateLiveMeasurements?: { firstPictureMs?: number } })
      .__pirateLiveMeasurements?.firstPictureMs
  ), { timeout: 20_000 }).toBeGreaterThan(0);
  const replayVideo = viewer.locator("video");
  await replayVideo.evaluate((element: HTMLVideoElement) => element.pause());
  const pausedAt = await replayVideo.evaluate((element: HTMLVideoElement) => element.currentTime);
  await viewer.waitForTimeout(400);
  expect(await replayVideo.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  expect(Math.abs(await replayVideo.evaluate((element: HTMLVideoElement) => element.currentTime) - pausedAt)).toBeLessThan(0.05);
  const pausedSeekTarget = await replayVideo.evaluate((element: HTMLVideoElement) =>
    Math.min(element.duration - 0.1, element.currentTime + Math.min(1, Math.max(0.25, element.duration / 3)))
  );
  await replayVideo.evaluate((element: HTMLVideoElement, target: number) => {
    element.currentTime = target;
  }, pausedSeekTarget);
  await viewer.waitForTimeout(400);
  expect(await replayVideo.evaluate((element: HTMLVideoElement) => element.paused)).toBe(true);
  expect(Math.abs(await replayVideo.evaluate((element: HTMLVideoElement) => element.currentTime) - pausedSeekTarget)).toBeLessThan(0.1);
  await replayVideo.evaluate((element: HTMLVideoElement) => void element.play());
  await expect.poll(async () => replayVideo.evaluate((element: HTMLVideoElement) => element.paused)).toBe(false);
  const replayMeasurement = await viewer.evaluate(() =>
    (window as unknown as { __pirateLiveMeasurements?: unknown }).__pirateLiveMeasurements
  );
  const receipt = {
    postUrl,
    playbackDiagnostics: await playbackDiagnostics(),
    liveMeasurement,
    replayMeasurement,
    files: [...broadcast.files.entries()].map(([path, body]) => ({ path, bytes: body.byteLength })),
    finalPlaylist,
  };
  const receiptPath = test.info().outputPath("live-broadcast-journey.json");
  await writeFile(receiptPath, JSON.stringify(receipt, null, 2));
  await test.info().attach("live-broadcast-journey", {
    body: JSON.stringify(receipt, null, 2),
    contentType: "application/json",
  });
  await viewer.screenshot({ path: test.info().outputPath("live-replay.png"), fullPage: true });
  await viewerContext.close();
});

test("fresh anonymous browser loads the real client, offers sign-in and preserves the empty feed on reload", async ({
  page,
}) => {
  await serve(page);
  await page.goto(origin);
  await expect(
    page.getByRole("heading", { name: "Browser Fixture Community" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByText("No songs yet", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Connect creator wallet" }),
  ).toHaveCount(0);
  await expect(
    page.locator(`iframe[src^="https://account.megaeth.com"]`),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByText("No songs yet", { exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: test.info().outputPath("community-client.png"),
    fullPage: true,
  });
});

test("an existing session can sign out after a reload during a directory outage", async ({
  page,
}) => {
  await serve(page, true, true);
  await page.goto(origin + "/#/account");
  await expect(
    page.getByRole("heading", { name: "Couldn’t load your profile" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeEnabled();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Signed out." }),
  ).toHaveText("Signed out.");
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
});

test("a signed-in learner sees no creator setup or release controls, even on the old wallet return path", async ({
  page,
}) => {
  const state = await serve(page, true);
  await page.goto(
    `${origin}/creator/complete?connection=aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa&state=${"s".repeat(43)}`,
  );
  await expect(page.locator("[data-community-page]")).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Main navigation" })
      .getByRole("link", { name: "Profile", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Release a song" }),
  ).toHaveCount(0);
  await expect(page.locator("#song-track-title")).toHaveCount(0);
  await expect(page.getByText(/creator wallet/i)).toHaveCount(0);
  await expect(page.getByText(/royalt/i)).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Release a song" }),
  ).toHaveCount(0);
  expect(state.creatorCalls()).toBe(0);
});

test("saved binary and release intent survive an interrupted upload and reload; held/rejected jobs cannot publish", async ({
  page,
}) => {
  const state = await serve(page, true, false, true, "strict-origin", { liveHost: false });
  await page.goto(origin + "/#/publish");
  const composer = page.getByRole("main", {
    name: "Create a post",
    exact: true,
  });
  await expect(
    composer.locator('input[aria-label="Upload audio"]'),
  ).toHaveCount(1);
  await expect(page.getByText(/creator wallet/i)).toHaveCount(0);
  await expect(page.getByText(/royalt/i)).toHaveCount(0);
  await chooseRelease(
    page,
    "Browser saved song",
    "saved-song.mp3",
    "A saved lyric line",
  );
  await composer.getByRole("button", { name: "Post", exact: true }).click();
  await expect(composer.getByRole("alert")).toBeVisible();
  expect(state.reservations()).toBe(1);
  expect(state.storedUploads()).toBe(1);
  expect(state.uploadCalls()).toBe(1);
  const original = await retainedRelease(page, state.accountId);
  expect(original).toBeTruthy();
  expect(original!.pending).toBe("audio");
  expect(original!.forbiddenCredentials).toBe(false);
  expect(original!.accountId).toBe(state.accountId);
  expect(original!.accountId).not.toBe(ownerAuthorId);
  expect(original!.communityId).toBe(communityId);
  expect(original!.authorId).toBe(ownerAuthorId);
  expect(original!.body.title).toBe("Browser saved song");
  expect(original!.body.lyrics).toBe("A saved lyric line");
  expect(original!.bodyDigest).toBe(original!.measuredBodyDigest);
  expect(original!.requestId).toBe(state.reservationRequests[0].key);
  expect(original!.bodyDigest).toBe(state.reservationRequests[0].digest);
  expect(JSON.stringify(original!.body)).toBe(
    state.reservationRequests[0].rawBody,
  );
  expect(original!.files).toHaveLength(3);
  for (const file of original!.files) {
    expect(file.nativeFile).toBe(true);
    expect(file.type).toBe("audio/mpeg");
    expect(file.sha256).toBe(
      original!.hashes[file.slot as "audio" | "instrumental" | "vocals"],
    );
  }
  await expect(
    page.getByRole("button", { name: "Edit song", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Post another song", exact: true }),
  ).toHaveCount(0);
  const writesBeforeReload = state.events.filter(
    (event) => event.method !== "GET",
  ).length;
  await page.reload();
  await expect(
    composer.getByRole("button", { name: "Post", exact: true }),
  ).toBeEnabled();
  await expect(composer.getByRole("checkbox")).toHaveCount(0);
  await expect(
    composer.getByRole("radio", { name: /^(General|18\+)$/ }),
  ).toHaveCount(0);
  expect(original!.body.rating).toBe("general");
  const restored = await retainedRelease(page, state.accountId);
  expect(restored!.requestId).toBe(original!.requestId);
  expect(restored!.body).toEqual(original!.body);
  expect(restored!.bodyDigest).toBe(original!.bodyDigest);
  expect(restored!.files).toEqual(original!.files);
  expect(restored!.hashes).toEqual(original!.hashes);
  expect(state.events.filter((event) => event.method !== "GET")).toHaveLength(
    writesBeforeReload,
  );
  expect(state.reservations()).toBe(1);
  expect(state.storedUploads()).toBe(1);
  // The current source reconciles the committed master via GET. It must not
  // repeat the older form's second PUT merely to preserve its obsolete count.
  expect(state.uploadCalls()).toBe(1);
  expect(state.counts.seals).toBe(0); // Saved audio is not a Post receipt.
  await composer.getByRole("button", { name: "Post", exact: true }).click();
  await expect(
    page.locator('[data-posted-song-status="processing"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Posting your song", exact: true }),
  ).toBeVisible();
  expect(state.reservations()).toBe(1);
  expect(state.storedUploads()).toBe(1);
  expect(state.uploadCalls()).toBe(1);
  expect(state.counts.stems).toBe(2);
  expect(state.counts.seals).toBe(1);
  const accepted = await retainedRelease(page, state.accountId);
  expect(accepted!.requestId).toBe(original!.requestId);
  expect(accepted!.bodyDigest).toBe(original!.bodyDigest);
  expect(accepted!.files).toEqual(original!.files);
  expect(accepted!.submissionId).toBe(state.releases()[0].submissionId);
  expect(accepted!.jobId).toBe(state.releases()[0].jobId);
  state.phase("uncertain");
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="reconciling"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Edit song", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Post another song", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Posting your song", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /check|resume/i })).toHaveCount(0);
  // The server continues the paused job; the page follows without a command.
  state.phase("publication");
  await expect
    .poll(
      async () => (await retainedRelease(page, state.accountId))?.job?.phase,
      { timeout: 8000 },
    )
    .toBe("publication");
  await expect(
    page.locator('[data-posted-song-status="processing"]'),
  ).toBeVisible();
  state.phase("held");
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="processing_failed"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "This song is on hold", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("It hasn’t been posted.", { exact: true }),
  ).toBeVisible();
  expect((await retainedRelease(page, state.accountId))!.job!.errorCode).toBe(
    "fixture_held",
  );
  // A reason nobody listed: the same song is not offered a second time.
  await expect(
    page.getByRole("button", { name: "Edit song", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Post another song", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Check again", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "View song", exact: true }),
  ).toHaveCount(0);
  state.phase("failed", "recognition_music_match");
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="processing_failed"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Couldn’t post this song",
      exact: true,
    }),
  ).toBeVisible();
  expect((await retainedRelease(page, state.accountId))!.job!.errorCode).toBe(
    "recognition_music_match",
  );
  await expect(
    page.getByRole("button", { name: "Check again", exact: true }),
  ).toHaveCount(0);
  expect(state.reservations()).toBe(1);
  expect(state.counts.resumes).toBe(0);
  await page
    .getByRole("button", { name: "Edit song", exact: true })
    .click();
  await expect(page.locator("#song-track-title")).toBeEditable();
  // The form is kept for a reload, under a new request and with nothing sent.
  await expect
    .poll(async () => (await retainedRelease(page, state.accountId))?.submissionId)
    .toBeUndefined();
  const editing = await retainedRelease(page, state.accountId);
  expect(editing!.requestId).not.toBe(original!.requestId);
  expect(editing!.files).toEqual(original!.files);
  await page.reload();
  await expect(page.locator("#song-track-title")).toHaveValue("Browser saved song");
  await expect(page.locator("#song-track-title")).toBeEditable();
  expect(state.reservations()).toBe(1);
  await chooseRelease(
    page,
    "Corrected browser song",
    "corrected.mp3",
    "A corrected saved lyric line",
  );
  await expect(
    composer.getByRole("button", { name: "Post", exact: true }),
  ).toBeEnabled();
  await composer.getByRole("button", { name: "Post", exact: true }).click();
  await expect(
    page.locator('[data-posted-song-status="processing"]'),
  ).toBeVisible();
  expect(state.reservations()).toBe(2);
  expect(state.storedUploads()).toBe(2);
  expect(state.uploadCalls()).toBe(2);
  expect(state.counts.seals).toBe(2);
  const next = await retainedRelease(page, state.accountId);
  expect(next!.requestId).not.toBe(original!.requestId);
  expect(next!.bodyDigest).not.toBe(original!.bodyDigest);
  expect(next!.jobId).not.toBe(accepted!.jobId);
  expect(next!.body.title).toBe("Corrected browser song");
  // Original source status owns the current job, rather than the old form's
  // terminal-history table. The earlier rejection remains in owned server facts.
  const owned = await page.evaluate(async () =>
    (
      await fetch("/api/uploads", {
        credentials: "same-origin",
        cache: "no-store",
      })
    ).json(),
  );
  expect(
    owned.uploads.find(
      (row: { submissionId: string }) =>
        row.submissionId === accepted!.submissionId,
    ).state,
  ).toBe("failed");
  expect(state.releases()[0].phase).toBe("failed");
  state.phase("published");
  state.publishedFacts(false);
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="reconciling"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Posted", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "View song", exact: true }),
  ).toHaveCount(0);
  state.publishedFacts(true);
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="published"]'),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Posted", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "View song", exact: true }),
  ).toHaveAttribute("href", `/#song-${next!.postId}`);
  expect(state.counts.proofs).toBeGreaterThan(0);
  expect(
    state.feed().posts.find((row) => row.manifest.postId === next!.postId)
      ?.manifest.title,
  ).toBe(next!.body.title);
  await expect(
    page.getByRole("button", { name: "Post another song", exact: true }),
  ).toHaveCount(0);
  // Leaving the posted song clears it, and the next form is empty.
  await page.getByRole("button", { name: "Close song status", exact: true }).click();
  await expect.poll(() => retainedRelease(page, state.accountId)).toBeNull();
  await page.goto(origin + "/#/publish");
  await page.reload();
  await expect(page.locator("#song-track-title")).toBeEditable();
  await expect(page.locator("#song-track-title")).toHaveValue("");
  await expect(page.getByText(/regist/i)).toHaveCount(0);
  expect(state.creatorCalls()).toBe(0);
  expect(state.reservations()).toBe(2);
  expect(state.counts.resumes).toBe(0);
  await page.screenshot({
    path: test.info().outputPath("upload-recovery.png"),
    fullPage: true,
  });
});

test("a song lost to changed settings is edited after a reload and published with the same three files", async ({
  page,
}) => {
  // A live host comes back to New post after a reload, so this one is not live.
  const state = await serve(page, true, false, true, "strict-origin", { loseMasterAck: false, liveHost: false });
  await page.goto(origin + "/#/publish");
  const composer = page.getByRole("main", { name: "Create a post", exact: true });
  const post = composer.getByRole("button", { name: "Post", exact: true });
  const processing = page.locator('[data-posted-song-status="processing"]');
  await chooseRelease(page, "Lost to a change", "lost-song.mp3", "A kept line");
  await post.click();
  await expect(processing).toBeVisible();

  state.phase("failed", "publication_configuration_outdated");
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="processing_failed"]'),
  ).toBeVisible();
  await expect(
    page.getByText("The community’s settings changed.", { exact: true }),
  ).toBeVisible();
  // The three files now come out of the browser's storage.
  await page.getByRole("button", { name: "Edit song", exact: true }).click();
  await expect(page.locator("#song-track-title")).toHaveValue("Lost to a change");
  await expect(page.locator("#song-lyrics")).toHaveValue("A kept line");
  await post.click();
  await expect(processing).toBeVisible();

  const releases = state.releases();
  expect(releases).toHaveLength(2);
  const [first, second] = releases;
  const sent = (release: (typeof releases)[number]) => [
    release.audioSha256,
    ...release.stems.map((stem) => `${stem.slot} ${stem.sha256}`).sort(),
  ];
  expect(second!.key).not.toBe(first!.key);
  expect(sent(first!)).toHaveLength(3);
  expect(sent(second!)).toEqual(sent(first!));
  expect(state.counts.seals).toBe(2);

  state.phase("published");
  state.publishedFacts(true);
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="published"]'),
  ).toBeVisible();
  expect(state.releases().filter((release) => release.phase === "published")).toHaveLength(1);
  expect(state.releases()).toHaveLength(2);
});

test("a saved song whose upload has expired keeps everything, and one press of Post uploads it again and publishes", async ({
  page,
}) => {
  // The first Post stores the audio and loses the answer, so an upload is left unfinished.
  const state = await serve(page, true, false, true, "strict-origin", { liveHost: false });
  await page.goto(origin + "/#/publish");
  const composer = page.getByRole("main", { name: "Create a post", exact: true });
  const post = composer.getByRole("button", { name: "Post", exact: true });
  await chooseRelease(page, "Kept song", "kept-song.mp3", "A kept line");
  await post.click();
  await expect(composer.getByRole("alert")).toBeVisible();
  const saved = await retainedRelease(page, state.accountId);
  expect(saved!.submissionId).toBe(state.releases()[0].submissionId);

  // More than a week later the server has cleared the upload away.
  state.expireUpload();
  await page.reload();
  await expect
    .poll(async () => (await retainedRelease(page, state.accountId))?.submissionId)
    .toBeUndefined();
  await expect(composer.getByRole("button", { name: "Edit song", exact: true })).toBeVisible();
  await expect(composer.getByRole("alert")).toHaveCount(0);
  await expect(page.locator("#song-track-title")).toHaveValue("Kept song");
  await expect(page.locator("#song-lyrics")).toHaveValue("A kept line");
  const kept = await retainedRelease(page, state.accountId);
  expect(kept!.requestId).toBe(saved!.requestId);
  expect(kept!.body).toEqual(saved!.body);
  expect(kept!.files).toEqual(saved!.files);
  expect(state.reservationRequests).toHaveLength(1);

  await post.click();
  await expect(
    page.locator('[data-posted-song-status="processing"]'),
  ).toBeVisible();
  expect(state.reservationRequests).toHaveLength(2);
  expect(state.reservationRequests[1]).toEqual(state.reservationRequests[0]);
  expect(state.reservations()).toBe(1);
  expect(state.storedUploads()).toBe(2);
  expect(state.counts.seals).toBe(1);
  state.phase("published");
  state.publishedFacts(true);
  await page.reload();
  await expect(
    page.locator('[data-posted-song-status="published"]'),
  ).toBeVisible();
  expect(state.reservationRequests).toHaveLength(2);
});

test("desktop uses reference sidebar and community-owned chrome; profile/settings routes stay separate", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await serve(page, true, false, true, "strict-origin", {
    songs: true,
    joined: true,
  });
  await page.goto(origin);
  const nav = page.getByRole("navigation", {
    name: "Main navigation",
    exact: true,
  });
  await expect(nav).toBeVisible();
  for (const label of [
    "For You",
    "Your songs",
    "Wallet",
    "Notifications",
    "Profile",
  ]) {
    await expect(nav.getByRole("link", { name: label, exact: true })).toBeVisible();
  }
  await expect(
    nav.getByRole("heading", { name: "Communities", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open navigation", exact: true }),
  ).toHaveCount(0);
  await expect(
    nav.getByRole("link", { name: "Create", exact: true }),
  ).toHaveCount(0);
  await expect(
    nav.getByRole("link", { name: "Release a song", exact: true }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("group", { name: "Community actions", exact: true })
      .getByRole("button", { name: "Post", exact: true }),
  ).toBeVisible();
  const tabs = page.locator("[data-community-tabs]");
  await expect(
    tabs.getByRole("button", { name: "Feed", exact: true }),
  ).toBeVisible();
  await tabs.getByRole("button", { name: "Songs", exact: true }).click();
  await expect(page.locator("[data-community-post]")).toHaveCount(1);
  await nav.getByRole("link", { name: "Your songs", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Your songs", exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-route-path="/songs"]').getByRole("listitem")).toHaveCount(1);
  await expect(page.getByText(/coming soon/)).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole("heading", { name: "Your songs", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#app-content")).toBeFocused();
  expect(new URL(page.url()).hash).toBe("#/songs");
  await nav.getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Notifications", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Nothing yet", { exact: true }),
  ).toBeVisible();
  await nav.getByRole("link", { name: "Profile", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Fixture member", exact: true }),
  ).toBeVisible();
  await expect(page.locator("[data-profile-layout]")).toBeVisible();
  // Real owner/profile and an explicitly empty current catalogue for this author.
  await expect(page.locator("[data-profile-activity]")).toBeVisible();
  await expect(
    page.getByText("No posts yet", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/followers|following/i)).toHaveCount(0);
  // Edit opens a page of its own, and its cross leads back to the profile.
  await page.getByRole("link", { name: "Edit", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Edit profile", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("[data-profile-layout]")).toBeVisible();
  await page.getByRole("button", { name: "More profile options", exact: true }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeEnabled();
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Fixture member", exact: true }),
  ).toBeVisible();
  await expect(page.locator("[data-profile-layout]")).toBeVisible();
  await page.goto(origin + "/#/unknown");
  await expect(
    page.getByRole("heading", { name: "This isn’t here" }),
  ).toBeVisible();
});

test("reference PostCard owns the compact SongPlayer and post detail owns its activity links", async ({
  page,
}) => {
  const state = await serve(page, false, false, false, "strict-origin", {
    songs: true,
  });
  await page.goto(origin);
  const card = page.locator("[data-community-post]").first();
  // No public label: the author reads as "User" plus six characters from
  // catalogAuthorId (pinned literal from shell/fallback-name.ts).
  await expect(card.getByText("User N3EXAQ", { exact: true })).toBeVisible();
  await expect(card.getByText("Unknown author", { exact: true })).toHaveCount(0);
  await expect(card).not.toContainText("0x" + "4".repeat(64));
  const play = card.getByRole("button", {
    name: "Play Published fixture song",
    exact: true,
  });
  await expect(play).toBeVisible();
  await expect(card.locator("audio")).toHaveCount(1);
  await expect(card.locator("audio")).not.toHaveAttribute("src", /.+/);
  expect(
    await card.locator("audio").evaluate((audio: HTMLAudioElement) => ({
      paused: audio.paused,
      time: audio.currentTime,
      source: audio.currentSrc,
    })),
  ).toEqual({ paused: true, time: 0, source: "" });
  expect(state.audioRequests()).toBe(0);
  expect(
    state.events.filter(
      (event) =>
        event.path.startsWith("/api/") &&
        /grant|playback-access/.test(event.path),
    ),
  ).toHaveLength(0);
  await expect(card.locator("[data-song-player]")).toHaveAttribute(
    "data-song-player",
    "0x" + "3".repeat(64),
  );
  await play.click();
  const audio = card.getByLabel("Audio for Published fixture song", {
    exact: true,
  });
  await expect(audio).toHaveAttribute("src", origin + catalogAudioPath);
  await expect
    .poll(() =>
      audio.evaluate((element: HTMLAudioElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
  await card
    .getByRole("link", { name: "Published fixture song", exact: true })
    .click();
  await page.reload();
  await expect(page.locator("[data-public-post-state=content]")).toBeVisible();
  expect(state.audioRequests()).toBeGreaterThan(0);
  const detailAudio = page
    .locator("[data-public-post-state=content]")
    .getByLabel("Audio for Published fixture song", { exact: true });
  await expect(detailAudio).not.toHaveAttribute("src", /.+/);
  expect(
    await detailAudio.evaluate((audio: HTMLAudioElement) => ({
      paused: audio.paused,
      time: audio.currentTime,
      source: audio.currentSrc,
    })),
  ).toEqual({ paused: true, time: 0, source: "" });
  await expect(
    page.locator("[data-public-post-state=content] [data-song-player]"),
  ).toHaveAttribute("data-song-player", "0x" + "3".repeat(64));
  await expect(
    page.getByRole("heading", { name: "Published fixture song", level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByText("A fixture lyric line", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page
      .getByRole("navigation", { name: "Song activities" })
      .getByRole("link", { name: "Karaoke", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Study", exact: true }),
  ).toHaveCount(0);
});

test("the source SongPlayer retains playback failure and deliberate retry", async ({
  page,
}) => {
  const state = await serve(page, false, false, false, "strict-origin", {
    songs: true,
  });
  await page.route(origin + catalogAudioPath, (route) =>
    route.fulfill({ status: 503, body: "fixture unavailable" }),
  );
  await page.goto(origin);
  await page
    .getByRole("button", { name: "Play Published fixture song", exact: true })
    .click();
  await expect(
    page.getByText("Audio could not be loaded. Retry playback.", {
      exact: true,
    }),
  ).toBeVisible();
  await page.unroute(origin + catalogAudioPath);
  await page
    .getByRole("button", { name: "Retry playback", exact: true })
    .click();
  const audio = page.getByLabel("Audio for Published fixture song", {
    exact: true,
  });
  await expect
    .poll(() =>
      audio.evaluate((element: HTMLAudioElement) => element.currentTime),
    )
    .toBeGreaterThan(0);
});

test("mobile community, library, post and composer use the accepted route chrome policies", async ({
  page,
}) => {
  await serve(page, true, false, true, "strict-origin", {
    songs: true,
    liveHost: false,
  });
  for (const width of [320, 390, 767]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(origin);
    await expect(
      page.getByRole("button", { name: "Open navigation", exact: true }),
    ).toHaveCount(0);
    const footer = page.getByRole("navigation", {
      name: "Primary navigation",
      exact: true,
    });
    await expect(footer).toBeVisible();
    for (const label of [
      "For You",
      "Your songs",
      "Wallet",
      "Notifications",
      "Profile",
    ]) {
      await expect(
        footer.getByRole("button", { name: label, exact: true }),
      ).toBeVisible();
    }
    await expect(
      page.getByRole("navigation", { name: "Main navigation", exact: true }),
    ).toBeHidden();
    await footer
      .getByRole("button", { name: "Your songs", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Open navigation", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Your songs", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Open navigation", exact: true })
      .click();
    await expect(
      page.getByRole("navigation", {
        name: "Community navigation",
        exact: true,
      }),
    ).toBeVisible();
    // The source mobile drawer has community links; footer tabs own learner destinations.
    await expect(
      page
        .getByRole("navigation", { name: "Community navigation" })
        .getByRole("link", { name: "Your songs", exact: true }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Open navigation", exact: true }),
    ).toBeFocused();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const bottom = await footer.boundingBox();
    expect(bottom!.y + bottom!.height).toBeLessThanOrEqual(844);
    await footer
      .getByRole("button", { name: "Notifications", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Notifications", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("Nothing yet", { exact: true }),
    ).toBeVisible();
    await footer.getByRole("button", { name: "Profile", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Fixture member", exact: true }),
    ).toBeVisible();
    await expect(page.locator("[data-profile-layout]")).toBeVisible();
    await footer.getByRole("button", { name: "For You", exact: true }).click();
    await page
      .locator("[data-community-post]")
      .getByRole("link", { name: "Published fixture song", exact: true })
      .click();
    await expect(footer).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Open navigation", exact: true }),
    ).toHaveCount(0);
    const detail = page.locator("[data-public-post-state=content]");
    await expect(
      detail.getByText("Unknown author", { exact: true }),
    ).toHaveCount(0);
    await expect(
      detail.getByText("A fixture lyric line", { exact: true }),
    ).toHaveCount(0);
    const songHeading = detail.getByRole("heading", {
      name: "Published fixture song",
      level: 1,
    });
    await expect(songHeading).toBeInViewport();
    const songHeadingBox = await songHeading.boundingBox();
    expect(songHeadingBox!.y).toBeGreaterThanOrEqual(64);
    // An author without a public label reads as "User" plus six characters
    // (catalogAuthorId; pinned literal from shell/fallback-name.ts), and Post
    // options sits on that author row above the song card, not in the header.
    const authorName = detail.getByText("User N3EXAQ", { exact: true });
    await expect(authorName).toBeVisible();
    await expect(
      detail.locator("header").getByRole("button", { name: "Post options", exact: true }),
    ).toHaveCount(0);
    const postOptions = detail.locator("[data-community-post]").getByRole("button", {
      name: "Post options",
      exact: true,
    });
    await expect(postOptions).toBeVisible();
    const optionsBox = await postOptions.boundingBox();
    const authorBox = await authorName.boundingBox();
    expect(Math.abs(optionsBox!.y + optionsBox!.height / 2 - (authorBox!.y + authorBox!.height / 2))).toBeLessThanOrEqual(8);
    expect(optionsBox!.y + optionsBox!.height).toBeLessThanOrEqual(
      songHeadingBox!.y,
    );
    const activitiesBox = await detail
      .getByRole("navigation", { name: "Song activities" })
      .boundingBox();
    expect(songHeadingBox!.y).toBeLessThan(activitiesBox!.y);
    await page.reload();
    await expect(
      detail.getByRole("heading", {
        name: "Published fixture song",
        level: 1,
      }),
    ).toBeInViewport();
    await expect(
      detail.getByText("Unknown author", { exact: true }),
    ).toHaveCount(0);
    await page.goto(origin + "/#/publish");
    await expect(footer).toBeHidden();
    await expect(
      page.getByRole("main", { name: "Create a post", exact: true }),
    ).toBeVisible();
    await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(
      1,
    );
    await expect(page.locator("#song-track-title")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Close composer", exact: true }),
    ).toBeInViewport();
    await expect(
      page.getByRole("button", { name: "Post", exact: true }),
    ).toBeInViewport();
    await noHorizontalOverflow(page);
    await page.screenshot({
      path: test.info().outputPath("composer-mobile-" + width + ".png"),
      fullPage: true,
    });
  }
});

test("community retry explains connection and response failures without showing diagnostics", async ({ page }) => {
  await serve(page, true, false, false, "strict-origin");
  const endpoint = origin + "/api/public/community";
  await page.route(endpoint, route => route.fulfill({
    contentType: "application/json", body: "<internal response>",
  }), {times: 1});
  await page.route(endpoint, route => route.abort("internetdisconnected"), {times: 1});
  await page.goto(origin);
  const retry = page.getByRole("button", { name: "Try again", exact: true });
  await expect(page.getByText("Check your connection.")).toBeVisible();
  await expect(page.locator("body")).not.toContainText("Failed to fetch");
  await retry.click();
  await expect(page.getByRole("heading", { name: "Couldn’t load the feed" })).toBeVisible();
  await expect(page.locator("body")).not.toContainText("internal response");
  await retry.click();
  await expect(page.getByText("No songs yet")).toBeVisible();
});

test("feed error is not an empty community and retains the source retry control", async ({
  page,
}) => {
  const state = await serve(page, true, false, false, "strict-origin", {
    feedOutage: true,
  });
  await page.goto(origin);
  await expect(
    page.getByText("No songs yet", { exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Try again", exact: true }),
  ).toBeEnabled();
  state.feedOutage(false);
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(
    page.getByText("No songs yet", { exact: true }),
  ).toBeVisible();
});

test("a failed Join is said beside its button on every tab", async ({ page }) => {
  await serve(page, true, false, false, "strict-origin", { membership: true, joined: false });
  await page.route(`${origin}/api/community/join`, (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, json: { error: "unavailable" } })
      : route.fallback());
  await page.goto(`${origin}/#/community`);
  await page.getByRole("button", { name: /^Join/ }).click();
  const notice = page.locator("[data-community-action-notice]");
  await expect(notice).toHaveText("That didn’t work. Try again.");
  const actions = (await page.getByRole("group", { name: "Community actions" }).boundingBox())!;
  const said = (await notice.boundingBox())!;
  expect(said.y - (actions.y + actions.height)).toBeLessThan(16);
  await page.getByRole("button", { name: "Songs", exact: true }).last().click();
  await expect(notice).toBeVisible();
});

test("an empty community that takes videos says it has no songs yet", async ({ page }) => {
  await serve(page, false, false, false, "strict-origin", { membership: false });
  let answer!: () => void;
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route(`${origin}/api/capabilities*`, (route) => route.fulfill({
    json: {
      schema: "pirate.community-capabilities/1", signIn: true, creatorConnection: false, upload: true,
      publication: true, policyVersion: policy, rewards: false, study: false, membership: false, publicVideo: true,
    },
  }));
  await page.route(`${origin}/api/media/feed*`, async (route) => {
    await held;
    await route.fulfill({ json: { version: "pirate.community-media/1", items: [], cursor: null } });
  });
  const asked = page.waitForRequest(`${origin}/api/media/feed*`);
  await page.goto(`${origin}/#/community`);
  await asked;
  // Until the videos are known the feed is loading, not blank and not empty.
  const rows = page.getByRole("main", { name: "Community feed" }).locator("[data-list-skeleton-row]");
  await expect(rows.first()).toBeVisible();
  await expect(page.getByText("No songs yet", { exact: true })).toHaveCount(0);
  answer();
  await expect(page.getByText("No songs yet", { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
});

test("a feed that cannot be read again stays on screen and says so, until it can", async ({ page }) => {
  await page.clock.install();
  const state = await serve(page, false, false, false, "strict-origin", { songs: true, membership: false });
  let reads = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/feed") reads++;
  });
  await page.goto(`${origin}/#/community`);
  const post = page.locator("[data-community-feed-list] article, article").first();
  await expect(post).toBeVisible();
  const notice = page.locator("[data-refresh-notice]");
  state.feedOutage(true);
  let before = reads;
  await page.clock.runFor(17_000);
  await expect.poll(() => reads).toBeGreaterThan(before);
  // One missed read is made good by the next, so it is not worth a word.
  await expect(notice).toHaveCount(0);
  before = reads;
  await page.clock.runFor(17_000);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(notice).toContainText("Couldn’t refresh");
  await expect(post).toBeVisible();
  state.feedOutage(false);
  await notice.getByRole("button", { name: "Try again" }).click();
  await expect(notice).toHaveCount(0);
  await expect(post).toBeVisible();
});

test("Study opens from Your songs with bare chrome, and resumes the same lesson through back, forward and reload", async ({
  page,
}) => {
  const state = await serveStudy(page);
  const studyOrigin = new URL(state.url).origin;
  await page.goto(studyOrigin + "/#/songs");
  const song = page
    .getByRole("list", { name: "Songs to learn", exact: true })
    .getByRole("button")
    .first();
  // The community's name stands under the title.
  await expect(song).toContainText("Study browser fixture");
  await song.click();
  await page.getByRole("button", { name: "Study", exact: true }).click();
  await readyStudy(page);
  const lessonId = new URL(page.url()).searchParams.get("lesson");
  expect(lessonId).toBeTruthy();
  await expect(page.locator("[data-application-chrome]")).toHaveCount(0);
  await page.goBack();
  await expect(page.locator(".live-study-overlay")).toHaveCount(0);
  await expect(page.locator("[data-application-chrome]")).toBeVisible();
  await page.goForward();
  await readyStudy(page);
  expect(new URL(page.url()).searchParams.get("lesson")).toBe(lessonId);
  await page.reload();
  await readyStudy(page);
  expect(new URL(page.url()).searchParams.get("lesson")).toBe(lessonId);
  expect(state.counts.starts).toBe(1);
  expect(state.counts.abandons).toBe(0);
  await page.getByRole("button", { name: "Exit study" }).click();
  expect(new URL(page.url()).searchParams.has("study")).toBe(false);
});

test("Karaoke retains its song route across reload and reads server attempt state without creating a take", async ({
  page,
}) => {
  await serve(page, true, false, false, "strict-origin", { songs: true });
  let attemptReads = 0,
    attemptWrites = 0;
  await page.route(origin + "/api/public/posts/*/karaoke", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({
        lines: [
          {
            lineId: "fixture-line",
            ordinal: 1,
            text: "A fixture lyric line",
            startMs: 0,
            endMs: 1000,
            words: [],
          },
        ],
        segments: [],
      }),
    }),
  );
  await page.route(origin + "/api/karaoke/attempt?*", (route) => {
    expect(route.request().method()).toBe("GET");
    if (route.request().method() !== "GET") attemptWrites++;
    attemptReads++;
    return route.fulfill({
      contentType: "application/json",
      body: '{"state":"none"}',
    });
  });
  await page.route(origin + "/api/karaoke/posts/*/instrumental", (route) =>
    route.fulfill({ status: 302, headers: { location: "/fixture-song.wav" } }),
  );
  await page.goto(origin + "/#/songs");
  await page
    .getByRole("list", { name: "Songs to learn", exact: true })
    .getByRole("button")
    .first()
    .click();
  await page.getByRole("button", { name: "Karaoke", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Start", exact: true }),
  ).toBeVisible();
  const postId = new URL(page.url()).searchParams.get("sing");
  expect(postId).toBe("0x" + "3".repeat(64));
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Start", exact: true }),
  ).toBeVisible();
  expect(new URL(page.url()).searchParams.get("sing")).toBe(postId);
  expect(attemptReads).toBe(2);
  expect(attemptWrites).toBe(0);
  await page.goBack();
  await expect(page.locator(".live-karaoke-overlay")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Your songs", exact: true }),
  ).toBeVisible();
});

for (const activity of ["study", "sing"] as const) {
  test(`exiting a pending ${activity} deep link closes its loading overlay before the session resolves`, async ({
    page,
  }) => {
    await serve(page, false, false, false, "strict-origin", { songs: true });
    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => { releaseSession = resolve; });
    await page.route(`${origin}/api/session`, async (route) => {
      await sessionGate;
      await route.fallback();
    });
    await page.goto(`${origin}/?${activity}=${catalogPostId}`);
    const overlay = page.locator(".live-study-overlay");
    const exit = overlay.getByRole("button", {
      name: activity === "study" ? "Exit study" : "Exit karaoke",
      exact: true,
    });
    await expect(exit).toBeVisible();
    await exit.click();
    expect(new URL(page.url()).searchParams.has(activity)).toBe(false);
    await expect(overlay).toHaveCount(0);
    releaseSession();
    await expect(
      page.getByRole("heading", { name: "Browser Fixture Community" }),
    ).toBeVisible();
    await expect(overlay).toHaveCount(0);
  });
}

test("an anonymous Study deep link survives sign-in; malformed and missing song links recover visibly", async ({
  page,
}) => {
  const state = await serveStudy(page, { anonymous: true });
  await page.goto(state.url);
  const savedLink = new URL(page.url()).searchParams.get("study");
  await expect(
    page
      .locator(".live-study-overlay")
      .getByRole("button", { name: "Sign in to study", exact: true }),
  ).toBeVisible();
  await expect(
    page
      .locator(".live-study-overlay")
      .getByRole("button", { name: "Record", exact: true }),
  ).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("study")).toBe(savedLink);
  await page
    .locator(".live-study-overlay")
    .getByRole("button", { name: "Sign in to study", exact: true })
    .click();
  await readyStudy(page);
  expect(new URL(page.url()).searchParams.get("study")).toBe(savedLink);
  expect(state.counts.starts).toBe(1);
  await page.goto(new URL(state.url).origin + "/?study=missing");
  await expect(
    page.getByRole("heading", { name: "This isn’t here" }),
  ).toBeVisible();
  await page.goto(new URL(state.url).origin + "/?study=a&sing=b");
  await expect(
    page.getByRole("heading", { name: "This isn’t here" }),
  ).toBeVisible();
  await page.goto(new URL(state.url).origin + "/#song-missing");
  await expect(
    page.getByRole("heading", { name: "This post is gone" }),
  ).toBeVisible();
  // A deleted song keeps a well-formed link, which no longer names its kind.
  await page.route("**/api/public/live/*", (route) =>
    route.fulfill({ status: 404, json: { error: "live_broadcast_not_found" } }));
  await page.goto(new URL(state.url).origin + "/#song-0x" + "de".repeat(32));
  await expect(
    page.locator("[data-live-watch]").getByRole("heading", { name: "This post is gone" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("intentional owner-profile refusal remains unavailable rather than an invented empty profile", async ({
  page,
}) => {
  await serve(page, true, false, false, "strict-origin", {
    profile: "unavailable",
  });
  await page.goto(origin + "/#/account");
  await expect(
    page.getByRole("heading", { name: "Couldn’t load this profile", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "Couldn’t load this profile",
  );
  await expect(page.locator("[data-profile-layout]")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Sign out", exact: true }),
  ).toBeEnabled();
});

for (const [label, width, height, triggerSelector] of [
  ["phone", 390, 844, '[data-profile-more="sheet"]'],
  ["desktop", 1280, 900, '[data-profile-more="menu"]'],
] as const) {
  test(`profile More > Share uses canonical public author URL without inherited query state (${label})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      const shared: Array<{ title?: string; url?: string }> = [];
      Object.assign(window, { __profileShareCalls: shared });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: async (data: { title?: string; url?: string }) => {
          shared.push(data);
        },
      });
    });
    await serve(page, true, false, false, "strict-origin");
    await page.goto(origin + "/?ref=review-marker#/account");
    await expect(page.locator("[data-profile-layout]")).toBeVisible();
    await page.locator(triggerSelector).click();
    await page.locator('[data-profile-more-action="share"]').click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __profileShareCalls: Array<{ title?: string; url?: string }>;
              }
            ).__profileShareCalls,
        ),
      )
      .toEqual([
        {
          title: "Fixture member",
          url: `${origin}/#profile-${ownerAuthorId}`,
        },
      ]);
  });
}

test("anonymous mobile publish keeps the community sign-in path and no private composer", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await serve(page);
  await page.goto(origin + "/#/publish");
  // A signed-out visitor on a phone is asked to sign in right there, and no
  // private composer mounts.
  await expect(page.getByRole("heading", { name: "Sign in to post" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(1);
  await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
  // Close leads to the community, where the footer profile tab also reaches sign-in.
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("[data-community-page]")).toBeVisible();
  await expect(
    page.getByText("No songs yet", { exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "Profile", exact: true })
    .first()
    .click();
  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }).first(),
  ).toBeVisible();
  await page.goBack();
  await expect(
    page.getByRole("button", { name: "Feed", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Songs", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("main", { name: "Create a post", exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('input[aria-label="Upload audio"]')).toHaveCount(0);
  await noHorizontalOverflow(page);
});

for (const policy of ["same-origin", "strict-origin"]) {
  test(`real pinned MOSS SDK parent-origin handshake with ${policy} referrer policy`, async ({
    page,
  }) => {
    // Controlled wallet peer, using the SDK's actual pinned Penpal transport.
    // It cancels connection; no fixture account or authenticated session exists.
    const moss = "https://account.megaeth.com";
    await serve(page, false, false, false, policy);
    await page.route(`${moss}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/penpal.mjs")
        return route.fulfill({
          contentType: "application/javascript",
          body: await readFile("node_modules/penpal/dist/penpal.mjs"),
        });
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body><script type="module">
        import {connect,WindowMessenger} from '/penpal.mjs';
        document.body.dataset.referrer=document.referrer;
        const origin=document.referrer ? new URL(document.referrer).origin : null;
        if(origin) {
          const connection=connect({messenger:new WindowMessenger({remoteWindow:window.parent,allowedOrigins:[origin]}),methods:{status:()=>({status:'disconnected'}),connect:()=>({status:'cancelled'})}});
          const app=await connection.promise; await app.ready();
        }
      </script></body>`,
      });
    });
    await page.goto(origin + "/draft?draft=fixture-private-context");
    const signInButton = page
      .getByRole("navigation", { name: "Main navigation", exact: true })
      .locator("..")
      .getByRole("button", { name: "Sign in", exact: true });
    await signInButton.click();
    const body = page.frameLocator("iframe").locator("body");
    await expect(body).toHaveAttribute(
      "data-referrer",
      policy === "same-origin" ? "" : origin + "/",
    );
    if (policy === "strict-origin") {
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(signInButton).toBeEnabled({ timeout: 5000 });
      await expect(signInButton).not.toHaveAttribute("aria-busy", "true");
    } else {
      await expect(page.locator('[data-sign-in-state="opening"]')).toBeVisible();
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(signInButton).toBeEnabled({ timeout: 5000 });
      await expect(signInButton).not.toHaveAttribute("aria-busy", "true");
    }
    await expect(page.locator("[data-refresh-notice]")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Connect creator wallet" }),
    ).toHaveCount(0);
  });
}

for (const width of [390, 1280]) {
  test(`End live asks before ending at width ${width}`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: 844 });
    const liveStore = createLiveFixtureStore();
    await serve(page, true, false, true, "strict-origin", { membership: false, joined: false, liveStore });
    const beats: string[] = [];
    let capture: string | undefined;
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/go-live")) capture = request.headers()["x-live-capture"];
      if (url.pathname.endsWith("/heartbeat")) beats.push(request.headers()["x-live-capture"] ?? "");
    });
    let ends = 0;
    page.on("request", request => {
      if (request.method() === "POST" && /^\/api\/live\/broadcast\/[^/]+\/end$/.test(new URL(request.url()).pathname)) ends++;
    });
    await page.goto(origin + "/#/join");
    await page.getByRole("button", { name: "Post", exact: true }).click();
    await page.getByRole("button", { name: "Live", exact: true }).click();
    const close = page.getByRole("button", { name: "Close live setup" });
    const end = page.getByRole("button", { name: "End live", exact: true });
    await page.getByLabel("Live title").fill("Community session");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    const preview = page.locator("[data-live-broadcast] video");
    await expect.poll(() => preview.evaluate((v: HTMLVideoElement) =>
      (v.srcObject as MediaStream | null)?.getTracks().filter(track => track.readyState === "live").length,
    )).toBe(2);
    const before = await preview.boundingBox();
    if (width === 390) {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route(origin + "/api/live/setup/*/go-live", async route => {
        await gate;
        await route.fallback();
      });
      const starting = page.waitForRequest(request => request.url().endsWith("/go-live"));
      await page.getByRole("button", { name: "Go live", exact: true }).click();
      await starting;
      try {
        await expect(close).toBeDisabled();
      } finally {
        release();
      }
    } else {
      await page.getByRole("button", { name: "Go live", exact: true }).click();
    }
    const broadcasting = page.locator("[data-live-broadcasting]");
    await expect(broadcasting).toBeVisible({ timeout: 15_000 });
    await expect(close).toHaveCount(0);
    await expect(end).toBeInViewport({ ratio: 1 });
    // The focus of Go live goes to what took its place.
    await expect(end).toBeFocused();
    if (width === 1280) {
      // The chat shares the row with the camera. Hiding it gives the camera
      // exactly the space it had before Start.
      expect(before!.width).toBeCloseTo(760, 0);
      expect(Math.abs(before!.width / before!.height - 16 / 9)).toBeLessThan(0.02);
      const chat = page.locator("section[data-live-chat]");
      await expect(chat).toBeVisible();
      const panel = (await chat.boundingBox())!;
      const box = (await preview.boundingBox())!;
      expect(panel.width).toBeCloseTo(318, 0);
      expect(panel.x - (box.x + box.width)).toBeCloseTo(24, 0);
      expect(box.width).toBeGreaterThanOrEqual(626);
      expect(box.width).toBeLessThanOrEqual(640);
      expect(Math.abs(box.width / box.height - 16 / 9)).toBeLessThan(0.02);
      await expect(page.getByRole("complementary", { name: "Community information" })).toBeHidden();
      await page.getByRole("button", { name: "Hide chat", exact: true }).click();
      await expect(chat).toBeHidden();
      expect(await preview.boundingBox()).toEqual(before);
      await expect(end).toBeInViewport({ ratio: 1 });
      await page.getByRole("button", { name: "Show chat", exact: true }).click();
      await expect(chat).toBeVisible();
      expect(await preview.boundingBox()).toEqual(box);
      // A low window takes its room from the picture, at the same shape.
      await page.setViewportSize({ width, height: 480 });
      await expect(end).toBeInViewport({ ratio: 1 });
      const low = (await preview.boundingBox())!;
      expect(low.width).toBeLessThan(box.width);
      expect(Math.abs(low.width / low.height - 16 / 9)).toBeLessThan(0.03);
      await page.screenshot({ path: test.info().outputPath("live-in-a-low-window.png") });
      await page.setViewportSize({ width, height: 844 });
      const path = test.info().outputPath("live-on-a-computer.png");
      await page.screenshot({ path });
      await test.info().attach("live-on-a-computer", { path, contentType: "image/png" });
    }
    const broadcast = [...liveStore.broadcasts.values()][0]!;
    const dialog = page.getByRole("dialog", { name: "End live?" });
    const keep = dialog.getByRole("button", { name: "Cancel" });
    // Back and the sidebar ask as End live does, and the live goes on.
    const leave = [() => page.evaluate(() => history.back()),
      ...(width === 1280 ? [
        () => page.getByRole("link", { name: "Your songs", exact: true }).click(),
        () => page.getByRole("link", { name: "Wallet", exact: true }).click(),
      ] : [])];
    for (const out of [...leave, leave[0]!]) {
      await out();
      await expect(dialog).toBeVisible();
      await expect.poll(() => new URL(page.url()).hash).toBe("#/publish");
      await keep.click();
      await expect(dialog).toHaveCount(0);
      await expect(broadcasting).toBeVisible();
    }
    expect(broadcast.state).toBe("live");
    // The browser asks before a reload, and staying keeps the live on.
    const asked = page.waitForEvent("dialog");
    await page.evaluate(() => { setTimeout(() => location.reload()); });
    const question = await asked;
    expect(question.type()).toBe("beforeunload");
    await question.dismiss();
    await expect(broadcasting).toBeVisible();
    await end.click();
    await expect(dialog).toBeVisible();
    await expect(keep).toBeInViewport();
    if (width === 390) await keep.click();
    else await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(broadcasting).toBeVisible();
    const files = broadcast.files.size;
    await expect.poll(() => broadcast.files.size, { timeout: 15_000 }).toBeGreaterThan(files);
    expect(capture).toBeTruthy();
    await expect.poll(() => beats.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
    expect(beats.every(id => id === capture)).toBe(true);
    expect(broadcast.state).toBe("live");
    expect(ends).toBe(0);
    await end.click();
    await dialog.getByRole("button", { name: "End live", exact: true }).click();
    await expect(page.locator("[data-live-ended]")).toBeVisible({ timeout: 20_000 });
    const stoppedAt = beats.length;
    await page.waitForTimeout(4_000);
    expect(beats).toHaveLength(stoppedAt);
    expect(ends).toBe(1);
    expect(broadcast.state).toBe("ended");
    expect(broadcast.files.get("live.m3u8")?.toString()).toContain("#EXT-X-ENDLIST");
    const questions: string[] = [];
    page.on("dialog", (dialog) => { questions.push(dialog.type()); void dialog.accept(); });
    await page.reload();
    expect(questions).toEqual([]);
  });
}

test("a returning Live host waits for interruption and explicitly resumes the original post", async ({ page }) => {
  await serve(page, true, false, false, "strict-origin", { membership: false, liveHost: true });
  let interrupted = false;
  const writes: string[] = [];
  await page.route("**/api/live/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path === "/api/live/active") {
      return route.fulfill({ json: { active: { id: "returning", title: "Same live", revision: 17, interrupted } } });
    }
    writes.push(path);
    expect(request.postDataJSON()).toEqual({ revision: 17 });
    return route.fulfill({ status: 409, json: { error: "live_capture_changed" } });
  });
  await page.goto(origin + "/#/community");
  // Only the way back to the controls: the bar neither ends nor resumes.
  const bar = page.getByRole("region", { name: "Your livestream" });
  await bar.getByRole("button", { name: "Resume", exact: true }).click();
  const panel = page.locator("[data-live-broadcast]");
  await expect(panel.getByText("Same live", { exact: true })).toBeVisible();
  await expect(panel.getByText("Checking your live.")).toBeVisible();
  interrupted = true;
  await expect(panel.getByRole("button", { name: "Go live", exact: true })).toHaveCount(0);
  const action = panel.getByRole("button", { name: "Resume live", exact: true });
  await expect(action).toBeEnabled({ timeout: 8000 });
  expect(writes).toEqual([]);
  await action.click();
  await expect(page.getByRole("heading", { name: "Couldn’t resume" })).toBeVisible();
  await expect(page.getByText("Check your other page.")).toBeVisible();
  expect(writes).toEqual(["/api/live/broadcast/returning/resume"]);
});
