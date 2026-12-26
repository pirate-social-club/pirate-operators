import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { latch } from "../test/media-community-shell-fixture.ts";
import { catalogAudioPath, catalogAuthorId, catalogPostId, communityId, policy, wav } from "./community-fixture.ts";

const site = "https://member.invalid";
// Documentation address, intercepted in memory. Never a page destination.
const alternate = "https://192.0.2.44";
const videoId = "00000000-0000-4000-8000-000000000001";
const playback = `/api/media/${videoId}/playback`;
const detail = "/api/public/posts/" + catalogPostId;
const artwork = detail + "/artwork";
const communityAvatar = "/api/public/community/avatar.jpg";
const communityCover = "/api/public/community/cover.jpg";
function profile(authorId: string, displayName: string) {
  const media = `/api/public/authors/${authorId}/media`;
  return {
    schema: "pirate.community-profile/1", communityId, authorId, displayName, revision: 1, bio: null,
    avatarRef: `${media}/avatar/${"a".repeat(64)}.png`,
    coverRef: `${media}/cover/${"b".repeat(64)}.png`,
  };
}
// A cached Home profile must not satisfy the missing song's later lookup.
const videoAuthor = profile("0x" + "7".repeat(64), "Video author");
const songAuthor = profile(catalogAuthorId, "Song author");
const broadcastId = "0x" + "bc".repeat(32);
const otherId = "0x" + "de".repeat(32);
const otherDetail = "/api/public/posts/" + otherId;
const opening = ["/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening", "/api/media/feed"];

for (const [service, first] of [[site, "early"], [site, "entry"], [alternate, "early"], [alternate, "entry"]] as const) {
  test(`built member page, ${service === site ? "default" : "separate"} service, ${first} first`, async ({ page }) => {
    const html = await readFile("dist/live/index.html", "utf8");
    const requests: string[] = [], assets: string[] = [], ranges: string[] = [];
    const held = latch();
    const waiting = latch();
    const releaseSong = latch();
    const staticReads: string[] = [], imageReads: string[] = [];
    const failVideoAvatar = service === site && first === "entry";
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]!);
    const broadcast = {
      schema: "pirate.community-live-post/1", postId: broadcastId, title: "Listed replay",
      slug: "listed-replay", postUrl: "/posts/listed-replay/", state: "ended", replay: "preparing",
      startedAtMs: 1, endedAtMs: 2, replayUntilMs: Date.now() + 60_000,
    };
    let otherReads = 0;
    const tone = wav();
    const clip = await readFile("node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4");
    // A failed image may already have disappeared by the time we inspect the player.
    page.on("request", (request) => {
      const { origin, pathname, search } = new URL(request.url());
      if (request.resourceType() === "image" && pathname.startsWith("/api/"))
        imageReads.push(pathname + search);
      if (service !== site && origin === site &&
          (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")))
        staticReads.push(pathname + search);
    });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const { origin, pathname: path } = new URL(request.url());
      if (origin === site && path === "/")
        return route.fulfill({
          contentType: "text/html",
          body: service === site ? html : html.replace("<html ", `<html data-community-service="${service}" `),
        });
      if (path.startsWith("/app/assets/")) {
        expect(origin).toBe(site);
        assets.push(path);
        if (path.startsWith(first === "early" ? "/app/assets/index-" : "/app/assets/early-reads-") && path.endsWith(".js")) {
          waiting.resolve();
          await held.promise;
        }
        return route.fulfill({ path: "dist/live" + path });
      }
      if (!path.startsWith("/api/") && !path.startsWith("/.well-known/")) return route.abort();
      requests.push(path);
      expect(request.method()).toBe("GET");
      expect(request.isNavigationRequest()).toBe(false);
      if (service !== site && origin === site) {
        return route.fulfill({ status: 404, contentType: "text/plain", body: "File not found" });
      }
      expect(origin).toBe(service);
      const headers = await request.allHeaders();
      if (service !== site) {
        for (const name of ["cookie", "authorization", "x-csrf-token", "x-media-account"])
          expect(headers[name]).toBeUndefined();
      }
      const cors = { "access-control-allow-origin": site };
      const json = (value: object, status = 200) => route.fulfill({ status, json: value, headers: cors });
      if (path === "/api/session") return json({}, 401);
      if (path === "/.well-known/pirate-client.json")
        return json({ schema: "pirate.community-client-config/1", canonicalOrigin: site, communityId, publicVideo: true, apiBase: "https://other.invalid" });
      if (path === "/api/public/community")
        return json({ communityId, name: "Member fixture", avatarUrl: communityAvatar, coverUrl: communityCover });
      if (path === "/api/public/authors") {
        const ids = new URL(request.url()).searchParams.get("ids")!.split(",");
        return json({
          schema: "pirate.community-profile-list/1", communityId,
          profiles: [videoAuthor, songAuthor].filter((row) => ids.includes(row.authorId)),
        });
      }
      if (path === videoAuthor.avatarRef || path === songAuthor.avatarRef || path === communityAvatar || path === communityCover) {
        // Exercise the real avatar retry and eventual fallback in one ordinary run.
        if (path === videoAuthor.avatarRef && failVideoAvatar) return json({}, 404);
        return route.fulfill({ contentType: "image/png", body: Buffer.from(png, "base64") });
      }
      if (path.startsWith("/api/capabilities"))
        return json({ schema: "pirate.community-capabilities/1", policyVersion: policy, signIn: false, upload: false, publication: false });
      if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [], livePosts: [broadcast] });
      if (path === "/api/media/feed")
        return json({
          version: MEDIA_VERSION, cursor: null,
          items: [{ id: videoId, authorId: videoAuthor.authorId, songPostId: catalogPostId, songKey: catalogPostId, songRevision: 1,
            title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl: playback }],
        });
      if (path === "/api/public/live/" + catalogPostId)
        return json({ error: "live_broadcast_not_found" }, 404);
      if (path === "/api/public/live/" + otherId)
        return json({ broadcast: { postId: otherId, state: "ended", replayPending: true, title: "Replay" } });
      if (path === "/api/public/live/" + broadcastId)
        return json({ broadcast: { postId: broadcastId, state: "ended", replayPending: true, title: broadcast.title } });
      if (path === otherDetail) {
        if (++otherReads === 1 && service !== site)
          return route.fulfill({ status: 404, headers: cors, contentType: "text/plain", body: "File not found" });
        return json({ error: "public_song_not_found" }, 404);
      }
      if (path === detail) {
        await releaseSong.promise;
        return json({
          manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId, title: "Tone", language: "en", rating: "general" },
          artworkUrl: artwork, audioUrl: catalogAudioPath, postUrl: "/#song-" + catalogPostId, transactionHash: "0x" + "5".repeat(64),
        });
      }
      if (path === artwork)
        return route.fulfill({
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>',
        });
      if (path === detail + "/proof") return json({ postId: catalogPostId });
      if (path === catalogAudioPath || path === playback) {
        const bytes = path === playback ? clip : tone;
        const range = headers.range ?? "";
        ranges.push(path);
        expect(range).toMatch(/^bytes=\d+-\d*$/);
        const [start, end] = range.slice(6).split("-");
        const last = Math.min(Number(end || bytes.length - 1), bytes.length - 1);
        return route.fulfill({
          status: 206, contentType: path === playback ? "video/mp4" : "audio/wav", body: bytes.subarray(Number(start), last + 1),
          headers: { ...cors, "accept-ranges": "bytes", "content-range": `bytes ${start}-${last}/${bytes.length}` },
        });
      }
      return json({}, 404);
    });
    await page.goto(site, { waitUntil: "commit" });
    try {
      await waiting.promise;
      await expect.poll(() => requests).toEqual(expect.arrayContaining(opening));
      if (first === "early") expect(requests).not.toContain("/api/feed");
      else await expect(page).toHaveTitle("Member fixture");
    } finally {
      held.resolve();
    }
    await page.waitForLoadState("load");
    await expect(page).toHaveTitle("Member fixture");
    expect(requests.includes("/api/session")).toBe(service === site);
    for (const path of opening) expect(requests.filter((value) => value === path)).toHaveLength(1);
    await expect.poll(() => assets.some((path) => path.includes("home-feed-"))).toBe(true);
    const home = page.locator(`[data-media-post="${videoId}"]`);
    await expect(home.locator("[data-feed-author]")).toHaveText(videoAuthor.displayName);
    const authorButton = home.getByRole("button", { name: "Open Video author", exact: true });
    await expect(authorButton).toBeVisible();
    if (service === site) {
      await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/api/public/community/app.webmanifest");
      await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/api/public/community/apple-touch-icon.png");
      await expect.poll(() => imageReads).toContain(videoAuthor.avatarRef);
      if (failVideoAvatar) {
        await expect.poll(() => imageReads.some((url) => url.startsWith(videoAuthor.avatarRef + "?_img_retry="))).toBe(true);
        await expect(authorButton.locator('[data-initials="VA"]')).toBeVisible();
      } else {
        await expect(authorButton.locator("img")).toHaveAttribute("src", videoAuthor.avatarRef);
      }
    } else {
      await expect(authorButton.locator('[data-initials="VA"]')).toBeVisible();
      await expect(page.locator('link[rel="manifest"], link[rel="apple-touch-icon"]')).toHaveCount(0);
      expect(imageReads).toEqual([]);
      expect(staticReads).toEqual([]);
    }
    const video = page.locator("[data-media-post] video").first();
    await expect(video).toHaveAttribute("src", (service === site ? "" : service) + playback);
    if (service !== site) await expect(video).toHaveAttribute("crossorigin", "anonymous");
    await expect.poll(() => ranges).toContain(playback);
    await page.evaluate((id) => { location.hash = "song-" + id; }, catalogPostId);
    try {
      await expect.poll(() => requests).toContain(detail);
      if (service === site) {
        await expect.poll(() => requests).toContain("/api/public/live/" + catalogPostId);
      } else {
        await expect(page.getByRole("status", { name: "Loading post" })).toBeVisible();
        expect(staticReads).toEqual([]);
      }
    } finally {
      releaseSong.resolve();
    }
    const song = page.locator(`[data-community-post="${catalogPostId}"]`);
    const authorLink = song.getByRole("link", { name: songAuthor.displayName, exact: true });
    await expect(authorLink).toBeVisible();
    await expect(authorLink).toHaveAttribute("href", "/#profile-" + catalogAuthorId);
    if (service === site) {
      const avatar = song.getByAltText(songAuthor.displayName, { exact: true });
      await expect(avatar).toHaveAttribute("src", songAuthor.avatarRef);
      await expect.poll(() => avatar.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    } else {
      await expect(song.locator('[data-initials="SA"]')).toBeVisible();
      expect(imageReads).toEqual([]);
      expect(staticReads).toEqual([]);
    }
    await page.getByRole("button", { name: "Play Tone", exact: true }).click();
    const audio = page.getByLabel("Audio for Tone", { exact: true });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
    expect(ranges).toContain(catalogAudioPath);
    const cover = page.locator("[data-song-player] img");
    if (service === site) {
      await expect(cover).toHaveAttribute("src", artwork);
      await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(24);
    } else {
      await expect(cover).toHaveCount(0);
      expect(requests).not.toContain(artwork);
      expect(staticReads).toEqual([]);
      await expect(audio).toHaveAttribute("crossorigin", "anonymous");
      await page.getByRole("button", { name: "Post options" }).click();
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "Publication receipt" }).click();
      expect((await download).suggestedFilename()).toMatch(/\.json$/);
      expect(requests).toContain(detail + "/proof");
    }
    expect(page.context().pages().map((tab) => tab.url())).toEqual([site + "/#song-" + catalogPostId]);

    await page.evaluate((id) => { location.hash = "song-" + id; }, broadcastId);
    if (service === site) {
      await expect(page.getByRole("heading", { name: "Preparing the replay" })).toBeVisible();
      expect(requests).toContain("/api/public/live/" + broadcastId);
      // Leave Live so the next replay cannot match the previous heading.
      await page.evaluate((id) => { location.hash = "song-" + id; }, catalogPostId);
      await expect(page.locator("[data-song-player]")).toBeVisible();
    } else {
      await expect(page.getByRole("heading", { name: "Couldn’t load this post" })).toBeVisible();
      await expect(page.locator("[data-song-player]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Post options" })).toHaveCount(0);
      await expect(page.getByRole("menuitem", { name: "Publication receipt" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
    }

    await page.evaluate((id) => { location.hash = "song-" + id; }, otherId);
    if (service === site) {
      await expect(page.getByRole("heading", { name: "Preparing the replay" })).toBeVisible();
    } else {
      await expect(page.getByRole("heading", { name: "Couldn’t load this post" })).toBeVisible();
      const retry = page.getByRole("button", { name: "Try again", exact: true });
      await retry.click();
      await expect(page.getByRole("heading", { name: "This post is gone" })).toBeVisible();
      await expect(retry).toHaveCount(0);
      expect(otherReads).toBe(2);
      expect(imageReads).toEqual([]);
      expect(requests.filter((path) => path.includes(broadcastId))).toEqual([]);
      expect(requests).not.toContain(artwork);
      expect(staticReads).toEqual([]);
      expect(requests.filter((path) => path.startsWith("/api/public/live/"))).toEqual([]);
    }
  });
}
