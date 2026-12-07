import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// PR #136's community speech key on the kit storage step: optional, drawn
// with the kit field and buttons, its failures and interrupted-save recovery
// kept in its own section, and an ended pairing still ending the session.
test("the optional speech key saves, declines and recovers on the storage step without stopping setup", async ({
  page,
  context,
}) => {
  test.setTimeout(120000);
  const previous = process.cwd();
  process.chdir(fileURLToPath(new URL("../../../", import.meta.url)));
  const signingOrigin = "https://signing.fixture.example";
  const f = await hostedWizardFixture({ signingOrigin, preVerifyDns: false, speech: true });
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

    await page.goto(f.origin + "/?setup=linux-web2");
    const heading = (name: string) => page.getByRole("heading", { level: 1, name, exact: true });
    await expect(heading("Name your community")).toBeVisible();
    await page.getByLabel("Community name").fill(f.communityName);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("button", { name: "Add domain", exact: true }).click();
    await page.getByLabel("Domain").fill(f.communityHostname);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(heading("Connect your domain")).toBeVisible();
    const challenge = (await f.state()).dns!.challenge!;
    f.dnsAnswers.txt.set(challenge.txtName, [challenge.value]);
    await page.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Addresses")).toBeVisible();
    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // The optional ElevenLabs key sits on the storage step below storage:
    // its field has no required mark and its action is secondary.
    await expect(heading("Connect storage")).toBeVisible();
    const speech = page.getByRole("region", { name: "ElevenLabs key" });
    const speechSaves: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.url().endsWith("/api/web2/speech-save")) speechSaves.push(r.url());
    });
    const key = speech.getByLabel("API key");
    await expect(key).toHaveAttribute("type", "password");
    await expect(key).not.toHaveAttribute("required", "");
    await expect(page.getByLabel("Filebase key")).toHaveAttribute("required", "");

    // Desktop and phone: the key field and its action share the storage
    // column, with the field drawn like the Filebase field.
    const box = async (locator: import("@playwright/test").Locator) => (await locator.boundingBox())!;
    for (const [width, height] of [[1440, 900], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      const filebase = await box(page.getByLabel("Filebase key"));
      const field = await box(key);
      const save = await box(speech.getByRole("button", { name: "Save key", exact: true }));
      expect([field.x, field.width]).toEqual([filebase.x, filebase.width]);
      expect(save.x + save.width).toBeLessThanOrEqual(filebase.x + filebase.width + 0.5);
      const style = await key.evaluate((el) => {
        const s = getComputedStyle(el);
        return { border: s.borderTopWidth, color: s.borderTopColor };
      });
      const filebaseStyle = await page.getByLabel("Filebase key").evaluate((el) => {
        const s = getComputedStyle(el);
        return { border: s.borderTopWidth, color: s.borderTopColor };
      });
      expect(style).toEqual(filebaseStyle);
      expect(style.border).not.toBe("0px");
      const font = (el: Element) => getComputedStyle(el).fontFamily;
      expect(await speech.getByRole("heading", { name: "ElevenLabs key" }).evaluate(font)).toBe(
        await heading("Connect storage").evaluate(font),
      );
      await page.screenshot({ path: test.info().outputPath(`storage-with-speech-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // An empty or declined key says so in the section and saves nothing.
    await speech.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(speech.getByText("Enter a key.", { exact: true })).toBeVisible();
    await key.fill("declined-key");
    await speech.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(speech.getByText("ElevenLabs declined this key.", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });

    // A lost save reply stays on Connect storage: the section says the save
    // did not finish, and storage remains usable. The retained request id
    // survives a reload, and Check finds the saved key without re-entry.
    const loseReply = (action: string) =>
      page.route(
        "**/api/web2/" + action,
        async (route) => {
          const fetched = route.fetch();
          void fetched.catch(() => {});
          await fetched;
          await route.abort("failed");
        },
        { times: 1 },
      );
    await loseReply("speech-save");
    await key.fill("sk_fixture_speech_alpha");
    await speech.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(speech.getByText("Couldn’t reach your server. Try again.", { exact: true })).toBeVisible();
    await expect(speech.getByText("The last save didn’t finish.", { exact: true })).toBeVisible();
    await expect(heading("Connect storage")).toBeVisible();
    await expect(page.getByLabel("Filebase key")).toBeEditable();
    expect((await f.state()).speechCredential?.generation).toBe(1);
    await page.reload();
    await expect(heading("Connect storage")).toBeVisible();
    await expect(speech.getByText("The last save didn’t finish.", { exact: true })).toBeVisible();
    await speech.getByRole("button", { name: "Check", exact: true }).click();
    await expect(speech.getByText("Key saved", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(1);
    expect((await page.content()).includes("sk_fixture_speech_alpha")).toBe(false);

    // A lost check reply also stays here.
    await page.route("**/api/web2/speech-check", (route) => route.abort("failed"), { times: 1 });
    await speech.getByRole("button", { name: "Check", exact: true }).click();
    await expect(speech.getByText("Couldn’t reach your server. Try again.", { exact: true })).toBeVisible();
    await expect(speech.getByText("Key saved", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Setup stopped" })).toHaveCount(0);

    // Storage settles on its own outcome and continues; the speech key is
    // not needed to continue.
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();
    const state = await f.state();
    expect([state.mediaStorage?.generation, state.speechCredential?.generation]).toEqual([1, 1]);

    // Back on storage from the step list, the saved key can be replaced. An
    // abandoned replacement draft is dropped: Cancel, then Replace again,
    // opens an empty field, with nothing sent and the vault unchanged.
    await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: "Storage", exact: true }).click();
    await expect(speech.getByText("Key saved", { exact: true })).toBeVisible();
    const saves = () => speechSaves.length;
    const savesBeforeDraft = saves();
    await speech.getByRole("button", { name: "Replace", exact: true }).click();
    await speech.getByLabel("API key").fill("sk_fixture_speech_abandoned");
    await speech.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(speech.getByText("Key saved", { exact: true })).toBeVisible();
    await speech.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(speech.getByLabel("API key")).toHaveValue("");
    expect(saves()).toBe(savesBeforeDraft);
    expect((await f.state()).speechCredential?.generation).toBe(1);
    expect((await page.content()).includes("sk_fixture_speech_abandoned")).toBe(false);
    await speech.getByRole("button", { name: "Cancel", exact: true }).click();
    await speech.getByRole("button", { name: "Replace", exact: true }).click();
    await speech.getByLabel("API key").fill("sk_fixture_speech_beta");
    await speech.getByRole("button", { name: "Save key", exact: true }).click();
    await expect(speech.getByText("Key saved", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(2);
    expect(await f.preparationCount()).toBe(0);

    // An ended pairing still ends the session from a speech action.
    await page.route("**/api/web2/speech-check", (route) =>
      route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "pairing ended" }) }),
      { times: 1 },
    );
    await speech.getByRole("button", { name: "Check", exact: true }).click();
    await expect(heading("Setup session ended")).toBeVisible();
  } finally {
    process.chdir(previous);
    await f.close();
  }
});
