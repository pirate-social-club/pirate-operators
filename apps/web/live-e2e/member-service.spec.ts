import { expect, test, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { latch } from "../test/media-community-shell-fixture.ts";
import { catalogAudioPath, catalogAuthorId, catalogPostId, communityId, policy, wav } from "./community-fixture.ts";

const defaultSite = "https://member.invalid";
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

test.use({ trace: "retain-on-failure" });

async function localDocument(html: string) {
  let requests = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    requests++;
    res.writeHead(200, { "content-type": "text/html", "content-length": Buffer.byteLength(html) });
    res.end(html);
  });
  await new Promise<void>((ready, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", ready);
  });
  return {
    site: `http://localhost:${(server.address() as { port: number }).port}`,
    count: () => requests,
    async [Symbol.asyncDispose]() {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

// Match the request data used by the existing fixture without installing a
// browser route. The document and assets use HTTP, the separate API uses TLS.
type Reply = {
  path?: string; contentType?: string; body?: string | Uint8Array;
  headers?: Record<string, string>; status?: number; json?: unknown;
};
type Fixture = (route: {
  request(): {
    url(): string; method(): string; isNavigationRequest(): boolean;
    allHeaders(): Promise<Record<string, string | undefined>>;
  };
  fulfill(response: Reply): Promise<void>;
  abort(): Promise<void>;
}) => Promise<void>;

async function localFixture() {
  // Ephemeral loopback-only material held in this test worker.
  const pem = execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-subj", "/CN=localhost", "-days", "1", "-keyout", "-", "-out", "-",
  ], { stdio: ["ignore", "pipe", "ignore"] });
  const documents: string[] = [], errors: unknown[] = [];
  let handle: Fixture;
  async function serve(origin: string, req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url!, origin);
    if (url.origin !== origin) return void res.writeHead(404).end();
    const navigation = req.headers["sec-fetch-mode"] === "navigate";
    if (navigation) documents.push(url.pathname);
    if (navigation || url.pathname.endsWith(".js") && /\/(index-|early-reads-)/.test(url.pathname))
      console.log("[listener]", documents.length, url.pathname);
    await handle({
      request: () => ({
        url: () => url.href, method: () => req.method!, isNavigationRequest: () => navigation,
        allHeaders: async () => Object.fromEntries(Object.entries(req.headers).map(([k, v]) =>
          [k, Array.isArray(v) ? v.join(",") : v])),
      }),
      async abort() { res.writeHead(404).end(); },
      async fulfill({ path, contentType, body, headers, status = 200, json }) {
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
      },
    });
  }
  const servers = [http.createServer(), https.createServer({ key: pem, cert: pem })];
  async function close() {
    await Promise.all(servers.map(async (server) => {
      if (!server.listening) return;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }));
  }
  async function start(server: http.Server | https.Server, scheme: string) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const origin = scheme + "://localhost:" + (server.address() as { port: number }).port;
    server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      void serve(origin, req, res).catch((error) => {
        errors.push(error);
        console.error("Listener refused request", error);
        res.destroy();
      });
    });
    return origin;
  }
  try {
    return {
      site: await start(servers[0]!, "http"), service: await start(servers[1]!, "https"),
      install(fixture: Fixture) { handle = fixture; },
      count: () => documents.length, errors, [Symbol.asyncDispose]: close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const variants: [string, "early" | "entry", ("intercepted" | "served" | "listeners")?][] = [
  [defaultSite, "early"], [defaultSite, "entry"], [alternate, "early"], [alternate, "entry"],
  [alternate, "early", "intercepted"], [alternate, "early", "served"],
];
variants.push([alternate, "early", "listeners"]);
for (const [configured, first, delivery] of variants) {
  test.describe(() => {
  if (delivery === "listeners") test.use({ ignoreHTTPSErrors: true });
  const title = `built member page, ${configured === defaultSite ? "default" : "separate"} service, ${first} first`;
  test(delivery ? title + ", document " + delivery : title, async ({ page }) => {
    const started = performance.now();
    const html = await readFile("dist/live/index.html", "utf8");
    await using listeners = delivery === "listeners" ? await localFixture() : null;
    const service = listeners?.service ?? configured;
    const memberDocument = service === defaultSite ? html : html.replace("<html ", `<html data-community-service="${service}" `);
    await using local = delivery && !listeners ? await localDocument(memberDocument) : null;
    const site = listeners?.site ?? local?.site ?? defaultSite;
    const mark = (step: string) => {
      if (service !== site) console.log(`[profile ${delivery ?? first} +${Math.round(performance.now() - started)}ms] ${step}`);
    };
    if (service !== site) {
      // Observe the actual target without changing focus, cancelling the event or retrying the click.
      page.on("console", (message) => {
        if (message.text().startsWith("profile auxclick ")) mark(message.text());
      });
      await page.addInitScript((expected) => {
        document.addEventListener("auxclick", (event) => {
          const target = event.target instanceof Element ? event.target.closest("a") : null;
          const matches = target?.getAttribute("href") === expected;
          console.debug(`profile auxclick button=${event.button} trusted=${event.isTrusted} expectedLink=${matches}`);
        }, { capture: true, passive: true });
      }, "/#profile-" + catalogAuthorId);
    }
    const requests: string[] = [], assets: string[] = [], ranges: string[] = [];
    const context = page.context();
    let held = latch(), waiting = latch(), configRead = latch();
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
    const leaks: string[] = [];
    context.on("request", (request) => {
      const wire = [request.url(), request.postData(), ...Object.values(request.headers())].join(" ");
      if (wire.includes(invite) || wire.includes(payment)) leaks.push(request.resourceType());
      const { origin, pathname, search } = new URL(request.url());
      if (request.resourceType() === "image" && pathname.startsWith("/api/"))
        imageReads.push(pathname + search);
      if (service !== site && origin === site &&
          (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")))
        staticReads.push(pathname + search);
    });
    // Only the root document in the served variant reaches the loopback listener.
    const intercept = (url: URL) => url.origin !== site || url.pathname !== "/";
    const answer: Fixture = async (route) => {
      const request = route.request();
      const { origin, pathname: path } = new URL(request.url());
      if (origin === site && (path === "/" || path === onAir.postUrl))
        return route.fulfill({
          contentType: "text/html",
          body: memberDocument,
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
      if (path === "/.well-known/pirate-client.json") configRead.resolve();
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
    };
    if (listeners) listeners.install(answer);
    else await context.route(delivery === "served" ? intercept : "**/*", (route) => answer({
      request: () => route.request(),
      fulfill: ({ body, ...options }) => route.fulfill({ ...options, body: body instanceof Uint8Array ? Buffer.from(body) : body }),
      abort: () => route.abort(),
    }));
    // Hold one script until the first has produced an observable result.
    async function openTab(path: string, heading?: string, link?: Locator) {
      held = latch();
      waiting = latch();
      configRead = latch();
      if (link) mark("begin middle click");
      const tab = link ? await Promise.all([
        context.waitForEvent("page").then((opened) => { mark("page created"); return opened; }),
        link.click({ button: "middle" }).then(() => mark("middle click completed")),
      ]).then(([opened]) => opened) : await context.newPage();
      try {
        if (!link) await tab.goto(site + path, { waitUntil: "commit" });
        await waiting.promise;
        if (first === "early") await configRead.promise;
        else if (heading) await unavailable(tab, heading);
        else await expect(tab).toHaveTitle("Member fixture");
      } finally {
        held.resolve();
        if (link) mark("released held script");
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

    mark("open Home");
    await page.goto(site, { waitUntil: "commit" });
    try {
      await waiting.promise;
      await expect.poll(() => requests).toEqual(expect.arrayContaining(opening));
      if (first === "early") {
        expect(requests).not.toContain("/api/feed");
        // The held application must use the same destination as the first reads.
        await page.evaluate(() => document.documentElement.setAttribute("data-community-service", "https://other.invalid"));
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
      mark("video range requested");
      await authorButton.click();
      await expect(page).toHaveURL(site + "/#profile-" + videoAuthor.authorId);
      await unavailable(page, profileUnavailable);
      await page.goBack();
      await expect(authorButton).toBeVisible();
      mark("returned from video profile");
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
      const receipt = await download;
      expect(receipt.suggestedFilename()).toMatch(/\.json$/);
      expect(await receipt.failure()).toBeNull();
      mark("receipt completed");
      await expect(page.getByRole("menu")).toHaveCount(0);
      mark("menu closed");
      expect(requests).toContain(detail + "/proof");
    }
    expect(page.context().pages().map((tab) => tab.url())).toEqual([site + "/#song-" + catalogPostId]);

    if (service !== site) {
      await direct("/#profile-" + catalogAuthorId, profileUnavailable, authorLink);
      if (listeners) expect(listeners.count()).toBe(2);
      if (local) expect(local.count()).toBe(delivery === "served" ? 2 : 0);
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
    if (listeners) expect(listeners.errors).toEqual([]);
  });
  });
}
