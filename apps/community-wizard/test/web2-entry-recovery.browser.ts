import { test, expect, type Page, type Route } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { goLive } from "./web2-live.ts";

async function checkMobileAndDesktopLayout(page: Page, label: string) {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ] as const) {
    await page.setViewportSize({ width, height });
    expect(await page.evaluate(setupLayoutProblems, { rail: false }), `${label} at ${width}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

test.describe("Wizard entry fast path and session/transport recovery", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("linux-web2 entry skips serial /api/linux/state on load and reload and recovers from 403 session expiry", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      scriptedInstallation: true,
      telegram: false,
    });
    try {
      await goLive(f);
      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      const broadcastsBefore = f.broadcasts();
      const appliesBefore = f.applies();
      let linuxStateGets = 0;
      const web2Posts: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname === "/api/linux/state" && req.method() === "GET") linuxStateGets += 1;
        if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
          web2Posts.push(url.pathname.slice("/api/web2/".length));
        }
      });

      const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
      const reloadButton = page.getByRole("button", { name: "Reload", exact: true });

      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(heading("Your community is live")).toBeVisible();
      expect(linuxStateGets).toBe(0);

      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      expect(linuxStateGets).toBe(0);

      // Expired pairing session on reload of /?setup=linux-web2 shows recovery page, never raw error text.
      const expireHandler = (route: Route) =>
        route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "operator_authorization_required" }),
        });
      await page.route("**/api/linux/state", expireHandler);
      await page.route("**/api/web2/state", expireHandler);

      await page.reload();
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Your community keeps running.", { exact: true })).toBeVisible();
      await expect(page.getByText("You’re signed out of setup. Contact your operator to continue.", { exact: true })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("private foreground terminal");
      await expect(reloadButton).toBeVisible();
      expect(await page.locator("body").innerText()).not.toContain("operator_authorization_required");
      expect(linuxStateGets).toBe(0);
      await checkMobileAndDesktopLayout(page, "linux-web2-session-ended");

      // Re-pairing and clicking Reload resumes cleanly with zero duplicate writes or approvals.
      await page.unroute("**/api/linux/state", expireHandler);
      await page.unroute("**/api/web2/state", expireHandler);
      await reloadButton.click();
      await expect(heading("Your community is live")).toBeVisible();
      expect(linuxStateGets).toBe(0);
      expect(web2Posts).toHaveLength(0);
      expect(f.broadcasts()).toBe(broadcastsBefore);
      expect(f.applies()).toBe(appliesBefore);
    } finally {
      await f.close();
    }
  });

  test("bare / entry shows session-ended recovery on 403 and 401 without switching modes and resumes on reload", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      scriptedInstallation: true,
      telegram: false,
    });
    try {
      await goLive(f);
      const broadcastsBefore = f.broadcasts();
      const appliesBefore = f.applies();
      let legacyStateGets = 0;
      const web2Posts: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname === "/api/state" && req.method() === "GET") legacyStateGets += 1;
        if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
          web2Posts.push(url.pathname.slice("/api/web2/".length));
        }
      });

      const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
      const reloadButton = page.getByRole("button", { name: "Reload", exact: true });

      const expireHandler = (route: Route) =>
        route.fulfill({
          status: 403,
          contentType: "application/json",
          body: JSON.stringify({ error: "operator_authorization_required" }),
        });
      await page.route("**/api/linux/state", expireHandler);

      await page.goto(f.origin + "/");
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Your community keeps running.", { exact: true })).toBeVisible();
      await expect(page.getByText("You’re signed out of setup. Contact your operator to continue.", { exact: true })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("private foreground terminal");
      await expect(reloadButton).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Hosting setup" })).toHaveCount(0);
      expect(await page.locator("body").innerText()).not.toContain("operator_authorization_required");
      expect(legacyStateGets).toBe(0);
      await expect(page.locator(".web2-setup")).toHaveCount(1);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("16px");
      await checkMobileAndDesktopLayout(page, "root-403-session-ended");

      // Unauthenticated 401 from the actual server guard also shows session-ended recovery.
      await page.unroute("**/api/linux/state", expireHandler);
      await context.clearCookies();
      await page.reload();
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Your community keeps running.", { exact: true })).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Hosting setup" })).toHaveCount(0);
      expect(legacyStateGets).toBe(0);

      // Re-pair and reload resumes directly to live without duplicate POSTs or approvals.
      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      await reloadButton.click();
      await expect(heading("Your community is live")).toBeVisible();
      expect(legacyStateGets).toBe(0);
      expect(web2Posts).toHaveLength(0);
      expect(f.broadcasts()).toBe(broadcastsBefore);
      expect(f.applies()).toBe(appliesBefore);
    } finally {
      await f.close();
    }
  });

  test("transport failure on boot renders connection-lost with Reload on both linux-web2 and bare /", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      scriptedInstallation: true,
      telegram: false,
    });
    try {
      await goLive(f);
      await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
      const broadcastsBefore = f.broadcasts();
      const appliesBefore = f.applies();
      let legacyStateGets = 0;
      const web2Posts: string[] = [];
      page.on("request", (req) => {
        const url = new URL(req.url());
        if (url.pathname === "/api/state" && req.method() === "GET") legacyStateGets += 1;
        if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
          web2Posts.push(url.pathname.slice("/api/web2/".length));
        }
      });

      const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
      const reloadButton = page.getByRole("button", { name: "Reload", exact: true });
      const abortHandler = (route: Route) => route.abort("failed");

      // Transport loss on /?setup=linux-web2 boot.
      await page.route("**/api/web2/state", abortHandler);
      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(heading("Lost connection to your server")).toBeVisible();
      await expect(page.getByText("Run your ssh command again, then reload this page.", { exact: true })).toBeVisible();
      await expect(reloadButton).toBeVisible();
      await checkMobileAndDesktopLayout(page, "linux-web2-connection-lost");

      await page.unroute("**/api/web2/state", abortHandler);
      await reloadButton.click();
      await expect(heading("Your community is live")).toBeVisible();

      // Transport loss on bare / boot.
      await page.route("**/api/linux/state", abortHandler);
      await page.goto(f.origin + "/");
      await expect(heading("Lost connection to your server")).toBeVisible();
      await expect(page.getByText("Run your ssh command again, then reload this page.", { exact: true })).toBeVisible();
      await expect(reloadButton).toBeVisible();
      await expect(page.getByRole("navigation", { name: "Hosting setup" })).toHaveCount(0);
      expect(legacyStateGets).toBe(0);
      await expect(page.locator(".web2-setup")).toHaveCount(1);
      expect(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("16px");
      await checkMobileAndDesktopLayout(page, "root-connection-lost");

      await page.unroute("**/api/linux/state", abortHandler);
      await reloadButton.click();
      await expect(heading("Your community is live")).toBeVisible();
      expect(legacyStateGets).toBe(0);
      expect(web2Posts).toHaveLength(0);
      expect(f.broadcasts()).toBe(broadcastsBefore);
      expect(f.applies()).toBe(appliesBefore);
    } finally {
      await f.close();
    }
  });
});
