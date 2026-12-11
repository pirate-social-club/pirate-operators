import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { skipTelegramStep } from "./telegram-step.ts";

// Under D1 the fresh-install publishing approval has no editable owner field:
// the connected controller wallet is always used as the publishing owner.
async function driveToPublishApproval(
  page: import("@playwright/test").Page,
  context: import("@playwright/test").BrowserContext,
  f: Awaited<ReturnType<typeof hostedWizardFixture>>,
) {
  const signingOrigin = "https://signing.fixture.example";
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.exposeBinding("wizardFixtureAccount", () => ({
    status: "connected",
    network: "testnet",
    address: f.prepareInput.controller,
  }));
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    const signature = await f.sign(typed);
    return { status: "success", signature };
  });
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      headers: {
        "referrer-policy": "strict-origin",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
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
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });

  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  const initiateWindow = async (label: string) => {
    const opening = page.waitForEvent("popup");
    await page.getByRole("button", { name: label, exact: true }).click();
    const popup = await opening;
    if (!popup.isClosed()) await popup.waitForEvent("close");
  };

  let view = await f.prepare();
  view = await f.send("authorize", { signature: await f.sign(view.challenge!) });
  await f.install();
  await f.mine();
  await f.send("reconcile", {});

  await page.goto(f.origin + "/?setup=linux-web2");
  await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15000 });
  return { heading, initiateWindow };
}

test("fresh-install publishing approval omits editable owner input and binds connected controller wallet", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  const fDefault = await hostedWizardFixture({
    publishing: true,
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const prepareBodies: Array<{ ownerWallet?: string }> = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/web2/publishing-prepare") {
      prepareBodies.push(JSON.parse(req.postData() ?? "{}") as { ownerWallet?: string });
    }
  });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, ctx, fDefault);
    await expect(page.getByLabel("Publishing owner wallet")).toHaveCount(0);
    expect(prepareBodies).toHaveLength(0);

    for (const [width, height, rail] of [
      [1440, 900, true],
      [390, 844, false],
    ] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail }), `publish-approval at ${width}`).toEqual([]);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    await expect(page.getByLabel("Publishing owner wallet")).toHaveCount(0);
    expect(prepareBodies).toHaveLength(0);

    await initiateWindow("Approve");
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15000 });
    expect(prepareBodies).toHaveLength(1);
    expect(prepareBodies[0]!.ownerWallet?.toLowerCase()).toBe(fDefault.prepareInput.controller.toLowerCase());
    expect((await fDefault.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(
      fDefault.prepareInput.controller.toLowerCase(),
    );
  } finally {
    await ctx.close();
    await fDefault.close();
    process.chdir(previous);
  }
});
