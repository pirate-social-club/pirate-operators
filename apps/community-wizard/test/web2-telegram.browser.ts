import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { lstat, readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { setupLayoutProblems } from "./setup-layout.ts";
import { skipTelegramStep } from "./telegram-step.ts";

// End-to-end installed acceptance run (offline simulated providers):
// 1. Fresh setup requires DNS control, Filebase storage, and a verified
//    community ElevenLabs speech key before wallet enrollment.
// 2. Once live, a paired operator connects a Telegram bot (exercising declined
//    token rejection and unconfirmed webhook recovery across reload), sees its
//    @username, replaces it with a second bot (keeping the first bot intact on
//    a declined replacement), and disconnects it cleanly with 0600 secret
//    custody removed and zero secret leakage in DOM, views, or state files.
test("installed setup requires verified speech key, then paired operator connects, replaces, and disconnects Telegram bot", async ({
  page,
  context,
}, info) => {
  test.setTimeout(180000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({
    holdRegistration: true,
    publishing: true,
    signingOrigin,
    preVerifyDns: false,
    preVerifySpeech: false,
    scriptedInstallation: true,
  });
  const bot1Token = "9121969577:FixtureAcceptanceBotOne_0123456789abc";
  const bot2Token = "9221969588:FixtureAcceptanceBotTwo_0123456789abc";
  f.telegram.bots.set(bot1Token, { id: "9121969577", username: "harborlightsbot" });
  f.telegram.bots.set(bot2Token, { id: "9221969588", username: "harbornightsbot" });
  try {
    await context.addCookies([
      { name: "wizard_fixture", value: "paired", url: f.origin },
    ]);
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
      if (!/^(moss-signing\.html|assets\/[a-zA-Z0-9_.-]+)$/.test(file))
        return route.fulfill({ status: 404 });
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
    const initiateWindow = async (label: string) => {
      const opening = page.waitForEvent("popup");
      await page.getByRole("button", { name: label, exact: true }).click();
      const popup = await opening;
      if (!popup.isClosed()) await popup.waitForEvent("close");
    };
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
    const checkLayout = async (label: string) => {
      const prior = page.viewportSize();
      for (const [width, height, rail] of [[1440, 900, true], [390, 844, false]] as const) {
        await page.setViewportSize({ width, height });
        expect(await page.evaluate(setupLayoutProblems, { rail }), `${label} at ${width}`).toEqual([]);
        await page.screenshot({ path: info.outputPath(`acceptance-${label}-${width}.png`), fullPage: true });
      }
      if (prior) await page.setViewportSize(prior);
    };

    // 1. Fresh setup: Name -> Filebase storage -> Domain DNS -> Required Speech key.
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Name your community")).toBeVisible();
    await page.getByLabel("Community name").fill("Harbor Lights");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    await page.getByRole("button", { name: "Add domain", exact: true }).click();
    await page.getByLabel("Domain").fill(f.communityHostname);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your domain")).toBeVisible();
    const challenge = (await f.state()).dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    f.dnsAnswers.a.set(f.communityHostname, ["203.0.113.10"]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Addresses")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // Setup requires a verified community speech key before Connect your wallet.
    await expect(heading("Connect speech")).toBeVisible();
    await checkLayout("speech-required");
    await page.getByLabel("ElevenLabs key").fill("sk_declined_acceptance");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That key didn’t work. Copy it again.", { exact: true })).toBeVisible();
    expect(await f.preparationCount()).toBe(0);

    f.elevenlabs.accepted.add("sk_fixture_acceptance_speech");
    await page.getByLabel("ElevenLabs key").fill("sk_fixture_acceptance_speech");
    await page.getByRole("button", { name: "Save", exact: true }).click();

    // 2. Complete wallet enrollment, installation, registration, and publishing -> Live.
    await expect(heading("Connect your wallet")).toBeVisible();
    await initiateWindow("Connect wallet");
    await expect(heading("Register your community")).toBeVisible();
    await initiateWindow("Approve");
    await expect(heading("Install on this server")).toBeVisible();

    // Resumed enrollment: revoking the saved speech key (even followed by an
    // unavailable probe) pauses continuation on Connect speech until repaired.
    f.elevenlabs.accepted.delete("sk_fixture_acceptance_speech");
    await f.send("speech-check", {});
    f.elevenlabs.unavailable = true;
    await f.send("speech-check", {});
    f.elevenlabs.unavailable = false;
    await page.reload();
    await expect(heading("Connect speech")).toBeVisible();
    await expect(page.getByText("ElevenLabs declined the saved key. Enter a new one.", { exact: true })).toBeVisible();
    f.elevenlabs.accepted.add("sk_fixture_acceptance_speech_2");
    await page.getByLabel("ElevenLabs key").fill("sk_fixture_acceptance_speech_2");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Install on this server")).toBeVisible();

    await initiateWindow("Approve");
    await expect(heading("Registering your community")).toBeVisible();
    await expect.poll(async () => (await f.state()).enrollment?.operations.some((op) => op.kind === "registration")).toBe(true);
    await f.mine();
    await expect(heading("Turn on publishing")).toBeVisible();
    await page.getByRole("button", { name: "Review limits" }).click();
    await initiateWindow("Approve");

    // 3. Skipping the Telegram step, the live page shows its row (disconnected).
    await skipTelegramStep(page);
    await expect(heading("Your community is live")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add Telegram", exact: true })).toBeVisible();
    await checkLayout("live-telegram-add");

    // Open Connect Telegram: empty and declined tokens save nothing.
    await page.getByRole("button", { name: "Add Telegram", exact: true }).click();
    await expect(heading("Connect Telegram")).toBeVisible();
    const tokenField = page.getByLabel("Bot token");
    await expect(tokenField).toHaveAttribute("type", "password");
    await checkLayout("telegram-connect");

    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Enter a bot token.", { exact: true })).toBeVisible();

    await tokenField.fill("9999999999:DeclinedToken_0123456789abcdef");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That token didn’t work. Copy it again.", { exact: true })).toBeVisible();
    expect((await f.state()).telegram?.state).toBe("disconnected");

    // Connect bot 1 with transient webhook failure -> reload -> Check again finishes connecting.
    f.telegram.setWebhookFailOnce = true;
    await tokenField.fill(bot1Token);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Token saved. Couldn’t finish connecting. Check again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
    expect((await page.content()).includes(bot1Token)).toBe(false);

    await page.reload();
    await expect(heading("Connect Telegram")).toBeVisible();
    await expect(page.getByText("Token saved. Couldn’t finish connecting. Check again.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Check again", exact: true }).click();

    // Live page shows connected @harborlightsbot username.
    await expect(heading("Your community is live")).toBeVisible();
    await expect(page.getByRole("button", { name: "Telegram bot @harborlightsbot", exact: true })).toBeVisible();
    await checkLayout("live-telegram-connected");
    expect((await f.state()).telegram?.username).toBe("@harborlightsbot");
    expect((await f.state()).telegram?.generation).toBe(1);
    expect((await page.content()).includes(bot1Token)).toBe(false);
    expect((await lstat(f.telegramDirectory + "/bot-token.secret")).mode & 0o777).toBe(0o600);

    // Reload keeps @harborlightsbot connected; opening shows bot page with Open in Telegram, Replace, Disconnect.
    await page.reload();
    await expect(page.getByRole("button", { name: "Telegram bot @harborlightsbot", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Telegram bot @harborlightsbot", exact: true }).click();
    await expect(heading("Telegram")).toBeVisible();
    await expect(page.getByText("@harborlightsbot", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open in Telegram", exact: true })).toHaveAttribute(
      "href",
      "https://t.me/harborlightsbot",
    );
    await checkLayout("telegram-bot-connected");

    // 4. Replace bot: declined token leaves @harborlightsbot intact; Back returns to bot page.
    await page.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(heading("Connect Telegram")).toBeVisible();
    await page.getByLabel("Bot token").fill("8888888888:DeclinedReplaceToken_0123456789");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("That token didn’t work. Copy it again.", { exact: true })).toBeVisible();
    expect((await f.state()).telegram?.username).toBe("@harborlightsbot");
    expect((await f.state()).telegram?.generation).toBe(1);

    // Replace with valid bot 2 under transient setWebhook failure:
    // bot 1's active token stays untouched on disk, reload resumes Check again,
    // and recovered replacement promotes @harbornightsbot AND deletes bot 1's webhook.
    f.telegram.setWebhookFailOnce = true;
    await page.getByLabel("Bot token").fill(bot2Token);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Token saved. Couldn’t finish connecting. Check again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
    expect((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim()).toBe(bot1Token);
    expect((await f.state()).telegram?.username).toBe("@harborlightsbot");
    expect((await f.state()).telegram?.pendingReplacement?.username).toBe("@harbornightsbot");

    await page.reload();
    await expect(heading("Connect Telegram")).toBeVisible();
    await expect(page.getByText("Token saved. Couldn’t finish connecting. Check again.", { exact: true })).toBeVisible();
    // Simulate previous-bot webhook deletion temporarily unavailable during
    // recovered promotion so cleanupPending stays true across reload: the UI
    // runs its bounded automatic retry, surfaces "Retry cleanup" while still
    // unavailable, and clears cleanupPending when retried after recovery.
    f.telegram.deleteWebhookUnavailable = true;
    await page.getByRole("button", { name: "Check again", exact: true }).click();

    await expect(heading("Telegram")).toBeVisible();
    await expect(page.getByText("@harbornightsbot", { exact: true })).toBeVisible();
    await expect(page.getByText("Previous bot webhook wasn’t removed yet. Try again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry cleanup", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
    expect((await f.state()).telegram?.username).toBe("@harbornightsbot");
    expect((await f.state()).telegram?.generation).toBe(2);
    expect((await f.state()).telegram?.cleanupPending).toBe(true);
    expect((await readFile(f.telegramDirectory + "/bot-token.secret", "utf8")).trim()).toBe(bot2Token);
    expect((await page.content()).includes(bot2Token)).toBe(false);

    // Reload while deleteWebhook is still unavailable: bounded auto-retry runs
    // once and keeps TelegramBotPage with "Retry cleanup" surfaced.
    const deleteCallsBeforeReload = f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9121969577").length;
    await page.reload();
    await expect(heading("Telegram")).toBeVisible();
    await expect(page.getByText("Previous bot webhook wasn’t removed yet. Try again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Retry cleanup", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
    await expect.poll(() => f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9121969577").length).toBe(
      deleteCallsBeforeReload + 1,
    );
    await checkLayout("telegram-cleanup-pending");

    // Restore provider and click "Retry cleanup" -> clears cleanupPending,
    // deletes bot 1 webhook, and returns to the live page.
    f.telegram.deleteWebhookUnavailable = false;
    await page.getByRole("button", { name: "Retry cleanup", exact: true }).click();
    await expect(heading("Your community is live")).toBeVisible();
    await expect(page.getByRole("button", { name: "Telegram bot @harbornightsbot", exact: true })).toBeVisible();
    expect((await f.state()).telegram?.cleanupPending).toBeUndefined();
    expect(f.telegram.webhooks.has("9121969577")).toBe(false);
    expect(f.telegram.webhooks.has("9221969588")).toBe(true);

    // Reload preserves replaced @harbornightsbot on the live page.
    await page.reload();
    await expect(page.getByRole("button", { name: "Telegram bot @harbornightsbot", exact: true })).toBeVisible();

    // 5. Disconnect with transient deleteWebhook failure disables local delivery
    //    immediately (removes active secret files) while keeping private g2
    //    retry custody and error state across reload; retrying completes disconnect.
    await page.getByRole("button", { name: "Telegram bot @harbornightsbot", exact: true }).click();
    await expect(page.getByText("@harbornightsbot", { exact: true })).toBeVisible();
    f.telegram.deleteWebhookFailOnce = true;
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(page.getByText("Couldn’t disconnect from Telegram. Try again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Open in Telegram" })).toHaveCount(0);
    await checkLayout("telegram-disconnect-error");
    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect(heading("Your community is live")).toBeVisible();
    await expect(page.getByText("Telegram off", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Telegram bot @harbornightsbot" })).toHaveCount(0);
    await checkLayout("telegram-off");
    await page.getByRole("button", { name: "Review Telegram disconnect" }).click();
    await expect(heading("Telegram")).toBeVisible();
    expect((await f.state()).telegram?.state).toBe("disconnecting");
    expect((await f.state()).telegram?.cleanupPending).toBe(true);
    await expect(lstat(f.telegramDirectory + "/bot-token.secret")).rejects.toThrow(/ENOENT/);
    await expect(lstat(f.telegramDirectory + "/webhook-secret.secret")).rejects.toThrow(/ENOENT/);
    expect((await lstat(f.telegramDirectory + "/bot-token-g2.secret")).mode & 0o777).toBe(0o600);

    await page.reload();
    await expect(heading("Telegram")).toBeVisible();
    await expect(page.getByText("Couldn’t disconnect from Telegram. Try again.", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();

    await expect(heading("Your community is live")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add Telegram", exact: true })).toBeVisible();
    await expect(page.getByText("@harbornightsbot")).toHaveCount(0);
    await checkLayout("live-telegram-disconnected");
    expect((await f.state()).telegram?.state).toBe("disconnected");
    expect((await f.state()).telegram?.cleanupPending).toBeUndefined();
    expect(f.telegram.calls.filter((c) => c.method === "deleteWebhook" && c.botId === "9221969588").length).toBe(2);
    await expect(lstat(f.telegramDirectory + "/bot-token.secret")).rejects.toThrow(/ENOENT/);
    await expect(lstat(f.telegramDirectory + "/webhook-secret.secret")).rejects.toThrow(/ENOENT/);
    await expect(lstat(f.telegramDirectory + "/bot-token-g2.secret")).rejects.toThrow(/ENOENT/);
    await expect(lstat(f.telegramDirectory + "/webhook-secret-g2.secret")).rejects.toThrow(/ENOENT/);

    // Reload preserves disconnected state.
    await page.reload();
    await expect(page.getByRole("button", { name: "Add Telegram", exact: true })).toBeVisible();

    // 6. Ended pairing ends the session from a Telegram action.
    await page.getByRole("button", { name: "Add Telegram", exact: true }).click();
    await page.route(
      "**/api/web2/telegram-connect",
      (route) =>
        route.fulfill({
          status: 401,
          contentType: "application/json",
          body: JSON.stringify({ error: "pairing ended" }),
        }),
      { times: 1 },
    );
    await page.getByLabel("Bot token").fill(bot1Token);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Setup session ended")).toBeVisible();
  } finally {
    process.chdir(previous);
    await f.close();
  }
});
