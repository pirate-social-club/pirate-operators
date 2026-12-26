import { expect, test, type Browser, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { gatewayUrl, playbackDirectives } from "./fixtures/private-playback.ts";
import { catalogPostId, communityId, origin, ownerAuthorId, serveCommunity, type LiveFixtureBroadcast } from "./community-fixture.ts";

type Sound = "opus" | "aac";

/** `resumed` is the sound of the second part, which can come from another browser. */
async function replayFiles(page: Page, fractionalStart = false, resumed: Sound = "opus") {
  // Give WebCodecs a secure, empty document before loading the real watch page.
  await page.route(origin + "/encode", route => route.fulfill({ contentType: "text/html", body: "<canvas width=160 height=96></canvas>" }));
  await page.goto(origin + "/encode");
  await page.addScriptTag({ path: "node_modules/mediabunny/dist/bundles/mediabunny.cjs" });
  const encoded = await page.evaluate(async ({ fractionalStart, resumed }) => {
    const mb = (window as Window & typeof globalThis & { Mediabunny: typeof import("mediabunny") }).Mediabunny;
    const files: Record<string, number[]> = {};
    const ctx = document.querySelector("canvas")!.getContext("2d")!;
    async function section(id: number, seconds: number, packets: number, sound: Sound) {
      // This camera start falls between whole microseconds on the 57,600 Hz video clock.
      const epoch = fractionalStart ? 1_797_823_366.556 : 1_797_000_000 + id * 30;
      const audioStart = fractionalStart ? epoch + 0.030 : epoch;
      const output = new mb.Output({
        target: new mb.PathedTarget("master.m3u8", ({ path }) => new mb.BufferTarget({
          onFinalize(buffer) { files[path] = Array.from(new Uint8Array(buffer)); },
        })),
        format: new mb.HlsOutputFormat({
          segmentFormat: new mb.CmafOutputFormat({ minimumFragmentDuration: 1 }),
          targetDuration: 2, live: true,
          getPlaylistPath: () => "live.m3u8",
          getInitPath: () => `init-${id}.m4s`,
          getSegmentPath: ({ n }) => `segment-${id}-${n}.m4s`,
        }),
      });
      const video = new mb.CanvasSource(ctx.canvas, { codec: "avc", bitrate: 100_000, keyFrameInterval: 2, latencyMode: "realtime" });
      const audio = new mb.EncodedAudioPacketSource(sound);
      output.addVideoTrack(video, { isRelativeToUnixEpoch: true });
      output.addAudioTrack(audio, { isRelativeToUnixEpoch: true });
      await output.start();
      // One packet of silence: 20 ms of Opus, or 1,024 samples of AAC-LC.
      const { silence, span, decoderConfig } = sound === "opus"
        ? { silence: Uint8Array.of(0xf8, 0xff, 0xfe), span: 0.02,
            decoderConfig: { codec: "opus", sampleRate: 48000, numberOfChannels: 1 } }
        : { silence: Uint8Array.of(0x00, 0xc8, 0x00, 0x80, 0x23, 0x80), span: 1024 / 48000,
            decoderConfig: { codec: "mp4a.40.2", sampleRate: 48000, numberOfChannels: 1, description: Uint8Array.of(0x11, 0x88) } };
      let j = 0;
      for (let i = 0; i < seconds * 30; i++) {
        ctx.fillStyle = `hsl(${i} 100% 50%)`;
        ctx.fillRect(0, 0, 160, 96);
        await video.add(epoch + i / 30, 1 / 30);
        while (j < packets && j * span < (i + 1) / 30)
          await audio.add(new mb.EncodedPacket(silence, "key", audioStart + j++ * span, span), { decoderConfig });
      }
      await output.finalize();
      return new TextDecoder().decode(Uint8Array.from(files["live.m3u8"]!));
    }
    const first = await section(0, 4, 198, "opus");
    if (fractionalStart) return files;
    const last = await section(1, 6.5, resumed === "opus" ? 325 : 304, resumed);
    const joined = first.replace("#EXT-X-ENDLIST", "#EXT-X-DISCONTINUITY\n") + last.slice(last.indexOf("#EXT-X-MAP"));
    files["live.m3u8"] = Array.from(new TextEncoder().encode(joined));
    return files;
  }, { fractionalStart, resumed });
  return new Map(Object.entries(encoded).map(([path, body]) => [path, Buffer.from(body)]));
}

// Back replaces the Dance address. The player still runs under the policy
// of that first document, even after a fragment opens another post.
test("direct Dance, Back and replay use the same document and selected playback gateway", async ({ page }) => {
  await page.route("**/*", route => route.abort());
  const files = await replayFiles(page, true);
  const { liveStore } = await serveCommunity(page, false, false, false, "strict-origin", {
    songs: true, membership: false, contentSecurityPolicy: playbackDirectives.join("; "),
    getDanceCapability: () => ({
      version: "pirate.dance-capability/2", communityId, captureProfile: "private-v2",
      media: { version: "pirate.community-media/1", purpose: "private-review",
        policyVersion: "pirate.dance-private/1", maximumBytes: 50 * 1024 * 1024 },
    }),
  });
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  const reads = new Set<string>();
  let playlist = files.get("live.m3u8")!.toString();
  for (const [name, body] of files) {
    if (!name.endsWith(".m4s")) continue;
    const url = gatewayUrl + "/" + name;
    playlist = playlist.replaceAll(name, url);
    await page.route(url, route => {
      reads.add(name);
      return route.fulfill({ body, contentType: "video/mp4", headers: { "access-control-allow-origin": origin } });
    });
  }
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "After Dance", state: "ended",
    startedAtMs: now - 4_000, endedAtMs: now, replayUntilMs: now + 60_000,
    files: new Map([["live.m3u8", Buffer.from(playlist)]]),
  });
  liveStore.broadcastsByPost.set(postId, id);
  const direct = origin + "/dance/" + communityId + "/posts/" + catalogPostId;
  const documents: string[] = [];
  page.on("request", request => { if (request.resourceType() === "document") documents.push(request.url()); });
  await page.goto(direct);
  await expect(page.getByRole("button", { name: "Sign in to dance" })).toBeVisible();
  await page.getByRole("button", { name: "Back to song" }).click();
  await expect(page).toHaveURL(origin + "/");
  await page.evaluate(post => { location.hash = "song-" + post; }, postId);
  const video = page.locator("[data-live-watch] video");
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.currentTime), { timeout: 12_000 })
    .toBeGreaterThan(0.25);
  expect(reads.has("init-0.m4s")).toBe(true);
  expect([...reads].some(name => name.startsWith("segment-"))).toBe(true);
  expect(documents).toEqual([direct]);
});

test("replay presents the opening keyframe when the camera starts between clock ticks", async ({ page }) => {
  const files = await replayFiles(page, true);
  const { liveStore } = await serveCommunity(page);
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Opening frame", state: "ended",
    startedAtMs: now - 4_000, endedAtMs: now, replayUntilMs: now + 60_000, files,
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.addInitScript(() => {
    document.addEventListener("loadstart", event => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement)) return;
      video.requestVideoFrameCallback((_, frame) => {
        video.dataset.firstPicture ??= String(frame.mediaTime);
      });
    }, true);
  });
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  const video = page.locator('[aria-label="Watch replay"] video');
  await expect(video).toHaveAttribute("data-first-picture", /.+/);
  const first = Number(await video.getAttribute("data-first-picture"));
  await test.info().attach("first-picture", { body: JSON.stringify({ first }), contentType: "application/json" });
  expect(first).toBeLessThan(1 / 30);
});

for (const resumed of ["opus", "aac"] as const) test(`replay ends naturally when Opus stops 40 ms before a discontinuity and ${resumed} follows`, async ({ page }) => {
  const files = await replayFiles(page, false, resumed);
  const { liveStore } = await serveCommunity(page);
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Resumed replay", state: "ended",
    startedAtMs: now - 40_000, endedAtMs: now, replayUntilMs: now + 60_000, files,
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  const result = await page.locator('[aria-label="Watch replay"] video').evaluate(async (video: HTMLVideoElement) => {
    const frames = new Set<number>();
    let gap = 0, lastFrame = 0;
    const observe: VideoFrameRequestCallback = (_, frame) => {
      lastFrame = frame.mediaTime;
      frames.add(Math.floor(lastFrame));
      if (video.buffered.length === 2) gap = video.buffered.start(1) - video.buffered.end(0);
      video.requestVideoFrameCallback(observe);
    };
    video.requestVideoFrameCallback(observe);
    const trusted = await new Promise<boolean>(resolve => {
      video.addEventListener("ended", event => resolve(event.isTrusted), { once: true });
      setTimeout(() => resolve(false), 18_000);
    });
    return { gap, lastFrame, frames: [...frames], time: video.currentTime, ended: video.ended, trusted };
  });
  await test.info().attach("playback", { body: JSON.stringify(result), contentType: "application/json" });
  expect(result.gap).toBeCloseTo(0.04, 2);
  expect(result.lastFrame).toBeGreaterThan(10.35);
  expect(result.frames).toEqual(expect.arrayContaining([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
  expect(result.time).toBeCloseTo(10.5, 1);
  expect(result, JSON.stringify(result)).toMatchObject({ ended: true, trusted: true });
});

// Ways this can fail: a finger that scrolls or pauses instead of seeking, a line that
// is deaf to the keyboard, or a player that stops where the sound changes from Opus to
// AAC. No end date is shown, and a name without an ending gets none.
test("the replay's line moves by touch and keyboard across the change from Opus to AAC", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await context.newPage();
  const files = await replayFiles(page, false, "aac");
  const { liveStore } = await serveCommunity(page, false, false, false, "strict-origin", { ownerDisplayName: "harbor" });
  await context.route("https://reports.example/**", route => route.fulfill({ contentType: "text/html", body: "<title>Reports</title>" }));
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Resumed replay", state: "ended", reportUrl: "https://reports.example/",
    startedAtMs: now - 40_000, endedAtMs: now, replayUntilMs: now + 60_000, files,
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  const video = page.locator('[aria-label="Watch replay"] video'), line = page.getByRole("slider", { name: "Position" });
  const at = () => video.evaluate((node: HTMLVideoElement) => node.currentTime);
  const sound = () => video.evaluate(node => (node as HTMLVideoElement & { webkitAudioDecodedByteCount: number }).webkitAudioDecodedByteCount);
  await expect(line).toBeVisible();
  await expect(line).toHaveAttribute("aria-valuemax", "10");
  await expect(page.locator("[data-live-host]")).toHaveText("harbor");
  await expect(page.locator("[data-live-watch]")).not.toContainText(/until/i);

  // A finger, from the Opus part into the AAC part.
  const cdp = await context.newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", part = 0) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: 390 * part, y: 844 - 12 }] });
  await touch("touchStart", 0.1);
  for (const part of [0.3, 0.5, 0.7]) await touch("touchMove", part);
  await expect(page.getByText(/^0:07 \/ 0:10$/)).toBeVisible();
  await expect(page.locator("[data-live-host]")).toBeHidden();
  await touch("touchEnd");
  await expect(page.locator("[data-live-host]")).toBeVisible();
  const before = await sound();
  await expect.poll(at).toBeGreaterThan(7.6);
  const afterTouch = await at();
  expect(afterTouch).toBeLessThan(10);
  expect(await sound()).toBeGreaterThan(before);

  // The keyboard, back into Opus and forward into AAC.
  await line.focus();
  await page.keyboard.press("Home");
  await expect.poll(at).toBeLessThan(3);
  await page.keyboard.press("ArrowRight");
  await expect.poll(at).toBeGreaterThan(5);
  const afterKeys = await at();
  await expect.poll(at).toBeGreaterThan(afterKeys + 0.3);

  // A tap on the picture pauses, and Play goes on.
  await page.touchscreen.tap(195, 300);
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(true);
  await page.getByRole("button", { name: "Play", exact: true }).click();
  await expect.poll(() => video.evaluate((node: HTMLVideoElement) => node.paused)).toBe(false);

  // Report, in two presses.
  await page.getByRole("button", { name: "More options" }).click();
  const [report] = await Promise.all([context.waitForEvent("page"), page.getByRole("link", { name: "Report" }).click()]);
  await expect(report).toHaveURL("https://reports.example/");

  // The host's name opens the profile.
  await page.bringToFront();
  await page.getByRole("link", { name: "harbor", exact: true }).click();
  await expect(page).toHaveURL(origin + "/#profile-" + ownerAuthorId);
  await expect(page.getByRole("heading", { name: "harbor", exact: true })).toBeVisible();
  await test.info().attach("line", { body: JSON.stringify({ afterTouch, afterKeys }), contentType: "application/json" });
  await context.close();
});

test("a host without a name still links to their profile, and the copied link is said in Arabic", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.addInitScript(() => Object.defineProperty(navigator, "share", { value: undefined }));
  const { liveStore } = await serveCommunity(page, false, false, false, "strict-origin", { ownerDisplayName: null });
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  liveStore.broadcasts.set(id, {
    id, postId, setupId: randomUUID(), title: "Ended replay", state: "ended",
    startedAtMs: now - 40_000, endedAtMs: now - 20_000, replayUntilMs: now - 10_000, files: new Map(),
  });
  liveStore.broadcastsByPost.set(postId, id);
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/?lang=ar");
  await expect(page.locator("[data-live-host]")).toHaveText(/^User [0-9A-Z]{6}$/);
  const profileLink = page.locator(`[data-live-host] a[href="/#profile-${ownerAuthorId}"]`);
  await expect(profileLink).toHaveCount(1);
  await page.getByRole("button", { name: "مشاركة" }).click();
  await expect(page.getByText("تم نسخ الرابط")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(origin + "/posts/fixture-live-aaaaaaaa/");
  await profileLink.click();
  await expect(page).toHaveURL(origin + "/#profile-" + ownerAuthorId);
});

/** A phone that wants a tap for each video with sound. Its `autoplay` is refused
 * without a word, play() with NotAllowedError. This shows the page's side only:
 * it is not Safari. */
async function wantsTapPerVideo(page: Page) {
  await page.addInitScript(() => {
    const tapped = new WeakSet<HTMLMediaElement>();
    let tap = false;
    addEventListener("click", event => {
      if (!event.isTrusted) return;
      tap = true;
      setTimeout(() => { tap = false; });
    }, true);
    const media = HTMLMediaElement.prototype, play = media.play;
    media.play = function () {
      if (tap) tapped.add(this);
      return this.muted || tapped.has(this) ? play.call(this)
        : Promise.reject(new DOMException("play() needs a tap", "NotAllowedError"));
    };
    Object.defineProperty(media, "autoplay", { configurable: true, get: () => false, set: () => undefined });
    new MutationObserver(() => {
      for (const video of document.querySelectorAll("video[autoplay]")) video.removeAttribute("autoplay");
    }).observe(document, { childList: true, subtree: true });
  });
}

/** A viewer on such a phone who watches a live with the sound on. */
async function liveWithSound(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await context.newPage();
  const files = await replayFiles(page);
  await wantsTapPerVideo(page);
  const { liveStore } = await serveCommunity(page, false, false, false, "strict-origin", { ownerDisplayName: "harbor" });
  const id = randomUUID(), postId = "0x" + "a".repeat(64), now = Date.now();
  const broadcast: LiveFixtureBroadcast = {
    id, postId, setupId: randomUUID(), title: "A phone's rules", state: "live", reportUrl: "https://reports.example/",
    startedAtMs: now - 10_000, replayUntilMs: now + 600_000, files,
  };
  liveStore.broadcasts.set(id, broadcast);
  liveStore.broadcastsByPost.set(postId, id);
  await page.goto(origin + "/posts/fixture-live-aaaaaaaa/");
  await page.getByRole("button", { name: "Tap for sound" }).tap();
  const video = page.locator("[data-live-watch] video"), playButton = page.getByRole("button", { name: "Play", exact: true });
  const playback = () => video.evaluate((node: HTMLVideoElement) => ({ paused: node.paused, muted: node.muted, at: node.currentTime }));
  const moves = async () => {
    const { at } = await playback();
    await expect.poll(async () => (await playback()).at).toBeGreaterThan(at + 0.2);
    expect(await playback()).toMatchObject({ paused: false, muted: false });
  };
  await moves();
  return { context, page, broadcast, playButton, playback, moves };
}

for (const next of ["ended", "live"] as const) test(`a phone that refuses sound offers Play on a new player: ${next}`, async ({ browser }) => {
  const viewer = await liveWithSound(browser);
  viewer.broadcast.replayPending = true;
  await expect(viewer.page.getByText("Preparing the replay")).toBeVisible();
  viewer.broadcast.state = next;
  viewer.broadcast.replayPending = false;
  await expect(viewer.playButton).toBeVisible();
  expect(await viewer.playback()).toMatchObject({ paused: true, muted: false });
  // The picture itself does the same as the button.
  if (next === "live") await viewer.page.touchscreen.tap(195, 250);
  else await viewer.playButton.tap();
  await viewer.moves();
  await expect(viewer.playButton).toBeHidden();
  if (next === "ended") {
    // What ends in this player is the replay. The live ended before it.
    await viewer.page.locator("video").evaluate((node: HTMLVideoElement) => { node.currentTime = 10; });
    await expect(viewer.page.getByText("This replay has ended")).toBeVisible();
    await expect(viewer.page.getByText("Live ended")).toHaveCount(0);
    await viewer.page.getByRole("button", { name: "Watch replay" }).tap();
    await viewer.moves();
  }
  await viewer.context.close();
});

test("a replay the phone paused in the background offers Play on return", async ({ browser }) => {
  const viewer = await liveWithSound(browser);
  viewer.broadcast.state = "ended";
  await expect(viewer.page.getByRole("slider", { name: "Position" })).toBeVisible();
  const show = (visibility: string) => viewer.page.evaluate(next => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => next });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visibility);
  await show("hidden");
  await viewer.page.locator("video").evaluate((node: HTMLVideoElement) => new Promise(done => {
    node.addEventListener("pause", () => setTimeout(done), { once: true });
    node.pause();
  }));
  await show("visible");
  await expect(viewer.playButton).toBeVisible();
  await viewer.playButton.tap();
  await viewer.moves();
  await viewer.context.close();
});

for (const why of ["the end", "expiry"] as const) test(`a replay's line taken away under the finger by ${why} gives the page back`, async ({ browser }) => {
  const viewer = await liveWithSound(browser), { page } = viewer;
  viewer.broadcast.state = "ended";
  const line = page.getByRole("slider", { name: "Position" });
  await expect(line).toBeVisible();
  const cdp = await viewer.context.newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: why === "expiry" ? 40 : 360, y: 844 - 12 }] });
  const around = [
    page.getByRole("button", { name: "Back", exact: true }), page.getByRole("button", { name: "More options" }),
    page.getByRole("button", { name: "Share" }), page.locator("[data-live-host]"),
  ];
  for (const part of around) await expect(part).toBeHidden();
  if (why === "expiry") viewer.broadcast.replayUntilMs = Date.now() - 1;
  // The finger is still down.
  await expect(page.getByText(why === "expiry" ? "This replay has ended" : "Live ended")).toBeVisible();
  await expect(line).toHaveCount(0);
  for (const part of around) await expect(part).toBeVisible();
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  if (why === "the end") {
    await page.getByRole("button", { name: "Watch replay" }).tap();
    await viewer.moves();
    await expect(line).toBeVisible();
  }
  await viewer.context.close();
});
