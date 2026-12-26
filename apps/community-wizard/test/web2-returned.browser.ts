import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { returnedJournal, returnedPublishing } from "../../../deploy/linux/community-return-files.ts";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";
import { goLive, openSettings, settingsRow } from "./web2-live.ts";

const signingOrigin = "https://signing.fixture.example";
const bot1 = { id: "9121969577", username: "harborlightsbot", token: "9121969577:FixtureReturnBotOne_0123456789abcdef" };
const bot2 = { id: "9221969588", username: "harbornightsbot", token: "9221969588:FixtureReturnBotTwo_0123456789abcdef" };

async function mountSigning(
  page: Page,
  context: BrowserContext,
  f: Awaited<ReturnType<typeof hostedWizardFixture>>,
  signedTypes: string[],
) {
  const penpal = await readFile(new URL(import.meta.resolve("penpal")), "utf8");
  await context.exposeBinding("wizardFixtureAccount", () => ({
    status: "connected",
    network: "testnet",
    address: f.prepareInput.controller,
  }));
  await context.exposeBinding("wizardFixtureSign", async (_, typed: unknown) => {
    signedTypes.push((typed as { primaryType: string }).primaryType);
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
  return async () => {
    const opening = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    const popup = await opening;
    if (!popup.isClosed()) await popup.waitForEvent("close");
  };
}

// A community that comes back is registered and has its permission to publish, but
// no site runs on the new server. The page must install first: putting the
// permission in force before there is a plan does nothing, and is not tried again.
test("a community that comes back is installed before its permission is put in force", async ({ page, context }) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram: false });
  try {
    await goLive(f);
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const posts: string[] = [];
    await page.route("**/api/web2/*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      if (action !== "state") {
        posts.push(action);
        return route.fulfill({ status: 409, json: { error: "stop here", code: "web2_fixture_stop" } });
      }
      const response = await route.fetch(), reply = await response.json();
      // As a return leaves it.
      Object.assign(reply.view, { observation: null, installPlan: null });
      Object.assign(reply.view.publishing, { attached: false, activationPending: true, pending: true });
      return route.fulfill({ response, json: reply });
    });
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect.poll(() => posts[0], { timeout: 15_000 }).toBe("installation-prepare");
    expect(posts).not.toContain("publishing-reconcile");
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" }); // The page keeps asking for the state.
    await f.close();
    process.chdir(previous);
  }
});

// Full browser return on the page alone with the exact state a real return leaves
// (publishing.pending, activation.pending, activation.waitingForSafeBlock all true,
// speech and storage vaults empty, prior Telegram bot disconnected on install):
// speech key -> install plan approval -> slow start observe -> publishing ->
// activities -> storage key -> Telegram bot -> live.
for (const legacy of [false, true])
test(legacy ? "a legacy return keeps unconfirmed removals visible through correction and reload"
  : "a returned community completes setup on the page alone from speech through storage and Telegram", async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  let returningApply = false;
  let telegramDir = "";
  const f = await hostedWizardFixture({
    publishing: true,
    signingOrigin,
    scriptedInstallation: true,
    returnedRoots: ["bafybeig" + "0".repeat(40)],
    ...(legacy ? {} : { returnedBucket: "community-files" }),
    returned: true,
    observeStart: async () => {
      if (!returningApply) return "running";
      // Matches finishCommunityReturn's disconnectBot: the old bot token is not in
      // the copy, so install marks it disconnected while keeping generation 1.
      const now = Math.floor(Date.now() / 1000);
      const stateFile = join(telegramDir, "state.json");
      await writeFile(
        stateFile,
        JSON.stringify({
          schema: "pirate.web2-telegram-setup/1",
          state: "disconnected",
          generation: 1,
          lastAllocatedGeneration: 1,
          disconnectedAt: now,
          updatedAt: now,
        }) + "\n",
        { mode: 0o600 },
      );
      await chmod(stateFile, 0o600);
      // Report starting first so the page must observe installation-observe before
      // publishing-reconcile runs.
      return "starting";
    },
  });
  telegramDir = f.telegramDirectory;
  try {
    // Seed the lost server's state (live site with a connected generation-1 Telegram bot).
    await goLive(f);
    f.telegram.bots.set(bot1.token, { id: bot1.id, username: bot1.username });
    f.telegram.bots.set(bot2.token, { id: bot2.id, username: bot2.username });
    await f.send("telegram-connect", { botToken: bot1.token, requestId: "c".repeat(32), baseGeneration: 0 });
    expect((await f.state()).telegram).toMatchObject({ state: "connected", generation: 1, username: "@" + bot1.username });
    const broadcastsBefore = f.broadcasts();

    // Place the copy on the new server: transform journals as placeCommunityReturn
    // does, clear speech vault and Telegram secret files, keep media vault empty.
    await f.restart(async () => {
      const nextJournal = returnedJournal(await readFile(f.journal, "utf8"));
      await writeFile(f.journal, JSON.stringify(nextJournal) + "\n", { mode: 0o600 });
      await chmod(f.journal, 0o600);
      const nextPublishing = returnedPublishing(await readFile(f.signingJournal, "utf8"));
      await writeFile(f.signingJournal, JSON.stringify(nextPublishing) + "\n", { mode: 0o600 });
      await chmod(f.signingJournal, 0o600);
      const speechDir = join(f.directory, "speech-vault");
      for (const entry of await readdir(speechDir)) await rm(join(speechDir, entry), { force: true });
      for (const entry of await readdir(f.telegramDirectory)) {
        if (entry.endsWith(".secret")) await rm(join(f.telegramDirectory, entry), { force: true });
      }
    });
    const boot = await f.state();
    expect(boot.returned).toBe(true);
    expect(boot.speechCredential).toEqual({ state: "empty" });
    expect(boot.mediaStorage).toEqual({ state: "empty", returning: true });
    expect(boot.installPlan).toBeNull();
    expect(boot.observation).toBeNull();
    expect(boot.publishing).toMatchObject({ authorized: true, grantAttached: true, attached: false, pending: true, activationPending: true });
    expect(boot.telegram).toMatchObject({ state: "disconnected", generation: 1 });

    returningApply = true;
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    const signedTypes: string[] = [];
    const approve = await mountSigning(page, context, f, signedTypes);

    // Inject the real return activation state (all three settling flags true on boot)
    // while every other step runs against the real Wizard server and vaults.
    let activationLive = false;
    const activationView = () => ({
      required: true as const,
      prepared: true,
      requestDigest: `0x${"2".repeat(64)}`,
      batch: { calls: [] },
      transactionHash: `0x${"1".repeat(64)}`,
      confirmedOnChain: activationLive,
      pending: !activationLive,
      waitingForSafeBlock: !activationLive,
      live: activationLive,
      expiresAtSeconds: null,
      restartElapsedMs: activationLive ? 250 : null,
    });
    const posts: string[] = [];
    await page.route("**/api/web2/*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      if (route.request().method() === "POST") posts.push(action);
      if (action === "activation-reconcile") {
        const current = await f.raw("GET", "/api/web2/state");
        const view = current.body.view as Record<string, unknown>;
        expect((view.observation as { state?: string } | null)?.state).toBe("running");
        expect((view.publishing as { attached?: boolean } | null)?.attached).toBe(true);
        activationLive = true;
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          json: { ...current.body, view: { ...view, activation: activationView() } },
        });
      }
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const reply = await response.json();
      reply.view.activation = activationView();
      return route.fulfill({ response, json: reply });
    });

    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const speechKey = "sk_return_speech_fresh";
    const wrongStorage = "token-return-wrong-bucket";
    const rightStorage = legacy ? "token-return-same-bucket" : Buffer.from("fixture:unused:community-files").toString("base64");
    const correction = Buffer.from("corrected:unused:community-files").toString("base64");
    f.elevenlabs.accepted.add(speechKey);
    f.filebase.accepted.set(wrongStorage, 0).set(rightStorage, 3);

    // 1. Speech key first: settling flags must not hide it, and no installation-prepare
    //    is sent before the speech key is saved.
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Connect speech")).toBeVisible();
    await expect(button("Back")).toHaveCount(0);
    expect(posts).toEqual([]);
    await page.getByLabel("ElevenLabs key").fill(speechKey);
    await button("Save").click();

    // 2. Plan preparation runs automatically, then owner approves the new plan (1 signature).
    await expect(heading("Install on this server")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("2 of 4", { exact: true })).toBeVisible();
    await approve();

    // 3. Install observes starting -> running, publishing-reconcile and activation-reconcile
    //    settle automatically, then the page asks for storage (persisting across reload).
    await expect(heading("Connect storage")).toBeVisible({ timeout: 20_000 });
    await expect(button("Back")).toHaveCount(0);
    await page.reload();
    await expect(heading("Connect storage")).toBeVisible();
    await page.getByLabel("Filebase key").fill(wrongStorage);
    await button("Save").click();
    await expect(page.getByText(/That key can’t see your community’s files/)).toBeVisible();
    await page.getByLabel("Filebase key").fill(rightStorage);
    await button("Save").click();

    // 4. After storage, the page asks for the Telegram bot (persisting across reload).
    await expect(heading("Connect Telegram")).toBeVisible({ timeout: 15_000 });
    await expect(button("Skip")).toBeVisible();
    await expect(button("Back")).toHaveCount(0);
    await page.reload();
    await expect(heading("Connect Telegram")).toBeVisible();
    await page.getByLabel("Bot token").fill(bot2.token);
    await button("Save").click();

    // 5. Community is live; reload stays live and Settings shows all three reconnected.
    if (legacy) {
      const warning = async () => {
        await expect(heading("Storage")).toBeVisible();
        await expect(page.locator("body")).toContainText("the original bucket is unverified");
        await expect(page.getByText("ipfs://bafybeig" + "0".repeat(40), { exact: true })).toBeVisible();
      };
      await expect(heading("Settings")).toBeVisible({ timeout: 15_000 });
      await expect(settingsRow(page, "Storage")).toContainText("Needs attention");
      await settingsRow(page, "Storage").click();
      await warning();
      await button("Back").click();
      await expect(heading("Settings")).toBeVisible();
      await page.reload();
      await expect(settingsRow(page, "Storage")).toContainText("Needs attention");
      await settingsRow(page, "Storage").click();
      await warning();
      await button("Replace key").click();
      f.filebase.accepted.set(correction, 4);
      await page.getByLabel("Filebase key").fill(correction);
      await button("Save").click();
      await warning();
      expect((await f.state()).mediaStorage).toMatchObject({ pinCount: 4, generation: 3, unverified: true });
      await button("Back").click();
    } else {
      await expect(heading("Your community is live")).toBeVisible({ timeout: 15_000 });
      await page.reload();
      await expect(heading("Your community is live")).toBeVisible();
      await openSettings(page);
    }
    await expect(settingsRow(page, "ElevenLabs")).toContainText("Connected");
    await expect(settingsRow(page, "Storage")).toContainText(legacy ? "Needs attention" : "Connected");
    await expect(settingsRow(page, "Telegram")).toContainText(bot2.username);

    // 6. A deliberate Telegram disconnect on the running returned site stays live on reload.
    await settingsRow(page, "Telegram").click();
    await button("Disconnect").click();
    await expect(heading("Settings")).toBeVisible();
    await page.reload();
    await expect(heading(legacy ? "Settings" : "Your community is live")).toBeVisible();
    if (legacy) await expect(settingsRow(page, "Storage")).toContainText("Needs attention");

    expect(signedTypes).toEqual(["InstallationPlan"]);
    expect(f.broadcasts()).toBe(broadcastsBefore);
    expect(posts.filter((action) => action !== "signing-preflight")).toEqual([
      "speech-save",
      "installation-prepare",
      "install",
      "installation-observe",
      "publishing-reconcile",
      "activation-reconcile",
      "storage-save",
      "storage-save",
      "telegram-connect",
      ...(legacy ? ["storage-save"] : []),
      "telegram-disconnect",
    ]);
    const leaked = [
      await page.content(),
      await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }])),
      JSON.stringify(await f.state()),
    ].join("\n");
    for (const secret of [speechKey, wrongStorage, rightStorage, correction, bot1.token, bot2.token])
      expect(leaked.includes(secret)).toBe(false);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});

test("installation-prepare refusals open speech when missing and show owner words or the server code in English and Arabic", async ({
  page,
  context,
}) => {
  test.setTimeout(120_000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const f = await hostedWizardFixture({ publishing: true, scriptedInstallation: true, telegram: false });
  try {
    await goLive(f);
    await context.addCookies([{ name: "wizard_fixture", value: "paired", url: f.origin }]);
    let refusal: { status: number; code: string; error: string } = {
      status: 409,
      code: "web2_speech_credential_required",
      error: "Save your ElevenLabs key first.",
    };
    let prepareCalls = 0;
    await page.route("**/api/web2/*", async (route) => {
      const action = new URL(route.request().url()).pathname.split("/").at(-1)!;
      if (action === "installation-prepare") {
        prepareCalls++;
        return route.fulfill({ status: refusal.status, json: { code: refusal.code, error: refusal.error } });
      }
      const response = await route.fetch();
      const reply = await response.json();
      Object.assign(reply.view, { observation: null, installPlan: null });
      Object.assign(reply.view.publishing, { attached: false, activationPending: true, pending: true });
      return route.fulfill({ response, json: reply });
    });

    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    // Even if initial state still looked accepted, a 409 web2_speech_credential_required
    // from installation-prepare opens Connect speech immediately instead of retrying to Setup stopped.
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Connect speech")).toBeVisible({ timeout: 15_000 });
    expect(prepareCalls).toBe(1);

    // An unknown coded refusal shows the general server sentence with its code
    // and Try again, in both English and Arabic.
    refusal = {
      status: 409,
      code: "web2_future_unknown_code",
      error: "This step didn’t finish. Try again. If this message returns, ask the administrator.",
    };
    await page.reload();
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("alert")).toContainText(
      "Setup stopped on the server. Send this code to whoever runs it: web2_future_unknown_code",
    );
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
    await expect(page.locator('[data-error-code="web2_future_unknown_code"]')).toBeVisible();

    await page.goto(f.origin + "/?setup=linux-web2&lang=ar");
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("alert")).toContainText(
      "توقّف الإعداد على الخادم. أرسل هذا الرمز إلى من يديره: web2_future_unknown_code",
    );
    await expect(page.getByRole("button", { name: "Try again", exact: true })).toBeVisible();

    // An owner-actionable refusal (storage full) shows its own words and button in both languages.
    refusal = {
      status: 503,
      code: "pin_provider_unavailable",
      error: "This storage plan is full. Raise the plan in the same Filebase account.",
    };
    await page.goto(f.origin + "/?setup=linux-web2");
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("alert")).toContainText("Raise the plan in the same Filebase account.");
    await expect(page.getByRole("button", { name: "Change storage key", exact: true })).toBeVisible();

    await page.goto(f.origin + "/?setup=linux-web2&lang=ar");
    await expect(heading("Setup stopped")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("alert")).toContainText("خطة التخزين ممتلئة.");
    await expect(page.getByRole("button", { name: "Change storage key", exact: true })).toBeVisible();
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await f.close();
    process.chdir(previous);
  }
});
