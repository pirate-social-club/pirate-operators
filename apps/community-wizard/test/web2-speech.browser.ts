import { test, expect } from "@playwright/test";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { hostedWizardFixture } from "../../../test/fixtures/web2-hosted-wizard.ts";

// PR #136's community speech key, merged onto the kit setup pages: the
// section shares the storage step, keeps its own save, decline and
// interrupted-save recovery, and does not gate setup.
test("the speech key saves, declines and recovers on the storage step without gating setup", async ({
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

    // The speech key section sits on the storage step, below the storage key.
    await expect(heading("Connect storage")).toBeVisible();
    const speech = page.getByRole("region", { name: "Speech provider" });
    await expect(speech.getByRole("heading", { name: "Connect ElevenLabs speech key" })).toBeVisible();
    const key = speech.getByLabel("ElevenLabs API key");
    await expect(key).toHaveAttribute("type", "password");
    await page.screenshot({ path: test.info().outputPath("storage-with-speech.png"), fullPage: true });

    // A declined key says so and saves nothing.
    await key.fill("declined-key");
    await speech.getByRole("button", { name: "Verify and save key", exact: true }).click();
    await expect(speech.getByText("ElevenLabs declined this API key. Check that the key is active.", { exact: true })).toBeVisible();
    expect((await f.state()).speechCredential).toEqual({ state: "empty" });

    // A lost save reply stops setup like any lost step. Try again returns to
    // the storage step, where the retained request id is checked without the
    // key being entered again.
    await page.route(
      "**/api/web2/speech-save",
      async (route) => {
        const fetched = route.fetch();
        void fetched.catch(() => {});
        await fetched;
        await route.abort("failed");
      },
      { times: 1 },
    );
    await key.fill("sk_fixture_speech_alpha");
    await speech.getByRole("button", { name: "Verify and save key", exact: true }).click();
    await expect(heading("Setup stopped")).toBeVisible();
    expect((await f.state()).speechCredential?.generation).toBe(1);
    await page.getByRole("button", { name: "Try again", exact: true }).click();
    await expect(heading("Connect storage")).toBeVisible();
    await speech.getByRole("button", { name: "Check saved key", exact: true }).click();
    await expect(speech.getByTestId("speech-credential-status")).toHaveText("ElevenLabs API key saved (generation 1).");
    expect((await f.state()).speechCredential?.generation).toBe(1);
    expect((await page.content()).includes("sk_fixture_speech_alpha")).toBe(false);

    // Storage still settles on its own outcome after a speech reply, and the
    // speech key is not required to continue.
    f.filebase.accepted.set("token-alpha", 3);
    await page.getByLabel("Filebase key").fill("token-alpha");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(heading("Connect your wallet")).toBeVisible();
    const state = await f.state();
    expect([state.mediaStorage?.generation, state.speechCredential?.generation]).toEqual([1, 1]);

    // Back on the storage step from the step list, the saved key shows and can
    // be replaced.
    await page.getByRole("navigation", { name: "Setup steps" }).getByRole("button", { name: "Storage", exact: true }).click();
    await expect(speech.getByTestId("speech-credential-status")).toHaveText("ElevenLabs API key saved (generation 1).");
    await speech.getByRole("button", { name: "Replace key", exact: true }).click();
    await speech.getByLabel("ElevenLabs API key").fill("sk_fixture_speech_beta");
    await speech.getByRole("button", { name: "Verify and replace key", exact: true }).click();
    await expect(speech.getByTestId("speech-credential-status")).toHaveText("ElevenLabs API key saved (generation 2).");
    expect(await f.preparationCount()).toBe(0);
  } finally {
    process.chdir(previous);
    await f.close();
  }
});
