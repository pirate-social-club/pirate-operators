import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// An expired first approval, on the page: before the install is planned, and
// after it with the registration request lost. Each asks for the approval
// again and carries on from there without a reload.
const signingOrigin = "https://signing.fixture.example";
type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;

/** Approve long enough ago for the fixture's 1800-second approval to expire. */
async function approveEarlier(f: Fixture) {
  const now = Date.now;
  Date.now = () => now() - 1860 * 1000;
  try {
    const view = await f.send("prepare", f.prepareInput);
    await f.send("authorize", { signature: await f.sign(view.challenge) });
  } finally {
    Date.now = now;
  }
}

/** The normal MOSS window and iframe transport, signing with the fixture's key. */
async function pair(context: BrowserContext, f: Fixture) {
  const signed: string[] = [];
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    signed.push((typed as { primaryType: string }).primaryType);
    return { status: "success", signature: await f.sign(typed) };
  });
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))
      return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html")
        ? "text/html"
        : file.endsWith(".css")
          ? "text/css"
          : "text/javascript",
      body: await readFile("apps/community-wizard/dist/" + file),
    });
  });
  await context.route("https://account.megaeth.com/**", async (route) => {
    if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs")
      return route.fulfill({ contentType: "text/javascript", body: penpal });
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>account,connect:async()=>account,
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });
  return signed;
}

async function approveAgain(page: Page) {
  await expect(
    page.getByRole("heading", { level: 1, name: "Register your community", exact: true }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("This approval expired. Approve again.")).toBeVisible();
  const opening = page.waitForEvent("popup");
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  const popup = await opening;
  if (!popup.isClosed()) await popup.waitForEvent("close");
}

test("an approval that expired before the install is planned is asked for again", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    signingOrigin,
    scriptedInstallation: true,
    scriptedApprovalExpiry: true,
  });
  try {
    await approveEarlier(f);
    const signed = await pair(context, f);
    await page.goto(f.origin + "/?setup=linux-web2");
    await approveAgain(page);
    await expect(
      page.getByRole("heading", { level: 1, name: "Install on this server", exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    expect(signed).toEqual(["HostedEnrollment"]);
    expect(f.broadcasts()).toBe(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

for (const timing of ["before", "after"] as const) {
  test(`a lost install reply ${timing} renewal shows the fresh approval without replay`, async ({
    page, context,
  }) => {
    test.setTimeout(120_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const f = await hostedWizardFixture({ signingOrigin, scriptedInstallation: true });
    try {
      await approveEarlier(f);
      const plan = (await f.send("installation-prepare", {})).installPlan;
      const signed = await pair(context, f);
      const actions: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && path.startsWith("/api/web2/"))
          actions.push(path);
      });
      // Forward exactly the original approved request once. Drop the browser
      // connection either side of the server completing the installation.
      const request = page.waitForRequest("**/api/web2/install");
      await page.route("**/api/web2/install", async (route) => {
        if (timing === "after") expect((await route.fetch()).status()).toBe(200);
        await route.abort("failed");
      }, { times: 1 });
      await page.goto(f.origin + "/?setup=linux-web2");
      await expect(page.getByRole("heading", { name: "Install on this server" })).toBeVisible();
      await page.getByRole("button", { name: "Approve", exact: true }).click();
      const original = await request;
      if (timing === "before") {
        await expect(page.getByRole("heading", { name: "Setup stopped" })).toBeVisible();
        expect((await context.request.fetch(original)).status()).toBe(200);
      }
      await expect(page.getByRole("heading", { name: "Register your community" }))
        .toBeVisible({ timeout: 10_000 });
      await expect(page.getByText("This approval expired. Approve again.")).toBeVisible();
      expect((await f.state()).installPlan?.planDigest).toBe(plan?.planDigest);
      expect(actions).toEqual(["/api/web2/install"]);
      expect(f.applies()).toBe(1);
      expect(f.broadcasts()).toBe(0);
      expect(signed).toEqual(["InstallationPlan"]);
      await approveAgain(page);
      await expect.poll(() => f.broadcasts(), { timeout: 15_000 }).toBe(1);
      expect(f.applies()).toBe(1);
      expect(signed).toEqual(["InstallationPlan", "HostedEnrollment"]);
    } finally {
      await f.close();
      process.chdir(previous);
    }
  });
}

test("Try again after the approval expired asks for it again and registers once", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ signingOrigin, scriptedInstallation: true });
  try {
    await approveEarlier(f);
    f.loseRedeemBeforeDelivery(1);
    await f.install();
    const signed = await pair(context, f);
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(page.locator("[data-reason]")).toHaveAttribute(
      "data-reason",
      "Registration was not confirmed.",
      { timeout: 15_000 },
    );
    expect(f.redeemDeliveries()).toBe(0);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await approveAgain(page);
    await expect.poll(() => f.broadcasts(), { timeout: 15_000 }).toBe(1);
    expect(signed).toEqual(["HostedEnrollment"]);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("an approval with little time left shows when setup continues, and renews without the owner", async ({
  page, context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ signingOrigin, scriptedInstallation: true });
  const now = Date.now;
  let behind = 1900;
  Date.now = () => now() - behind * 1000;
  try {
    const first = await f.send("prepare", f.prepareInput);
    const ends = Number((first.challenge as { message: { expiresAt: string } }).message.expiresAt);
    const signed = await pair(context, f);
    await context.clock.install();
    const actions: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") actions.push(new URL(request.url()).pathname);
    });
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Register your community")).toBeVisible();

    // The time runs down while the page is open.
    behind = 990;
    await context.clock.fastForward(15_000);
    await expect(heading("Waiting for a new approval")).toBeVisible();
    await expect(approve).toHaveCount(0);
    const time = await page.evaluate((at) =>
      new Date(at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }), ends);
    await expect(page.getByText(`Setup continues by itself at ${time}.`)).toBeVisible();
    expect(actions).toEqual([]);

    behind = 0;
    await context.clock.fastForward(15_000);
    await expect(heading("Register your community")).toBeVisible();
    await expect(approve).toBeEnabled();
    await expect(page.getByText("This approval expired. Approve again.")).toHaveCount(0);
    expect(actions).toEqual(["/api/web2/approval-renew"]);
    expect(signed).toEqual([]);
  } finally {
    Date.now = now;
    await f.close();
    process.chdir(previous);
  }
});
