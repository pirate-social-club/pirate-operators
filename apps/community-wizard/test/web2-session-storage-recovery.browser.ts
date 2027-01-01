import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { enroll, type WizardFixture } from "./web2-live.ts";

// Browser-side recovery coverage for late uncoded 403 session expiry on
// approval, install, and redeem: the real fixture processes the action,
// the proxy delivers a late uncoded 403, the operator re-pairs and reloads,
// and no duplicate POST, signature, apply, redeem, or broadcast is sent.

const signingOrigin = "https://signing.fixture.example";

async function mountSigningTransport(page: Page, context: BrowserContext, f: WizardFixture) {
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  const signedTypes: string[] = [];
  const posts: string[] = [];
  page.on("request", (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith("/api/web2/") && req.method() === "POST") {
      posts.push(url.pathname.slice("/api/web2/".length));
    }
  });
  await context.exposeBinding("wizardFixtureAccount", () => ({
    status: "connected",
    network: "testnet",
    address: f.prepareInput.controller,
  }));
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    const data = typed as { primaryType: string };
    signedTypes.push(data.primaryType);
    return { status: "success", signature: await f.sign(typed) };
  });
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) {
      return route.fulfill({ status: 404 });
    }
    await route.fulfill({
      contentType: file.endsWith(".html")
        ? "text/html"
        : file.endsWith(".css")
          ? "text/css"
          : "text/javascript",
      headers: {
        "referrer-policy": "strict-origin",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "cross-origin-opener-policy": "unsafe-none",
      },
      body: await readFile("apps/community-wizard/dist/" + file),
    });
  });
  await context.route("https://account.megaeth.com/**", async (route) => {
    if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
      await route.fulfill({ contentType: "text/javascript", body: penpal });
      return;
    }
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });
  const approveInPopup = async () => {
    const opening = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    const popup = await opening;
    if (!popup.isClosed()) await popup.waitForEvent("close");
  };
  const repairAndReload = async () => {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await page.reload();
  };
  const countPosts = (action: string) => posts.filter((a) => a === action).length;
  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  return { signedTypes, countPosts, approveInPopup, repairAndReload, heading };
}

async function proxyLate403AfterRealAction(page: Page, action: string) {
  await page.route(
    `**/api/web2/${action}`,
    async (route) => {
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: "operator_authorization_required" }),
      });
    },
    { times: 1 },
  );
}

test.describe("Session expiry recovery across interrupted approval, install, and redeem", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("late 403 after authorize settles on reload without a second approval or signature", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      signingOrigin,
      scriptedInstallation: true,
    });
    try {
      await f.prepare();
      const broadcastsBefore = f.broadcasts();
      const { signedTypes, countPosts, approveInPopup, repairAndReload, heading } =
        await mountSigningTransport(page, context, f);

      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(heading("Register your community")).toBeVisible();

      await proxyLate403AfterRealAction(page, "authorize");
      await approveInPopup();
      await expect(heading("Setup session ended")).toBeVisible();
      await expect(page.getByText("Reload to reconnect. If your session has expired, use a fresh setup link from this server.", { exact: true })).toBeVisible();

      await repairAndReload();
      await expect(heading("Install on this server")).toBeVisible({ timeout: 15_000 });
      expect(countPosts("authorize")).toBe(1);
      expect(signedTypes).toHaveLength(1);
      expect(f.applies()).toBe(0);
      expect(f.redeemDeliveries()).toBe(0);
      expect(f.broadcasts()).toBe(broadcastsBefore);
    } finally {
      await f.close();
    }
  });

  test("late 403 after install settles on reload without a second apply, redeem, or signature", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      signingOrigin,
      scriptedInstallation: true,
    });
    try {
      await enroll(f);
      const broadcastsBefore = f.broadcasts();
      const { signedTypes, countPosts, approveInPopup, repairAndReload, heading } =
        await mountSigningTransport(page, context, f);

      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(heading("Install on this server")).toBeVisible({ timeout: 15_000 });

      await proxyLate403AfterRealAction(page, "install");
      await approveInPopup();
      await expect(heading("Setup session ended")).toBeVisible();

      await f.mine();
      await repairAndReload();
      await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });
      expect(countPosts("install")).toBe(1);
      expect(countPosts("redeem")).toBe(0);
      expect(signedTypes).toHaveLength(1);
      expect(f.applies()).toBe(1);
      expect(f.redeemDeliveries()).toBe(1);
      expect(f.broadcasts()).toBe(broadcastsBefore + 1);
    } finally {
      await f.close();
    }
  });

  test("late 403 after redeem settles on reload without a second redeem or broadcast", async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const f = await hostedWizardFixture({
      publishing: true,
      signingOrigin,
      scriptedInstallation: true,
    });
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
        // Expected lost redeem before delivery so manual Try again drives redeem.
      }
      const broadcastsBefore = f.broadcasts();
      expect(f.applies()).toBe(1);
      expect(f.redeemDeliveries()).toBe(0);

      const { signedTypes, countPosts, repairAndReload, heading } =
        await mountSigningTransport(page, context, f);

      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(page.locator("[data-reason]")).toHaveAttribute(
        "data-reason",
        "Registration was not confirmed.",
        { timeout: 15_000 },
      );
      expect(f.redeemDeliveries()).toBe(0);

      await proxyLate403AfterRealAction(page, "redeem");
      await page.getByRole("button", { name: "Try again", exact: true }).click();
      await expect(heading("Setup session ended")).toBeVisible({ timeout: 15_000 });
      expect(f.redeemDeliveries()).toBe(1);

      await f.mine();
      await repairAndReload();
      await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });
      expect(countPosts("redeem")).toBe(1);
      expect(countPosts("install")).toBe(0);
      expect(signedTypes).toHaveLength(0);
      expect(f.applies()).toBe(1);
      expect(f.redeemDeliveries()).toBe(1);
      expect(f.broadcasts()).toBe(broadcastsBefore + 1);
    } finally {
      await f.close();
    }
  });
});
