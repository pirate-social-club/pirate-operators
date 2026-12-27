// In-memory HTTPS routes only. The document's public service and community
// are fixture inputs, not evidence of discovery, name resolution or trust.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { latch } from "../test/media-community-shell-fixture.ts";
import { catalogAuthorId, catalogPostId, communityId, policy } from "./community-fixture.ts";

const sites = {
  handshake: "https://primary.hns.invalid",
  eth: "https://static.eth.invalid",
  gateway: "https://static-eth.gateway.invalid",
};
// Documentation address intercepted in the browser, only for background reads.
const publicOrigin = "https://192.0.2.44";
const client = "/.well-known/pirate-client.json";
const community = "/api/public/community";
const opening = "/api/capabilities/opening";
const videos = "/api/media/feed";
const session = "/api/session";
const id = "00000000-0000-4000-8000-000000000001";
const playback = `/api/media/${id}/playback`;
const title = "Test community";
const feature = /\/community-feed-page-[^/]+\.js$/;
const early = /\/early-reads-[^/]+\.js$/;
const entry = /\/index-[^/]+\.js$/;

// One video track, drawn here without a microphone, camera or audio track.
async function silentClip(browser: Browser) {
  const blank = await browser.newPage();
  try {
    const bytes = await blank.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 96;
      canvas.height = 128;
      const paint = canvas.getContext("2d")!;
      const stream = canvas.captureStream(15);
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (event) => chunks.push(event.data);
      const done = new Promise<void>((finish) => { recorder.onstop = () => finish(); });
      recorder.start();
      for (let n = 0; n < 30; n++) {
        paint.fillStyle = n % 2 ? "#024" : "#035";
        paint.fillRect(0, 0, 96, 128);
        paint.fillStyle = "#fff";
        paint.fillRect(3 * n, 48, 6, 32);
        await new Promise((next) => setTimeout(next, 70));
      }
      recorder.stop();
      await done;
      stream.getTracks().forEach((track) => track.stop());
      return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
    });
    return Buffer.from(bytes);
  } finally {
    await blank.close();
  }
}

async function directory(version: "A" | "B", root: string) {
  const html = await readFile(resolve(root, "index.html"), "utf8");
  const files = new Set((await readdir(resolve(root, "app/assets"), { recursive: true }))
    .map((name) => "/app/assets/" + name));
  function file(pattern: RegExp) {
    const matches = [...files].filter((path) => pattern.test(path));
    expect(matches).toHaveLength(1);
    return matches[0]!;
  }
  return { version, root, html, files, get feature() { return file(feature); } };
}
type Directory = Awaited<ReturnType<typeof directory>>;
type Order = "early" | "entry";

async function profile(
  browser: Browser, site: string, select: () => Directory, clip: Buffer | null,
  first: Order = "early", keepDirectory = false, member?: { signedIn: boolean },
) {
  const mismatch = clip === null;
  const primary = site === sites.handshake;
  const service = primary ? site : publicOrigin;
  const returned = mismatch && !primary ? "0x" + "9".repeat(64) : communityId;
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  const release = latch();
  const forbidden: string[] = [];
  const documents: string[] = [], reads: string[] = [];
  const assets: { path: string; version: string; status: number }[] = [];
  const visits: string[] = [];
  let loaded = select();
  const initial = loaded;
  let held = false;
  // As in lazy-pages, suppress idle prefetch. Still record *every* request,
  // including modulepreload, and reject a warm feature before switching.
  await page.addInitScript(() => Object.defineProperty(navigator, "connection", {
    configurable: true, value: { saveData: true, effectiveType: "4g" },
  }));
  context.on("page", () => forbidden.push("new window"));
  page.on("framenavigated", (frame) => {
    const url = new URL(frame.url());
    if (frame !== page.mainFrame() || url.origin !== site) forbidden.push("off-site navigation");
    else visits.push(url.origin + url.pathname + url.hash);
  });
  await context.routeWebSocket(/.*/, (socket) => {
    forbidden.push("socket");
    void socket.close();
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const { origin, pathname: path } = new URL(request.url());
    const deny = (why: string) => {
      forbidden.push(why);
      return route.abort();
    };
    const headers = await request.allHeaders();
    if (request.method() !== "GET" || request.postData() !== null ||
        ["cookie", "authorization", "x-csrf-token", "x-media-account"].some((key) => key in headers))
      return deny("write or private headers");
    if (request.isNavigationRequest()) {
      if (origin !== site || path !== "/" || request.frame() !== page.mainFrame())
        return deny("unexpected document");
      loaded = select();
      documents.push(loaded.version);
      const body = primary ? loaded.html : loaded.html.replace("<html ",
        `<html data-community-service="${service}" data-community-id="${communityId}" `);
      return route.fulfill({ contentType: "text/html", body });
    }
    if (origin === site && path.startsWith("/app/assets/")) {
      const root = keepDirectory ? loaded : select();
      const found = root.files.has(path);
      assets.push({ path, version: root.version, status: found ? 200 : 404 });
      if (!found) return route.fulfill({ status: 404, contentType: "text/plain", body: "Missing" });
      if ((first === "early" ? entry : early).test(path)) {
        held = true;
        await release.promise;
      }
      return route.fulfill({ path: root.root + path });
    }
    if (origin !== service) return deny("unexpected destination");
    const cors = { "access-control-allow-origin": site };
    const json = (value: object, status = 200) => route.fulfill({ headers: cors, json: value, status });
    reads.push(path);
    if (path === session && primary) return member?.signedIn ? json({
      authenticated: true, communityId, authorId: catalogAuthorId, mossAddress: "0x" + "1".repeat(40),
      csrf: "fixture", creator: null, pendingConnection: null, publicResults: "unavailable", publisher: false,
    }) : json({}, 401);
    if (member && primary && ["/api/profile/owner", "/api/pirate-names/mine", "/api/notifications"].includes(path))
      return json({ error: "not_found" }, 404);
    if (path === client) return json({
      schema: "pirate.community-client-config/1", publicVideo: true, communityId: returned,
      canonicalOrigin: mismatch && primary ? "https://other.invalid" : service,
    });
    if (path === "/.well-known/pirate-community.json") return json({
      schema: "pirate.community-config/4", communityId: returned, chainId: 6343,
      postsContract: "0x" + "4".repeat(40), app: { origin: service },
    });
    if (path === community) return json({ communityId: returned, name: title });
    if (path === opening || path === "/api/capabilities") return json({
      schema: "pirate.community-capabilities/1", policyVersion: policy,
      ...(member ? { membership: false } : {}),
      signIn: false, creatorConnection: false, upload: false, publication: false,
    });
    if (path === videos) return json({
      version: MEDIA_VERSION, cursor: null,
      items: [{ id, authorId: catalogAuthorId, songPostId: catalogPostId, songKey: catalogPostId,
        songRevision: 1, title: "Silent motion", readyAt: 1, playbackUrl: playback, durationMs: 2100 }],
    });
    if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [] });
    if (path === "/api/public/authors") return json({
      schema: "pirate.community-profile-list/1", communityId, profiles: [],
    });
    if (primary && path === "/api/live/posts")
      return json({ schema: "pirate.community-live-posts/1", communityId, livePosts: [] });
    if (primary && path === community + "/app.webmanifest") return json({}, 404);
    if (path !== playback || !clip) return deny("unlisted read");
    const range = /^bytes=(\d+)-(\d*)$/.exec(headers.range ?? "");
    if (!range) return route.fulfill({ headers: cors, contentType: "video/webm", body: clip });
    const start = Number(range[1]), end = Math.min(Number(range[2] || clip.length - 1), clip.length - 1);
    return route.fulfill({
      status: 206, contentType: "video/webm", body: clip.subarray(start, end + 1),
      headers: { ...cors, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${clip.length}` },
    });
  });

  async function open() {
    const expected = [client, community, opening, videos, ...(primary ? [session] : [])];
    try {
      await page.goto(site, { waitUntil: "commit" });
      await expect.poll(() => held).toBe(true);
      await expect.poll(() => reads).toEqual(expect.arrayContaining(expected));
      if (first === "entry") await expect(page).toHaveTitle(title);
      else expect(reads).not.toContain("/api/feed");
      console.log("first reads", site, initial.version, first, service, reads.join(" "));
    } finally {
      release.resolve();
    }
    await page.waitForLoadState("load");
    expect(documents).toEqual([initial.version]);
    for (const pattern of [early, entry, /\/home-feed-.*\.js$/, /\.css$/])
      expect(assets.some((asset) => pattern.test(asset.path) && asset.status === 200)).toBe(true);
    await expect(page).toHaveURL(site + "/");
    if (mismatch) {
      await expect(page.getByText("This is not the live community. Open its canonical address.")).toBeVisible();
      await expect(page).not.toHaveTitle(title);
      await expect(page.locator("[data-media-post], [data-community-post]")).toHaveCount(0);
      expect(reads).not.toContain("/api/feed");
      expect(reads).not.toContain(playback);
      return;
    }
    await expect(page).toHaveTitle(title);
    expect(reads).toContain("/api/feed");
    const video = page.locator(`[data-media-post="${id}"] video`);
    await expect(video).toBeVisible();
    await expect(video).toHaveAttribute("src", (primary ? "" : service) + playback);
    if (!primary) await expect(video).toHaveAttribute("crossorigin", "anonymous");
    return video;
  }

  return {
    page, open, documents, assets, reads, release,
    async [Symbol.asyncDispose]() {
      release.resolve();
      await context.close();
      const important = assets.filter(({ path, status }) =>
        status !== 200 || [feature, early, entry].some((pattern) => pattern.test(path)));
      console.log("named profile", JSON.stringify({ site, documents, visits, service, reads, important, forbidden }));
      expect(forbidden).toEqual([]);
      expect(reads.includes(session)).toBe(primary);
    },
  };
}

test.describe.configure({ mode: "default" });
let generated: Buffer | undefined;
async function recording(browser: Browser) {
  return generated ??= await silentClip(browser);
}

for (const [kind, site] of Object.entries(sites)) {
  for (const first of ["early", "entry"] as const) {
    test(`${kind} anonymous Home plays the generated clip, ${first} first`, async ({ browser }) => {
      const a = await directory("A", "dist/live");
      await using visitor = await profile(browser, site, () => a, await recording(browser), first);
      const video = (await visitor.open())!;
      const sample = () => video.evaluate((el: HTMLVideoElement) =>
        !el.paused && el.videoWidth === 96 && el.videoHeight === 128 ? el.currentTime : 0);
      let start = 0, end = 0;
      await expect.poll(async () => start = await sample()).toBeGreaterThan(0);
      await expect.poll(async () => end = await sample()).toBeGreaterThan(start + 0.1);
      expect(visitor.reads).toContain(playback);
      console.log("decoded 96x128, advancing", kind, first, start, end);
    });
  }

  test(`${kind} rejects a mismatched ${kind === "handshake" ? "origin" : "community"}`, async ({ browser }) => {
    const a = await directory("A", "dist/live");
    await using visitor = await profile(browser, site, () => a, null);
    await visitor.open();
  });
}

test("Settings sign-out retires an unused Home list fetched before entry", async ({ browser }) => {
  const site = sites.handshake;
  const a = await directory("A", "dist/live");
  const member = { signedIn: true };
  await using visitor = await profile(browser, site, () => a, await recording(browser), "early", false, member);
  const { page } = visitor;
  const lists: boolean[] = [];
  await page.route(site + videos, route => {
    lists.push(member.signedIn);
    return member.signedIn ? route.fulfill({ json: { version: MEDIA_VERSION, items: [], cursor: null } })
      : route.fallback();
  });
  await page.route(site + "/api/logout", route => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-csrf-token"]).toBe("fixture");
    member.signedIn = false;
    return route.fulfill({ json: { signedOut: true } });
  });
  const earlyList = page.waitForEvent("requestfinished", request => request.url() === site + videos);
  await page.goto(site, { waitUntil: "commit" });
  await earlyList;
  await page.evaluate(() => { location.hash = "/settings"; });
  visitor.release.resolve();
  await page.getByRole("button", { name: "Sign out", exact: true }).filter({ visible: true }).click();
  await expect(page.getByText("Signed out.")).toBeVisible();
  expect(member.signedIn).toBe(false);
  expect(lists).toEqual([true]);
  await page.evaluate(() => { location.hash = "/"; });
  await expect(page.locator('[data-media-post], [data-video-feed="empty"]')
    .or(page.getByText("Nothing here yet", { exact: true })).first()).toBeVisible();
  console.log("Home lists by sign-in state", lists);
  expect(lists).toEqual([true, false]);
  await expect(page.locator(`[data-media-post="${id}"]`)).toBeVisible();
  expect(await page.evaluate(() => performance.now())).toBeLessThan(30_000);
  expect(visitor.documents).toEqual(["A"]);
});

async function showCommunity(page: Page, site: string) {
  await expect(page.locator("[data-community-page]")).toBeVisible();
  await expect(page).toHaveTitle(title);
  await expect(page).toHaveURL(site + "/#/community");
}

test.describe("name switches directories", () => {
  let b: Directory;
  test.beforeAll(async ({}, info) => {
    info.setTimeout(90_000);
    // Same source, independently emitted with a different asset layout. No
    // alias for removed A paths and no edits to any generated module.
    const { build } = await import("vite");
    const outDir = info.outputPath("version-b");
    await build({
      configFile: resolve("vite.live.config.ts"), logLevel: "error",
      build: { outDir, assetsDir: "app/assets/b" },
    });
    b = await directory("B", outDir);
  });

  for (const [kind, site] of Object.entries(sites)) {
    for (const keep of [true, false]) {
      test(`${kind} old tab ${keep ? "stays on A" : "resolves each request against B"}`, async ({ browser }) => {
        const a = await directory("A", "dist/live");
        expect(b.files.has(a.feature)).toBe(false);
        expect(a.files.has(b.feature)).toBe(false);
        const clip = await recording(browser);
        let selected = a;
        await using old = await profile(browser, site, () => selected, clip, "early", keep);
        await old.open();
        const requests = () => old.assets.filter(({ path }) => path === a.feature);
        expect(requests()).toEqual([]);
        selected = b;
        await using fresh = await profile(browser, site, () => selected, clip);
        await fresh.open();
        await fresh.page.evaluate(() => { location.hash = "/community"; });
        await showCommunity(fresh.page, site);
        const fromB = { version: "B", path: b.feature, status: 200 };
        expect(fresh.assets).toContainEqual(fromB);

        await old.page.bringToFront();
        expect(requests(), "A must still be cold, including speculative reads").toEqual([]);
        await old.page.evaluate(() => { location.hash = "/community"; });
        await expect.poll(requests).toEqual([{
          path: a.feature, version: keep ? "A" : "B", status: keep ? 200 : 404,
        }]);
        if (!keep) {
          await expect(old.page.getByRole("heading", { name: "Community could not be loaded" })).toBeVisible();
          await expect(old.page.getByRole("button", { name: "Go home" })).toBeVisible();
          expect(old.documents).toEqual(["A"]);
          await old.page.getByRole("button", { name: "Reload page" }).click();
        }
        await showCommunity(old.page, site);
        expect(old.documents).toEqual(keep ? ["A"] : ["A", "B"]);
        if (!keep) expect(old.assets).toContainEqual(fromB);
      });
    }
  }
});
