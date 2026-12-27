import http from "node:http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { ordinarySignInMessage } from "../../../packages/community/ordinary-sign-in.ts";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect, type Page } from "@playwright/test";

const DIST_LIVE = resolve(
  fileURLToPath(new URL("../dist/live", import.meta.url)),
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
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".json": "application/json",
};

const COMMUNITY_ID = "0x" + "1".repeat(64);
const AUTHOR_ID = "0x" + "2".repeat(64);
const WALLET_ADDRESS = "0x" + "3".repeat(40);
const PAYOUT_ADDRESS = "0x" + "4".repeat(40);

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

interface FixtureState {
  signedIn: boolean;
  publicResults?: "on" | "off" | "unavailable";
  sessionCommunityId?: string;
  omitSessionCommunityId?: boolean;
  sessionReturns401EvenWhenSignedIn?: boolean;
  capabilitiesGate?: Promise<void> | null;
  sessionGate?: Promise<void> | null;
  challengeIds: string[];
  challengeAddresses?: string[];
  verifiedChallengeIds: string[];
  publicResultsOnCalls: number;
  requestedPaths?: string[];
  /** How often a sign-in is refused because the chain has not confirmed. */
  waits?: number;
}

async function startLiveFixture(state: FixtureState) {
  let origin = "";
  let challengeCounter = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const m = req.method ?? "GET";
    state.requestedPaths?.push(p);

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
    if (p === "/api/public/community") {
      return json(res, 200, {
        communityId: COMMUNITY_ID,
        name: "Harbor Lights",
        description: "Late-night recordings from the harbor.",
      });
    }
    if (p === "/api/feed") {
      return json(res, 200, {
        schema: "pirate.community-feed/1",
        communityId: COMMUNITY_ID,
        posts: [],
        livePosts: [],
      });
    }
    if (p === "/api/capabilities") {
      if (state.capabilitiesGate) await state.capabilitiesGate;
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
    if (p === "/api/session") {
      if (state.sessionGate) await state.sessionGate;
      if (!state.signedIn || state.sessionReturns401EvenWhenSignedIn)
        return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        authenticated: true,
        ...(state.omitSessionCommunityId
          ? {}
          : { communityId: state.sessionCommunityId ?? COMMUNITY_ID }),
        authorId: AUTHOR_ID,
        mossAddress: WALLET_ADDRESS,
        csrf: "fixture-csrf",
        publisher: true,
        creator: null,
        pendingConnection: null,
        publicResults: state.publicResults ?? "unavailable",
      });
    }
    if (p === "/api/auth/challenge" && m === "POST" && state.waits) {
      state.waits--;
      await readBody(req);
      return json(res, 503, { error: "community_authority_unavailable" });
    }
    if (p === "/api/auth/challenge" && m === "POST") {
      const { address } = JSON.parse((await readBody(req)).toString("utf8")) as { address: string };
      state.challengeAddresses?.push(address);
      challengeCounter++;
      const id = `challenge-${challengeCounter}`;
      state.challengeIds.push(id);
      return json(res, 200, {
        id,
        message: `Sign in to Harbor Lights (#${challengeCounter})`,
      });
    }
    if (p === "/api/auth/verify" && m === "POST") {
      const body = JSON.parse((await readBody(req)).toString("utf8")) as {
        id?: string;
      };
      state.verifiedChallengeIds.push(body.id ?? "unknown");
      state.signedIn = true;
      return json(res, 200, { authenticated: true, csrf: "fixture-csrf" });
    }
    if (p === "/api/learning/public-results/on" && m === "POST") {
      await readBody(req);
      state.publicResultsOnCalls++;
      state.publicResults = "on";
      return json(res, 200, { ok: true });
    }
    if (p === "/api/profile/owner") {
      if (!state.signedIn || state.sessionReturns401EvenWhenSignedIn)
        return json(res, 401, { error: "session_required" });
      return json(res, 200, {
        schema: "pirate.community-profile-owner/1",
        communityId: COMMUNITY_ID,
        accountId: "fixture-account",
        profile: {
          schema: "pirate.community-profile/1",
          communityId: COMMUNITY_ID,
          authorId: AUTHOR_ID,
          revision: 1,
          displayName: null,
          bio: null,
          avatarRef: null,
          coverRef: null,
        },
        capabilities: { metadata: true, handles: false, publicMedia: false },
      });
    }
    if (p.startsWith("/api/profile/")) {
      return json(res, 401, { error: "session_required" });
    }
    if (p.startsWith("/api/")) return json(res, 404, { error: "not_found" });

    const rel = p === "/" ? "/index.html" : p;
    try {
      const buf = await readFile(join(DIST_LIVE, rel));
      res.writeHead(200, {
        "content-type": MIME[extname(rel)] ?? "application/octet-stream",
        "referrer-policy": "strict-origin",
      });
      res.end(buf);
    } catch {
      const idx = await readFile(join(DIST_LIVE, "index.html"));
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "strict-origin",
      });
      res.end(idx);
    }
  });

  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object")
        origin = `http://127.0.0.1:${addr.port}`;
      resolvePromise();
    });
  });

  return {
    origin,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

/**
 * `remembered` is the account this site used before. As in the real wallet,
 * connect returns it unasked, and only disconnect or another address asks.
 */
function interactiveMossIframeHtml(remembered?: string) {
  return `<!doctype html>
<html>
  <body style="margin:0;height:100vh;display:flex;align-items:flex-end;justify-content:center;padding-bottom:140px;box-sizing:border-box;background:#111;color:#fff;font-family:sans-serif">
    <div id="prompt" style="display:flex;flex-direction:column;gap:12px;align-items:center">
      <div id="stage">idle</div>
      <button id="moss-connect" type="button" style="display:none;padding:16px 32px;font-size:18px">Connect MOSS</button>
      <button id="moss-disconnect" type="button" style="display:none;padding:16px 32px;font-size:18px">Disconnect MOSS</button>
      <button id="moss-sign" type="button" style="display:none;padding:16px 32px;font-size:18px">Sign with MOSS</button>
      <button id="moss-cancel" type="button" style="display:none;padding:12px 24px;font-size:16px">Cancel MOSS</button>
    </div>
    <script type="module">
      import { connect, WindowMessenger } from '/penpal.mjs';
      const origin = document.referrer ? new URL(document.referrer).origin : '*';
      const stageEl = document.getElementById('stage');
      const connectBtn = document.getElementById('moss-connect');
      const signBtn = document.getElementById('moss-sign');
      const disconnectBtn = document.getElementById('moss-disconnect');
      let remembered = ${JSON.stringify(remembered ?? null)};
      const current = () => remembered
        ? { status: 'connected', address: remembered, network: 'testnet' }
        : { status: 'disconnected', network: 'testnet' };
      const cancelBtn = document.getElementById('moss-cancel');
      let app = null;

      function hideButtons() {
        connectBtn.style.display = 'none';
        signBtn.style.display = 'none';
        disconnectBtn.style.display = 'none';
        cancelBtn.style.display = 'none';
        stageEl.textContent = 'idle';
      }

      const connection = connect({
        messenger: new WindowMessenger({
          remoteWindow: window.parent,
          allowedOrigins: [origin],
        }),
        methods: {
          status: current,
          disconnect: async () => {
            if (!remembered) return current();
            stageEl.textContent = 'disconnect';
            disconnectBtn.style.display = 'inline-block';
            cancelBtn.style.display = 'inline-block';
            await app.show();
            return await new Promise((resolve) => {
              const end = async (yes) => {
                disconnectBtn.onclick = cancelBtn.onclick = null;
                hideButtons();
                await app.hide();
                if (yes) remembered = null;
                resolve(current());
              };
              disconnectBtn.onclick = () => end(true);
              cancelBtn.onclick = () => end(false);
            });
          },
          connect: async (request) => {
            if (remembered && (!request?.address || request.address.toLowerCase() === remembered.toLowerCase()))
              return current();
            stageEl.textContent = 'connect';
            connectBtn.style.display = 'inline-block';
            cancelBtn.style.display = 'inline-block';
            await app.show();
            return await new Promise((resolve) => {
              const onConnect = async () => {
                cleanup();
                hideButtons();
                await app.hide();
                remembered = '${WALLET_ADDRESS}';
                resolve(current());
              };
              const onCancel = async () => {
                cleanup();
                hideButtons();
                await app.hide();
                resolve({ status: 'cancelled', network: 'testnet' });
              };
              const cleanup = () => {
                connectBtn.removeEventListener('click', onConnect);
                cancelBtn.removeEventListener('click', onCancel);
              };
              connectBtn.addEventListener('click', onConnect);
              cancelBtn.addEventListener('click', onCancel);
            });
          },
          signMessage: async () => {
            stageEl.textContent = 'sign';
            signBtn.style.display = 'inline-block';
            cancelBtn.style.display = 'inline-block';
            await app.show();
            return await new Promise((resolve) => {
              const onSign = async () => {
                cleanup();
                hideButtons();
                await app.hide();
                resolve({ status: 'success', signature: window.fixtureSign ? await window.fixtureSign() : '0x' + 'a'.repeat(130) });
              };
              const onCancel = async () => {
                cleanup();
                hideButtons();
                await app.hide();
                resolve({ status: 'cancelled' });
              };
              const cleanup = () => {
                signBtn.removeEventListener('click', onSign);
                cancelBtn.removeEventListener('click', onCancel);
              };
              signBtn.addEventListener('click', onSign);
              cancelBtn.addEventListener('click', onCancel);
            });
          },
        },
      });
      app = await connection.promise;
      await app.ready();
    </script>
  </body>
</html>`;
}

async function routeInteractiveMoss(page: Page, remembered?: string) {
  const penpalSrc = await readFile(PENPAL_PATH, "utf8");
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
      body: interactiveMossIframeHtml(remembered),
    });
  });
}

async function assertMossOwnsPointer(page: Page) {
  const info = await page.evaluate(() => {
    const el = document.querySelector(
      'iframe[src^="https://account.megaeth.com"]',
    ) as HTMLIFrameElement | null;
    return {
      bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
      iframePointerEvents: el ? getComputedStyle(el).pointerEvents : null,
      sheetPresent: Boolean(document.querySelector("[data-sign-in-state]")),
    };
  });
  expect(info.sheetPresent).toBe(false);
  expect(info.bodyPointerEvents).not.toBe("none");
  expect(info.iframePointerEvents).not.toBe("none");
}

async function pressMossButton(
  page: Page,
  selector: string,
  press: (x: number, y: number) => Promise<void>,
) {
  const iframe = page.locator('iframe[src^="https://account.megaeth.com"]');
  await expect(iframe).toBeVisible({ timeout: 5000 });
  const frame = page.frameLocator('iframe[src^="https://account.megaeth.com"]');
  const btn = frame.locator(selector);
  await expect(btn).toBeVisible({ timeout: 5000 });
  await assertMossOwnsPointer(page);
  const box = await btn.boundingBox();
  expect(box).not.toBeNull();
  // A real top-level press at the button's viewport coordinates exercises
  // Chromium's true hit-testing over the full-screen iframe.
  await press(box!.x + box!.width / 2, box!.y + box!.height / 2);
}

const clickMossButton = (page: Page, selector: string) =>
  pressMossButton(page, selector, (x, y) => page.mouse.click(x, y));
const tapMossButton = (page: Page, selector: string) =>
  pressMossButton(page, selector, (x, y) => page.touchscreen.tap(x, y));

test("desktop sign-in clicking inside real MOSS iframe completes on first click without modal interference", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state: FixtureState = {
    signedIn: false,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
    requestedPaths: [],
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page);

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();
    await signInButton.click();

    await expect(signInButton).toBeDisabled();
    await expect(signInButton).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");

    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 5000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
    await expect(
      page.getByRole("button", { name: "Sign in", exact: true }),
    ).toHaveCount(0);
    const count = (path: string) =>
      state.requestedPaths!.filter((entry) => entry === path).length;
    await expect.poll(() => count("/api/profile/owner")).toBe(1);
    expect(count("/.well-known/pirate-client.json")).toBe(1);
    expect(count("/api/public/community")).toBe(1);
    expect(count("/api/capabilities")).toBe(1);
    expect(count("/api/session")).toBe(2);
  } finally {
    await srv.close();
  }
});

// Ways this can fail: the member is told that sign-in failed, has to press
// again, or cannot leave while it waits.
for (const [query, title] of [["", "Waiting for the network"], ["?lang=ar", "في انتظار الشبكة"]] as const)
  test(`sign-in waits for the chain and goes on by itself ${query}`, async ({ page }) => {
    test.setTimeout(60_000);
    const state: FixtureState = {
      signedIn: false, challengeIds: [], verifiedChallengeIds: [], publicResultsOnCalls: 0, waits: 1,
    };
    const srv = await startLiveFixture(state);
    await routeInteractiveMoss(page);
    try {
      await page.goto(`${srv.origin}/${query}#/`, { waitUntil: "domcontentloaded" });
      const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first(),
        sheet = page.locator('[data-sign-in-state="waiting"]');
      await signIn.click();
      await clickMossButton(page, "#moss-connect");
      await expect(sheet).toContainText(title);
      if (query) await expect(sheet).toHaveAttribute("dir", "rtl");
      // No press on this page: the wallet's own question comes by itself.
      await expect(sheet).toHaveCount(0, { timeout: 20_000 });
      await clickMossButton(page, "#moss-sign");
      await expect.poll(() => state.verifiedChallengeIds).toEqual(["challenge-1"]);

      if (!query) {
        // Somebody who does not want to wait leaves, and nothing is signed.
        state.signedIn = false;
        state.waits = 1;
        await page.reload();
        await signIn.click();
        await clickMossButton(page, "#moss-connect");
        await expect(sheet).toContainText(title);
        // The last press was inside the wallet's frame, which keeps the keys.
        await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
        await page.keyboard.press("Escape");
        await expect(sheet).toHaveCount(0);
        await expect(signIn).toBeEnabled();
        expect(state.challengeIds).toEqual(["challenge-1"]);
      }
    } finally {
      await srv.close();
    }
  });

/** This browser signed in here before with that account. */
const signedInBefore = (page: Page, address: string) =>
  page.addInitScript((value) => {
    if (localStorage.getItem("last-sign-in") === null) localStorage.setItem("last-sign-in", value);
  }, address);

// Someone new here must get no extra press, also when the wallet is connected
// already. And the owner who has been signed in since before the page kept any
// address must still be asked once the wallet remembers the payout account.
for (const width of [390, 1280])
  test(`someone new here is asked nothing, a member with a session is protected (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const state: FixtureState = {
      signedIn: false, challengeIds: [], challengeAddresses: [], verifiedChallengeIds: [], publicResultsOnCalls: 0,
    };
    const srv = await startLiveFixture(state);
    await routeInteractiveMoss(page, WALLET_ADDRESS);
    const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
    try {
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      expect(await page.evaluate(() => localStorage.getItem("last-sign-in"))).toBeNull();
      await signIn.click();
      await clickMossButton(page, "#moss-sign");
      await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
      expect(state.challengeAddresses).toEqual([WALLET_ADDRESS]);

      // Signed in already, with no address kept.
      await page.evaluate(() => localStorage.removeItem("last-sign-in"));
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect.poll(() => page.evaluate(() => localStorage.getItem("last-sign-in"))).toBe(WALLET_ADDRESS);
      state.signedIn = false;
      await page.unrouteAll();
      await routeInteractiveMoss(page, PAYOUT_ADDRESS);
      await page.reload({ waitUntil: "domcontentloaded" });
      await signIn.click();
      await expect(page.getByRole("dialog", { name: "Sign in" }).getByText("0x4444…4444", { exact: true })).toBeVisible();
      expect(state.challengeAddresses).toEqual([WALLET_ADDRESS]);
    } finally {
      await srv.close();
    }
  });

// A browser that paid a prize remembers the payout account, and the wallet can
// sign with it without showing anything. So the page says which account it is.
for (const width of [390, 1280])
  test(`a remembered account is named before it signs in, and another one can be used (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const state: FixtureState = {
      signedIn: false, challengeIds: [], challengeAddresses: [], verifiedChallengeIds: [], publicResultsOnCalls: 0,
    };
    const srv = await startLiveFixture(state);
    await routeInteractiveMoss(page, PAYOUT_ADDRESS);
    await signedInBefore(page, WALLET_ADDRESS);
    try {
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
      const sheet = page.getByRole("dialog", { name: "Sign in" });
      await signIn.click();
      await expect(sheet.getByText("0x4444…4444", { exact: true })).toBeVisible();
      // The sheet slides in on a phone.
      await expect(sheet.getByRole("button", { name: "Use another account", exact: true })).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: test.info().outputPath(`sign-in-account-${width}.png`) });
      // Closing it signs nobody in.
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      await expect(signIn).toBeEnabled();
      expect(state.challengeAddresses).toEqual([]);
      // Nor does keeping the old account in the wallet when it asks.
      await signIn.click();
      await sheet.getByRole("button", { name: "Use another account", exact: true }).click();
      await clickMossButton(page, "#moss-cancel");
      await expect(signIn).toBeEnabled();
      expect(state.challengeAddresses).toEqual([]);
      await signIn.click();
      await sheet.getByRole("button", { name: "Use another account", exact: true }).click();
      await clickMossButton(page, "#moss-disconnect");
      await clickMossButton(page, "#moss-connect");
      await clickMossButton(page, "#moss-sign");
      await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
      expect(state.challengeAddresses).toEqual([WALLET_ADDRESS]);
    } finally {
      await srv.close();
    }
  });

// The usual case: nothing may come between the press and the wallet. After a
// payout the wallet remembers another account, and only then the page asks.
for (const width of [390, 1280])
  test(`the account that signed in last is asked nothing, another one is (${width})`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const state: FixtureState = {
      signedIn: false, challengeIds: [], challengeAddresses: [], verifiedChallengeIds: [], publicResultsOnCalls: 0,
    };
    const srv = await startLiveFixture(state);
    const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
    const signedIn = page.getByRole("status").filter({ hasText: "Signed in" });
    const visit = async (remembered?: string) => {
      state.signedIn = false;
      await page.unrouteAll();
      await routeInteractiveMoss(page, remembered);
      await page.goto("about:blank");
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      await signIn.click();
    };
    try {
      await visit();
      await clickMossButton(page, "#moss-connect");
      await clickMossButton(page, "#moss-sign");
      await expect(signedIn).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem("last-sign-in"))).toBe(WALLET_ADDRESS);

      // Any sheet on the way is recorded, however short.
      await page.addInitScript(() => {
        const seen: string[] = [];
        Object.assign(window, { sheets: seen });
        new MutationObserver(() => {
          const state = document.querySelector("[data-sign-in-state]")?.getAttribute("data-sign-in-state");
          if (state && seen.at(-1) !== state) seen.push(state);
        }).observe(document, { subtree: true, childList: true, attributes: true });
      });
      await visit(WALLET_ADDRESS);
      await clickMossButton(page, "#moss-sign");
      await expect(signedIn).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { sheets: string[] }).sheets)).not.toContain("account");

      await visit(PAYOUT_ADDRESS);
      const sheet = page.getByRole("dialog", { name: "Sign in" });
      await expect(sheet.getByText("0x4444…4444", { exact: true })).toBeVisible();
      await sheet.getByRole("button", { name: "Use another account", exact: true }).click();
      await clickMossButton(page, "#moss-disconnect");
      await clickMossButton(page, "#moss-connect");
      await clickMossButton(page, "#moss-sign");
      await expect(signedIn).toBeVisible();
      expect(state.challengeAddresses).toEqual([WALLET_ADDRESS, WALLET_ADDRESS, WALLET_ADDRESS]);
    } finally {
      await srv.close();
    }
  });

test("Continue signs in with the remembered account that was shown", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state: FixtureState = {
    signedIn: false, challengeIds: [], challengeAddresses: [], verifiedChallengeIds: [], publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page, WALLET_ADDRESS);
  await signedInBefore(page, PAYOUT_ADDRESS);
  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Sign in", exact: true }).first().click();
    const sheet = page.getByRole("dialog", { name: "Sign in" });
    await expect(sheet.getByText("0x3333…3333", { exact: true })).toBeVisible();
    await sheet.getByRole("button", { name: "Continue", exact: true }).click();
    await clickMossButton(page, "#moss-sign");
    await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
    expect(state.challengeAddresses).toEqual([WALLET_ADDRESS]);
  } finally {
    await srv.close();
  }
});

test("cancelling inside MOSS frees the Sign in button with no error sheet and allows retry", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state: FixtureState = {
    signedIn: false,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page);

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();

    // Cancel during connect inside MOSS.
    await signInButton.click();
    await expect(signInButton).toBeDisabled();
    await clickMossButton(page, "#moss-cancel");

    await expect(signInButton).toBeEnabled({ timeout: 5000 });
    await expect(signInButton).not.toHaveAttribute("aria-busy", "true");
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    expect(state.verifiedChallengeIds).toEqual([]);

    // Cancel during signMessage inside MOSS.
    await signInButton.click();
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-cancel");

    await expect(signInButton).toBeEnabled({ timeout: 5000 });
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    expect(state.verifiedChallengeIds).toEqual([]);

    // Subsequent attempt completes cleanly. The wallet stayed connected, and
    // someone who never signed in here is not asked about it.
    await signInButton.click();
    await clickMossButton(page, "#moss-sign");
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 5000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-2"]);
  } finally {
    await srv.close();
  }
});

test("verify succeeding with no session shows failed sheet, and retry closes sheet before MOSS opens", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state: FixtureState = {
    signedIn: false,
    sessionReturns401EvenWhenSignedIn: true,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page);

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();

    await signInButton.click();
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");

    // /api/auth/verify returned 200, but /api/session returned 401 -> must show failed sheet, not close silently.
    await expect(page.locator('[data-sign-in-state="failed"]')).toBeVisible({
      timeout: 5000,
    });
    await expect(page.locator('[data-sign-in-state="failed"]')).toContainText(
      "Couldn’t sign in",
    );

    // Now allow /api/session to succeed and retry from the failed sheet.
    state.sessionReturns401EvenWhenSignedIn = false;
    state.signedIn = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();

    // The wallet stayed connected. No sheet may be open when MOSS asks to sign.
    await clickMossButton(page, "#moss-sign");

    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 5000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1", "challenge-2"]);
  } finally {
    await srv.close();
  }
});

test("second signInOnce prompt in settleSignIn closes working sheet before MOSS opens", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const state: FixtureState = {
    signedIn: false,
    publicResults: "off",
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page);

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();

    await signInButton.click();
    // First sign-in prompt.
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");

    // Second sign-in prompt after public-results/on must close working sheet before MOSS opens.
    // The wallet is connected by now and asks only for the signature.
    await expect.poll(() => state.challengeIds).toEqual(["challenge-1", "challenge-2"]);
    await clickMossButton(page, "#moss-sign");

    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 5000 });
    expect(state.publicResultsOnCalls).toBe(1);
    expect(state.verifiedChallengeIds).toEqual(["challenge-1", "challenge-2"]);
  } finally {
    await srv.close();
  }
});

test("sign-in works while /api/capabilities is still pending without showing unavailable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let releaseCapabilities!: () => void;
  const capabilitiesGate = new Promise<void>((resolvePromise) => {
    releaseCapabilities = resolvePromise;
  });
  const state: FixtureState = {
    signedIn: false,
    capabilitiesGate,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
    requestedPaths: [],
  };
  const srv = await startLiveFixture(state);
  await routeInteractiveMoss(page);

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible({ timeout: 5000 });

    // /api/capabilities is still held pending; clicking Sign in must launch MOSS, never unavailable.
    await signInButton.click();
    await expect(
      page.locator('[data-sign-in-state="unavailable"]'),
    ).toHaveCount(0);

    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");

    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 5000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
    const count = (path: string) =>
      state.requestedPaths!.filter((entry) => entry === path).length;
    await expect.poll(() => count("/api/profile/owner")).toBe(1);
    expect(count("/.well-known/pirate-client.json")).toBe(1);
    expect(count("/api/public/community")).toBe(1);
    expect(count("/api/capabilities")).toBe(1);
    expect(count("/api/session")).toBe(2);
  } finally {
    releaseCapabilities();
    await srv.close();
  }
});

test.describe("phone", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test("phone sign-in tapping inside real MOSS iframe completes on first tap without sheet interference", async ({
    page,
  }) => {
    const state: FixtureState = {
      signedIn: false,
      challengeIds: [],
      verifiedChallengeIds: [],
      publicResultsOnCalls: 0,
    };
    const srv = await startLiveFixture(state);
    await routeInteractiveMoss(page);

    try {
      await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
      const signInButton = page
        .getByRole("button", { name: "Sign in", exact: true })
        .first();
      await expect(signInButton).toBeVisible();
      await signInButton.tap();

      await expect(signInButton).toBeDisabled();
      await expect(signInButton).toHaveAttribute("aria-busy", "true");
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

      await tapMossButton(page, "#moss-connect");
      await tapMossButton(page, "#moss-sign");

      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Signed in" }),
      ).toBeVisible({ timeout: 5000 });
      expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
      await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toHaveCount(0);
    } finally {
      await srv.close();
    }
  });
});

for (const route of ["#/", "#/songs"]) {
  test(`a signed-in visitor never sees Sign in on ${route} while the session is loading`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    let releaseSession!: () => void;
    const state: FixtureState = {
      signedIn: true,
      sessionGate: new Promise<void>((resolvePromise) => {
        releaseSession = resolvePromise;
      }),
      challengeIds: [],
      verifiedChallengeIds: [],
      publicResultsOnCalls: 0,
    };
    const srv = await startLiveFixture(state);
    await routeInteractiveMoss(page);
    // Catches a button that appears only briefly, between polled assertions.
    await page.addInitScript(() => {
      const seen = window as unknown as { signInSeen: boolean };
      seen.signInSeen = false;
      new MutationObserver(() => {
        for (const button of document.querySelectorAll("button"))
          if (button.textContent?.trim() === "Sign in") seen.signInSeen = true;
      }).observe(document, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    const signInSeen = () =>
      page.evaluate(
        () => (window as unknown as { signInSeen: boolean }).signInSeen,
      );
    const profile = page
      .getByRole("navigation", { name: "Main navigation", exact: true })
      .locator("..")
      .getByRole("button", { name: /Profile/ });

    try {
      const capabilities = page.waitForResponse("**/api/capabilities");
      await page.goto(`${srv.origin}/${route}`, {
        waitUntil: "domcontentloaded",
      });
      // The community and its capabilities are in; only the session is held.
      await (await capabilities).finished();
      await expect(page.locator("[data-shell-auth]")).not.toHaveAttribute(
        "data-shell-auth",
        "resolving",
      );
      await page.waitForTimeout(500);
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toHaveCount(0);
      await expect(profile).toHaveCount(0);

      releaseSession();
      await expect(profile).toBeVisible({ timeout: 5000 });
      expect(await signInSeen()).toBe(false);
      expect(state.challengeIds).toEqual([]);
    } finally {
      releaseSession();
      await srv.close();
    }
  });
}

test("a stalled MOSS handshake shows Safari/Chrome advice with Copy link after 8 s, can be cancelled, and does not cut a slow sign-in", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const state: FixtureState = {
    signedIn: false,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  const penpalSrc = await readFile(PENPAL_PATH, "utf8");
  let mode: "hung" | "slow" = "hung";
  await page.route("https://account.megaeth.com/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/penpal.mjs") {
      return route.fulfill({
        contentType: "application/javascript",
        body: penpalSrc,
      });
    }
    if (mode === "hung") {
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><body><div id='blocked'></div></body>",
      });
    }
    // Delay the handshake past the 8 s hint without cutting the sign-in.
    return route.fulfill({
      contentType: "text/html",
      body: interactiveMossIframeHtml().replace(
        "await app.ready();",
        "await new Promise((r) => setTimeout(r, 9500)); await app.ready();",
      ),
    });
  });

  try {
    await page.addInitScript(() => {
      const copied: string[] = [];
      Object.assign(window, { __copiedLinks: copied });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            copied.push(text);
          },
        },
      });
    });

    await page.goto(`${srv.origin}/#/community`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();
    await signInButton.click();

    const opening = page.locator('[data-sign-in-state="opening"]');
    await expect(opening).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();

    const slow = page.locator('[data-sign-in-state="opening-slow"]');
    await expect(slow).toBeVisible({ timeout: 12_000 });
    await expect(slow).toContainText("Safari or Chrome");
    await page.getByRole("button", { name: "Copy link", exact: true }).click();
    await expect(page.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
    expect(
      await page.evaluate(() => (window as unknown as { __copiedLinks: string[] }).__copiedLinks),
    ).toEqual([`${srv.origin}/#/community`]);

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    await expect(signInButton).toBeEnabled();

    // A slow wallet that takes ~8.6 s shows the hint and still completes once ready.
    mode = "slow";
    await page.reload({ waitUntil: "domcontentloaded" });
    await signInButton.click();
    await expect(slow).toBeVisible({ timeout: 12_000 });
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");
    await expect(
      page.getByRole("status").filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 10_000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
  } finally {
    await srv.close();
  }
});

test("after handshake succeeds, a hidden MOSS connect shows opening-slow after 8 s, Cancel frees Sign in and wallet locks, and a delayed wallet showing at 9 s clears the sheet and signs in", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const state: FixtureState = {
    signedIn: false,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  const penpalSrc = await readFile(PENPAL_PATH, "utf8");
  await page.route("https://account.megaeth.com/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/penpal.mjs") {
      return route.fulfill({
        contentType: "application/javascript",
        body: penpalSrc,
      });
    }
    // First connect hangs without calling app.show(); second connect delays 9 s
    // so opening-slow appears and then clears as soon as real app.show() runs.
    return route.fulfill({
      contentType: "text/html",
      body: interactiveMossIframeHtml().replace(
        "if (remembered && (!request?.address || request.address.toLowerCase() === remembered.toLowerCase()))",
        `window.__pirateConnectCount = (window.__pirateConnectCount || 0) + 1;
            if (window.__pirateConnectCount === 1) return await new Promise(() => {});
            if (window.__pirateConnectCount === 2) await new Promise((r) => setTimeout(r, 9000));
            if (remembered && (!request?.address || request.address.toLowerCase() === remembered.toLowerCase()))`,
      ),
    });
  });

  try {
    await page.goto(`${srv.origin}/#/community`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();
    await signInButton.click();

    // Handshake finishes and sheet closes while connect runs with the iframe hidden.
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    await expect.poll(() =>
      page.evaluate(() => {
        const el = document.querySelector<HTMLIFrameElement>(
          'iframe[src^="https://account.megaeth.com"]',
        );
        return el ? el.style.display : null;
      }),
    ).toBe("none");

    const slow = page.locator('[data-sign-in-state="opening-slow"]');
    await expect(slow).toBeVisible({ timeout: 12_000 });
    await expect(slow).toContainText("Safari or Chrome");
    await expect(page.getByRole("button", { name: "Copy link", exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    await expect(signInButton).toBeEnabled();

    // No shared wallet lock stayed held after Cancel.
    const lockFree = await page.evaluate(() =>
      navigator.locks.request(
        "pirate.wallet-account/1",
        { mode: "exclusive", ifAvailable: true },
        (lock) => Boolean(lock),
      ),
    );
    expect(lockFree).toBe(true);

    // Second Sign in: stays hidden past 8 s so opening-slow appears, then real
    // app.show() at 9 s clears opening-slow immediately so the wallet prompt works.
    await signInButton.click();
    await expect(slow).toBeVisible({ timeout: 12_000 });
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0, {
      timeout: 5_000,
    });
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");
    await expect(
      page.getByRole("status").filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 10_000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
  } finally {
    await srv.close();
  }
});

test("Back cancels when our opening sheet is on screen, and lets sign-in continue when the MOSS wallet prompt is on screen", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const state: FixtureState = {
    signedIn: false,
    challengeIds: [],
    verifiedChallengeIds: [],
    publicResultsOnCalls: 0,
  };
  const srv = await startLiveFixture(state);
  const penpalSrc = await readFile(PENPAL_PATH, "utf8");
  let mode: "hung" | "interactive" = "hung";
  await page.route("https://account.megaeth.com/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === "/penpal.mjs") {
      return route.fulfill({
        contentType: "application/javascript",
        body: penpalSrc,
      });
    }
    if (mode === "hung") {
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><body><div id='blocked'></div></body>",
      });
    }
    return route.fulfill({
      contentType: "text/html",
      body: interactiveMossIframeHtml(),
    });
  });

  try {
    await page.goto(`${srv.origin}/#/`, { waitUntil: "domcontentloaded" });
    const signInButton = page
      .getByRole("button", { name: "Sign in", exact: true })
      .first();
    await expect(signInButton).toBeVisible();
    await page.evaluate(() => {
      location.hash = "#/community";
    });
    await expect(page).toHaveURL(`${srv.origin}/#/community`);
    await expect(signInButton).toBeVisible();
    await signInButton.click();
    await expect(page.locator('[data-sign-in-state="opening"]')).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(`${srv.origin}/#/`);
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);
    await expect(signInButton).toBeEnabled();

    // Reload with a working MOSS prompt: Back while MOSS is visible cuts nothing.
    mode = "interactive";
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(signInButton).toBeVisible();
    await page.evaluate(() => {
      location.hash = "#/community";
    });
    await expect(page).toHaveURL(`${srv.origin}/#/community`);
    await expect(signInButton).toBeVisible();
    await signInButton.click();

    const frame = page.frameLocator('iframe[src^="https://account.megaeth.com"]');
    await expect(frame.locator("#moss-connect")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("[data-sign-in-state]")).toHaveCount(0);

    await page.goBack();
    await expect(page).toHaveURL(`${srv.origin}/#/`);
    await clickMossButton(page, "#moss-connect");
    await clickMossButton(page, "#moss-sign");
    await expect(
      page.getByRole("status").filter({ hasText: "Signed in" }),
    ).toBeVisible({ timeout: 10_000 });
    expect(state.verifiedChallengeIds).toEqual(["challenge-1"]);
  } finally {
    await srv.close();
  }
});

// Mount the built named page and the simulated connected wallet. Only the
// fixture sees the key. The root integration test exercises service expiry.
async function namedPage(page: Page, skew: number, lost = false) {
  const site = "https://page.invalid", service = "https://service.invalid";
  const wallet = privateKeyToAccount(generatePrivateKey());
  const now = Date.now(), token = "a".repeat(64);
  const state = { communityId: COMMUNITY_ID, reads: 0, challenges: 0, logouts: 0 };
  let message = "", signature = "";
  await page.setViewportSize({ width: 390, height: 844 });
  if (skew) await page.clock.setFixedTime(now + skew);
  await page.exposeFunction("fixtureSign", async () => {
    signature = await wallet.signMessage({ message });
    return signature;
  });
  const html = await readFile(join(DIST_LIVE, "index.html"), "utf8");
  await page.route("**/*", async route => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    const { communityId } = state;
    if (origin === site && pathname === "/") return route.fulfill({
      contentType: "text/html", headers: { "referrer-policy": "strict-origin" },
      body: html.replace("<html ", `<html data-community-service="${service}" data-community-origin="${service}" data-community-id="${communityId}" data-member-generation="2" `),
    });
    if (origin === site && pathname.startsWith("/app/assets/"))
      return route.fulfill({ path: join(DIST_LIVE, pathname) });
    if (origin !== service) return route.abort();
    const headers = { "access-control-allow-origin": site, "access-control-allow-methods": "POST",
      "access-control-allow-headers": "authorization,content-type" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const reply = (json: unknown) => route.fulfill({ headers, json });
    switch (pathname) {
      case "/.well-known/pirate-client.json":
        return reply({ schema: "pirate.community-client-config/1", canonicalOrigin: service, communityId,
          memberAccess: { origins: [site], authority: AUTHOR_ID, generation: 2 } });
      case "/api/public/community":
        return reply({ communityId, name: "Community", posts: [] });
      case "/api/capabilities/opening":
      case "/api/capabilities":
        return reply({ schema: "pirate.community-capabilities/1", signIn: true, membership: false });
      case "/api/named/challenge":
        state.challenges++;
        message = ordinarySignInMessage(site, wallet.address, "b".repeat(64), now, { communityId, service, generation: 2 });
        return reply({ id: "c".repeat(64), message });
      case "/api/named/verify":
        expect(signature).toBeTruthy();
        expect(request.postDataJSON().signature).toBe(signature);
        return reply({ token, expiresInMs: 43_200_000 });
      case "/api/named/session":
        state.reads++;
        return reply({ authenticated: true, communityId, generation: 2, authorId: AUTHOR_ID,
          mossAddress: wallet.address.toLowerCase(), expiresInMs: 43_200_000, expiresAt: now + 43_200_000,
          csrf: "", publisher: false, creator: null, pendingConnection: null, publicResults: "unavailable" });
      case "/api/named/logout":
        state.logouts++;
        return lost ? route.abort() : reply({ signedOut: true });
      default:
        return route.fulfill({ headers, status: 404, json: {} });
    }
  });
  await routeInteractiveMoss(page, wallet.address);
  // Reload Settings itself for the sign-out cases. A session request starts
  // before Home finishes loading and cannot signal readiness to navigate.
  await page.goto(site + (skew ? "/#/" : "/#/settings"), { waitUntil: "domcontentloaded" });
  const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
  await signIn.click();
  await clickMossButton(page, "#moss-sign");
  await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
  expect(state.challenges).toBe(1);
  return { state, signIn, token };
}

for (const skew of [-2_000, -600_000, 600_000])
  test(`named phone signs in with clock offset ${skew} ms`, async ({ page }) => {
    await namedPage(page, skew);
  });

for (const lost of [false, true])
  test(`named sign-out asks which account even across reload, lost reply ${lost}`, async ({ page }) => {
    const { state, signIn, token } = await namedPage(page, 0, lost);
    const before = state.reads;
    await page.reload();
    await expect.poll(() => state.reads).toBeGreaterThan(before);
    await page.getByRole("button", { name: "Sign out", exact: true }).click();
    await expect.poll(() => state.logouts).toBe(1);
    expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(token);
    await page.reload();
    await signIn.click();
    const sheet = page.getByRole("dialog", { name: "Sign in" });
    await expect(sheet.getByRole("button", { name: "Use another account" })).toBeVisible();
    expect(state.challenges).toBe(1);
    if (lost) {
      // A separate community on this origin has no sign-out history.
      state.communityId = "0x" + "5".repeat(64);
      await page.reload();
      await signIn.click();
    } else {
      await sheet.getByRole("button", { name: "Continue", exact: true }).click();
    }
    await clickMossButton(page, "#moss-sign");
    await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
    expect(state.challenges).toBe(2);
    // A subsequent visit with no saved session needs no account choice.
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await signIn.click();
    await clickMossButton(page, "#moss-sign");
    await expect.poll(() => state.challenges).toBe(3);
  });

// Diagnostic trace excludes bodies, headers, storage and query strings.
const traces = new WeakMap<Page, () => string>();
test.beforeEach(async ({ page }, info) => {
  if (!info.title.includes("sign-out asks which account even across reload")) return;
  const start = Date.now(), events: string[] = [];
  const clean = (s: string) => s.replace(/https?:\/\/[^/ ]+/g, "origin")
    .replace(/\?[^ )\n]+/g, "").replace(/(?:0x)?[a-f0-9]{32,}/gi, "[redacted]");
  const log = (s: string) => events.push((Date.now() - start) + " " + clean(s));
  const active = new Map<import("@playwright/test").Request, string>();
  const code = new Map<string, string>();
  const errors: string[] = [];
  const path = (url: string) => /^https?:/.test(url) ? new URL(url).pathname : "other";
  let id = 0;
  page.on("request", r => {
    const label = ++id + " " + r.method() + " " + path(r.url());
    log("start " + label);
    active.set(r, label);
  });
  page.on("response", async r => {
    log(r.status() + " " + active.get(r.request()));
    const name = path(r.url());
    if (name.startsWith("/app/assets/") && name.endsWith(".js"))
      code.set(name, await r.text().catch(() => ""));
  });
  page.on("requestfinished", r => { log("done " + active.get(r)); active.delete(r); });
  page.on("requestfailed", r => {
    log("failed " + active.get(r) + " " + r.failure()?.errorText);
    active.delete(r);
  });
  page.on("pageerror", e => {
    errors.push(e.stack || e.message);
    log("pageerror " + (e.stack || e.message).slice(0, 1500));
  });
  page.on("console", m => {
    if (m.text().startsWith("settings-trace ") || m.type() === "error" || m.type() === "warning")
      log(m.type() + " " + m.text().slice(0, 350));
  });
  page.on("domcontentloaded", () => log("DOMContentLoaded"));
  page.on("load", () => log("load"));
  page.on("crash", () => log("crash"));
  page.on("framenavigated", f => log("navigation " + path(f.url()) + (f === page.mainFrame() ? " main" : " frame")));
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const report = (s: string) => console.log("settings-trace " + s);
    window.addEventListener("vite:preloadError", () => report("preload failure"));
    window.addEventListener("error", e => {
      if (e.target instanceof HTMLElement) report("resource error " + e.target.tagName);
    }, true);
    let last = "";
    new MutationObserver(() => {
      const text = document.body?.textContent || "";
      const current = ["Loading settings", "Sign in", "Sign out", "Couldn’t load", "Use another account",
        "Signed in", "Checking your account"].filter(t => text.includes(t)).join(",");
      if (last !== current) report("view " + (last = current));
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  traces.set(page, () => {
    for (const name of active.values()) log("unfinished " + name);
    for (const e of errors.slice(0, 5)) {
      for (const match of [...e.matchAll(/(\/app\/assets\/[^ :()]+\.js):(\d+):(\d+)/g)].slice(0, 6)) {
        const line = code.get(match[1])?.split("\n")[Number(match[2]) - 1];
        if (line) log("source " + match[0] + " " + line.slice(Math.max(0, Number(match[3]) - 90), Number(match[3]) + 90));
      }
    }
    return events.join("\n");
  });
});
test.afterEach(async ({ page }, info) => {
  const record = traces.get(page);
  if (!record) return;
  const body = record();
  await info.attach("settings-events", { body, contentType: "text/plain" });
  console.log("settings-events " + info.title + "\n" + body + "\nend-settings-events");
});

for (const lost of [false, true])
  test("ordinary sign-out asks which account even across reload, lost reply " + lost, async ({ page }) => {
    const state: FixtureState = { signedIn: false, challengeIds: [], verifiedChallengeIds: [], publicResultsOnCalls: 0 };
    const srv = await startLiveFixture(state);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await routeInteractiveMoss(page, WALLET_ADDRESS);
      await page.route(srv.origin + "/api/logout", route => {
        state.signedIn = false;
        return lost ? route.abort() : route.fulfill({ json: { signedOut: true } });
      });
      await page.goto(srv.origin + "/#/settings", { waitUntil: "domcontentloaded" });
      const signIn = page.getByRole("button", { name: "Sign in", exact: true }).first();
      await signIn.click();
      await clickMossButton(page, "#moss-sign");
      await expect(page.getByRole("status").filter({ hasText: "Signed in" })).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect.poll(() => state.signedIn).toBe(false);
      await page.reload();
      await signIn.click();
      const sheet = page.getByRole("dialog", { name: "Sign in" });
      await expect(sheet.getByRole("button", { name: "Use another account" })).toBeVisible();
    } finally { await srv.close(); }
  });
