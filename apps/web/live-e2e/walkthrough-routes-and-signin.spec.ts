import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { MEDIA_VERSION } from "../../../packages/community-media/contracts.ts";
import { songKeyOf } from "../../../packages/protocol/records.ts";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
);
const CLIP_PATH = resolve(
  fileURLToPath(
    new URL(
      "../node_modules/@pirate/web-solid-ui/src/patterns/engagement/vertical-feed/fixtures/clip-1.mp4",
      import.meta.url,
    ),
  ),
);
const PENPAL_PATH = resolve(
  fileURLToPath(
    new URL("../node_modules/penpal/dist/penpal.mjs", import.meta.url),
  ),
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".mp4": "video/mp4",
  ".json": "application/json",
};

const COMMUNITY_ID =
  "0xbe4bae0b4220e0b424686da9601d798a7e460b39555e22b3e1981323d485c481" as const;
const POSTS_CONTRACT =
  "0x45dba0800412fb78ea5cedf7147e924f14d3c890" as const;
const POST_ID =
  "0x99d539e1562f5911da2f4f7fe6a9366d4dd49263b58168c0a9b26a18c023b17d" as const;
const AUTHOR_ID = "0x" + "c".repeat(64);
const WALLET_ADDRESS = "0x" + "3".repeat(40);
const ACCOUNT_ID = "22222222-2222-4222-8222-222222222222";
const DERIVED_SONG_KEY = songKeyOf({
  chainId: 6343,
  posts: POSTS_CONTRACT,
  communityId: COMMUNITY_ID,
  postId: POST_ID,
});

function makeSilentWav(seconds = 4): Buffer {
  const sampleRate = 8000;
  const dataSize = sampleRate * seconds;
  const buf = Buffer.alloc(44 + dataSize, 128);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

interface FixtureOptions {
  signedIn?: boolean;
  rewards?: boolean;
  study?: boolean;
  membership?: boolean;
  publicVideo?: boolean;
  signIn?: boolean;
  balanceAtomic?: string | null;
  verifyFailsOnce?: boolean;
}

async function startWalkthroughServer(options: FixtureOptions = {}) {
  const clipBytes = await readFile(CLIP_PATH);
  const audioBytes = makeSilentWav(4);
  let origin = "";
  const state = {
    signedIn: options.signedIn ?? false,
    rewards: options.rewards ?? false,
    study: options.study ?? false,
    membership: options.membership ?? false,
    publicVideo: options.publicVideo ?? true,
    signIn: options.signIn ?? true,
    balanceAtomic: options.balanceAtomic ?? "0",
    verifyAttempts: 0,
    verifyFailsOnce: options.verifyFailsOnce ?? false,
    verifiedIds: [] as string[],
  };
  let challengeCount = 0;

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", origin || "http://127.0.0.1")
      .pathname;
    const method = (req.method ?? "GET").toUpperCase();

    if (pathname === "/.well-known/pirate-client.json") {
      return json(res, 200, {
        schema: "pirate.community-client-config/1",
        communityId: COMMUNITY_ID,
        canonicalOrigin: origin,
        apiBase: "/api",
        protocolVersions: [1],
        defaultLanguage: "en",
        supportedLanguages: ["en"],
        mirrors: [],
      });
    }
    if (pathname === "/.well-known/pirate-community.json") {
      return json(res, 200, {
        schema: "pirate.community-config/4",
        chainId: 6343,
        communityId: COMMUNITY_ID,
        postsContract: POSTS_CONTRACT,
      });
    }
    if (pathname === "/api/capabilities") {
      return json(res, 200, {
        schema: "pirate.community-capabilities/1",
        signIn: state.signIn,
        creatorConnection: false,
        upload: false,
        publication: false,
        membership: state.membership,
        study: state.study,
        rewards: state.rewards,
        publicVideo: state.publicVideo,
        policyVersion: "pirate.community/1",
      });
    }
    if (pathname === "/api/public/community") {
      return json(res, 200, {
        communityId: COMMUNITY_ID,
        name: "Harbor Collective",
        description: "Community songs and dance takes.",
        posts: [
          {
            manifest: {
              schema: "pirate.community-post/4",
              postId: POST_ID,
              authorId: AUTHOR_ID,
              title: "Harbor Signal - Acoustic Cover",
              language: "en",
              rating: "general",
            },
            audioUrl: `/api/public/posts/${POST_ID}/audio`,
            postUrl: `/#song-${POST_ID}`,
            transactionHash: "0x" + "1".repeat(64),
          },
        ],
      });
    }
    if (pathname === "/api/public/authors") {
      return json(res, 200, {
        schema: "pirate.community-profile-list/1",
        communityId: COMMUNITY_ID,
        profiles: [
          {
            schema: "pirate.community-profile/1",
            communityId: COMMUNITY_ID,
            authorId: AUTHOR_ID,
            revision: 0,
            displayName: null,
            bio: null,
            avatarRef: null,
            coverRef: null,
          },
        ],
      });
    }
    if (pathname === "/api/session") {
      if (!state.signedIn) return json(res, 401, { error: "not_authenticated" });
      return json(res, 200, {
        authenticated: true,
        authorId: AUTHOR_ID,
        mossAddress: WALLET_ADDRESS,
        csrf: "fixture-csrf",
        creator: null,
        pendingConnection: null,
        publicResults: "on",
        publisher: false,
      });
    }
    if (pathname === "/api/auth/challenge" && method === "POST") {
      await readBody(req);
      challengeCount++;
      return json(res, 200, {
        id: `challenge-${challengeCount}`,
        message: `Sign in to Harbor Collective (#${challengeCount})`,
      });
    }
    if (pathname === "/api/auth/verify" && method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}") as { id?: string };
      state.verifyAttempts++;
      if (state.verifyFailsOnce && state.verifyAttempts === 1) {
        return json(res, 401, { error: "invalid_login_signature" });
      }
      state.verifiedIds.push(body.id ?? "unknown");
      state.signedIn = true;
      return json(res, 200, { authenticated: true });
    }
    if (pathname === "/api/profile/owner") {
      if (!state.signedIn) return json(res, 401, { error: "not_authenticated" });
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: ACCOUNT_ID,
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: "harbor.member",
          bio: "Member bio",
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, publicMedia: false, handles: false },
      });
    }
    if (pathname === "/api/rewards/wallet") {
      if (!state.signedIn) return json(res, 401, { error: "not_authenticated" });
      return json(res, 200, {
        schema: "pirate.learner-wallet/1",
        accountId: ACCOUNT_ID,
        address: WALLET_ADDRESS,
        chainId: 6343,
        token: "0x0000000000000000000000000000000000000001",
        decimals: 6,
        balanceAtomic: state.balanceAtomic,
        operator: false,
        practiceOnly: true,
        drawings: [],
      });
    }
    if (pathname === "/api/rewards/credits") {
      if (!state.signedIn) return json(res, 401, { error: "not_authenticated" });
      return json(res, 200, {
        object: "reward_credit_list",
        accountId: ACCOUNT_ID,
        items: [],
        next_cursor: null,
      });
    }
    if (pathname === "/api/media/feed") {
      return json(res, 200, {
        version: MEDIA_VERSION,
        items: [1, 2, 3].map((n) => ({
          id: `00000000-0000-4000-8000-00000000050${n}`,
          songKey: DERIVED_SONG_KEY,
          songRevision: 1,
          title: `Harbor Signal · Clip ${n}`,
          readyAt: 1796582400000 - n * 1000,
          playbackUrl: `/api/media/00000000-0000-4000-8000-00000000050${n}/playback`,
          durationMs: 4000,
        })),
        cursor: null,
      });
    }
    if (pathname === `/api/public/posts/${POST_ID}/audio`) {
      res.writeHead(200, {
        "content-type": "audio/wav",
        "accept-ranges": "bytes",
        "cache-control": "no-store",
        "content-length": String(audioBytes.length),
      });
      res.end(audioBytes);
      return;
    }
    if (/^\/api\/media\/[a-f0-9-]{36}\/playback$/.test(pathname)) {
      res.writeHead(200, {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "content-length": String(clipBytes.length),
      });
      res.end(clipBytes);
      return;
    }

    const rel =
      pathname === "/" || pathname === "/wallet"
        ? "index.html"
        : pathname.replace(/^\/+/, "");
    try {
      const bytes = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
      });
      res.end(bytes);
    } catch {
      const html = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    }
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("listen failed");
  origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    state,
    close: () =>
      new Promise<void>((res) => {
        server.closeAllConnections?.();
        server.close(() => res());
      }),
  };
}

function walletIframeHtml(behaviors: readonly ("approve" | "cancel" | "blocked")[]) {
  return `<!doctype html><script type="module">
    import { WindowMessenger, connect } from "/penpal.mjs";
    const queue = ${JSON.stringify(behaviors)};
    let idx = 0;
    const report = (phase, attempt, outcome) =>
      fetch("/__test/provider-event?phase=" + encodeURIComponent(phase) + "&attempt=" + attempt + "&outcome=" + encodeURIComponent(outcome));
    const messenger = new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: ["*"] });
    const conn = connect({
      messenger,
      methods: {
        status: async () => ({ status: "disconnected" }),
        connect: async () => {
          const attempt = ++idx;
          const next = queue[Math.min(attempt - 1, queue.length - 1)] || "approve";
          await report("start", attempt, next);
          if (next === "cancel") {
            await report("done", attempt, "cancelled");
            return { status: "cancelled" };
          }
          if (next === "blocked") {
            await report("done", attempt, "blocked");
            throw new Error("Popup blocked by browser");
          }
          await report("done", attempt, "connected");
          return { status: "connected", address: ${JSON.stringify(WALLET_ADDRESS)}, network: "testnet" };
        },
        signMessage: async () => ({ status: "success", signature: "0x" + "aa".repeat(65) }),
      },
    });
    const remote = await conn.promise;
    await remote.ready();
  </script>`;
}

test.describe("4178 owner walkthrough route & sign-in corrections", () => {
  test("default Home paints Paper vertical-feed skeleton immediately across 3.5s delayed capabilities with zero spinner, zero Your songs text, and zero song-list interstitial", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const server = await startWalkthroughServer({ publicVideo: true });
    const capsGate = deferred();
    try {
      await page.route("**/api/capabilities", async (route) => {
        await capsGate.promise;
        await route.continue();
      });

      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();
      await expect(page.locator("[role=progressbar], svg.animate-spin")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText("Your songs");
      await expect(page.locator("[data-community-post]")).toHaveCount(0);

      // Hold past the old 2s threshold to verify zero song-list interstitial flash.
      await page.waitForTimeout(2600);
      await expect(page.locator("[data-home-feed-skeleton]")).toBeVisible();
      await expect(page.locator("[data-community-post]")).toHaveCount(0);
      await expect(page.locator("main")).not.toContainText("Your songs");

      // Release capabilities -> transitions directly to confirmed 3 clips.
      capsGate.resolve();
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3, {
        timeout: 8000,
      });
      await expect(page.locator("[data-home-feed-skeleton]")).toHaveCount(0);
    } finally {
      capsGate.resolve();
      await server.close();
    }
  });

  test("Wallet keeps full page anatomy across loading, signed-out, rewards-off, and measured zero states without conflating unknown with $0.00", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const server = await startWalkthroughServer({
      rewards: false,
      signedIn: false,
      signIn: true,
    });
    const capsGate = deferred();
    try {
      await page.route("**/api/capabilities", async (route) => {
        await capsGate.promise;
        await route.continue();
      });

      // 1. Loading state: full anatomy, skeleton balance/rewards (never $0.00), gated actions.
      await page.goto(`${server.origin}/wallet`, { waitUntil: "domcontentloaded" });
      await expect(page.locator('[data-wallet-portfolio-state="loading"]')).toBeVisible();
      await expect(page.getByRole("heading", { name: "Wallet", level: 1 })).toBeVisible();
      await expect(page.locator('[data-wallet-balance="loading"]')).toBeVisible();
      await expect(page.locator("main")).not.toContainText("$0.00");
      await expect(page.getByRole("button", { name: "Receive" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Claim" })).toBeDisabled();
      await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();

      // 2. Rewards-off state: full anatomy, em-dash unknown (never $0.00), gated actions.
      capsGate.resolve();
      await expect(page.locator('[data-wallet-portfolio-state="rewards-off"]')).toBeVisible();
      await expect(page.locator('[data-wallet-balance="unknown"]')).toHaveText("—");
      await expect(page.locator('[data-wallet-rewards="unknown"]')).toHaveText("—");
      await expect(page.locator("main")).not.toContainText("$0.00");
      await expect(page.getByRole("button", { name: "Receive" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Claim" })).toBeDisabled();

      // 3. Signed-out + rewards-on: full anatomy, em-dash unknown, Sign in CTA present, actions gated.
      server.state.rewards = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator('[data-wallet-portfolio-state="signed-out"]')).toBeVisible();
      await expect(page.locator('[data-wallet-balance="unknown"]')).toHaveText("—");
      await expect(page.locator("main")).not.toContainText("$0.00");
      await expect(page.getByRole("button", { name: "Receive" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Claim" })).toBeDisabled();
      await expect(page.locator("main").getByRole("button", { name: "Sign in" })).toBeEnabled();

      // 4. Signed-in with measured zero balance: renders real $0.00, Receive enabled, Send disabled, Assets & Activity present.
      server.state.signedIn = true;
      server.state.balanceAtomic = "0";
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-wallet-hub]")).toBeVisible();
      await expect(page.locator("[data-wallet-hub]")).toContainText("$0.00");
      await expect(page.getByRole("button", { name: "Receive" })).toBeEnabled();
      await expect(page.getByRole("heading", { name: "Activity" })).toBeVisible();
    } finally {
      capsGate.resolve();
      await server.close();
    }
  });

  test("desktop sidebar community link navigates to /#/community separately from For You and Profile, Home right rail is not a lone song icon, Profile omits Terms/Privacy while Settings retains them, and Song page renders full post anatomy on phone and desktop", async ({
    page,
  }) => {
    const server = await startWalkthroughServer({
      publicVideo: true,
      study: true,
      membership: true,
      signIn: true,
    });
    try {
      // Desktop 1280x900 checks
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);

      // Home right rail includes Share + enabled activities + Open song (never lone song icon).
      const firstRail = page.locator("[data-media-action-rail]").first();
      await expect(firstRail.getByRole("button", { name: "Share video" })).toBeVisible();
      await expect(firstRail.getByRole("button", { name: "Study" })).toBeVisible();
      await expect(firstRail.getByRole("button", { name: "Karaoke" })).toBeVisible();
      await expect(firstRail.locator("[data-media-rail-song]")).toBeVisible();

      // Sidebar destinations: 5 primary + COMMUNITIES -> Harbor Collective (/ #/community) + Sign in.
      const sidebar = page.locator("aside");
      for (const label of ["For You", "Your Songs", "Wallet", "Notifications", "Profile"]) {
        await expect(sidebar.getByRole("link", { name: label, exact: true })).toBeVisible();
      }
      const communityLink = sidebar.getByRole("link", { name: "Harbor Collective", exact: true });
      await expect(communityLink).toHaveAttribute("href", "/#/community");
      await communityLink.click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/community");
      await expect(page.getByRole("heading", { name: "Harbor Collective", level: 1 })).toBeVisible();
      await expect(page.locator("[data-community-post]")).toHaveCount(1);
      await expect(sidebar.getByRole("link", { name: "For You", exact: true })).not.toHaveAttribute("aria-current", "page");
      await expect(sidebar.getByRole("link", { name: "Profile", exact: true })).not.toHaveAttribute("aria-current", "page");
      await expect(communityLink).toHaveAttribute("aria-current", "page");

      // Profile omits Terms/Privacy; Settings retains them.
      await sidebar.getByRole("link", { name: "Profile", exact: true }).click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/account");
      await expect(page.locator("main").getByRole("link", { name: "Terms" })).toHaveCount(0);
      await expect(page.locator("main").getByRole("link", { name: "Privacy" })).toHaveCount(0);

      await page.goto(`${server.origin}/#/settings`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("main").getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
      await expect(page.locator("main").getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "/privacy");

      // Direct Song post permalink (#song-...) on desktop and phone: honest backed anatomy only (no invented disabled pills or empty comments copy).
      for (const vp of [
        { width: 1280, height: 900 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(vp);
        await page.goto(`${server.origin}/#song-${POST_ID}`, {
          waitUntil: "domcontentloaded",
        });
        await expect(
          page.getByRole("heading", { name: "Harbor Signal - Acoustic Cover", level: 1 }),
        ).toBeVisible();
        await expect(page.getByRole("button", { name: "Share song" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Study", exact: true })).toBeVisible();
        await expect(page.getByRole("link", { name: "Karaoke", exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Likes unavailable" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Comments unavailable" })).toHaveCount(0);
        await expect(page.locator("main")).not.toContainText("Comments aren’t enabled");
      }

      // Source click checks: feed song title AND right-rail blue music-note icon both open #song-... and Back returns to Home.
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);
      await page.locator("[data-media-song-link]").first().click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#song-${POST_ID}`);
      await page.goBack();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/");

      await page.locator("[data-media-rail-song]").first().click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#song-${POST_ID}`);

      // Song detail header omits community name and uses Back chevron; sidebar community link opens /#/community and Back returns to #song-...
      await expect(page.locator("[data-post-page-header]")).not.toContainText("Harbor Collective");
      await expect(page.locator("[data-post-page-header]").getByRole("button", { name: "Back" })).toBeVisible();
      await sidebar.getByRole("link", { name: "Harbor Collective", exact: true }).click();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/community");
      await page.goBack();
      await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#song-${POST_ID}`);

      // Your Songs card opens responsive Song sheet (bottom sheet on phone, dialog on desktop) when activities are enabled.
      for (const vp of [
        { width: 390, height: 844 },
        { width: 1280, height: 900 },
      ]) {
        await page.setViewportSize(vp);
        await page.goto(`${server.origin}/#/songs`, { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: /Harbor Signal - Acoustic Cover/i }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("Harbor Signal - Acoustic Cover");
        await expect(dialog.getByRole("button", { name: "Study" })).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Karaoke" })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }

      // Song-only host (no study/karaoke activities): Your Songs card STILL opens the responsive Song sheet (phone) / dialog (desktop)
      // with known song details, click-to-load playback, and "Open song post" preserving the direct #song-... permalink.
      server.state.study = false;
      server.state.membership = false;
      for (const vp of [
        { width: 390, height: 844 },
        { width: 1280, height: 900 },
      ]) {
        await page.setViewportSize(vp);
        await page.goto(`${server.origin}/#/songs`, { waitUntil: "domcontentloaded" });
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: /Harbor Signal - Acoustic Cover/i }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("Harbor Signal - Acoustic Cover");
        await expect(dialog).toContainText("Harbor Collective");
        await expect(dialog.getByRole("button", { name: "Study" })).toHaveCount(0);
        await expect(dialog.getByRole("button", { name: "Karaoke" })).toHaveCount(0);
        await expect(dialog).not.toContainText("Song streak");
        await expect(dialog.getByRole("button", { name: /Play/i })).toBeVisible();
        await dialog.getByRole("button", { name: /Play/i }).click();
        await expect(dialog.locator("[data-song-time]")).toBeVisible({ timeout: 5000 });
        await dialog.getByRole("button", { name: "Open song post", exact: true }).click();
        await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#song-${POST_ID}`);
      }
    } finally {
      await server.close();
    }
  });

  test("Direct Sign in exercises in-flight button readiness, provider cancel, blocked popup recovery (with Terms/Privacy), verification failure recovery, and successful return", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const server = await startWalkthroughServer({
      publicVideo: true,
      signIn: true,
      verifyFailsOnce: true,
    });
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    const providerEvents: string[] = [];
    const attempt1CancelGate = deferred();

    await page.route("https://account.megaeth.com/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      if (url.pathname === "/__test/provider-event") {
        const phase = url.searchParams.get("phase") ?? "";
        const attempt = url.searchParams.get("attempt") ?? "";
        const outcome = url.searchParams.get("outcome") ?? "";
        if (phase === "done" && attempt === "1") {
          await attempt1CancelGate.promise;
        }
        providerEvents.push(`${phase}:${attempt}:${outcome}`);
        return route.fulfill({ status: 204, body: "" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: walletIframeHtml(["cancel", "blocked", "approve", "approve"]),
      });
    });

    try {
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);

      // 1. Attempt 1: clicking Sign in triggers MOSS directly (zero intermediate sheet), disables Sign in while in flight,
      // and returns cleanly once the provider cancel settles.
      const signInBtn = page.locator("aside").getByRole("button", { name: "Sign in", exact: true });
      await signInBtn.click();
      await expect.poll(() => providerEvents).toContain("start:1:cancel");
      await expect(signInBtn).toBeDisabled();
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

      attempt1CancelGate.resolve();
      await expect.poll(() => providerEvents).toContain("done:1:cancelled");
      await expect(signInBtn).toBeEnabled({ timeout: 5000 });
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(page.locator('[role="alert"]')).toHaveCount(0);

      // 2. Attempt 2: immediate retry once ready hits blocked popup -> transitions to "failed" with blocked-popup guidance and Terms/Privacy links.
      await signInBtn.click();
      await expect.poll(() => providerEvents).toContain("done:2:blocked");
      const failedSheet = page.locator('[data-sign-in-state="failed"]');
      await expect(failedSheet).toBeVisible({ timeout: 5000 });
      await expect(failedSheet).toContainText(/blocked|pop-up/i);
      await expect(failedSheet.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
      await expect(failedSheet.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/privacy");

      // 3. Attempt 3: server verify returns 401 once -> transitions to "failed" with retryable error.
      await failedSheet.getByRole("button", { name: "Continue", exact: true }).click();
      await expect.poll(() => providerEvents).toContain("done:3:connected");
      await expect(page.locator('[data-sign-in-state="failed"]')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('[data-sign-in-state="failed"]')).toContainText("Couldn’t sign in. Try again.");

      // 4. Attempt 4: succeeds cleanly and returns signed-in on the same route (/#/).
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect.poll(() => providerEvents).toContain("done:4:connected");
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0, { timeout: 8000 });
      await expect(page.locator('[data-shell-auth="authenticated"]')).toBeVisible();
      expect(await page.evaluate(() => location.hash)).toBe("#/");
      expect(server.state.verifiedIds).toEqual(["challenge-2"]);
    } finally {
      attempt1CancelGate.resolve();
      await server.close();
    }
  });

  test("Direct Sign in opens the MOSS provider iframe without an intermediate modal and keeps interactive buttons inside the provider iframe clickable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const server = await startWalkthroughServer({
      publicVideo: true,
      signIn: true,
    });
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    const interactiveIframeHtml = `<!doctype html>
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#fff;">
        <button id="approve-btn" type="button" style="padding:16px 24px;font-size:16px;">Approve passkey</button>
        <script type="module">
          import { WindowMessenger, connect } from "/penpal.mjs";
          let pendingResolve = null;
          let hostRemote = null;
          document.getElementById("approve-btn").addEventListener("click", async () => {
            if (pendingResolve) {
              const res = pendingResolve;
              pendingResolve = null;
              await hostRemote?.hide?.();
              res({ status: "connected", address: ${JSON.stringify(WALLET_ADDRESS)}, network: "testnet" });
            }
          });
          const messenger = new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: ["*"] });
          const conn = connect({
            messenger,
            methods: {
              status: async () => ({ status: "disconnected" }),
              connect: async () => {
                await hostRemote?.show?.();
                return new Promise((resolve) => { pendingResolve = resolve; });
              },
              signMessage: async () => ({ status: "success", signature: "0x" + "aa".repeat(65) }),
            },
          });
          hostRemote = await conn.promise;
          await hostRemote.ready();
        </script>
      </body>`;

    await page.route("https://account.megaeth.com/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      return route.fulfill({
        contentType: "text/html",
        body: interactiveIframeHtml,
      });
    });

    try {
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);
      await page.locator("aside").getByRole("button", { name: "Sign in", exact: true }).click();
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

      // Real pointer click inside the visible provider iframe completes sign-in directly with zero extra modal.
      const providerFrame = page.frameLocator('iframe[src^="https://account.megaeth.com"]');
      await providerFrame.getByRole("button", { name: "Approve passkey" }).click();

      await expect(page.locator('[data-shell-auth="authenticated"]')).toBeVisible({ timeout: 8000 });
      expect(server.state.verifiedIds).toEqual(["challenge-1"]);
    } finally {
      await server.close();
    }
  });

  test("MOSS iframe handling stays bound to the exact SDK-owned provider frame, leaves unrelated high-z-index or substring-matching frames untouched across provider Cancel/Escape/retry, and never swallows immediate post-dismissal clicks", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const server = await startWalkthroughServer({
      publicVideo: true,
      signIn: true,
    });
    const penpalSrc = await readFile(PENPAL_PATH, "utf8");
    const providerConnects: number[] = [];
    const interactiveIframeHtml = `<!doctype html>
      <body style="margin:0;display:grid;place-items:center;height:100vh;background:#111;color:#fff;gap:12px;">
        <button id="cancel-btn" type="button" style="padding:12px 20px;">Cancel passkey</button>
        <button id="approve-btn" type="button" style="padding:12px 20px;">Approve passkey</button>
        <script type="module">
          import { WindowMessenger, connect } from "/penpal.mjs";
          let pendingResolve = null;
          let hostRemote = null;
          let connectCount = 0;
          document.getElementById("cancel-btn").addEventListener("click", async () => {
            if (pendingResolve) {
              const res = pendingResolve;
              pendingResolve = null;
              await hostRemote?.hide?.();
              res({ status: "cancelled" });
            }
          });
          document.getElementById("approve-btn").addEventListener("click", async () => {
            if (pendingResolve) {
              const res = pendingResolve;
              pendingResolve = null;
              await hostRemote?.hide?.();
              res({ status: "connected", address: ${JSON.stringify(WALLET_ADDRESS)}, network: "testnet" });
            }
          });
          const messenger = new WindowMessenger({ remoteWindow: window.parent, allowedOrigins: ["*"] });
          const conn = connect({
            messenger,
            methods: {
              status: async () => ({ status: "disconnected" }),
              connect: async () => {
                const attempt = ++connectCount;
                await fetch("/__test/connect?attempt=" + attempt);
                await hostRemote?.show?.();
                return new Promise((resolve) => { pendingResolve = resolve; });
              },
              signMessage: async () => ({ status: "success", signature: "0x" + "aa".repeat(65) }),
            },
          });
          hostRemote = await conn.promise;
          await hostRemote.ready();
        </script>
      </body>`;

    await page.route("https://account.megaeth.com/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/penpal.mjs") {
        return route.fulfill({
          contentType: "application/javascript",
          body: penpalSrc,
        });
      }
      if (url.pathname === "/__test/connect") {
        providerConnects.push(Number(url.searchParams.get("attempt")));
        return route.fulfill({ status: 204, body: "" });
      }
      return route.fulfill({
        contentType: "text/html",
        body: interactiveIframeHtml,
      });
    });
    await page.route("https://spoof.example/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><p>Unrelated spoof frame</p>",
      }),
    );

    try {
      await page.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-media-song-link]")).toHaveCount(3);

      // Inject 3 unrelated iframes into document.body:
      // 1) High z-index decorative frame with explicit inert + aria-hidden
      // 2) Substring-spoofed URL containing "account.megaeth.com" in query string
      // 3) Normal visible focusable unrelated iframe
      await page.evaluate(() => {
        const highZ = document.createElement("iframe");
        highZ.id = "unrelated-high-z";
        highZ.src = "about:blank";
        highZ.style.cssText = "position:fixed;top:4px;right:4px;width:40px;height:40px;z-index:2147483647;display:block;";
        highZ.setAttribute("aria-hidden", "true");
        highZ.setAttribute("inert", "");
        document.body.appendChild(highZ);

        const spoof = document.createElement("iframe");
        spoof.id = "unrelated-spoof";
        spoof.src = "https://spoof.example/?next=https://account.megaeth.com/&network=testnet";
        spoof.style.cssText = "position:fixed;top:4px;right:52px;width:40px;height:40px;display:block;";
        spoof.setAttribute("allow", "publickey-credentials-get *");
        spoof.setAttribute("aria-hidden", "true");
        spoof.setAttribute("inert", "");
        document.body.appendChild(spoof);

        const normal = document.createElement("iframe");
        normal.id = "unrelated-normal";
        normal.srcdoc = '<!doctype html><button id="inner-btn">Unrelated</button>';
        normal.style.cssText = "position:fixed;top:4px;right:100px;width:60px;height:40px;display:block;";
        document.body.appendChild(normal);
      });

      const snapshotUnrelated = () =>
        page.evaluate(() =>
          ["unrelated-high-z", "unrelated-spoof", "unrelated-normal"].map((id) => {
            const el = document.getElementById(id) as HTMLIFrameElement;
            return {
              id,
              display: el.style.display,
              topLayer: el.hasAttribute("data-kb-top-layer"),
              ariaHidden: el.getAttribute("aria-hidden"),
              inert: el.hasAttribute("inert"),
              pointerEvents: el.style.pointerEvents,
            };
          }),
        );

      const before = await snapshotUnrelated();

      // Click Sign in directly -> provider iframe opens with zero extra modal and Sign in is disabled while in flight -> Cancel inside provider iframe.
      const signInBtn = page.locator("aside").getByRole("button", { name: "Sign in", exact: true });
      await signInBtn.click();
      await expect.poll(() => providerConnects).toEqual([1]);
      await expect(signInBtn).toBeDisabled();
      const providerFrame = page.frameLocator('iframe[src^="https://account.megaeth.com"]');
      await expect(providerFrame.getByRole("button", { name: "Cancel passkey" })).toBeVisible({ timeout: 5000 });
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

      // While provider is open, unrelated frames must NEVER get data-kb-top-layer or pointer-events: auto.
      const duringProvider = await snapshotUnrelated();
      for (const frame of duringProvider) {
        expect(frame.topLayer).toBe(false);
        expect(frame.pointerEvents).toBe("");
        expect(frame.display).toBe("block");
      }

      await providerFrame.getByRole("button", { name: "Cancel passkey" }).click();
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(signInBtn).toBeEnabled({ timeout: 5000 });

      // Immediate retry right after provider Cancel is never swallowed -> starts connect #2 cleanly; then test Escape cancel (exercises hideMossFrame(true)).
      await signInBtn.click();
      await expect.poll(() => providerConnects).toEqual([1, 2]);
      await expect(signInBtn).toBeDisabled();
      await expect(providerFrame.getByRole("button", { name: "Cancel passkey" })).toBeVisible({ timeout: 5000 });
      await page.keyboard.press("Escape");
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(signInBtn).toBeEnabled({ timeout: 5000 });

      // After Cancel/Escape, ALL 3 unrelated frames must have their exact original visibility and a11y attributes intact.
      const afterCancel = await snapshotUnrelated();
      expect(afterCancel).toEqual(before);

      // Unrelated normal iframe remains focusable after Cancel.
      const normalFocused = await page.evaluate(() => {
        const el = document.getElementById("unrelated-normal") as HTMLIFrameElement;
        const btn = el.contentDocument?.getElementById("inner-btn") as HTMLButtonElement | null;
        btn?.focus();
        return document.activeElement === el && el.contentDocument?.activeElement === btn;
      });
      expect(normalFocused).toBe(true);

      // Immediate retry after Escape is never swallowed -> starts connect #3 and approves cleanly.
      await signInBtn.click();
      await expect.poll(() => providerConnects).toEqual([1, 2, 3]);
      await providerFrame.getByRole("button", { name: "Approve passkey" }).click();
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0, { timeout: 8000 });
      await expect(page.locator('[data-shell-auth="authenticated"]')).toBeVisible({ timeout: 8000 });
      await expect.poll(snapshotUnrelated).toEqual(before);
    } finally {
      await server.close();
    }
  });
});
