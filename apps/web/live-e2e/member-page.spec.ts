// The release packer runs outside the browser. Only HTTPS traffic is doubled.
// No signing here. The fixed nonce replays the shared site test vector.
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { setTimeout as pause } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { packedLive } from "./fixtures/member-live.ts";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { web2Privacy, web2Terms } from "../../../services/web2-policy-pages.ts";
import { catalogAuthorId, catalogPostId, catalogAudioPath, policy, wav } from "./community-fixture.ts";

const { answer, publicKey } = JSON.parse(readFileSync("../../test/fixtures/phone-address.json", "utf8"));
const { origin, communityId } = answer;
const canonicalOrigin = "https://community.hns1";
const proof = "/.well-known/pirate-address.json";
const probe = "/.well-known/pirate-community.json";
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
  for (const result of [built, receipt]) {
    expect(result.withCheckerJsLimitGzipBytes).toBe(175_000);
    expect(result.withCheckerJsGzipBytes).toBe(budget.withChecker.totalGzipBytes);
    expect(result.withinBudgetWithChecker).toBe(budget.withChecker.withinBudget);
  }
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

type Trial = {
  withoutHints?: boolean;
  holdProof?: Promise<void>;
  slow?: boolean;
};
async function phone(page: Page, host: string, missing?: RegExp, fallback = false, trial: Trial = {}) {
  // Playwright fulfils routes in memory. Model latency and a shared downlink
  // here so even intercepted files incur the delay and byte cost.
  let freeAt = 0;
  const transfer = async (body: string | Buffer) => {
    if (!trial.slow) return;
    const bytes = gzipSync(body, { level: 9 }).length;
    const now = performance.now();
    freeAt = Math.max(freeAt, now + 180) + bytes * 1000 / 250_000;
    await pause(freeAt - now);
  };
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
      let target = path === "/" ? "/index.html" : "";
      if (!target) {
        const matched = rules.split("\n").map(line => line.split(" ")).find(([pattern, to, status]) =>
          to && status === "200" && (pattern === path ||
            (pattern.endsWith("*") && path.startsWith(pattern.slice(0, -1)))));
        if (!matched) return deny();
        target = matched[1]!;
      }
      let body = await readFile(join(site, target), "utf8");
      if (trial.withoutHints && target === "/index.html")
        body = body.replace(/<link rel="(?:modulepreload|preload|preconnect)"[^>]*>/g, "");
      await transfer(body);
      return route.fulfill({ contentType: "text/html", body });
    }
    if (destination === host && path.startsWith("/app/")) {
      assets.push(path);
      if (missing?.test(path)) return route.fulfill({ status: 404, body: "Missing" });
      if (trial.slow) await transfer(await readFile(join(site, path)));
      return route.fulfill({ path: join(site, path) });
    }
    if (destination !== origin || headers.origin !== host || headers.referer) return deny();
    reads.push(path);
    const cors = { "access-control-allow-origin": host, "cache-control": "no-store" };
    const json = async (json: object) => {
      await transfer(JSON.stringify(json));
      return route.fulfill({ headers: cors, json });
    };
    if (path === proof) {
      await trial.holdProof;
      if (search !== "?nonce=" + answer.nonce) return deny();
      if (reply === 502) return route.fulfill({ status: 502, headers: cors, body: "Restarting" });
      if (redirect) return route.fulfill({ status: 302, headers: { ...cors, location: origin + "/another" } });
      return json(reply);
    }
    if (path === probe) return json({ schema: "pirate.community-config/4", communityId });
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
  return { reads, assets, refused, restoreAssets() { missing = undefined; }, setReply(value: unknown) { reply = value; redirect = value === null; } };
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
    await page.coverage.startJSCoverage();
    await page.goto(host);
    await expect(page.getByText(failure, { exact: true })).toBeVisible();
    expect(visitor.reads.splice(0)).toEqual([proof]);
    // Public modules may be fetched now. Neither may execute on a bad proof.
    const executed = await page.coverage.stopJSCoverage();
    expect(executed.filter(script => (early.test(script.url) || entry.test(script.url)) &&
      script.functions.some(fn => fn.ranges.some(range => range.count > 0)))).toEqual([]);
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
  // Keep the route installed while the old page finishes its pending reads.
  // Only the missing file becomes available on the selected version.
  const beforeReload = visitor.assets.length;
  visitor.restoreAssets();
  await page.getByRole("button", { name: "Reload page" }).click();
  await expect(page.locator("[data-community-page]")).toBeVisible();
  expect(visitor.assets.slice(beforeReload).some(path => removed.test(path))).toBe(true);
  expect(visitor.refused).toEqual([]);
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

test("a slow first proof keeps the loading view until the answer arrives", async ({ page }) => {
  let release!: () => void;
  const holdProof = new Promise<void>(resolve => { release = resolve; });
  const visitor = await phone(page, host, undefined, false, { holdProof });
  try {
    await page.goto(host, { waitUntil: "domcontentloaded" });
    await expect.poll(() => visitor.reads).toEqual([proof]);
    await pause(5000);
    await expect(page.getByText(failure, { exact: true })).toBeHidden();
    await expect(page.getByRole("button", { name: "Reload page" })).toBeHidden();
    await expect(page.locator('[data-video-feed="loading"] [data-feed-skeleton]')).toBeVisible();
    expect(visitor.reads).toEqual([proof]);
  } finally {
    release();
  }
  await expect(page).toHaveTitle(name);
  await expect(page.locator('[data-video-feed="ready"]')).toBeVisible();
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
import { memberDiscussion } from "./fixtures/member-discussion.ts";

for (const stage of ["vote refresh", "comment transport", "lost reply", "cancel scan"] as const)
  test("packed discussion deadline at " + stage, async ({ page }) => {
    await page.clock.install();
    const trial: Trial = {};
    const visitor = await phone(page, host, undefined, false, trial);
    await memberDiscussion(page, { host, origin, canonicalOrigin, communityId }, stage, wait => {
      const count = () => visitor.reads.filter(path => path === proof).length;
      const before = count();
      trial.holdProof = wait;
      return () => count() > before;
    });
    expect(visitor.refused).toEqual([]);
  });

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
  await expect(page.locator("[data-composer-uploading]").getByText("Waiting to upload…")).toBeVisible();
  await expect.poll(state.posted, { timeout: 15000 }).toBe(true);
  expect(state.calls.filter(v => v.endsWith("/audio"))).toHaveLength(4);
  expect(state.audioParts).toHaveLength(4);
  expect(new Set(state.audioParts).size).toBe(1);
  expect(state.coverParts).toHaveLength(4);
  expect(state.coverParts[0]).toBeTruthy();
  expect(new Set(state.coverParts).size).toBe(1);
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
  await page.getByRole("menuitem", { name: "Make a video", exact: true }).click();
  const start = page.getByRole("dialog", { name: "Start", exact: true });
  await start.getByRole("button", { name: "Next", exact: true }).click();
  const picker = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Upload a video", exact: true }).click();
  await (await picker).setFiles({ name: "clip.mp4", mimeType: "video/mp4", buffer });
  await page.getByRole("button", { name: "Post", exact: true }).click();
  await expect.poll(state.posted, { timeout: 15000 }).toBe(true);
  await page.goto(host + "/");
  await page.reload();
  await expect(page.locator("[data-feed-song]").first()).toContainText(title);
  expect(state.calls.filter(v => v === "POST media" || v.endsWith("/upload"))).toHaveLength(2);
  expect(visitor.refused).toEqual([]);
});

test("packed desktop video composer previews and plays the song through the approved service", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    isMobile: false,
    hasTouch: false,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      const list: string[] = [];
      (window as Window & { __cspViolations?: string[] }).__cspViolations = list;
      document.addEventListener("securitypolicyviolation", event => {
        list.push(event.violatedDirective + " " + event.blockedURI);
      });
    });
    const visitor = await phone(page, host);
    await posting(page, host, origin, canonicalOrigin, communityId, true);
    const loaded = page.waitForResponse(origin + "/api/named/actions/profile/owner");
    await page.goto(host + "/#song-" + catalogPostId);
    await loaded;
    await page.getByRole("button", { name: "Post options" }).click();
    await page.getByRole("menuitem", { name: "Make a video", exact: true }).click();
    const audio = page.locator('section[aria-label="Song excerpt"] audio');
    await expect(audio).toHaveAttribute("src", /^blob:/, { timeout: 10000 });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) =>
      el.error === null && el.readyState >= 1 && Number.isFinite(el.duration) && el.duration > 0), { timeout: 10000 }).toBe(true);
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await page.locator('ul[aria-label="Songs"] button').first().click();
    await expect(page.locator(`button[aria-label="Pause ${title}"][aria-pressed="true"]`)).toBeVisible({ timeout: 10000 });
    const cspViolations = await page.evaluate(() =>
      (window as Window & { __cspViolations?: string[] }).__cspViolations ?? []);
    expect(cspViolations).toEqual([]);
    expect(visitor.refused).toEqual([]);
  } finally {
    await context.close();
  }
});


test.afterEach(async ({ page }, info) => {
  if (info.status !== info.expectedStatus && info.title.startsWith("packed phone"))
    console.log("Posting screen", (await page.locator("body").innerText({ timeout: 1000 })).slice(0, 600));
});

test("Home fetches public files once while the address check alone runs", async ({ page }) => {
  const inventory = JSON.parse(await readFile(join(root, "bundle/inventory.json"), "utf8"));
  const files: string[] = [...inventory.initial, ...inventory.styles];
  let allow!: () => void;
  const holdProof = new Promise<void>(resolve => { allow = resolve; });
  const visitor = await phone(page, host, undefined, false, { holdProof });
  await page.coverage.startJSCoverage();
  try {
    await page.goto(host, { waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-video-feed="loading"] [data-feed-skeleton]')).toBeVisible();
    await expect(page.getByText(/Checking /)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Reload page" })).toBeHidden();
    await expect.poll(() => visitor.assets).toEqual(expect.arrayContaining(files));
    expect(visitor.reads).toEqual([proof]);
    const executed = await page.coverage.stopJSCoverage();
    expect(executed.filter(script => script.url.startsWith(host + "/app/") &&
      script.url !== host + inventory.loader &&
      script.functions.some(fn => fn.ranges.some(range => range.count > 0)))).toEqual([]);
  } finally {
    allow();
  }
  await expect(page.locator('[data-video-feed="ready"]')).toBeVisible();
  expect(visitor.assets).not.toContain(inventory.checker);
  for (const file of files) expect(visitor.assets.filter(path => path === file), file).toHaveLength(1);
  expect(visitor.refused).toEqual([]);
});

test("cold phone Home with and without document hints on the same packed release", async ({ browser }) => {
  const withHints: number[] = [], withoutHints: number[] = [];
  for (const omit of [true, false, false, true, true, false]) {
    const page = await browser.newPage({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block",
    });
    try {
      const visitor = await phone(page, host, undefined, false, { slow: true, withoutHints: omit });
      await page.goto(host, { waitUntil: "domcontentloaded" });
      const milliseconds = await page.evaluate(() => new Promise<number>(resolve => {
        const ready = () => {
          if (!document.querySelector('[data-video-feed="ready"]')) return;
          observer.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(Math.round(performance.now()))));
        };
        const observer = new MutationObserver(ready);
        observer.observe(document, { subtree: true, attributes: true, childList: true });
        ready();
      }));
      await expect(page.getByText("Nothing here yet")).toBeVisible();
      expect(visitor.reads[0]).toBe(proof);
      expect(visitor.refused).toEqual([]);
      (omit ? withoutHints : withHints).push(milliseconds);
    } finally {
      await page.close();
    }
  }
  const median = (times: number[]) => [...times].sort((a, b) => a - b)[1];
  console.log("Cold Home ms", JSON.stringify({ withoutHints, withHints,
    medianWithout: median(withoutHints), medianWith: median(withHints) }));
});

for (const path of ["/", "/wallet"]) {
  test("opening reads recover after proof and a restart on " + path, async ({ page }) => {
    const visitor = await phone(page, host);
    await page.clock.install();
    const attempts: Record<string, number> = {};
    for (const read of ["/api/public/community", "/api/feed", "/api/capabilities", "/api/media/feed"]) {
      await page.route(origin + read, route => {
        attempts[read] = (attempts[read] ?? 0) + 1;
        if (attempts[read] > 1) return route.fallback();
        expect(visitor.reads).toContain(proof);
        return route.fulfill({ status: 502, headers: { "access-control-allow-origin": host } });
      });
    }
    await page.goto(host + path);
    // The community and subsequent feed each fail once. The second reload
    // must respect the first reload's timestamp in the same tab.
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible();
    await page.clock.fastForward(4100);
    await expect.poll(() => attempts["/api/feed"]).toBe(1);
    await expect(retry).toBeVisible();
    await page.clock.fastForward(50_000);
    expect(attempts["/api/feed"]).toBe(1);
    await page.clock.fastForward(11_000);
    await expect(page).toHaveTitle(name, { timeout: 12_000 });
    expect(attempts["/api/public/community"]).toBeGreaterThan(1);
    expect(attempts["/api/feed"]).toBeGreaterThan(1);
    await expect.poll(() => attempts["/api/capabilities"]).toBeGreaterThan(1);
    if (path === "/") {
      await expect(page.locator('[data-video-feed="ready"]')).toBeVisible();
      expect(attempts["/api/media/feed"]).toBeGreaterThan(1);
    }
    expect(visitor.refused).toEqual([]);
  });
}

test("a failed checker import keeps the document and retries under a fresh URL", async ({ page }) => {
  const visitor = await phone(page, host);
  await page.goto(host);
  await expect(page).toHaveTitle(name);
  const attempts: string[] = [];
  let unavailable = true;
  await page.route(/\/member-verify-[^/]+\.js(\?.*)?$/, route => {
    attempts.push(route.request().url());
    return unavailable ? route.abort() : route.fallback();
  });
  let sent = 0;
  await page.route(origin + "/fixture/checker", route => {
    sent++;
    return route.fulfill({ headers: { "access-control-allow-origin": host }, body: "ok" });
  });
  await page.evaluate(address => {
    Object.defineProperty(crypto.subtle, "importKey", { value: async () => {
      throw new DOMException("unsupported", "NotSupportedError");
    } });
    const draft = document.createElement("textarea");
    draft.id = "waiting";
    draft.value = "still here";
    document.body.append(draft);
    sessionStorage.setItem("pirate.named-member.token", "fixture");
    dispatchEvent(new Event("online"));
    void window.pirateAddressGuard!(fetch, address + "/fixture/checker", { credentials: "omit" });
  }, origin);
  await expect.poll(() => attempts.length).toBeGreaterThan(1);
  expect(new Set(attempts).size).toBe(attempts.length);
  expect(sent).toBe(0);
  await expect(page.locator("#waiting")).toHaveValue("still here");
  expect(await page.evaluate(() => sessionStorage.getItem("pirate.named-member.token"))).toBe("fixture");
  unavailable = false;
  await expect.poll(() => sent).toBe(1);
  await expect(page.locator("#waiting")).toHaveValue("still here");
  expect(visitor.refused).toEqual([]);
});

async function whileUnconfirmed(page: Page, visitor: Awaited<ReturnType<typeof phone>>,
  media: string[], event: string, act?: () => Promise<void>) {
  const count = () => visitor.reads.filter(path => path === proof).length;
  const before = count(), sent = [...media];
  visitor.setReply(502);
  await page.evaluate(type => dispatchEvent(new Event(type)), event);
  await act?.();
  await expect.poll(count).toBeGreaterThan(before + 1);
  expect(media).toEqual(sent);
  visitor.setReply(answer);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect.poll(() => media.length).toBeGreaterThan(sent.length);
}

test("new songs and a playback retry wait for the current proof", async ({ page }) => {
  const visitor = await phone(page, host);
  const headers = { "access-control-allow-origin": host };
  const media: string[] = [];
  const posts = [catalogPostId, "0x" + "4".repeat(64)].map((postId, index) => ({
    manifest: { schema: "pirate.community-post/3", postId, authorId: catalogAuthorId,
      title: "Track " + index, language: "en", rating: "general" },
    audioUrl: "/api/public/posts/" + postId + "/audio", postUrl: "/#song-" + postId,
    transactionHash: "0x" + String(index + 5).repeat(64),
  }));
  await page.route(origin + "/api/public/authors?*", route => route.fulfill({
    headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
  }));
  await page.route(origin + "/api/feed", route => route.fulfill({
    headers, json: { schema: "pirate.community-feed/1", communityId, posts },
  }));
  for (const { audioUrl } of posts) {
    await page.route(origin + audioUrl, route => {
      media.push(audioUrl);
      return media.length === 1 ? route.fulfill({ status: 502, headers })
        : route.fulfill({ headers, contentType: "audio/wav", body: wav() });
    });
  }
  await page.goto(host + "/#/community");
  await expect(page.locator("[data-community-page]")).toBeVisible();
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (this instanceof HTMLAudioElement && !this.src && navigator.userActivation.isActive)
        this.dataset.tapped = "yes";
      return play.call(this);
    };
  });
  const tap = (name: string) => () => page.getByRole("button", { name, exact: true }).tap();
  await whileUnconfirmed(page, visitor, media, "online", tap("Play Track 0"));
  await expect(page.getByRole("button", { name: "Retry playback", exact: true })).toBeVisible();
  await whileUnconfirmed(page, visitor, media, "online", tap("Retry playback"));
  await expect.poll(() => page.locator('audio[data-tapped="yes"]').evaluateAll(elements =>
    elements.some(el => (el as HTMLAudioElement).currentTime > 0))).toBe(true);
  await whileUnconfirmed(page, visitor, media, "online", tap("Play Track 1"));
  expect(media.at(-1)).toBe(posts[1].audioUrl);
  expect(visitor.refused).toEqual([]);
});

test("automatic and manual video retries wait for proof", async ({ page }) => {
  const visitor = await phone(page, host);
  const id = "00000000-0000-4000-8000-000000000001", playbackUrl = "/api/media/" + id + "/playback";
  const headers = { "access-control-allow-origin": host };
  const media: string[] = [];
  await page.route(origin + "/api/public/authors?*", route => route.fulfill({
    headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
  }));
  await page.route(origin + "/api/media/feed", route => route.fulfill({
    headers, json: { version: MEDIA_VERSION, cursor: null, items: [{ id, authorId: catalogAuthorId,
      songPostId: catalogPostId, songKey: catalogPostId, songRevision: 1,
      title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl }] },
  }));
  await page.route(origin + playbackUrl, route => {
    media.push(playbackUrl);
    return route.fulfill({ status: 502, headers });
  });
  await page.goto(host);
  const retry = page.getByRole("button", { name: "Tap to try again" });
  await expect(retry).toBeVisible();
  await whileUnconfirmed(page, visitor, media, "online");
  await expect(retry).toBeVisible();
  await whileUnconfirmed(page, visitor, media, "offline", () => retry.tap());
  expect(visitor.refused).toEqual([]);
});

test("a shared link without the first script offers Home after ten seconds", async ({ page }) => {
  const visitor = await phone(page, host, /\/member-page-[^/]+\.js$/);
  const url = host + "/#song-" + catalogPostId;
  await page.goto(url);
  const message = page.getByText("This page is taking longer than usual. Reload it in your browser.", { exact: true });
  await expect(message).toBeHidden();
  await expect(message).toBeVisible({ timeout: 12_000 });
  expect(visitor.reads).toEqual([]);
  await page.unrouteAll({ behavior: "wait" });
  await phone(page, host);
  await page.getByRole("link", { name: "Open Home", exact: true }).click();
  await expect(page).toHaveTitle(name);
  await expect(page).toHaveURL(host + "/");
});

test("a stalled opening checker has a deadline and can recover", async ({ page }) => {
  const visitor = await phone(page, host, undefined, true);
  const tries: string[] = [];
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/member-verify-[^/]+\.js(\?.*)?$/, async route => {
    tries.push(route.request().url());
    if (tries.length !== 1) return route.fallback();
    await stalled;
    await route.abort();
  });
  try {
    await page.goto(host, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("This community could not be verified.", { exact: true })).toBeVisible({ timeout: 12_000 });
    await expect(page.getByText(failure, { exact: true })).toBeHidden();
    expect(visitor.reads).toEqual([proof]);
    await expect(page).toHaveTitle(name, { timeout: 8000 });
    expect(new Set(tries).size).toBe(2);
    await expect(page.locator('[data-video-feed="ready"]')).toBeVisible();
    const inventory = JSON.parse(await readFile(join(root, "bundle/inventory.json"), "utf8"));
    expect(visitor.assets).toContain(inventory.checker);
    expect(visitor.refused).toEqual([]);
  } finally {
    release();
  }
});

test("a community video recovers its source after a failed load and tap during proof", async ({ page }) => {
  const visitor = await phone(page, host);
  const id = "00000000-0000-4000-8000-000000000001", playbackUrl = "/api/media/" + id + "/playback";
  const headers = { "access-control-allow-origin": host };
  for (const path of ["/api/capabilities/opening", "/api/capabilities"])
    await page.route(origin + path, route => route.fulfill({ headers, json: {
      schema: "pirate.community-capabilities/1", policyVersion: policy, publicVideo: true,
      signIn: false, creatorConnection: false, upload: false, publication: false,
    } }));
  await page.route(origin + "/api/public/authors?*", route => route.fulfill({
    headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
  }));
  await page.route(origin + "/api/media/feed", route => route.fulfill({
    headers, json: { version: MEDIA_VERSION, cursor: null, items: [{ id, authorId: catalogAuthorId,
      songPostId: catalogPostId, songKey: catalogPostId, songRevision: 1,
      title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl }] },
  }));
  const clip = await readFile("node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4");
  const media: string[] = [];
  let available = false;
  await page.route(origin + playbackUrl, route => {
    media.push(playbackUrl);
    if (!available) return route.fulfill({ status: 502, headers });
    return route.fulfill({ headers, contentType: "video/mp4", body: clip });
  });
  await page.goto(host + "/#/community");
  const video = page.locator("[data-media-post] video").first();
  const play = page.getByRole("button", { name: "Play Clip", exact: true });
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => !!el.error)).toBe(true);
  await whileUnconfirmed(page, visitor, media, "online", () => play.tap());
  await expect(play).toBeVisible();
  available = true;
  await whileUnconfirmed(page, visitor, media, "online", () => play.tap());
  await expect(video).toHaveAttribute("src", origin + playbackUrl);
  await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.videoWidth)).toBeGreaterThan(0);
  expect(visitor.refused).toEqual([]);
});

const communityRead = "/api/public/community";
const openingPages = [
  ["/", "the feed", "Nothing here yet", communityRead],
  ["/", "the feed", "Nothing here yet", "/.well-known/pirate-client.json"],
  ["/", "the feed", "Nothing here yet", "/api/feed"],
  ["/", "the feed", "Nothing here yet", "/api/media/feed"],
  ["/#/community", "songs", "[data-community-page]", communityRead],
  ["/#/join", "songs", "[data-community-page]", communityRead],
  ["/#song-" + catalogPostId, "this song", "[data-song-player]", communityRead],
  ["/?study=" + catalogPostId, "this song", "Not available here", communityRead],
  ["/?sing=" + catalogPostId, "this song", "Sign in to sing", communityRead],
  ["/?dance=" + catalogPostId, "this dance", "Not available here.", communityRead],
  ["/#/songs", "your songs", "Sign in to see your songs", communityRead],
  ["/#/account", "your profile", "Sign in to see your profile", communityRead],
  ["/#/settings", "your settings", "Sign in to change your settings", communityRead],
  ["/#/notifications", "notifications", "Sign in to see notifications", communityRead],
  ["/#/publish", "this page", "Sign in to post", communityRead],
  ["/wallet", "your wallet", "Sign in to see your wallet", communityRead],
  ["/verify/very", "your wallet", "Sign in to see your wallet", communityRead],
  ["/operator/rewards", "your wallet", "Sign in to see your wallet", communityRead],
] as const;

test("opening pages give a way out after the budget and recover only retryable reads", async ({ browser }) => {
  test.setTimeout(300_000);
  const faults = ["ok", "brief", "502", "403", "404", "silent", "partial"] as const;
  for (const [path, thing, ready, read] of openingPages) {
    for (const fault of faults) await test.step([path, read, fault].join(" "), async () => {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
      try {
        await page.clock.install();
        await phone(page, host);
        // An anonymous tab with an approved origin gets signed-out prompts.
        // No token, wallet interaction or sign-in request is involved.
        await page.route(origin + "/.well-known/pirate-client.json", route => route.fulfill({
          headers: { "access-control-allow-origin": host }, json: {
            schema: "pirate.community-client-config/1", communityId, canonicalOrigin, publicVideo: true,
            memberAccess: { origins: [host], generation: 2, authority: "0x" + "8".repeat(64) },
          },
        }));
        if (path.includes(catalogPostId)) {
          const headers = { "access-control-allow-origin": host };
          await page.route(origin + "/api/public/authors?*", route => route.fulfill({
            headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
          }));
          await page.route(origin + "/api/feed", route => route.fulfill({
            headers, json: { schema: "pirate.community-feed/1", communityId, posts: [{
              manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId,
                title: "Opening song", language: "en", rating: "general" },
              audioUrl: catalogAudioPath, postUrl: "/#song-" + catalogPostId, transactionHash: "0x" + "5".repeat(64),
            }] },
          }));
        }
        await page.addInitScript(({ url, fault, probeUrl }) => {
          const send = window.fetch.bind(window);
          window.fetch = (input, options) => {
            const restored = sessionStorage.getItem("fixture.restored");
            if (String(input) === probeUrl && fault === "502" && !restored)
              return Promise.resolve(new Response("Unavailable", { status: 502 }));
            if (String(input) !== url) return send(input, options);
            const state = document.documentElement.dataset;
            state.attempts = String(Number(state.attempts ?? 0) + 1);
            if (restored || fault === "ok") return send(input, options);
            if (fault === "brief") sessionStorage.setItem("fixture.restored", "yes");
            const signal = options?.signal;
            if (fault === "silent") return new Promise<Response>((_, reject) =>
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
            if (fault === "partial") return Promise.resolve(new Response(new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"unfinished":'));
                signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
              },
            })));
            return Promise.resolve(new Response("Unavailable", { status: fault === "brief" ? 502 : Number(fault) }));
          };
        }, { url: origin + read, fault, probeUrl: origin + probe });
        await page.goto(host + path);
        await page.locator("#member-status").waitFor({ state: "detached" });
        await page.locator("html[data-attempts]").waitFor({ state: "attached", timeout: 5000 });
        const open = ready.startsWith("[") ? page.locator(ready) : page.getByText(ready, { exact: true });
        const retry = page.getByRole("button", { name: "Try again", exact: true });
        const permanent = fault === "403" || fault === "404";
        const stalled = fault === "silent" || fault === "partial";
        if (fault !== "ok") {
          // The early script can send before the app starts its own deadline.
          if (read === "/api/media/feed") await expect(page).toHaveTitle(name);
          await pause(150);
          await page.clock.fastForward(fault === "brief" ? 4100 : 26_000);
          if (fault !== "brief") {
            const label = stalled && read !== "/api/media/feed" ? "Can’t connect" : "Couldn’t load " + thing;
            const error = page.getByText(label, { exact: true });
            await expect.soft(error).toBeVisible({ timeout: 750 });
            const usable = await retry.isVisible() && await retry.isEnabled();
            expect.soft(usable).toBe(true);
            if (permanent) {
              await expect.soft(page.locator("html")).toHaveAttribute("data-attempts", "1", { timeout: 200 });
              if (!usable) return;
            }
            // Practice retry reloads the whole page.
            await page.evaluate(() => sessionStorage.setItem("fixture.restored", "yes"));
            if (permanent) await retry.click();
            else {
              await pause(100);
              await page.clock.fastForward(31_000);
            }
          }
        }
        await expect.soft(open).toBeVisible({ timeout: 2000 });
        await expect.soft(retry).toHaveCount(0, { timeout: 250 });
      } finally {
        await page.close();
      }
    });
  }
});

test("Home including the standalone checker has its own 175,000-byte limit", async () => {
  const inventory = JSON.parse(await readFile(join(root, "bundle/inventory.json"), "utf8"));
  const budget = JSON.parse(await readFile(join(root, "A/budget.json"), "utf8"));
  const checker = gzipSync(await readFile(join(site, inventory.checker)), { level: 9 }).length;
  const total = budget.totalGzipBytes + checker;
  console.log("Home with checker gzip bytes", JSON.stringify({ native: budget.totalGzipBytes, checker, total }));
  expect.soft(budget.withChecker).toMatchObject({ totalGzipBytes: total, limitGzipBytes: 175_000, withinBudget: total <= 175_000 });
  expect(total).toBeLessThanOrEqual(175_000);
});

for (const reload of [false, true]) {
  test("stalled app entry on a shared link, recover by " + (reload ? "reload" : "late arrival"), async ({ page }) => {
    await page.clock.install();
    const visitor = await phone(page, host);
    const url = host + "/?return=1#/community";
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(entry, async route => { await held; await route.fallback(); }, { times: 1 });
    try {
      await page.goto(url, { waitUntil: "commit" });
      await expect.poll(() => visitor.reads).toContain(communityRead);
      await page.clock.fastForward(15_000);
      await expect(page.getByText("This page is taking longer than usual.", { exact: true })).toBeVisible();
      const button = page.getByRole("button", { name: "Reload page" });
      await expect(button).toBeVisible();
      if (reload) await button.click();
    } finally {
      release();
    }
    await expect(page.locator("[data-community-page]")).toBeVisible();
    await expect(page).toHaveURL(url);
  });
}

for (const activity of ["study", "sing"]) {
  test(activity + " reloads an older song after one temporary failure", async ({ page }) => {
    const visitor = await phone(page, host);
    const headers = { "access-control-allow-origin": host };
    await page.route(origin + "/.well-known/pirate-client.json", route => route.fulfill({
      headers, json: { schema: "pirate.community-client-config/1", communityId, canonicalOrigin,
        memberAccess: { origins: [host], generation: 2, authority: "0x" + "8".repeat(64) } },
    }));
    for (const path of ["/api/capabilities/opening", "/api/capabilities"])
      await page.route(origin + path, route => route.fulfill({ headers, json: {
        schema: "pirate.community-capabilities/1", policyVersion: policy, study: true, signIn: false,
      } }));
    let requests = 0;
    await page.route(origin + "/api/public/posts/" + catalogPostId, route => ++requests === 1
      ? route.fulfill({ status: 502, headers })
      : route.fulfill({ headers, json: {
          manifest: { schema: "pirate.community-post/3", postId: catalogPostId, authorId: catalogAuthorId,
            title: "Older song", language: "en", rating: "general" },
          audioUrl: catalogAudioPath, postUrl: "/#song-" + catalogPostId, transactionHash: "0x" + "5".repeat(64),
        } }));
    const url = host + "/?" + activity + "=" + catalogPostId;
    await page.goto(url);
    await expect(page.getByText("Couldn’t load this song", { exact: true })).toBeVisible();
    await expect(page.getByText("Sign in to " + activity, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(url);
    expect(requests).toBe(2);
    expect(visitor.reads.filter(path => path === probe)).toHaveLength(1);
  });
}

test("an unreadable linked-video 404 leaves the healthy list alone", async ({ page }) => {
  const visitor = await phone(page, host);
  const headers = { "access-control-allow-origin": host };
  const missing = "00000000-0000-4000-8000-000000000002";
  const id = "00000000-0000-4000-8000-000000000001", playbackUrl = "/api/media/" + id + "/playback";
  let links = 0, lists = 0;
  await page.route(origin + "/api/media/feed?video=" + missing, route => {
    links++;
    return route.fulfill({ status: 404, headers, body: "Missing" });
  });
  await page.route(origin + "/api/media/feed", route => {
    lists++;
    return route.fulfill({ headers, json: { version: MEDIA_VERSION, cursor: null, items: [{
      id, authorId: catalogAuthorId, songPostId: catalogPostId, songKey: catalogPostId,
      songRevision: 1, title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl,
    }] } });
  });
  await page.route(origin + playbackUrl, route => route.fulfill({ status: 404, headers }));
  await page.goto(host + "/#video-" + missing);
  await expect(page.locator('[data-media-post="' + id + '"]')).toBeVisible();
  await pause(4500);
  expect([links, lists]).toEqual([1, 1]);
  expect(visitor.reads).not.toContain(probe);
});

test("manual retry during a recheck sends no overlapping public reads", async ({ page }) => {
  const visitor = await phone(page, host);
  const reads = new Set<string>(), overlaps: string[] = [];
  page.on("request", request => {
    const url = request.url();
    if (!url.startsWith(origin + "/") || url.startsWith(origin + proof)) return;
    if (reads.has(url)) overlaps.push(new URL(url).pathname);
    reads.add(url);
  });
  page.on("requestfinished", request => { reads.delete(request.url()); });
  page.on("requestfailed", request => { reads.delete(request.url()); });
  let requests = 0, active = 0, peak = 0;
  await page.route(origin + communityRead, async route => {
    peak = Math.max(peak, ++active);
    try {
      if (++requests === 1) {
        visitor.setReply(502);
        return await route.fulfill({ status: 502, headers: { "access-control-allow-origin": host } });
      }
      await pause(250);
      return await route.fallback();
    } finally { active--; }
  });
  await page.goto(host);
  const retry = page.getByRole("button", { name: "Try again" });
  await expect(retry).toBeVisible();
  await pause(4200);
  await retry.click();
  visitor.setReply(answer);
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(page).toHaveTitle(name);
  expect(overlaps).toEqual([]);
  expect(peak).toBe(1);
  expect(requests).toBe(2);
  expect(visitor.reads).not.toContain(probe);
});

test("typing while the opening page is down cancels automatic reload", async ({ page }) => {
  const visitor = await phone(page, host);
  await page.clock.install();
  await page.route(origin + communityRead, route => route.fulfill({
    status: 502, headers: { "access-control-allow-origin": host },
  }));
  await page.goto(host);
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await page.evaluate(() => document.body.append(document.createElement("textarea")));
  await page.locator("textarea").fill("draft");
  await page.clock.fastForward(65_000);
  await expect(page.locator("textarea")).toHaveValue("draft");
  expect(visitor.reads).not.toContain(probe);
});

// Opening across service interruptions, deferred code and route changes.
const openingHeaders = { "access-control-allow-origin": host };
const clientRead = "/.well-known/pirate-client.json";
const listRead = "/api/media/feed";
const sharedVideo = "00000000-0000-4000-8000-000000000001";
const again = (page: Page) => page.getByRole("button", { name: "Try again", exact: true });

// Observe the real fetch and body without replacing either promise. Browser
// events can arrive later than the signal or the rejected fetch in the page.
async function traceOpening(page: Page, path: string) {
  const target = origin + path;
  const prefix = "opening trace ";
  page.on("console", entry => {
    if (entry.text().startsWith(prefix)) console.log(entry.text());
  });
  const seen = new Map<object, number>();
  const observe = (event: string) => (request: { url(): string }) => {
    if (request.url() !== target) return;
    if (!seen.has(request)) seen.set(request, seen.size + 1);
    console.log(prefix + path, event, seen.get(request));
  };
  page.on("request", observe("request"));
  page.on("requestfinished", observe("requestfinished"));
  page.on("requestfailed", observe("requestfailed"));
  await page.addInitScript(({ target, path, prefix }) => {
    const log = (event: string) => console.log(prefix + path + " " + event + " @" + Math.round(performance.now()));
    const send = window.fetch.bind(window);
    let count = 0;
    window.fetch = (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== target) return send(input, init);
      const id = ++count;
      const mark = (event: string) => log(event + " " + id);
      mark("fetch");
      init?.signal?.addEventListener("abort", () => mark("abort"), { once: true });
      const pending = send(input, init);
      pending.then(response => {
        mark("headers");
        for (const method of ["json", "text", "arrayBuffer"] as const) {
          const consume = response[method].bind(response);
          Object.defineProperty(response, method, { configurable: true, value: () => {
            mark("read " + method);
            const body = consume();
            body.then(() => mark("body done"), () => mark("body failed"));
            return body;
          } });
        }
      }, () => mark("fetch rejected"));
      return pending;
    };
    new PerformanceObserver(list => {
      for (const entry of list.getEntriesByName(target)) log("resource end " + Math.round(entry.startTime + entry.duration));
    }).observe({ type: "resource" });
    const feeds = new Map<Element, number>();
    let last = "";
    new MutationObserver(() => {
      const feed = document.querySelector("main[data-video-feed]");
      if (feed && !feeds.has(feed)) feeds.set(feed, feeds.size + 1);
      const retry = [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Try again");
      const owner = !retry ? "none" : feed?.contains(retry) ? "videos" : "page";
      const next = "feed " + (feed ? feeds.get(feed) + " " + feed.getAttribute("data-video-feed") : "absent") +
        " retry " + owner;
      if (next !== last) log(last = next);
    }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-video-feed"] });
  }, { target, path, prefix });
}

test("manual retry wakes the longest address pause before the opening budget expires", async ({ page }) => {
  await page.clock.install();
  const visitor = await phone(page, host);
  await traceOpening(page, listRead);
  let attempts = 0;
  const checks = () => visitor.reads.filter(path => path === proof).length;
  await page.route(origin + communityRead, route => {
    if (++attempts > 1) return route.fallback();
    visitor.setReply(502);
    return route.fulfill({ status: 502, headers: openingHeaders });
  });
  await page.goto(host);
  await expect(again(page)).toBeVisible();
  await expect.poll(checks).toBeGreaterThan(1);
  // Six more unsuccessful answers take even the half-second pause to 30s.
  for (let n = 0; n < 6; n++) {
    await pause(100);
    const before = checks();
    await page.clock.fastForward(30_000);
    await expect.poll(checks).toBeGreaterThan(before);
  }
  await pause(100);
  const before = checks();
  const completed = page.waitForEvent("requestfinished", request => request.url() === origin + listRead);
  visitor.setReply(answer);
  await again(page).click();
  await expect.poll(checks).toBeGreaterThan(before);
  await expect(page).toHaveTitle(name);
  await completed;
  await expect(page.getByText("Nothing here yet", { exact: true })).toBeVisible();
  await page.clock.fastForward(25_000);
  await expect(again(page)).toHaveCount(0);
  expect(attempts).toBe(2);
  expect(visitor.reads).not.toContain(probe);
});

test("a stalled replacement video list owns its retry after the title returns", async ({ page }) => {
  await page.clock.install();
  await phone(page, host);
  await traceOpening(page, listRead);
  await page.route(origin + communityRead, route =>
    route.fulfill({ status: 502, headers: openingHeaders }), { times: 1 });
  await page.goto(host);
  await expect(again(page)).toBeVisible();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  await page.route(origin + listRead, async route => {
    waiting = true;
    await held;
    await route.fallback();
  }, { times: 1 });
  try {
    await again(page).click();
    await expect(page).toHaveTitle(name);
    await expect.poll(() => waiting).toBe(true);
    await page.clock.fastForward(25_000);
    await expect(page.locator('main[data-video-feed="failed"]').getByRole("button", { name: "Try again" })).toBeVisible();
  } finally { release(); }
  await again(page).click();
  await expect(page.getByText("Nothing here yet")).toBeVisible();
});

function packedSong(postId: string) {
  return {
    manifest: { schema: "pirate.community-post/3", postId, authorId: catalogAuthorId,
      title: "Opening song", language: "en", rating: "general" },
    audioUrl: "/api/public/posts/" + postId + "/audio", postUrl: "/#song-" + postId,
    transactionHash: "0x" + "5".repeat(64),
  };
}

async function practicePhone(page: Page, down = false) {
  const visitor = await phone(page, host);
  const headers = openingHeaders;
  await page.route(origin + clientRead, route => route.fulfill({
    headers, json: { schema: "pirate.community-client-config/1", communityId, canonicalOrigin,
      memberAccess: { origins: [host], generation: 2, authority: "0x" + "8".repeat(64) } },
  }));
  await page.route(origin + "/api/public/authors?*", route => route.fulfill({
    headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
  }));
  await page.route(origin + "/api/feed", route => route.fulfill({
    headers, json: { schema: "pirate.community-feed/1", communityId, posts: [packedSong(catalogPostId)] },
  }));
  for (const path of ["/api/capabilities/opening", "/api/capabilities"])
    await page.route(origin + path, route => down ? route.fulfill({ headers, status: 502 })
      : route.fulfill({ headers, json: {
        schema: "pirate.community-capabilities/1", policyVersion: policy, study: true, signIn: false,
      } }));
  return { ...visitor, restore() { down = false; } };
}

const olderId = "0x" + "4".repeat(64);
test("an older song can time out while proof is pending and retry once", async ({ page }) => {
  test.setTimeout(40_000);
  const visitor = await practicePhone(page);
  let songs = 0;
  await page.route(origin + "/api/public/posts/" + olderId, route => {
    songs++;
    return route.fulfill({ headers: openingHeaders, json: packedSong(olderId) });
  });
  await page.goto(host + "/#/community");
  await expect(page.locator("[data-community-page]")).toBeVisible();
  visitor.setReply(502);
  await page.evaluate(id => {
    dispatchEvent(new Event("offline"));
    location.hash = "song-" + id;
  }, olderId);
  await expect(again(page)).toBeVisible({ timeout: 23_000 });
  expect(songs).toBe(0);
  visitor.setReply(answer);
  await again(page).click();
  await expect(page.locator("[data-song-player]")).toBeVisible();
  expect(songs).toBe(1);
});

for (const reload of [false, true]) {
  test("Home module stalls after entry, recover by " + (reload ? "reload" : "late arrival"), async ({ page }) => {
    await page.clock.install();
    await phone(page, host);
    const url = host + "/?return=1#video-" + sharedVideo;
    const inventory = JSON.parse(await readFile(join(root, "bundle/inventory.json"), "utf8"));
    const chunk = inventory.initial.find((file: string) => /\/home-feed-[^/]+\.js$/.test(file));
    expect(chunk).toBeTruthy();
    expect(chunk).not.toBe(inventory.entry);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(host + chunk, async route => { await held; await route.fallback(); }, { times: 1 });
    const button = page.getByRole("button", { name: "Reload page" });
    try {
      await page.goto(url, { waitUntil: "commit" });
      await expect(page).toHaveTitle(name);
      await expect(page.locator("#member-status")).toHaveCount(0);
      await expect(page.locator('[data-video-feed="loading"]')).toBeVisible();
      await expect(button).toBeHidden();
      await page.clock.fastForward(15_000);
      await expect(page.getByText("This page is taking longer than usual.", { exact: true })).toBeVisible();
      await expect(button).toBeVisible();
      if (reload) await button.click();
    } finally { release(); }
    await expect(page.getByText("Nothing here yet")).toBeVisible();
    await expect(button).toBeHidden();
    await expect(page).toHaveURL(url);
  });
}

test("a hidden song cannot reload Karaoke and can be retried after exit", async ({ page }) => {
  const visitor = await practicePhone(page);
  let requests = 0;
  await page.route(origin + "/api/public/posts/" + olderId, route => ++requests === 1
    ? route.fulfill({ headers: openingHeaders, status: 502 })
    : route.fulfill({ headers: openingHeaders, json: packedSong(olderId) }));
  const url = host + "/?sing=" + catalogPostId + "#song-" + olderId;
  await page.goto(url);
  const activity = page.getByText("Sign in to sing", { exact: true });
  await expect(activity).toBeVisible();
  await expect(page).toHaveURL(url);
  await pause(4500);
  await expect(activity).toBeVisible();
  expect.soft(visitor.reads).not.toContain(probe);
  expect(requests).toBe(0);
  await page.getByRole("button", { name: "Exit karaoke" }).click();
  await expect(again(page)).toBeVisible();
  await again(page).click();
  await expect(page.locator("[data-song-player]")).toBeVisible();
  expect(requests).toBe(2);
});

for (const activity of ["study", "sing"]) {
  test(activity + " recovers when both capability answers return after 502", async ({ page }) => {
    const visitor = await practicePhone(page, true);
    const url = host + "/?" + activity + "=" + catalogPostId;
    await page.goto(url);
    await expect(page).toHaveTitle(name);
    await expect(page.getByText("Couldn’t load this song", { exact: true })).toBeVisible();
    visitor.restore();
    await expect(page.getByText("Sign in to " + activity, { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(url);
    expect(visitor.reads.filter(path => path === probe)).toHaveLength(1);
  });
}

const fullCaps = origin + "/api/capabilities";
const quickCaps = fullCaps + "/opening";

function practiceCounts(page: Page) {
  const loads = documents(page);
  const full = observeReads(page, fullCaps), quick = observeReads(page, quickCaps);
  const probes = observeReads(page, origin + probe);
  return () => ({ full: full.started, quick: quick.started, documents: loads(), probes: probes.started });
}

for (const activity of ["study", "sing"]) {
  for (const fault of ["deadline", "quick", "community", "older song", "chain"] as const) {
    test(activity + " keeps a capabilities 404 until a tap, " + fault, async ({ page }) => {
      test.setTimeout(50_000);
      const native = fault === "deadline" || fault === "chain";
      if (!native) await page.clock.install();
      const visitor = await practicePhone(page, fault !== "older song");
      const counts = practiceCounts(page);
      const url = host + "/?" + activity + "=" + (fault === "older song" ? olderId : catalogPostId);
      const headers = openingHeaders;
      const quick = page.waitForResponse(quickCaps);
      const refused = page.waitForResponse(response => response.status() === 404 &&
        response.url() === (fault === "quick" ? quickCaps : fullCaps));
      if (fault === "deadline") await stallRefusal(page, fullCaps, 404);
      if (fault === "community") await page.route(origin + communityRead, async route => {
        await Promise.all([quick, refused]);
        await route.fulfill({ headers, status: 502 });
      }, { times: 1 });
      // A quick success starts the older lookup before the full refusal arrives.
      const older = origin + "/api/public/posts/" + olderId;
      const lookup = fault === "older song" ? page.waitForRequest(older) : undefined;
      if (lookup) await page.route(older, async route => {
        if (counts().documents > 1) return route.fulfill({ headers, json: packedSong(olderId) });
        await refused;
        await route.fulfill({ headers, status: 502 });
      });
      await page.route(fault === "quick" ? quickCaps : fullCaps, async route => {
        await lookup;
        await route.fulfill({ status: 404, headers, contentType: "application/json",
          body: fault === "deadline" ? '{"error":' : '{"error":"unavailable"}' });
      }, { times: 1 });
      if (fault === "chain") await page.route(fullCaps, route => route.fulfill({
        headers, status: 503, json: { error: "community_authority_unavailable" },
      }), { times: 1 });

      await page.goto(url);
      expect((await quick).status()).toBe(fault === "quick" ? 404 : lookup ? 200 : 502);
      await refused;
      if (fault === "deadline")
        await expect(page.locator("html")).toHaveAttribute("data-refused", /application\/json/);
      // The native practice signal expires before the later request timer.
      // After a chain wait the refusal arrives at 15s and the next tick is at 30s.
      await Promise.all([expect(again(page)).toBeVisible({ timeout: 30_000 }),
        pause(fault === "deadline" ? 26_000 : fault === "chain" ? 16_000 : 0)]);
      visitor.restore();
      if (native) await pause(5000);
      else {
        await page.clock.fastForward(26_000);
        await page.clock.fastForward(5000);
        await pause(300);
      }
      const full = fault === "chain" ? 2 : 1;
      console.log("practice 404", activity, fault, counts());
      expect(counts()).toEqual({ full, quick: 1, documents: 1, probes: 0 });
      await again(page).tap();
      await expect(page.getByText("Sign in to " + activity, { exact: true })).toBeVisible();
      await expect(page).toHaveURL(url);
      await expect.poll(counts).toEqual({ full: full + 1, quick: 2, documents: 2, probes: 0 });
      expect(visitor.reads).not.toContain(probe);
    });
  }

  test(activity + " opens on full success despite a quick refusal", async ({ page }) => {
    await practicePhone(page);
    const counts = practiceCounts(page);
    await page.route(quickCaps, route => route.fulfill({ headers: openingHeaders, status: 404 }));
    const quick = page.waitForResponse(quickCaps);
    await page.route(fullCaps, async route => { await quick; await route.fallback(); });
    await page.goto(host + "/?" + activity + "=" + catalogPostId);
    await expect(page.getByText("Sign in to " + activity, { exact: true })).toBeVisible();
    expect(counts()).toEqual({ full: 1, quick: 1, documents: 1, probes: 0 });
  });
}

test("a quick refusal during a recovery probe prevents a practice reload", async ({ page }) => {
  await page.clock.install();
  const visitor = await practicePhone(page, true);
  const counts = practiceCounts(page);
  const checking = page.waitForRequest(origin + probe);
  await stallRefusal(page, quickCaps, 404);
  await page.route(quickCaps, async route => {
    await checking;
    await route.fulfill({ headers: openingHeaders, status: 404, contentType: "application/json", body: '{"error":' });
  }, { times: 1 });
  await page.route(origin + probe, async route => {
    await expect(page.locator("html")).toHaveAttribute("data-refused", /application\/json/);
    await route.fallback();
  });
  await page.goto(host + "/?study=" + catalogPostId);
  await expect(again(page)).toBeVisible();
  visitor.restore();
  const checked = page.waitForResponse(origin + probe);
  await page.clock.fastForward(5000);
  await checked;
  await page.clock.fastForward(26_000);
  await pause(300);
  console.log("practice 404 during probe", counts());
  expect(counts()).toEqual({ full: 1, quick: 1, documents: 1, probes: 1 });
  await again(page).tap();
  await expect(page.getByText("Sign in to study", { exact: true })).toBeVisible();
  await expect.poll(counts).toEqual({ full: 2, quick: 2, documents: 2, probes: 1 });
});

test("chain waiting cannot retry a permanent community refusal", async ({ page }) => {
  await page.clock.install();
  const visitor = await phone(page, host);
  const headers = openingHeaders;
  let requests = 0, refused = true;
  await page.route(origin + "/api/capabilities", route => route.fulfill({ headers, json: {
    schema: "pirate.community-capabilities/1", policyVersion: policy, waiting: refused,
  } }));
  await page.route(origin + communityRead, route => {
    requests++;
    return refused ? route.fulfill({ status: 403, headers }) : route.fallback();
  });
  await page.goto(host);
  await expect(again(page)).toBeVisible();
  await pause(150);
  await page.clock.fastForward(16_000);
  await pause(250);
  expect(requests).toBe(1);
  expect(visitor.reads).not.toContain(probe);
  refused = false;
  await again(page).click();
  await expect(page).toHaveTitle(name);
  expect(requests).toBe(2);
});

function observeReads(page: Page, url: string) {
  const counts = { started: 0, peak: 0, cancelled: 0 };
  let active = 0;
  page.on("request", request => {
    if (request.url() !== url) return;
    counts.started++;
    counts.peak = Math.max(counts.peak, ++active);
  });
  page.on("requestfinished", request => { if (request.url() === url) active--; });
  page.on("requestfailed", request => { if (request.url() === url) { active--; counts.cancelled++; } });
  return counts;
}

for (const path of [clientRead, listRead, "/api/capabilities/opening"]) {
  test("superseded public request stops before its replacement " + path, async ({ page }) => {
    const visitor = await phone(page, host);
    await traceOpening(page, path);
    const url = origin + path;
    const counts = observeReads(page, url);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route(url, async route => { await held; await route.fallback(); }, { times: 1 });
    try {
      if (path !== listRead) {
        await page.route(origin + communityRead, route =>
          route.fulfill({ status: 502, headers: openingHeaders }), { times: 1 });
        await page.goto(host);
        await expect(again(page)).toBeVisible();
        expect(counts.started).toBe(1);
        await again(page).click();
      } else {
        await page.goto(host + "/#video-" + sharedVideo);
        await expect(page).toHaveTitle(name);
        await expect.poll(() => counts.started).toBe(1);
        // The linked read, unlike the list preload, starts only once Home mounts.
        await expect.poll(() => visitor.reads).toContain(listRead);
        await page.evaluate(() => { location.hash = "video-00000000-0000-4000-8000-000000000002"; });
      }
      await expect(page.getByText("Nothing here yet")).toBeVisible();
      expect(counts.started).toBe(2);
      expect.soft(counts.peak).toBe(1);
      expect(counts.cancelled).toBe(1);
    } finally { release(); }
  });
}

for (const hold of ["community", "Home module"]) {
  test("Community takes the pending Home list while waiting for " + hold, async ({ page }) => {
    const visitor = await phone(page, host);
    await traceOpening(page, listRead);
    const headers = openingHeaders;
    for (const path of ["/api/capabilities/opening", "/api/capabilities"])
      await page.route(origin + path, route => route.fulfill({ headers, json: {
        schema: "pirate.community-capabilities/1", policyVersion: policy, publicVideo: true,
        signIn: false, creatorConnection: false, upload: false, publication: false,
      } }));
    await page.route(origin + "/api/public/authors?*", route => route.fulfill({
      headers, json: { schema: "pirate.community-profile-list/1", communityId, profiles: [] },
    }));
    const playbackUrl = "/api/media/" + sharedVideo + "/playback";
    await page.route(origin + playbackUrl, route => route.fulfill({ headers, status: 404 }));
    const url = origin + listRead;
    const counts = observeReads(page, url);
    let release!: () => void, resume!: () => void;
    const list = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { resume = resolve; });
    let waiting = false, lists = 0;
    await page.route(url, async route => {
      if (++lists === 1) await list;
      await route.fulfill({ headers, json: { version: MEDIA_VERSION, cursor: null, items: [{
        id: sharedVideo, authorId: catalogAuthorId, songPostId: catalogPostId, songKey: catalogPostId,
        songRevision: 1, title: "Clip", readyAt: 1, durationMs: 4000, playbackUrl,
      }] } });
    });
    const inventory = JSON.parse(await readFile(join(root, "bundle/inventory.json"), "utf8"));
    const chunk = inventory.initial.find((file: string) => /\/home-feed-[^/]+\.js$/.test(file));
    expect(chunk).toBeTruthy();
    await page.route(hold === "community" ? origin + communityRead : host + chunk, async route => {
      waiting = true;
      await pending;
      await route.fallback();
    });
    const app = page.waitForRequest(origin + "/api/capabilities");
    try {
      await page.goto(host, { waitUntil: "commit" });
      await app;
      await expect.poll(() => waiting && lists === 1).toBe(true);
      if (hold === "Home module") {
        await expect(page).toHaveTitle(name);
        await expect(page.locator('main[data-video-feed="loading"]')).toBeVisible();
      }
      await page.evaluate(() => new Promise<void>(resolve => {
        addEventListener("hashchange", () => resolve(), { once: true });
        location.hash = "/community";
      }));
      if (hold === "community") resume();
      await expect(page.locator("[data-community-page]")).toBeVisible();
      // Give the lazy Community reader time to ask while the preload is still held.
      await pause(500);
      release();
      await expect(page.locator('[data-media-post="' + sharedVideo + '"]')).toBeVisible();
      console.log("Community list", hold, counts);
      expect.soft(counts.peak).toBe(1);
      expect(counts.started - counts.cancelled).toBe(1);
      expect(visitor.refused).toEqual([]);
    } finally { resume(); release(); }
  });
}

function documents(page: Page) {
  let count = 0;
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) count++;
  });
  return () => count;
}

async function stallRefusal(page: Page, url: string, status: number) {
  // Playwright fulfils a whole body. Keep the actual status, headers and bytes
  // but withhold the end of the stream, including from any cloned reader.
  await page.addInitScript(({ url, status, media }) => {
    const send = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await send(input, init);
      if (String(input) !== url || response.status !== status) return response;
      const body = response.body!.pipeThrough(new TransformStream({
        flush: () => new Promise<void>((_, reject) => {
          const signal = init?.signal;
          if (media) signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      }));
      document.documentElement.dataset.refused = response.headers.get("content-type") ?? "";
      return new Response(body, response);
    };
  }, { url, status, media: url === origin + listRead });
}

for (const [status, first, stall] of [
  [403, "list"], [403, "link"], [408, "list"], [429, "link"], [403, "list", true],
] as const) {
  test("list " + status + " with linked 502, " + first + " first" + (stall ? ", stalled JSON" : ""), async ({ page }) => {
    await page.clock.install();
    const visitor = await phone(page, host);
    const loads = documents(page);
    const urls = { list: origin + listRead, link: origin + listRead + "?video=" + sharedVideo };
    const order: string[] = [];
    const counts = { list: 0, link: 0 };
    if (stall) await stallRefusal(page, urls.list, status);
    const firstDone = page.waitForEvent("requestfinished", request => request.url() === urls[first]);
    let restored = false;
    for (const kind of ["list", "link"] as const) {
      await page.route(urls[kind], async route => {
        counts[kind]++;
        if (restored) return route.fallback();
        if (kind !== first) await firstDone;
        order.push(kind);
        if (stall && kind === "list") return route.fulfill({
          status, headers: openingHeaders, contentType: "application/json", body: '{"error":',
        });
        await route.fulfill({ headers: openingHeaders, status: kind === "list" ? status : 502,
          json: { error: "unavailable" } });
      });
    }
    await page.goto(host + "/#video-" + sharedVideo);
    await expect.poll(() => order.length).toBe(2);
    expect(order[0]).toBe(first);
    await pause(150);
    if (stall) {
      await expect(page.locator("html")).toHaveAttribute("data-refused", /application\/json/);
      await page.clock.fastForward(26_000);
      await page.clock.fastForward(5000);
      await pause(300);
      console.log("stalled list", counts, loads(), visitor.reads.filter(path => path === probe).length);
      expect(counts).toEqual({ list: 1, link: 1 });
    }
    if (status !== 403) restored = true;
    await page.clock.fastForward(2500);
    if (status === 403) {
      await expect(again(page)).toBeVisible();
      await page.clock.fastForward(5000);
      await pause(300);
      console.log("refused list", first, counts, loads(), visitor.reads.filter(path => path === probe).length);
      expect.soft(counts).toEqual({ list: 1, link: 1 });
      expect.soft(loads()).toBe(1);
      expect.soft(visitor.reads).not.toContain(probe);
      restored = true;
      await again(page).click();
    }
    await expect(page.getByText("Nothing here yet", { exact: true })).toBeVisible();
    expect(counts).toEqual({ list: 2, link: 2 });
    expect(loads()).toBe(1);
    expect(visitor.reads).not.toContain(probe);
  });
}

for (const status of [403, 404]) test("a community " + status + " with stalled JSON stays refused past the opening deadline", async ({ page }) => {
  await page.clock.install();
  const visitor = await phone(page, host);
  const loads = documents(page);
  let requests = 0, restored = false;
  const url = origin + communityRead;
  await page.route(url, route => {
    requests++;
    return restored ? route.fallback() : route.fulfill({
      status, headers: openingHeaders, contentType: "application/json", body: '{"error":',
    });
  });
  await stallRefusal(page, url, status);
  await page.goto(host);
  await expect(page.locator("html")).toHaveAttribute("data-refused", /application\/json/);
  if (status === 403) await expect.soft(again(page)).toBeVisible({ timeout: 1500 });
  else await pause(150);
  await page.clock.fastForward(26_000);
  await expect(again(page)).toBeVisible();
  await page.clock.fastForward(5000);
  await pause(300);
  console.log("stalled community", status, requests, loads(), visitor.reads.filter(path => path === probe).length);
  expect.soft(requests).toBe(1);
  expect.soft(loads()).toBe(1);
  expect.soft(visitor.reads).not.toContain(probe);
  await expect(again(page)).toBeVisible();
  restored = true;
  await again(page).click();
  await expect(page.getByText("Nothing here yet", { exact: true })).toBeVisible();
  expect(requests).toBe(2);
  expect(loads()).toBe(1);
  expect(visitor.reads).not.toContain(probe);
});

import { botJourney, prizeJourney, profileJourney } from "./fixtures/member-profile.ts";
for (const [label, journey] of [
  ["edit, reload and share a profile", profileJourney],
  ["read a prize notification and return from verification to claim", prizeJourney],
  ["open the bot’s song buttons without native resolution", botJourney],
] as const) {
  test("packed gateway can " + label, async ({ page }) => {
    await phone(page, host);
    await journey(page, { host, origin, communityId, canonicalOrigin });
    await expect(page).toHaveTitle(name);
  });
}

for (const pageOrigin of [canonicalOrigin, "https://community.eth", host]) {
  test("a restricted winner can follow a notice and return from verification on " + pageOrigin, async ({ page }) => {
    await phone(page, pageOrigin);
    await prizeJourney(page, { host: pageOrigin, origin, communityId, canonicalOrigin }, true);
    await expect(page).toHaveTitle(name);
  });
}

for (const delay of ["headers", "body", "expired", "ended", "short", "return", "pause", "gateway", "delayed", "queued",
  "sleep-reserved", "sleep-visible", "sleep-pay", "sleep-copy"] as const)
  test("packed Live with independent payer and " + delay, async ({ page, browser }) => {
    test.setTimeout(100_000);
    await packedLive(page, browser, async target => { await phone(target, host); },
      { host, origin, communityId, canonicalOrigin }, delay);
  });

import { practice, withWorklet } from "./fixtures/member-practice.ts";
for (const activity of ["study", "sing", "missing", "dance"] as const)
  test("packed signed-in practice " + activity, async ({ page }) => {
    test.setTimeout(75000);
    const visit = async (browserPage: Page) => {
      await phone(browserPage, host);
      await practice(browserPage, host, origin, canonicalOrigin, communityId, activity);
    };
    if (activity === "sing") await withWorklet(site, host, visit);
    else await visit(page);
  });

test("public 429 and 503 skip forced proof while named calls verify address even without events", async ({ page }) => {
  const visitor = await phone(page, host);
  await page.goto(host + "/#/community");
  await expect(page).toHaveTitle(name);
  const proofs = () => visitor.reads.filter(path => path === proof).length;
  const baseline = proofs();
  const cors = { "access-control-allow-origin": host, "cache-control": "no-store" };
  let publicMode: "ok" | "429" | "503" | "404" | "abort" = "ok";
  let namedSent = 0;
  await page.route(origin + "/api/public/community", route => {
    if (publicMode === "abort") return route.abort("connectionreset");
    if (publicMode !== "ok") return route.fulfill({ status: Number(publicMode), headers: cors, json: { error: "busy" } });
    return route.fulfill({ status: 200, headers: cors, json: { communityId, name } });
  });
  await page.route(origin + "/api/named/**", route => {
    namedSent++;
    return route.fulfill({ status: 200, headers: cors, json: { ok: true } });
  });
  const call = (path: string, method = "GET") => page.evaluate(async ([url, verb]) => {
    try { return (await window.pirateAddressGuard!(fetch, url, { method: verb, credentials: "omit" })).status; }
    catch { return -1; }
  }, [origin + path, method] as const);

  // Public 429 and 503 do not force a new proof.
  publicMode = "429";
  expect(await call("/api/public/community")).toBe(429);
  publicMode = "503";
  expect(await call("/api/public/community")).toBe(503);
  await pause(150);
  expect(proofs()).toBe(baseline);
  publicMode = "ok";

  // Concurrent /api/named/ calls share one running proof check.
  const beforeNamed = proofs();
  const [a, b] = await page.evaluate(async base => {
    const go = (p: string) => window.pirateAddressGuard!(fetch, base + p, { credentials: "omit" }).then(r => r.status);
    return Promise.all([go("/api/named/actions/profile/owner"), go("/api/named/actions/uploads")]);
  }, origin);
  expect([a, b]).toEqual([200, 200]);
  expect(proofs()).toBe(beforeNamed + 1);
  namedSent = 0;

  // Address reassigned without any event: login, action, and upload retry must
  // never leave the page before proof fails and stops the tab.
  for (const [label, path, method] of [
    ["login", "/api/named/challenge", "POST"],
    ["action", "/api/named/actions/profile/owner", "GET"],
    ["upload retry", "/api/named/actions/uploads/11111111-1111-4111-8111-111111111111/audio", "PUT"],
  ] as const) {
    visitor.setReply({ ...answer, origin: "https://192.0.2.2" });
    expect(await call(path, method), label).toBe(-1);
    expect(namedSent, label + " left the page after address move").toBe(0);
    await expect(page.getByText(failure, { exact: true })).toBeVisible();
    visitor.setReply(answer);
    await page.reload();
    await expect(page).toHaveTitle(name);
  }

  // Public 404 when server moved still forces proof and stops at once.
  const before404 = proofs();
  visitor.setReply({ ...answer, origin: "https://192.0.2.2" });
  publicMode = "404";
  expect(await call("/api/public/community")).toBe(404);
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
  expect(proofs()).toBeGreaterThan(before404);

  // Public transport error when server moved still forces proof and stops at once.
  visitor.setReply(answer);
  publicMode = "ok";
  await page.reload();
  await expect(page).toHaveTitle(name);
  const beforeAbort = proofs();
  visitor.setReply({ ...answer, origin: "https://192.0.2.2" });
  publicMode = "abort";
  expect(await call("/api/public/community")).toBe(-1);
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
  expect(proofs()).toBeGreaterThan(beforeAbort);

  // Wrong communityId on /api/feed still stops at once.
  visitor.setReply(answer);
  publicMode = "ok";
  await page.reload();
  await expect(page).toHaveTitle(name);
  await page.route(origin + "/api/feed", route => route.fulfill({
    status: 200, headers: cors, json: { schema: "pirate.community-feed/1", communityId: "0x" + "0".repeat(64), posts: [] },
  }));
  expect(await call("/api/feed")).toBe(-1);
  await expect(page.getByText(failure, { exact: true })).toBeVisible();
});

const packedScanCases = [
  ["done", 0], ["done", 1], ["done", 2],
  ["given-up", 0], ["given-up", 1], ["given-up", 2],
  ["provider-over", 0], ["provider-over", 1],
  ["provider-refused", 0], ["provider-refused", 1],
  ["deadline", 0], ["return-after-deadline", 1], ["opening-hangs", 0],
  ["signed-out", 1], ["blocked", 1], ["other-account", 1], ["song-left", 1],
  ["failed-session-refresh", 1], ["late-post-end-read", 0],
] as const;

for (const [outcome, hops] of packedScanCases) {
  test(`packed .eth palm scan table: ${outcome} (${hops} hops)`, async ({ page }) => {
    const usesClock = outcome === "deadline" || outcome === "return-after-deadline" || outcome === "opening-hangs" || outcome === "late-post-end-read";
    if (usesClock) await page.clock.install();
    const authority = "0x" + "8".repeat(64);
    const token = "a".repeat(64), otherToken = "b".repeat(64);
    const authorId = "0x" + "3".repeat(64), otherAuthorId = "0x" + "4".repeat(64);
    const secondPostId = "0x" + "7".repeat(64);
    const cors = { "access-control-allow-origin": host, "cache-control": "no-store" };
    await page.addInitScript(({ scope, value }) => {
      Object.defineProperty(navigator, "userAgent", { configurable: true, get: () => "Mozilla/5.0 (Linux; Android 14)" });
      sessionStorage.setItem("pirate.named-member.scope", JSON.stringify({ scope, until: Date.now() + 3_600_000 }));
      sessionStorage.setItem("pirate.named-member.token", value);
    }, { scope: JSON.stringify([host, communityId, canonicalOrigin, 2, authority]), value: token });
    await practicePhone(page);
    await page.route(origin + "/api/feed", route => route.fulfill({
      headers: cors, json: {
        schema: "pirate.community-feed/1", communityId,
        posts: [packedSong(catalogPostId), { ...packedSong(secondPostId), manifest: { ...packedSong(secondPostId).manifest, title: "Second song" } }],
      },
    }));
    const key = "A".repeat(43) + "=";
    const launchUrl = "veros://verify?" + new URLSearchParams({ sessionId: "eth1", key, action: "verify" });
    let sessionReads = 0, sessionFails = 0, blocked = false;
    let verified = false, pollMode: "pending" | "complete" | "over" | "refused" = "pending";
    let hangOpen = outcome === "opening-hangs", voted = false, score = 8;
    let getCount = 0;
    let releaseLateGet!: () => void;
    const lateGet = new Promise<void>(resolve => { releaseLateGet = resolve; });
    const steps: string[] = [];
    await page.route(origin + "/api/named/session", route => {
      sessionReads++;
      if (sessionFails > 0) {
        sessionFails--;
        return route.fulfill({ status: 502, headers: cors, json: { error: "unavailable" } });
      }
      const auth = route.request().headers().authorization;
      if (auth === "Bearer " + token)
        return route.fulfill({ headers: cors, json: {
          authenticated: true, communityId, generation: 2, authorId,
          wallet: "0x" + "1".repeat(40), expiresInMs: 3_600_000, ...(blocked ? { blocked: true } : {}),
        } });
      if (auth === "Bearer " + otherToken)
        return route.fulfill({ headers: cors, json: {
          authenticated: true, communityId, generation: 2, authorId: otherAuthorId,
          wallet: "0x" + "2".repeat(40), expiresInMs: 3_600_000,
        } });
      return route.fulfill({ status: 401, headers: cors, json: {} });
    });
    await page.route(origin + "/api/named/actions/posts/*/engagement*", async route => {
      const request = route.request();
      const postMatch = request.url().match(/\/posts\/(0x[0-9a-f]{64})\/engagement/);
      const reqPost = postMatch?.[1] ?? catalogPostId;
      const auth = request.headers().authorization;
      const who = auth === "Bearer " + token ? authorId : auth === "Bearer " + otherToken ? otherAuthorId : "";
      if (!who) return route.fulfill({ status: 401, headers: cors, json: {} });
      if (request.method() === "GET") {
        getCount++;
        if (outcome === "late-post-end-read" && getCount === 2) {
          await lateGet;
          return route.fulfill({
            headers: cors,
            json: {
              communityId, postId: reqPost, score: 11, viewerVote: null, voteVersion: 0,
              commentCount: 0, comments: [], nextCursor: null,
              viewer: { authorId: who, access: "verify" },
            },
          });
        }
        return route.fulfill({
          headers: cors,
          json: {
            communityId, postId: reqPost, score: voted ? score + 1 : score,
            viewerVote: voted ? "up" : null, voteVersion: voted ? 1 : 0,
            commentCount: 0, comments: [], nextCursor: null,
            viewer: { authorId: who, access: blocked ? "blocked" : verified && who === authorId ? "verified" : "verify" },
          },
        });
      }
      const body = request.postDataJSON();
      if (body.verification) {
        steps.push(body.verification);
        if (body.verification === "open") {
          if (hangOpen) return new Promise<void>(() => {});
          return route.fulfill({ headers: cors, json: { state: "pending", launchUrl } });
        }
        if (body.verification === "poll") {
          if (pollMode === "over") return route.fulfill({ status: 409, headers: cors, json: { error: "verification_changed" } });
          if (pollMode === "refused") return route.fulfill({ status: 403, headers: cors, json: { error: "verification_refused" } });
          if (pollMode !== "complete") return route.fulfill({ headers: cors, json: { state: "pending" } });
          verified = true;
          return route.fulfill({ headers: cors, json: { state: "complete" } });
        }
        return route.fulfill({ headers: cors, json: { state: "cancelled" } });
      }
      steps.push("vote:" + who);
      voted = true;
      return route.fulfill({ headers: cors, json: { requestId: body.requestId, targetId: reqPost } });
    });

    const bounce = async (mutate?: "clear" | "other", sleepPastMs?: number) => {
      const before = sessionReads;
      await page.evaluate(({ mutate, otherToken }) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
        document.dispatchEvent(new Event("visibilitychange"));
        if (mutate === "clear") sessionStorage.removeItem("pirate.named-member.token");
        if (mutate === "other") sessionStorage.setItem("pirate.named-member.token", otherToken);
      }, { mutate, otherToken });
      if (sleepPastMs) await page.clock.setSystemTime(Date.now() + sleepPastMs);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
        window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        document.dispatchEvent(new Event("visibilitychange"));
      });
      if (mutate !== "clear" && !sleepPastMs) await expect.poll(() => sessionReads).toBeGreaterThan(before);
    };

    await page.goto(host + "/#song-" + catalogPostId);
    const votesGroup = page.getByRole("group", { name: "Votes on Opening song", exact: true });
    const up = votesGroup.getByRole("button", { name: "Upvote" });
    await expect(up).toBeEnabled();
    await up.click();

    if (outcome === "opening-hangs") {
      await expect.poll(() => steps).toContain("open");
      await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Cancel" })).toBeVisible();
      await expect(page.locator('button[aria-label="Upvote"]')).toBeDisabled();
    } else {
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      if (outcome === "done" && hops === 0) {
        await page.getByRole("button", { name: "Scan with another phone" }).click();
        await expect(page.getByRole("img", { name: "QR code for the Very.org app" })).toBeVisible();
        await page.getByRole("button", { name: "Back" }).click();
        await expect(page.getByRole("button", { name: "Open Very.org app" })).toBeVisible();
      }
      await page.getByRole("button", { name: "Open Very.org app" }).click();
      await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
    }

    score = 42;
    if (outcome === "done") {
      for (let i = 0; i < hops; i++) {
        await bounce();
        await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
      }
      pollMode = "complete";
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(votesGroup).toContainText("43");
      expect(steps).not.toContain("cancel");
      expect(steps).toContain("vote:" + authorId);
    } else if (outcome === "given-up") {
      for (let i = 0; i < hops; i++) await bounce();
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toBeEnabled();
      await expect(votesGroup).toContainText("42");
      // Second scan after Cancel survives further hops and completes.
      score = 60;
      await up.click();
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      await page.getByRole("button", { name: "Open Very.org app" }).click();
      for (let i = 0; i < Math.max(1, hops); i++) {
        await bounce();
        await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
      }
      pollMode = "complete";
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(votesGroup).toContainText("61");
      expect(steps).toContain("vote:" + authorId);
    } else if (outcome === "provider-over" || outcome === "provider-refused") {
      for (let i = 0; i < hops; i++) await bounce();
      pollMode = outcome === "provider-over" ? "over" : "refused";
      await expect(page.getByRole("dialog", { name: outcome === "provider-over" ? "Scan timed out" : "Couldn’t check" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
      await page.getByRole("button", { name: "Back" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toBeEnabled();
      await expect(votesGroup).toContainText("42");
      expect(steps.some(s => s.startsWith("vote:"))).toBe(false);
    } else if (outcome === "deadline" || outcome === "return-after-deadline") {
      if (outcome === "return-after-deadline") await bounce(undefined, 901_000);
      else await page.clock.fastForward(901_000);
      await expect(page.getByRole("dialog", { name: "Scan timed out" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
      expect(steps.some(s => s.startsWith("vote:"))).toBe(false);
      // Try again directly from the persistent expired sheet completes the original vote.
      score = 65;
      pollMode = "pending";
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      pollMode = "complete";
      await page.clock.fastForward(2000);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(votesGroup).toContainText("66");
    } else if (outcome === "opening-hangs") {
      await page.clock.fastForward(36_000);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toBeEnabled();
      await expect(votesGroup).toContainText("42");
      expect(steps.some(s => s.startsWith("vote:"))).toBe(false);
      hangOpen = false;
      score = 65;
      await up.click();
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      pollMode = "complete";
      await page.clock.fastForward(2000);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(votesGroup).toContainText("66");
    } else if (outcome === "failed-session-refresh") {
      // Fail the persisted pageshow refreshSession with 502 once; next poll recovers marker via recheck without reload.
      sessionFails = 2;
      await bounce();
      await expect(page.getByRole("dialog", { name: "Waiting for Very.org" })).toBeVisible();
      pollMode = "complete";
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(up).toHaveAttribute("aria-pressed", "true");
      await expect(votesGroup).toContainText("43");
      expect(steps).toContain("vote:" + authorId);
    } else if (outcome === "late-post-end-read") {
      await page.clock.fastForward(901_000);
      await expect.poll(() => getCount).toBe(2);
      await expect(page.getByRole("dialog", { name: "Scan timed out" })).toBeVisible();
      await page.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      releaseLateGet();
      await pause(150);
      await expect(page.getByRole("dialog", { name: "Scan your palm" })).toBeVisible();
      pollMode = "complete";
      await page.clock.fastForward(2000);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(votesGroup).toContainText("43");
    } else if (outcome === "song-left") {
      await page.evaluate(id => { location.hash = "song-" + id; }, secondPostId);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(steps.some(s => s.startsWith("vote:"))).toBe(false);
    } else {
      if (outcome === "blocked") blocked = true;
      await bounce(outcome === "signed-out" ? "clear" : outcome === "other-account" ? "other" : undefined);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(steps.some(s => s.startsWith("vote:"))).toBe(false);
    }
  });
}

test("packed named site serves Terms, Privacy, web manifest and home-screen icons directly", async ({ page }) => {
  const host = "https://community.eth.limo";
  await phone(page, host);
  await page.goto(host + "/");
  await expect(page).toHaveTitle(name);

  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/app/app.webmanifest");
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute("href", "/app/apple-touch-icon.png");
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute("href", "/app/icon-192.png");
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  expect(csp).toContain("manifest-src 'self'");

  const manifest = await page.evaluate(async () => {
    const response = await fetch("/app/app.webmanifest");
    return { status: response.status, body: await response.json() };
  });
  expect(manifest.status).toBe(200);
  expect(manifest.body).toMatchObject({
    id: "/",
    name: "community.hns1",
    short_name: "community.hns1",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0a0a0a",
    theme_color: "#0a0a0a",
  });
  expect(manifest.body.icons).toHaveLength(3);
  for (const iconPath of ["/app/icon-192.png", "/app/icon-512.png", "/app/icon-maskable-512.png", "/app/apple-touch-icon.png"]) {
    const png = await readFile(join(site, iconPath));
    expect(png.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")), iconPath).toBe(true);
  }

  for (const [path, heading, expected] of [
    ["/terms", "Terms", web2Terms],
    ["/privacy", "Privacy", web2Privacy],
  ] as const) {
    await page.goto(host + path);
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
    await expect(page.locator("article")).toHaveText(expected);
    const back = page.getByRole("link", { name: "Back", exact: true });
    await expect(back).toHaveAttribute("href", "/");
    await back.click();
    await expect(page).toHaveURL(host + "/");
    await expect(page).toHaveTitle(name);
  }
});
