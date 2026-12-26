import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { lstat, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { enroll, goLive, openSettings, settingsRow } from "./web2-live.ts";

// The optional Telegram step between a community going live and the finish
// page. Providers are simulated; the Wizard server, its Telegram custody and
// the page are real. Every bot token is a test token.
// 1. The step appears only once the community is live, connects a bot, and
//    then finishes. Before that the runner refuses a bot and no page asks.
// 2. A failed save stays on the step with its own error, and a retry connects
//    without another signature or install.
//    A save the runner has not answered is not called saved until a check of
//    that same request says so.
// 3. Skipping finishes at once and stays skipped in every tab, also after an
//    unfinished save; Telegram is still added or finished from the finish page.

const signingOrigin = "https://signing.fixture.example";
const bot = { id: "9121969577", username: "harborlightsbot", token: "9121969577:FixtureStepBotOne_0123456789abcdef" };
const otherBot = { id: "9221969588", username: "harbornightsbot", token: "9221969588:FixtureStepBotTwo_0123456789abcdef" };
const wrongToken = "9999999999:FixtureStepWrongToken_0123456789abcdef";
const tokens = [bot.token, otherBot.token, wrongToken];
const tokenSaved = "Token saved. Couldn’t finish connecting.";
const saveUnknown = "Couldn’t confirm the save.";

async function wizard(page: Page, context: BrowserContext, telegram = true) {
  const f = await hostedWizardFixture({ publishing: true, signingOrigin, scriptedInstallation: true, telegram });
  f.telegram.bots.set(bot.token, { id: bot.id, username: bot.username });
  f.telegram.bots.set(otherBot.token, { id: otherBot.id, username: otherBot.username });
  await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  const signed: string[] = [];
  await context.exposeBinding("wizardFixtureAccount", () => ({
    status: "connected",
    network: "testnet",
    address: f.prepareInput.controller,
  }));
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    signed.push((typed as { primaryType: string }).primaryType);
    return { status: "success", signature: await f.sign(typed) };
  });
  await context.route(signingOrigin + "/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = path === "/operator-signing" ? "moss-signing.html" : path.slice(1);
    if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file)) return route.fulfill({ status: 404 });
    await route.fulfill({
      contentType: file.endsWith(".html") ? "text/html" : file.endsWith(".css") ? "text/css" : "text/javascript",
      headers: { "referrer-policy": "strict-origin", "x-content-type-options": "nosniff", "cache-control": "no-store" },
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
        const connection=connect({messenger:new WindowMessenger({remoteWindow:parent,allowedOrigins:[${JSON.stringify(signingOrigin)}]}),methods:{
          status:()=>window.wizardFixtureAccount(),connect:async()=>window.wizardFixtureAccount(),
          signData:async({data})=>window.wizardFixtureSign(data)
        }});
        const remote=await connection.promise; await remote.ready();
      </script>`,
    });
  });
  // Everything the runner tells the page, and every action the page sends.
  const replies: string[] = [];
  let tokenLogged = false;
  page.on("console", (message) => {
    if (tokens.some((token) => message.text().includes(token))) tokenLogged = true;
  });
  const actions: string[] = [];
  /** The request each Telegram action was about. */
  const sent: Array<{ action: string; requestId?: string }> = [];
  page.on("response", async (response) => {
    if (new URL(response.url()).pathname.startsWith("/api/web2/")) replies.push(await response.text().catch(() => ""));
  });
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "POST" || !path.startsWith("/api/web2/")) return;
    const action = path.slice("/api/web2/".length);
    actions.push(action);
    if (action.startsWith("telegram-")) sent.push({ action, requestId: request.postDataJSON().requestId });
  });
  const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  return {
    f,
    signed,
    actions,
    sent,
    heading,
    button,
    open: () => page.goto(f.origin + "/?setup=linux-web2"),
    async approve() {
      const opening = page.waitForEvent("popup");
      await button("Approve").click();
      const popup = await opening;
      if (!popup.isClosed()) await popup.waitForEvent("close");
    },
    async save(token: string) {
      await page.getByLabel("Bot token").fill(token);
      await button("Save").click();
    },
    /** On the Telegram page: neither finished nor out of its session. */
    async expectStillConnecting(message: string) {
      await expect(page.getByText(message, { exact: true })).toBeVisible();
      await expect(heading("Connect Telegram")).toBeVisible();
      await expect(heading("Your community is live")).toHaveCount(0);
      await expect(heading("Setup session ended")).toHaveCount(0);
    },
    async expectNoTokenShown() {
      expect(tokenLogged).toBe(false);
      const kept = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
      const seen = [await page.content(), kept, JSON.stringify(await f.state()), ...replies].join("\n");
      for (const token of tokens) expect(seen.includes(token)).toBe(false);
    },
    async checkLayout(label: string, screenshot: (name: string) => string) {
      for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail }), `${label} at ${width}`).toEqual([]);
        await page.screenshot({ path: screenshot(`${label}-${width}.png`), fullPage: true });
      }
      await page.setViewportSize({ width: 1280, height: 720 });
    },
  };
}

test.describe("Telegram step", () => {
  const previous = process.cwd();
  test.beforeEach(() => process.chdir(fileURLToPath(new URL("../../../", import.meta.url))));
  test.afterEach(() => process.chdir(previous));

  test("finishes without a Telegram step or row when the host has no bot setup", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context, false);
    try {
      await goLive(w.f);
      await w.open();
      await expect(w.heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(page.getByText(/Telegram/)).toHaveCount(0);
      await expect(page.getByLabel("Bot token")).toHaveCount(0);
      expect(w.f.telegram.calls).toEqual([]);
      expect(w.actions).toEqual([]);
    } finally {
      await w.f.close();
    }
  });

  test("is offered only once the community is live, connects a bot, then finishes", async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    const expectRefusedBeforeLive = async () => {
      const refused = await f.post("telegram-connect", {
        botToken: bot.token,
        requestId: "e".repeat(32),
        baseGeneration: 0,
      });
      expect([refused.status, refused.body.code]).toEqual([409, "web2_telegram_origin_required"]);
      expect((await f.state()).telegram).toEqual({ state: "disconnected", generation: 0 });
      expect(f.telegram.calls).toEqual([]);
      await expect(heading("Connect Telegram")).toHaveCount(0);
      await expect(page.getByLabel("Bot token")).toHaveCount(0);
      await expect(settingsRow(page, "Telegram")).toHaveCount(0);
    };
    try {
      await enroll(f);
      await w.open();
      await expect(heading("Install on this server")).toBeVisible();
      await expectRefusedBeforeLive();
      await w.approve();
      await expect
        .poll(async () => (await f.state()).enrollment?.operations.some((op) => op.kind === "registration"))
        .toBe(true);
      await f.mine();
      // Running, but not live until publishing is on.
      await expect(heading("Turn on publishing")).toBeVisible({ timeout: 15_000 });
      expect((await f.state()).observation?.state).toBe("running");
      await expectRefusedBeforeLive();
      await w.approve();

      await expect(heading("Connect Telegram")).toBeVisible({ timeout: 15_000 });
      await expect(heading("Your community is live")).toHaveCount(0);
      await expect(button("Skip")).toBeVisible();
      await expect(button("Back")).toHaveCount(0);
      await expect(page.getByText("Create a bot with BotFather, then copy its token.")).toBeVisible();
      const profile = page.getByRole("region", { name: "Community profile" });
      await expect(profile).toContainText((await f.state()).selection!.name);
      // A missing avatar stylesheet collapses the initials to a border.
      const avatar = await profile.getByRole("img", { includeHidden: true }).boundingBox();
      expect(avatar?.width).toBeGreaterThanOrEqual(40);
      await expect(page.getByText(/Set the bot name and photo in BotFather/)).toBeVisible();
      await expect(page.getByLabel("Bot token")).toHaveAttribute("autocomplete", "off");
      await w.checkLayout("telegram-step", (name) => info.outputPath(name));
      const signed = [...w.signed];
      const broadcasts = f.broadcasts();

      await w.save(bot.token);
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect(f.telegram.calls.map((call) => call.method)).toEqual(["getMe", "getWebhookInfo", "setWebhook", "setMyCommands"]);
      expect(f.telegram.webhooks.get(bot.id)).toBe(`https://${f.communityHostname}/api/telegram/webhook`);
      expect((await lstat(f.telegramDirectory + "/bot-token.secret")).mode & 0o777).toBe(0o600);
      await w.expectNoTokenShown();

      // A connected bot is never asked for again.
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect(w.signed).toEqual(signed);
      expect(f.broadcasts()).toBe(broadcasts);
    } finally {
      await f.close();
    }
  });

  test("keeps each failed save on the step with its own error and connects on retry without a signature", async ({
    page,
    context,
  }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      const broadcasts = f.broadcasts();
      const applies = f.applies();
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();

      // Telegram does not answer: nothing is saved.
      f.telegram.getMeUnavailable = true;
      await w.save(bot.token);
      await w.expectStillConnecting("Couldn’t reach Telegram.");
      await expect(page.getByLabel("Bot token")).toHaveValue(bot.token);
      expect((await f.state()).telegram?.state).toBe("disconnected");
      f.telegram.getMeUnavailable = false;

      // A refusal that shares the pairing's status is not an ended pairing.
      await page.route(
        "**/api/web2/telegram-connect",
        (route) =>
          route.fulfill({
            status: 403,
            contentType: "application/json",
            body: JSON.stringify({ error: "The service refused this address.", code: "origin_not_admitted" }),
          }),
        { times: 1 },
      );
      // The token is still in its field.
      await button("Try again").click();
      await w.expectStillConnecting("The service refused this address.");
      await expect(page.getByLabel("Bot token")).toHaveValue(bot.token);
      await expect(page.locator('[data-error-code="origin_not_admitted"]')).toBeVisible();
      await w.checkLayout("telegram-step-refused", (name) => info.outputPath(name));

      // The request times out before the runner sees it: checking says so.
      await page.route("**/api/web2/telegram-connect", (route) => route.abort("timedout"), { times: 1 });
      await w.save(bot.token);
      await w.expectStillConnecting("Couldn’t confirm the save.");
      await button("Check again").click();
      await w.expectStillConnecting("Not saved. Enter the token again.");

      // The webhook fails after the token is kept, and the state survives a reload.
      f.telegram.setWebhookFailOnce = true;
      await w.save(bot.token);
      await w.expectStillConnecting("Token saved. Couldn’t finish connecting.");
      expect((await f.state()).telegram?.state).toBe("pending");
      await page.reload();
      await w.expectStillConnecting("Token saved. Couldn’t finish connecting.");

      // A wrong replacement token is not reported as that saved token.
      await w.save(wrongToken);
      await w.expectStillConnecting("That token didn’t work. Copy it again.");
      await expect(page.getByLabel("Bot token")).toHaveValue(wrongToken);
      await expect(button("Check again")).toHaveCount(0);
      await w.expectNoTokenShown();

      // Saving the same token again connects it.
      await w.save(bot.token);
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect((await f.state()).telegram?.username).toBe("@harborlightsbot");
      await w.expectNoTokenShown();

      // Every action was a Telegram one: no signature, transaction or install.
      expect(w.signed).toEqual([]);
      expect(w.actions.filter((action) => !action.startsWith("telegram-"))).toEqual([]);
      expect(f.broadcasts()).toBe(broadcasts);
      expect(f.applies()).toBe(applies);
    } finally {
      await f.close();
    }
  });

  test("a lost webhook reply finishes connecting with Check again", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      f.telegram.setWebhookApplyThenLoseOnce = true;
      await w.save(bot.token);
      await w.expectStillConnecting("Token saved. Couldn’t finish connecting.");
      await button("Check again").click();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect(w.actions).toEqual(["telegram-connect", "telegram-check"]);
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("a second bot's unanswered save is never reported as the first bot's saved token", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    const expectUnknown = async () => {
      await w.expectStillConnecting(saveUnknown);
      await expect(page.getByText(tokenSaved, { exact: true })).toHaveCount(0);
    };
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      f.telegram.setWebhookUnavailable = true;
      await w.save(bot.token);
      await w.expectStillConnecting(tokenSaved);

      // The second bot's save times out before the runner sees it.
      await page.route("**/api/web2/telegram-connect", (route) => route.abort("timedout"), { times: 1 });
      await w.save(otherBot.token);
      await expectUnknown();
      expect((await f.state()).telegram?.username).toBe("@harborlightsbot");
      await page.reload();
      await expectUnknown();
      // Leaving the page does not answer the save either.
      await button("Skip").click();
      await expect(heading("Your community is live")).toBeVisible();
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await settingsRow(page, "Telegram").click();
      await expectUnknown();
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      await settingsRow(page, "Telegram").click();
      await expectUnknown();
      await button("Check again").click();
      await w.expectStillConnecting("Not saved. Enter the token again.");
      expect(w.sent.map(({ action }) => action)).toEqual(["telegram-connect", "telegram-connect", "telegram-skip", "telegram-check"]);
      expect(w.sent[3]!.requestId).toBe(w.sent[1]!.requestId);

      // This time the runner keeps the second bot, but its reply is lost. Only
      // checking that same request reports the token saved.
      await page.route(
        "**/api/web2/telegram-connect",
        async (route) => {
          expect((await route.fetch()).status()).toBe(200);
          await route.abort("failed");
        },
        { times: 1 },
      );
      await w.save(otherBot.token);
      await expectUnknown();
      expect((await f.state()).telegram).toMatchObject({ state: "pending", username: "@harbornightsbot" });
      await page.reload();
      await expectUnknown();
      await button("Check again").click();
      await w.expectStillConnecting(tokenSaved);
      expect(w.sent.slice(4).map(({ action }) => action)).toEqual(["telegram-connect", "telegram-check"]);
      expect(w.sent[5]!.requestId).toBe(w.sent[4]!.requestId);
      await page.reload();
      await w.expectStillConnecting(tokenSaved);

      f.telegram.setWebhookUnavailable = false;
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(settingsRow(page, "Telegram")).toContainText("harbornightsbot");
      expect([...f.telegram.webhooks.keys()]).toEqual([otherBot.id]);
      await w.expectNoTokenShown();
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("a cut-off reply keeps its request and finishes with Check again", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      // The runner connects the bot; its 200 reply arrives incomplete.
      await page.route(
        "**/api/web2/telegram-connect",
        async (route) => {
          const reply = await (await route.fetch()).text();
          expect(JSON.parse(reply).view.outcome.state).toBe("connected");
          await route.fulfill({ status: 200, contentType: "application/json", body: reply.slice(0, -1) });
        },
        { times: 1 },
      );
      await w.save(bot.token);
      await w.expectStillConnecting(saveUnknown);
      await expect(button("Save")).toHaveCount(0);
      await page.reload();
      await w.expectStillConnecting(saveUnknown);
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect(w.sent.map(({ action }) => action)).toEqual(["telegram-connect", "telegram-check"]);
      expect(w.sent[0]!.requestId).toMatch(/^[0-9a-f]{32}$/);
      expect(w.sent[1]!.requestId).toBe(w.sent[0]!.requestId);
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("skipping an unfinished bot stays skipped, and the finish page still finishes it", async ({ page, context }, info) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      f.telegram.setWebhookFailOnce = true;
      await w.save(bot.token);
      await w.expectStillConnecting(tokenSaved);
      await button("Skip").click();
      await expect(heading("Your community is live")).toBeVisible();

      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await expect(heading("Connect Telegram")).toHaveCount(0);
      expect((await f.state()).telegram?.state).toBe("pending");
      expect(w.actions).toEqual(["telegram-connect", "telegram-skip"]);

      // The finish page does not call it connected, and opens it again.
      await expect(settingsRow(page, "Telegram")).not.toContainText("harborlightsbot");
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(settingsRow(page, "Telegram")).toContainText("Not connected");
      // Also while a bot before this one still has to be disconnected.
      await page.route("**/api/web2/state", async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        await route.fulfill({ response, json: { ...body, view: { ...body.view, telegram: { ...body.view.telegram, cleanupPending: true } } } });
      });
      await page.reload();
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("Not connected");
      await w.checkLayout("telegram-pending", (name) => info.outputPath(name));
      await page.unroute("**/api/web2/state");
      await settingsRow(page, "Telegram").click();
      await w.expectStillConnecting(tokenSaved);
      await expect(page.getByLabel("Bot token")).toHaveValue("");
      await w.expectNoTokenShown();
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      expect(w.actions).toEqual(["telegram-connect", "telegram-skip", "telegram-check"]);
      expect(w.sent[2]!.requestId).toBe(w.sent[0]!.requestId);
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("a bot connected in another tab is not shown as this save's success", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      await f.send("telegram-connect", { botToken: otherBot.token, requestId: "d".repeat(32), baseGeneration: 0 });
      await w.save(bot.token);
      await w.expectStillConnecting("The bot was changed in another tab.");
      // Only a fresh page can show the other bot, so there is nothing to save here.
      await expect(button("Reload")).toBeVisible();
      await expect(button("Save")).toHaveCount(0);
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      await expect(settingsRow(page, "Telegram")).toContainText("harbornightsbot");
      expect((await f.state()).telegram?.username).toBe("@harbornightsbot");
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  test("is skipped once and Telegram is still added from the finish page", async ({ page, context }) => {
    test.setTimeout(120_000);
    const w = await wizard(page, context);
    const { f, heading, button } = w;
    try {
      await goLive(f);
      await w.open();
      await expect(heading("Connect Telegram")).toBeVisible();
      // A token left in the field is not saved by skipping.
      await page.getByLabel("Bot token").fill(bot.token);
      await button("Skip").click();
      await expect(heading("Your community is live")).toBeVisible();
      await expect(page.getByRole("link", { name: "Open community", exact: true })).toHaveAttribute(
        "href",
        (await f.state()).selection!.origin,
      );
      await openSettings(page);
      await expect(settingsRow(page, "Telegram")).toContainText("Not connected");
      expect(w.actions).toEqual(["telegram-skip"]);
      expect(f.telegram.calls).toEqual([]);
      expect((await f.state()).telegram).toEqual({ state: "disconnected", generation: 0, stepSkipped: true });

      // The setup server remembers it, so a tab that knows nothing is not asked again.
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
      await settingsRow(page, "Telegram").click();
      await expect(heading("Connect Telegram")).toBeVisible();
      await expect(page.getByLabel("Bot token")).toHaveValue("");
      await expect(button("Skip")).toHaveCount(0);

      await w.save(otherBot.token);
      await expect(heading("Settings")).toBeVisible();

      // Changing the bot on a later visit needs no signature either.
      await page.reload();
      await openSettings(page);
      await settingsRow(page, "Telegram").click();
      await expect(page.getByRole("link", { name: "Open in Telegram" })).toBeVisible();
      await button("Replace").click();
      f.telegram.setWebhookFailOnce = true;
      await w.save(bot.token);
      await w.expectStillConnecting(tokenSaved);
      await button("Back").click();
      await expect(heading("Telegram")).toBeVisible();
      await button("Back").click();
      await expect(settingsRow(page, "Telegram")).toContainText("harbornightsbot");
      await settingsRow(page, "Telegram").click();
      await button("Resume Telegram setup").click();
      await w.expectStillConnecting(tokenSaved);
      await button("Check again").click();
      await expect(heading("Settings")).toBeVisible();
      expect(w.sent.at(-1)).toEqual({ action: "telegram-check", requestId: w.sent.at(-2)!.requestId });
      await expect(settingsRow(page, "Telegram")).toContainText("harborlightsbot");
      await w.expectNoTokenShown();
      expect(w.signed).toEqual([]);
    } finally {
      await f.close();
    }
  });

  for (const lang of ["en", "ar"] as const) {
    test(`warns in ${lang} when a bot already delivers to another address, asks for another bot, and offers one takeover path`, async ({
      page,
      context,
    }, info) => {
      test.setTimeout(120_000);
      const w = await wizard(page, context);
      const { f, heading, button } = w;
      try {
        await goLive(f);
        f.telegram.webhooks.set(bot.id, "https://other.example/api/telegram/webhook");
        await page.goto(f.origin + (lang === "ar" ? "/?setup=linux-web2&lang=ar" : "/?setup=linux-web2"));
        await expect(heading("Connect Telegram")).toBeVisible();
        await expect(
          page.getByText(
            lang === "ar" ? "يحتاج كل مجتمع إلى بوت خاص به." : "Each community needs its own bot.",
            { exact: true },
          ),
        ).toBeVisible();

        await w.save(bot.token);
        await w.expectStillConnecting(
          lang === "ar"
            ? "هذا البوت يرسل الرسائل بالفعل إلى other.example. استخدم بوتًا آخر."
            : "This bot already sends messages to other.example. Use another bot.",
        );
        await expect(
          page.getByText(lang === "ar" ? "هل توقّف الموقع القديم؟" : "Is the old site gone?", { exact: true }),
        ).toBeVisible();
        const takeOverBtn = button(lang === "ar" ? "استخدم هذا البوت" : "Use this bot");
        await expect(takeOverBtn).toBeVisible();
        expect(f.telegram.webhooks.get(bot.id)).toBe("https://other.example/api/telegram/webhook");
        expect((await f.state()).telegram?.state).toBe("disconnected");
        await w.checkLayout(`telegram-in-use-${lang}`, (name) => info.outputPath(name));

        await takeOverBtn.click();
        await expect(heading("Your community is live")).toBeVisible();
        expect(f.telegram.webhooks.get(bot.id)).toBe(`https://${f.communityHostname}/api/telegram/webhook`);
        await w.expectNoTokenShown();
      } finally {
        await f.close();
      }
    });
  }
});
