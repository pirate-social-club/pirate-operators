import { test, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { skipTelegramStep } from "./telegram-step.ts";

// C12: setup waits show only runner-substantiated progress, at phone width,
// and reopening or a second tab only observes. A lost install reply is
// observed (never applied again): a host reading unavailable (the Linux
// adapter's shape) stops after the startup budget, and the scripted fixture's
// slow start shows the starting row. A lost registration request with an
// unavailable host reads status and the host only. Registration and
// funding rows follow recorded operation states; a failed restart leaves a
// plain activation wait. Every Wizard POST is traced per tab with its status,
// beside the host's applies and the service's deliveries and broadcasts.
test("setup waits show recorded progress; reopen and a second tab only observe", async ({ page, context }, info) => {
  test.setTimeout(240000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  let restartPlan: { planId: string; planDigest: string; installationId: string } | null = null;
  let restarts = 0;
  let releaseRestart = () => {};
  const restartHeld = new Promise<void>((resolve) => (releaseRestart = resolve));
  const f = await hostedWizardFixture({
    holdRegistration: true,
    publishing: true,
    signingOrigin,
    scriptedInstallation: true,
    fundedEnrollment: true,
    // The first restart fails after the grant is attached; the second is
    // held so the activation wait can be seen, then succeeds.
    activatePublishing: async () => {
      restarts++;
      if (restarts === 1) throw new Error("fixture restart failed");
      await restartHeld;
      return { ...restartPlan!, state: "running" as const };
    },
  });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
    // Controlled normal SDK iframe transport. No passkey/account emulator.
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    let cancel = false, changeAfterSign = false, accountChanged = false;
    await context.exposeBinding("wizardFixtureAccount",()=>({status:"connected",network:"testnet",address:accountChanged?f.nominatedOwner:f.prepareInput.controller}));
    const signedTypes: string[] = [];
    await context.exposeBinding("wizardFixtureSign", async (_,typed: unknown) => {
      const data = typed as { primaryType: string };
      signedTypes.push(data.primaryType);
      if (cancel) { cancel = false; return { status: "cancelled" }; }
      const signature=await f.sign(typed);
      if(changeAfterSign){changeAfterSign=false;accountChanged=true;}
      return { status: "success", signature };
    });
    await context.route(signingOrigin+"/**",async route=>{
      const path=new URL(route.request().url()).pathname;
      const file=path==="/operator-signing"?"moss-signing.html":path.slice(1);
      if(!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))return route.fulfill({status:404});
      await route.fulfill({contentType:file.endsWith(".html")?"text/html":file.endsWith(".css")?"text/css":"text/javascript",headers:{
        "referrer-policy":"strict-origin","x-content-type-options":"nosniff","cache-control":"no-store","x-frame-options":"DENY","cross-origin-opener-policy":"unsafe-none",
        "content-security-policy":"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://*.megaeth.com; frame-src https://*.megaeth.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "permissions-policy":'publickey-credentials-get=(self "https://account.megaeth.com"), publickey-credentials-create=(self "https://account.megaeth.com")',
      },body:await readFile("apps/community-wizard/dist/"+file)});
    });
    const initiateWindow=async(label:string)=>{
      const opening=page.waitForEvent("popup");
      await page.getByRole("button",{name:label,exact:true}).click();
      const popup=await opening;
      // The initiating Wizard action starts native MOSS directly. Both success
      // and native cancellation return through the same owned-window close.
      if(!popup.isClosed())await popup.waitForEvent("close");
    };
    await context.route("https://account.megaeth.com/**", async (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs") {
        await route.fulfill({ contentType: "text/javascript", body: penpal });
        return;
      }
      await route.fulfill({ contentType: "text/html", body: `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const account={status:"connected",network:"testnet",address:${JSON.stringify(f.prepareInput.controller)}};
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
        </script>` });
    });
    type Entry = { tab: string; action: string; status: number; code?: string };
    const trace: Entry[] = [];
    const inFlightByTab: Record<string, Set<object>> = {};
    const watch = (p: Page, tab: string) => {
      const inFlight = (inFlightByTab[tab] = new Set<object>());
      p.on("framenavigated", (frame) => {
        if (frame === p.mainFrame()) inFlight.clear();
      });
      p.on("request", (req) => {
        if (new URL(req.url()).pathname.startsWith("/api/web2/")) inFlight.add(req);
      });
      p.on("requestfinished", (req) => {
        inFlight.delete(req);
      });
      p.on("requestfailed", (req) => {
        inFlight.delete(req);
      });
      p.on("response", async (r) => {
        const url = new URL(r.url());
        if (!url.pathname.startsWith("/api/web2/") || r.request().method() !== "POST") return;
        // Record the status at once; the error code follows from the body.
        const entry: Entry = { tab, action: url.pathname.slice("/api/web2/".length), status: r.status() };
        trace.push(entry);
        const body = (await r.json().catch(() => ({}))) as { code?: string };
        if (body.code) entry.code = body.code;
      });
    };
    const advancePastStartupBudget = async (pages: Page[], tabs: string[]) => {
      // Wait for all /api/web2/* requests (including observations and conflict state refreshes)
      // in the current documents to settle before advancing wall time past the 330s budget.
      await expect.poll(() => tabs.every((t) => (inFlightByTab[t]?.size ?? 0) === 0), { timeout: 15000 }).toBe(true);
      const now = await pages[0]!.evaluate(() => Date.now());
      await context.clock.setSystemTime(now + 331_000);
      await context.clock.fastForward(3_500);
    };
    const count = (action: string, status?: number, tab?: string) =>
      trace.filter((t) => t.action === action && (status === undefined || t.status === status) && (tab === undefined || t.tab === tab)).length;
    // Waits are checked at phone width; approvals run at desktop width here.
    // Step-page layout at both widths is checked in web2.browser.ts.
    const phone = { width: 390, height: 844 };
    const desktop = { width: 1280, height: 800 };
    watch(page, "A");
    const heading = (p: Page, name: string) => p.getByRole("heading", { level: 1, name, exact: true });
    const rows = (p: Page) =>
      p.locator('section[aria-busy="true"] ol > li').evaluateAll((items) =>
        items.map((li) => `${li.getAttribute("aria-current") ? "now" : li.querySelector(".text-success") ? "done" : "todo"} ${li.querySelector("[data-wait-step]")!.textContent!.trim()}`),
      );
    const shot = (p: Page, name: string) => p.screenshot({ path: info.outputPath(`installed-${name}.png`) });
    const stopped = (p: Page) => p.locator("[data-reason]").count();
    // Fake timers with natural flow, so the startup budget can be passed.
    await context.clock.install();
    await page.goto(f.origin + "/?setup=linux-web2");

    await expect(heading(page, "Register your community")).toBeVisible();
    await page.setViewportSize(desktop);
    // Both signatures reach the server but the browser loses their replies.
    // Only the saved approval can advance setup.
    const approveWithLostReply = async (action: "authorize" | "publishing-authorize") => {
      const path = "/api/web2/" + action;
      await page.route("**" + path, async (route) => {
        expect((await route.fetch()).ok()).toBe(true);
        await route.abort("failed");
      }, { times: 1 });
      const lost = page.waitForEvent("requestfailed", req => new URL(req.url()).pathname === path);
      await initiateWindow("Approve");
      await lost;
    };
    await approveWithLostReply("authorize");
    await expect(heading(page, "Install on this server")).toBeVisible();
    const before = f.broadcasts();
    const recipients = (await f.state()).recipients.length;
    expect(recipients).toBeGreaterThan(0);

    // The host applies but the reply is lost, and the app is slow to start.
    f.loseNextApplyReply();
    await initiateWindow("Approve");
    await expect(heading(page, "Setup stopped")).toBeVisible();
    expect(f.applies()).toBe(1);
    expect((await f.state()).installationUnconfirmed).toBe(true);
    const reason = (p: Page) => p.locator("[data-reason]").getAttribute("data-reason", { timeout: 1000 }).catch(() => null);
    const post = (p: Page, action: string) =>
      p.evaluate(async (action) => {
        const state = await (await fetch("/api/web2/state", { cache: "no-store" })).json();
        const reply = await fetch("/api/web2/" + action, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Wizard-Token": state.csrf },
          body: JSON.stringify({ revision: state.view.revision }),
        });
        return reply.status;
      }, action);

    // The Linux adapter reports prepared, running or unavailable, never
    // starting, and its read failures arrive as HTTP 200 unavailable. A
    // reopen observes that host as a plain wait within the startup budget,
    // then stops; nothing is applied again.
    f.reportInstallationUnavailable(true);
    await page.setViewportSize(phone);
    await page.reload();
    await expect(heading(page, "Installing your community")).toBeVisible();
    await expect.poll(() => count("installation-observe", 200)).toBeGreaterThanOrEqual(2);
    expect(await page.locator('section[aria-busy="true"] ol').count()).toBe(0);
    await shot(page, "installing-unavailable");
    await advancePastStartupBudget([page], ["A"]);
    await expect.poll(() => reason(page), { timeout: 15000 }).toBe("Install was not confirmed.");
    const observedAtStop = count("installation-observe");
    await page.waitForTimeout(4000);
    expect(count("installation-observe")).toBe(observedAtStop);
    expect(f.applies()).toBe(1);
    expect(count("install")).toBe(1);

    // Fixture-only stage: the scripted host reports starting, which the Linux
    // adapter never does. Try again observes again (no install is sent).
    f.reportInstallationUnavailable(false);
    f.startSlowly(8);
    // The foreground registration's own request will be lost before delivery.
    f.loseRedeemBeforeDelivery(1);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(heading(page, "Installing your community")).toBeVisible();
    await expect.poll(() => rows(page)).toEqual(["done Setting up the app", "now Starting it"]);
    await shot(page, "installing-starting-fixture");
    // A second tab sees the same recorded progress and also only observes.
    const b = await context.newPage();
    await b.setViewportSize(phone);
    watch(b, "B");
    await b.goto(f.origin + "/?setup=linux-web2");
    await expect.poll(() => rows(b)).toEqual(["done Setting up the app", "now Starting it"]);
    expect(f.applies()).toBe(1);
    expect(count("install")).toBe(1);

    // Once running is recorded, one foreground registration is sent with its
    // marker stored first. Its request is lost, so both tabs read status only
    // and stop; nothing reaches the service.
    await expect.poll(() => reason(page), { timeout: 60000 }).toBe("Registration was not confirmed.");
    await b.reload();
    await expect.poll(() => reason(b), { timeout: 15000 }).toBe("Registration was not confirmed.");
    expect(f.redeemDeliveries()).toBe(0);
    expect(f.broadcasts()).toBe(before);

    // A host status read then records the host unavailable. Reopening reads
    // registration status and the host only, never install, redeem or
    // re-apply, and stops once the startup budget has passed.
    f.reportInstallationUnavailable(true);
    expect(await post(page, "installation-observe")).toBe(200);
    const marked = await f.state();
    expect([marked.observation?.state, marked.registrationRetryRequired]).toEqual(["unavailable", true]);
    const registrationReads = count("registration-status");
    const observesA = count("installation-observe", 200, "A");
    const observesB = count("installation-observe", 200, "B");
    await page.reload();
    await b.reload();
    await expect(heading(page, "Registering your community")).toBeVisible();
    await expect(heading(b, "Registering your community")).toBeVisible();
    await expect.poll(() => count("registration-status")).toBeGreaterThanOrEqual(registrationReads + 2);
    await expect.poll(
      () => count("installation-observe", 200, "A") >= observesA + 1 && count("installation-observe", 200, "B") >= observesB + 1,
      { timeout: 15000 },
    ).toBe(true);
    await advancePastStartupBudget([page, b], ["A", "B"]);
    await expect.poll(() => reason(page), { timeout: 15000 }).toBe("Your community is not running on this server.");
    await expect.poll(() => reason(b), { timeout: 15000 }).toBe("Your community is not running on this server.");
    expect(count("install")).toBe(1);
    expect(count("redeem")).toBe(0);
    expect(f.applies()).toBe(1);
    expect(f.redeemDeliveries()).toBe(0);

    // The host is back. Try again observes it running, then stops for the
    // explicit registration retry; only that Try again sends it, once.
    f.reportInstallationUnavailable(false);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => reason(page), { timeout: 15000 }).toBe("Registration was not confirmed.");
    expect(f.redeemDeliveries()).toBe(0);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(() => f.redeemDeliveries()).toBe(1);
    await expect.poll(() => f.broadcasts()).toBe(before + 1);
    await b.reload();
    await expect(heading(page, "Registering your community")).toBeVisible();
    await expect(heading(b, "Registering your community")).toBeVisible({ timeout: 15000 });
    const confirming = ["done Recording your community", "now Waiting for the network to confirm", "todo Topping up network fees"];
    await expect.poll(() => rows(page)).toEqual(confirming);
    await expect.poll(() => rows(b)).toEqual(confirming);
    await shot(page, "registering-confirming");
    await b.reload();
    await expect.poll(() => rows(b)).toEqual(confirming);
    expect(f.redeemDeliveries()).toBe(1);
    await expect.poll(() => count("redeem")).toBe(1);
    expect(f.applies()).toBe(1);

    // Mining confirms the registration; one top-up request funds every
    // recipient, sent by one tab only.
    await f.mine();
    await expect.poll(() => f.broadcasts(), { timeout: 15000 }).toBe(before + 1 + recipients);
    const funding = ["done Recording your community", "done Waiting for the network to confirm", "now Topping up network fees"];
    await expect.poll(() => rows(page)).toEqual(funding);
    await expect.poll(() => rows(b)).toEqual(funding);
    await shot(page, "registering-funding");
    await expect.poll(() => count("topup", 200)).toBe(1);
    expect(await stopped(page)).toBe(0);
    expect(await stopped(b)).toBe(0);
    await b.close();
    await f.mine();
    await page.setViewportSize(desktop);
    await expect(heading(page, "Turn on publishing")).toBeVisible({ timeout: 15000 });
    expect(f.broadcasts()).toBe(before + 1 + recipients);

    // Activation: the attach succeeds and the restart fails, so setup stops
    // with the grant attached. A reopen resumes the local restart once (no
    // new attach), shown as a plain wait: no runner fact separates its steps.
    const plan = (await f.state()).installPlan!;
    restartPlan = { planId: plan.planId, planDigest: plan.planDigest, installationId: plan.installationId };
    await approveWithLostReply("publishing-authorize");
    await expect(heading(page, "Setup stopped")).toBeVisible();
    const publishing = (await f.state()).publishing!;
    expect([publishing.grantAttached, publishing.activationPending]).toEqual([true, true]);
    await page.setViewportSize(phone);
    await page.reload();
    await expect(heading(page, "Turning on publishing")).toBeVisible();
    expect(await page.locator('section[aria-busy="true"] ol').count()).toBe(0);
    await expect(page.getByRole("link", { name: "Open community" })).toHaveCount(0);
    await expect(page.getByText("Publishing access is saved. Waiting for your community to restart.")).toBeVisible();
    await shot(page, "activating");
    releaseRestart();
    await skipTelegramStep(page);
    await expect(heading(page, "Check your community")).toBeVisible({ timeout: 15000 });
    await expect.poll(() => count("publishing-attach")).toBe(1);
    await expect.poll(() => count("publishing-reconcile")).toBe(1);
    expect(restarts).toBe(2);
    expect(signedTypes).toEqual(["HostedEnrollment", "InstallationPlan", "OwnerPublishingAuthorization"]);
    await expect(heading(page, "Your community is live")).toHaveCount(0);
    await expect(page.getByText("Setup can’t confirm the permanent site is running. Open this address in a private window to check visitor access, then sign in with the wallet you used for setup.")).toBeVisible();
    await page.reload();
    await expect(heading(page, "Check your community")).toBeVisible();
    await expect(heading(page, "Your community is live")).toHaveCount(0);
    const site = (await f.state()).selection!.origin;
    const open = page.getByRole("link", { name: "Open community" });
    await expect(open).toHaveAttribute("href", site);
    await page.route(site + "/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Fixture community</h1>" }));
    await open.click();
    await expect(page).toHaveURL(site + "/");
    await expect(heading(page, "Fixture community")).toBeVisible();

    // Totals across both tabs.
    const summary = {
      applies: f.applies(),
      redeemDeliveries: f.redeemDeliveries(),
      broadcasts: f.broadcasts() - before,
      recipients,
      posts: Object.fromEntries(
        [...new Set(trace.map((t) => `${t.tab} ${t.action} ${t.status}${t.code ? " " + t.code : ""}`))].map((k) => [
          k,
          trace.filter((t) => `${t.tab} ${t.action} ${t.status}${t.code ? " " + t.code : ""}` === k).length,
        ]),
      ),
    };
    console.log("C12-TRACE " + JSON.stringify(summary));
    await info.attach("c12-trace.json", { body: JSON.stringify({ summary, trace }, null, 2), contentType: "application/json" });
    expect(summary.applies).toBe(1);
    expect(summary.redeemDeliveries).toBe(1);
    expect(summary.broadcasts).toBe(1 + recipients);
    expect(count("install")).toBe(1);
    expect(count("install", 200)).toBe(0);
    expect(count("redeem")).toBe(1);
    expect(count("installation-status")).toBe(0);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});
