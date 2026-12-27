// The release packer runs outside the browser. Only HTTPS traffic is doubled.
// No signing here. The fixed nonce replays the shared site test vector.
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { catalogAuthorId, catalogPostId, catalogAudioPath, policy } from "./community-fixture.ts";

const { answer, publicKey } = JSON.parse(readFileSync("../../test/fixtures/phone-address.json", "utf8"));
const { origin, communityId } = answer;
const canonicalOrigin = "https://community.hns1";
const proof = "/.well-known/pirate-address.json";
const name = "Test community";
const entry = /\/index-[^/]+\.js$/;
const early = /\/early-reads-[^/]+\.js$/;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
let root: string, site: string;
test.describe.configure({ mode: "default" });
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });

test.beforeAll(async ({}, info) => {
  info.setTimeout(120_000);
  root = await mkdtemp(join(tmpdir(), "member-page-"));
  const bundle = join(root, "bundle");
  const build = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { buildMemberBundle } from "./scripts/build-member-bundle.ts";
    console.log(JSON.stringify(await buildMemberBundle({ sourceCommit: process.argv[1], outDir: process.argv[2] })));
  `, sourceCommit, bundle], { encoding: "utf8" });
  const built = JSON.parse(build.trim().split("\n").at(-1)!);
  const packer = join(bundle, "pack-member.mjs");
  expect(digest(await readFile(packer))).toBe(built.packerSha256);
  expect(digest(await readFile(join(bundle, "inventory.json")))).toBe(built.inventorySha256);
  const pack = (out: string, options: Record<string, string> = {}) => {
    const args = { bundle, "out-dir": join(root, out), "inventory-sha256": built.inventorySha256,
      version: built.version, "source-commit": sourceCommit, "canonical-origin": canonicalOrigin,
      "community-id": communityId, service: origin, generation: "2", "public-key": publicKey, ...options };
    return spawnSync(process.execPath, [packer, ...Object.entries(args).flatMap(([key, value]) => ["--" + key, value])],
      { cwd: root, env: { PATH: "" }, encoding: "utf8" });
  };
  const a = pack("A"), copy = pack("copy"), moved = pack("moved", { service: "https://192.0.2.8:8443" });
  for (const run of [a, copy, moved]) expect(run.status, run.stderr).toBe(0);
  expect(a.stdout).toEqual(copy.stdout);
  const receipt = JSON.parse(a.stdout);
  const car = await readFile(join(root, "A/car/site.car"));
  expect(car.equals(await readFile(join(root, "copy/car/site.car")))).toBe(true);
  expect(receipt).toMatchObject({ schema: "pirate.member-pack/1", version: built.version,
    sourceCommit, communityId, canonicalOrigin, service: origin, generation: 2, publicKey,
    inventorySha256: built.inventorySha256, carSha256: digest(car) });
  expect(receipt.rootCid).not.toBe(JSON.parse(moved.stdout).rootCid);
  const budget = JSON.parse(await readFile(join(root, "A/budget.json"), "utf8"));
  expect(budget.limitGzipBytes).toBe(165_000);
  expect(budget.totalGzipBytes).toBeLessThanOrEqual(165_000);
  expect(receipt.withinBudget).toBe(true);
  const { address, early, app, ordinary } = built.homeGzipBytes;
  expect(ordinary).toBe(early + app);
  expect(budget.totalGzipBytes).toBe(address + ordinary);
  console.log("Home gzip bytes", JSON.stringify(built.homeGzipBytes));
  expect(budget.totalGzipBytes).toBeGreaterThan(0);
  console.log("member initial gzip bytes", budget.totalGzipBytes, "limit", budget.limitGzipBytes, receipt.rootCid);
  const invalid: Record<string, string>[] = [{ version: "wrong" }, { "source-commit": "0".repeat(40) },
    { "inventory-sha256": "0".repeat(64) }, { generation: "1" }, { "public-key": publicKey + "=" },
    { "canonical-origin": origin }, { service: origin + "/path" }, { service: canonicalOrigin }];
  for (const change of invalid)
    expect(pack("refused", change).status).toBe(1);
  await appendFile(join(bundle, "app/extra.js"), "extra");
  expect(pack("extra").status).toBe(1);
  site = join(root, "A/site");
});
test.afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function phone(page: Page, host: string, missing?: RegExp, fallback = false) {
  const reads: string[] = [], assets: string[] = [], refused: string[] = [];
  let reply = answer, redirect = false;
  const rules = await readFile(join(site, "_redirects"), "utf8");
  await page.addInitScript(({ fallback }) => {
    const random = crypto.getRandomValues.bind(crypto);
    Object.defineProperty(crypto, "getRandomValues", { value: (bytes: Uint8Array<ArrayBuffer>) =>
      bytes instanceof Uint8Array && bytes.length === 32 ? bytes.fill(0xcd) : random(bytes) });
    if (fallback) Object.defineProperty(crypto.subtle, "importKey", { value: async () => {
      throw new DOMException("unsupported", "NotSupportedError");
    } });
    Object.defineProperty(navigator, "connection", { configurable: true, value: { saveData: true } });
  }, { fallback });
  await page.route("**/*", async route => {
    const request = route.request();
    const { origin: destination, pathname: path, search } = new URL(request.url());
    const headers = await request.allHeaders();
    const deny = () => { refused.push(path); return route.abort(); };
    if (request.method() !== "GET" || headers.cookie || headers.authorization) return deny();
    if (request.isNavigationRequest()) {
      if (destination !== host || request.frame() !== page.mainFrame()) return deny();
      if (path !== "/" && !rules.split("\n").some(line => {
        const [pattern, to, status] = line.split(" ");
        return to === "/index.html" && status === "200" && (pattern === path ||
          (pattern.endsWith("*") && path.startsWith(pattern.slice(0, -1))));
      })) return deny();
      return route.fulfill({ path: join(site, "index.html") });
    }
    if (destination === host && path.startsWith("/app/")) {
      assets.push(path);
      if (missing?.test(path)) return route.fulfill({ status: 404, body: "Missing" });
      return route.fulfill({ path: join(site, path) });
    }
    if (destination !== origin || headers.origin !== host || headers.referer) return deny();
    reads.push(path);
    const cors = { "access-control-allow-origin": host, "cache-control": "no-store" };
    const json = (json: object) => route.fulfill({ headers: cors, json });
    if (path === proof) {
      if (search !== "?nonce=" + answer.nonce) return deny();
      if (reply === 502) return route.fulfill({ status: 502, headers: cors, body: "Restarting" });
      if (redirect) return route.fulfill({ status: 302, headers: { ...cors, location: origin + "/another" } });
      return json(reply);
    }
    if (path === "/.well-known/pirate-client.json") return json({
      schema: "pirate.community-client-config/1", communityId, canonicalOrigin, publicVideo: true,
    });
    if (path === "/api/public/community") return json({ communityId, name });
    if (path === "/api/feed") return json({ schema: "pirate.community-feed/1", communityId, posts: [] });
    if (path === "/api/media/feed") return json({ version: MEDIA_VERSION, items: [], cursor: null });
    if (path === "/api/capabilities/opening" || path === "/api/capabilities") return json({
      schema: "pirate.community-capabilities/1", policyVersion: policy,
      signIn: false, creatorConnection: false, upload: false, publication: false,
    });
    return deny();
  });
  return { reads, assets, refused, setReply(value: unknown) { reply = value; redirect = value === null; } };
}

for (const host of ["https://community.eth", "https://community.eth.gateway.invalid"]) {
  test("packed member app opens and reloads on " + host, async ({ page }) => {
    const visitor = await phone(page, host, undefined, host.endsWith(".invalid"));
    await page.goto(host + "/#/community");
    await expect(page.locator("[data-community-page]")).toBeVisible();
    await expect(page).toHaveTitle(name);
    expect(visitor.assets.some(path => early.test(path))).toBe(true);
    expect(visitor.reads[0]).toBe(proof);
    expect(visitor.reads).toContain("/api/feed");
    const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    expect(csp).toContain("frame-src https://account.megaeth.com");
    expect(csp).not.toContain("*");
    expect(csp).toContain(origin);
    await expect(page.locator("body")).not.toContainText(new URL(origin).hostname);
    await page.goto(host + "/wallet?return=1");
    await expect(page).toHaveTitle(name);
    await page.reload();
    await expect(page).toHaveURL(host + "/wallet?return=1");
    await expect(page).toHaveTitle(name);
    expect(visitor.refused).toEqual([]);
  });
}
const host = "https://community.eth.gateway.invalid";
const failure = "This community cannot be reached.";
test("wrong, malformed, replayed and redirected answers stop before either app script", async ({ page }) => {
  const visitor = await phone(page, host);
  for (const change of [{ origin: "https://192.0.2.2" }, { nonce: "0".repeat(64) },
    { communityId: "0x" + "0".repeat(64) }, { revision: 1 }, { revision: "7" },
    { extra: true }, { schema: undefined }, { signature: "A".repeat(86) }, null]) {
    visitor.setReply(change && { ...answer, ...change });
    await page.goto(host);
    await expect(page.getByText(failure, { exact: true })).toBeVisible();
    expect(visitor.reads.splice(0)).toEqual([proof]);
    expect(visitor.assets.some(path => early.test(path) || entry.test(path))).toBe(false);
  }
  expect(visitor.refused).toEqual([]);
});
test("a missing optional script leaves a usable page and a move ends the old tab", async ({ page }) => {
  const visitor = await phone(page, host, early);
  await page.goto(host + "/#/community");
  await expect(page.locator("[data-community-page]")).toBeVisible();
  await expect(page).toHaveTitle(name);
  visitor.setReply({ ...answer, origin: "https://192.0.2.2" });
  await page.evaluate(() => {
    sessionStorage.setItem("pirate.named-member.token", "fixture");
    dispatchEvent(new Event("online"));
  });
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("pirate.named-member.token"))).toBeNull();
  expect(visitor.refused).toEqual([]);
});
test("missing entry offers manual recovery without a redirect", async ({ page }) => {
  const visitor = await phone(page, host, entry);
  await page.goto(host);
  await expect(page.getByRole("button", { name: "Reload page" })).toBeVisible();
  await expect(page).toHaveURL(host + "/");
  expect(visitor.refused).toEqual([]);
});

test("an old tab with a removed cold chunk can reload on the selected version", async ({ page }) => {
  const removed = /\/community-feed-page-[^/]+\.js$/;
  const visitor = await phone(page, host, removed);
  await page.goto(host);
  await expect(page).toHaveTitle(name);
  expect(visitor.assets.some(path => removed.test(path))).toBe(false);
  await page.evaluate(() => { location.hash = "/community"; });
  await expect(page.getByRole("heading", { name: "Community could not be loaded" })).toBeVisible();
  expect(visitor.assets.some(path => removed.test(path))).toBe(true);
  await page.unrouteAll({ behavior: "wait" });
  const fresh = await phone(page, host);
  await page.getByRole("button", { name: "Reload page" }).click();
  await expect(page.locator("[data-community-page]")).toBeVisible();
  expect([...visitor.refused, ...fresh.refused]).toEqual([]);
});

// Exercise a synthetic in-flight body without granting a private route.
test("a restart pauses new sends and preserves drafts, session and an in-flight upload", async ({ page }) => {
  const visitor = await phone(page, host);
  await page.goto(host + "/#/community");
  await expect(page).toHaveTitle(name);
  let resume!: () => void;
  const release = new Promise<void>(resolve => { resume = resolve; });
  const sent: string[] = [];
  await page.route(origin + "/fixture/*", async route => {
    const path = new URL(route.request().url()).pathname;
    sent.push(path);
    if (path === "/fixture/upload") await release;
    return route.fulfill({ headers: { "access-control-allow-origin": host }, body: "ok" });
  });
  await page.evaluate(address => {
    const draft = document.createElement("textarea");
    draft.id = "unfinished";
    document.body.append(draft);
    draft.value = "half written";
    sessionStorage.setItem("pirate.named-member.token", "fixture");
    void window.pirateAddressGuard!(fetch, address + "/fixture/upload", {
      method: "POST", body: "synthetic bytes", credentials: "omit",
    }).then(r => r.text()).then(result => draft.dataset.upload = result).catch(() => draft.dataset.upload = "lost");
  }, origin);
  await expect.poll(() => sent).toEqual(["/fixture/upload"]);
  visitor.setReply(502);
  const before = visitor.reads.filter(path => path === proof).length;
  await page.evaluate(address => {
    dispatchEvent(new Event("offline"));
    dispatchEvent(new Event("online"));
    document.dispatchEvent(new Event("visibilitychange"));
    void window.pirateAddressGuard!(fetch, address + "/fixture/next", { credentials: "omit" });
  }, origin);
  resume();
  await expect(page.locator("#unfinished")).toHaveAttribute("data-upload", "ok");
  await expect.poll(() => visitor.reads.filter(path => path === proof).length).toBeGreaterThan(before + 1);
  expect(sent).toEqual(["/fixture/upload"]);
  await expect(page.locator("#unfinished")).toHaveValue("half written");
  expect(await page.evaluate(() => sessionStorage.getItem("pirate.named-member.token"))).toBe("fixture");
  visitor.setReply(answer);
  await expect.poll(() => sent, { timeout: 12_000 }).toEqual(["/fixture/upload", "/fixture/next"]);
  expect(visitor.refused).toEqual([]);
});

test("a first 502 recovers with blocked storage and no premature app reads", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(window, "localStorage", {
    get() { throw new DOMException("blocked", "SecurityError"); },
  }));
  const visitor = await phone(page, host);
  visitor.setReply(502);
  await page.goto(host + "/#/community");
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
  expect(visitor.reads.every(path => path === proof)).toBe(true);
  visitor.setReply(answer);
  await expect(page).toHaveTitle(name, { timeout: 12_000 });
  await expect(page.locator("[data-community-page]")).toBeVisible();
  expect(visitor.refused).toEqual([]);
});

test("anonymous artwork and community pictures stay behind the approved service", async ({ page }) => {
  const visitor = await phone(page, host);
  const avatarUrl = "/api/public/community/avatar.jpg", coverUrl = "/api/public/community/cover.jpg";
  const artworkUrl = "/api/public/posts/" + catalogPostId + "/artwork";
  const requested: string[] = [];
  const cors = { "access-control-allow-origin": host };
  const image = Buffer.from(await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]), "base64");
  await page.route(origin + "/api/public/community", route => route.fulfill({
    headers: cors, json: { communityId, name, avatarUrl, coverUrl },
  }));
  await page.route(origin + "/api/public/authors?*", route => route.fulfill({
    headers: cors, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
  }));
  await page.route(origin + "/api/feed", route => route.fulfill({
    headers: cors, json: { schema: "pirate.community-feed/1", communityId, posts: [{
      manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId,
        title: "Cover test", language: "en", rating: "general" },
      audioUrl: catalogAudioPath, artworkUrl, postUrl: "/#song-" + catalogPostId, transactionHash: "0x" + "5".repeat(64),
    }] },
  }));
  for (const path of [avatarUrl, coverUrl, artworkUrl]) {
    await page.route(origin + path, async route => {
      const headers = await route.request().allHeaders();
      expect(headers.origin).toBe(host);
      expect(headers.cookie).toBeUndefined();
      expect(headers.authorization).toBeUndefined();
      requested.push(path);
      return route.fulfill({ headers: cors, contentType: "image/png", body: image });
    });
  }
  await page.goto(host + "/#/community");
  await expect(page.locator("[data-community-banner] img")).toHaveAttribute("crossorigin", "anonymous");
  await expect(page.locator("[data-community-post] img[crossorigin=anonymous]").first()).toBeVisible();
  await expect.poll(() => requested).toEqual(expect.arrayContaining([avatarUrl, coverUrl, artworkUrl]));
  await expect(page.locator("body")).not.toContainText(new URL(origin).hostname);
  expect(visitor.refused).toEqual([]);
});

test("missing or redirecting community pictures keep the normal fallback", async ({ page }) => {
  const visitor = await phone(page, host);
  const avatarUrl = "/api/public/community/avatar.jpg", coverUrl = "/api/public/community/cover.jpg";
  const headers = { "access-control-allow-origin": host };
  await page.route(origin + "/api/public/community", route => route.fulfill({
    headers, json: { communityId, name, avatarUrl, coverUrl },
  }));
  await page.route(origin + avatarUrl, route => route.fulfill({ headers, status: 404 }));
  const served: number[] = [], followed: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/another") followed.push(request.url());
  });
  // Chromium hides the refused response. Observe the real fetch rejection
  // in the page and the status at the fixture that sent it.
  await page.addInitScript(url => {
    const send = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      try { return await send(input, options); }
      catch (error) {
        if ((input instanceof Request ? input.url : String(input)) === url && error instanceof TypeError)
          document.documentElement.dataset.coverRejected = "yes";
        throw error;
      }
    };
  }, origin + coverUrl);
  await page.route(origin + coverUrl, async route => {
    const response = { headers: { ...headers, location: origin + "/another" }, status: 302 };
    await route.fulfill(response);
    served.push(response.status);
  });
  await page.goto(host + "/#/community");
  await expect(page).toHaveTitle(name);
  await expect.poll(() => served).toEqual([302]);
  await expect(page.locator("html")).toHaveAttribute("data-cover-rejected", "yes");
  expect(followed).toEqual([]);
  expect(visitor.reads).not.toContain("/another");
  await expect(page.locator("[data-community-banner] img")).toHaveCount(0);
  await expect(page.locator("[data-initials=TC]").first()).toBeAttached();
  expect(visitor.refused).toEqual([]);
});

import { clip, posting, title } from "./fixtures/member-actions.ts";
import { chooseRelease } from "./community-controls.ts";

test("packed phone posts a song with stems, artist and cover and opens its named link", async ({ page }) => {
  const visitor = await phone(page, host);
  const state = await posting(page, host, origin, canonicalOrigin, communityId, false);
  await page.goto(host + "/#/publish");
  await chooseRelease(page, title, "take.mp3", "Across the water");
  await page.getByLabel("Artist", { exact: true }).fill("Fixture group");
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 400;
    canvas.getContext("2d")!.fillRect(0, 0, 400, 400);
    return canvas.toDataURL().split(",")[1]!;
  });
  await page.locator("#song-cover").setInputFiles({ name: "cover.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") });
  await expect(page.locator("[data-cover-preview]")).toBeVisible();
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect.poll(state.posted, { timeout: 15000 }).toBe(true);
  await page.goto(host + "/#song-" + catalogPostId);
  await page.reload();
  await expect(page.locator("[data-song-player] img")).toBeVisible();
  await expect(page.locator("body")).toContainText("Fixture group");
  await expect(page.locator("body")).toContainText(title);
  expect(state.calls.filter(v => v === "POST uploads" || v.endsWith("/seal"))).toHaveLength(2);
  expect(visitor.refused).toEqual([]);
});

test("packed phone chooses a video for a song and sees it on the public feed", async ({ page }) => {
  const buffer = await clip(page, host);
  const visitor = await phone(page, host);
  const state = await posting(page, host, origin, canonicalOrigin, communityId, true);
  const loaded = page.waitForResponse(origin + "/api/named/actions/profile/owner");
  await page.goto(host + "/#song-" + catalogPostId);
  await loaded;
  await page.getByRole("button", { name: "Post options" }).click();
  await page.getByRole("menuitem", { name: "Use this song" }).click();
  const start = page.getByRole("dialog", { name: "Start", exact: true });
  await start.getByRole("button", { name: "Next", exact: true }).click();
  await page.locator('section[aria-label="Video composer"] input[accept^="video/mp4"]')
    .setInputFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer });
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect.poll(state.posted, { timeout: 15000 }).toBe(true);
  await page.goto(host + "/");
  await page.reload();
  await expect(page.locator("[data-feed-song]").first()).toContainText(title);
  expect(state.calls.filter(v => v === "POST media" || v.endsWith("/upload"))).toHaveLength(2);
  expect(visitor.refused).toEqual([]);
});


test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus && info.title.startsWith("packed phone"))
    console.log("Posting screen", (await page.locator("body").innerText({ timeout: 1000 })).slice(0, 600));
});
