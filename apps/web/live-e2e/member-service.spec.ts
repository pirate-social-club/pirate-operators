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
const opening = ["/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening", "/api/media/feed"];

for (const [service, first] of [[site, "early"], [alternate, "early"], [alternate, "entry"]] as const) {
  test(`built member page, ${service === site ? "default" : "separate"} service, ${first} first`, async ({ page }) => {
    const html = await readFile("dist/live/index.html", "utf8");
    const requests: string[] = [], assets: string[] = [], ranges: string[] = [];
    const held = latch();
    const waiting = latch();
    const tone = wav();
    const clip = await readFile("node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4");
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
      if (path === "/api/public/community") return json({ communityId, name: "Member fixture" });
      if (path.startsWith("/api/capabilities"))
        return json({ schema: "pirate.community-capabilities/1", policyVersion: policy, signIn: false, upload: false, publication: false });
      if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [] });
      if (path === "/api/media/feed")
        return json({
          version: MEDIA_VERSION, cursor: null,
          items: [{ id: videoId, songPostId: catalogPostId, songKey: catalogPostId, songRevision: 1,
            title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl: playback }],
        });
      if (path === detail)
        return json({
          manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId, title: "Tone", language: "en", rating: "general" },
          audioUrl: catalogAudioPath, postUrl: "/#song-" + catalogPostId, transactionHash: "0x" + "5".repeat(64),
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
    const video = page.locator("[data-media-post] video").first();
    await expect(video).toHaveAttribute("src", (service === site ? "" : service) + playback);
    if (service !== site) await expect(video).toHaveAttribute("crossorigin", "anonymous");
    await expect.poll(() => ranges).toContain(playback);
    await page.evaluate((id) => { location.hash = "song-" + id; }, catalogPostId);
    await page.getByRole("button", { name: "Play Tone", exact: true }).click();
    expect(requests).toContain(detail);
    const audio = page.getByLabel("Audio for Tone", { exact: true });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(0);
    expect(ranges).toContain(catalogAudioPath);
    if (service !== site) {
      await expect(audio).toHaveAttribute("crossorigin", "anonymous");
      await page.getByRole("button", { name: "Post options" }).click();
      const download = page.waitForEvent("download");
      await page.getByRole("menuitem", { name: "Publication receipt" }).click();
      expect((await download).suggestedFilename()).toMatch(/\.json$/);
      expect(requests).toContain(detail + "/proof");
    }
    expect(page.context().pages().map((tab) => tab.url())).toEqual([site + "/#song-" + catalogPostId]);
  });
}
