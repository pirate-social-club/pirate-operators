import { test, expect, type BrowserContext } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";

// The registrar opens on the operator's schedule, and the owner may be alone.
// The page must not offer approval 2 before then, must withdraw it when the
// registrar closes again, and must go on by itself. An approval given just as it
// closes must be kept and used, without another signature.
type Fixture = Awaited<ReturnType<typeof hostedWizardFixture>>;
const SIGNING_ORIGIN = "https://signing.fixture.example";

/** The built signing page in front of a simulated wallet, as in web2-progress. */
async function ownerWallet(context: BrowserContext, f: Fixture) {
  const wallet = { cancel: false, signed: [] as string[] };
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    if (wallet.cancel) return { status: "cancelled" };
    wallet.signed.push((typed as { primaryType: string }).primaryType);
    return { status: "success", signature: await f.sign(typed) };
  });
  await context.route(SIGNING_ORIGIN + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      headers: { "cross-origin-opener-policy": "unsafe-none", "referrer-policy": "strict-origin" },
      body: await readFile("apps/community-wizard/dist/" + file),
    });
  });
  await context.route("https://account.megaeth.com/**", (route) =>
    new URL(route.request().url()).pathname === "/fixture-penpal.mjs"
      ? route.fulfill({ contentType: "text/javascript", body: penpal })
      : route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(SIGNING_ORIGIN)}]}),methods:{
          status:()=>account,connect:async()=>account,signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
        </script>` }));
  return wallet;
}

test("the page waits for a closed registrar and continues without the owner", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ holdRegistration: true, scriptedInstallation: true });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    await context.clock.install();
    let actions = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/api/web2/")) actions += 1;
    });
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const waiting = heading("Waiting for registration to open");
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    const tick = () => context.clock.fastForward(15_000);

    // Approval 1 does not wait for the registrar.
    f.closeRegistrar();
    const prepared = await f.prepare();
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Register your community")).toBeVisible();
    await expect(approve).toBeEnabled();

    // Approval 2 does. The page prepares the installation, then only reads.
    await f.send("authorize", { signature: await f.sign(prepared.challenge) });
    await page.reload();
    await expect(waiting).toBeVisible();
    expect((await f.state()).installPlan).not.toBeNull();
    await expect(page.getByText("Registration is unavailable. This page checks automatically. You can reopen setup later.", { exact: true })).toBeVisible();
    await expect(approve).toHaveCount(0);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail: false }), `wait at ${width}`).toEqual([]);
    }
    actions = 0;
    // A long wait changes guidance, never requests another approval or install.
    await context.clock.fastForward(61_000);
    await expect(page.getByText("Registration is still unavailable. Reopen setup later on this server. Your approval is saved.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
    await page.reload();
    await expect(waiting).toBeVisible();
    expect(actions).toBe(0);
    // From here the page is never loaded again.
    await page.evaluate(() => { (globalThis as { sameDocument?: boolean }).sameDocument = true; });
    // A service without the check is not one that will open soon.
    f.interceptHosted((path, forward) => path === "/readiness"
      ? Promise.resolve(Response.json({ error: "not_found" }, { status: 404 })) : forward());
    await tick();
    await expect(heading("The registration service needs an update")).toBeVisible();
    await expect(page.getByText("Setup can’t register this community until the service is updated. Reopen setup later.")).toBeVisible();
    await expect(approve).toHaveCount(0);
    f.interceptHosted((_path, forward) => forward());
    await tick();
    await expect(waiting).toBeVisible();
    // A lost read keeps the wait.
    await page.route("**/api/web2/state", (route) => route.abort(), { times: 1 });
    await tick();
    await expect(page.getByText("Reconnecting. Your setup is saved.", { exact: true })).toBeVisible();
    await expect(waiting).toBeVisible();
    f.openRegistrar();
    await tick();
    await expect(heading("Install on this server")).toBeVisible();
    await expect(approve).toBeEnabled();
    expect(actions).toBe(0);

    // The operator closes it again while approval 2 is on the page.
    f.closeRegistrar();
    await tick();
    await expect(waiting).toBeVisible();
    await expect(approve).toHaveCount(0);
    f.openRegistrar();
    await tick();
    await expect(heading("Install on this server")).toBeVisible();
    await expect(approve).toBeEnabled();
    expect(actions).toBe(0);
    expect(await page.evaluate(() => (globalThis as { sameDocument?: boolean }).sameDocument)).toBe(true);

    // It closed during the installation. The page registers when it opens.
    f.closeRegistrar();
    await f.install();
    await page.reload();
    await expect(waiting).toBeVisible();
    await tick();
    await expect(waiting).toBeVisible();
    expect(actions).toBe(0);
    expect(f.redeemDeliveries()).toBe(0);
    f.openRegistrar();
    await tick();
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(() => f.redeemDeliveries()).toBe(1);
    await expect(heading("Setup stopped")).toHaveCount(0);
    // The network can confirm after the page times out. Check the existing
    // transaction before another send, even if the owner presses Try again.
    await expect(page.getByText("Waiting for the network to confirm", { exact: true })).toBeVisible();
    await context.clock.setSystemTime((await page.evaluate(() => Date.now())) + 901_000);
    await tick();
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("Registration is still pending. Try again checks the network before resuming the same registration.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
    await f.mine();
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(async () => (await f.state()).enrollmentStep, { timeout: 15_000 }).toBe("registered");
    expect(f.redeemDeliveries()).toBe(1);
    expect(f.broadcasts()).toBe(1);
    // This installation has no publishing service. Registration alone is never live.
    await expect(heading("This server isn’t ready")).toBeVisible();
    await expect(page.getByText("Publishing isn’t set up on this server. Reload after publishing is configured.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

test("an approval given just as the registrar closes is kept and registers without another signature", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ holdRegistration: true, scriptedInstallation: true, signingOrigin: SIGNING_ORIGIN });
  try {
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const wallet = await ownerWallet(context, f);
    await context.clock.install();
    const posts: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST") posts.push(new URL(request.url()).pathname);
    });
    const installs = () => posts.filter((path) => path === "/api/web2/install").length;
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const waiting = heading("Waiting for registration to open");
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    const tick = () => context.clock.fastForward(15_000);
    const clickApprove = async () => {
      const opening = page.waitForEvent("popup");
      await approve.click();
      const popup = await opening;
      if (!popup.isClosed()) await popup.waitForEvent("close");
    };

    const prepared = await f.prepare();
    await f.send("authorize", { signature: await f.sign(prepared.challenge) });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Install on this server")).toBeVisible();

    // An approval the owner did not finish is withdrawn like any other.
    wallet.cancel = true;
    await clickApprove();
    await expect(approve).toBeEnabled();
    f.closeRegistrar();
    await tick();
    await expect(waiting).toBeVisible();
    f.openRegistrar();
    await tick();
    await expect(approve).toBeEnabled();
    expect(installs()).toBe(0);

    // It closes after the click and before the approval reaches the server.
    wallet.cancel = false;
    await page.route("**/api/web2/install", async (route) => {
      f.closeRegistrar();
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort("failed");
    });
    await clickApprove();
    await expect(waiting).toBeVisible();
    const kept = await f.state();
    expect(kept.installationApproved).toBe(true);
    expect(kept.registrationRetryRequired).toBe(false);
    expect(kept.observation?.state).toBe("running");
    expect(f.applies()).toBe(1);
    await tick();
    await expect(waiting).toBeVisible();
    expect(f.redeemDeliveries()).toBe(0);

    f.openRegistrar();
    await tick();
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(() => f.redeemDeliveries()).toBe(1);
    await expect(heading("Setup stopped")).toHaveCount(0);
    await f.mine();
    await expect.poll(async () => (await f.state()).enrollmentStep, { timeout: 15_000 }).toBe("registered");
    expect(wallet.signed).toHaveLength(1);
    expect(installs()).toBe(1);
    expect(f.applies()).toBe(1);
    expect(f.broadcasts()).toBe(1);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
