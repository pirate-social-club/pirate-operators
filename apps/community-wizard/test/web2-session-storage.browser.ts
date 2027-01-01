import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { goLive, openSettings, settingsRow } from "./web2-live.ts";
import { routeFirst } from "./route-first.ts";

const savedToken = "filebase_fixture_saved_secret";
const replacementToken = "filebase_fixture_replacement_secret";
const badToken = "filebase_fixture_declined_secret";
const secrets = [savedToken, replacementToken, badToken];

async function checkMobileAndDesktopLayout(page: Page, label: string, rail: boolean) {
  for (const [width, height, hasRail] of [
    [1440, 900, rail],
    [390, 844, false],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(setupLayoutProblems, { rail: hasRail }), `${label} at ${width}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

async function checkSessionHeaderNoOverlap(page: Page, label: string) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(setupLayoutProblems, { rail: false }), `${label} layout at ${width}`).toEqual([]);
    const geometry = await page.evaluate(() => {
      const header = document.querySelector("header");
      const title = header?.querySelector("span");
      const badge = document.querySelector("[data-session-badge]");
      if (!header || !title || !badge) return null;
      const h = header.getBoundingClientRect();
      const t = title.getBoundingClientRect();
      const b = badge.getBoundingClientRect();
      return {
        innerWidth,
        header: { top: h.top, bottom: h.bottom },
        title: { right: t.right },
        badge: { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height },
      };
    });
    expect(geometry, `${label} header geometry at ${width}`).not.toBeNull();
    expect(geometry!.badge.width).toBeGreaterThan(0);
    expect(geometry!.badge.height).toBeGreaterThan(0);
    expect(geometry!.badge.left, `${label} badge overlaps title at ${width}`).toBeGreaterThanOrEqual(
      geometry!.title.right + 8,
    );
    expect(geometry!.badge.right, `${label} badge overflows viewport at ${width}`).toBeLessThanOrEqual(
      geometry!.innerWidth + 0.5,
    );
    expect(geometry!.badge.top).toBeGreaterThanOrEqual(geometry!.header.top - 0.5);
    expect(geometry!.badge.bottom).toBeLessThanOrEqual(geometry!.header.bottom + 0.5);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

async function openLiveWizard(
  page: Page,
  context: BrowserContext,
  options: { telegram?: boolean; seedStorage?: boolean } = {},
) {
  const f = await hostedWizardFixture({
    publishing: true,
    scriptedInstallation: true,
    telegram: options.telegram ?? false,
  });
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  if (options.seedStorage) {
    f.filebase.accepted.set(savedToken, 3);
    await f.send("storage-save", {
      token: savedToken,
      requestId: "b".repeat(32),
      baseGeneration: null,
    });
  }
  await goLive(f);
  const replies: string[] = [];
  const posts: string[] = [];
  let stateGets = 0;
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname.startsWith("/api/web2/")) {
      replies.push(await response.text().catch(() => ""));
    }
  });
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname === "/api/web2/state" && req.method() === "GET") stateGets += 1;
    if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
      posts.push(url.pathname.slice("/api/web2/".length));
    }
  });
  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const expectNoSecrets = async () => {
    const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }, location.href]));
    const seen = [await page.content(), kept, JSON.stringify(await f.state()), ...replies].join("\n");
    for (const secret of secrets) expect(seen.includes(secret)).toBe(false);
  };
  return {
    f,
    posts,
    stateGets: () => stateGets,
    heading,
    button,
    expectNoSecrets,
    open: () => page.goto(f.origin + "/?setup=linux-web2"),
  };
}

test.describe("Wizard session timer, expiry and live Filebase storage row", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("live StorageRow checks saved Filebase storage inline, handles errors, and replaces token via detour", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const w = await openLiveWizard(page, context, { telegram: true, seedStorage: true });
    const { f, heading, button } = w;
    try {
      const broadcastsBefore = f.broadcasts();
      const appliesBefore = f.applies();
      await w.open();
      await button("Skip").click();
      await expect(heading("Check your community")).toBeVisible();
      await openSettings(page);

      await expect(settingsRow(page, "Storage")).toContainText("Connected");
      await settingsRow(page, "Storage").click();
      const storageSection = page.locator("main");
      await expect(storageSection).toBeVisible();
      await expect(storageSection).toContainText("Connected");
      await expect(storageSection.getByRole("button", { name: "Check again", exact: true })).toBeEnabled();
      await expect(storageSection.getByRole("button", { name: "Replace key", exact: true })).toBeEnabled();
      await checkMobileAndDesktopLayout(page, "settings-storage", false);

      // Check again calls POST /api/web2/storage-check and updates the observation inline.
      f.filebase.accepted.set(savedToken, 5);
      await storageSection.getByRole("button", { name: "Check again", exact: true }).click();
      await expect.poll(async () => (await f.state()).mediaStorage?.observation).toMatchObject({ outcome: "ok", pinCount: 5 });
      expect(w.posts.filter((a) => a === "storage-check")).toHaveLength(1);

      // A 503 storage-check error stays on the Storage page without navigating to Setup stopped.
      // The owner can leave while it runs, so the message waits on that page.
      let answer!: () => void;
      const left = new Promise<void>((resolve) => (answer = resolve));
      await routeFirst(
        page,
        "**/api/web2/storage-check",
        async (route) => {
          await left;
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Filebase check failed temporarily.",
              code: "media_storage_unavailable",
            }),
          });
        },
      );
      await storageSection.getByRole("button", { name: "Check again", exact: true }).click();
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      const failed = page.waitForResponse("**/api/web2/storage-check");
      answer();
      await failed;
      await settingsRow(page, "Storage").click();
      await expect(heading("Storage")).toBeVisible();
      await expect(storageSection).toContainText("Filebase check failed temporarily.");
      await expect(storageSection).not.toContainText("Connected");
      await expect(storageSection.locator('[data-error-code="media_storage_unavailable"]')).toBeVisible();
      await checkMobileAndDesktopLayout(page, "settings-storage-error", false);

      // A declined observation from storage-check stays inline and prompts replacement.
      f.filebase.accepted.clear();
      await storageSection.getByRole("button", { name: "Check again", exact: true }).click();
      await expect(heading("Storage")).toBeVisible();
      await expect(storageSection).toContainText("Filebase refused the key.");

      // The next check fails as a request: the key is still known to be refused.
      await routeFirst(
        page,
        "**/api/web2/storage-check",
        (route) =>
          route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({
              error: "Filebase check failed temporarily.",
              code: "media_storage_unavailable",
            }),
          }),
      );
      await storageSection.getByRole("button", { name: "Check again", exact: true }).click();
      await expect(storageSection).toContainText("Filebase check failed temporarily.");
      await expect(storageSection).toContainText("Filebase refused the key.");

      // Replace key enters the existing storage detour; leaving clears any typed token.
      await storageSection.getByRole("button", { name: "Replace key", exact: true }).click();
      await expect(heading("Connect storage")).toBeVisible();
      await checkMobileAndDesktopLayout(page, "storage-replace-detour", true);
      const field = page.getByLabel("Filebase key");
      await expect(field).toHaveAttribute("type", "password");
      await field.fill(badToken);
      await button("Back").click();
      await expect(heading("Storage")).toBeVisible();

      // Re-entering the detour starts with an empty input and saves the new token back to live.
      await storageSection.getByRole("button", { name: "Replace key", exact: true }).click();
      await expect(page.getByLabel("Filebase key")).toHaveValue("");
      f.filebase.accepted.set(replacementToken, 7);
      await page.getByLabel("Filebase key").fill(replacementToken);
      await button("Save").click();
      await expect(heading("Storage")).toBeVisible();
      await expect(storageSection).toContainText("Connected");
      expect((await f.state()).mediaStorage?.pinCount).toBe(7);
      expect(f.broadcasts()).toBe(broadcastsBefore);
      expect(f.applies()).toBe(appliesBefore);
      await w.expectNoSecrets();
    } finally {
      await f.close();
    }
  });

  test("session countdown ticks without extra polling, expires cleanly, and 403 shows re-pair instructions", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const w = await openLiveWizard(page, context);
    const { f, heading } = w;
    try {
      // An hour is no news, so nothing shows. The widest warning (4m 59s) must not
      // overlap the header on desktop or mobile.
      let remaining = "3599";
      // Every state handler here stays for the whole test. Removing the last route
      // while the page still loads can stall a request and hold back "load".
      await page.route("**/api/web2/state", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          response,
          headers: {
            ...response.headers(),
            "x-pirate-session-remaining-seconds": remaining,
          },
        });
      });
      await w.open();
      await expect(heading("Check your community")).toBeVisible();
      const badge = page.locator("[data-session-badge]");
      await expect(page.locator("[data-session-remaining]")).toHaveAttribute("data-session-remaining", /^35\d\d$/);
      await expect(badge).toHaveCount(0);
      remaining = "299";
      await w.open();
      await expect(badge).toBeVisible();
      await expect(badge).toHaveAttribute("aria-live", "off");
      await expect(badge).toContainText(/Session 4m [0-5][0-9]s/);
      await checkSessionHeaderNoOverlap(page, "live-with-long-session-badge");

      // Inject a short X-Pirate-Session-Remaining-Seconds header on authenticated state responses.
      await page.route("**/api/web2/state", async (route) => {
        const response = await route.fetch();
        const headers = {
          ...response.headers(),
          "x-pirate-session-remaining-seconds": "3",
        };
        await route.fulfill({ response, headers });
      });

      await w.open();
      await expect(heading("Check your community")).toBeVisible();
      await expect(badge).toBeVisible();
      await expect(badge).toContainText(/Session \d+s/);
      await checkSessionHeaderNoOverlap(page, "live-with-short-session-badge");

      // Retain a pending storage request id to verify expiry preserves pending activity
      // while clearing any typed secret in the detour field.
      await page.evaluate(() => sessionStorage.setItem("pirate.web2-media-save-request", "a".repeat(32)));
      const stateGetsBeforeExpiry = w.stateGets();

      // Wait for local expiry without triggering any new network polling.
      await expect(heading("Setup session ended")).toBeVisible({ timeout: 8_000 });
      await expect(page.getByText("Reload to reconnect. If your session has expired, use a fresh setup link from this server.", { exact: true })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("private foreground terminal");
      await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
      await expect(badge).toHaveCount(0);
      await checkMobileAndDesktopLayout(page, "session-ended", false);

      // Pending request id is preserved and no extra polling happened.
      expect(await page.evaluate(() => sessionStorage.getItem("pirate.web2-media-save-request"))).toBe("a".repeat(32));
      expect(w.stateGets()).toBe(stateGetsBeforeExpiry);

      // Verify 403 operator_authorization_required also shows the updated session-ended page.
      await page.route("**/api/web2/state", (route) =>
        route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "operator_authorization_required" }),
        }),
      );
      await w.open();
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Reload to reconnect. If your session has expired, use a fresh setup link from this server.", { exact: true })).toBeVisible();
    } finally {
      await f.close();
    }
  });

  test("tolerates missing session header on older runners without rendering a countdown", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const w = await openLiveWizard(page, context);
    const { f, heading } = w;
    try {
      await w.open();
      await expect(heading("Check your community")).toBeVisible();
      await openSettings(page);
      await expect(page.locator("[data-session-badge], [data-session-remaining]")).toHaveCount(0);
      // Without a saved Filebase token, Check again stays disabled.
      await expect(settingsRow(page, "Storage")).toContainText("Not connected");
      await settingsRow(page, "Storage").click();
      const storageSection = page.locator("main");
      await expect(storageSection).toContainText("Not connected");
      await expect(storageSection.getByRole("button", { name: "Check again", exact: true })).toBeDisabled();
    } finally {
      await f.close();
    }
  });

  test("ambiguous registration status read explains original registration is being checked with no extra redeem", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({ scriptedInstallation: true });
    try {
      await f.send("prepare", f.prepareInput);
      let view = await f.send("resume-prepare", {});
      await f.send("authorize", { signature: await f.sign(view.challenge) });
      view = await f.send("installation-prepare", {});
      const plan = view.installPlan!;
      f.loseRedeemBeforeDelivery(1);
      try {
        await f.send("install", {
          planId: plan.planId,
          planDigest: plan.planDigest,
          approved: true,
          installationSignature: await f.sign(view.installationChallenge),
        });
      } catch {
        // Expected ambiguous redeem loss before delivery.
      }

      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      const posts: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
          posts.push(url.pathname.slice("/api/web2/".length));
        }
      });

      // Hold the read-only registration-status response so we can inspect the registering wait page.
      let releaseStatus!: () => void;
      const statusHeld = new Promise<void>((resolve) => {
        releaseStatus = resolve;
      });
      await page.route(
        "**/api/web2/registration-status",
        async (route) => {
          await statusHeld;
          await route.continue();
        },
        { times: 1 },
      );

      const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(heading("Registering your community")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("Checking your registration.", { exact: true })).toBeVisible();
      expect(posts.filter((a) => a === "redeem")).toHaveLength(0);

      releaseStatus();
      await expect(page.locator("[data-reason]")).toHaveAttribute(
        "data-reason",
        "Registration was not confirmed.",
        { timeout: 15_000 },
      );
      expect(posts.filter((a) => a === "redeem")).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
});
