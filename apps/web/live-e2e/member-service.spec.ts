import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { latch } from "../test/media-community-shell-fixture.ts";
import { catalogAudioPath, catalogAuthorId, catalogPostId, communityId, policy, wav } from "./community-fixture.ts";

const videoId = "00000000-0000-4000-8000-000000000001";
const playback = `/api/media/${videoId}/playback`;
const detail = "/api/public/posts/" + catalogPostId;
const artwork = detail + "/artwork";
const proof = detail + "/proof";
const transactionHash = "0x" + "5".repeat(64);
// Raw CIDv1 of the WAV served for this song.
const audioCid = "bafkreibhedcqztb3z2ya2n5j3womqe2hafqbudgucl7vbeosaxtmtdgsnq";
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
const invite = "a1".repeat(32), payment = "b2".repeat(32);
const liveUnavailable = "Live is unavailable on this site";
const profileUnavailable = "Profiles are unavailable on this site";

async function unavailable(tab: Page, heading: string) {
  await expect(tab.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  await expect(tab.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(tab.locator("[data-live-watch]")).toHaveCount(0);
  const back = tab.getByRole("link", { name: "Back to community" });
  await expect(back).toHaveAttribute("href", "/#/community");
  return back;
}

const opening = ["/.well-known/pirate-client.json", "/api/public/community", "/api/capabilities/opening", "/api/media/feed"];

const site = "https://member.invalid";
// Documentation address, intercepted in memory. Never a page destination.
const alternate = "https://192.0.2.44";
test.use({ trace: "retain-on-failure" });

function staticPage(html: string, service: string, expected: string | null) {
  const pin = expected === null ? "" : ` data-community-id="${expected}"`;
  return html.replace("<html ", `<html data-community-service="${service}"${pin} `);
}

// The server cannot choose which community a static page was published for.
// Even two consistent replies have to match the page that started the reads.
for (const first of ["early", "entry"] as const) {
  test(`separate service refuses a different destination or community, ${first} first`, async ({ page }) => {
    const html = await readFile("dist/live/index.html", "utf8");
    const other = "0x" + "3".repeat(64);
    const failure = "This is not the live community. Open its canonical address.";
    for (const [expected, canonicalOrigin, returned] of [
      [communityId, site, communityId],
      [communityId, "https://other.invalid", communityId],
      [communityId, alternate, other],
      [null, alternate, communityId],
      ["invalid", alternate, "invalid"],
    ] as const) {
      const requests: string[] = [];
      const release = latch();
      await page.route("**/*", async (route) => {
        const request = route.request();
        const { origin, pathname } = new URL(request.url());
        if (request.isNavigationRequest()) {
          expect(request.url()).toBe(site + "/");
          return route.fulfill({ contentType: "text/html", body: staticPage(html, alternate, expected) });
        }
        if (pathname.startsWith("/app/assets/")) {
          expect(origin).toBe(site);
          if (pathname.startsWith(first === "early" ? "/app/assets/index-" : "/app/assets/early-reads-") && pathname.endsWith(".js"))
            await release.promise;
          return route.fulfill({ path: "dist/live" + pathname });
        }
        if (!pathname.startsWith("/api/") && !pathname.startsWith("/.well-known/")) return route.abort();
        expect(origin).toBe(alternate);
        expect(request.method()).toBe("GET");
        requests.push(pathname);
        const headers = { "access-control-allow-origin": site };
        if (pathname === "/.well-known/pirate-client.json") {
          release.resolve();
          return route.fulfill({ headers, json: { schema: "pirate.community-client-config/1", canonicalOrigin, communityId: returned } });
        }
        if (pathname === "/api/public/community")
          return route.fulfill({ headers, json: { communityId: returned, name: "Unexpected community", posts: [] } });
        return route.fulfill({ headers, status: 404, json: {} });
      });
      try {
        await page.goto(site, { waitUntil: "commit" });
        await expect(page.getByText(failure)).toBeVisible();
        await expect(page).toHaveURL(site + "/");
        await expect(page).not.toHaveTitle("Unexpected community");
        await expect(page.locator("[data-community-post]")).toHaveCount(0);
        expect(requests).toContain("/.well-known/pirate-client.json");
        expect(requests).not.toContain("/api/session");
        expect(requests).not.toContain("/api/feed");
      } finally {
        release.resolve();
        await page.unrouteAll({ behavior: "wait" });
      }
    }
  });
}

// Let the browser load scripts in a newly opened background tab without
// waiting on Playwright interception. Hold the selected script at its source.
// Only this file uses the throwaway certificates of the two loopback listeners.
test.describe(() => {
  test.use({ ignoreHTTPSErrors: true });
  for (const first of ["early", "entry"] as const) {
    memberCase(false, first);
    memberCase(true, first);
  }
});

type Reply = {
  path?: string; contentType?: string; body?: string | Uint8Array;
  headers?: Record<string, string>; status?: number; json?: unknown;
};
type Handler = (url: URL, req: IncomingMessage) => Promise<Reply>;

async function memberSite(separate: boolean) {
  const pem = execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-subj", "/CN=localhost", "-days", "1", "-keyout", "-", "-out", "-",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const errors: unknown[] = [];
  const servers: https.Server[] = [];
  let answer: Handler;

  async function send(origin: string, req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, origin);
    if (url.origin !== origin) return void res.writeHead(404).end();
    let { path, contentType, body, headers, status = 200, json } = await answer(url, req);
    if (path) {
      if (!/^dist\/live\/app\/assets\/[a-zA-Z0-9_.-]+$/.test(path)) throw new Error("Unexpected asset");
      body = await readFile(path);
      contentType = path.endsWith(".js") ? "text/javascript" :
        path.endsWith(".css") ? "text/css" : path.endsWith(".woff2") ? "font/woff2" : "application/octet-stream";
    } else if (json !== undefined) {
      body = JSON.stringify(json);
      contentType = "application/json";
    }
    res.writeHead(status, { ...headers, "cache-control": "no-store",
      "content-type": contentType ?? "application/octet-stream", "content-length": Buffer.byteLength(body ?? "") });
    res.end(body);
  }

  async function start(host: string) {
    const server = https.createServer({ key: pem, cert: pem });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = "https://" + host + ":" + (server.address() as { port: number }).port;
    server.on("request", (req, res) => {
      void send(origin, req, res).catch((error) => {
        errors.push(error);
        console.error("Member fixture failed", error);
        res.destroy();
      });
    });
    return origin;
  }

  async function close() {
    await Promise.all(servers.map(async (server) => {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }));
    if (errors.length) throw new AggregateError(errors, "Member fixture failed");
  }

  try {
    const site = await start("localhost");
    // Only the API and media may use a numeric origin, never a page.
    const service = separate ? await start("127.0.0.1") : site;
    return { site, service, handle(handler: Handler) { answer = handler; }, [Symbol.asyncDispose]: close };
  } catch (error) {
    await close();
    throw error;
  }
}

function memberCase(separate: boolean, first: "early" | "entry") {
  test(`built member page, ${separate ? "separate" : "default"} service, ${first} first`, async ({ page }) => {
    await using fixture = await memberSite(separate);
    const { site, service } = fixture;
    const html = await readFile("dist/live/index.html", "utf8");
    const requests: string[] = [], assets: string[] = [], ranges: string[] = [];
    const context = page.context();
    let held = latch(), waiting = latch(), configRead = latch();
    let tabReported: Promise<void> | undefined;
    const releaseSong = latch();
    const staticReads: string[] = [], imageReads: string[] = [];
    const failVideoAvatar = service === site && first === "entry";
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]!);
    const broadcast = {
      schema: "pirate.community-live-post/1", postId: broadcastId, title: "Listed replay",
      slug: "listed-replay", postUrl: "/posts/listed-replay/", state: "ended",
      startedAtMs: 1, endedAtMs: 2, replayUntilMs: Date.now() + 60_000,
    };
    const onAir = {
      schema: broadcast.schema, postId: "0x" + "cd".repeat(32), title: "Open broadcast",
      slug: "open-broadcast", postUrl: "/posts/open-broadcast/", state: "live",
      startedAtMs: Date.now(), replayUntilMs: broadcast.replayUntilMs,
    };
    let showLive = false;
    let otherReads = 0;
    const tone = wav();
    const clip = await readFile("node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4");
    // A failed image may already have disappeared by the time we inspect the player.
    const leaks: string[] = [], navigations: string[] = [];
    context.on("request", (request) => {
      const wire = [request.url(), request.postData(), ...Object.values(request.headers())].join(" ");
      if (wire.includes(invite) || wire.includes(payment)) leaks.push(request.resourceType());
      const { origin, pathname, search } = new URL(request.url());
      if (request.isNavigationRequest() && (origin !== site ||
          pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")))
        navigations.push(pathname);
      if (request.resourceType() === "image" && pathname.startsWith("/api/"))
        imageReads.push(pathname + search);
      if (service !== site && origin === site &&
          (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")))
        staticReads.push(pathname + search);
    });
    fixture.handle(async (url, request) => {
      const { origin, pathname: path } = url;
      if (origin === site && (path === "/" || path === onAir.postUrl)) {
        await tabReported;
        return {
          contentType: "text/html",
          body: service === site ? html : staticPage(html, service, communityId),
        };
      }
      if (path.startsWith("/app/assets/")) {
        expect(origin).toBe(site);
        assets.push(path);
        if (path.startsWith(first === "early" ? "/app/assets/index-" : "/app/assets/early-reads-") && path.endsWith(".js")) {
          waiting.resolve();
          await held.promise;
        }
        return { path: "dist/live" + path };
      }
      if (!path.startsWith("/api/") && !path.startsWith("/.well-known/")) return { status: 404 };
      if (path === "/.well-known/pirate-client.json") configRead.resolve();
      requests.push(path);
      if (separate && path.includes("/engagement"))
        expect(url.href).toBe(service + detail + "/engagement");
      expect(request.method).toBe("GET");
      expect(request.headers["sec-fetch-mode"]).not.toBe("navigate");
      if (service !== site && origin === site) {
        return { status: 404, contentType: "text/plain", body: "File not found" };
      }
      expect(origin).toBe(service);
      const headers = request.headers;
      if (service !== site) {
        for (const name of ["cookie", "authorization", "x-csrf-token", "x-media-account"])
          expect(headers[name]).toBeUndefined();
      }
      const cors = { "access-control-allow-origin": site };
      const json = (value: object, status = 200) => ({ status, json: value, headers: cors });
      if (path === "/api/session") return json({}, 401);
      if (path === "/.well-known/pirate-client.json")
        return json({ schema: "pirate.community-client-config/1", canonicalOrigin: service, communityId, publicVideo: true, apiBase: "https://other.invalid" });
      if (path === "/api/public/community")
        return json({ communityId, name: "Member fixture", avatarUrl: communityAvatar, coverUrl: communityCover });
      if (path === "/api/public/authors") {
        const ids = url.searchParams.get("ids")!.split(",");
        return json({
          schema: "pirate.community-profile-list/1", communityId,
          profiles: [videoAuthor, songAuthor].filter((row) => ids.includes(row.authorId)),
        });
      }
      if (path === videoAuthor.avatarRef || path === songAuthor.avatarRef || path === communityAvatar || path === communityCover) {
        // Exercise the real avatar retry and eventual fallback in one ordinary run.
        if (path === videoAuthor.avatarRef && failVideoAvatar) return json({}, 404);
        return { contentType: "image/png", body: Buffer.from(png, "base64") };
      }
      if (path.startsWith("/api/capabilities"))
        return json({ schema: "pirate.community-capabilities/1", policyVersion: policy, signIn: false, upload: false, publication: false });
      if (path === "/api/feed")
        return json({ schema: "pirate.community-feed/1", communityId, posts: [], livePosts: showLive ? [onAir, broadcast] : [broadcast] });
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
          return { status: 404, headers: cors, contentType: "text/plain", body: "File not found" };
        return json({ error: "public_song_not_found" }, 404);
      }
      if (path === detail) {
        await releaseSong.promise;
        return json({
          manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId, title: "Tone", language: "en", rating: "general" },
          artworkUrl: artwork, audioUrl: catalogAudioPath, postUrl: "/#song-" + catalogPostId, transactionHash,
        });
      }
      if (path === artwork)
        return {
          contentType: "image/svg+xml",
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24"/></svg>',
        };
      if (path === proof) {
        expect(url.href).toBe(service + proof);
        return json({
          schema: "pirate.community-publication-proof/1", transactionHash,
          post: {
            schema: "pirate.community-post/3", communityId, postId: catalogPostId, authorId: catalogAuthorId,
            revision: 1, media: [
              { role: "artwork", uri: "ipfs://bafkreica3tnn4pbz4g4vrw6ymg2s5r2ecdm66szkluwtrhbvceme4a5qd4" },
              { role: "audio", uri: "ipfs://" + audioCid },
            ],
          },
        });
      }
      if (path === catalogAudioPath || path === playback) {
        const bytes = path === playback ? clip : tone;
        const range = headers.range ?? "";
        ranges.push(path);
        expect(range).toMatch(/^bytes=\d+-\d*$/);
        const [start, end] = range.slice(6).split("-");
        const last = Math.min(Number(end || bytes.length - 1), bytes.length - 1);
        return {
          status: 206, contentType: path === playback ? "video/mp4" : "audio/wav", body: bytes.subarray(Number(start), last + 1),
          headers: { ...cors, "accept-ranges": "bytes", "content-range": `bytes ${start}-${last}/${bytes.length}` },
        };
      }
      return json({}, 404);
    });
    // Hold one script until the first has produced an observable result.
    async function openTab(path: string, heading?: string, link?: Locator) {
      held = latch();
      waiting = latch();
      configRead = latch();
      // A document that arrives while Playwright still attaches to a tab the
      // browser opened can load without a "page" event. Send it after the event.
      const reported = latch();
      if (link) tabReported = reported.promise;
      const tab = await (link ? Promise.all([
        context.waitForEvent("page"), link.click({ button: "middle", delay: 50 }),
      ]).then(([opened]) => opened) : context.newPage()).finally(reported.resolve);
      try {
        if (!link) await tab.goto(site + path, { waitUntil: "commit" });
        await waiting.promise;
        if (first === "early") await configRead.promise;
        else if (heading) await unavailable(tab, heading);
        else await expect(tab).toHaveTitle("Member fixture");
      } finally {
        held.resolve();
      }
      await tab.waitForLoadState("load");
      await expect(tab).toHaveURL(site + path);
      return tab;
    }
    async function direct(path: string, heading: string, link?: Locator) {
      const tab = await openTab(path, heading, link);
      const back = await unavailable(tab, heading);
      await back.click();
      await expect(tab).toHaveURL(site + "/#/community");
      await expect(tab.locator("[data-community-page]")).toBeVisible();
      await tab.close();
    }

    await page.goto(site, { waitUntil: "commit" });
    try {
      await waiting.promise;
      await expect.poll(() => requests).toEqual(expect.arrayContaining(opening));
      if (first === "early") {
        expect(requests).not.toContain("/api/feed");
        // The held application must use the same destination as the first reads.
        await page.evaluate(() => {
          document.documentElement.setAttribute("data-community-service", "https://other.invalid");
          document.documentElement.setAttribute("data-community-id", "0x" + "9".repeat(64));
        });
      } else await expect(page).toHaveTitle("Member fixture");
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
    if (service !== site) {
      await authorButton.click();
      await expect(page).toHaveURL(site + "/#profile-" + videoAuthor.authorId);
      await unavailable(page, profileUnavailable);
      await page.goBack();
      await expect(authorButton).toBeVisible();
    }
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
    await expect(page.getByRole("button", { name: /Retry comments|Retry change|Join to comment/ })).toHaveCount(0);
    if (separate)
      await expect.poll(() => requests.filter(path => path.includes("/engagement"))).toEqual([detail + "/engagement"]);
    const copyCid = page.getByRole("menuitem", { name: "Copy IPFS CID", exact: true });
    const cover = page.locator("[data-song-player] img");
    if (service === site) {
      await expect(cover).toHaveAttribute("src", artwork);
      await expect.poll(() => cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(24);
    } else {
      await expect(cover).toHaveCount(0);
      expect(requests).not.toContain(artwork);
      expect(staticReads).toEqual([]);
      await expect(audio).toHaveAttribute("crossorigin", "anonymous");
      await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: site });
      const options = page.getByRole("button", { name: "Post options" });
      const copied = page.getByText("CID copied", { exact: true });
      const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
      // Refuse the first write after the browser receives the promised audio text.
      const refused = await page.evaluateHandle(async () => {
        await navigator.clipboard.writeText("before copy");
        const attempts: string[] = [];
        const write = navigator.clipboard.write;
        navigator.clipboard.write = async ([item]) => {
          navigator.clipboard.write = write;
          attempts.push(await (await item.getType("text/plain")).text());
          throw new DOMException("Permission denied", "NotAllowedError");
        };
        return attempts;
      });
      expect(requests).not.toContain(proof);
      await options.click();
      await copyCid.click();
      await expect(page.getByText("Couldn’t copy the CID.", { exact: true })).toBeVisible();
      expect(await refused.jsonValue()).toEqual([audioCid]);
      expect(await clipboard()).toBe("before copy");
      await expect(copied).toHaveCount(0);
      await expect(page.getByRole("menu")).toHaveCount(0);
      expect(requests.filter(path => path === proof)).toEqual([proof]);

      await options.click();
      await copyCid.click();
      await expect(copied).toBeVisible();
      expect(await clipboard()).toBe(audioCid);
      await expect(page.getByRole("menu")).toHaveCount(0);
      expect(requests.filter(path => path === proof)).toEqual([proof, proof]);
    }
    expect(page.context().pages().map((tab) => tab.url())).toEqual([site + "/#song-" + catalogPostId]);

    if (service !== site) {
      // Finish the one-second song and the clipboard interaction before
      // opening the author in a background tab with a real middle click.
      await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.ended)).toBe(true);
      await expect(page.getByRole("button", { name: "Play Tone", exact: true })).toBeVisible();
      // Confirm both window focus and the pointer target before the middle click.
      await page.bringToFront();
      await authorLink.hover();
      await authorLink.focus();
      await expect(authorLink).toBeFocused();
      await expect.poll(() => authorLink.evaluate(link =>
        document.hasFocus() && link.matches(":focus:hover"))).toBe(true);
      await expect(authorLink).toHaveAttribute("href", "/#profile-" + catalogAuthorId);
      await direct("/#profile-" + catalogAuthorId, profileUnavailable, authorLink);
      await authorLink.click();
      await expect(page).toHaveURL(site + "/#profile-" + catalogAuthorId);
      await unavailable(page, profileUnavailable);
    }
    await page.evaluate((id) => { location.hash = "song-" + id; }, broadcastId);
    if (service === site) {
      await expect(page.getByRole("heading", { name: "Preparing the replay" })).toBeVisible();
      expect(requests).toContain("/api/public/live/" + broadcastId);
      // Leave Live so the next replay cannot match the previous heading.
      await page.evaluate((id) => { location.hash = "song-" + id; }, catalogPostId);
      await expect(page.locator("[data-song-player]")).toBeVisible();
    } else {
      await unavailable(page, liveUnavailable);
      await expect(page.locator("[data-song-player]")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Post options" })).toHaveCount(0);
      await expect(copyCid).toHaveCount(0);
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
      await direct("/#/live-invite/" + invite, liveUnavailable);
      await direct("/#/live-payment/" + payment, liveUnavailable);
      await direct(onAir.postUrl, liveUnavailable);
    }

    showLive = true;
    const feed = await openTab("/");
    const card = feed.locator(`[data-live-post="${onAir.postId}"]`);
    await expect(card).toContainText(onAir.title);
    if (service === site) {
      await expect(card.getByRole("link")).toHaveAttribute("href", onAir.postUrl);
    } else {
      await expect(card.getByText(liveUnavailable, { exact: true })).toBeVisible();
      await expect(card.locator("a")).toHaveCount(0);
    }
    await feed.evaluate(() => { location.hash = "/community"; });
    for (const post of [onAir, broadcast]) {
      const row = feed.locator(`[data-community-post="${post.postId}"]`);
      await expect(row).toContainText(post.title);
      if (service === site) {
        await expect(row.locator(`a[href="${post.postUrl}"]`)).toHaveCount(2);
      } else {
        await expect(row.getByText(liveUnavailable, { exact: true })).toBeVisible();
        await expect(row.locator("a")).toHaveCount(0);
      }
    }
    if (service !== site) {
      await feed.evaluate((id) => { location.hash = "/live-invite/" + id; }, invite);
      await unavailable(feed, liveUnavailable);
      expect(leaks).toEqual([]);
      expect(requests.filter((path) => path.startsWith("/api/public/authors/") ||
        path.startsWith("/api/live/") || path.startsWith("/api/public/live") || path === "/api/session")).toEqual([]);
      expect(imageReads).toEqual([]);
      expect(requests).not.toContain(artwork);
      expect(staticReads).toEqual([]);
    }
    await feed.close();
    expect(navigations).toEqual([]);
  });
}
