import { test, expect, type Page } from "@playwright/test";
import { hashJson } from "../../../packages/community/common.ts";
import type { OwnerBudgetGrant } from "../../../packages/release/owner-grant.ts";
import { fileURLToPath } from "node:url";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bindWizardBrowser } from "../../../harness/wizard-driver-browser.ts";
import { runWizardDriverFlow } from "../../../harness/wizard-driver-flow.ts";
import type { DriverEvent } from "../../../harness/wizard-driver-protocol.ts";
import { publishingHandoff } from "./publishing-handoff.ts";
import { batchFor } from "../../../test/fixtures/launch-approval4.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { skipTelegramStep } from "./telegram-step.ts";
import { openSettings, settingsRow } from "./web2-live.ts";

// Under D1 the fresh-install publishing approval has no editable owner field:
// the connected controller wallet is always used as the publishing owner.
async function driveToPublishApproval(
  page: import("@playwright/test").Page,
  context: import("@playwright/test").BrowserContext,
  f: Awaited<ReturnType<typeof hostedWizardFixture>>,
  onSign?: (typed: unknown) => Promise<void>,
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
    await onSign?.(typed);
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

/** Prepares approval 3 as another tab would, and opens the page on it. */
async function openPrepared(page: Page, f: Awaited<ReturnType<typeof hostedWizardFixture>>) {
  await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
  await page.reload();
}

/** Opens Details, which starts closed, and reads every limit and date. */
async function expectTerms(page: Page, grant: OwnerBudgetGrant) {
  const details = page.locator("main details");
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) await details.locator("summary").click();
  const instant = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
  await expect(page.locator("main dt")).toHaveText([
    "Owner", "Publisher", "Starts", "Ends", "Songs",
    "Storage", "Uploads", "Song checks", "Post fees",
  ]);
  const values = page.locator("main dd");
  await expect(values.first()).toBeVisible();
  await expect(values).toHaveText([
    grant.ownerWallet, "This server", instant(grant.validFrom), instant(grant.expiresAt),
    "3", "0.0625 GiB", "15", "12", "0.009007199254740993 ETH",
  ]);
  await expect(values.nth(5)).toHaveAttribute("title", "67108864 bytes");
  await expect(values.nth(5)).toHaveAttribute("aria-label", "0.0625 GiB (67108864 bytes)");
  await expect(values.nth(8)).toHaveAttribute("title", "9007199254740993 wei");
  await expect(values.nth(8)).toHaveAttribute("aria-label", "0.009007199254740993 ETH (9007199254740993 wei)");
}

test("fresh-install publishing approval omits editable owner input and binds connected controller wallet", async ({
  browser,
}) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));

  const fDefault = await hostedWizardFixture({
    publishing: true,
    grantPostFeeWei: "9007199254740993",
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx = await browser.newContext({ timezoneId: "Asia/Tbilisi" });
  const page = await ctx.newPage();
  const prepareBodies: Array<{ ownerWallet?: string }> = [];
  const authorizations: unknown[] = [];
  const signed: unknown[] = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().endsWith("/api/web2/publishing-authorize"))
      authorizations.push(req.postDataJSON());
    if (req.method() === "POST" && new URL(req.url()).pathname === "/api/web2/publishing-prepare") {
      prepareBodies.push(JSON.parse(req.postData() ?? "{}") as { ownerWallet?: string });
    }
  });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, ctx, fDefault, async typed => {
      signed.push(typed);
      await held;
    });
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

    // Everything the owner can read here comes from a plain read. Opening the
    // page twice has prepared nothing and opened no window.
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await expect(approve).toBeEnabled();
    await expect(page.locator("main details")).not.toHaveAttribute("open", "");
    const offered = await fDefault.state();
    expect(offered.publishing).toBeNull();
    const terms = offered.publishingTerms!;
    await expectTerms(page, terms);
    for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail })).toEqual([]);
    }
    expect(prepareBodies).toHaveLength(0);
    expect(ctx.pages()).toHaveLength(1);

    // One press reserves the window and fixes the limits. Until the server has
    // answered, the window holds no request.
    let unblock!: () => void;
    const waiting = new Promise<void>(resolve => { unblock = resolve; });
    await page.route("**/api/web2/publishing-prepare", async route => {
      const response = await route.fetch();
      await waiting;
      await route.fulfill({ response });
    }, { times: 1 });
    const signing = initiateWindow("Approve");
    await expect.poll(async () => Boolean((await fDefault.state()).publishing)).toBe(true);
    expect(ctx.pages().at(-1)!.url()).toBe("about:blank");
    expect(signed).toHaveLength(0);
    unblock();
    await expect.poll(() => signed.length).toBe(1);
    const reviewed = await fDefault.state();
    expect(reviewed.publishing!.selection.grant).toEqual(terms);
    expect(reviewed.publishingTerms).toBeUndefined();
    expect(reviewed.publishing!.typedData.message).toMatchObject({
      validFrom: String(terms.validFrom), expiresAt: String(terms.expiresAt),
    });
    await expectTerms(page, terms);
    expect(signed).toEqual([reviewed.publishing!.typedData]);
    expect(authorizations).toHaveLength(0);
    expect(prepareBodies).toHaveLength(1);
    release();
    await signing;
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15000 });
    expect(prepareBodies).toHaveLength(1);
    expect(authorizations).toEqual([expect.objectContaining({
      revision: reviewed.revision, requestDigest: reviewed.publishing!.requestDigest, reviewed: true,
    })]);
    expect((await fDefault.state()).publishing).toMatchObject({
      selection: reviewed.publishing!.selection, authorization: reviewed.publishing!.authorization,
      typedData: reviewed.publishing!.typedData, live: true, authorized: true,
    });
    expect(prepareBodies[0]!.ownerWallet?.toLowerCase()).toBe(fDefault.prepareInput.controller.toLowerCase());
    expect((await fDefault.state()).publishing?.authorization.ownerWallet.toLowerCase()).toBe(
      fDefault.prepareInput.controller.toLowerCase(),
    );
  } finally {
    release();
    await ctx.close();
    await fDefault.close();
    process.chdir(previous);
  }
});

for (const change of ["revision", "limits", "expiry", "invalid grant", "wrong window", "during MOSS"] as const) {
  test(`Approval 3 refuses a changed preparation (${change})`, async ({ page, context }) => {
    test.setTimeout(180000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const f = await hostedWizardFixture({
      publishing: true,
      grantPostFeeWei: "9007199254740993",
      signingOrigin: "https://signing.fixture.example",
      scriptedInstallation: true,
    });
    try {
      const { heading } = await driveToPublishApproval(page, context, f, async () => {
        if (change === "during MOSS") {
          await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
        }
      });
      const approve = page.getByRole("button", { name: "Approve", exact: true });
      const popups: Page[] = [];
      let navigations = 0;
      let posts = 0;
      page.on("popup", popup => popups.push(popup));
      context.on("request", req => {
        if (req.isNavigationRequest() && new URL(req.url()).pathname === "/operator-signing") navigations++;
      });
      page.on("request", req => {
        if (req.method() === "POST" && req.url().endsWith("/api/web2/publishing-authorize")) posts++;
      });
      await openPrepared(page, f);
      await expect(approve).toBeEnabled();
      const reviewed = await f.state();
      await expectTerms(page, reviewed.publishing!.selection.grant);
      expect(reviewed.publishing?.authorized).toBe(false);
      expect(popups).toHaveLength(0);

      if (change === "revision") {
        // Another tab re-prepares even the same grant. The old review cannot sign.
        const refreshed = await f.send("publishing-prepare", {
          ownerWallet: f.prepareInput.controller, rolesReviewed: true,
        });
        expect(refreshed.revision).toBeGreaterThan(reviewed.revision);
        expect(refreshed.publishing).toEqual(reviewed.publishing);
      } else if (change === "expiry") {
        await page.clock.setFixedTime(reviewed.publishing!.authorization.expiresAt * 1000);
      } else if (change !== "during MOSS") {
        await page.route("**/api/web2/state", async route => {
          const response = await route.fetch();
          const body = await response.json();
          const pub = body.view.publishing;
          if (change === "wrong window") {
            pub.typedData.message.expiresAt = String(pub.authorization.expiresAt + 1);
            pub.requestDigest = hashJson(pub.typedData);
          } else {
            pub.selection.grant.limits.songs = 4;
            if (change === "limits") {
              // The native request digest does not cover a limits-only replacement.
              const { sha256: _old, ...grant } = pub.selection.grant;
              pub.selection.grant.sha256 = hashJson(grant);
            }
          }
          await route.fulfill({ response, json: body });
        }, { times: 1 });
      }
      if (change === "revision" || change === "limits" || change === "during MOSS") {
        await approve.click();
        await expect(heading("Setup stopped")).toBeVisible();
      } else {
        if (change !== "expiry") await page.reload();
        await expect(heading(change === "expiry" ? "Publishing has expired" : "Couldn’t check publishing")).toBeVisible();
        await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
        await expect(approve).toHaveCount(0);
      }
      await expect(page.getByText("Songs", { exact: true })).toHaveCount(0);
      expect(navigations).toBe(change === "during MOSS" ? 1 : 0);
      if (change === "revision" || change === "limits" || change === "during MOSS") {
        expect(popups).toHaveLength(1);
        await expect.poll(() => popups[0]!.isClosed()).toBe(true);
        if (change !== "during MOSS") expect(popups[0]!.url()).toBe("about:blank");
      } else expect(popups).toHaveLength(0);
      expect(posts).toBe(0);
      expect((await f.state()).publishing?.authorized).toBe(false);
    } finally {
      await f.close();
      process.chdir(previous);
    }
  });
}

test("two tabs on Approval 3 prepare one thing and ask for one signature each", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, grantPostFeeWei: "9007199254740993",
    signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const signed: unknown[] = [];
    const { heading } = await driveToPublishApproval(page, context, f, async (typed) => { signed.push(typed); });
    const other = await context.newPage();
    await other.goto(f.origin + "/?setup=linux-web2");
    const approve = (tab: Page) => tab.getByRole("button", { name: "Approve", exact: true });
    await expect(approve(other)).toBeEnabled();
    expect((await f.state()).publishing).toBeNull();
    const { publishingTerms: terms, revision } = await f.state();

    // Both read the page before either pressed. This tab's request to prepare
    // arrives after the other tab's was saved.
    const replies: number[] = [];
    await page.route("**/api/web2/publishing-prepare", async (route) => {
      await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
      const response = await route.fetch();
      replies.push(response.status());
      await route.fulfill({ response });
    });
    const authorized = page.waitForResponse("**/api/web2/publishing-authorize");
    await approve(page).click();
    expect((await authorized).status()).toBe(200);
    expect(replies).toEqual([409]);
    const saved = await f.state();
    expect(saved.revision).toBeGreaterThan(revision);
    expect(saved.publishing).toMatchObject({ authorized: true, selection: { grant: terms } });
    expect(signed).toEqual([saved.publishing!.typedData]);
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15_000 });

    // The tab left behind moves on without asking for a second signature.
    const posts: string[] = [];
    other.on("request", (request) => { if (request.method() === "POST") posts.push(new URL(request.url()).pathname); });
    await approve(other).click();
    await expect(approve(other)).toHaveCount(0, { timeout: 15_000 });
    await expect(other.getByRole("heading", { level: 1, name: "Setup stopped" })).toHaveCount(0);
    expect(posts.filter((path) => path.includes("publishing-"))).toEqual([]);
    expect(signed).toHaveLength(1);
    expect(f.attachmentEffects()).toBe(1);
  } finally {
    await f.close();
    process.chdir(previous);
  }
});

for (const change of ["delivered again", "prepared differently", "blocked window"] as const) {
  test(`one press on Approval 3 signs only the terms on the page (${change})`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const f = await hostedWizardFixture({ publishing: true, grantPostFeeWei: "9007199254740993",
      signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
    try {
      const signed: unknown[] = [];
      const { heading } = await driveToPublishApproval(page, context, f, async (typed) => { signed.push(typed); });
      const approve = page.getByRole("button", { name: "Approve", exact: true });
      await expect(approve).toBeEnabled();
      const posts: string[] = [];
      let navigations = 0;
      page.on("request", (request) => {
        if (request.method() === "POST") posts.push(new URL(request.url()).pathname.split("/").pop()!);
      });
      context.on("request", (request) => {
        if (request.isNavigationRequest() && new URL(request.url()).pathname === "/operator-signing") navigations++;
      });
      const raised = (grant: OwnerBudgetGrant) => {
        grant.limits.songs = 4;
        const { sha256: _old, ...unsigned } = grant;
        grant.sha256 = hashJson(unsigned);
      };
      if (change === "blocked window") await page.evaluate(() => { window.open = () => null; });
      else await page.route(change === "delivered again" ? "**/api/web2/state" : "**/api/web2/publishing-prepare", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        const view = body.view;
        raised(change === "delivered again" ? view.publishingTerms : view.publishing.selection.grant);
        await route.fulfill({ response, json: body });
      }, { times: 1 });
      await approve.click();
      if (change === "blocked window") {
        await expect(page.getByText("Allow pop-ups for this page, then approve again.", { exact: true })).toBeVisible();
        await expect(approve).toBeEnabled();
      } else await expect(heading("Setup stopped")).toBeVisible();
      expect(posts).toEqual(change === "prepared differently" ? ["publishing-prepare"] : []);
      expect(navigations).toBe(0);
      expect(signed).toEqual([]);
      expect(context.pages()).toHaveLength(1);
      const { publishing } = await f.state();
      if (change === "prepared differently") expect(publishing?.authorized).toBe(false);
      else expect(publishing).toBeNull();
    } finally {
      await f.close();
      process.chdir(previous);
    }
  });
}

for (const outcome of ["preparation fails", "preparation is saved", "reply is lost", "another tab stops", "another tab finishes"] as const) {
  test(`closing the wallet window on Approval 3 never strands the page (${outcome})`, async ({ page, context }) => {
    test.setTimeout(180_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const f = await hostedWizardFixture({ publishing: true, grantPostFeeWei: "9007199254740993",
      signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
    const release = barrier(), sent = barrier();
    try {
      const signed: unknown[] = [];
      await driveToPublishApproval(page, context, f, async (typed) => { signed.push(typed); });
      const approve = (tab: Page) => tab.getByRole("button", { name: "Approve", exact: true });
      await expect(approve(page)).toBeEnabled();
      const elsewhere = outcome.startsWith("another tab");
      const other = elsewhere ? await context.newPage() : undefined;
      if (other) {
        await other.goto(f.origin + "/?setup=linux-web2");
        await expect(approve(other)).toBeEnabled();
      }
      const prepares: string[] = [];
      page.on("request", (request) => {
        if (new URL(request.url()).pathname.endsWith("/publishing-prepare")) prepares.push(request.method());
      });
      // The server answers "busy" for as long as somebody's preparation runs.
      let running = elsewhere, dropped = 0;
      await page.route("**/api/web2/state", async (route) => {
        if (dropped-- > 0) return route.abort();
        const response = await route.fetch();
        const body = await response.json();
        if (running) body.view.busy = true;
        sent.resolve();
        await route.fulfill({ response, json: body });
      });
      if (!elsewhere) await page.route("**/api/web2/publishing-prepare", async (route) => {
        running = true;
        sent.resolve();
        await release.promise;
        if (outcome === "reply is lost") {
          // Saved, but the page never hears it, and the next read fails too.
          await route.fetch();
          dropped = 1;
          await route.abort();
          setTimeout(() => { running = false; }, 1_500);
          return;
        }
        running = false;
        if (outcome === "preparation fails") return route.fulfill({ status: 503, json: { error: "managed_inputs_unavailable" } });
        await route.fulfill({ response: await route.fetch() });
      });
      const opening = page.waitForEvent("popup");
      await approve(page).click();
      const popup = await opening;
      if (elsewhere) await sent.promise;
      else await expect.poll(() => prepares.length).toBe(1);
      await popup.close();
      // The page notices a closed window within 100 ms.
      await page.waitForTimeout(500);
      await expect(page.getByRole("heading", { name: "Installing your community" })).toHaveCount(0);
      // Another press waits for the first one.
      await page.evaluate(() => {
        for (const button of document.querySelectorAll("button")) if (button.textContent?.includes("Approve")) button.click();
      });
      expect(context.pages()).toHaveLength(elsewhere ? 2 : 1);
      if (outcome === "another tab finishes") {
        const authorized = other!.waitForResponse("**/api/web2/publishing-authorize");
        await approve(other!).click();
        expect((await authorized).status()).toBe(200);
      }
      running = elsewhere ? false : running;
      release.resolve();
      if (outcome === "another tab finishes") {
        await expect(approve(page)).toHaveCount(0, { timeout: 15_000 });
        await expect(page.getByRole("heading", { level: 1, name: "Setup stopped" })).toHaveCount(0);
        expect(signed).toHaveLength(1);
      } else {
        await expect(page.getByText("Approval didn’t finish.", { exact: true })).toBeVisible({ timeout: 15_000 });
        await expect(approve(page)).toBeEnabled();
        expect(signed).toEqual([]);
      }
      if (outcome === "reply is lost") {
        // What was saved is used, not prepared again.
        const authorized = page.waitForResponse("**/api/web2/publishing-authorize");
        await approve(page).click();
        expect((await authorized).status()).toBe(200);
        expect(signed).toHaveLength(1);
      }
      expect(prepares).toHaveLength(elsewhere ? 0 : 1);
    } finally {
      release.resolve();
      // The page keeps reading its state until the end.
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await f.close();
      process.chdir(previous);
    }
  });
}

test("a publishing step that never gets further is asked for six times, then stops with Try again", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, context, f);
    // The server answers with its state, without having done anything.
    let asked = 0, stuck = true;
    await page.route(/\/api\/web2\/publishing-(attach|reconcile)$/, async (route) => {
      asked++;
      if (!stuck) return route.continue();
      await route.fulfill({ response: await context.request.get(f.origin + "/api/web2/state") });
    });
    await initiateWindow("Approve");
    await expect.poll(() => asked, { timeout: 15_000 }).toBeGreaterThan(1);
    await expect(heading("Setup stopped")).toHaveCount(0);
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("This step didn’t finish.").first()).toBeVisible();
    expect(asked).toBe(6);
    // It stays stopped until the owner asks.
    await page.waitForTimeout(4_000);
    expect(asked).toBe(6);
    expect((await f.state()).publishing?.attached).toBe(false);

    stuck = false;
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect.poll(async () => (await f.state()).publishing?.attached, { timeout: 20_000 }).toBe(true);
    await expect(heading("Setup stopped")).toHaveCount(0);
    expect(asked).toBeGreaterThan(6);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("Approval 4 says under Details who decides dance results, and until when", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, context, f);
    await initiateWindow("Approve");
    await expect.poll(async () => (await f.state()).publishing?.live && (await f.state()).publishing?.attached, { timeout: 20_000 }).toBe(true);

    // This fixture has no Dance contract. The state carries a really encoded batch instead.
    const { selection } = await f.state();
    const controller = selection!.controller.toLowerCase() as `0x${string}`;
    const batch = batchFor({ controller, from: 1_800_000_000n });
    await page.route("**/api/web2/state", async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.view.activation = { required: true, prepared: true, requestDigest: hashJson(batch), batch, transactionHash: null,
        confirmedOnChain: false, pending: false, waitingForSafeBlock: false, live: false, expiresAtSeconds: null, restartElapsedMs: null };
      await route.fulfill({ response, json: body });
    });
    await page.route("**/api/web2/activation-reconcile", (route) => route.fulfill({
      status: 409, json: { code: "web2_activation_transaction_required", error: "" },
    }));
    await page.reload();
    await expect(heading("Turn on Study, Karaoke and Dance")).toBeVisible({ timeout: 15_000 });
    const details = page.locator("main details");
    await expect(details).not.toHaveAttribute("open", "");
    await expect(page.getByText("Dance results decided by")).toBeHidden();
    await details.locator("summary").click();
    await expect(details.locator("dt")).toHaveText(["Dance results decided by", "Starts", "Ends"]);
    await expect(details.locator("dd")).toHaveText(["Your wallet", "2027-01-15 08:00:00 UTC", "2027-01-15 09:00:00 UTC"]);
    await expect(details.locator("dd").first()).toHaveAttribute("title", controller);
    for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail }), `activate-details at ${width}`).toEqual([]);
    }
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("Approval 4 is offered only while the chain has none, and one that took effect is never asked again", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, context, f);
    await initiateWindow("Approve");
    await expect.poll(async () => (await f.state()).publishing?.live && (await f.state()).publishing?.attached, { timeout: 20_000 }).toBe(true);

    // This fixture has no Dance contract, so approval 4 and the chain's answer
    // are scripted here. The server's own look has its tests in wizard-durability-w1.
    const { selection } = await f.state();
    const batch = batchFor({ controller: selection!.controller.toLowerCase() as `0x${string}`, from: 1_800_000_000n });
    let prepared = false, active = false, finished = false;
    const asked: string[] = [];
    const answer = async () => {
      const body = await (await context.request.get(f.origin + "/api/web2/state")).json();
      body.view.activation = { required: true, prepared, requestDigest: prepared ? hashJson(batch) : null,
        batch: prepared ? batch : null, transactionHash: finished ? "0x" + "a".repeat(64) : null,
        confirmedOnChain: finished, pending: false, waitingForSafeBlock: false, live: finished,
        expiresAtSeconds: null, restartElapsedMs: null };
      return body;
    };
    await page.route("**/api/web2/state", async (route) => route.fulfill({ json: await answer() }));
    await page.route("**/api/web2/activation-*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      asked.push(action);
      if (action === "activation-prepare") prepared = true;
      else if (active) finished = true;
      else return route.fulfill({ status: 409, json: { code: "web2_activation_transaction_required", error: "" } });
      await route.fulfill({ json: await answer() });
    });
    // The wallet never answers here, so only closing the window ends an approval.
    await context.route("https://account.megaeth.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
    const approval = heading("Turn on Study, Karaoke and Dance");
    // What follows a finished approval 4.
    const next = heading("Connect Telegram");
    const approve = page.getByRole("button", { name: "Approve", exact: true });

    // The normal way: preparing has read the chain, so nothing is read again.
    await page.reload();
    await expect(approval).toBeVisible({ timeout: 15_000 });
    await expect(approve).toBeEnabled();
    expect(asked).toEqual(["activation-prepare"]);

    // A page that opens on a prepared approval looks once, then offers it.
    await page.reload();
    await expect(approval).toBeVisible({ timeout: 15_000 });
    await expect(approve).toBeEnabled();
    expect(asked).toEqual(["activation-prepare", "activation-reconcile"]);

    // The window closes early and nothing was sent: setup looks for a while,
    // then it can be given again.
    const closeEarly = async () => {
      const opening = page.waitForEvent("popup");
      await approve.click();
      const popup = await opening;
      // Closed before its page has loaded, a window here is only missed by the
      // 10 second limit, which has its own error. So it has the request first.
      await expect(popup.getByText("Confirm in MOSS…", { exact: true })).toBeVisible();
      await popup.close();
    };
    const checking = page.getByText("Checking whether it was sent.", { exact: true });
    await closeEarly();
    await expect(checking).toBeVisible({ timeout: 15_000 });
    await expect(approve).toHaveCount(0);
    await expect(page.getByText("Approval didn’t finish.", { exact: true })).toBeVisible({ timeout: 45_000 });
    await expect(approve).toBeEnabled();
    expect(asked.length).toBeGreaterThan(4);

    // It was still on its way when the window closed, so the first looks find
    // nothing: it is not offered again, and setup finishes with it.
    const before = asked.length;
    await closeEarly();
    await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(before + 1);
    await expect(checking).toBeVisible();
    await expect(approve).toHaveCount(0);
    active = true;
    await expect(next).toBeVisible({ timeout: 15_000 });

    // The same when the page is reloaded while it looks, and when it is
    // reloaded with the window still open. Neither offers it again meanwhile.
    for (const reloaded of ["while looking", "window open"] as const) {
      active = false;
      finished = false;
      await page.reload();
      await expect(approve).toBeEnabled({ timeout: 15_000 });
      if (reloaded === "while looking") {
        await closeEarly();
        await expect(checking).toBeVisible({ timeout: 15_000 });
      } else {
        const opening = page.waitForEvent("popup");
        await approve.click();
        await expect((await opening).getByText("Confirm in MOSS…", { exact: true })).toBeVisible();
      }
      await page.reload();
      await expect(checking).toBeVisible({ timeout: 15_000 });
      const reopened = asked.length;
      await expect.poll(() => asked.length, { timeout: 20_000 }).toBeGreaterThan(reopened + 1);
      await expect(checking).toBeVisible();
      await expect(approve).toHaveCount(0);
      active = true;
      await expect(next).toBeVisible({ timeout: 15_000 });
      for (const other of context.pages()) if (other !== page) await other.close();
    }

    // The approval is offered once more for the next case.
    active = false;
    finished = false;
    await page.reload();
    await expect(approve).toBeEnabled({ timeout: 15_000 });
    const looks = asked.length;

    // It closes early although the approval was sent: setup finishes with it.
    active = true;
    await closeEarly();
    await expect(next).toBeVisible({ timeout: 15_000 });
    await expect(approve).toHaveCount(0);
    expect(asked).toHaveLength(looks + 1);

    // The same when the page is opened again before setup knew of it.
    finished = false;
    await page.reload();
    await expect(next).toBeVisible({ timeout: 15_000 });
    expect(asked.slice(1).every((action) => action === "activation-reconcile")).toBe(true);
    expect(asked).toHaveLength(looks + 2);
    expect(context.pages()).toHaveLength(1);
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible({ timeout: 15_000 });
    await openSettings(page);

    // The wallet that pays for posts, as the real server reads it on this chain.
    const { postingWallet } = await f.state();
    expect(postingWallet?.address).toBe(selection!.publisher.toLowerCase());
    /** The row's value, then what the page behind it says. */
    const says = async (name: string, value: string, ...texts: string[]) => {
      await expect(settingsRow(page, name)).toContainText(value, { timeout: 15_000 });
      await settingsRow(page, name).click();
      for (const text of texts) await expect(page.locator("main")).toContainText(text);
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(heading("Settings")).toBeVisible();
    };
    const wallets = "Posting wallet", space = "Room for new posts";
    const low = postingWallet!.balance!.low;
    await says(wallets, low ? "Add funds" : "left", postingWallet!.address, low ? "Add funds" : "Pays the fee for each new post.");
    // A read that failed says so and is never shown as an empty wallet. The
    // next one, a minute later, comes without a reload.
    let wallet: object = { ...postingWallet, balance: undefined };
    // The room for new posts comes the same way. This fixture has no disk to ask.
    const GB = 1024 ** 3;
    let postRoom: object = { low: true, live: true };
    await page.route("**/api/web2/state", async (route) => {
      const body = await answer();
      await route.fulfill({ json: { ...body, view: { ...body.view, postingWallet: wallet, postRoom } } });
    });
    await page.clock.install();
    await page.reload();
    await says(wallets, "Couldn’t check", "Couldn’t check the balance.");
    await says(space, "Couldn’t check", "Couldn’t check the disk. Nobody can post or set up a new live.", "Older ones go when space runs low");
    postRoom = { left: 3.9 * GB, low: true, live: true };
    wallet = { ...postingWallet, balance: { posts: 0, low: true, waitingSongs: 3 } };
    await page.clock.runFor(63_000);
    await says(wallets, "Add funds", "Add funds. 3 posts are waiting.", "LeftNo posts");
    await says(space, "Almost full", "Get a larger disk, or posting stops.", "LeftAbout 3 GB");
    postRoom = { left: 0, low: true, live: false };
    // Fees above the site's limit: posts are named only when one waits.
    wallet = { ...postingWallet, feesTooHigh: true, balance: { posts: 700, low: false, waitingSongs: 1 } };
    await page.clock.runFor(63_000);
    await says(wallets, "Fees too high", "Network fees are too high. Posts are waiting.");
    await says(space, "Full", "Full. Nobody can post.", "LeftNone");
    postRoom = { left: 24 * GB, low: false, live: true };
    wallet = { ...postingWallet, feesTooHigh: true, balance: { posts: 700, low: false, waitingSongs: 0 } };
    await page.clock.runFor(63_000);
    await expect(settingsRow(page, space)).toContainText("24 GB left");
    await settingsRow(page, wallets).click();
    await expect(page.getByText("Network fees are too high.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Back", exact: true }).click();
    wallet = { ...postingWallet, balance: { posts: 25_252, low: false } };
    await page.clock.runFor(63_000);
    await says(wallets, "25,000 posts left", "About 25,000 posts", "Pays the fee for each new post.");
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("Approval 4 still says that the window was blocked when the chain could not be read just then", async ({ page, context }) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, context, f);
    await initiateWindow("Approve");
    await expect.poll(async () => (await f.state()).publishing?.live && (await f.state()).publishing?.attached, { timeout: 20_000 }).toBe(true);

    // Approval 4 and the chain's answers are scripted, as in the test above.
    const { selection } = await f.state();
    const batch = batchFor({ controller: selection!.controller.toLowerCase() as `0x${string}`, from: 1_800_000_000n });
    let unreadable = 0, looks = 0;
    await page.route("**/api/web2/state", async (route) => {
      const body = await (await context.request.get(f.origin + "/api/web2/state")).json();
      body.view.activation = { required: true, prepared: true, requestDigest: hashJson(batch), batch, transactionHash: null,
        confirmedOnChain: false, pending: false, waitingForSafeBlock: false, live: false, expiresAtSeconds: null, restartElapsedMs: null };
      await route.fulfill({ json: body });
    });
    await page.route("**/api/web2/activation-reconcile", (route) => {
      looks++;
      return unreadable-- > 0
        ? route.fulfill({ status: 503, json: { code: "web2_safe_block_stale", error: "" } })
        : route.fulfill({ status: 409, json: { code: "web2_activation_transaction_required", error: "" } });
    });
    await page.reload();
    await expect(heading("Turn on Study, Karaoke and Dance")).toBeVisible({ timeout: 15_000 });
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await expect(approve).toBeEnabled();
    const before = looks;
    unreadable = 1;
    await page.evaluate(() => { window.open = () => null; });
    await approve.click();
    // It looks again before it offers the approval, and has not forgotten why.
    await expect.poll(() => looks, { timeout: 30_000 }).toBe(before + 2);
    await expect(approve).toBeEnabled({ timeout: 15_000 });
    await expect(page.getByText("Allow pop-ups for this page, then approve again.", { exact: true })).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("Approval 4 in two tabs is asked once: a lost confirmation is sent again, and a failure in one tab does not stop the wait", async ({ page, context }, info) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, signingOrigin: "https://signing.fixture.example", scriptedInstallation: true });
  try {
    const { heading, initiateWindow } = await driveToPublishApproval(page, context, f);
    await initiateWindow("Approve");
    await expect.poll(async () => (await f.state()).publishing?.live && (await f.state()).publishing?.attached, { timeout: 20_000 }).toBe(true);

    // One scripted server for both tabs, as in the test above.
    const { selection } = await f.state();
    const batch = batchFor({ controller: selection!.controller.toLowerCase() as `0x${string}`, from: 1_800_000_000n });
    const sentHash = "0x" + "b".repeat(64), otherHash = "0x" + "c".repeat(64);
    let recorded: string | null = null, live = false, settles = false, walletAsked = 0, walletHash = sentHash;
    let restarted = false;
    let confirm: "lost" | "conflict" | "ok" = "lost";
    const asked: { action: string; hash?: string; tab: Page }[] = [];
    const answer = async () => {
      const body = await (await context.request.get(f.origin + "/api/web2/state")).json();
      body.view.activation = { required: true, prepared: true, requestDigest: hashJson(batch), batch,
        transactionHash: recorded, confirmedOnChain: live || restarted, pending: recorded !== null && !live,
        waitingForSafeBlock: recorded !== null && !live && !restarted, live, expiresAtSeconds: null, restartElapsedMs: null };
      return body;
    };
    const refuse = (code: string) => ({ status: 409, json: { code, error: "" } });
    await context.route("**/api/web2/state", async (route) => route.fulfill({ json: await answer() }));
    await context.route("**/api/web2/activation-*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      const hash = action === "activation-confirm" ? /0x[bc]{64}/.exec(route.request().postData() ?? "")?.[0] : undefined;
      asked.push({ action, hash, tab: route.request().frame().page() });
      if (action === "activation-confirm") {
        if (confirm === "lost") return route.abort("connectionreset");
        if (confirm === "conflict") {
          confirm = "ok";
          return route.fulfill(refuse("web2_revision_changed"));
        }
        recorded = hash!;
      } else if (!recorded) return route.fulfill(refuse("web2_activation_transaction_required"));
      if (settles) live = true;
      await route.fulfill({ json: await answer() });
    });
    const confirms = () => asked.filter((entry) => entry.action === "activation-confirm");

    // The wallet approves at once here and counts how often it was asked.
    let walletAnswers = true;
    const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
    await context.exposeBinding("wizardFixtureBatch", () => {
      walletAsked++;
      return { status: "approved", receipt: { hash: walletHash } };
    });
    await context.route("https://account.megaeth.com/**", (route) => {
      if (new URL(route.request().url()).pathname === "/fixture-penpal.mjs")
        return route.fulfill({ contentType: "text/javascript", body: penpal });
      return route.fulfill({ contentType: "text/html", body: walletAnswers ? `<!doctype html><script type="module">
        import {connect,WindowMessenger} from "/fixture-penpal.mjs";
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:["https://signing.fixture.example"]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          callContract:async()=>window.wizardFixtureBatch()
        }});
        const remote=await connection.promise; await remote.ready();
      </script>` : "<!doctype html>" });
    });
    const approvalName = "Turn on Study, Karaoke and Dance";
    const next = "Connect Telegram";
    const approveIn = (tab: Page) => tab.getByRole("button", { name: "Approve", exact: true });
    const headingIn = (tab: Page, name: string) => tab.getByRole("heading", { level: 1, name, exact: true });

    // The wallet sent it, but the request that tells the server is lost.
    await page.reload();
    await expect(headingIn(page, approvalName)).toBeVisible({ timeout: 15_000 });
    await initiateWindow("Approve");
    const again = page.getByRole("button", { name: "Try again", exact: true });
    await expect(again).toBeVisible({ timeout: 15_000 });
    expect(walletAsked).toBe(1);

    // Try again sends the same transaction, also when another tab moved setup
    // on in between. The approval is never offered a second time.
    confirm = "conflict";
    await again.click();
    await expect.poll(() => recorded, { timeout: 30_000 }).toBe(sentHash);
    await expect(approveIn(page)).toHaveCount(0);
    settles = true;
    await expect(headingIn(page, next)).toBeVisible({ timeout: 30_000 });
    expect(confirms().map((entry) => entry.hash)).toEqual([sentHash, sentHash, sentHash]);
    expect(walletAsked).toBe(1);

    // The same after a reload: the page still has the transaction.
    recorded = null; live = false; settles = false; confirm = "lost";
    await page.reload();
    await expect(headingIn(page, approvalName)).toBeVisible({ timeout: 15_000 });
    await initiateWindow("Approve");
    await expect(again).toBeVisible({ timeout: 15_000 });
    expect(walletAsked).toBe(2);
    confirm = "ok"; settles = true;
    await page.reload();
    await expect(headingIn(page, next)).toBeVisible({ timeout: 30_000 });
    expect(walletAsked).toBe(2);

    // Two tabs offer it and the second one approves. The owner comes back to
    // the first, which goes on with that approval instead of offering its own.
    const second = await context.newPage();
    const offerInBoth = async () => {
      recorded = null; live = false; settles = false;
      await page.reload();
      await second.goto(f.origin + "/?setup=linux-web2");
      for (const tab of [page, second]) {
        await expect(headingIn(tab, approvalName)).toBeVisible({ timeout: 15_000 });
        await expect(approveIn(tab)).toBeEnabled();
      }
    };
    await offerInBoth();
    const windowOf = second.waitForEvent("popup");
    await approveIn(second).click();
    await windowOf;
    await expect.poll(() => recorded, { timeout: 15_000 }).toBe(sentHash);
    expect(walletAsked).toBe(3);
    await page.evaluate(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await expect(approveIn(page)).toHaveCount(0);
    settles = true;
    await expect(headingIn(page, next)).toBeVisible({ timeout: 30_000 });
    expect(walletAsked).toBe(3);

    // Both offer it again. In the first the window closes without an answer,
    // while the second one's transaction reaches the server.
    walletAnswers = false;
    await offerInBoth();
    await page.bringToFront();
    const opening = page.waitForEvent("popup");
    await approveIn(page).click();
    const popup = await opening;
    await expect(popup.getByText("Confirm in MOSS…", { exact: true })).toBeVisible();
    // The chain is read just before the other tab's transaction is known.
    await page.route("**/api/web2/activation-reconcile", async (route) => {
      await route.fulfill(refuse("web2_activation_transaction_required"));
      recorded = otherHash;
    }, { times: 1 });
    await popup.close();
    await expect.poll(() => recorded, { timeout: 15_000 }).toBe(otherHash);
    await expect(headingIn(page, approvalName)).toHaveCount(0);
    await expect(page.getByText("Approval didn’t finish.", { exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("approval-4-waits-for-the-other-tab.png") });
    // It keeps asking by itself, without a button.
    const askedHere = () => asked.filter((entry) => entry.tab === page).length;
    const before = askedHere();
    await expect.poll(askedHere, { timeout: 30_000 }).toBeGreaterThan(before);
    settles = true;
    await expect(headingIn(page, next)).toBeVisible({ timeout: 30_000 });
    expect(walletAsked).toBe(3);

    // The first transaction reaches the server only on the second try, and
    // then fails on the chain. Another tab hears of it first, so this one is
    // only told that setup moved on, and offers the approval again. The next
    // transaction meets the same refusal and is sent again as well.
    await second.close();
    walletAnswers = true;
    recorded = null; live = false; settles = false; confirm = "conflict";
    await page.reload();
    await expect(headingIn(page, approvalName)).toBeVisible({ timeout: 15_000 });
    const earlier = confirms().length;
    await initiateWindow("Approve");
    await expect.poll(() => recorded, { timeout: 30_000 }).toBe(sentHash);
    await page.route("**/api/web2/activation-reconcile", async (route) => {
      recorded = null;
      await route.fulfill(refuse("web2_revision_changed"));
    }, { times: 1 });
    await expect(approveIn(page)).toBeEnabled({ timeout: 30_000 });
    walletHash = otherHash; confirm = "conflict";
    await initiateWindow("Approve");
    await expect.poll(() => recorded, { timeout: 30_000 }).toBe(otherHash);
    settles = true;
    await expect(headingIn(page, next)).toBeVisible({ timeout: 30_000 });
    expect(confirms().slice(earlier).map((entry) => entry.hash)).toEqual([sentHash, sentHash, otherHash, otherHash]);
    expect(walletAsked).toBe(5);

    // Only the matching saved approval may continue after the last read failed.
    walletHash = sentHash;
    for (const [saved, status, outcome] of [
      [sentHash, 503, next], [otherHash, 503, "Setup stopped"], [sentHash, 409, "Setup stopped"],
    ] as const) {
      recorded = null; live = false; restarted = false; settles = false;
      await page.reload();
      await expect(headingIn(page, approvalName)).toBeVisible({ timeout: 15_000 });
      if (status === 409) await page.evaluate(() => history.replaceState(null, "", location.href + "&lang=ar"));
      const count = walletAsked;
      await page.route("**/api/web2/activation-confirm", async route => {
        recorded = saved;
        restarted = true;
        const code = status === 503 ? "web2_activation_readback_pending" : "web2_activation_readback_refused";
        await route.fulfill({ status, json: { code, error: "" } });
      }, { times: 1 });
      await initiateWindow("Approve");
      if (outcome === next) {
        await expect(headingIn(page, "Turning on Study, Karaoke and Dance")).toBeVisible();
        await page.screenshot({ path: info.outputPath("setup-resuming.png") });
        settles = true;
      }
      await expect(headingIn(page, outcome)).toBeVisible({ timeout: 20_000 });
      if (outcome === "Setup stopped") {
        await expect(page.getByRole("alert")).toContainText(status === 409
          ? "تعذّر التحقّق من المجتمع" : "We couldn’t match this approval");
        await page.screenshot({ path: info.outputPath(status === 409 ? "setup-refused-ar.png" : "setup-mismatch.png") });
      }
      expect(walletAsked).toBe(count + 1);
      expect(live).toBe(outcome === next);
    }
  } finally {
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const scenario of ["slow", "denied", "changed", "driver denied", "driver drift", "closed", "replaced", "second child", "failed commit", "expires in MOSS", "session after MOSS"] as const) {
  test(`supervised Approval 3 with real browser and driver (${scenario})`, async ({ page, context }, info) => {
    test.setTimeout(180_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    const signingOrigin = "https://signing.fixture.example";
    const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, contractController: true,
      preVerifyDns: false, preVerifySpeech: true, signingOrigin, grantPostFeeWei: "9007199254740993" });
    const events: DriverEvent[] = [];
    const signed: unknown[] = [];
    const popups: Page[] = [];
    const notices: string[] = [];
    const posts: string[] = [];
    const prompts: boolean[] = [];
    const release = barrier();
    const read = barrier();
    const resumeRead = barrier();
    let intercept = false, ended = false, pairs = 0;
    let result: ReturnType<typeof runWizardDriverFlow> | undefined;
    try {
      const selected = await f.send("dns-select", { name: f.communityName, hostname: f.communityHostname });
      const challenge = selected.dns!.challenge!;
      f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
      f.dnsAnswers.a.set(f.communityHostname, ["203.0.113.10"]);
      expect((await f.send("dns-check", {})).dns?.routing).toBe("answers");
      const { heading } = await driveToPublishApproval(page, context, f, async typed => {
        signed.push(typed);
        await release.promise;
      });
      const original = await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
      const handoff = publishingHandoff(await mkdtemp(join(f.directory, "handoff-")), original);
      // Pairing is simulated on the fixture channel. All state and action
      // requests use the mounted Wizard and the driver's real POST gate.
      await page.route(f.origin + "/", route => route.fulfill({ contentType: "text/html",
        body: '<form action="/pair" method="post"><input name="code"><button>Connect</button></form>' }));
      await page.route(f.origin + "/pair", route => {
        pairs++;
        return route.fulfill({ status: 303, headers: { location: "/?setup=linux-web2" } });
      });
      await page.route(f.origin + "/api/web2/state", async route => {
        if (ended) return route.fulfill({ status: 403, json: { error: "operator_authorization_required" } });
        if (!intercept) return route.continue();
        intercept = false;
        read.resolve();
        await resumeRead.promise;
        if (scenario === "denied")
          return route.fulfill({ status: 403, json: { error: "operator_authorization_required" } });
        if (scenario === "driver denied" || scenario === "driver drift") {
          // Return the valid HTTP review, then let the independent driver
          // read see a lost pairing or a newly superseded preparation.
          const response = await route.fetch();
          if (scenario === "driver denied") await context.clearCookies();
          else await f.send("publishing-prepare", { ownerWallet: f.prepareInput.controller, rolesReviewed: true });
          return route.fulfill({ response });
        }
        if (scenario === "changed") {
          const response = await route.fetch();
          const body = await response.json();
          body.view.revision++;
          return route.fulfill({ response, json: body });
        }
        return route.continue();
      });
      await context.route(url => url.origin === signingOrigin && url.pathname === "/operator-signing", async route => {
        prompts.push(handoff.spent() && handoff.matches());
        if (scenario === "failed commit") return route.fulfill({ status: 503, contentType: "text/html", body: "Unavailable" });
        await route.fallback();
      });
      page.on("popup", popup => popups.push(popup));
      page.on("request", req => {
        if (req.method() === "POST" && req.url().startsWith(f.origin + "/api/web2/"))
          posts.push(new URL(req.url()).pathname.split("/").pop()!);
      });
      const browser = await bindWizardBrowser(f.origin, context);
      const run = () => runWizardDriverFlow({
        origin: f.origin, input: handoff.input(), browser, sound: false, pollIntervalMs: 50,
        stepTimeoutMs: 60_000, promptTimeoutMs: 60_000,
        emit(event) {
          events.push(event);
          if (event.event === "progress" && event.step === "approve_publish") intercept = true;
          handoff.health(event);
        },
        notify: async () => {
          notices.push(popups[0]?.isClosed() ? "closed" : popups[0]?.url() ?? "missing");
          return true;
        },
      });
      result = run();
      await Promise.race([read.promise, result.then(() => { throw Error("driver stopped before pre-sign read"); })]);
      expect(events.at(-1)?.step).toBe("approve_publish");
      await expect.poll(() => popups.length).toBe(1);
      const child = popups[0]!;
      if (scenario === "slow") await delay(16_000);
      expect(child.url()).toBe("about:blank");
      expect(child.isClosed()).toBe(false);
      expect(handoff.spent()).toBe(false);
      expect([...prompts, ...notices, ...signed, ...posts]).toEqual([]);
      await expectTerms(page, original.publishing!.selection.grant);
      if (scenario === "closed") await child.close();
      if (scenario === "replaced") await child.goto("about:blank#replaced");
      if (scenario === "second child") {
        const other = page.waitForEvent("popup");
        await page.evaluate(() => { window.open("about:blank", "_blank"); });
        await (await other).close();
      }
      resumeRead.resolve();

      const reached = scenario === "slow" || scenario === "expires in MOSS" || scenario === "session after MOSS";
      if (reached) {
        await expect.poll(() => signed.length, { timeout: 15_000 }).toBe(1);
        await expect.poll(() => notices).toEqual([signingOrigin + "/operator-signing?openerOrigin=" + encodeURIComponent(f.origin)]);
        await expectTerms(page, original.publishing!.selection.grant);
        expect(await page.evaluate(setupLayoutProblems, { rail: true })).toEqual([]);
        expect(signed).toEqual([original.publishing!.typedData]);
        expect(prompts).toEqual([true]);
        expect(posts).toEqual([]);
        if (scenario === "expires in MOSS") {
          await page.clock.setFixedTime(original.publishing!.authorization.expiresAt * 1000);
          await expect.poll(() => child.isClosed()).toBe(true);
        }
        ended = scenario === "session after MOSS";
        release.resolve();
      }
      const outcome = await result;
      if (scenario === "driver denied" || scenario === "denied" || ended) expect(outcome.reason).toBe("session_ended");
      if (scenario === "denied" || ended) await expect(heading("Setup session ended")).toBeVisible();
      if (scenario === "driver drift") expect(outcome.reason).toBe("handoff_unverified");
      if (scenario === "changed") await expect(heading("Setup stopped")).toBeVisible();
      if (scenario === "slow") {
        expect(outcome.exitCode).toBe(0);
        await expect(heading("Your community is live")).toBeVisible();
      } else expect(outcome.exitCode).not.toBe(0);
      await expect.poll(() => child.isClosed()).toBe(true);
      const spent = reached || scenario === "failed commit";
      expect(handoff.spent()).toBe(spent);
      if (spent) expect((await run()).reason).toBe("handoff_unverified");
      expect(pairs).toBe(1);
      expect(popups).toHaveLength(scenario === "second child" ? 2 : 1);
      expect(prompts).toEqual(spent ? [true] : []);
      expect(notices).toHaveLength(reached ? 1 : 0);
      expect(signed).toHaveLength(reached ? 1 : 0);
      expect(events.filter(event => event.event === "waiting").map(event => event.gate))
        .toEqual(reached ? ["enable_publishing"] : []);
      // Once the community is live, the driver presses Skip on the Telegram step.
      expect(posts).toEqual(scenario === "slow" ? ["publishing-authorize", "publishing-attach", "telegram-skip"] : []);
      expect(f.attachmentEffects()).toBe(scenario === "slow" ? 1 : 0);
      expect((await f.state()).publishing).toMatchObject({
        typedData: original.publishing!.typedData, selection: original.publishing!.selection,
        authorized: scenario === "slow", attached: scenario === "slow",
      });
      await info.attach("supervised-publishing.json", { contentType: "application/json",
        body: JSON.stringify({ scenario, outcome, pairs, prompts, posts, notices: notices.length,
          requests: signed.length, events: events.map(({ event, step, gate }) => ({ event, step, gate })) }) });
    } finally {
      resumeRead.resolve();
      release.resolve();
      if (result) {
        await page.close();
        await result.catch(() => {});
      }
      await f.close();
      process.chdir(previous);
    }
  });
}

for (const skewMinutes of [-2, 2] as const) {
  test(`Approval 3 tolerates ${skewMinutes > 0 ? "+2m" : "-2m"} browser clock skew from server preparation`, async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const previous = process.cwd();
    process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
    // Use a 90s grant window for +2m so an unanchored +120s browser clock
    // prematurely trips expiresAt, while -2m trips now < validFrom
    // (fixture validFrom is serverNow - 60).
    const f = await hostedWizardFixture({
      publishing: true,
      grantWindowSeconds: skewMinutes > 0 ? 90 : 3600,
      grantPostFeeWei: "9007199254740993",
      signingOrigin: "https://signing.fixture.example",
      scriptedInstallation: true,
    });
    const ctx = await browser.newContext({ timezoneId: "Asia/Tbilisi" });
    const page = await ctx.newPage();
    try {
      await page.clock.setFixedTime(Date.now() + skewMinutes * 60_000);
      const { heading, initiateWindow } = await driveToPublishApproval(page, ctx, f);
      const approve = page.getByRole("button", { name: "Approve", exact: true });
      await expect(approve).toBeEnabled();
      await expectTerms(page, (await f.state()).publishingTerms!);
      await page.reload();
      await expect(approve).toBeEnabled();
      await initiateWindow("Approve");
      await skipTelegramStep(page);
      await expect(heading("Your community is live")).toBeVisible({ timeout: 15_000 });
      expect((await f.state()).publishing).toMatchObject({
        authorized: true,
        attached: true,
        live: true,
      });
    } finally {
      await ctx.close();
      await f.close();
      process.chdir(previous);
    }
  });
}

test("Approval 3 expired unauthorized preparation shows honest expired refusal on reload without auto-POST or stale signing", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({
    publishing: true,
    grantWindowSeconds: 30,
    grantPostFeeWei: "9007199254740993",
    signingOrigin: "https://signing.fixture.example",
    scriptedInstallation: true,
  });
  const ctx = await browser.newContext({ timezoneId: "Asia/Tbilisi" });
  const page = await ctx.newPage();
  const posts: string[] = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url().startsWith(f.origin + "/api/web2/")) {
      posts.push(new URL(req.url()).pathname.split("/").pop()!);
    }
  });
  try {
    const { heading } = await driveToPublishApproval(page, ctx, f);
    const approve = page.getByRole("button", { name: "Approve", exact: true });
    await openPrepared(page, f);
    await f.waitForGrantExpiry();
    const afterExpiry = await f.state();
    expect(afterExpiry.publishing).toMatchObject({
      authorized: false,
      live: false,
      attached: false,
      pending: false,
      grantAttached: false,
      activationPending: false,
    });
    const postsBeforeReload = posts.length;
    await page.reload();
    await expect(heading("Publishing has expired")).toBeVisible();
    await expect(page.getByRole("alert")).toContainText("Ask your server operator to renew it.");
    await expect(approve).toHaveCount(0);
    const main = page.getByRole("main");
    await expect(main.getByText("Songs", { exact: true })).toHaveCount(0);
    await expect(main.getByText("Storage", { exact: true })).toHaveCount(0);
    await expect(main.getByText("Limits", { exact: true })).toHaveCount(0);
    expect(posts.slice(postsBeforeReload)).toEqual([]);
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      expect(await page.evaluate(setupLayoutProblems, { rail: false }), `expired-reload at ${width}`).toEqual([]);
    }
  } finally {
    await ctx.close();
    await f.close();
    process.chdir(previous);
  }
});
