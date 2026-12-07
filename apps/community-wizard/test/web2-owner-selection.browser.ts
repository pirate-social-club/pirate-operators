import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

// Fresh-install publishing-owner selection:
// 1. Defaults to the connected controller wallet, survives reload before
//    publishing-prepare, and sends that controller address to publishing-prepare.
// 2. Rejects malformed addresses locally, preserves an explicitly nominated
//    owner wallet across reload before publishing-prepare, sends the nominated
//    owner wallet to publishing-prepare, and keeps it through authorization and live.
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

test("fresh-install publishing owner defaults to connected wallet and preserves explicit nominee across reload", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  // 1. Connected-wallet default survives reload and reaches publishing-prepare.
  const fDefault = await hostedWizardFixture({
    publishing: true,
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx1 = await browser.newContext();
  const page1 = await ctx1.newPage();
  const prepareBodies1: Array<{ ownerWallet?: string }> = [];
  page1.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/web2/publishing-prepare") {
      prepareBodies1.push(JSON.parse(req.postData() ?? "{}") as { ownerWallet?: string });
    }
  });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page1, ctx1, fDefault);
    const ownerInput = page1.getByLabel("Publishing owner wallet");
    await expect(ownerInput).toHaveValue(fDefault.prepareInput.controller);
    expect(prepareBodies1).toHaveLength(0);

    await page1.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    await expect(page1.getByLabel("Publishing owner wallet")).toHaveValue(fDefault.prepareInput.controller);
    expect(prepareBodies1).toHaveLength(0);

    await initiateWindow("Approve");
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15000 });
    expect(prepareBodies1).toHaveLength(1);
    expect(prepareBodies1[0]!.ownerWallet?.toLowerCase()).toBe(fDefault.prepareInput.controller.toLowerCase());
    expect((await fDefault.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(
      fDefault.prepareInput.controller.toLowerCase(),
    );
  } finally {
    await ctx1.close();
    await fDefault.close();
  }

  // 2. Explicitly nominated owner wallet survives reload and reaches publishing-prepare.
  const fNominee = await hostedWizardFixture({
    publishing: true,
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  const prepareBodies2: Array<{ ownerWallet?: string }> = [];
  page2.on("request", (req) => {
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/web2/publishing-prepare") {
      prepareBodies2.push(JSON.parse(req.postData() ?? "{}") as { ownerWallet?: string });
    }
  });
  const nominatedOwner = "0x111111111111111111111111111111111111beef";
  expect(nominatedOwner.toLowerCase()).not.toBe(fNominee.prepareInput.controller.toLowerCase());
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page2, ctx2, fNominee);
    const ownerInput = page2.getByLabel("Publishing owner wallet");
    await ownerInput.fill("0x123");
    await page2.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(page2.getByText("Enter a valid wallet address.", { exact: true })).toBeVisible();
    expect(prepareBodies2).toHaveLength(0);

    await ownerInput.fill(nominatedOwner);
    await page2.reload();
    await expect(heading("Turn on publishing")).toBeVisible();
    await expect(page2.getByLabel("Publishing owner wallet")).toHaveValue(nominatedOwner);
    expect(prepareBodies2).toHaveLength(0);

    for (const [width, height, rail] of [
      [1440, 900, true],
      [390, 844, false],
    ] as const) {
      await page2.setViewportSize({ width, height });
      expect(await page2.evaluate(setupLayoutProblems, { rail }), `publish-owner at ${width}`).toEqual([]);
    }
    await page2.setViewportSize({ width: 1440, height: 900 });

    await initiateWindow("Approve");
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15000 });
    expect(prepareBodies2).toHaveLength(1);
    expect(prepareBodies2[0]!.ownerWallet?.toLowerCase()).toBe(nominatedOwner);
    expect((await fNominee.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(nominatedOwner);
  } finally {
    await ctx2.close();
    await fNominee.close();
  }

  // 3. Delayed publishing-prepare freezes the owner field immediately on submit
  //    and displays the server-retained Owner row before/while signing runs.
  const fDelayed = await hostedWizardFixture({
    publishing: true,
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx3 = await browser.newContext();
  const page3 = await ctx3.newPage();
  const delayedNominee = "0x222222222222222222222222222222222222cafe";
  let releasePrepare!: () => void;
  const prepareHeld = new Promise<void>((resolve) => {
    releasePrepare = resolve;
  });
  let prepareArrived!: () => void;
  const waitPrepareArrived = new Promise<void>((resolve) => {
    prepareArrived = resolve;
  });
  let releaseSign!: () => void;
  const signHeld = new Promise<void>((resolve) => {
    releaseSign = resolve;
  });
  let signArrived!: () => void;
  const waitSignArrived = new Promise<void>((resolve) => {
    signArrived = resolve;
  });
  try {
    await ctx3.addCookies([{ name: "wizard_fixture", value: "paired", url: fDelayed.origin }]);
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    await ctx3.exposeBinding("wizardFixtureAccount", () => ({
      status: "connected",
      network: "testnet",
      address: fDelayed.prepareInput.controller,
    }));
    await ctx3.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
      signArrived();
      await signHeld;
      const signature = await fDelayed.sign(typed);
      return { status: "success", signature };
    });
    const signingOrigin = "https://signing.fixture.example";
    await ctx3.route(signingOrigin + "/**", async (route) => {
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
    await ctx3.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script type="module">
          import {connect,WindowMessenger} from "/fixture-penpal.mjs";
          const account={status:"connected",network:"testnet",address:${JSON.stringify(fDelayed.prepareInput.controller)}};
          const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
            status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
            signData:async({data})=>window.wizardFixtureSign(data)
          }});
          const remote=await connection.promise; await remote.ready();
        </script>`,
      });
    });

    let view = await fDelayed.prepare();
    view = await fDelayed.send("authorize", { signature: await fDelayed.sign(view.challenge!) });
    await fDelayed.install();
    await fDelayed.mine();
    await fDelayed.send("reconcile", {});

    await page3.route(
      "**/api/web2/publishing-prepare",
      async (route) => {
        const response = await route.fetch();
        prepareArrived();
        await prepareHeld;
        await route.fulfill({ response });
      },
      { times: 1 },
    );

    const heading3 = (name: string) => page3.getByRole("heading", { level: 1, name, exact: true });
    await page3.goto(fDelayed.origin + "/?setup=linux-web2");
    await expect(heading3("Turn on publishing")).toBeVisible({ timeout: 15000 });
    const ownerInput3 = page3.getByLabel("Publishing owner wallet");
    await ownerInput3.fill(delayedNominee);

    const popupPromise = page3.waitForEvent("popup");
    await page3.getByRole("button", { name: "Approve", exact: true }).click();
    await waitPrepareArrived;

    // While publishing-prepare is in flight (server already retained delayedNominee),
    // the owner field is frozen/disabled and cannot be edited.
    await expect(ownerInput3).toBeDisabled();
    await expect(ownerInput3).toHaveValue(delayedNominee);
    expect((await fDelayed.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(delayedNominee);

    // Release publishing-prepare: before signing finishes, the editable input is
    // replaced by the read-only server-retained Owner row.
    releasePrepare();
    const popup = await popupPromise;
    await waitSignArrived;
    await expect(page3.getByLabel("Publishing owner wallet")).toHaveCount(0);
    await expect(page3.getByText("Owner", { exact: true })).toBeVisible();
    await expect(page3.getByText(delayedNominee, { exact: true })).toBeVisible();

    releaseSign();
    if (!popup.isClosed()) await popup.waitForEvent("close");
    await expect(heading3("Your community is live")).toBeVisible({ timeout: 15000 });
    expect((await fDelayed.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(delayedNominee);
  } finally {
    await ctx3.close();
    await fDelayed.close();
    process.chdir(previous);
  }
});
