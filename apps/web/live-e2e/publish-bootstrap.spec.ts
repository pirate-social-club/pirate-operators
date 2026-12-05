import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "1".repeat(64);
const AUTHOR_ID = "0x" + "2".repeat(64);
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const MOSS_ADDRESS = "0x" + "3".repeat(40);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function startFixture(state: {
  failFeed: boolean;
  failProfile: boolean;
  delayProfileMs: number;
}) {
  let origin = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/.well-known/pirate-client.json") {
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        name: "Harbor Lights",
        canonicalOrigin: origin,
        defaultLanguage: "en",
        postsContract: "0x" + "9".repeat(40),
        chainId: 6343,
      });
    }
    if (p === "/api/public/community") return json(res, 200, { name: "Harbor Lights" });
    if (p === "/api/session") {
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: MOSS_ADDRESS,
        csrf: "fixture-csrf",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: "off",
      });
    }
    if (p === "/api/capabilities") {
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        signIn: true,
        creatorConnection: false,
        upload: true,
        publication: true,
        membership: false,
        study: false,
        rewards: false,
        policyVersion: "pirate-owner-catalog/2026-11-13/1",
      });
    }
    if (p === "/api/feed") {
      if (state.failFeed) return json(res, 503, { error: "feed_unavailable" });
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: [],
      });
    }
    if (p === "/api/profile/owner") {
      if (state.delayProfileMs > 0) {
        await new Promise((r) => setTimeout(r, state.delayProfileMs));
      }
      if (state.failProfile) return json(res, 503, { error: "profile_unavailable" });
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: ACCOUNT_ID,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: "Harbor Artist",
          bio: null,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, publicMedia: false, handles: false },
      });
    }
    if (p === "/api/public/authors") {
      return json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [],
      });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });
    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream" });
      res.end(buf);
    } catch {
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(idx);
    }
  });
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });
  return { origin, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("publish route surfaces single actionable retry on failed first load, succeeds on retry with delayed profile, and keeps authority loss distinct", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const state = { failFeed: true, failProfile: false, delayProfileMs: 0 };
  const srv = await startFixture(state);
  try {
    // 1. Failed first load (GET /api/feed -> 503) with valid publisher session
    await page.goto(`${srv.origin}/#/publish`, { waitUntil: "domcontentloaded" });
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible({ timeout: 5000 });
    await expect(page.getByRole("alert")).toHaveCount(1);
    await expect(page.getByRole("alert")).toContainText("temporarily unavailable");
    await expect(page.locator(".live-status")).toHaveCount(0);
    await expect(page.getByText("Loading composer")).toHaveCount(0);
    await expect(
      page.getByText("Reconnect your private community profile"),
    ).toHaveCount(0);

    // 2. Retry succeeds with delayed owner profile -> shows Loading composer… then composer
    state.failFeed = false;
    state.delayProfileMs = 600;
    await retry.click();
    await expect(page.getByText("Loading composer")).toBeVisible({ timeout: 3000 });
    await expect(
      page.getByText("Reconnect your private community profile"),
    ).toHaveCount(0);
    await expect(
      page.locator('input[type="file"][aria-label="Upload audio"]'),
    ).toBeAttached({ timeout: 5000 });
    await expect(page.getByText("Loading composer")).toHaveCount(0);

    // 3. Distinct authority/profile loss when bootstrap succeeds but /api/profile/owner fails
    state.delayProfileMs = 0;
    state.failProfile = true;
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("alert")).toContainText(
      "Reconnect your private community profile before opening the composer.",
      { timeout: 5000 },
    );
    await expect(page.getByText("Loading composer")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toHaveCount(0);
  } finally {
    await srv.close();
  }
});
